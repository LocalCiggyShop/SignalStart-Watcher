import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { MT5_RELEASE_ASSET } from "../update-config.js";

const elements = new Map();
let testResponse = { ok: true };
let transportError = null;
const popupState = { settings: {}, signals: {} };
const savedSettings = [];
let updateRequests = 0;
let updateResponse = { status: "setup" };
let storageChanged;
let telegramPermission = true;
let telegramState = { state: "disconnected" };
const disclosureState = {};

function element(id) {
  if (!elements.has(id)) {
    const classes = new Set();
    elements.set(id, {
      textContent: "",
      innerHTML: "",
        dataset: {},
      disabled: false,
      events: {},
      attributes: {},
        append() {},
      querySelectorAll() { return []; },
      replaceChildren() {},
      setAttribute(key, value) { this.attributes[key] = value; },
      classList: {
        remove(value) { classes.delete(value); },
        toggle(value, enabled) { enabled ? classes.add(value) : classes.delete(value); },
        contains(value) { return classes.has(value); }
      },
      addEventListener(type, handler) { this.events[type] = handler; },
      focus() {}
    });
  }
  return elements.get(id);
}

globalThis.document = { getElementById: element };
globalThis.chrome = {
  tabs: {
    async getCurrent() {},
    async create() {}
  },
  storage: {
    local: {
      async get(keys) { return Object.fromEntries(keys.map(key => [key, disclosureState[key]])); },
      async set(values) { Object.assign(disclosureState, values); }
    },
    onChanged: { addListener(fn) { storageChanged=fn; } }
  },
  permissions: {
    async request(permissions) {
      assert.deepEqual(permissions, { origins: ["https://api.telegram.org/*"] });
      return telegramPermission;
    }
  },
  runtime: {
    getManifest() { return { version: "1.5.10", action: { default_title: "SignalStart Watcher (dev)" } }; },
    async sendMessage(message) {
      if (message.type === "GET_STATE") return structuredClone(popupState);
      if (message.type === "GET_TELEGRAM") return telegramState;
      if (message.type === "BEGIN_TELEGRAM") {
        assert.equal(message.token, "123:example");
        return telegramState = { state: "pairing", username: "watcher_bot", code: "example" };
      }
      if (message.type === "FINISH_TELEGRAM") {
        return telegramState = { state: "connected", username: "watcher_bot", enabled: false };
      }
      if (message.type === "TOGGLE_TELEGRAM") {
        return telegramState = { ...telegramState, enabled: message.enabled };
      }
      if (message.type === "TEST_TELEGRAM") return { ok: true };
      if (message.type === "CHECK_FOR_UPDATE") {
        updateRequests++;
        return updateResponse;
      }
      if (message.type === "SAVE_SETTINGS") {
        Object.assign(popupState.settings, structuredClone(message.settings));
        savedSettings.push(structuredClone(message.settings));
        return { ok: true };
      }
      if (transportError) throw transportError;
      return testResponse;
    }
  }
};

await import("../popup.js");

test("uses the build title in the panel heading and window title", () => {
  assert.equal(element("panelTitle").textContent, "SignalStart Watcher (dev)");
  assert.equal(document.title, "SignalStart Watcher (dev)");
});

test("the previous trade count age defaults to 10 minutes and saves higher values", async () => {
  const input = element("maxPreviousTradeCountAgeMinutes");
  assert.equal(input.value, "10");
  input.value = "6";
  await input.events.change();
  assert.equal(input.value, "10");
  assert.deepEqual(savedSettings.at(-1), { maxPreviousTradeCountAgeMinutes: 10 });
  input.value = "18";
  await input.events.change();
  assert.deepEqual(savedSettings.at(-1), { maxPreviousTradeCountAgeMinutes: 18 });
});

