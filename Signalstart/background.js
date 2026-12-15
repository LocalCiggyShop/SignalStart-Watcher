import {
  STORAGE_KEYS,
  DEFAULT_SETTINGS,
  parseAnalysisUrl,
  fetchSignalStats,
  evaluateAlert,
  createTrackedSignal,
  isZero,
  tidyName,
  pollMinutesFromSettings,
  previousTradeCountAgeMinutes,
  percentChange
} from "./shared.js";
import { installAvailableUpdate } from "./browser-updater.js";
import { handleTelegramMessage, sendTelegramAlert } from "./telegram.js";
import { createMt5FileBridge, mt5Available, mt5SignalIds, MT5_DELIVERY_GRACE_MS, MT5_SOURCE_LEASE_MS } from "./mt5-file-bridge.js";
import { COPY_SOURCE_TIMEOUT, copyCloseCandidates, copyCloseGroup, copyOrder,
  newCopyRows, orderNewTrades, sourceTradeSymbols, validateCopyRows } from "./trade-copy.js";

const ALARM_NAME = "signalstart-poll";
const MT5_ACTIVE_LIMIT = 100;
const MT5_RECEIPT_LIMIT = 100;
const MT5_HISTORY_LIMIT = 500;
const MT5_RECEIPT_AGE = 7 * 86_400_000;
const SIGNAL_FETCH_TIMEOUT = 12_000;
const SIGNAL_FETCH_RETRY_DELAY_MS = 250;
const MT5_PERMISSION_NOTIFICATION = "signalstart-mt5-folder-permission";
const MT5_RECEIPT_ALARM = "signalstart-mt5-receipts";
const OFFSCREEN_URL = new URL("./offscreen.html", import.meta.url);
const POPUP_URL = new URL("./popup.html", import.meta.url).href;
const UPDATE_PAGES = ["popup.html", "updates.html"].map(page => new URL(page, import.meta.url).href);
let pollingPromise = null;
let mt5PollDueAt = 0, mt5PollCompletedAt = 0;
let historyBackfill;
let offscreenCreating = null;
let bootstrapPromise = null;
let signalWriteQueue = Promise.resolve();
let settingsWriteQueue = Promise.resolve();
let runtimeSyncQueue = Promise.resolve();
let windowSyncQueue = Promise.resolve();
let updateCheck = null;
const activeFetches = new Set();
const copySources = new Map();
let copyQueue = Promise.resolve();
let mt5SourceTimer;
const directionSources = new Map();
const mixedDirectionSources = new Map();
const MIXED_BASELINE_LIMIT = 20;
const MIXED_BASELINE_AGE = 4 * 60 * 60_000;
const MIXED_FOLLOWUP_LIMIT = 12;
const pollCloseSources = new Map();
const POLL_TRADE_RECHECK_MS = 8000;
const DIRECTION_SAMPLE_LIMIT = 1000;
const DIRECTION_RETENTION_MS = 65 * 60_000;
const manifest = chrome.runtime.getManifest?.();
const mt5Bridge = mt5Available(manifest)
  ? createMt5FileBridge({
    readState: readMt5State,
    readStatus: async () => (await chrome.storage.local.get("mt5Status")).mt5Status,
    writeStatus: writeMt5Status,
    onSnapshot: recordMt5Results
  }) : null;

async function writeMt5Status(mt5Status) {
  const { mt5Status: previous, settings } = await chrome.storage.local.get(["mt5Status", STORAGE_KEYS.settings]);
  await chrome.storage.local.set({ mt5Status });
  if (mt5Status.state === "permission" && previous?.state !== "permission" &&
      settings?.notificationsEnabled !== false) {
    void chrome.notifications.create(MT5_PERMISSION_NOTIFICATION, {
      type: "basic",
      iconUrl: chrome.runtime.getURL(chrome.runtime.getManifest?.().icons?.["128"] ?? "icons/icon128.png"),
      title: "Restore MT5 folder access",
      message: "Open SignalStart Watcher and click Restore folder access. Choose Allow on every visit if offered."
    }).catch(console.warn);
  } else if (previous?.state === "permission" && mt5Status.state !== "permission") {
    void chrome.notifications.clear?.(MT5_PERMISSION_NOTIFICATION)?.catch(console.warn);
  }
}

async function getState() {
  const data = await chrome.storage.local.get([
    STORAGE_KEYS.signals,
    STORAGE_KEYS.settings,
    "monitoringPaused",
    ...(mt5Bridge ? ["mt5Connection", "mt5Status", "mt5Trades", "mt5Alerts"] : [])
  ]);
  const storedSettings = data[STORAGE_KEYS.settings] || {};
  const signals = data[STORAGE_KEYS.signals] || {};
  const connection = data.mt5Connection;
  const signalIds = mt5SignalIds(connection);
  const directionSignalIds = data.mt5Status?.state === "ready" && data.monitoringPaused !== "browser"
    ? signalIds.filter(id => signals[id] && signals[id].enabled !== false) : [];
  return {
    signals,
    settings: activeSettings(storedSettings),
    monitoringPaused: data.monitoringPaused === "browser" ? "browser" : "",
    ...(mt5Bridge ? {
      mt5Connection: connection && { signalIds, armId: connection.armId,
        copyTrades: connection.copyTrades === true && !!data.mt5Status?.armId &&
          data.mt5Status.state === "ready" && connection.armId === data.mt5Status.armId },
      mt5DirectionSignalIds: directionSignalIds,
      mt5Status: data.mt5Status, mt5Trades: data.mt5Trades, mt5Alerts: data.mt5Alerts || []
    } : {})
  };
}

function mt5SelectedSignals(state) {
  return mt5SignalIds(state.mt5Connection).map(id => state.signals[id])
    .filter(signal => signal && signal.enabled !== false);
}

async function readMt5State(destination, receipts = []) {
  const state = await getState();
  const selected = state.monitoringPaused ? [] : mt5SelectedSignals(state);
  const signal = selected.find(entry => Number.isFinite(entry.floatingValue));
  for (const [id, source] of directionSources) {
    if (!state.mt5DirectionSignalIds.includes(id) || source.selectionId !== destination.id) directionSources.delete(id);
  }
  for (const [id, source] of pollCloseSources) {
    if (!state.mt5DirectionSignalIds.includes(id) || source.selectionId !== destination.id) pollCloseSources.delete(id);
  }
  for (const [id, trade] of mixedDirectionSources) {
    if (!state.mt5DirectionSignalIds.includes(id) || trade.selectionId !== destination.id) mixedDirectionSources.delete(id);
  }
  const pollMinutes = pollMinutesFromSettings(state.settings);
  const now = Date.now();
  backfillMt5History(selected, now, pollMinutes);
  const copying = state.mt5Connection?.copyTrades === true && state.mt5Status?.selectionId === destination.id &&
    state.mt5Connection.armId === destination.armId;
  syncMt5SourceChecks(state, now);
  const active = new Set(selected.map(entry => entry.id));
  const unresolved = (state.mt5Trades?.orders || []).filter(order => needsReceipt(order) && sameRecipient(order, destination));
  const recorded = new Set(receipts.map(receipt => receipt.id));
  const executable = [], reconcile = [];
  for (const order of unresolved) {
    const source = copySources.get(order.signalId);
    const row = source?.openRows.get(order.rowKey);
    const lease = source ? Math.min(source.sourceAt + MT5_SOURCE_LEASE_MS,
      Math.floor(source.observedAt / 10_000) * 10_000 + MT5_SOURCE_LEASE_MS) : 0;
    const execute = copying && !recorded.has(order.id) && active.has(order.signalId) && canStillSend(order, now) &&
      row && matchesOrder(order, row) && lease > now;
    if (execute) executable.push({ ...order, execute: true, activeUntil: Math.floor(Math.min(order.expiresAt, lease) / 1000) * 1000 });
    else if (now - order.at < MT5_RECEIPT_AGE) reconcile.push({ ...order, execute: false, activeUntil: 0 });
  }
  // Read settled receipts for every retained unresolved ID, even when the EA no longer polls it.
  const batchCount = Math.max(1, Math.ceil(reconcile.length / MT5_RECEIPT_LIMIT));
  const batch = Math.floor(now / (pollMinutes * 60_000)) % batchCount;
  const start = batch * MT5_RECEIPT_LIMIT;
  const orders = [...executable, ...reconcile.slice(start, start + MT5_RECEIPT_LIMIT)];
  const closes = (state.mt5Trades?.closes || []).filter(close => close.selectionId === destination.id &&
    active.has(close.signalId) && close.expiresAt > now && (close.group
      ? state.mt5DirectionSignalIds.includes(close.signalId) : copying && close.armId === destination.armId))
    .slice(-MT5_ACTIVE_LIMIT).map(close => ({ ...close,
      activeUntil: Math.min(close.expiresAt, close.at + pollMinutes * 60_000 + MT5_DELIVERY_GRACE_MS)
    })).filter(close => close.activeUntil > now);
  return {
    panelSignals: [...new Set(mt5SignalIds(state.mt5Connection))]
      .map(id => state.signals[id]).filter(Boolean).map(signal => ({
        ...signal, enabled: !state.monitoringPaused && signal.enabled !== false,
        copying: copying && active.has(signal.id),
        symbolTradeNumbers: state.mt5Trades?.symbolTradeNumbers?.[signal.id]
      })),
    directionFeeds: state.mt5DirectionSignalIds.map(signalId => ({
      signalId, samples: directionSources.get(signalId)?.samples.filter(sample => now - sample.at < DIRECTION_RETENTION_MS) || []
    })),
    mixedDirectionFeeds: state.mt5DirectionSignalIds.filter(id =>
      state.signals[id].mixedDirectionBaseline || mixedDirectionSources.has(id)).map(signalId => {
      const trade = mixedDirectionSources.get(signalId);
      return { signalId, trade: trade?.checkUntil > now ? trade : null };
    }),
    pollSchedule: {
      minutes: state.monitoringPaused || !mt5PollDueAt ? 0 : pollMinutes,
      dueAt: state.monitoringPaused ? 0 : mt5PollDueAt,
      completedAt: mt5PollCompletedAt
    },
    pollMinutes, orders, closes, hasUnresolved: unresolved.length > 0,
    signal: signal && Number.isFinite(signal.floatingValue) ? signal : null,
    notificationsEnabled: selected.length > 0 && state.settings.notificationsEnabled !== false,
    alerts: selected.length ? state.mt5Alerts.filter(alert => now - alert.at < pollMinutes * 60_000 + MT5_DELIVERY_GRACE_MS) : []
  };
}

function needsReceipt(order) {
  return ["detected", "sent", "pending", "partial", "review"].includes(order.status);
}

function canStillSend(order, now) {
  return !order.cancelled && order.expiresAt > now && ["detected", "sent"].includes(order.status);
}

function sameRecipient(order, destination) {
  return !order.account || (order.account === destination.account && order.server === destination.server);
}

function matchesOrder(order, row) {
  return ["symbol", "side", "lots", "sl", "tp"].every(field => order[field] === row[field]);
}

