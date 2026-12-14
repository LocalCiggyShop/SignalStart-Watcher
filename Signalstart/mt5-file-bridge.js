import { sourceTradeSymbols } from "./trade-copy.js";

export const MT5_DEFAULT_FOLDER = "SignalStart MT5";
export const MT5_DELIVERY_GRACE_MS = 15_000;
export const MT5_SOURCE_LEASE_MS = 30_000;
const permission = { mode: "readwrite" };
const orderId = /^[a-f0-9]{28}$/;
const uuid = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
const writerIdPattern = new RegExp(`^${uuid}$`, "i");
const claimPattern = new RegExp(`^writer-${uuid}\\.claim$`, "i");
const resultsLimit = 256_000;
const receiverAttemptsOnConnect = 6;
const receiverRetryMs = 1000;
const legacyEstimateFollowUpMs = 270_000;
const maxEstimateFollowUpSeconds = 3600;
const temporaryFileErrors = new Set(["NotAllowedError", "NotReadableError", "NoModificationAllowedError",
  "AbortError", "InvalidStateError", "UnknownError"]);

export function mt5Available(manifest) {
  const name = manifest?.name;
  return name === "SignalStart Floating PL Watcher" || name?.endsWith(" (dev)") === true;
}

export function mt5SignalIds(connection) {
  const ids = Array.isArray(connection?.signalIds) ? connection.signalIds : [connection?.signalId];
  return ids.filter(id => typeof id === "string" && /^\d{1,19}$/.test(id));
}

function useFolderStore(mode, action) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("signalstart-mt5", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("setup");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const database = request.result;
      try {
        const transaction = database.transaction("setup", mode);
        const readResult = action(transaction.objectStore("setup"));
        transaction.oncomplete = () => { database.close(); resolve(readResult()); };
        transaction.onabort = () => { database.close(); reject(transaction.error || new Error("Could not save MT5 folder settings.")); };
      } catch (error) {
        database.close();
        reject(error);
      }
    };
  });
}

export function readMt5Folder() {
  return useFolderStore("readonly", store => {
    const connected = store.get("folder");
    return () => connected.result;
  });
}

export function readMt5FolderSetup() {
  return useFolderStore("readonly", store => {
    const connected = store.get("folder");
    const pending = store.get("pendingFolder");
    return () => ({ folder: connected.result?.folder, pendingFolder: pending.result });
  });
}

export function rememberMt5Folder(folder) {
  const selection = { id: crypto.randomUUID(), folder };
  return useFolderStore("readwrite", store => {
    store.put(selection, "pendingFolder");
    return () => selection;
  });
}

async function readText(folder, name, limit) {
  const handle = await folder.getFileHandle(name);
  const file = await handle.getFile();
  if (file.size > limit) throw new Error(`${name} exceeds the bridge file size limit.`);
  return file.text();
}

async function readReceiver(folder) {
  const match = (await readText(folder, "receiver.tsv", 1024)).match(/^SSB5\t([1-9]\d{0,18})\t([^\u0000-\u001f]+)(?:\r?\n)?$/);
  if (!match) {
    throw new Error("The folder needs the receiver file from the updated SignalStart EA.");
  }
  return { account: match[1], server: match[2] };
}

export function discardMt5FolderSelection(id) {
  return useFolderStore("readwrite", store => {
    const pending = store.get("pendingFolder");
    pending.onsuccess = () => {
      if (pending.result?.id === id) store.delete("pendingFolder");
    };
    return () => undefined;
  });
}

async function commitMt5Folder(selection) {
  const saved = await useFolderStore("readwrite", store => {
    const pending = store.get("pendingFolder");
    let committed = false;
    pending.onsuccess = () => {
      if (pending.result?.id !== selection.id) return;
      store.put(selection, "folder");
      store.delete("pendingFolder");
      committed = true;
    };
    return () => committed;
  });
  if (!saved) throw new Error("The folder selection changed. Choose the intended folder again.");
}