test("Telegram setup pairs before enabling its independent switch", async () => {
  const toggle = element("telegramToggleBtn");
  const form = element("telegramForm");
  const token = element("telegramToken");
  const feedback = element("telegramFeedback");
  assert.equal(toggle.disabled, true);

  token.value = "123:example";
  telegramPermission = false;
  await form.events.submit({ preventDefault() {} });
  assert.match(feedback.textContent, /Allow Telegram access/);
  assert.deepEqual(telegramState, { state: "disconnected" });

  telegramPermission = true;
  await form.events.submit({ preventDefault() {} });
  assert.equal(element("telegramSetup").open, true);
  assert.match(element("telegramState").textContent, /Token saved/);
  assert.equal(element("telegramBotLink").href, "https://t.me/watcher_bot?start=example");
  assert.equal(element("telegramPairingCommand").textContent, "/start example");
  assert.equal(token.value, "");
  assert.equal(toggle.disabled, true);

  await element("telegramConnectBtn").events.click();
  assert.equal(toggle.disabled, false);
  assert.equal(toggle.attributes["aria-checked"], "false");
  await element("telegramTestBtn").events.click();
  assert.match(feedback.textContent, /Test sent/);
  await toggle.events.click();
  assert.equal(toggle.attributes["aria-checked"], "true");
  await toggle.events.click();
  assert.equal(toggle.attributes["aria-checked"], "false");
  assert.equal(element("notifyToggleBtn").attributes["aria-checked"], "true");
});

test("the footer explains update setup and checks and applies updates on demand", async () => {
  const button = element("checkUpdatesBtn");
  const status = element("updateStatus");
  assert.equal(updateRequests, 1);
  assert.match(status.textContent, /choose your installed extension folder/);

  let finish;
  updateResponse = new Promise(resolve => { finish = resolve; });
  const check = button.events.click();
  assert.equal(button.disabled, true);
  assert.equal(status.textContent, "Checking for updates…");
  await button.events.click();
  assert.equal(updateRequests, 2);
  finish({ status: "current" });
  await check;
  assert.equal(button.disabled, false);
  assert.equal(status.textContent, "You’re up to date.");

  updateResponse = { status: "permission" };
  await button.events.click();
  assert.match(status.textContent, /restore folder access/);

  updateResponse = { error: "GitHub returned HTTP 503." };
  await button.events.click();
  assert.equal(status.textContent, updateResponse.error);
  assert.equal(status.classList.contains("error"), true);

  updateResponse = { status: "installed" };
  await button.events.click();
  assert.equal(status.textContent, "Update installed. Reloading…");
  assert.equal(status.classList.contains("error"), false);
});

test("drawdown starts disabled with a custom amount and keeps the displayed version", () => {
  assert.equal(element("alertOnDrawdown").checked, false);
  assert.equal(element("drawdownAmount").value, "100");
  assert.equal(element("drawdownAmount").disabled, true);
  assert.equal(element("versionLabel").textContent, "Version 1.5.10");
});

test("shows the actual error below the test button and allows another test", async () => {
  const button = element("testNotificationBtn");
  const status = element("testNotificationStatus");
  testResponse = { error: "Unable to download all specified images." };
  await button.events.click();
  assert.equal(status.textContent, testResponse.error);
  assert.equal(status.classList.contains("error"), true);
  assert.equal(button.disabled, false);

  testResponse = { ok: true };
  await button.events.click();
  assert.equal(status.textContent, "Chrome accepted the test notification.");
  assert.equal(status.classList.contains("error"), false);
});

test("shows transport errors and missing confirmations instead of success", async () => {
  const button = element("testNotificationBtn");
  const status = element("testNotificationStatus");
  transportError = new Error("Could not establish connection. Receiving end does not exist.");
  await button.events.click();
  assert.equal(status.textContent, transportError.message);
  assert.equal(status.classList.contains("error"), true);

  transportError = null;
  testResponse = undefined;
  await button.events.click();
  assert.equal(status.textContent, "No confirmation received from the notification handler.");
  assert.equal(status.classList.contains("error"), true);
  assert.equal(button.disabled, false);
});

test("saves the custom drawdown amount and restores it when settings reload", async () => {
  const checkbox = element("alertOnDrawdown");
  const amount = element("drawdownAmount");
  checkbox.checked = true;
  await checkbox.events.change();
  assert.equal(amount.disabled, false);
  amount.value = "250.50";
  await amount.events.change();
  assert.equal(savedSettings.at(-1).alertOnDrawdown, true);
  assert.equal(savedSettings.at(-1).drawdownAmount, 250.5);

  await element("notifyToggleBtn").events.click();
  assert.equal(checkbox.checked, true);
  assert.equal(amount.value, "250.5");
  assert.equal(popupState.settings.drawdownAmount, 250.5);
  assert.equal(popupState.settings.notificationsEnabled, false);
});