function syncMt5SourceChecks(state, now) {
  const orders = state.mt5Trades?.orders || [];
  const active = new Set(state.monitoringPaused || !state.mt5Connection?.copyTrades
    ? [] : mt5SelectedSignals(state).map(signal => signal.id));
  const ids = new Set(orders.filter(order => active.has(order.signalId) && !order.cancelled &&
    order.expiresAt > now && ["detected", "sent"].includes(order.status)).map(order => order.signalId));
  if (!chrome.tabs?.sendMessage || !ids.size) {
    clearTimeout(mt5SourceTimer);
    mt5SourceTimer = undefined;
    return;
  }
  if (mt5SourceTimer || ![...ids].some(id => Number.isInteger(copySources.get(id)?.tabId))) return;
  mt5SourceTimer = setTimeout(() => {
    mt5SourceTimer = undefined;
    void getState().then(next => {
      const now = Date.now();
      // A message can wake a background tab whose page timers are throttled.
      if (next.monitoringPaused || !next.mt5Connection?.copyTrades) return;
      for (const [id, source] of copySources) {
        if (!Number.isInteger(source.tabId) || now - source.observedAt < 9000 ||
            !next.mt5Trades?.orders?.some(order => order.signalId === id && !order.cancelled &&
              order.expiresAt > now && ["detected", "sent"].includes(order.status))) continue;
        void chrome.tabs.sendMessage(source.tabId, { type: "REFRESH_MT5_SOURCE" },
          { documentId: source.documentId }).catch(() => {});
      }
      syncMt5SourceChecks(next, now);
    }).catch(console.warn);
  }, 10000);
  mt5SourceTimer.unref?.();
}

async function syncMt5ReceiptAlarm(orders, minutes) {
  if (!mt5Bridge) return;
  const now = Date.now();
  const waiting = orders.some(order => needsReceipt(order) && now - order.at < MT5_RECEIPT_AGE);
  const alarm = await chrome.alarms.get(MT5_RECEIPT_ALARM);
  if (waiting && alarm?.periodInMinutes !== minutes) {
    await chrome.alarms.create(MT5_RECEIPT_ALARM, { periodInMinutes: minutes });
  } else if (!waiting && alarm) {
    await chrome.alarms.clear(MT5_RECEIPT_ALARM);
  }
}

function serializeTradeCopy(action) {
  const work = copyQueue.then(action);
  copyQueue = work.catch(() => {});
  return work;
}

function resetCopySources(ids, trades) {
  const notes = { ...trades?.notes };
  const estimateNotes = { ...trades?.estimateNotes };
  for (const id of ids) {
    copySources.delete(id);
    pollCloseSources.delete(id);
    mixedDirectionSources.delete(id);
    delete notes[id];
    delete estimateNotes[id];
  }
  const orders = (trades?.orders || []).map(order =>
    ids.has(order.signalId) && ["detected", "sent"].includes(order.status) ? { ...order, cancelled: true } : order);
  return { ...trades, notes, estimateNotes, orders, ...(trades?.closes && { closes: trades.closes.filter(close => !ids.has(close.signalId)) }) };
}

function configureMt5({ signalIds, copyTrades }) {
  return serializeTradeCopy(async () => {
    const { signals, settings, mt5Connection, mt5Status, mt5Trades } = await getState();
    const previous = mt5SignalIds(mt5Connection);
    if (!Array.isArray(signalIds) || signalIds.some(id => typeof id !== "string" || !/^\d{1,19}$/.test(id) ||
        !signals[id] || (signals[id].enabled === false && !previous.includes(id)))) {
      throw new Error("Choose active watched signals for MT5.");
    }
    const selected = [...new Set(signalIds)];
    const armed = selected.length > 0 && copyTrades === true;
    if (armed && !mt5Connection?.copyTrades && mt5Status?.state !== "ready") {
      throw new Error("Connect the MT5 trade folder before enabling copying.");
    }
    const removed = new Set(previous.filter(id => !armed || !mt5Connection?.copyTrades || !selected.includes(id)));
    const trades = removed.size ? resetCopySources(removed, mt5Trades) : mt5Trades;
    await chrome.storage.local.set({
      mt5Connection: { signalIds: selected, ...(armed ? { copyTrades: true, armId: mt5Status.armId } : {}) },
      ...(!selected.length ? { mt5Alerts: [] } : {}),
      ...(trades ? { mt5Trades: trades } : {})
    });
    const published = await mt5Bridge.publish();
    await syncMt5ReceiptAlarm(trades?.orders || [], pollMinutesFromSettings(settings));
    if (published?.state !== "ready" && (armed || mt5Connection?.copyTrades)) {
      const carrier = published?.error ? ` ${published.error}` : "";
      return { applied: true, error: armed
        ? `Copying is off. Restore the MT5 connection and enable it again.${carrier}`
        : `Copying is off here. The last MT5 file may still authorize entries for up to 30 seconds and closes until their delivery deadline.${carrier}` };
    }
    return { ok: true };
  });
}

async function observedMt5Closes(state, signalId, { rows, groups }, current, at, copying) {
  const { selectionId, armId } = state.mt5Status;
  const expiresAt = at + pollMinutesFromSettings(state.settings) * 60_000 + MT5_DELIVERY_GRACE_MS;
  const close = { signalId, selectionId, armId, at, expiresAt };
  const confirmed = [];
  const removedGroups = new Set(groups);
  if (copying) {
    const exactIds = new Set();
    for (const row of rows) {
      // The EA checks its durable receipt before acting, even if browser history has been trimmed.
      const { id } = await copyOrder(signalId, row, at);
      exactIds.add(id);
      confirmed.push({ ...close, id, rowKey: row.key, sourceGroup: row.group, group: false });
    }
    if (removedGroups.size) {
      const openKeys = new Set(current.map(row => row.key));
      // A fresh poll can confirm an entire group disappeared after the worker lost its in-memory rows.
      for (const order of state.mt5Trades?.orders || []) {
        if (order.signalId !== signalId || !sameRecipient(order, state.mt5Status) || order.at >= at ||
            !removedGroups.has(order.sourceGroup) || exactIds.has(order.id) || openKeys.has(order.rowKey) ||
            ["skipped", "rejected"].includes(order.status)) continue;
        confirmed.push({ ...close, id: order.id, rowKey: order.rowKey, sourceGroup: order.sourceGroup,
          group: false, byGroup: true });
      }
    }
  }
  if (state.mt5DirectionSignalIds.includes(signalId)) {
    for (const group of removedGroups) {
      const id = await copyCloseGroup(signalId, group);
      if (id) confirmed.push({ ...close, id, sourceGroup: group, group: true });
    }
  }
  return confirmed;
}

function updateMt5Closes(state, signalId, rows, confirmed, at, now) {
  const saved = state.mt5Trades?.closes || [];
  const selection = state.mt5Status.selectionId;
  const stillClosed = saved.filter(close => close.signalId !== signalId || close.selectionId !== selection || close.at > at ||
    !rows.some(row => (!close.group && row.key === close.rowKey) ||
      ((close.group || close.byGroup) && row.group === close.sourceGroup)));
  const newCloses = confirmed.filter(close => !stillClosed.some(old => old.expiresAt > now &&
    old.selectionId === close.selectionId && old.id === close.id && old.group === close.group));
  if (!newCloses.length) return stillClosed.length === saved.length ? saved : stillClosed;
  return [...stillClosed.filter(close => close.expiresAt > now), ...newCloses].slice(-MT5_HISTORY_LIMIT);
}

