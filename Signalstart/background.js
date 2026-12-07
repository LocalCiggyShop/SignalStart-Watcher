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
  percentChange
} from "./shared.js";
import { installAvailableUpdate } from "./browser-updater.js";
import { handleTelegramMessage, sendTelegramAlert } from "./telegram.js";
import { createMt5FileBridge, mt5Available, mt5CheckMinutes, mt5SignalIds, MT5_DELIVERY_GRACE_MS,
  MT5_MAX_MINUTES, MT5_SOURCE_LEASE_MS } from "./mt5-file-bridge.js";
import { COPY_SOURCE_TIMEOUT, copyOrder, newCopyRows, sortNewTrades, sourceTradeSymbols, validateCopyRows } from "./trade-copy.js";

const ALARM_NAME = "signalstart-poll";
const MT5_ACTIVE_LIMIT = 100;
const MT5_RECEIPT_LIMIT = 100;
const MT5_HISTORY_LIMIT = 500;
const MT5_RECEIPT_AGE = 7 * 86_400_000;
const SIGNAL_FETCH_TIMEOUT = 12_000;
const MT5_PERMISSION_NOTIFICATION = "signalstart-mt5-folder-permission";
const MT5_RECEIPT_ALARM = "signalstart-mt5-receipts";
const OFFSCREEN_URL = new URL("./offscreen.html", import.meta.url);
const POPUP_URL = new URL("./popup.html", import.meta.url).href;
const UPDATE_PAGES = ["popup.html", "updates.html"].map(page => new URL(page, import.meta.url).href);
let pollingPromise = null;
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
let directionSource;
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
  const [firstSelectedId] = mt5SignalIds(data.mt5Connection);
  const directionSignalId = data.mt5Status?.state === "ready" && data.monitoringPaused !== "browser" &&
    signals[firstSelectedId] && signals[firstSelectedId].enabled !== false ? firstSelectedId : "";
  return {
    signals,
    settings: activeSettings(storedSettings),
    monitoringPaused: data.monitoringPaused === "browser" ? "browser" : "",
    ...(mt5Bridge ? {
      mt5Connection: data.mt5Connection && { ...data.mt5Connection,
        copyTrades: !!data.mt5Connection.checkMinutes && data.mt5Connection.copyTrades === true &&
          data.mt5Status?.state === "ready" && !!data.mt5Status.armId &&
          data.mt5Connection.armId === data.mt5Status.armId },
      mt5DirectionSignalId: directionSignalId,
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
  const [signal] = selected;
  if (directionSource && (directionSource.signalId !== state.mt5DirectionSignalId ||
      directionSource.selectionId !== destination.id)) directionSource = undefined;
  const checkMinutes = mt5CheckMinutes(state.mt5Connection);
  const now = Date.now();
  backfillMt5History(selected, now, pollMinutesFromSettings(state.settings));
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
  const batch = Math.floor(now / (checkMinutes * 60_000)) % batchCount;
  const start = batch * MT5_RECEIPT_LIMIT;
  const orders = [...executable, ...reconcile.slice(start, start + MT5_RECEIPT_LIMIT)];
  return {
    panelSignals: [...new Set(mt5SignalIds(state.mt5Connection))]
      .map(id => state.signals[id]).filter(Boolean).map(signal => ({
        ...signal, enabled: !state.monitoringPaused && signal.enabled !== false,
        copying: copying && active.has(signal.id)
      })),
    directionFeed: {
      signalId: state.mt5DirectionSignalId,
      samples: directionSource?.samples.filter(sample => now - sample.at < DIRECTION_RETENTION_MS) || []
    },
    checkMinutes, orders, hasUnresolved: unresolved.length > 0,
    signal: signal && Number.isFinite(signal.floatingValue) ? signal : null,
    notificationsEnabled: selected.length > 0 && state.settings.notificationsEnabled !== false,
    alerts: selected.length ? state.mt5Alerts.filter(alert => now - alert.at < checkMinutes * 60_000 + MT5_DELIVERY_GRACE_MS) : []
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
  for (const id of ids) {
    copySources.delete(id);
    delete notes[id];
  }
  const orders = (trades?.orders || []).map(order =>
    ids.has(order.signalId) && ["detected", "sent"].includes(order.status) ? { ...order, cancelled: true } : order);
  return { ...trades, notes, orders };
}

function configureMt5({ signalIds, checkMinutes, copyTrades }) {
  return serializeTradeCopy(async () => {
    const { signals, mt5Connection, mt5Status, mt5Trades } = await getState();
    const previous = mt5SignalIds(mt5Connection);
    if (!Array.isArray(signalIds) || signalIds.some(id => typeof id !== "string" || !/^\d{1,19}$/.test(id) ||
        !signals[id] || (signals[id].enabled === false && !previous.includes(id)))) {
      throw new Error("Choose active watched signals for MT5.");
    }
    if (!Number.isInteger(checkMinutes) || checkMinutes < 1 || checkMinutes > MT5_MAX_MINUTES) {
      throw new Error(`Use a check interval between 1 and ${MT5_MAX_MINUTES} minutes.`);
    }
    const selected = [...new Set(signalIds)];
    const armed = selected.length > 0 && copyTrades === true;
    if (armed && !mt5Connection?.copyTrades && mt5Status?.state !== "ready") {
      throw new Error("Connect the MT5 trade folder before enabling copying.");
    }
    const removed = new Set(previous.filter(id => !armed || !mt5Connection?.copyTrades || !selected.includes(id)));
    const trades = removed.size ? resetCopySources(removed, mt5Trades) : mt5Trades;
    await chrome.storage.local.set({
      mt5Connection: { signalIds: selected, checkMinutes, ...(armed ? { copyTrades: true, armId: mt5Status.armId } : {}) },
      ...(!selected.length ? { mt5Alerts: [] } : {}),
      ...(trades ? { mt5Trades: trades } : {})
    });
    const published = await mt5Bridge.publish();
    await syncMt5ReceiptAlarm(trades?.orders || [], checkMinutes);
    if (published?.state !== "ready" && (armed || mt5Connection?.copyTrades)) {
      const carrier = published?.error ? ` ${published.error}` : "";
      return { applied: true, error: armed
        ? `Copying is off. Restore the MT5 connection and enable it again.${carrier}`
        : `Copying is off here. The last MT5 file may still authorize orders for up to 30 seconds.${carrier}` };
    }
    return { ok: true };
  });
}

function observeMt5Trades(payload, documentId, tabId) {
  return serializeTradeCopy(async () => {
    const state = await getState();
    const id = parseAnalysisUrl(payload.url)?.id;
    const signal = state.signals[id];
    const copying = state.mt5Connection?.copyTrades && mt5SignalIds(state.mt5Connection).includes(id);
    if (state.monitoringPaused || (!copying && state.mt5DirectionSignalId !== id) ||
        !signal || signal.enabled === false) return { ok: true };
    const source = copySources.get(id);
    const now = Date.now();
    const observedAt = Math.floor(payload.capturedAt);
    if (!Number.isFinite(payload.capturedAt) || observedAt > now + 1000 || now - observedAt >= COPY_SOURCE_TIMEOUT ||
        (source && observedAt <= source.observedAt)) return { ok: true };
    const recentSource = source && now - source.observedAt < COPY_SOURCE_TIMEOUT;
    if (recentSource && source.documentId !== documentId && source.rows &&
        now - source.sourceAt < MT5_SOURCE_LEASE_MS) return { ok: true };

    const sourceAt = Math.floor(payload.sourceAt);
    const verified = payload.online === true && Number.isFinite(payload.sourceAt) &&
      sourceAt <= observedAt && now - sourceAt < MT5_SOURCE_LEASE_MS;
    const rows = verified ? validateCopyRows(payload.rows, payload.count) : null;
    const existing = state.mt5Trades?.orders || [];
    let note = verified ? "Waiting for a complete Open Trades table with identifiable rows."
      : "Copying paused for this signal. Waiting for a fresh SignalStart update.";
    let orders = existing;
    const continuous = rows && recentSource && source.documentId === documentId && source.rows &&
      sourceAt >= source.sourceAt && sourceAt - source.sourceAt <= MT5_SOURCE_LEASE_MS &&
      observedAt - source.sourceAt < MT5_SOURCE_LEASE_MS;
    const openRows = new Map();
    const newRows = continuous ? sortNewTrades(newCopyRows(source.rows, rows)) : [];
    const lastNumber = state.mt5Trades?.tradeNumbers?.[id] ?? 0;
    let tradeNumber = lastNumber;
    const knownNumbers = new Map(continuous ? source.rows.filter(row => row.tradeIndex).map(row => [row.key, row.tradeIndex]) : []);
    const { account, server } = state.mt5Status;
    const existingIds = new Set(existing.filter(order => sameRecipient(order, { account, server })).map(order => order.id));
    const added = [];
    for (const row of newRows) {
      const order = await copyOrder(id, row, observedAt);
      if (existingIds.has(order.id)) continue;
      if (!row.key.startsWith("ambiguous:")) knownNumbers.set(row.key, ++tradeNumber);
      if (copying) added.push({ ...order, rowKey: row.key, tradeIndex: knownNumbers.get(row.key) ?? 0,
        expiresAt: observedAt + mt5CheckMinutes(state.mt5Connection) * 60_000 + MT5_DELIVERY_GRACE_MS,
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
      nextSource = { ...nextSource, sourceAt, single, rows: [...observed.values()].slice(-1000) };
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
    if (added.length) {
      const active = orders.filter(order => canStillSend(order, now)).length;
      let capacity = MT5_ACTIVE_LIMIT - active;
      const fresh = added.map(order => {
        if (order.status !== "detected" || capacity-- > 0) return order;
        note = "Trade queue full. Some new positions were skipped.";
        return { ...order, status: "skipped", reason: "Trade queue full when this position was detected." };
      });
      if (fresh.length) {
        const combined = [...orders, ...fresh];
        const current = combined.filter(order => canStillSend(order, now));
        const currentOrders = new Set(current);
        const history = new Set(combined.filter(order => !currentOrders.has(order)).slice(-(MT5_HISTORY_LIMIT - current.length)));
        orders = combined.filter(order => currentOrders.has(order) || history.has(order));
      }
    }
    if (orders.length === existing.length && orders.every((order, index) => order === existing[index])) orders = existing;
    if (tradeNumber !== lastNumber || (copying && note !== state.mt5Trades?.notes?.[id]) || orders !== existing) {
      await chrome.storage.local.set({ mt5Trades: { ...state.mt5Trades, orders,
        notes: copying ? { ...state.mt5Trades?.notes, [id]: note } : state.mt5Trades?.notes ?? {},
        tradeNumbers: { ...state.mt5Trades?.tradeNumbers, [id]: tradeNumber } } });
    }
    copySources.set(id, nextSource);
    if (orders !== existing) await syncMt5ReceiptAlarm(orders, mt5CheckMinutes(state.mt5Connection));
    if (orders !== existing || renewing) void mt5Bridge.publish().catch(console.warn);
    return { ok: true };
  });
}

function observeDirectionStats(payload, documentId, tabId) {
  return serializeTradeCopy(async () => {
    const { mt5DirectionSignalId, mt5Status } = await getState();
    const signalId = parseAnalysisUrl(payload.url)?.id;
    if (!mt5DirectionSignalId || signalId !== mt5DirectionSignalId) return { ok: true };
    const now = Date.now();
    const at = Math.floor(payload.capturedAt);
    if (!Number.isSafeInteger(at) || at > now + 1000 || now - at > COPY_SOURCE_TIMEOUT) return { ok: true };

    if (directionSource?.selectionId !== mt5Status.selectionId || directionSource?.signalId !== signalId) {
      directionSource = undefined;
    }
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
        void mt5Bridge.publish().catch(console.warn);
        return { ok: true };
      }
      directionSource = { signalId, selectionId: mt5Status.selectionId, documentId, tabId, samples, lastAt: 0 };
    }
    directionSource.lastAt = at;

    const { count, pl } = payload;
    const sourceAt = Math.floor(payload.sourceAt);
    let key = "-", symbol = "-";
    if (count === 1 && typeof payload.key === "string") {
      try {
        const [date, instrument] = JSON.parse(payload.key);
        if (typeof date === "string" && /^[0-9/:. -]{4,35}$/.test(date) &&
            typeof instrument === "string" && /^[A-Za-z0-9][A-Za-z0-9._#& -]{0,39}$/.test(instrument)) {
          key = date;
          symbol = instrument;
        }
      } catch {}
    }
    const fresh = Number.isSafeInteger(sourceAt) && sourceAt > 0 && sourceAt <= at && now - sourceAt < MT5_SOURCE_LEASE_MS;
    const valid = fresh && Number.isSafeInteger(count) && count >= 0 && count <= 1000 &&
      Number.isFinite(pl) && Math.abs(pl) <= 1e12 && (count !== 1 || key !== "-");
    if (valid && previous?.sourceAt === sourceAt && previous.count === count && previous.key === key && previous.symbol === symbol) return { ok: true };
    const newest = directionSource.samples.at(-1);
    const continuousTime = !previous || sourceAt > previous.sourceAt;
    if (valid && continuousTime) {
      // Preserve count and identity transitions. Thin repeated samples for the same state.
      if (newest?.count === count && newest.key === key && newest.symbol === symbol && sourceAt - newest.sourceAt < 5000) return { ok: true };
      const observed = copySources.get(signalId);
      const tradeIndex = count === 1 && observed?.documentId === documentId && observed.sourceAt === sourceAt &&
        observed.single?.group === JSON.stringify([key, symbol]) ? observed.single.tradeIndex : 0;
      directionSource.samples.push({ at, sourceAt, count, pl, key, symbol, tradeIndex });
    } else if (newest?.count !== -1) {
      directionSource.samples.push({ at, sourceAt: 0, count: -1, pl: 0, key: "-", symbol: "-" });
    } else if (previous) return { ok: true };
    directionSource.samples = directionSource.samples.filter(item => now - item.at < DIRECTION_RETENTION_MS).slice(-DIRECTION_SAMPLE_LIMIT);
    void mt5Bridge.publish().catch(console.warn);
    return { ok: true };
  });
}

function recordMt5Results(destination, delivered, results) {
  return serializeTradeCopy(async () => {
    const { mt5Connection, mt5Trades, mt5Status } = await getState();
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
    await syncMt5ReceiptAlarm(orders, mt5CheckMinutes(mt5Connection));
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
  return { ok: true, checkMinutes: mt5CheckMinutes(state.mt5Connection) };
}

function activeSettings(stored) {
  return Object.fromEntries(Object.entries(DEFAULT_SETTINGS).map(
    ([key, value]) => [key, stored?.[key] ?? value]
  ));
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

async function fetchWatchedStats(url) {
  const controller = new AbortController();
  activeFetches.add(controller);
  const timeout = setTimeout(() => controller.abort(new DOMException("SignalStart check timed out.", "TimeoutError")),
    SIGNAL_FETCH_TIMEOUT);
  try {
    return await fetchSignalStats(url, { signal: controller.signal });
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
        await chrome.alarms.create(ALARM_NAME, { periodInMinutes: minutes });
      }
      return;
    }
    await chrome.alarms.clear(ALARM_NAME);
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

function applyStats(signal, stats, settings, source, afterSave, startedAt) {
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
    historyCheckedAt: source === "poll" ? Math.max(signal.historyCheckedAt ?? 0, observedAt) : signal.historyCheckedAt,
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
    pollingPromise = runPollAll().finally(() => {
      pollingPromise = null;
    });
  }
  return pollingPromise;
}

async function runPollAll() {
  const { signals, monitoringPaused } = await getState();
  if (monitoringPaused) return;
  const watched = enabledSignals(signals);
  if (!watched.length) {
    updateBadge(signals);
    await syncWatchingRuntime();
    return;
  }
  for (let index = 0; index < watched.length; index += 3) {
    if ((await getState()).monitoringPaused) break;
    await Promise.all(watched.slice(index, index + 3).map(pollSignal));
  }
}

async function pollSignal(signal) {
  const startedAt = observationTime();
  try {
    const stats = await fetchWatchedStats(signal.url);
    await updateSignals((currentSignals, settings, afterSave, paused) => {
      if (paused) return { save: false };
      const current = currentSignals[signal.id];
      if (!current || current.enabled === false) return { save: false };
      const updated = applyStats(current, stats, settings, "poll", afterSave, startedAt);
      if (!updated) return { save: false };
      currentSignals[signal.id] = updated;
      return { save: true };
    });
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
      updates.mt5Connection = { signalIds, checkMinutes: mt5CheckMinutes(mt5Connection), ...(signalIds.length && copyTrades ? { copyTrades: true, armId: mt5Connection.armId } : {}) };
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
      await syncMt5ReceiptAlarm(state.mt5Trades?.orders || [], mt5CheckMinutes(state.mt5Connection));
      if (!poll && !state.monitoringPaused) {
        backfillMt5History(mt5SelectedSignals(state), Date.now(), pollMinutesFromSettings(state.settings));
      }
      if (poll || state.mt5Trades?.orders?.length) await mt5Bridge.publish();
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
  if (alarm.name === ALARM_NAME) pollAll();
  else if (alarm.name === MT5_RECEIPT_ALARM && mt5Bridge) {
    void getState().then(async ({ mt5Connection, mt5Trades }) => {
      await syncMt5ReceiptAlarm(mt5Trades?.orders || [], mt5CheckMinutes(mt5Connection));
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
        if (sender.url === POPUP_URL) await mt5Bridge?.publish();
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
        if (mt5Bridge) void mt5Bridge.publish();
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
  if (directionSource?.tabId === tabId) {
    void serializeTradeCopy(async () => {
      if (directionSource?.tabId !== tabId || directionSource.samples.at(-1)?.count === -1) return;
      const at = Math.max(Date.now(), directionSource.lastAt + 1);
      directionSource.samples = [...directionSource.samples, { at, sourceAt: 0, count: -1, pl: 0, key: "-", symbol: "-" }]
        .slice(-DIRECTION_SAMPLE_LIMIT);
      directionSource.lastAt = at;
      void mt5Bridge.publish().catch(console.warn);
    }).catch(console.warn);
  }
  if (![...copySources.values()].some(source => source.tabId === tabId)) return;
  void serializeTradeCopy(async () => {
    const { mt5Trades } = await getState();
    const ids = new Set([...copySources].filter(([, source]) => source.tabId === tabId).map(([id]) => id));
    if (!ids.size) return;
    await chrome.storage.local.set({ mt5Trades: resetCopySources(ids, mt5Trades) });
    void mt5Bridge.publish();
  });
});

bootstrap({ poll: !manifest?.name?.endsWith(" (dev)") });