test("rejects invalid drawdown amounts with visible text and permits disabling the rule", async () => {
  const checkbox = element("alertOnDrawdown");
  const amount = element("drawdownAmount");
  const error = element("drawdownError");
  const count = savedSettings.length;
  for (const value of ["", "0", "-10", "0.001", "not-a-number"]) {
    amount.value = value;
    await amount.events.change();
    assert.equal(savedSettings.length, count);
    assert.equal(error.textContent, "Enter a loss amount of at least 0.01.");
    assert.equal(error.classList.contains("hidden"), false);
  }
  checkbox.checked = false;
  await checkbox.events.change();
  assert.equal(popupState.settings.alertOnDrawdown, false);
  assert.equal(amount.disabled, true);
  assert.equal(error.classList.contains("hidden"), true);
});

test("the new-trade switch controls only trade alerts, even with an invalid loss amount", async () => {
  assert.equal(element("alertOnOpenTrades").checked, true);
  element("alertOnDrawdown").checked = true;
  element("drawdownAmount").value = "";
  await element("alertOnDrawdown").events.change();
  const tradeSwitch = element("alertOnOpenTrades");
  tradeSwitch.checked = false;
  await tradeSwitch.events.change();
  assert.deepEqual(savedSettings.at(-1), { alertOnOpenTrades: false });
  assert.equal(popupState.settings.alertOnOpenTrades, false);

  tradeSwitch.checked = true;
  await tradeSwitch.events.change();
  assert.deepEqual(savedSettings.at(-1), { alertOnOpenTrades: true });
  assert.equal(popupState.settings.alertOnOpenTrades, true);
});

test("master switch updates its accessible state and controls whether a test can be sent", async () => {
  const master = element("notifyToggleBtn");
  const testButton = element("testNotificationBtn");
  assert.equal(master.attributes["aria-checked"], "false");
  assert.equal(testButton.disabled, true);
  await master.events.click();
  assert.equal(master.attributes["aria-checked"], "true");
  assert.equal(testButton.disabled, false);
});

test("live statistics do not reset the previous trade count age while the user is editing it", () => {
  element("maxPreviousTradeCountAgeMinutes").value = "12";
  storageChanged({ signals: { newValue: {} } }, "local");
  assert.equal(element("maxPreviousTradeCountAgeMinutes").value, "12");
});

test("MT5 download prefers the installed version and falls back to a published release page", async context => {
  const manifest = chrome.runtime.getManifest();
  let { version } = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
  context.mock.method(chrome.runtime, "getManifest", () => ({ ...manifest, name: "SignalStart Watcher (dev)", version }));
  const releases = "https://github.com/LocalCiggyShop/SignalStart-Watcher/releases";
  const latest = `${releases}/latest`;
  const matching = `${releases}/tag/v${version}`;
  const archive = `${releases}/download/v${version}/${MT5_RELEASE_ASSET}`;
  const opened = [];
  const requests = [];
  const available = new Set([archive, matching]);
  context.mock.method(chrome.tabs, "create", async ({ url }) => opened.push(url));
  context.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push(url);
    assert.equal(options.method, "HEAD");
    return { ok: available.has(url) };
  });

  await import("../popup.js?mt5-download-published");
  const link = element("mt5DownloadLink");
  const click = () => link.events.click({ preventDefault() {} });
  assert.equal(link.href, latest);
  assert.deepEqual(requests, [], "opening the popup makes no download request");
  await click();
  assert.deepEqual(requests, [archive]);
  assert.deepEqual(opened, [archive]);

  available.delete(archive);
  await click();
  assert.deepEqual(requests.slice(-2), [archive, matching]);
  assert.equal(opened.at(-1), matching);

  version = "1.5.20";
  await import("../popup.js?mt5-download-unpublished");
  await click();
  assert.deepEqual(requests.slice(-2), [
    `${releases}/download/v${version}/${MT5_RELEASE_ASSET}`, `${releases}/tag/v${version}`
  ]);
  assert.equal(opened.at(-1), latest);
});