function observeMt5Trades(payload, documentId, tabId) {
  return serializeTradeCopy(async () => {
    const state = await getState();
    const id = parseAnalysisUrl(payload.url)?.id;
    const signal = state.signals[id];
    const copying = state.mt5Connection?.copyTrades && mt5SignalIds(state.mt5Connection).includes(id);
    if (state.monitoringPaused || (!copying && !state.mt5DirectionSignalIds.includes(id)) ||
        !signal || signal.enabled === false) return { ok: true };
    const source = copySources.get(id);
    const now = Date.now();
    const observedAt = Math.floor(payload.capturedAt);
    if (!Number.isFinite(payload.capturedAt) || observedAt > now + 1000 || now - observedAt >= COPY_SOURCE_TIMEOUT ||
        (source && observedAt <= source.observedAt)) return { ok: true };
    const direction = directionSources.get(id);
    const polledTrade = direction?.selectionId === state.mt5Status?.selectionId ? direction?.polledTrade : null;
    const recentSource = source && now - source.observedAt < COPY_SOURCE_TIMEOUT;
    if (recentSource && source.documentId !== documentId && source.rows &&
        now - source.sourceAt < MT5_SOURCE_LEASE_MS) return { ok: true };

    const sourceAt = Math.floor(payload.sourceAt);
    const verified = payload.online === true && Number.isFinite(payload.sourceAt) &&
      sourceAt <= observedAt && now - sourceAt < MT5_SOURCE_LEASE_MS;
    const rows = verified ? validateCopyRows(payload.rows, payload.count) : null;
    if (polledTrade && rows && !polledTrade.interrupted && sourceAt > direction.lastAt &&
        (directionBasketKey(rows) !== polledTrade.basket || directionBasketSymbol(rows) !== polledTrade.symbol ||
          rows.some(row => row.side !== 0 && polledTrade.entries.some(entry => entry.group === row.group)))) {
      interruptPolledTrade(direction, observedAt);
      void mt5Bridge.publish().catch(console.warn);
    }
    const mixed = mixedDirectionSources.get(id);
    const matchingMixed = mixed && rows && matchesMixedOpening(mixed, rows);
    if (mixed && rows && sourceAt > mixed.samples.at(-1).at && !matchingMixed) {
      mixedDirectionSources.delete(id);
      void mt5Bridge.publish().catch(console.warn);
    }
    const existing = state.mt5Trades?.orders || [];
    let note = verified ? "Waiting for a complete Open Trades table with identifiable rows."
      : "Copying paused for this signal. Waiting for a fresh SignalStart update.";
    let orders = existing;
    const savedCloses = state.mt5Trades?.closes || [];
    let closes = savedCloses;
    const continuous = rows && recentSource && source.documentId === documentId && source.rows &&
      sourceAt >= source.sourceAt && sourceAt - source.sourceAt <= MT5_SOURCE_LEASE_MS &&
      observedAt - source.sourceAt < MT5_SOURCE_LEASE_MS;
    const openRows = new Map();
    const { byOpening, newestFirst } = orderNewTrades(continuous ? newCopyRows(source.rows, rows) : []);
    const previousNumbers = state.mt5Trades?.symbolTradeNumbers?.[id] ?? {};
    let symbolTradeNumbers = previousNumbers;
    const knownNumbers = new Map(continuous ? source.rows.filter(row => row.tradeIndex).map(row => [row.key, row.tradeIndex]) : []);
    const { account, server } = state.mt5Status;
    const existingIds = new Set(existing.filter(order => sameRecipient(order, { account, server })).map(order => order.id));
    const added = new Map();
    for (const row of byOpening) {
      const pendingEstimate = polledTrade?.entries.find(entry => entry.group === row.group) ??
        (matchingMixed && mixed.entry.group === row.group ? mixed.entry : null);
      if (pendingEstimate) {
        knownNumbers.set(row.key, pendingEstimate.tradeIndex);
        continue;
      }
      const order = await copyOrder(id, row, observedAt);
      if (existingIds.has(order.id)) continue;
      if (row.symbol && !row.key.startsWith("ambiguous:")) {
        const symbol = row.symbol.toUpperCase();
        if (symbolTradeNumbers === previousNumbers) symbolTradeNumbers = { ...previousNumbers };
        const index = (symbolTradeNumbers[symbol] ?? 0) + 1;
        symbolTradeNumbers[symbol] = index;
        knownNumbers.set(row.key, index);
      }
      if (copying) added.set(row, { ...order, rowKey: row.key, sourceGroup: row.group, symbolTradeIndex: knownNumbers.get(row.key) ?? 0,
        expiresAt: observedAt + pollMinutesFromSettings(state.settings) * 60_000 + MT5_DELIVERY_GRACE_MS,
        signalName: signal.name, account, server });
    }
    let nextSource = { documentId, tabId, observedAt, sourceAt: 0, openRows };
    if (rows) {
      const observed = new Map((continuous ? source.rows : []).map(row => [row.key, row]));
      const counts = new Map();
      for (const row of rows) {
        observed.delete(row.key);
        observed.set(row.key, { ...row, tradeIndex: knownNumbers.get(row.key) ?? 0 });
        counts.set(row.key, (counts.get(row.key) ?? 0) + 1);
      }
      for (const row of rows) {
        if (!row.reason && counts.get(row.key) === 1) openRows.set(row.key, row);
      }
      const single = rows.length === 1 ? observed.get(rows[0].key) : undefined;
      let closeObservation = continuous ? source.closeObservation : undefined;
      if (!closeObservation || sourceAt > closeObservation.at) {
        const polled = pollCloseSources.get(id);
        if (!polled || polled.selectionId !== state.mt5Status.selectionId || sourceAt > polled.at) {
          const confirmed = closeObservation ? await observedMt5Closes(state, id,
            copyCloseCandidates(closeObservation.rows, rows), rows, sourceAt, copying) : [];
          closes = updateMt5Closes(state, id, rows, confirmed, sourceAt, now);
        }
        closeObservation = { at: sourceAt, rows };
      }
      nextSource = { ...nextSource, sourceAt, single, closeObservation, rows: [...observed.values()].slice(-1000) };
      note = "Watching for new positions in the SignalStart tab.";
    }

    const renewing = existing.some(order => order.signalId === id && canStillSend(order, now));
    if (renewing) {
      orders = existing.map(order => {
        if (order.signalId !== id || !canStillSend(order, now)) return order;
        const row = openRows.get(order.rowKey);
        if (continuous && row && matchesOrder(order, row)) return order;
        const reason = !verified ? "Source stopped providing current observations."
          : !continuous ? "Source observation continuity was lost."
          : row ? "Source volume, direction, symbol or SL/TP changed before delivery."
          : "Source trade is no longer visible, open and unambiguous.";
        return { ...order, cancelled: true, status: "review", reason };
      });
    }
    if (copying && openRows.size && orders.some(order => order.signalId === id && !order.sourceGroup &&
        sameRecipient(order, { account, server }) && openRows.get(order.rowKey)?.group)) {
      orders = orders.map(order => {
        const group = order.signalId === id && !order.sourceGroup && sameRecipient(order, { account, server })
          ? openRows.get(order.rowKey)?.group : "";
        return group ? { ...order, sourceGroup: group } : order;
      });
    }
    if (added.size) {
      const active = orders.filter(order => canStillSend(order, now)).length;
      let capacity = MT5_ACTIVE_LIMIT - active;
      const fresh = [];
      for (const row of newestFirst) {
        const order = added.get(row);
        if (!order) continue;
        if (order.status === "detected" && capacity-- <= 0) {
          note = "Trade queue full. Some new positions were skipped.";
          fresh.push({ ...order, status: "skipped", reason: "Trade queue full when this position was detected." });
        } else {
          fresh.push(order);
        }
      }
      const combined = [...orders, ...fresh];
      const current = combined.filter(order => canStillSend(order, now));
      const currentOrders = new Set(current);
      const history = new Set(combined.filter(order => !currentOrders.has(order)).slice(-(MT5_HISTORY_LIMIT - current.length)));
      orders = combined.filter(order => currentOrders.has(order) || history.has(order));
    }
    if (orders.length === existing.length && orders.every((order, index) => order === existing[index])) orders = existing;
    if (symbolTradeNumbers !== previousNumbers || (copying && note !== state.mt5Trades?.notes?.[id]) || orders !== existing || closes !== savedCloses) {
      await chrome.storage.local.set({ mt5Trades: { ...state.mt5Trades, orders,
        ...(closes !== savedCloses && { closes }),
        notes: copying ? { ...state.mt5Trades?.notes, [id]: note } : state.mt5Trades?.notes ?? {},
        ...(symbolTradeNumbers !== previousNumbers && {
          symbolTradeNumbers: { ...state.mt5Trades?.symbolTradeNumbers, [id]: symbolTradeNumbers }
        }) } });
    }
    copySources.set(id, nextSource);
    if (orders !== existing) await syncMt5ReceiptAlarm(orders, pollMinutesFromSettings(state.settings));
    if (orders !== existing || renewing || closes !== savedCloses || symbolTradeNumbers !== previousNumbers)
      void mt5Bridge.publish().catch(console.warn);
    return { ok: true };
  });
}

function observeDirectionStats(payload, documentId, tabId) {
  return serializeTradeCopy(async () => {
    const { mt5DirectionSignalIds, mt5Status, mt5Connection } = await getState();
    const signalId = parseAnalysisUrl(payload.url)?.id;
    if (!mt5DirectionSignalIds.includes(signalId)) return { ok: true };
    const now = Date.now();
    const at = Math.floor(payload.capturedAt);
    if (!Number.isSafeInteger(at) || at > now + 1000 || now - at > COPY_SOURCE_TIMEOUT) return { ok: true };

    let directionSource = directionSources.get(signalId);
    if (directionSource?.polledTrade) return { ok: true };
    if (directionSource?.selectionId !== mt5Status.selectionId) directionSource = undefined;
    const previous = directionSource?.samples.at(-1);
    if (directionSource && (at <= Math.max(directionSource.lastAt, previous?.at ?? 0) ||
        (documentId !== directionSource.documentId && previous && previous.count !== -1 &&
          now - previous.at < MT5_SOURCE_LEASE_MS))) return { ok: true };

    if (!directionSource || documentId !== directionSource.documentId) {
      const samples = directionSource?.samples || [{ at: at - 1, sourceAt: 0, count: -1, pl: 0, key: "-", symbol: "-" }];
      if (previous && previous.count !== -1) {
        // A different page may have missed a close or a replacement. Break continuity before rearming.
        samples.push({ at, sourceAt: 0, count: -1, pl: 0, key: "-", symbol: "-" });
        directionSource = { signalId, selectionId: mt5Status.selectionId, documentId, tabId, samples: samples.slice(-DIRECTION_SAMPLE_LIMIT), lastAt: at };
        directionSources.set(signalId, directionSource);
        void mt5Bridge.publish().catch(console.warn);
        return { ok: true };
      }
      directionSource = { signalId, selectionId: mt5Status.selectionId, documentId, tabId, samples, lastAt: 0 };
      directionSources.set(signalId, directionSource);
    }
    directionSource.lastAt = at;

    const { count, pl } = payload;
    const sourceAt = Math.floor(payload.sourceAt);
    let key = "-", symbol = "-";
    if (count === 1 && typeof payload.key === "string") {
      try {
        const [date, instrument] = JSON.parse(payload.key);
        if (typeof date === "string" && /^[0-9/:. -]{4,35}$/.test(date) &&
            globalThis.SignalStartTradeReader.validSymbol(instrument)) {
          key = date;
          symbol = instrument.toUpperCase();
        }
      } catch {}
    }
    const fresh = Number.isSafeInteger(sourceAt) && sourceAt > 0 && sourceAt <= at && now - sourceAt < MT5_SOURCE_LEASE_MS;
    const validStats = fresh && Number.isSafeInteger(count) && count >= 0 && count <= 1000 &&
      Number.isFinite(pl) && Math.abs(pl) <= 1e12 && (count !== 1 || key !== "-");
    const observed = copySources.get(signalId);
    const single = count === 1 && observed?.documentId === documentId && observed.sourceAt === sourceAt &&
      observed.single?.group === JSON.stringify([key, symbol]) ? observed.single : null;
    // With verified copying armed, only a matching row with a hidden side can enter the estimator.
    const valid = validStats && (count !== 1 || !mt5Connection?.copyTrades || single?.side === 0);
    const replaced = valid && single && directionSource.positionKey && single.key !== directionSource.positionKey;
    if (valid && !replaced && previous?.sourceAt === sourceAt && previous.count === count &&
        previous.key === key && previous.symbol === symbol) return { ok: true };
    const newest = directionSource.samples.at(-1);
    const continuousTime = !previous || sourceAt > previous.sourceAt;
    if (valid && continuousTime && !replaced) {
      // Keep every fresh single-position sample for the synchronized P/L and quote comparison.
      if (count !== 1 && newest?.count === count && sourceAt - newest.sourceAt < 5000) return { ok: true };
      if (single || count !== 1) directionSource.positionKey = single?.key;
      directionSource.samples.push({ at, sourceAt, count, pl, key, symbol, tradeIndex: single?.tradeIndex ?? 0 });
    } else if (newest?.count !== -1) {
      directionSource.positionKey = undefined;
      directionSource.samples.push({ at, sourceAt: 0, count: -1, pl: 0, key: "-", symbol: "-" });
    } else if (previous) return { ok: true };
    directionSource.samples = directionSource.samples.filter(item => now - item.at < DIRECTION_RETENTION_MS).slice(-DIRECTION_SAMPLE_LIMIT);
    void mt5Bridge.publish().catch(console.warn);
    return { ok: true };
  });
}

async function recordEstimateNote(state, id, at, text) {
  if (!at || state.mt5Trades?.estimateNotes?.[id]?.at > at) return;
  state.mt5Trades = { ...state.mt5Trades, estimateNotes: { ...state.mt5Trades?.estimateNotes, [id]: { at, text } } };
  await chrome.storage.local.set({ mt5Trades: state.mt5Trades });
}

