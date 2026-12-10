import { DEFAULT_SETTINGS, parseAnalysisUrl, searchSignals, isZero, formatPercent, pollMinutesFromSettings,
  previousTradeCountAgeMinutes } from "./shared.js";
import { discardMt5FolderSelection, mt5Available, mt5SignalIds, readMt5FolderSetup,
  rememberMt5Folder } from "./mt5-file-bridge.js";
import { MT5_RELEASE_ASSET, UPDATE_REPOSITORY } from "./update-config.js";

const searchInput = document.getElementById("searchInput");
const searchResults = document.getElementById("searchResults");
const searchStatus = document.getElementById("searchStatus");
const trackPageBtn = document.getElementById("trackPageBtn");
const refreshBtn = document.getElementById("refreshBtn");
const signalList = document.getElementById("signalList");
const watchlistToggle = document.getElementById("watchlistToggle");
const emptyState = document.getElementById("emptyState");
const watchCount = document.getElementById("watchCount");
const alertOnLeaveZero = document.getElementById("alertOnLeaveZero");
const alertOnAnyChange = document.getElementById("alertOnAnyChange");
const alertOnOpenTrades = document.getElementById("alertOnOpenTrades");
const alertOnDrawdown = document.getElementById("alertOnDrawdown");
const drawdownFields = document.getElementById("drawdownFields");
const drawdownAmount = document.getElementById("drawdownAmount");
const drawdownError = document.getElementById("drawdownError");
const playSound = document.getElementById("playSound");
const pollMinutes = document.getElementById("pollMinutes");
const maxPreviousTradeCountAgeMinutes = document.getElementById("maxPreviousTradeCountAgeMinutes");
const notifyStatus = document.getElementById("notifyStatus");
const notifyToggleBtn = document.getElementById("notifyToggleBtn");
const testNotificationBtn = document.getElementById("testNotificationBtn");
const testNotificationStatus = document.getElementById("testNotificationStatus");
const settingsStatus = document.getElementById("settingsStatus");
const checkUpdatesBtn = document.getElementById("checkUpdatesBtn");
const updateStatus = document.getElementById("updateStatus");
const telegramState = document.getElementById("telegramState");
const telegramToggleBtn = document.getElementById("telegramToggleBtn");
const telegramSetup = document.getElementById("telegramSetup");
const telegramForm = document.getElementById("telegramForm");
const telegramToken = document.getElementById("telegramToken");
const telegramBeginBtn = document.getElementById("telegramBeginBtn");
const telegramPairing = document.getElementById("telegramPairing");
const telegramBotLink = document.getElementById("telegramBotLink");
const telegramBotName = document.getElementById("telegramBotName");
const telegramPairingCommand = document.getElementById("telegramPairingCommand");
const telegramConnectBtn = document.getElementById("telegramConnectBtn");
const telegramCancelBtn = document.getElementById("telegramCancelBtn");
const telegramConnected = document.getElementById("telegramConnected");
const telegramTestBtn = document.getElementById("telegramTestBtn");
const telegramDisconnectBtn = document.getElementById("telegramDisconnectBtn");
const telegramFeedback = document.getElementById("telegramFeedback");
const mt5Sources = document.getElementById("mt5Sources");
const mt5SignalChoices = document.getElementById("mt5SignalChoices");
const mt5NoSignals = document.getElementById("mt5NoSignals");
const mt5ChooseFolder = document.getElementById("mt5ChooseFolder");
const mt5FolderLocation = document.getElementById("mt5FolderLocation");
const mt5FolderAccess = document.getElementById("mt5FolderAccess");
const mt5RestoreFolderAccess = document.getElementById("mt5RestoreFolderAccess");
const testMt5Btn = document.getElementById("testMt5Btn");
const mt5Status = document.getElementById("mt5Status");
const mt5Feedback = document.getElementById("mt5Feedback");
const mt5CopyTrades = document.getElementById("mt5CopyTrades");
const mt5CopyStatus = document.getElementById("mt5CopyStatus");
const mt5TradeResults = document.getElementById("mt5TradeResults");
const mt5ResultsLoading = document.getElementById("mt5ResultsLoading");