test("MT5 starts empty and requires another manual choice after a folder fails", async context => {
  const manifest = chrome.runtime.getManifest();
  context.mock.method(chrome.runtime, "getManifest", () => ({ ...manifest, name: "SignalStart Floating PL Watcher", version: "1.5.14" }));
  const sendMessage = chrome.runtime.sendMessage;
  const folders = new Map();
  let currentTab = { id: 1 };
  let pauseConnection;
  const openedTabs = [];
  context.mock.method(chrome.tabs, "getCurrent", async () => currentTab);
  context.mock.method(chrome.tabs, "create", async ({ url }) => openedTabs.push(url));
  context.mock.method(chrome.runtime, "sendMessage", async message => {
    if (message.type !== "CONNECT_MT5") return sendMessage(message);
    if (message.selectionId) {
      const pending = folders.get("pendingFolder");
      assert.equal(message.selectionId, pending.id);
      if (!linked) return { error: "MT5 has not written receiver.tsv in the selected folder." };
      await pauseConnection?.();
      folders.set("folder", pending);
      folders.delete("pendingFolder");
    }
    popupState.mt5Status = { state: "ready", folder: folders.get("folder").folder.name };
    storageChanged({ mt5Status: { newValue: popupState.mt5Status } }, "local");
    return { ok: true };
  });

  const previousWindow = globalThis.window;
  const previousIndexedDB = globalThis.indexedDB;
  context.after(() => {
    globalThis.window = previousWindow;
    globalThis.indexedDB = previousIndexedDB;
    delete popupState.mt5Status;
  });
  globalThis.indexedDB = {
    open() {
      const request = { result: {
        close() {},
        transaction() {
          const transaction = { objectStore: () => ({
            get: key => {
              const request = { result: folders.get(key) };
              queueMicrotask(() => request.onsuccess?.());
              return request;
            },
            put: (value, key) => folders.set(key, value),
            delete: key => folders.delete(key)
          }) };
          queueMicrotask(() => queueMicrotask(() => transaction.oncomplete()));
          return transaction;
        }
      } };
      queueMicrotask(() => request.onsuccess());
      return request;
    }
  };
  let writePermission = "prompt";
  let permissionRequests = 0;
  let linked = false;
  const defaultFolder = {
    name: "SignalStart MT5",
    async queryPermission() { return writePermission; },
    async requestPermission(options) {
      assert.equal(options.mode, "readwrite");
      permissionRequests++;
      return writePermission = "granted";
    },
    async getFileHandle(name) {
      assert.equal(name, "receiver.tsv");
      if (!linked) throw new DOMException("Missing marker", "NotFoundError");
      return { getFile: async () => new Blob(["SSB5\t12345\tDemo\r\n"]) };
    }
  };
  const customFolder = { ...defaultFolder, name: "MT5 Demo Trades" };
  let selection = defaultFolder;
  const starts = [];
  globalThis.window = {
    async showDirectoryPicker(options) {
      assert.equal(options.id, undefined);
      starts.push(options.startIn);
      return selection;
    }
  };

  await import("../popup.js?mt5-folder-first-use");
  const access = element("mt5FolderAccess");
  const restore = element("mt5RestoreFolderAccess");
  const choose = element("mt5ChooseFolder");
  const location = element("mt5FolderLocation");
  assert.equal(element("mt5DownloadLink").href,
    "https://github.com/LocalCiggyShop/SignalStart-Watcher/releases/latest");
  assert.equal(location.textContent, "No trade folder selected");
  assert.equal(access.classList.contains("hidden"), true);
  assert.equal(restore.classList.contains("hidden"), true);

  await choose.events.click();
  assert.equal(folders.get("pendingFolder").folder, defaultFolder);
  assert.match(element("mt5Feedback").textContent, /approve SignalStart MT5/);
  assert.equal(folders.has("folder"), false);

  await import("../popup.js?mt5-folder-awaiting-approval");
  await access.events.click();
  assert.match(element("mt5Feedback").textContent, /not written receiver.tsv/);
  assert.equal(folders.has("pendingFolder"), false);
  assert.equal(location.textContent, "No trade folder selected");
  assert.equal(access.classList.contains("hidden"), true);

  linked = true;
  let finishConnection;
  const started = new Promise(resolve => {
    pauseConnection = () => new Promise(finish => { finishConnection = finish; resolve(); });
  });
  const connecting = choose.events.click();
  await started;
  assert.equal(choose.disabled, true);
  assert.equal(element("mt5Status").classList.contains("connecting"), true);
  assert.match(element("mt5Status").textContent, /Checking for the EA’s receiver file/);
  finishConnection();
  await connecting;
  pauseConnection = undefined;
  assert.equal(folders.get("folder").folder, defaultFolder);
  assert.equal(location.textContent, "Trade folder · SignalStart MT5");
  assert.equal(element("mt5Status").classList.contains("connecting"), false);
  assert.match(element("mt5Feedback").textContent, /Refresh on the MT5 chart/);

  popupState.mt5Status = { state: "permission", folder: defaultFolder.name,
    error: "Restore folder access. Choose Allow on every visit if your browser offers it." };
  currentTab = undefined;
  await import("../popup.js?mt5-permission-toolbar");
  writePermission = "prompt";
  assert.equal(location.textContent, "Trade folder · SignalStart MT5");
  assert.equal(access.classList.contains("hidden"), true);
  assert.equal(restore.classList.contains("hidden"), false);
  assert.match(element("mt5Status").textContent, /Allow on every visit/);
  const prompts = permissionRequests;
  const picked = starts.length;
  await restore.events.click();
  assert.equal(openedTabs.length, 1);
  assert.ok(openedTabs[0].endsWith("/popup.html"));
  assert.equal(permissionRequests, prompts, "toolbar delegates consent to a regular tab");

  currentTab = { id: 2 };
  await import("../popup.js?mt5-permission-tab");
  await restore.events.click();
  assert.equal(permissionRequests, prompts + 1, "the tab opens the native permission request");
  assert.equal(starts.length, picked, "restore keeps the saved folder");
  assert.equal(restore.classList.contains("hidden"), true);

  popupState.mt5Status = { state: "error", folder: defaultFolder.name, error: "The snapshot is busy." };
  storageChanged({ mt5Status: { newValue: popupState.mt5Status } }, "local");
  assert.equal(access.textContent, "Retry connection");
  assert.equal(restore.classList.contains("hidden"), true);
  await access.events.click();
  assert.equal(permissionRequests, prompts + 1, "retry does not request an existing grant");

  folders.delete("folder");
  popupState.mt5Status = { state: "setup", folderCleared: true, error: "The default folder is unavailable." };
  storageChanged({ mt5Status: { newValue: popupState.mt5Status } }, "local");
  assert.equal(location.textContent, "No trade folder selected");
  assert.equal(access.classList.contains("hidden"), true);

  selection = customFolder;
  await choose.events.click();
  assert.equal(folders.get("folder").folder, customFolder);
  assert.equal(location.textContent, "Trade folder · MT5 Demo Trades");

  await import("../popup.js?mt5-folder-reopened");
  assert.equal(access.classList.contains("hidden"), true);
  assert.equal(choose.disabled, false);
  await choose.events.click();
  assert.deepEqual(starts, ["documents", "documents", "documents", customFolder]);
});