async function observePolledTrade(signal, stats, capturedAt, {
  previousSampleAt = 0, previousKeys = [], openingAt = 0, expected, mixedEnabled = false
} = {}) {
  return serializeTradeCopy(async () => {
    const state = await getState();
    const { id } = signal;
    if (!state.mt5DirectionSignalIds.includes(id)) return;
    const { selectionId } = state.mt5Status;
    const at = Math.floor(capturedAt);
    const now = Date.now();
    if (openingAt && state.mt5Trades?.estimateNotes?.[id]?.at > openingAt) return;
    if (at > now + 1000 || now - at >= COPY_SOURCE_TIMEOUT || (expected && now - openingAt >= COPY_SOURCE_TIMEOUT))
      return recordEstimateNote(state, id, openingAt, "Estimate skipped. The opening observation arrived too late.");
    if (expected) {
      const current = state.signals[id];
      const keys = expected.openTradeKeys ?? current.openTradeKeys;
      if (current.openTrades !== expected.openTrades || stats.openTrades !== expected.openTrades ||
          (keys && JSON.stringify(stats.openTradeKeys) !== JSON.stringify(keys)))
        return recordEstimateNote(state, id, openingAt, "Estimate skipped. The refresh could not confirm the same opening.");
    }
    let source = directionSources.get(id);
    if (source?.selectionId !== selectionId) source = undefined;
    let trade = source?.polledTrade;
    const previous = pollCloseSources.get(id);
    const currentMixed = mixedDirectionSources.get(id);
    const mixed = currentMixed?.selectionId === selectionId ? currentMixed : null;
    if (at <= (previous?.at ?? 0) || at <= (source?.lastAt ?? 0))
      return recordEstimateNote(state, id, openingAt, "Estimate refresh superseded by a newer SignalStart observation.");
    const rows = validateCopyRows(stats.copyRows, stats.openTrades);
    if (!rows) {
      if (mixed) {
        mixedDirectionSources.delete(id);
        void mt5Bridge.publish().catch(console.warn);
      }
      // A partial response for the same count can recover on the next follow-up.
      if (trade && !openingAt && (stats.openTrades == null || stats.openTrades === trade.count)) return;
      if (trade && interruptPolledTrade(source, at)) void mt5Bridge.publish().catch(console.warn);
      await recordEstimateNote(state, id, openingAt, "Estimate skipped. The Open Trades table did not supply identifiable rows.");
      return previousSampleAt ? "incomplete" : undefined;
    }

    const continuedMixed = mixed && mixedEnabled && Number.isFinite(stats.floatingValue) && at <= mixed.checkUntil &&
      matchesMixedOpening(mixed, rows) ? mixed : null;
    if (mixed && !continuedMixed) {
      // Revoke the opening before publishing any closes observed with this changed basket.
      mixedDirectionSources.delete(id);
      void mt5Bridge.publish().catch(console.warn);
    }
    const live = copySources.get(id)?.closeObservation;
    const prior = previous?.selectionId === selectionId && previous.at < at ? previous : null;
    const baseline = live && live.at < at && live.at > (prior?.at ?? 0) ? live : prior;
    const candidates = baseline ? copyCloseCandidates(baseline.rows, rows) : { rows: [], groups: [] };
    const identifiable = rows.every(row => row.group);
    const openGroups = identifiable ? new Set(rows.map(row => row.group)) : null;
    if (identifiable) {
      for (const group of previousKeys) {
        if (!openGroups.has(group)) candidates.groups.push(group);
      }
    }
    const missing = trade && identifiable ? trade.entries.filter(entry => !openGroups.has(entry.group)) : [];
    candidates.groups.push(...missing.map(entry => entry.group));
    if (mixed && openGroups && !openGroups.has(mixed.entry.group)) candidates.groups.push(mixed.entry.group);
    const confirmed = await observedMt5Closes(state, id, candidates, rows, at, state.mt5Connection?.copyTrades);
    const closes = updateMt5Closes(state, id, rows, confirmed, at, now);
    if (closes !== state.mt5Trades?.closes && (closes.length || state.mt5Trades?.closes)) {
      state.mt5Trades = { ...state.mt5Trades, closes };
      await chrome.storage.local.set({ mt5Trades: state.mt5Trades });
      void mt5Bridge.publish().catch(console.warn);
    }
    pollCloseSources.set(id, { selectionId, at, rows });
    const basket = directionBasketKey(rows);
    const basketSymbol = directionBasketSymbol(rows);
    const multiSymbol = mixedEnabled && !basketSymbol && new Set(rows.map(row => row.symbol.toUpperCase())).size > 1;
    if (mixed || multiSymbol) {
      await observeMixedOpening(state, signal, source, rows, stats.floatingValue, at,
        { mixed: continuedMixed, multiSymbol, previousSampleAt, previousKeys, openingAt });
      if (multiSymbol && !trade) return;
    }
    if (openingAt && !previousSampleAt)
      await recordEstimateNote(state, id, openingAt, "Estimate skipped. The previous open-trade count was too old or unavailable.");
    if (previousSampleAt && !multiSymbol && (!trade || trade.basket !== basket)) {
      const added = basketSymbol && addedDirectionRows(rows, previousKeys, signal.openTrades);
      if (!added || !Number.isFinite(stats.floatingValue)) {
        const reason = !basketSymbol ? "The rows must have identifiable trades on the same symbol."
          : !added ? "The refresh could not match the new trades against the previous open rows."
          : "The source did not supply floating P/L for the opening.";
        await recordEstimateNote(state, id, openingAt, `Estimate skipped. ${reason}`);
        if (!trade) return "incomplete";
      } else {
        const opening = await preparePolledOpening(state, signal, source, rows, added, basketSymbol, previousSampleAt, openingAt);
        if (opening.length) {
          let windowMs = 0;
          try {
            windowMs = await mt5Bridge.estimateFollowUpMs(state.mt5Status);
            if (!windowMs) throw new Error("Check EstimateFollowUpSeconds in the EA inputs.");
          } catch (error) {
            await recordEstimateNote(state, id, openingAt, `Estimate skipped. ${error.message}`);
          }
          if (windowMs) {
            const samples = source?.samples.filter(sample => sample.at < at) ?? [];
            source = { selectionId, samples, lastAt: at - 1 };
            const batch = added.length > 1 ? `${signal.openTrades}|${
              opening.slice(1).map(entry => `${entry.key}=${entry.tradeIndex}`).join(";") || "-"}` : "";
            source.polledTrade = trade = { entries: opening, batch, basket, symbol: basketSymbol, count: rows.length,
              opened: at, checkUntil: at + windowMs };
            directionSources.set(id, source);
          }
        }
      }
    }
    if (!trade || at <= source.lastAt) return;
    const pl = stats.floatingValue;
    if (basket === trade.basket && basketSymbol === trade.symbol && !trade.interrupted &&
        !rows.some(row => row.side !== 0 && trade.entries.some(entry => entry.group === row.group)) &&
        Number.isFinite(pl) && at <= trade.checkUntil) {
      source.lastAt = at;
      const first = trade.entries[0];
      const polledOpening = at === trade.opened;
      source.samples.push({ at, sourceAt: at, count: rows.length, pl, key: first.key, symbol: trade.symbol,
        tradeIndex: first.tradeIndex, polledOpening, batch: polledOpening ? trade.batch : "" });
    } else {
      if (missing.length === trade.entries.length) source.polledTrade = undefined;
      if (rows.length === 0) {
        source.lastAt = at;
        source.samples.push({ at, sourceAt: at, count: 0, pl: 0, key: "-", symbol: "-" });
      } else if (!interruptPolledTrade(source, at, trade)) return;
    }
    source.samples = source.samples.filter(sample => now - sample.at < DIRECTION_RETENTION_MS).slice(-DIRECTION_SAMPLE_LIMIT);
    void mt5Bridge.publish().catch(console.warn);
    schedulePolledTradeCheck(signal, source.polledTrade);
  });
}

async function preparePolledOpening(state, signal, source, rows, added, symbol, previousSampleAt, openingAt,
  singleOpeningNote = "Opening queued for direction estimation in MT5.") {
  const { id } = signal;
  // A fresh flat-to-one transition in the live feed may already have authorized this position.
  if (rows.length === 1 && source?.samples.some((sample, i, samples) => sample.at >= previousSampleAt &&
      sample.count === 1 && samples[i - 1]?.count === 0 &&
      sample.sourceAt - samples[i - 1].sourceAt <= MT5_SOURCE_LEASE_MS &&
      JSON.stringify([sample.key, sample.symbol]) === rows[0].group)) {
    await recordEstimateNote(state, id, openingAt, "Opening is already in the live estimate feed.");
    return [];
  }
  const groups = new Map();
  for (const row of rows) {
    const group = groups.get(row.group) ?? { count: 0, visible: false };
    group.count++;
    group.visible ||= row.side !== 0;
    groups.set(row.group, group);
  }
  const trades = state.mt5Trades || {};
  const indices = trades.symbolTradeNumbers?.[id] || {};
  let lastIndex = indices[symbol] ?? 0;
  const live = copySources.get(id);
  const verifiedGroups = live?.sourceAt >= previousSampleAt && state.mt5Connection?.copyTrades
    ? new Set([...live.openRows.values()].map(row => row.group)) : new Set();
  const { byOpening, newestFirst } = orderNewTrades(added);
  const matches = new Map();
  for (const row of byOpening) {
    const group = groups.get(row.group);
    // Multiple additions need independent close links. A single count increase can use the existing group close.
    if (group.visible || (added.length > 1 && group.count !== 1)) continue;
    const [key] = JSON.parse(row.group);
    if (!/^[0-9/:. -]{4,35}$/.test(key)) continue;
    const known = live?.rows?.find(item => item.key === row.key);
    if (verifiedGroups.has(row.group)) continue;
    const tradeIndex = group.count === 1 && known?.tradeIndex > 0 ? known.tradeIndex : ++lastIndex;
    matches.set(row, { group: row.group, key, tradeIndex });
  }
  if (lastIndex !== (indices[symbol] ?? 0)) state.mt5Trades = { ...trades, symbolTradeNumbers: {
    ...trades.symbolTradeNumbers, [id]: { ...indices, [symbol]: lastIndex }
  } };
  const entries = newestFirst.map(row => matches.get(row)).filter(Boolean);
  const note = entries.length === 0 ? "Estimate skipped. The new trades had visible sides or could not be identified separately."
    : added.length === 1 ? singleOpeningNote
    : `${entries.length} of ${added.length} openings queued for direction estimation in MT5.`;
  await recordEstimateNote(state, id, openingAt, note);
  return entries;
}

async function readMixedDirectionSetting(status) {
  if (status?.state !== "ready") return false;
  return mt5Bridge.mixedDirectionEnabled(status).catch(() => false);
}

function nextMixedBaseline(previous, stats, at, maxGap) {
  if (!stats.openTrades || !Number.isFinite(stats.floatingValue)) return null;
  const rows = validateCopyRows(stats.copyRows, stats.openTrades);
  if (!rows?.every(row => row.group)) return null;
  const basket = directionBasketKey(rows);
  const last = previous?.samples?.at(-1)?.at;
  const samples = previous?.basket === basket && last < at && at - last <= maxGap
    ? previous.samples.filter(sample => at - sample.at <= MIXED_BASELINE_AGE) : [];
  return { basket, samples: [...samples, { at, pl: stats.floatingValue }].slice(-MIXED_BASELINE_LIMIT) };
}

function matchesMixedOpening(trade, rows) {
  return directionBasketKey(rows) === trade.basket &&
    rows.some(row => row.group === trade.entry.group && row.side === 0);
}