const manifest = chrome.runtime.getManifest();
const { action, version } = manifest;
const mt5Enabled = mt5Available(manifest);
const mt5PermissionTab = mt5Enabled && !!(await chrome.tabs.getCurrent());
const panelTitle = action?.default_title || document.title;
document.title = panelTitle;
document.getElementById("panelTitle").textContent = panelTitle;
document.getElementById("versionLabel").textContent = `Version ${version}`;
if (mt5Enabled) {
  const download = document.getElementById("mt5DownloadLink");
  const releases = `https://github.com/${UPDATE_REPOSITORY}/releases`;
  download.href = `${releases}/latest`;
  download.addEventListener("click", async event => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    const signal = AbortSignal.timeout(5000);
    const options = { method: "HEAD", credentials: "omit", cache: "no-cache", signal };
    for (const url of [`${releases}/download/v${version}/${MT5_RELEASE_ASSET}`, `${releases}/tag/v${version}`]) {
      const response = await fetch(url, options).catch(() => null);
      if (response?.ok) return chrome.tabs.create({ url });
      if (signal.aborted) break;
    }
    return chrome.tabs.create({ url: download.href });
  });
  download.classList.remove("hidden");
}

let searchTimer = 0;
let searchRevision = 0;
let settings = {};
let testing = false;
let telegram = {};
let telegramBusy = false;
let mt5Settings = {};
let mt5ConnectionStatus = {};
let mt5WatchedSignals = {};
let mt5Trades = {};
let mt5SignalOptions = "";
let mt5Busy = false;
let mt5Loading = mt5Enabled;
let mt5FolderProgress = "";
let mt5Folder;
let mt5PendingFolder;
const watchlistPreviewSize = 2;
const disclosure = await chrome.storage.local.get(["watchlistExpanded"]).catch(console.warn) || {};
let watchlistExpanded = disclosure.watchlistExpanded === true;
let watchedSignals = {};
const ruleInputs = { alertOnOpenTrades, alertOnLeaveZero, alertOnAnyChange, playSound };

watchlistToggle.addEventListener("click", () => {
  watchlistExpanded = !watchlistExpanded;
  void chrome.storage.local.set({ watchlistExpanded }).catch(console.warn);
  renderSignals(watchedSignals);
});

searchInput.addEventListener("input", () => {
  window.clearTimeout(searchTimer);
  searchRevision++;
  const query = searchInput.value.trim();
  renderResults([]);
  searchStatus.textContent = query ? "Searching…" : "";
  if (query) searchTimer = window.setTimeout(() => runSearch(query), 220);
});

searchInput.addEventListener("keydown", async (event) => {
  if (event.key !== "Enter") return;
  event.preventDefault();
  window.clearTimeout(searchTimer);
  const results = await runSearch(searchInput.value.trim());
  if (results.length === 1) await trackSignal(results[0]);
});

trackPageBtn.addEventListener("click", trackCurrentPage);
refreshBtn.addEventListener("click", async () => {
  refreshBtn.disabled = true;
  refreshBtn.textContent = "Checking…";
  const response = await send("POLL_NOW");
  if (response.error) searchStatus.textContent = response.error;
  await loadState();
  refreshBtn.textContent = "Check now";
  refreshBtn.disabled = false;
});

for (const [key, input] of Object.entries(ruleInputs)) {
  input.addEventListener("change", () => saveSettings({ [key]: input.checked }));
}
alertOnDrawdown.addEventListener("change", saveDrawdown);
drawdownAmount.addEventListener("change", saveDrawdown);
pollMinutes.addEventListener("change", () => saveSettings({ pollMinutes: Number(pollMinutes.value) }));
maxPreviousTradeCountAgeMinutes.addEventListener("change", () => {
  const minutes = previousTradeCountAgeMinutes(maxPreviousTradeCountAgeMinutes.value);
  maxPreviousTradeCountAgeMinutes.value = String(minutes);
  return saveSettings({ maxPreviousTradeCountAgeMinutes: minutes });
});

notifyToggleBtn.addEventListener("click", async () => {
  notifyToggleBtn.disabled = true;
  await saveSettings({ notificationsEnabled: settings.notificationsEnabled === false });
  notifyToggleBtn.disabled = false;
});

testNotificationBtn.addEventListener("click", async () => {
  testing = true;
  testNotificationBtn.disabled = true;
  testNotificationStatus.classList.remove("error");
  testNotificationStatus.textContent = "Sending test…";
  try {
    const response = await send("TEST_NOTIFICATION");
    const error = response.error ||
      (response.ok === true ? "" : "No confirmation received from the notification handler.");
    testNotificationStatus.classList.toggle("error", !!error);
    testNotificationStatus.textContent = error || "Chrome accepted the test notification.";
  } finally {
    testing = false;
    testNotificationBtn.disabled = settings.notificationsEnabled === false;
  }
});