async function verifyMt5Folder(folder, attempts = 1) {
  for (let remaining = attempts; remaining > 0; remaining--) {
    if (await folder.queryPermission(permission) !== "granted") {
      throw new DOMException("Restore access to the MT5 trade folder.", "NotAllowedError");
    }
    try {
      return await readReceiver(folder);
    } catch (error) {
      if (error.name !== "NotFoundError") throw error;
      if (remaining > 1) await new Promise(resolve => setTimeout(resolve, receiverRetryMs));
    }
  }
  throw new Error(`MT5 has not written receiver.tsv in ${folder.name}. Attach the EA, press Refresh in MT5, and check that you chose its linked folder.`);
}

async function installationId(connectedWriter) {
  const { mt5WriterId } = await chrome.storage.local.get("mt5WriterId");
  const savedWriter = typeof mt5WriterId === "string" && writerIdPattern.test(mt5WriterId) ? mt5WriterId : undefined;
  if (connectedWriter && savedWriter && connectedWriter !== savedWriter) {
    throw new Error("The saved trade folder belongs to a different browser installation. Choose the intended folder again.");
  }
  const writer = await useFolderStore("readwrite", store => {
    const request = store.get("writerId");
    let id;
    request.onsuccess = () => {
      const previous = request.result;
      const legacyWriter = typeof previous === "string" && writerIdPattern.test(previous) ? previous : undefined;
      id = connectedWriter ?? savedWriter ?? legacyWriter ?? crypto.randomUUID();
      if (id !== previous) store.put(id, "writerId");
    };
    return () => id;
  });
  // The handle requires IndexedDB. Keep its ownership ID in extension storage too.
  if (mt5WriterId !== writer) await chrome.storage.local.set({ mt5WriterId: writer });
  return writer;
}

async function fileIfPresent(folder, name) {
  try {
    return await folder.getFileHandle(name);
  } catch (error) {
    if (error.name !== "NotFoundError") throw error;
  }
}

async function claims(folder) {
  const found = [];
  for await (const name of folder.keys()) {
    if (claimPattern.test(name)) found.push(name);
  }
  return found;
}

async function verifyWriter({ folder, writer }, allowClaim) {
  const name = `writer-${writer}.claim`;
  let owners = await claims(folder);
  const conflict = new Error("Another browser installation owns this MT5 folder. Use a different folder or follow the transfer instructions.");
  if (owners.some(owner => owner !== name)) throw conflict;
  if (!owners.length) {
    if (!allowClaim) throw new Error("The folder ownership marker is missing. Choose the MT5 trade folder again.");
    if (await fileIfPresent(folder, `snapshot-${writer}.tsv`) || await fileIfPresent(folder, `direction-${writer}.tsv`) ||
        await fileIfPresent(folder, `signals-${writer}.tsv`) || await fileIfPresent(folder, `schedule-${writer}.tsv`)) {
      throw new Error("A SignalStart file already exists without its ownership marker. Preserve it and follow the transfer instructions.");
    }
    // Different installations create different entries, then scan again before writing.
    await folder.getFileHandle(name, { create: true });
    owners = await claims(folder);
    if (owners.length !== 1 || owners[0] !== name) {
      await folder.removeEntry(name).catch(() => {});
      throw conflict;
    }
  }
  const claim = await folder.getFileHandle(name);
  if ((await claim.getFile()).size !== 0) throw new Error("The MT5 folder ownership marker has an invalid format.");
}

async function verifySnapshot(handle, account, server, allowEmpty = false) {
  if (handle) {
    const file = await handle.getFile();
    if (allowEmpty && !file.size) return;
    const [head, tail] = await Promise.all([
      file.slice(0, 1024).text(), file.slice(-128).text()
    ]);
    const fields = head.split(/\r?\n/, 1)[0].split("\t");
    if (file.size > 196608 || fields.length !== 10 || fields[0] !== "SSB5" || fields[1] !== "5" ||
        fields[8] !== account || fields[9] !== server || !/^[a-f0-9-]{36}$/.test(fields[5]) ||
        !tail.trimEnd().endsWith(`\nEND\t${fields[5]}`)) {
      throw new Error("An existing snapshot belongs to another setup or has an invalid format. Choose a different trade folder.");
    }
  }
}