async function observeMixedOpening(state, signal, source, rows, pl, at, {
  mixed, multiSymbol, previousSampleAt, previousKeys, openingAt
}) {
  const { id } = signal;
  if (mixed) {
    mixed.samples = [...mixed.samples, { at, pl }].slice(-MIXED_FOLLOWUP_LIMIT);
    void mt5Bridge.publish().catch(console.warn);
    return;
  }
  if (!multiSymbol || !openingAt) return;
  const skip = reason => recordEstimateNote(state, id, openingAt, `Mixed-symbol estimate skipped. ${reason}`);
  if (!previousSampleAt || !Number.isFinite(pl) || !rows.every(row => row.group))
    return skip("A recent complete Open Trades and P/L reading is needed.");
  const added = addedDirectionRows(rows, previousKeys, signal.openTrades);
  if (added?.length !== 1 || rows.filter(row => row.group === added[0].group).length !== 1)
    return skip("Exactly one new trade must be identifiable.");
  const [candidate] = added;
  if (candidate.side !== 0) return skip("The new trade has a visible side and can use verified copying.");
  const oldRows = rows.filter(row => row !== candidate);
  const oldSymbols = [...new Set(oldRows.map(row => row.symbol.toUpperCase()))].sort();
  if (oldSymbols.length > 4) return skip("The existing trades span more than four symbols.");
  const baseline = signal.mixedDirectionBaseline;
  const maxGap = pollMinutesFromSettings(state.settings) * 60_000 + MT5_DELIVERY_GRACE_MS;
  const samples = Array.isArray(baseline?.samples) && baseline.basket === directionBasketKey(oldRows) ? baseline.samples.filter(sample =>
    sample.at < at && at - sample.at <= MIXED_BASELINE_AGE) : [];
  if (samples.length < oldSymbols.length + 5 || at - samples.at(-1).at > maxGap)
    return skip("Waiting for enough recent P/L readings from the same existing trades.");
  let windowMs;
  try { windowMs = await mt5Bridge.estimateFollowUpMs(state.mt5Status); }
  catch (error) { return skip(error.message); }
  if (!windowMs) return skip("Check EstimateFollowUpSeconds in the EA inputs.");
  const symbol = candidate.symbol.toUpperCase();
  const [entry] = await preparePolledOpening(state, signal, source, rows, added, symbol, previousSampleAt, openingAt,
    "Opening queued for mixed-symbol direction estimation in MT5.");
  if (!entry) return;
  const next = { mixed: true, selectionId: state.mt5Status.selectionId, basket: directionBasketKey(rows),
    count: rows.length, symbol, entry, oldSymbols, baseline: samples, samples: [{ at, pl }],
    opened: at, checkUntil: at + windowMs };
  mixedDirectionSources.set(id, next);
  void mt5Bridge.publish().catch(console.warn);
  schedulePolledTradeCheck(signal, next);
}

function interruptPolledTrade(source, at, trade = source.polledTrade) {
  source.lastAt = at;
  if (trade.interrupted) return false;
  trade.interrupted = true;
  source.samples.push({ at, sourceAt: 0, count: -1, pl: 0, key: "-", symbol: "-" });
  return true;
}

function schedulePolledTradeCheck(signal, trade) {
  const activeTrade = () => trade.mixed ? mixedDirectionSources.get(signal.id) : directionSources.get(signal.id)?.polledTrade;
  if (!trade || trade.timer || Date.now() + POLL_TRADE_RECHECK_MS >= trade.checkUntil ||
      trade.interrupted) return;
  trade.timer = setTimeout(async () => {
    const current = await getState();
    if (Date.now() >= trade.checkUntil || trade.interrupted ||
        activeTrade() !== trade || !current.mt5DirectionSignalIds.includes(signal.id)) return;
    try {
      const checkedAt = observationTime();
      const stats = await fetchWatchedStats(signal.url, { includeCopyRows: true, includeHistory: false });
      trade.timer = undefined;
      if (activeTrade() !== trade) return;
      if (stats.openTrades !== trade.count && validateCopyRows(stats.copyRows, stats.openTrades)) {
        // A complete follow-up can see a close between regular polls. Commit that count so
        // the next opening is compared with the trades that were actually still open.
        await savePolledSignal(signal, stats, checkedAt, { monitorTrade: true, historyChecked: false, mixedEnabled: !!trade.mixed });
      } else {
        await observePolledTrade(signal, stats, checkedAt, { mixedEnabled: !!trade.mixed });
      }
    } catch (error) {
      console.warn("SignalStart trade follow-up failed", error);
    } finally {
      if (activeTrade() === trade) {
        if (trade.timer === timer) trade.timer = undefined;
        schedulePolledTradeCheck(signal, trade);
      }
    }
  }, POLL_TRADE_RECHECK_MS);
  const timer = trade.timer;
  timer.unref?.();
}

function recordMt5Results(destination, delivered, results) {
  return serializeTradeCopy(async () => {
    const { settings, mt5Trades, mt5Status } = await getState();
    if (mt5Status?.selectionId !== destination.id || !mt5Trades?.orders?.length) return;
    const offered = new Map(delivered.map(order => [order.id, order]));
    const receipts = new Map(results.map(receipt => [receipt.id, receipt]));
    const now = Date.now();
    let changed = false;
    const orders = mt5Trades.orders.map(order => {
      const sent = offered.get(order.id);
      if (!needsReceipt(order) || !sameRecipient(order, destination)) return order;
      const receipt = receipts.get(order.id);
      // File reads can finish while another result is being committed. Never regress confirmed progress.
      if (receipt && (order.filledLots ?? 0) > (receipt.filledLots ?? 0)) return order;
      const status = receipt?.status || (sent?.execute && order.status === "detected" ? "sent" : order.status);
      let next = receipt ? { ...order, ...receipt, status } : { ...order, status };
      if (["detected", "sent"].includes(status) && (order.cancelled || now >= (order.expiresAt || order.at + 30_000))) {
        next = status === "sent" ? { ...next, status: "review", reason: "No MT5 receipt. Check the terminal before placing another order." }
          : { ...next, status: "skipped", reason: order.cancelled ? "Trade copying was changed." : "Trade expired before delivery." };
      }
      if (!receipt && status === "pending" && now - order.at >= MT5_RECEIPT_AGE) {
        next = { ...next, status: "review", reason: "No final broker receipt. Check order history." };
      }
      if (["status", "ticket", "reason", "filledLots", "remainingLots"].some(field => next[field] !== order[field])) changed = true;
      return next;
    });
    if (changed) {
      await chrome.storage.local.set({ mt5Trades: { ...mt5Trades, orders } });
      // Remove terminal outcomes from the next snapshot without interrupting EA reconciliation.
      void mt5Bridge.publish();
    }
    await syncMt5ReceiptAlarm(orders, pollMinutesFromSettings(settings));
  });
}

async function queueMt5Alert(state, signal, decision, { waitForWrite = false } = {}) {
  if (!mt5Bridge || state.mt5Status?.state !== "ready" || state.monitoringPaused ||
      state.settings.notificationsEnabled === false || !mt5SelectedSignals(state).length) return false;
  const id = crypto.randomUUID();
  await serializeTradeCopy(async () => {
    const { mt5Alerts } = await getState();
    await chrome.storage.local.set({ mt5Alerts: [...mt5Alerts.slice(-99), {
      id, at: Date.now(), signalId: signal.id,
      title: `${signal.name}: ${decision.title}`, message: decision.message
    }] });
  });
  const publishing = mt5Bridge.publish();
  if (waitForWrite) {
    const status = await publishing;
    if (!status?.alertIds?.includes(id)) throw new Error(status?.error || "Could not write the test alert to the MT5 trade folder.");
  } else {
    void publishing.catch(console.warn);
  }
  return true;
}

async function testMt5() {
  const state = await getState();
  const [signal] = mt5SelectedSignals(state);
  if (!signal || state.mt5Status?.state !== "ready") throw new Error("Connect the MT5 trade folder first.");
  if (state.monitoringPaused) throw new Error("Monitoring is paused. Reopen the extension popup to resume.");
  if (!await queueMt5Alert(state, signal, { title: "MT5 test alert", message: "Test from SignalStart Watcher." },
    { waitForWrite: true })) {
    throw new Error("Enable 'desktop notifications' on this extension to mirror alerts to MT5.");
  }
  return { ok: true };
}

function activeSettings(stored) {
  const settings = Object.fromEntries(Object.entries(DEFAULT_SETTINGS).map(
    ([key, value]) => [key, stored?.[key] ?? value]
  ));
  settings.maxPreviousTradeCountAgeMinutes = previousTradeCountAgeMinutes(settings.maxPreviousTradeCountAgeMinutes);
  return settings;
}

function setSettings(changes = {}) {
  const work = settingsWriteQueue.then(async () => {
    const data = await chrome.storage.local.get(STORAGE_KEYS.settings);
    const stored = data[STORAGE_KEYS.settings] || {};
    await chrome.storage.local.set({
      [STORAGE_KEYS.settings]: { ...stored, ...activeSettings({ ...stored, ...changes }) }
    });
  });
  settingsWriteQueue = work.catch(() => {});
  return work;
}

function updateSignals(change, storageUpdates = {}) {
  const work = signalWriteQueue.then(async () => {
    const { signals, settings, monitoringPaused, mt5Connection } = await getState();
    const afterSave = [];
    const result = await change(signals, settings, afterSave, monitoringPaused);
    if (result?.save) {
      await chrome.storage.local.set({ ...storageUpdates, [STORAGE_KEYS.signals]: signals });
      updateBadge(signals);
      if (mt5SignalIds(mt5Connection).length) void mt5Bridge.publish();
    }
    return { signals, value: result?.value, afterSave };
  });
  signalWriteQueue = work.catch(() => {});
  return work.then(async result => {
    for (const task of result.afterSave) await task();
    return { signals: result.signals, value: result.value };
  });
}

async function hasOffscreenDocument() {
  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [OFFSCREEN_URL.href]
    });
    return contexts.length > 0;
  }
  const clients = await self.clients.matchAll();
  return clients.some((client) => client.url === OFFSCREEN_URL.href);
}

async function ensureOffscreen() {
  if (offscreenCreating) {
    await offscreenCreating;
    return;
  }
  offscreenCreating = (async () => {
    if (await hasOffscreenDocument()) return;
    try {
      await chrome.offscreen.createDocument({
        url: OFFSCREEN_URL.pathname.slice(1),
        reasons: ["AUDIO_PLAYBACK"],
        justification: "Play a sound for SignalStart desktop notifications."
      });
    } catch (error) {
      const message = String(error?.message || error);
      if (message.includes("single offscreen document")) return;
      if (await hasOffscreenDocument()) return;
      throw error;
    }
  })().finally(() => {
    offscreenCreating = null;
  });
  await offscreenCreating;
}

function enabledSignals(signals) {
  return Object.values(signals).filter((signal) => signal.enabled !== false);
}