telegramForm.addEventListener("submit", async event => {
  event.preventDefault();
  await telegramAction("BEGIN_TELEGRAM", { token: telegramToken.value }, { requestAccess: true });
  if (telegram.state === "pairing") telegramToken.value = "";
});
telegramConnectBtn.addEventListener("click", () => telegramAction("FINISH_TELEGRAM"));
telegramToggleBtn.addEventListener("click", () => {
  const enabled = !telegram.enabled;
  return telegramAction("TOGGLE_TELEGRAM", { enabled }, { requestAccess: enabled });
});
telegramTestBtn.addEventListener("click", () => telegramAction("TEST_TELEGRAM", {}, { requestAccess: true }));
telegramCancelBtn.addEventListener("click", () => telegramAction("DISCONNECT_TELEGRAM"));
telegramDisconnectBtn.addEventListener("click", () => telegramAction("DISCONNECT_TELEGRAM"));

const mt5FolderSetup = mt5Enabled ? readMt5FolderSetup().catch(() => ({})) : null;

if (mt5Enabled) {
  document.getElementById("mt5Unavailable").classList.toggle("hidden", true);
  document.getElementById("mt5Connection").classList.toggle("hidden", false);
  mt5FolderAccess.addEventListener("click", () => connectMt5Folder(false));
  mt5RestoreFolderAccess.addEventListener("click", () => connectMt5Folder(false));
  mt5ChooseFolder.addEventListener("click", () => connectMt5Folder(true));
  mt5NoSignals.classList.toggle("hidden", true);
  mt5ResultsLoading.classList.toggle("hidden", false);
  mt5TradeResults.setAttribute("aria-busy", "true");
  renderMt5Status();
  mt5SignalChoices.addEventListener("change", saveMt5);
  mt5CopyTrades.addEventListener("change", saveMt5);
  testMt5Btn.addEventListener("click", () => mt5Action("TEST_MT5"));
}

chrome.storage?.onChanged?.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.watchlistExpanded && watchlistExpanded !== (changes.watchlistExpanded.newValue === true)) {
    watchlistExpanded = changes.watchlistExpanded.newValue === true;
    if (!changes.signals) renderSignals(watchedSignals);
  }
  if (changes.settings) applySettings(changes.settings.newValue || {});
  if (changes.signals) renderSignals(changes.signals.newValue || {});
  if (!mt5Enabled || mt5Loading) return;
  if (changes.mt5Connection) applyMt5Settings(changes.mt5Connection.newValue);
  if (changes.mt5Status) {
    mt5ConnectionStatus = changes.mt5Status.newValue || {};
    if (mt5ConnectionStatus.folderCleared) mt5Folder = null;
    if (mt5ConnectionStatus.state !== "ready") {
      mt5Settings = { ...mt5Settings, copyTrades: false };
      mt5CopyTrades.checked = false;
    }
    renderMt5Status();
  }
  if (changes.mt5Trades) renderMt5Trades(changes.mt5Trades.newValue);
});

checkUpdatesBtn.addEventListener("click", checkForUpdates);
void checkForUpdates();
void telegramAction("GET_TELEGRAM");
const initialState = loadState({ includeSettings: true });
const monitoring = send("RESUME_MONITORING");
await initialState;

if (mt5Enabled) {
  const [resumed, { folder, pendingFolder }] = await Promise.all([monitoring, mt5FolderSetup]);
  const next = await send("GET_STATE");
  mt5Folder = folder ?? null;
  mt5PendingFolder = pendingFolder;
  mt5Loading = false;
  mt5ResultsLoading.classList.toggle("hidden", true);
  mt5TradeResults.setAttribute("aria-busy", "false");
  applyMt5State(next, resumed.error || next.error);
  if (mt5PermissionTab) {
    const access = mt5RestoreFolderAccess.classList.contains("hidden") ? mt5FolderAccess : mt5RestoreFolderAccess;
    if (!access.disabled && !access.classList.contains("hidden")) access.focus();
  }
}

function applyMt5State(next, error) {
  mt5ConnectionStatus = error ? { ...next.mt5Status, state: "error", error } : next.mt5Status || {};
  if (mt5ConnectionStatus.folderCleared) mt5Folder = null;
  mt5Trades = next.mt5Trades || {};
  applyMt5Settings(error ? { ...next.mt5Connection, copyTrades: false } : next.mt5Connection);
}