test("the watchlist and settings open while MT5 checks its folder and results", { timeout: 3000 }, async context => {
  const manifest = chrome.runtime.getManifest();
  context.mock.method(chrome.runtime, "getManifest", () => ({ ...manifest, name: "SignalStart Floating PL Watcher" }));
  const sendMessage = chrome.runtime.sendMessage;
  let finish;
  let resume = new Promise(resolve => { finish = resolve; });
  context.mock.method(chrome.runtime, "sendMessage", message =>
    message.type === "RESUME_MONITORING" ? resume : sendMessage(message));

  const previous = structuredClone(popupState);
  const previousCreateElement = document.createElement;
  const list = element("signalList");
  const results = element("mt5TradeResults");
  let renderedResults;
  const rendered = new Promise(resolve => { list.appendChild = resolve; });
  context.mock.method(results, "replaceChildren", (...rows) => { renderedResults = rows; });
  let node = 0;
  document.createElement = () => {
    const row = element(`startup-test-${node++}`);
    row.querySelector = selector => element(`startup-test-${node++}-${selector}`);
    return row;
  };
  popupState.settings.maxPreviousTradeCountAgeMinutes = 15;
  popupState.signals = { "123": { id: "123", name: "Example signal", floatingValue: 12, floatingDisplay: "$12.00" } };
  popupState.mt5Status = { state: "ready" };
  popupState.mt5Trades = { orders: [{ signalId: "123", status: "sent", symbol: "AUDCAD" }] };

  context.after(() => {
    delete list.appendChild;
    document.createElement = previousCreateElement;
    delete popupState.mt5Status;
    delete popupState.mt5Trades;
    Object.assign(popupState, previous);
  });

  const opening = import("../popup.js?mt5-split-startup");
  try {
    await rendered;
    assert.equal(element("watchCount").textContent, "1 active");
    assert.equal(element("maxPreviousTradeCountAgeMinutes").value, "15");
    assert.match(element("mt5Status").textContent, /Loading MT5 connection/);
    assert.equal(element("mt5ResultsLoading").classList.contains("hidden"), false);
    assert.equal(element("mt5Sources").disabled, true);
    assert.equal(element("mt5ChooseFolder").disabled, true);
    assert.equal(renderedResults, undefined, "cached MT5 results do not appear before reconciliation");
    element("maxPreviousTradeCountAgeMinutes").value = "20";
    popupState.mt5Trades.orders[0].status = "filled";
    storageChanged({ mt5Trades: { newValue: popupState.mt5Trades } }, "local");
    assert.equal(renderedResults, undefined, "results remain loading until the initial check completes");
  } finally {
    finish({ ok: true });
    await opening;
  }

  assert.equal(element("maxPreviousTradeCountAgeMinutes").value, "20", "completing the MT5 check preserves an in-progress edit");
  assert.match(element("mt5Status").textContent, /Folder connected/);
  assert.equal(element("mt5ResultsLoading").classList.contains("hidden"), true);
  assert.equal(results.attributes["aria-busy"], "false");
  assert.equal(element("mt5Sources").disabled, false);
  assert.match(renderedResults[0].textContent, /Example signal · Filled · AUDCAD/);

  resume = Promise.resolve({ error: "The trade folder could not be read." });
  await import("../popup.js?mt5-startup-error");
  assert.equal(element("mt5Status").textContent, "The trade folder could not be read.");
  assert.equal(element("mt5ResultsLoading").classList.contains("hidden"), true);
  assert.equal(element("watchCount").textContent, "1 active");
});