async function pauseMonitoring() {
  await serializeTradeCopy(async () => {
    const { mt5Connection, mt5Trades } = await getState();
    const ids = new Set(mt5SignalIds(mt5Connection));
    await chrome.storage.local.set({ monitoringPaused: "browser", ...(mt5Bridge ? { mt5Alerts: [] } : {}),
      ...(ids.size ? { mt5Trades: resetCopySources(ids, mt5Trades) } : {}) });
  });
  void mt5Bridge?.publish();
  for (const controller of activeFetches) controller.abort();
  await syncWatchingRuntime();
}

function refreshBrowserPresence() {
  const work = windowSyncQueue.then(async () => {
    const windows = await chrome.windows.getAll({ windowTypes: ["normal", "popup"] });
    if (!windows.length) {
      await pauseMonitoring();
      return;
    }
    const { monitoringPaused } = await chrome.storage.local.get("monitoringPaused");
    if (monitoringPaused) {
      await chrome.storage.local.set({ monitoringPaused: "" });
      await syncWatchingRuntime();
      await mt5Bridge?.resume();
    }
  });
  windowSyncQueue = work.catch(() => {});
  return work;
}

async function fetchWatchedStats(url, options = {}) {
  const controller = new AbortController();
  activeFetches.add(controller);
  const timeout = setTimeout(() => controller.abort(new DOMException("SignalStart check timed out.", "TimeoutError")),
    SIGNAL_FETCH_TIMEOUT);
  try {
    return await fetchSignalStats(url, { ...options, signal: controller.signal });
  } catch (error) {
    throw controller.signal.aborted ? controller.signal.reason : error;
  } finally {
    clearTimeout(timeout);
    activeFetches.delete(controller);
  }
}

function syncWatchingRuntime() {
  const work = runtimeSyncQueue.then(async () => {
    const { signals, settings, monitoringPaused } = await getState();
    if (!monitoringPaused && enabledSignals(signals).length) {
      const minutes = pollMinutesFromSettings(settings);
      const alarm = await chrome.alarms.get(ALARM_NAME);
      if (!alarm || alarm.periodInMinutes !== minutes) {
        const when = Date.now() + minutes * 60_000;
        await chrome.alarms.create(ALARM_NAME, { when, periodInMinutes: minutes });
        mt5PollDueAt = when;
      } else if (Number.isFinite(alarm.scheduledTime)) {
        mt5PollDueAt = Math.trunc(alarm.scheduledTime);
      }
      return;
    }
    await chrome.alarms.clear(ALARM_NAME);
    mt5PollDueAt = 0;
    if (offscreenCreating) await offscreenCreating;
    if (await hasOffscreenDocument()) {
      await chrome.offscreen.closeDocument();
    }
  });
  runtimeSyncQueue = work.catch(() => {});
  return work;
}

function updateBadge(signals) {
  const watched = enabledSignals(signals);
  if (!watched.length) {
    chrome.action.setBadgeText({ text: "" });
    return;
  }
  const live = watched.find((signal) => !isZero(signal.floatingValue));
  if (live) {
    const abs = Math.abs(live.floatingValue);
    const text =
      abs >= 100 ? String(Math.round(live.floatingValue)) : abs.toFixed(abs >= 10 ? 0 : 1);
    chrome.action.setBadgeBackgroundColor({
      color: live.floatingValue < 0 ? "#c0392b" : "#1bbc9b"
    });
    chrome.action.setBadgeText({ text: text.slice(0, 4) });
    return;
  }
  chrome.action.setBadgeBackgroundColor({ color: "#7f8c8d" });
  chrome.action.setBadgeText({ text: "0" });
}

async function playAlertSound() {
  await ensureOffscreen();
  const response = await chrome.runtime.sendMessage({ type: "PLAY_SOUND" });
  if (response?.error) throw new Error(response.error);
  if (response?.ok !== true) throw new Error("No response from the alert sound handler.");
}

function notificationIdFor(signal) {
  return `ss-pl-${signal.id}-${crypto.randomUUID()}`;
}

async function notify(
  signal,
  decision,
  settings,
  notificationId = notificationIdFor(signal),
  { reportSoundErrors = false } = {}
) {
  if (settings.notificationsEnabled === false) return false;
  const iconPath = chrome.runtime.getManifest?.().icons?.["128"] ?? "icons/icon128.png";
  await chrome.notifications.create(notificationId, {
    type: "basic",
    iconUrl: chrome.runtime.getURL(iconPath),
    title: `${signal.name}: ${decision.title}`,
    message: decision.message,
    priority: 2
  });
  if (settings.playSound) {
    try {
      await playAlertSound();
    } catch (error) {
      if (reportSoundErrors) {
        throw new Error(`Notification created, but sound failed: ${error?.message || String(error)}`);
      }
      console.warn("Could not play alert sound", error);
    }
  }
  return true;
}

async function testNotification() {
  const { settings, monitoringPaused } = await getState();
  if (monitoringPaused) throw new Error("Monitoring is paused. Reopen the extension popup to resume.");
  if (settings.notificationsEnabled === false) {
    throw new Error("Enable notifications in Alerts first.");
  }
  if (await chrome.notifications.getPermissionLevel() === "denied") {
    throw new Error("Chrome has blocked this extension's notifications.");
  }
  await notify(
    { name: "SignalStart Watcher" },
    { title: "Test notification", message: "This is a test alert from SignalStart Watcher." },
    settings,
    `ss-test-${Date.now()}`,
    { reportSoundErrors: true }
  );
  return { ok: true };
}

function observationTime() {
  return performance.timeOrigin + performance.now();
}

function applyStats(signal, stats, settings, source, afterSave, startedAt, historyChecked = source === "poll") {
  const now = observationTime();
  const observedAt = startedAt ?? (Number.isFinite(stats.capturedAt) ? Math.min(stats.capturedAt, now) : now);
  // A live update can supersede one part of an in-flight poll.
  const floatingSampleAt = signal.floatingSampleAt === undefined ? signal.sampleAt : signal.floatingSampleAt;
  const tradesSampleAt = signal.openTradesSampleAt === undefined ? signal.sampleAt : signal.openTradesSampleAt;
  const useFloating = Number.isFinite(stats.floatingValue) && observedAt >= (floatingSampleAt ?? 0);
  const useTrades = Number.isSafeInteger(stats.openTrades) && stats.openTrades >= 0 &&
    observedAt >= (tradesSampleAt ?? 0);
  const useHistory = source === "poll" && stats.latestClosedTrade?.closedAt > (signal.latestClosedTrade?.closedAt ?? 0);
  if (!useFloating && !useTrades && !useHistory) return null;

  const count = useTrades ? stats.openTrades : signal.openTrades;
  const tradeKeys = useTrades
    ? globalThis.SignalStartTradeReader.validateOpenTradeKeys(stats.openTradeKeys, count)
      ?? (count === signal.openTrades ? signal.openTradeKeys : null)
    : signal.openTradeKeys;
  let tradeSymbols = signal.openTradeSymbols;
  if (useTrades && stats.openTradeSymbols !== undefined)
    tradeSymbols = globalThis.SignalStartTradeReader.validateOpenTradeSymbols(stats.openTradeSymbols, count);
  else if (useTrades && count !== signal.openTrades) tradeSymbols = undefined;
  const previous = {
    floatingValue: signal.floatingValue,
    floatingDisplay: signal.floatingDisplay,
    openTrades: signal.openTrades,
    openTradeKeys: signal.openTradeKeys
  };
  const next = {
    floatingValue: useFloating ? stats.floatingValue : signal.floatingValue,
    floatingDisplay: useFloating ? stats.floatingDisplay : signal.floatingDisplay,
    openTrades: count,
    openTradeKeys: tradeKeys
  };
  const decision = evaluateAlert(previous, next, settings);
  const duplicateAlert =
    decision.shouldAlert &&
    decision.kind !== "open-trades" &&
    signal.lastAlertAt &&
    Date.now() - signal.lastAlertAt < 5000 &&
    signal.lastKind === decision.kind &&
    signal.floatingDisplay === next.floatingDisplay &&
    signal.openTrades === next.openTrades;
  const updated = {
    ...signal,
    name: tidyName(stats.name, signal.name),
    ...next,
    openTradeKeys: tradeKeys ?? null,
    openTradeSymbols: tradeSymbols,
    latestClosedTrade: useHistory ? stats.latestClosedTrade : signal.latestClosedTrade,
    historyCheckedAt: historyChecked ? Math.max(signal.historyCheckedAt ?? 0, observedAt) : signal.historyCheckedAt,
    freshness: stats.freshness || signal.freshness,
    lastCheckedAt: Date.now(),
    sampleAt: Math.max(observedAt, signal.sampleAt ?? 0),
    floatingSampleAt: useFloating ? observedAt : floatingSampleAt ?? null,
    openTradesSampleAt: useTrades ? observedAt : tradesSampleAt ?? null,
    lastSource: observedAt >= (signal.sampleAt ?? 0) ? source : signal.lastSource,
    lastChangePercent: useFloating
      ? percentChange(previous.floatingValue, next.floatingValue) : signal.lastChangePercent,
    error: null
  };
  if (decision.shouldAlert && !duplicateAlert) {
    afterSave.push(async () => {
      const current = await getState();
      const tracked = current.signals[signal.id];
      if (current.monitoringPaused || !tracked || tracked.enabled === false) return;
      const latestDecision = evaluateAlert(previous, next, current.settings);
      if (!latestDecision.shouldAlert) return;
      const [desktop, telegram, mt5] = await Promise.allSettled([
        notify(updated, latestDecision, current.settings),
        sendTelegramAlert(updated, latestDecision, async () => {
          const state = await getState();
          const watched = state.signals[signal.id];
          return !state.monitoringPaused && watched && watched.enabled !== false
            && evaluateAlert(previous, next, state.settings).kind === latestDecision.kind;
        }),
        queueMt5Alert(current, updated, latestDecision)
      ]);
      const delivered = desktop.value === true || telegram.value === true || mt5.value === true;
      const failures = [];
      if (desktop.status === "rejected") failures.push(`Desktop notification failed: ${desktop.reason.message}`);
      if (telegram.status === "rejected") failures.push(`Telegram notification failed: ${telegram.reason.message}`);
      if (mt5.status === "rejected") failures.push(`MT5 notification failed: ${mt5.reason.message}`);
      if (delivered || failures.length) {
        await updateSignals(currentSignals => {
          const current = currentSignals[signal.id];
          if (!current || current.floatingSampleAt !== updated.floatingSampleAt ||
              current.openTradesSampleAt !== updated.openTradesSampleAt) return { save: false };
          if (failures.length) current.error = failures.join(" ");
          if (delivered) {
            current.lastAlertAt = Date.now();
            current.lastKind = latestDecision.kind;
          }
          return { save: true };
        });
      }
      if (desktop.status === "rejected") throw desktop.reason;
    });
  }
  return updated;
}