function applyMt5Settings(next = {}) {
  mt5Settings = next;
  mt5CopyTrades.checked = next.copyTrades === true;
  renderMt5Sources({ syncSelection: true });
  renderMt5Trades(mt5Trades);
}

function renderMt5Sources({ syncSelection = false } = {}) {
  const selected = mt5SignalIds(mt5Settings);
  const options = Object.values(mt5WatchedSignals).filter(signal => signal.enabled !== false || selected.includes(signal.id))
    .map(({ id, name, enabled }) => [id, name, enabled === false]);
  const signature = JSON.stringify(options);
  const changed = signature !== mt5SignalOptions;
  if (changed) {
    mt5SignalOptions = signature;
    mt5SignalChoices.replaceChildren(...options.map(([id, name, paused]) => {
      const label = document.createElement("label");
      label.className = "mt5-source";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.value = id;
      const icon = document.createElement("span");
      icon.className = "mt5-source-status";
      icon.setAttribute("role", "img");
      label.append(input, paused ? `${name} (paused)` : name, icon);
      return label;
    }));
    mt5NoSignals.classList.toggle("hidden", options.length > 0);
  }
  if (changed || syncSelection) {
    for (const input of mt5SignalChoices.querySelectorAll("input")) input.checked = selected.includes(input.value);
    renderMt5Status();
  }
  return changed;
}

function renderMt5Status() {
  const { state, error } = mt5ConnectionStatus;
  const busy = mt5Busy || mt5Loading;
  const progress = mt5Loading ? "Loading MT5 connection…" : mt5FolderProgress;
  const canRestore = state === "permission" && !!mt5Folder && !mt5PendingFolder;
  let hasSelected = false;
  let hasActive = false;
  for (const input of mt5SignalChoices.querySelectorAll("input")) {
    const paused = mt5WatchedSignals[input.value]?.enabled === false;
    const active = input.checked && !paused;
    const ready = active && state === "ready";
    hasSelected ||= input.checked;
    hasActive ||= active;
    const icon = input.nextElementSibling;
    const description = !input.checked ? "Not selected for MT5" : paused ? "Signal is paused"
      : ready ? "Ready to send to MT5" : "MT5 trade folder is unavailable";
    if (icon.title !== description) {
      icon.textContent = ready ? "✓" : "×";
      icon.title = description;
      icon.setAttribute("aria-label", description);
      icon.classList.toggle("ready", ready);
      icon.classList.toggle("error", input.checked && !ready);
    }
  }
  mt5Status.textContent = progress || error || (state !== "ready" ? (mt5Folder || mt5PendingFolder
    ? "Browser access is required to connect the trade folder." : "Choose the folder linked to your MT5 EA.")
    : !hasSelected ? "Folder connected. Choose the signals to send."
    : !hasActive ? "Selected signals are paused" : "Folder connected. MT5 reads it on its next check.");
  mt5Status.classList.toggle("error", !progress && !!error);
  mt5Status.classList.toggle("connecting", !!progress);
  mt5FolderLocation.textContent = mt5Folder === undefined ? "" : mt5PendingFolder
    ? `Folder awaiting connection · ${mt5PendingFolder.folder.name}`
    : mt5Folder ? `Trade folder · ${mt5Folder.name}` : "No trade folder selected";
  mt5ChooseFolder.disabled = busy || mt5Folder === undefined || mt5Settings.copyTrades === true;
  mt5FolderAccess.textContent = mt5PendingFolder ? "Allow folder access" : "Retry connection";
  mt5FolderAccess.disabled = busy || mt5Folder === undefined || (!!mt5PendingFolder && mt5Settings.copyTrades === true);
  mt5FolderAccess.classList.toggle("hidden", canRestore || (!mt5Folder && !mt5PendingFolder) || (state === "ready" && !mt5PendingFolder));
  mt5RestoreFolderAccess.disabled = busy || !canRestore;
  mt5RestoreFolderAccess.classList.toggle("hidden", !canRestore);
  mt5Sources.disabled = busy;
  mt5CopyTrades.disabled = busy || !hasSelected || (state !== "ready" && !mt5Settings.copyTrades);
  testMt5Btn.disabled = busy || !hasActive || state !== "ready";
}