test("the watchlist toggle restores its last state when the popup reopens", async context => {
  const manifest = chrome.runtime.getManifest();
  context.mock.method(chrome.runtime, "getManifest", () => ({ ...manifest, name: "SignalStart Watcher (dev)" }));
  const list = element("signalList");
  const watch = element("watchlistToggle");
  let rendered = [];
  let index = 0;
  document.createElement = () => {
    const row = element(`disclosure-test-row-${index++}`);
    row.querySelector = selector => element(`disclosure-test-cell-${index++}-${selector}`);
    row.dataset = {};
    return row;
  };
  list.appendChild = row => rendered.push(row);
  popupState.signals = Object.fromEntries(["1", "2", "3", "4"].map(id => [id, {
    id, name: `Signal ${id}`, floatingValue: 0, enabled: true
  }]));
  context.after(() => {
    delete document.createElement;
    delete list.appendChild;
    popupState.signals = {};
    delete disclosureState.watchlistExpanded;
  });

  await import("../popup.js?disclosure-initial");
  assert.equal(rendered.length, 2);
  assert.equal(watch.textContent, "Show more (2)");
  rendered = [];
  watch.events.click();
  assert.equal(rendered.length, 4);
  assert.equal(watch.textContent, "Show less");
  assert.deepEqual(disclosureState, { watchlistExpanded: true });

  rendered = [];
  await import("../popup.js?disclosure-reopened");
  assert.equal(rendered.length, 4);
  rendered = [];
  watch.events.click();
  assert.equal(rendered.length, 2);
  assert.deepEqual(disclosureState, { watchlistExpanded: false });
});