function backfillMt5History(selected, now, pollMinutes) {
  if (historyBackfill || pollingPromise) return;
  const retryBefore = now - pollMinutes * 60_000;
  const { validSymbol } = globalThis.SignalStartTradeReader;
  const missing = selected.filter(signal => !validSymbol(signal.latestClosedTrade?.symbol) && !sourceTradeSymbols(signal).length &&
    (signal.historyCheckedAt ?? 0) <= retryBefore);
  if (!missing.length) return;

  historyBackfill = (async () => {
    for (let index = 0; index < missing.length; index += 3) {
      if ((await getState()).monitoringPaused) break;
      await Promise.all(missing.slice(index, index + 3).map(async ({ id, url }) => {
        const checkedAt = observationTime();
        const stats = await fetchWatchedStats(url).catch(() => null);
        // History only updates the panel cache. It cannot create an alert or a copy order.
        await updateSignals((currentSignals, settings, afterSave, paused) => {
          const current = currentSignals[id];
          if (paused || current?.url !== url || current.enabled === false ||
              (current.historyCheckedAt ?? 0) > checkedAt) return { save: false };
          const latest = stats?.latestClosedTrade;
          currentSignals[id] = { ...current, historyCheckedAt: checkedAt,
            latestClosedTrade: latest && (!validSymbol(current.latestClosedTrade?.symbol) || latest.closedAt > current.latestClosedTrade.closedAt)
              ? latest : current.latestClosedTrade };
          return { save: true };
        });
      }));
    }
  })().catch(console.warn).finally(() => { historyBackfill = undefined; });
}

function pollAll() {
  if (!pollingPromise) {
    pollingPromise = runPollAll().then(async () => {
      if (!mt5Bridge) return;
      const { mt5Connection, monitoringPaused } = await getState();
      if (monitoringPaused || !mt5SignalIds(mt5Connection).length) return;
      const alarm = await chrome.alarms.get(ALARM_NAME);
      if (Number.isFinite(alarm?.scheduledTime)) mt5PollDueAt = Math.trunc(alarm.scheduledTime);
      mt5PollCompletedAt = Date.now();
      await mt5Bridge.publish();
    }).finally(() => {
      pollingPromise = null;
    });
  }
  return pollingPromise;
}

async function runPollAll() {
  const { signals, monitoringPaused, mt5DirectionSignalIds, mt5Status } = await getState();
  const directionIds = new Set(mt5DirectionSignalIds);
  if (monitoringPaused) return;
  const watched = enabledSignals(signals);
  if (!watched.length) {
    updateBadge(signals);
    await syncWatchingRuntime();
    return;
  }
  const mixedEnabled = directionIds.size > 0 && await readMixedDirectionSetting(mt5Status);
  for (let index = 0; index < watched.length; index += 3) {
    if ((await getState()).monitoringPaused) break;
    await Promise.all(watched.slice(index, index + 3).map(signal => pollSignal(signal, directionIds.has(signal.id), mixedEnabled)));
  }
}

function directionBasketKey(rows) {
  return JSON.stringify(rows.map(row => row.key).sort());
}

function directionBasketSymbol(rows) {
  const symbol = rows?.[0]?.symbol.toUpperCase();
  if (!symbol || !rows.every(row => row.group && row.symbol.toUpperCase() === symbol)) return "";
  const visibleSides = new Set(rows.map(row => row.side).filter(Boolean));
  return visibleSides.size <= 1 ? symbol : "";
}

function addedDirectionRows(rows, previousKeys, previousCount) {
  if (previousKeys.length !== previousCount || rows.length <= previousCount) return null;
  const remaining = new Map();
  for (const key of previousKeys) remaining.set(key, (remaining.get(key) ?? 0) + 1);
  const added = [];
  for (const row of rows) {
    const count = remaining.get(row.group);
    if (count === 1) remaining.delete(row.group);
    else if (count > 1) remaining.set(row.group, count - 1);
    else added.push(row);
  }
  return remaining.size ? null : added;
}

async function panelDirectionSample(stats, at) {
  if (!stats.openTrades || !Number.isFinite(stats.floatingValue)) return null;
  const rows = validateCopyRows(stats.copyRows, stats.openTrades);
  const symbol = directionBasketSymbol(rows);
  if (!symbol) return null;
  const [row] = rows;
  const groups = rows.map(item => item.group).sort();
  let key = row.key;
  if (rows.length > 1) {
    const members = directionBasketKey(rows);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(members));
    key = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  }
  return { at, symbol, key, groups, pl: stats.floatingValue };
}

function observePolledCount(signal, stats, settings, at, expected, mixedEnabled = false) {
  const count = expected?.openTrades ?? stats.openTrades;
  const openingAt = Number.isSafeInteger(signal.openTrades) && count > signal.openTrades
    ? Math.floor(expected?.openTradesSampleAt ?? at) : 0;
  const previousAt = signal.openTradesSampleAt ?? signal.sampleAt;
  const maxAge = Math.max(previousTradeCountAgeMinutes(settings.maxPreviousTradeCountAgeMinutes) * 60_000,
    pollMinutesFromSettings(settings) * 60_000 + MT5_DELIVERY_GRACE_MS);
  const opening = openingAt && Number.isFinite(previousAt) &&
    openingAt > previousAt && openingAt - previousAt <= maxAge;
  const previousKeys = signal.openTradeKeys?.length === signal.openTrades ? signal.openTradeKeys : [];
  return observePolledTrade(signal, stats, at, {
    previousSampleAt: opening ? previousAt : 0, previousKeys, openingAt, expected, mixedEnabled
  }).catch(console.warn);
}

async function recheckMt5Opening(signal, updated, settings) {
  const openingAt = Math.floor(updated.openTradesSampleAt);
  try {
    const { mt5DirectionSignalIds, mt5Status } = await getState();
    if (!mt5DirectionSignalIds.includes(signal.id)) return;
    const mixedEnabled = await readMixedDirectionSetting(mt5Status);
    if (Date.now() - openingAt >= COPY_SOURCE_TIMEOUT) {
      await observePolledCount(signal, {}, settings, observationTime(), updated);
      return;
    }
    // Confirm the opening before the next scheduled poll can replace its baseline.
    const stats = await fetchWatchedStats(signal.url, { includeCopyRows: true, includeHistory: false });
    await observePolledCount(signal, stats, settings, observationTime(), updated, mixedEnabled);
  } catch (error) {
    if (error.name === "AbortError") return;
    await serializeTradeCopy(async () => {
      const state = await getState();
      if (state.mt5DirectionSignalIds.includes(signal.id))
        await recordEstimateNote(state, signal.id, openingAt, `Estimate skipped. Could not refresh the opening. ${error.message}`);
    }).catch(console.warn);
  }
}

async function savePolledSignal(signal, stats, startedAt, { monitorTrade, historyChecked = true, mixedEnabled = false }) {
  const panelSample = monitorTrade ? await panelDirectionSample(stats, Date.now()) : null;
  await updateSignals((currentSignals, settings, afterSave, paused) => {
    if (paused) return { save: false };
    const current = currentSignals[signal.id];
    if (!current || current.enabled === false) return { save: false };
    const updated = applyStats(current, stats, settings, "poll", afterSave, startedAt, historyChecked);
    if (!updated) return { save: false };
    if (monitorTrade && updated.openTradesSampleAt === startedAt) {
      updated.panelDirection = updated.floatingSampleAt === startedAt ? panelSample : null;
      if (mixedEnabled) {
        const maxGap = pollMinutesFromSettings(settings) * 60_000 + MT5_DELIVERY_GRACE_MS;
        updated.mixedDirectionBaseline = updated.floatingSampleAt === startedAt
          ? nextMixedBaseline(current.mixedDirectionBaseline, stats, Math.floor(startedAt), maxGap) : null;
      } else if (current.mixedDirectionBaseline) {
        delete updated.mixedDirectionBaseline;
      }
      const notificationTasks = afterSave.splice(0);
      afterSave.push(() => Promise.all([
        observePolledCount(current, stats, settings, startedAt, undefined, mixedEnabled).then(status =>
          status === "incomplete" && recheckMt5Opening(current, updated, settings)),
        ...notificationTasks.map(task => task())
      ]));
    }
    currentSignals[signal.id] = updated;
    return { save: true };
  });
}

async function pollSignal(signal, monitorTrade, mixedEnabled) {
  const startedAt = observationTime();
  const options = { includeCopyRows: monitorTrade };
  let sampleAt = startedAt;
  try {
    let stats;
    try {
      stats = await fetchWatchedStats(signal.url, options);
    } catch (error) {
      if (error.name !== "TimeoutError") throw error;
      const delay = SIGNAL_FETCH_RETRY_DELAY_MS + Math.floor(Math.random() * SIGNAL_FETCH_RETRY_DELAY_MS);
      await new Promise(resolve => setTimeout(resolve, delay));
      const { signals, monitoringPaused } = await getState();
      const current = signals[signal.id];
      if (monitoringPaused || current?.url !== signal.url || current.enabled === false) return;
      sampleAt = observationTime();
      stats = await fetchWatchedStats(signal.url, options);
    }
    await savePolledSignal(signal, stats, sampleAt, { monitorTrade, mixedEnabled });
  } catch (error) {
    if (error.name === "AbortError") return;
    await updateSignals((currentSignals, settings, afterSave, paused) => {
      if (paused) return { save: false };
      const current = currentSignals[signal.id];
      if (!current || current.enabled === false) return { save: false };
      if (current.sampleAt >= startedAt) {
        return { save: false };
      }
      currentSignals[signal.id] = {
        ...current,
        error: error.message || "Poll failed",
        panelDirection: null,
        lastCheckedAt: Date.now()
      };
      return { save: true };
    });
  }
}

async function addSignal(input) {
  let parsed = parseAnalysisUrl(input.url || input);
  if (!parsed && input.id && input.url) {
    parsed = parseAnalysisUrl(input.url);
  }
  if (!parsed) {
    throw new Error("Open or paste a SignalStart analysis URL like /analysis/name/123456");
  }
  await updateSignals((currentSignals) => {
    const existing = currentSignals[parsed.id];
    currentSignals[parsed.id] = existing
      ? {
          ...existing,
          enabled: true,
          name: tidyName(input.name, existing.name),
          error: null
        }
      : createTrackedSignal({
          id: parsed.id,
          name: input.name,
          url: parsed.url,
          slug: parsed.slug
        });
    return { save: true };
  });
  await syncWatchingRuntime();
  if ((await getState()).monitoringPaused) return (await getState()).signals[parsed.id];
  const startedAt = observationTime();
  try {
    const stats = await fetchWatchedStats(parsed.url);
    await updateSignals((currentSignals, settings, afterSave, paused) => {
      if (paused) return { save: false };
      const current = currentSignals[parsed.id];
      if (!current || current.enabled === false) return { save: false };
      const updated = applyStats(current, stats, settings, "poll", afterSave, startedAt);
      if (!updated) return { save: false };
      currentSignals[parsed.id] = updated;
      return { save: true };
    });
  } catch (error) {
    if (error.name === "AbortError") return (await getState()).signals[parsed.id];
    await updateSignals((currentSignals, settings, afterSave, paused) => {
      if (paused) return { save: false };
      const current = currentSignals[parsed.id];
      if (!current || current.enabled === false) return { save: false };
      if (current.sampleAt >= startedAt) {
        return { save: false };
      }
      current.error = error.message || "Could not read signal stats yet";
      return { save: true };
    });
  }
  return (await getState()).signals[parsed.id];
}