function renderMt5Trades(state = {}) {
  mt5Trades = state;
  const selected = mt5SignalIds(mt5Settings);
  mt5CopyStatus.replaceChildren(...selected.filter(id => mt5WatchedSignals[id] &&
    (mt5Settings.copyTrades || state.estimateNotes?.[id])).map(id => {
    const signal = mt5WatchedSignals[id];
    const row = document.createElement("li");
    row.className = "hint";
    const estimate = state.estimateNotes?.[id];
    const copy = mt5Settings.copyTrades ? state.notes?.[id] || "Waiting for its SignalStart analysis tab." : "";
    const note = signal.enabled === false ? "Paused." : [copy, estimate && `${estimate.text} (${timeAgo(estimate.at)})`].filter(Boolean).join(" · ");
    row.textContent = `${signal.name} · ${note}`;
    return row;
  }));
  const labels = { detected: "Detected", sent: "Queued for MT5", pending: "Broker order pending",
    filled: "Filled", partial: "Partially filled", partial_closed: "Partial fill · remainder closed",
    skipped: "Skipped", rejected: "Rejected", review: "Review needed" };
  const recent = (state?.orders || []).slice(-5).reverse();
  mt5TradeResults.replaceChildren(...recent.map(order => {
    const row = document.createElement("li");
    row.className = "hint";
    const side = order.side === 1 ? "Buy" : order.side === -1 ? "Sell" : "";
    const source = order.signalName || mt5WatchedSignals[order.signalId]?.name || `Signal ${order.signalId}`;
    row.textContent = [source, labels[order.status], [side, order.symbol].filter(Boolean).join(" "),
      order.filledLots > 0 && `${order.filledLots} lots filled`,
      order.remainingLots > 0 && `${order.remainingLots} lots ${order.status === "partial_closed" ? "unfilled" : "remaining"}`,
      order.ticket && `Ticket ${order.ticket}`, order.reason].filter(Boolean).join(" · ");
    return row;
  }));
}

function saveMt5() {
  const checked = Array.from(mt5SignalChoices.querySelectorAll("input:checked"), input => input.value);
  const retained = mt5SignalIds(mt5Settings).filter(id => checked.includes(id));
  const signalIds = [...new Set([...retained, ...checked])];
  return mt5Action("SET_MT5", { signalIds, copyTrades: mt5CopyTrades.checked });
}

async function connectMt5Folder(changeLocation) {
  if (mt5Loading || mt5Busy || mt5Folder === undefined || ((changeLocation || mt5PendingFolder) && mt5Settings.copyTrades)) return;
  const needsGrant = !changeLocation && (mt5PendingFolder || mt5ConnectionStatus.state === "permission");
  mt5Busy = true;
  mt5FolderProgress = changeLocation ? "Waiting for folder selection…"
    : needsGrant ? "Waiting for browser folder access…" : "Checking the MT5 trade folder…";
  mt5Feedback.textContent = "";
  mt5Feedback.classList.remove("error");
  renderMt5Status();
  let selection;
  try {
    if (needsGrant && !mt5PermissionTab) {
      // Chromium's persistent-restore prompt needs a regular tab with a permission manager.
      await chrome.tabs.create({ url: new URL("./popup.html", import.meta.url).href });
      return;
    }
    selection = changeLocation ? undefined : mt5PendingFolder;
    const writable = { mode: "readwrite" };
    let folder;
    if (changeLocation) {
      if (typeof window.showDirectoryPicker !== "function") {
        throw new Error(navigator.brave ? "Enable File System Access API in brave://flags, then restart Brave."
          : "This browser does not provide writable folder access.");
      }
      folder = await window.showDirectoryPicker({ ...writable, startIn: mt5Folder ?? "documents" });
      selection = await rememberMt5Folder(folder);
      mt5PendingFolder = selection;
      const access = await folder.queryPermission(writable);
      if (access === "prompt") {
        mt5Feedback.textContent = `Click Allow folder access to approve ${folder.name}. Choose Allow on every visit if offered.`;
        mt5Feedback.classList.toggle("error", false);
        return;
      }
      if (access !== "granted") throw new Error("Folder access was denied. Choose the MT5 trade folder to try again.");
    } else {
      folder = selection?.folder ?? mt5Folder;
      if (!folder) return;
      if (needsGrant && await folder.requestPermission(writable) !== "granted") {
        throw new Error("Allow read and write access to the MT5 trade folder. Choose Allow on every visit if offered.");
      }
    }
    mt5FolderProgress = "Connecting to MT5. Checking for the EA’s receiver file…";
    renderMt5Status();
    const result = await send("CONNECT_MT5", selection ? { selectionId: selection.id } : undefined);
    if (selection && (result.ok || result.applied)) {
      mt5Folder = folder;
      mt5PendingFolder = undefined;
    }
    if (!result.ok) throw new Error(result.error || "Could not connect the MT5 trade folder.");
    mt5Feedback.textContent = "Press Refresh on the MT5 chart to check the connection now.";
  } catch (error) {
    if (selection) {
      await discardMt5FolderSelection(selection.id).catch(console.warn);
      mt5PendingFolder = undefined;
    }
    if (error.name !== "AbortError") {
      mt5Feedback.textContent = error.message;
      mt5Feedback.classList.toggle("error", true);
    }
  } finally {
    mt5FolderProgress = "";
    mt5Busy = false;
    renderMt5Status();
  }
}