async function writeMt5Snapshot({ folder, account, server, writer }, state, frame) {
  const name = `snapshot-${writer}.tsv`;
  let handle = await fileIfPresent(folder, name);
  // Only a claimed, installation-specific path may recover a zero-byte first write.
  await verifySnapshot(handle, account, server, true);
  handle ??= await folder.getFileHandle(name, { create: true });
  const revision = crypto.randomUUID();
  const fields = ["SSB5", 5, Date.now(), ...frame.header, revision, state.alerts.length, state.orders.length, account, server];
  await writeBridgeText(handle, `${fields.join("\t")}\r\n${frame.body}\r\nEND\t${revision}\r\n`);
}

async function writeBridgeText(handle, contents) {
  const writable = await handle.createWritable();
  try {
    await writable.write(contents);
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => {});
    throw error;
  }
}

async function writeOwnedFeed({ folder, account, server, writer }, kind, schema, fields, body, create) {
  const name = `${kind}-${writer}.tsv`;
  const identity = `${schema}\t${account}\t${server}\t`;
  let handle = await fileIfPresent(folder, name);
  if (handle) {
    const file = await handle.getFile();
    if (file.size) {
      const head = (await file.slice(0, 1024).text()).split(/\r?\n/, 1)[0];
      const revision = head.slice(identity.length).split("\t")[0];
      const tail = await file.slice(-64).text();
      if (file.size > 192_000 || !head.startsWith(identity) || !new RegExp(`^${uuid}$`).test(revision) ||
          !tail.endsWith(`END\t${revision}\r\n`)) throw new Error(`The existing ${name} file has an unexpected format.`);
    }
  } else {
    if (!create) return;
    handle = await folder.getFileHandle(name, { create: true });
  }
  const revision = crypto.randomUUID();
  await writeBridgeText(handle, `${identity}${revision}\t${fields.join("\t")}\r\n${body}END\t${revision}\r\n`);
}

const clean = (value, limit = 300) =>
  String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, limit) || "-";

function snapshot(state) {
  const { signal, pollMinutes, orders, alerts, notificationsEnabled } = state;
  const rows = [["C", pollMinutes]];
  if (signal) {
    rows.push(["S", signal.id, clean(signal.name), signal.floatingValue, clean(signal.floatingDisplay),
      Number.isInteger(signal.openTrades) ? signal.openTrades : -1, Math.trunc(signal.sampleAt || 0),
      signal.lastSource === "live" ? "live" : "poll", clean(signal.error)]);
  }
  for (const alert of alerts) {
    rows.push(["A", clean(alert.id, 80), alert.at, alert.signalId, clean(alert.title), clean(alert.message, 600)]);
  }
  for (const order of orders) {
    rows.push(["O", order.id, order.at, order.signalId, clean(order.symbol, 40), order.side, order.lots,
      order.sl, order.tp, clean(order.signalName, 100), order.symbolTradeIndex ?? 0, order.activeUntil]);
  }
  return { header: [signal ? 1 : 0, notificationsEnabled ? 1 : 0], body: rows.map(row => row.join("\t")).join("\r\n") };
}

export function parseMt5Results(text, account, server) {
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
  if (lines.shift() !== `SSB5\t${account}\t${server}` || lines.pop() !== "END" || lines.length > 500) {
    throw new Error("An existing results file belongs to another setup or has an invalid format.");
  }
  const ids = new Set();
  const volume = /^(?:-|\d+(?:\.\d{1,8})?)$/;
  const receipts = [];
  for (const line of lines) {
    const fields = line.split("\t");
    const [id, result, ticket, reason, filled = "-", remaining = "-"] = fields;
    if (![4, 6].includes(fields.length) || !orderId.test(id) || ids.has(id) ||
        !["submitting", "pending", "review", "filled", "partial", "partial_closed", "skipped", "rejected"].includes(result) ||
        !/^(?:-|\d{1,20})$/.test(ticket) || !reason || /[\u0000-\u001f]/.test(reason) ||
        ![filled, remaining].every(value => volume.test(value) && (value === "-" || Number.isFinite(Number(value)))) ||
        (result.startsWith("partial") && !(Number(filled) > 0 && Number(remaining) > 0))) {
      throw new Error("An existing results file contains invalid order records. Preserve the file and check MT5.");
    }
    ids.add(id);
    receipts.push({ id, status: result === "submitting" ? "pending" : result, ticket: ticket === "-" ? "" : ticket,
      reason: reason === "-" ? "" : reason,
      ...(filled !== "-" ? { filledLots: Number(filled) } : {}), ...(remaining !== "-" ? { remainingLots: Number(remaining) } : {}) });
  }
  return receipts;
}