async function removeSignal(id) {
  await serializeTradeCopy(async () => {
    const { mt5Connection, mt5Trades } = await getState();
    const selected = mt5SignalIds(mt5Connection);
    const updates = {};
    if (selected.includes(id)) {
      const signalIds = selected.filter(selectedId => selectedId !== id);
      const { copyTrades } = mt5Connection;
      updates.mt5Connection = { signalIds, ...(signalIds.length && copyTrades ? { copyTrades: true, armId: mt5Connection.armId } : {}) };
      updates.mt5Trades = resetCopySources(new Set([id]), mt5Trades);
    }
    await updateSignals(currentSignals => {
      delete currentSignals[id];
      return { save: true };
    }, updates);
  });
  await syncWatchingRuntime();
}

async function setSignalEnabled(id, enabled) {
  await serializeTradeCopy(async () => {
    const { mt5Connection, mt5Trades } = await getState();
    const selected = mt5SignalIds(mt5Connection).includes(id);
    const updates = !enabled && selected ? { mt5Trades: resetCopySources(new Set([id]), mt5Trades) } : {};
    await updateSignals(currentSignals => {
      if (!currentSignals[id]) return { save: false };
      currentSignals[id].enabled = Boolean(enabled);
      return { save: true };
    }, updates);
    if (enabled && selected) void mt5Bridge.resume();
  });
  await syncWatchingRuntime();
  if (enabled) {
    await pollAll();
  }
}

async function handleLiveStats(payload) {
  const parsed = parseAnalysisUrl(payload.url);
  if (!parsed) return;
  await updateSignals((signals, settings, afterSave, paused) => {
    if (paused) return { save: false };
    const signal = signals[parsed.id];
    if (!signal || signal.enabled === false) return { save: false };
    const updated = applyStats(signal, payload, settings, "live", afterSave);
    if (!updated) return { save: false };
    if (updated.mixedDirectionBaseline && (updated.openTrades !== signal.openTrades ||
        JSON.stringify(updated.openTradeKeys) !== JSON.stringify(signal.openTradeKeys))) {
      delete updated.mixedDirectionBaseline;
    }
    if (mt5Bridge && Number.isSafeInteger(signal.openTrades) && updated.openTrades > signal.openTrades) {
      const notifications = afterSave.splice(0);
      afterSave.push(() => Promise.all([recheckMt5Opening(signal, updated, settings), ...notifications.map(task => task())]));
    }
    signals[parsed.id] = updated;
    return { save: true };
  });
}

async function bootstrap({ persistDefaults = false, poll = true } = {}) {
  if (bootstrapPromise) return bootstrapPromise;
  bootstrapPromise = (async () => {
    await refreshBrowserPresence();
    const { signals } = await getState();
    if (persistDefaults) {
      await setSettings();
    }
    await syncWatchingRuntime();
    if (mt5Bridge) {
      const state = await getState();
      await syncMt5ReceiptAlarm(state.mt5Trades?.orders || [], pollMinutesFromSettings(state.settings));
      if (!poll && !state.monitoringPaused) {
        backfillMt5History(mt5SelectedSignals(state), Date.now(), pollMinutesFromSettings(state.settings));
      }
      if (poll || mt5SignalIds(state.mt5Connection).length) await mt5Bridge.publish();
    }
    if (poll && enabledSignals(signals).length) {
      await pollAll();
    }
    updateBadge((await getState()).signals);
  })().finally(() => {
    bootstrapPromise = null;
  });
  return bootstrapPromise;
}

chrome.runtime.onInstalled.addListener(() => {
  bootstrap({ persistDefaults: true });
});

chrome.runtime.onStartup.addListener(() => {
  void bootstrap().then(() => mt5Bridge?.publish()).catch(console.warn);
  checkForUpdate();
});

function checkForUpdate() {
  if (!updateCheck) {
    updateCheck = (async () => {
      try {
        const status = await installAvailableUpdate();
        if (status === "installed") chrome.runtime.reload();
        return { status };
      } catch (error) {
        return { error: error.message || String(error) };
      }
    })().finally(() => { updateCheck = null; });
  }
  return updateCheck;
}

chrome.windows.onRemoved.addListener(() => {
  refreshBrowserPresence().catch(error => console.warn("Could not pause monitoring", error));
});
chrome.windows.onCreated.addListener(() => {
  refreshBrowserPresence().catch(error => console.warn("Could not resume monitoring", error));
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) void pollAll().catch(console.warn);
  else if (alarm.name === MT5_RECEIPT_ALARM && mt5Bridge) {
    void getState().then(async ({ settings, mt5Trades }) => {
      await syncMt5ReceiptAlarm(mt5Trades?.orders || [], pollMinutesFromSettings(settings));
      await mt5Bridge.publish();
    }).catch(console.warn);
  }
});

chrome.notifications.onClicked.addListener(async (notificationId) => {
  if (notificationId === MT5_PERMISSION_NOTIFICATION) {
    await chrome.tabs.create({ url: POPUP_URL });
    return;
  }
  if (notificationId.startsWith("ss-test-")) return;
  const { signals } = await getState();
  const match = notificationId.match(/^ss-pl-(\d+)/);
  const signal = match ? signals[match[1]] : enabledSignals(signals)[0];
  if (!signal) return;
  await chrome.tabs.create({ url: signal.url });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const respond = (promise) => {
    promise.then(sendResponse).catch((error) => {
      sendResponse({ error: error.message || String(error) });
    });
    return true;
  };

  switch (message?.type) {
    case "GET_STATE":
      return respond(getState());
    case "RESUME_MONITORING":
      return respond(refreshBrowserPresence().then(async () => {
        if (sender.url === POPUP_URL && mt5Bridge) {
          await mt5Bridge.publish();
          // Publishing queues receipt reconciliation. Let it commit before the popup reads the results.
          await copyQueue;
        }
        return { ok: true };
      }));
    case "CHECK_FOR_UPDATE":
      if (!UPDATE_PAGES.includes(sender.url)) return false;
      return respond(checkForUpdate());
    case "ADD_SIGNAL":
      return respond(addSignal(message.payload).then((signal) => ({ signal })));
    case "REMOVE_SIGNAL":
      return respond(removeSignal(message.id).then(() => ({ ok: true })));
    case "SET_ENABLED":
      return respond(
        setSignalEnabled(message.id, message.enabled).then(() => ({ ok: true }))
      );
    case "SAVE_SETTINGS":
      return respond(setSettings(message.settings).then(async () => {
        await syncWatchingRuntime();
        if (mt5Bridge) {
          const { settings, mt5Trades } = await getState();
          await syncMt5ReceiptAlarm(mt5Trades?.orders || [], pollMinutesFromSettings(settings));
          void mt5Bridge.publish();
        }
        return { ok: true };
      }));
    case "POLL_NOW":
      return respond(pollAll().then(() => ({ ok: true })));
    case "TEST_NOTIFICATION":
      return respond(testNotification());
    case "GET_TELEGRAM":
    case "BEGIN_TELEGRAM":
    case "FINISH_TELEGRAM":
    case "TOGGLE_TELEGRAM":
    case "DISCONNECT_TELEGRAM":
    case "TEST_TELEGRAM":
      if (sender.url !== POPUP_URL) return false;
      return respond(handleTelegramMessage(message));
    case "CONNECT_MT5":
    case "SET_MT5":
    case "TEST_MT5":
      if (!mt5Bridge) return respond(Promise.reject(new Error("The MT5 connection is currently unavailable.")));
      if (sender.url !== POPUP_URL) return false;
      if (message.type === "CONNECT_MT5") {
        if (message.selectionId !== undefined) {
          return respond(serializeTradeCopy(async () => {
            const { mt5Connection, mt5Trades } = await getState();
            if (mt5Connection?.copyTrades) throw new Error("Turn off trade copying before changing folders.");
            await mt5Bridge.selectFolder(message.selectionId, async () => {
              if (!mt5Connection) return;
              const ids = new Set(mt5SignalIds(mt5Connection));
              await chrome.storage.local.set({
                mt5Connection: { ...mt5Connection, copyTrades: false },
                mt5Trades: resetCopySources(ids, mt5Trades)
              });
            });
            const status = await mt5Bridge.publish();
            return status?.state === "ready" ? { ok: true }
              : { applied: !status?.folderCleared, error: status?.error || "Could not verify the selected MT5 folder." };
          }));
        }
        return respond(mt5Bridge.resume().then(async mt5Status => {
          mt5Status ??= (await getState()).mt5Status;
          return mt5Status?.state === "ready" ? { ok: true } : { error: mt5Status?.error || "Choose the MT5 trade folder." };
        }));
      }
      return respond(message.type === "SET_MT5" ? configureMt5(message) : testMt5());
    case "TICK":
      pollAll();
      return false;
    case "LIVE_STATS":
    case "LIVE_MT5_TRADES":
    case "LIVE_MT5_DIRECTION":
      try {
        const origin = new URL(sender.url || "");
        if (origin.protocol !== "https:" ||
            !["www.signalstart.com", "signalstart.com"].includes(origin.hostname) ||
            parseAnalysisUrl(origin.href)?.id !== parseAnalysisUrl(message.payload?.url)?.id) {
          return respond(Promise.reject(new Error("Untrusted SignalStart page.")));
        }
      } catch {
        return respond(Promise.reject(new Error("Untrusted SignalStart page.")));
      }
      if (message.type === "LIVE_MT5_DIRECTION") {
        if (!mt5Bridge || sender.frameId !== 0 || !sender.documentId) return false;
        return respond(observeDirectionStats(message.payload, sender.documentId, sender.tab?.id));
      }
      if (message.type === "LIVE_MT5_TRADES") {
        if (!mt5Bridge || sender.frameId !== 0 || !sender.documentId) return false;
        return respond(observeMt5Trades(message.payload, sender.documentId, sender.tab?.id));
      }
      return respond(handleLiveStats(message.payload || {}).then(() => ({ ok: true })));
    default:
      return false;
  }
});

chrome.tabs?.onRemoved?.addListener(tabId => {
  if (!mt5Bridge) return;
  if (![...directionSources.values(), ...copySources.values()].some(source => source.tabId === tabId)) return;
  void serializeTradeCopy(async () => {
    for (const [id, source] of directionSources) {
      if (source.tabId === tabId) directionSources.delete(id);
    }
    const ids = new Set([...copySources].filter(([, source]) => source.tabId === tabId).map(([id]) => id));
    if (ids.size) {
      const { mt5Trades } = await getState();
      await chrome.storage.local.set({ mt5Trades: resetCopySources(ids, mt5Trades) });
    }
    void mt5Bridge.publish().catch(console.warn);
  });
});

bootstrap({ poll: !manifest?.name?.endsWith(" (dev)") });