async function mt5Action(type, payload) {
  if (mt5Loading || mt5Busy) return;
  mt5Busy = true;
  renderMt5Status();
  const result = await send(type, payload);
  if (type === "SET_MT5" && (result.ok || result.applied)) await loadState({ includeSettings: true });
  if (type === "SET_MT5" && !result.ok && !result.applied) applyMt5Settings(mt5Settings);
  mt5Feedback.textContent = result.error || (!result.ok ? "No response from the MT5 connection."
    : type === "TEST_MT5"
      ? "Test written. Look in MT5 → Toolbox → Experts after the EA reads the update."
      : "");
  mt5Feedback.classList.toggle("error", result.ok !== true);
  mt5Busy = false;
  renderMt5Status();
}

function renderTelegram() {
  const connected = telegram.state === "connected";
  const pairing = telegram.state === "pairing";
  telegramState.textContent = connected ? `${telegram.enabled ? "On" : "Off"} · @${telegram.username}`
    : pairing ? "Token saved · Waiting for pairing" : "Off";
  telegramToggleBtn.setAttribute("aria-checked", String(connected && telegram.enabled === true));
  telegramToggleBtn.disabled = telegramBusy || !connected;
  telegramForm.classList.toggle("hidden", telegram.state !== "disconnected");
  telegramPairing.classList.toggle("hidden", !pairing);
  telegramConnected.classList.toggle("hidden", !connected);
  if (pairing) {
    telegramBotLink.href = `https://t.me/${telegram.username}?start=${telegram.code}`;
    telegramBotName.textContent = `@${telegram.username}`;
    telegramPairingCommand.textContent = `/start ${telegram.code}`;
  }
  for (const button of [telegramBeginBtn, telegramConnectBtn, telegramCancelBtn, telegramTestBtn, telegramDisconnectBtn]) {
    button.disabled = telegramBusy;
  }
}

async function telegramAction(type, payload, { requestAccess = false } = {}) {
  if (telegramBusy) return;
  telegramBusy = true;
  renderTelegram();
  telegramFeedback.classList.toggle("error", false);
  telegramFeedback.textContent = type === "TEST_TELEGRAM" ? "Sending Telegram test…" : "";
  try {
    if (requestAccess && !await chrome.permissions.request({ origins: ["https://api.telegram.org/*"] })) {
      throw new Error("Allow Telegram access in the browser to continue.");
    }
    const result = await send(type, payload);
    if (result.error) throw new Error(result.error);
    if (result.state) {
      telegram = result;
      if (result.state === "pairing") telegramSetup.open = true;
    } else if (type === "TEST_TELEGRAM" && result.ok === true) {
      telegramFeedback.textContent = "Test sent. Check your Telegram chat.";
    } else {
      throw new Error("No response from the Telegram connection.");
    }
  } catch (error) {
    telegramFeedback.classList.toggle("error", true);
    telegramFeedback.textContent = error.message;
  } finally {
    telegramBusy = false;
    renderTelegram();
  }
}

async function checkForUpdates() {
  if (checkUpdatesBtn.disabled) return;
  checkUpdatesBtn.disabled = true;
  updateStatus.classList.remove("error");
  updateStatus.textContent = "Checking for updates…";
  const result = await send("CHECK_FOR_UPDATE");
  const messages = {
    current: "You’re up to date.",
    installed: "Update installed. Reloading…",
    setup: "Open Updates to choose your installed extension folder.",
    permission: "Open Updates to restore folder access."
  };
  const message = messages[result.status];
  updateStatus.textContent = result.error || message || "The updater didn’t respond. Try again.";
  updateStatus.classList.toggle("error", !!result.error || !message);
  checkUpdatesBtn.disabled = false;
}