// The service worker owns folder changes and writes, including the first snapshot for a new folder.
export function createMt5FileBridge({ readState, readStatus, writeStatus, onSnapshot, readFolder = readMt5Folder }) {
  let folderSettings;
  let lastSnapshot;
  const lastDirectionFeeds = new Map();
  const lastMixedDirectionFeeds = new Map();
  let lastSignalFeed;
  let lastPanelDirectionFeed;
  let lastCloseFeed;
  let lastTradeIndexFeed;
  let lastScheduleFeed;
  let lastStatus;
  let queue = Promise.resolve();
  let publishing;
  let dirty = false;
  let refresh = false;
  let suspended = false;

  function enqueue(action) {
    const work = queue.then(action);
    queue = work.catch(() => {});
    return work;
  }

  async function setStatus(status) {
    const key = JSON.stringify(status);
    if (key !== lastStatus) {
      await writeStatus(status);
      lastStatus = key;
    }
  }

  async function estimateFollowUpMs({ selectionId, account, server }) {
    const selection = folderSettings ?? await readFolder();
    if (!selection || selection.id !== selectionId || selection.account !== account || selection.server !== server)
      throw new Error("The MT5 trade folder changed. Check the connection.");
    let settings;
    try {
      settings = await readText(selection.folder, "receiver-estimates.tsv", 1024);
    } catch (error) {
      if (error.name === "NotFoundError") return legacyEstimateFollowUpMs;
      throw error;
    }
    const identity = `SSE1\t${account}\t${server}\t`;
    const value = settings.startsWith(identity) ? settings.slice(identity.length).match(/^(0|[1-9]\d{0,3})(?:\r?\n)?$/) : null;
    if (!value || Number(value[1]) > maxEstimateFollowUpSeconds)
      throw new Error("Could not validate the direction follow-up window from MT5.");
    return Number(value[1]) * 1000;
  }

  async function mixedDirectionEnabled({ selectionId, account, server }) {
    const selection = folderSettings ?? await readFolder();
    if (!selection || selection.id !== selectionId || selection.account !== account || selection.server !== server)
      return false;
    try {
      const settings = await readText(selection.folder, "receiver-mixed-estimates.tsv", 1024);
      return settings.replace(/\r?\n$/, "") === `SSME1\t${account}\t${server}\t1`;
    } catch (error) {
      if (error.name !== "NotFoundError") throw error;
      return false;
    }
  }

  function selectFolder(id, onSelected) {
    return enqueue(async () => {
      try {
        const { pendingFolder } = await readMt5FolderSetup();
        if (pendingFolder?.id !== id) throw new Error("Choose the intended MT5 trade folder again.");
        const receiver = await verifyMt5Folder(pendingFolder.folder, receiverAttemptsOnConnect);
        const { pendingFolder: current } = await readMt5FolderSetup();
        if (current?.id !== id) throw new Error("The folder selection changed. Choose the intended folder again.");
        const selection = { ...pendingFolder, ...receiver, writer: await installationId() };
        await readResults(selection);
        await verifySnapshot(await fileIfPresent(selection.folder, "snapshot.tsv"), selection.account, selection.server);
        await verifyWriter(selection, true);
        const { pollMinutes } = await readState(selection);
        const state = { pollMinutes, alerts: [], orders: [] };
        await writeMt5Snapshot(selection, state, snapshot(state));
        // Disarm and reset the preference before committing the new handle.
        await onSelected();
        await commitMt5Folder(selection);
        folderSettings = selection;
        lastSnapshot = undefined;
        lastDirectionFeeds.clear();
        lastMixedDirectionFeeds.clear();
        lastSignalFeed = undefined;
        lastPanelDirectionFeed = undefined;
        lastCloseFeed = undefined;
        lastTradeIndexFeed = undefined;
        lastScheduleFeed = undefined;
      } catch (error) {
        await discardMt5FolderSelection(id).catch(console.warn);
        throw error;
      }
    });
  }

  async function readResults({ folder, account, server }) {
    try {
      return parseMt5Results(await readText(folder, "results.tsv", resultsLimit), account, server);
    } catch (error) {
      if (error.name === "NotFoundError") return [];
      throw error;
    }
  }

  function publish() {
    dirty = true;
    if (publishing) return publishing;
    publishing = enqueue(async () => {
      let result;
      while (dirty) {
        dirty = false;
        if (refresh) {
          folderSettings = undefined;
          lastSnapshot = undefined;
          lastDirectionFeeds.clear();
          lastMixedDirectionFeeds.clear();
          lastSignalFeed = undefined;
          lastPanelDirectionFeed = undefined;
          lastCloseFeed = undefined;
          lastTradeIndexFeed = undefined;
          lastScheduleFeed = undefined;
          refresh = false;
        }
        try {
          if (folderSettings === undefined) {
            const saved = await readFolder();
            if (saved?.writer) await installationId(saved.writer);
            folderSettings = saved || null;
          }
          if (!folderSettings) {
            const status = await readStatus();
            result = status?.folderCleared ? status : status?.folder ? {
              state: "setup", folder: status.folder,
              error: `The browser lost the saved MT5 folder selection. Choose ${status.folder} again to reconnect.`
            } : { state: "setup" };
            await setStatus(result).catch(console.warn);
            continue;
          }
          const { folder, account, server } = folderSettings;
          const receiver = await verifyMt5Folder(folder);
          if (receiver.account !== account || receiver.server !== server) {
            throw new Error("The MT5 account changed. Disarm copying and reconnect the folder.");
          }
          const receipts = await readResults(folderSettings);
          if (!folderSettings.writer) {
            const migrated = { ...folderSettings, id: crypto.randomUUID(), writer: await installationId() };
            await verifySnapshot(await fileIfPresent(folder, "snapshot.tsv"), account, server);
            await verifyWriter(migrated, true);
            await useFolderStore("readwrite", store => {
              store.put(migrated, "folder");
              return () => undefined;
            });
            folderSettings = migrated;
          } else {
            await verifyWriter(folderSettings, false);
          }
          const previous = await readStatus();
          const armId = !suspended && previous?.state === "ready" && previous.selectionId === folderSettings.id
            ? previous.armId : crypto.randomUUID();
          const state = await readState({ ...folderSettings, armId }, receipts);
          const frame = snapshot(state);
          const signature = `${frame.header.join("\t")}\r\n${frame.body}`;
          if (signature !== lastSnapshot) {
            await writeMt5Snapshot(folderSettings, state, frame);
            lastSnapshot = signature;
          }
          const closes = state.closes || [];
          const closeBody = closes.map(close =>
            `${close.group ? "G" : "X"}\t${close.id}\t${close.at}\t${close.activeUntil}\r\n`).join("");
          if (closeBody !== lastCloseFeed) {
            await writeOwnedFeed(folderSettings, "closes", "SSC1", [closes.length], closeBody, closes.length > 0);
            lastCloseFeed = closeBody;
          }
          const feeds = new Map((state.directionFeeds || []).map(feed => [feed.signalId, feed.samples]));
          for (const signalId of new Set([...lastDirectionFeeds.keys(), ...feeds.keys()])) {
            const samples = feeds.get(signalId) || [];
            // Samples are immutable and chronological. Both ends identify the retained window.
            const signature = [samples.length, samples[0]?.at, samples.at(-1)?.at].join("|");
            if (signature !== lastDirectionFeeds.get(signalId)) {
              const body = samples.map(sample =>
                `${sample.at}\t${sample.sourceAt}\t${sample.count}\t${sample.pl.toFixed(6)}\t${sample.key}\t${sample.symbol}\t${sample.tradeIndex ?? 0}${sample.polledOpening ? "\t1" : ""}${sample.batch ? `\t${sample.batch}` : ""}\r\n`).join("");
              await writeOwnedFeed(folderSettings, `direction-${signalId}`, "SSD1", [samples.length, signalId], body, samples.length > 0);
            }
            if (feeds.has(signalId)) lastDirectionFeeds.set(signalId, signature);
            else lastDirectionFeeds.delete(signalId);
          }
          const mixedFeeds = new Map((state.mixedDirectionFeeds || []).map(feed => [feed.signalId, feed.trade]));
          for (const signalId of new Set([...lastMixedDirectionFeeds.keys(), ...mixedFeeds.keys()])) {
            const trade = mixedFeeds.get(signalId);
            const signature = trade ? `${trade.opened}|${trade.samples.at(-1).at}` : "";
            if (signature !== lastMixedDirectionFeeds.get(signalId)) {
              const fields = trade ? [signalId, trade.opened, trade.count, trade.symbol, trade.entry.key,
                trade.entry.tradeIndex, trade.oldSymbols.join("|"), trade.baseline.length, trade.samples.length] : [signalId];
              const body = trade ? [...trade.baseline, ...trade.samples].map(sample =>
                `${sample.at}\t${sample.pl.toFixed(6)}\r\n`).join("") : "";
              try {
                await writeOwnedFeed(folderSettings, `mixed-direction-${signalId}`, "SSMD1", fields, body, !!trade);
              } catch (error) {
                if (error.name === "NotAllowedError") throw error;
                console.warn("Could not publish the mixed-symbol direction feed", error);
                continue;
              }
            }
            if (mixedFeeds.has(signalId)) lastMixedDirectionFeeds.set(signalId, signature);
            else lastMixedDirectionFeeds.delete(signalId);
          }
          const signals = state.panelSignals || [];
          const tradeIndexRows = [];
          const signalBody = signals.map(signal => {
            const openSymbols = sourceTradeSymbols(signal);
            const candidate = signal.latestClosedTrade?.symbol;
            const history = globalThis.SignalStartTradeReader.validSymbol(candidate) ? candidate : "";
            const sourceSymbols = openSymbols.join("|") || (history ? `H:${history}` : "-");
            let best = 0, bestSymbol = "";
            for (const symbol of openSymbols.length ? openSymbols : history ? [history] : []) {
              const index = signal.symbolTradeNumbers?.[symbol.toUpperCase()];
              if (Number.isSafeInteger(index) && index > best) {
                best = index;
                bestSymbol = symbol;
              }
            }
            if (bestSymbol) tradeIndexRows.push(`${signal.id}\t${bestSymbol}\t${best}\r\n`);
            return [
              signal.id, clean(signal.name, 100),
              Number.isFinite(signal.floatingValue) ? signal.floatingValue.toFixed(6) : "-",
              clean(signal.floatingDisplay, 48),
              Number.isInteger(signal.openTrades) && signal.openTrades >= 0 ? signal.openTrades : -1,
              Math.trunc(signal.sampleAt || 0), signal.enabled ? 1 : 0, signal.copying ? 1 : 0, clean(signal.error, 100),
              sourceSymbols
            ].join("\t") + "\r\n";
          }).join("");
          if (signalBody !== lastSignalFeed) {
            try {
              await writeOwnedFeed(folderSettings, "signals", "SSV1", [signals.length, Date.now()], signalBody, signals.length > 0);
              lastSignalFeed = signalBody;
            } catch (error) {
              if (error.name === "NotAllowedError") throw error;
              console.warn("Could not publish MT5 signal rows", error);
            }
          }
          const tradeIndexBody = tradeIndexRows.join("");
          const tradeIndexSignature = `${signals.length > 0}\t${tradeIndexBody}`;
          if (tradeIndexSignature !== lastTradeIndexFeed) {
            try {
              await writeOwnedFeed(folderSettings, "indices", "SSI1", [tradeIndexRows.length], tradeIndexBody, signals.length > 0);
              lastTradeIndexFeed = tradeIndexSignature;
            } catch (error) {
              if (error.name === "NotAllowedError") throw error;
              console.warn("Could not publish MT5 trade indices", error);
            }
          }
          const panelDirections = signals.flatMap(signal => {
            const sample = signal.panelDirection;
            if (!signal.enabled || !sample || !signal.openTradeKeys ||
                JSON.stringify(signal.openTradeKeys) !== JSON.stringify(sample.groups ?? [sample.group])) return [];
            return [[signal.id, sample.symbol, sample.key, sample.at, sample.pl.toFixed(6)].join("\t") + "\r\n"];
          });
          const panelDirectionBody = panelDirections.join("");
          if (panelDirectionBody !== lastPanelDirectionFeed) {
            try {
              await writeOwnedFeed(folderSettings, "panel-direction", "SSPD1", [panelDirections.length],
                panelDirectionBody, panelDirections.length > 0);
              lastPanelDirectionFeed = panelDirectionBody;
            } catch (error) {
              console.warn("Could not publish panel direction samples", error);
            }
          }
          if (state.pollSchedule && lastSignalFeed === signalBody && lastTradeIndexFeed === tradeIndexSignature) {
            const { minutes, dueAt, completedAt } = state.pollSchedule;
            const scope = signals.map(signal => [signal.id, signal.enabled, signal.copying]);
            // Signal transitions wake the receiver. Subsequent P/L samples use the EA's estimate timer.
            const positions = [...feeds].map(([id, samples]) => {
              const sample = samples.at(-1);
              return [id, sample?.count, sample?.key, sample?.symbol, sample?.tradeIndex ?? 0];
            });
            const mixedOpenings = [...mixedFeeds].filter(([, trade]) => trade).map(([id, trade]) => [id, trade.opened]);
            const signature = JSON.stringify([minutes, dueAt, completedAt, state.pollMinutes, scope, positions, mixedOpenings, closeBody,
              state.alerts.map(alert => alert.id), state.orders.map(order => [order.id, order.activeUntil])]);
            if (signature !== lastScheduleFeed) {
              // Commit this after the data it signals, so the EA can read the matching feeds immediately.
              await writeOwnedFeed(folderSettings, "schedule", "SSP1", [minutes, dueAt], "", true);
              lastScheduleFeed = signature;
            }
          }
          result = { state: "ready", folder: folder.name, selectionId: folderSettings.id, armId, account, server };
          try {
            await setStatus(result);
          } catch (error) {
            suspended = true;
            result = { state: "error", error: `Could not save the MT5 connection status. ${error.message}` };
            continue;
          }
          suspended = false;
          result = { ...result, alertIds: state.alerts.map(alert => alert.id) };
          if (state.hasUnresolved) {
            // The caller may already hold the order queue while awaiting this write.
            void Promise.resolve(onSnapshot(folderSettings, state.orders, receipts)).catch(console.warn);
          }
        } catch (error) {
          suspended = true;
          lastSnapshot = undefined;
          if (error.name === "NotAllowedError" && folderSettings &&
              await folderSettings.folder.queryPermission(permission).catch(() => "granted") !== "granted") {
            result = { state: "permission", folder: folderSettings.folder.name,
              error: "Restore folder access. Choose Allow on every visit if your browser offers it." };
          } else if (folderSettings && temporaryFileErrors.has(error.name)) {
            result = { state: "error", folder: folderSettings.folder.name,
              error: `Couldn't use the saved trade folder. ${error.message || String(error)} Retry the connection.` };
          } else if (folderSettings?.folder.name === MT5_DEFAULT_FOLDER) {
            // A failing default is not a fallback or an active destination on a later wakeup.
            folderSettings = null;
            lastSnapshot = undefined;
            await useFolderStore("readwrite", store => {
              store.delete("folder");
              return () => undefined;
            });
            result = { state: "setup", folderCleared: true,
              error: `${error.message || String(error)} Choose the MT5 trade folder again.` };
          } else {
            result = { state: "error", error: error.message || String(error) };
          }
          await setStatus(result).catch(console.warn);
        }
      }
      return result;
    }).finally(() => { publishing = null; });
    return publishing;
  }

  return { publish, selectFolder, estimateFollowUpMs, mixedDirectionEnabled,
    resume() { refresh = true; return publish(); } };
}