async function loadState({ includeSettings = false } = {}) {
  const next = await send("GET_STATE");
  if (next.error) {
    searchStatus.textContent = next.error;
    return;
  }
  if (includeSettings) applySettings(next.settings || {});
  renderSignals(next.signals || {});
  if (includeSettings && mt5Enabled && !mt5Loading) applyMt5State(next);
}

function applySettings(next, { all = false } = {}) {
  const previous = settings;
  settings = { ...DEFAULT_SETTINGS, ...next };
  for (const [key, input] of Object.entries(ruleInputs)) {
    if (all || settings[key] !== previous[key]) input.checked = settings[key] !== false;
  }
  if (all || settings.alertOnDrawdown !== previous.alertOnDrawdown ||
      settings.drawdownAmount !== previous.drawdownAmount) {
    alertOnDrawdown.checked = settings.alertOnDrawdown === true;
    drawdownAmount.value = String(settings.drawdownAmount);
    showDrawdownFields();
  }
  if (all || settings.pollMinutes !== previous.pollMinutes) {
    pollMinutes.value = String(pollMinutesFromSettings(settings));
  }
  if (all || settings.maxPreviousTradeCountAgeMinutes !== previous.maxPreviousTradeCountAgeMinutes) {
    maxPreviousTradeCountAgeMinutes.value = String(previousTradeCountAgeMinutes(settings.maxPreviousTradeCountAgeMinutes));
  }

  const notificationsOn = settings.notificationsEnabled !== false;
  notifyStatus.textContent = notificationsOn ? "On" : "Off";
  notifyToggleBtn.setAttribute("aria-checked", String(notificationsOn));
  testNotificationBtn.disabled = testing || !notificationsOn;
}

function showDrawdownFields() {
  drawdownFields.classList.toggle("hidden", !alertOnDrawdown.checked);
  drawdownAmount.disabled = !alertOnDrawdown.checked;
  drawdownError.textContent = "";
  drawdownError.classList.toggle("hidden", true);
}

async function saveDrawdown() {
  showDrawdownFields();
  if (!alertOnDrawdown.checked) {
    await saveSettings({ alertOnDrawdown: false });
    return;
  }
  const amount = Number(drawdownAmount.value);
  if (!Number.isFinite(amount) || amount < 0.01) {
    drawdownError.textContent = "Enter a loss amount of at least 0.01.";
    drawdownError.classList.toggle("hidden", false);
    return;
  }
  await saveSettings({ alertOnDrawdown: true, drawdownAmount: amount });
}

async function saveSettings(changes) {
  settingsStatus.textContent = "";
  const response = await send("SAVE_SETTINGS", { settings: changes });
  if (response.ok) {
    applySettings({ ...settings, ...changes });
  } else {
    applySettings(settings, { all: true });
    settingsStatus.textContent = response.error || "Could not save settings.";
  }
}

async function runSearch(query) {
  if (!query) return [];
  const revision = ++searchRevision;
  searchStatus.textContent = "Searching…";
  try {
    const results = await searchSignals(query);
    if (revision !== searchRevision) return [];
    renderResults(results);
    searchStatus.textContent = results.length
      ? `Showing ${Math.min(8, results.length)} of ${results.length} matching signals.`
      : "No signals found. Try another name or paste an analysis URL.";
    return results;
  } catch (error) {
    if (revision !== searchRevision) return [];
    renderResults([]);
    searchStatus.textContent = error.message || "Search failed.";
    return [];
  }
}

function renderResults(results) {
  searchResults.innerHTML = "";
  searchResults.classList.toggle("hidden", !results.length);
  for (const signal of results.slice(0, 8)) {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.innerHTML = '<strong></strong><span class="meta"></span>';
    button.querySelector("strong").textContent = signal.name;
    button.querySelector(".meta").textContent = signal.url.replace("https://www.signalstart.com", "");
    button.addEventListener("click", () => trackSignal(signal));
    item.appendChild(button);
    searchResults.appendChild(item);
  }
}

async function trackSignal(signal) {
  const response = await send("ADD_SIGNAL", { payload: signal });
  if (!response.signal) {
    searchStatus.textContent = response.error || "Could not follow this signal.";
    return;
  }
  window.clearTimeout(searchTimer);
  searchRevision++;
  searchInput.value = "";
  renderResults([]);
  searchStatus.textContent = `Watching ${response.signal.name}.`;
  await loadState();
}

async function trackCurrentPage() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const parsed = parseAnalysisUrl(tab?.url || "");
  if (!parsed) {
    searchStatus.textContent = "Open a SignalStart analysis page to use this button.";
    return;
  }
  await trackSignal({
    id: parsed.id,
    name: parsed.slug.replace(/-/g, " "),
    url: parsed.url
  });
}

function renderSignals(signals) {
  watchedSignals = signals;
  const list = Object.values(signals);
  if (mt5Enabled) {
    mt5WatchedSignals = signals;
    if (!mt5Loading && renderMt5Sources()) renderMt5Trades(mt5Trades);
  }
  const active = list.filter(signal => signal.enabled !== false).length;
  const focused = document.activeElement;
  watchCount.textContent = list.length ? `${active} active` : "";
  emptyState.classList.toggle("hidden", list.length > 0);
  watchlistToggle.classList.toggle("hidden", list.length <= watchlistPreviewSize);
  watchlistToggle.textContent = watchlistExpanded ? "Show less" : `Show more (${Math.max(0, list.length - watchlistPreviewSize)})`;
  watchlistToggle.setAttribute("aria-expanded", String(watchlistExpanded));
  signalList.innerHTML = "";

  for (const signal of watchlistExpanded ? list : list.slice(0, watchlistPreviewSize)) {
    const item = document.createElement("li");
    item.className = "signal";
    const tone = plTone(signal.floatingValue);
    item.innerHTML = `
      <p class="signal-name"></p>
      <span class="pl ${tone}"></span>
      <p class="meta"></p>
      <div class="signal-actions">
        <button class="secondary toggle" type="button"></button>
        <button class="secondary open" type="button">Open</button>
        <button class="remove" type="button">Remove</button>
      </div>
      <p class="error"></p>
    `;
    item.querySelector(".signal-name").textContent = signal.name;
    const pct = formatPercent(signal.lastChangePercent);
    const display = signal.floatingDisplay || "—";
    item.querySelector(".pl").textContent = pct ? `${display} (${pct})` : display;
    item.querySelector(".meta").textContent = describeSignal(signal);
    item.querySelector(".error").textContent = signal.error || "";
    const toggle = item.querySelector(".toggle");
    toggle.textContent = signal.enabled === false ? "Resume" : "Pause";
    toggle.addEventListener("click", () => changeSignal("SET_ENABLED", signal, {
      enabled: signal.enabled === false
    }));
    const open = item.querySelector(".open");
    open.addEventListener("click", () => chrome.tabs.create({ url: signal.url }));
    const remove = item.querySelector(".remove");
    remove.addEventListener("click", () => changeSignal("REMOVE_SIGNAL", signal));
    for (const [action, button] of Object.entries({ toggle, open, remove })) {
      button.setAttribute("aria-label", `${button.textContent} ${signal.name}`);
      button.dataset.signal = signal.id;
      button.dataset.action = action;
    }
    signalList.appendChild(item);
    if (focused?.dataset?.signal === signal.id) {
      item.querySelector(`.${focused.dataset.action}`)?.focus();
    }
  }
}

async function changeSignal(type, signal, payload) {
  const response = await send(type, { id: signal.id, ...payload });
  if (response.error) searchStatus.textContent = response.error;
  await loadState();
}

function describeSignal(signal) {
  const count = signal.openTrades;
  const details = [signal.enabled === false ? "Paused" : "Watching"];
  if (Number.isFinite(count)) details.push(`${count} open ${count === 1 ? "trade" : "trades"}`);
  details.push(signal.lastCheckedAt ? `Checked ${timeAgo(signal.lastCheckedAt)}` : "Waiting for first check");
  return details.join(" · ");
}

function plTone(value) {
  if (value == null || isZero(value)) return "zero";
  return value > 0 ? "up" : "down";
}

function timeAgo(timestamp) {
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.round(minutes / 60)}h ago`;
}

async function send(type, payload = {}) {
  try {
    return (await chrome.runtime.sendMessage({ type, ...payload })) || {};
  } catch (error) {
    return { error: error?.message || String(error) };
  }
}
