import assert from "node:assert/strict";
import test from "node:test";

const signal = {
  id: "123",
  name: "Example",
  slug: "example",
  url: "https://www.signalstart.com/analysis/example/123",
  enabled: true,
  floatingValue: 0,
  floatingDisplay: "$0.00",
  openTrades: 0,
  lastCheckedAt: null,
  lastAlertAt: null,
  lastKind: null,
  lastSource: null
};
const data = {
  signals: { "123": signal },
  settings: { playSound: false }
};
const notifications = [];
const listeners = {};
let alarm = null;
let alarmCreates = 0;
const auxiliaryAlarms = new Map();
let notificationPermission = "granted";
let fetchImpl = async () => htmlResponse("$0.00");
let browserWindows = [{ id: 1 }];
let offscreenOpen = false;
let telegramConnection;
const mt5FolderStore = new Map();

globalThis.indexedDB = {
  open(name) {
    if (name === "signalstart-mt5") {
      const request = {
        result: {
          transaction() {
            const transaction = {
              objectStore: () => ({
                get: key => {
                  const request = { result: mt5FolderStore.get(key) };
                  queueMicrotask(() => request.onsuccess?.());
                  return request;
                },
                put: (value, key) => mt5FolderStore.set(key, value),
                delete: key => mt5FolderStore.delete(key)
              })
            };
            queueMicrotask(() => queueMicrotask(() => transaction.oncomplete()));
            return transaction;
          },
          close() {}
        }
      };
      queueMicrotask(() => request.onsuccess());
      return request;
    }
    assert.equal(name, "signalstart-telegram");
    const request = {
      result: {
        transaction(storeName, mode, options) {
          assert.equal(storeName, "connection");
          if (mode === "readwrite") assert.equal(options.durability, "strict");
          const transaction = {
            objectStore() {
              return {
                get: () => ({ result: structuredClone(telegramConnection) }),
                put: value => ({ result: (telegramConnection = structuredClone(value)) }),
                delete: () => ({ result: (telegramConnection = undefined) })
              };
            }
          };
          queueMicrotask(() => transaction.oncomplete());
          return transaction;
        },
        close() {}
      }
    };
    queueMicrotask(() => request.onsuccess());
    return request;
  }
};

function htmlResponse(value, openTrades, openRows) {
  const table = openRows && `<table id="openTradesTable">
    <thead><tr><th><a>Open Date</a></th><th><a>Symbol</a></th><th>Lots</th></tr></thead>
    <tbody>${openRows.map(([date, symbol]) => `<tr><td><nobr>${date}</nobr></td>
      <td><nobr><span>${symbol}</span></nobr></td><td><span class="fa fa-lock"></span></td></tr>`).join("")}</tbody>
  </table>`;
  return {
    ok: true,
    text: async () => `<li>Floating PL: <span>${value}</span></li>` +
      (openTrades == null ? "" : `<a href="#openTradesListData">Open Trades (${openTrades})</a>`) +
      (table || "")
  };
}

globalThis.fetch = (...args) => fetchImpl(...args);
globalThis.chrome = {
  windows: {
    async getAll() { return browserWindows; },
    onRemoved: { addListener(fn) { listeners.windowRemoved = fn; } },
    onCreated: { addListener(fn) { listeners.windowCreated = fn; } }
  },
  storage: {
    local: {
      async get() { return structuredClone(data); },
      async set(next) { Object.assign(data, structuredClone(next)); }
    }
  },
  alarms: {
    async get(name) { return name === "signalstart-poll" ? alarm : auxiliaryAlarms.get(name); },
    async create(name, options) {
      if (name !== "signalstart-poll") { auxiliaryAlarms.set(name, options); return; }
      alarmCreates += 1;
      alarm = { name, ...options, scheduledTime: options.when ?? Date.now() + options.periodInMinutes * 60_000 };
    },
    async clear(name) {
      if (name === "signalstart-poll") alarm = null;
      else auxiliaryAlarms.delete(name);
    },
    onAlarm: { addListener(fn) { listeners.alarm = fn; } }
  },
  runtime: {
    getURL(path) { return `chrome-extension://test/${path}`; },
    getContexts: async () => offscreenOpen ? [{}] : [],
    onInstalled: { addListener(fn) { listeners.installed = fn; } },
    onStartup: { addListener(fn) { listeners.startup = fn; } },
    onMessage: { addListener(fn) { listeners.message = fn; } }
  },
  notifications: {
    async create(id, options) { notifications.push({ id, options }); return id; },
    async getPermissionLevel() { return notificationPermission; },
    onClicked: { addListener(fn) { listeners.notificationClicked = fn; } }
  },
  action: {
    async setBadgeText() {},
    async setBadgeBackgroundColor() {}
  },
  offscreen: {
    async createDocument() { offscreenOpen = true; },
    async closeDocument() { offscreenOpen = false; }
  }
};

await import("../background.js");

async function send(type, payload = {}) {
  return new Promise((resolve, reject) => {
    const sender = type === "LIVE_STATS" ? { url: payload.payload.url }
      : /_(?:TELEGRAM|MT5)$/.test(type) ? { url: new URL("../popup.html", import.meta.url).href } : {};
    const keepOpen = listeners.message({ type, ...payload }, sender, resolve);
    if (keepOpen !== true) reject(new Error(`${type} did not keep its response open`));
  });
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for background startup");
}

test("keeps an existing poll alarm and processes later live changes", async () => {
  await waitFor(() => data.signals["123"].lastCheckedAt != null && alarmCreates === 1);
  listeners.startup();
  await waitFor(() => data.signals["123"].lastCheckedAt != null);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(alarmCreates, 1);
  await send("SAVE_SETTINGS", { settings: { playSound: false, pollMinutes: 15 } });
  assert.equal(alarmCreates, 2);
  assert.equal(alarm.periodInMinutes, 15);

  const response = await send("LIVE_STATS", {
    payload: {
      url: signal.url,
      name: signal.name,
      floatingDisplay: "$10.00",
      floatingValue: 10,
      openTrades: 0
    }
  });
  assert.deepEqual(response, { ok: true });
  assert.equal(data.signals["123"].floatingValue, 10);
  assert.equal(notifications.length, 1);
});

test("an in-flight older poll cannot overwrite a newer page update", async () => {
  let finishFetch;
  let fetchStarted;
  const started = new Promise((resolve) => { fetchStarted = resolve; });
  fetchImpl = () => {
    fetchStarted();
    return new Promise((resolve) => { finishFetch = resolve; });
  };
  const poll = send("POLL_NOW");
  await started;
  await send("LIVE_STATS", {
    payload: {
      url: signal.url,
      name: signal.name,
      floatingDisplay: "$20.00",
      floatingValue: 20,
      openTrades: 0
    }
  });
  finishFetch(htmlResponse("$0.00"));
  await poll;
  assert.equal(data.signals["123"].floatingValue, 20);
  assert.equal(notifications.length, 2);
});

test("a completed poll cannot restore a removed signal", async () => {
  let finishFetch;
  let fetchStarted;
  const started = new Promise((resolve) => { fetchStarted = resolve; });
  fetchImpl = () => {
    fetchStarted();
    return new Promise((resolve) => { finishFetch = resolve; });
  };
  const poll = send("POLL_NOW");
  await started;
  await send("REMOVE_SIGNAL", { id: "123" });
  finishFetch(htmlResponse("$30.00"));
  await poll;
  assert.equal(data.signals["123"], undefined);
  assert.equal(alarm, null);
  assert.equal(notifications.length, 2);
});

test("test notification uses the real notification path and reports blocked settings", async () => {
  const response = await send("TEST_NOTIFICATION");
  assert.deepEqual(response, { ok: true });
  assert.equal(notifications.length, 3);
  assert.match(notifications[2].id, /^ss-test-/);
  assert.equal(notifications[2].options.title, "SignalStart Watcher: Test notification");

  data.settings.notificationsEnabled = false;
  assert.match((await send("TEST_NOTIFICATION")).error, /Enable notifications/);
  assert.equal(notifications.length, 3);

  data.settings.notificationsEnabled = true;
  notificationPermission = "denied";
  assert.match((await send("TEST_NOTIFICATION")).error, /blocked/);
  assert.equal(notifications.length, 3);
});

test("test notification returns the actual notification API error", async () => {
  data.settings.notificationsEnabled = true;
  notificationPermission = "granted";
  const originalCreate = chrome.notifications.create;
  chrome.notifications.create = async () => { throw new Error("Unable to download all specified images."); };
  try {
    assert.deepEqual(await send("TEST_NOTIFICATION"), {
      error: "Unable to download all specified images."
    });
  } finally {
    chrome.notifications.create = originalCreate;
  }
});

test("notification icons resolve from the extension root after an in-place update", async () => {
  const originalManifest = chrome.runtime.getManifest;
  const originalCreate = chrome.notifications.create;
  let iconUrl;
  chrome.runtime.getManifest = () => ({ icons: { "128": "release-1.5.7/icons/icon128.png" } });
  chrome.notifications.create = async (id, options) => {
    iconUrl = options.iconUrl;
    return id;
  };
  try {
    assert.deepEqual(await send("TEST_NOTIFICATION"), { ok: true });
    assert.equal(iconUrl, "chrome-extension://test/release-1.5.7/icons/icon128.png");
  } finally {
    chrome.runtime.getManifest = originalManifest;
    chrome.notifications.create = originalCreate;
  }
});

test("test notification returns sound errors after the desktop notification is created", async () => {
  data.settings.playSound = true;
  chrome.runtime.sendMessage = async () => ({ error: "AudioContext could not be created." });
  const notificationCount = notifications.length;
  try {
    assert.deepEqual(await send("TEST_NOTIFICATION"), {
      error: "Notification created, but sound failed: AudioContext could not be created."
    });
    assert.equal(notifications.length, notificationCount + 1);
  } finally {
    data.settings.playSound = false;
    delete chrome.runtime.sendMessage;
  }
});

test("saved drawdown settings notify on poll and live threshold crossings", async () => {
  await send("SAVE_SETTINGS", { settings: {
    playSound: false,
    alertOnLeaveZero: false,
    alertOnAnyChange: false,
    alertOnOpenTrades: false,
    alertOnDrawdown: true,
    drawdownAmount: 100
  } });
  const count = notifications.length;
  fetchImpl = async () => htmlResponse("-$90.00");
  await send("ADD_SIGNAL", { payload: { name: signal.name, url: signal.url } });
  assert.equal(notifications.length, count);
  assert.equal(data.settings.drawdownAmount, 100);

  fetchImpl = async () => htmlResponse("-$100.00");
  await send("POLL_NOW");
  assert.equal(notifications.length, count + 1);
  assert.equal(data.signals["123"].lastKind, "drawdown");
  assert.match(notifications.at(-1).options.title, /loss threshold reached/);

  const live = (value) => send("LIVE_STATS", { payload: {
    url: signal.url,
    name: signal.name,
    floatingValue: value,
    floatingDisplay: `-$${Math.abs(value).toFixed(2)}`,
    openTrades: 0
  } });
  await live(-150);
  assert.equal(notifications.length, count + 1);
  await live(-90);
  await live(-120);
  assert.equal(notifications.length, count + 2);

  data.settings.notificationsEnabled = false;
  await live(-90);
  await live(-150);
  assert.equal(notifications.length, count + 2);
});

function live(value, openTrades, openTradeKeys) {
  return send("LIVE_STATS", { payload: {
    url: signal.url,
    floatingValue: value,
    floatingDisplay: `$${value}`,
    openTrades,
    openTradeKeys
  } });
}

test("new-trade alerts work for polls and live changes and respect both switches", async () => {
  fetchImpl = async () => htmlResponse("$0.00", 1);
  await send("SAVE_SETTINGS", { settings: {
    notificationsEnabled: true,
    alertOnOpenTrades: true,
    alertOnLeaveZero: true,
    alertOnAnyChange: false,
    alertOnDrawdown: false
  } });
  await send("REMOVE_SIGNAL", { id: "123" });
  const count = notifications.length;
  await send("ADD_SIGNAL", { payload: signal });
  assert.equal(notifications.length, count, "existing trades establish a baseline");

  fetchImpl = async () => htmlResponse("$0.00", 2);
  await send("POLL_NOW");
  assert.match(notifications.at(-1).options.title, /New trade opened/);
  assert.match(notifications.at(-1).options.message, /1 to 2/);
  assert.equal(notifications.length, count + 1);
  await live(0, 2, ["first", "second"]);
  assert.equal(notifications.length, count + 1, "the live sample supplies identities for the same trades");
  await live(0, 2, ["second", "first"]);
  assert.equal(notifications.length, count + 1, "a row reorder is not a new trade");

  fetchImpl = async () => htmlResponse("$0.00", 2);
  await send("POLL_NOW");
  await live(0, 2, ["first", "third"]);
  assert.equal(notifications.length, count + 2, "a replacement trade is detected when the count stays the same");
  assert.match(notifications.at(-1).options.title, /1 trade opened, 1 removed/);
  await live(-20, 3, ["first", "third", "fourth"]);
  assert.equal(notifications.length, count + 3);
  assert.match(notifications.at(-1).options.title, /New trade opened/);
  assert.match(notifications.at(-1).options.message, /Floating PL moved/);

  await send("SAVE_SETTINGS", { settings: { alertOnOpenTrades: false } });
  await live(-20, 4);
  assert.equal(notifications.length, count + 3);
  await live(0, 0);
  await live(-20, 1);
  assert.equal(notifications.length, count + 4, "the independent Floating PL alert still fires");
  assert.match(notifications.at(-1).options.title, /Floating PL went negative/);

  await send("SAVE_SETTINGS", { settings: { notificationsEnabled: false, alertOnOpenTrades: true } });
  await live(-20, 2);
  assert.equal(notifications.length, count + 4);
  await send("SAVE_SETTINGS", { settings: { notificationsEnabled: true } });
  await live(-20, 2);
  assert.equal(notifications.length, count + 4, "missed alerts are not replayed when re-enabled");
  await live(-20, 4);
  assert.equal(notifications.length, count + 5);
  assert.match(notifications.at(-1).options.title, /2 new trades opened/);
});

test("background polling recognizes trade replacements and agrees with the page watcher", async () => {
  const old = ["26/11/2026", "XAUUSD.R"];
  const kept = ["26/11/2026", "BTCUSD"];
  const opened = ["27/11/2026", "GER&amp;40"];
  fetchImpl = async () => htmlResponse("-$46.19", 2, [old, kept]);
  await send("REMOVE_SIGNAL", { id: "123" });
  const count = notifications.length;
  await send("ADD_SIGNAL", { payload: signal });
  assert.equal(notifications.length, count);

  // A partial page must not discard the identities from the last complete reading.
  fetchImpl = async () => htmlResponse("-$46.19", 2, [kept]);
  await send("POLL_NOW");
  assert.equal(notifications.length, count);

  fetchImpl = async () => htmlResponse("-$46.19", 2, [kept, opened]);
  await send("POLL_NOW");
  assert.equal(notifications.length, count + 1);
  assert.match(notifications.at(-1).options.title, /1 trade opened, 1 removed/);

  await live(-46.19, 2, [JSON.stringify(kept), JSON.stringify([opened[0], "GER&40"])]);
  await send("POLL_NOW");
  assert.equal(notifications.length, count + 1, "the same rows from a tab or a poll do not alert again");
});

test("trade removals alert with or without visible rows and respect both alert switches", async () => {
  const first = ["26/11/2026", "EURUSD"];
  const second = ["27/11/2026", "GBPUSD"];
  const third = ["27/11/2026", "XAUUSD"];
  fetchImpl = async () => htmlResponse("$0.00", 4, [first, first, second, third]);
  await send("SAVE_SETTINGS", { settings: {
    notificationsEnabled: true,
    alertOnOpenTrades: true,
    alertOnLeaveZero: false,
    alertOnAnyChange: false,
    alertOnDrawdown: false
  } });
  await send("REMOVE_SIGNAL", { id: "123" });
  const before = notifications.length;
  await send("ADD_SIGNAL", { payload: signal });
  assert.equal(notifications.length, before);

  const replacement = JSON.stringify(["27/11/2026", "USDJPY"]);
  await live(0, 3, [JSON.stringify(first), JSON.stringify(third), replacement]);
  assert.equal(notifications.length, before + 1);
  assert.match(notifications.at(-1).options.title, /1 trade opened, 2 removed/);

  fetchImpl = async () => htmlResponse("$0.00", 2);
  await send("POLL_NOW");
  assert.equal(notifications.length, before + 2);
  assert.match(notifications.at(-1).options.title, /Trade removed/);
  assert.match(notifications.at(-1).options.message, /decreased from 3 to 2/);
  await live(0, 2);
  assert.equal(notifications.length, before + 2);

  await live(0, 0);
  assert.equal(notifications.length, before + 3);
  assert.match(notifications.at(-1).options.title, /2 trades removed/);
  await live(0, 0);
  assert.equal(notifications.length, before + 3);

  await send("SAVE_SETTINGS", { settings: { alertOnOpenTrades: false } });
  await live(0, 2);
  await live(0, 1);
  await send("SAVE_SETTINGS", { settings: { notificationsEnabled: false, alertOnOpenTrades: true } });
  await live(0, 0);
  await send("SAVE_SETTINGS", { settings: { notificationsEnabled: true } });
  await live(0, 0);
  assert.equal(notifications.length, before + 3);
});

test("a Floating P/L update cannot discard a trade opening found by a poll", async () => {
  await send("POLL_NOW");
  await send("SAVE_SETTINGS", { settings: { alertOnLeaveZero: false, alertOnAnyChange: false } });
  await live(0, 0);
  const before = notifications.length;
  const originalFetch = fetchImpl;
  let finishFetch;
  fetchImpl = () => new Promise(resolve => { finishFetch = resolve; });
  const poll = send("POLL_NOW");
  try {
    await waitFor(() => finishFetch);
    await live(25);
    finishFetch(htmlResponse("$9.00", 1, [["30/11/2026", "EURUSD"]]));
    await poll;
    assert.equal(data.signals["123"].floatingValue, 25);
    assert.equal(data.signals["123"].openTrades, 1);
    assert.equal(notifications.length, before + 1);
    assert.match(notifications.at(-1).options.title, /New trade opened/);
  } finally {
    finishFetch?.(htmlResponse("$0.00"));
    fetchImpl = originalFetch;
    await poll;
  }
});

test("an Open Trades update from the page can close a trade without a Floating P/L value", async () => {
  await live(25, 1);
  const before = notifications.length;
  await live(undefined, 0, []);
  assert.equal(data.signals["123"].floatingValue, 25);
  assert.equal(data.signals["123"].openTrades, 0);
  assert.equal(notifications.length, before + 1);
  assert.match(notifications.at(-1).options.title, /Trade removed/);
});

test("background polling reads the Open Trades badge when the count has its own element", async () => {
  await live(0, 0);
  const before = notifications.length;
  const originalFetch = fetchImpl;
  fetchImpl = async () => ({ ok: true, text: async () => `
    <button role="tab" aria-controls="openTradesListData">Open Trades <span>(1)</span></button>
    <button role="tab" aria-controls="openOrdersListData">Open Orders (8)</button>` });
  try {
    await send("POLL_NOW");
    assert.equal(data.signals["123"].openTrades, 1);
    assert.equal(data.signals["123"].floatingValue, 0);
    assert.equal(notifications.length, before + 1);
    assert.match(notifications.at(-1).options.title, /New trade opened/);
  } finally {
    fetchImpl = originalFetch;
  }
});

test("desktop API failures preserve the latest signal stats and surface the error", async () => {
  const original = chrome.notifications.create;
  chrome.notifications.create = async () => { throw new Error("Desktop notifications unavailable"); };
  try {
    await live(0, 0);
    const response = await live(20, 2);
    assert.deepEqual(response, { error: "Desktop notifications unavailable" });
    assert.equal(data.signals["123"].floatingValue, 20);
    assert.equal(data.signals["123"].openTrades, 2);
    assert.match(data.signals["123"].error, /Desktop notifications unavailable/);
  } finally {
    chrome.notifications.create = original;
  }
});

test("rejects forged live updates before they reach the signal and alert logic", async () => {
  const before = data.signals["123"].floatingValue;
  const result = await new Promise(resolve => listeners.message({ type: "LIVE_STATS", payload: {
    url: signal.url, floatingValue: 999, floatingDisplay: "$999", openTrades: 1
  } }, { url: "https://example.com/analysis/example/123" }, resolve));
  assert.match(result.error, /Untrusted/);
  assert.equal(data.signals["123"].floatingValue, before);
});

test("slow desktop notifications cannot hold up live prices or open-trade stats", async () => {
  await live(0, 0);
  const original = chrome.notifications.create;
  let release, notifyStarted;
  const blocked = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { notifyStarted = resolve; });
  chrome.notifications.create = async (...args) => {
    notifyStarted();
    await blocked;
    return original(...args);
  };
  let first;
  try {
    first = live(-10, 1, ["position"]);
    await started;
    await live(-20, 1, ["position"]);
    assert.equal(data.signals["123"].floatingValue, -20);
    assert.deepEqual(data.signals["123"].openTradeKeys, ["position"]);
  } finally {
    release();
    if (first) await first;
    chrome.notifications.create = original;
  }
});

test("closing the last browser window cancels a fetch, closes offscreen audio and clears the alarm", async () => {
  let started;
  let aborted = false;
  const ready = new Promise(resolve => { started = resolve; });
  fetchImpl = (url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener("abort", () => {
      aborted = true;
      reject(new DOMException("Aborted", "AbortError"));
    });
    started();
  });
  const pending = send("POLL_NOW");
  await ready;
  offscreenOpen = true;
  browserWindows = [];
  listeners.windowRemoved(1);
  await waitFor(() => data.monitoringPaused === "browser" && !alarm && !offscreenOpen);
  await pending;
  assert.ok(aborted);
  assert.equal(data.signals["123"].enabled, true, "watch preferences are preserved");
  const before = data.signals["123"].floatingValue;
  await send("LIVE_STATS", { payload: { url: signal.url, floatingValue: 999, floatingDisplay: "$999", openTrades: 1 } });
  assert.equal(data.signals["123"].floatingValue, before);
});

test("a browser window resumes saved monitoring and closing just one of two windows leaves it running", async () => {
  fetchImpl = async () => htmlResponse("$0.00");
  browserWindows = [{ id: 2 }, { id: 3 }];
  listeners.windowCreated(browserWindows[0]);
  await waitFor(() => data.monitoringPaused === "" && alarm != null);
  browserWindows = [{ id: 3 }];
  listeners.windowRemoved(2);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(data.monitoringPaused, "");
  assert.notEqual(alarm, null);
});

test("legacy MT5 settings and pause state cannot connect MT5 or pause alerts", async () => {
  let connections = 0;
  chrome.runtime.connectNative = () => { connections++; };
  data.monitoringPaused = "mt5";
  data.settings.mt5SignalId = "123";
  await send("RESUME_MONITORING");
  assert.equal(data.monitoringPaused, "");
  await send("SAVE_SETTINGS", { settings: { mt5SignalId: "456", alertOnOpenTrades: true } });
  const state = await send("GET_STATE");
  assert.equal(state.settings.mt5SignalId, undefined);
  assert.equal(data.settings.mt5SignalId, "123");
  assert.notEqual(alarm, null);
  assert.match((await send("TEST_MT5")).error, /currently unavailable/);
  await live(0, 0);
  await live(0, 1);
  assert.match(notifications.at(-1).options.title, /New trade opened/);
  assert.equal(connections, 0);
});

test("pairs a private Telegram chat and forwards only selected alerts while enabled", async () => {
  const token = "123456:example_bot_token";
  let updates = [];
  const messages = [];
  const requests = [];
  fetchImpl = async (url, options) => {
    const method = url.slice(url.lastIndexOf("/") + 1);
    assert.equal(url, `https://api.telegram.org/bot${token}/${method}`);
    requests.push(method);
    const result = method === "getMe" ? { is_bot: true, username: "watcher_bot" }
      : method === "getUpdates" ? updates : {};
    if (method === "sendMessage") messages.push(JSON.parse(options.body));
    return Response.json({ ok: true, result });
  };

  assert.equal(listeners.message({ type: "GET_TELEGRAM" }, { url: signal.url }, () => {}), false);
  assert.deepEqual(await send("GET_TELEGRAM"), { state: "disconnected" });
  const pairing = await send("BEGIN_TELEGRAM", { token: ` ${token} ` });
  const { code } = pairing;
  assert.match(code, /^[0-9a-f-]{36}$/);
  assert.deepEqual(pairing, { state: "pairing", username: "watcher_bot", code });
  assert.deepEqual(await send("GET_TELEGRAM"), pairing);
  updates = [
    { message: { text: "/start another-code", chat: { id: 100, type: "private" } } },
    { message: { text: `/start ${code}`, chat: { id: -100, type: "group" } } }
  ];
  assert.match((await send("FINISH_TELEGRAM")).error, /press Start/);
  updates.push({ message: { text: `/start ${code}`, chat: { id: 123, type: "private" } } });
  assert.deepEqual(await send("FINISH_TELEGRAM"), { state: "connected", username: "watcher_bot", enabled: false });
  assert.deepEqual(await send("TEST_TELEGRAM"), { ok: true });
  assert.deepEqual(messages, [{ chat_id: 123, text: "This is a test alert from SignalStart Watcher." }]);
  assert.equal(JSON.stringify(await send("GET_STATE")).includes(token), false);

  await send("SAVE_SETTINGS", { settings: { notificationsEnabled: false, alertOnOpenTrades: true,
    alertOnLeaveZero: false, alertOnAnyChange: false, alertOnDrawdown: false } });
  await live(0, 0);
  await live(0, 1);
  assert.equal(messages.length, 1);

  assert.equal((await send("TOGGLE_TELEGRAM", { enabled: true })).enabled, true);
  const desktopCount = notifications.length;
  await live(-20, 1);
  assert.equal(messages.length, 1);
  await live(-20, 0);
  assert.deepEqual(messages.at(-1), {
    chat_id: 123,
    text: "Example: Trade removed\nOpen trades decreased from 1 to 0."
  });
  assert.equal(notifications.length, desktopCount);
  assert.equal(data.signals["123"].lastKind, "open-trades");

  await send("TOGGLE_TELEGRAM", { enabled: false });
  await send("SAVE_SETTINGS", { settings: { notificationsEnabled: true } });
  await live(-20, 1);
  assert.equal(messages.length, 2);
  assert.equal(notifications.length, desktopCount + 1);
  assert.deepEqual(await send("DISCONNECT_TELEGRAM"), { state: "disconnected" });
  assert.equal(telegramConnection, undefined);
  assert.deepEqual(requests, ["getMe", "getUpdates", "getUpdates", "sendMessage", "sendMessage"]);
});

function sharedMt5Folder(name = "SignalStart Test", connect = true) {
  const account = "12345", server = "Demo";
  const identity = ["SSB5", account, server].join("\t");
  const files = new Map([["receiver.tsv", identity + "\r\n"]]);
  let writable = true;
  let writes = 0;
  let failOpen;
  const ownedSnapshot = () => [...files.keys()].find(name => /^snapshot-.+\.tsv$/.test(name));
  const folder = {
    name,
    async *keys() { yield* files.keys(); },
    async removeEntry(name) { files.delete(name); },
    async queryPermission() { return writable ? "granted" : "denied"; },
    async getFileHandle(name, options = {}) {
      if (!options.create && !files.has(name)) throw new DOMException("Missing file", "NotFoundError");
      if (options.create && !files.has(name)) files.set(name, "");
      return {
        async getFile() { return new Blob([files.get(name)]); },
        async createWritable() {
          if (failOpen) {
            const error = failOpen;
            failOpen = undefined;
            throw new DOMException("Simulated interrupted write", error);
          }
          let value;
          return {
            async write(data) { value = data; },
            async close() { files.set(name, value); writes++; },
            async abort() {}
          };
        }
      };
    }
  };
  if (connect) mt5FolderStore.set("folder", { folder, account, server });
  return {
    folder,
    setFile(name, value) { files.set(name, value); },
    readFile(name) { return files.get(name === "owned snapshot" ? ownedSnapshot() : name); },
    interruptWrite(name = "NotReadableError") { failOpen = name; },
    setWritable(value) { writable = value; },
    writes() { return writes; },
    rows() { return (files.get(ownedSnapshot()) || "").trimEnd().split("\r\n").map(line => line.split("\t")); },
    signalRows() {
      const name = [...files.keys()].find(path => /^signals-.+\.tsv$/.test(path));
      return (files.get(name) || "").trimEnd().split("\r\n").slice(1,-1).map(line => line.split("\t"));
    },
    receipts(rows) { files.set("results.tsv", [identity, ...rows.map(row => row.join("\t")), "END", ""].join("\r\n")); }
  };
}

test("public MT5 uses the background interval for the shared folder and forwards alerts", async () => {
  const folder = sharedMt5Folder();
  chrome.runtime.getManifest = () => ({ name: "SignalStart Floating PL Watcher" });
  data.settings.pollMinutes = 5;
  delete data.mt5Connection;
  data.signals["123"] = { ...signal, openTrades: 0 };
  await import("../background.js?mt5-shared");
  assert.equal(listeners.message({ type: "SET_MT5" }, { url: signal.url }, () => {}), false);
  assert.match((await send("SET_MT5", { signalIds: ["123", "456"] })).error, /active watched signal/);
  assert.match((await send("SET_MT5", { signalIds: ["123"], copyTrades: true })).error, /Connect/);

  assert.deepEqual(await send("CONNECT_MT5"), { ok: true });
  assert.equal(data.mt5Status.state, "ready");
  assert.deepEqual(await send("SET_MT5", { signalIds: ["123"] }), { ok: true });
  assert.equal((await send("GET_STATE")).mt5Connection.copyTrades, false);
  assert.deepEqual(folder.rows().find(row => row[0] === "C"), ["C", "5"]);
  assert.equal(folder.rows().find(row => row[0] === "S")[1], "123");

  await live(-24, 1);
  await waitFor(() => folder.rows().some(row => row[0] === "A" && row[4].includes("New trade opened")));
  assert.equal(folder.rows().find(row => row[0] === "S")[3], "-24");
  assert.deepEqual(await send("TEST_MT5"), { ok: true });
  assert.ok(folder.rows().some(row => row[0] === "A" && row[4].includes("MT5 test alert")));

  folder.setWritable(false);
  assert.match((await send("TEST_MT5")).error, /Restore folder access/);
  await live(-25, 1);
  await waitFor(() => data.mt5Status?.state === "permission");
  folder.setWritable(true);
  assert.deepEqual(await send("CONNECT_MT5"), { ok: true });
  await send("SET_MT5", { signalIds: [] });
  assert.equal(folder.rows()[0][3], "0");
  assert.ok(!folder.rows().some(row => row[0] === "A"));
  const written = folder.writes();
  await send("SET_MT5", { signalIds: [] });
  assert.equal(folder.writes(), written, "an unchanged snapshot does not rewrite the file");
});

test("MT5 rejects conflicting files, preserves an existing folder, and unselects a failing default", async () => {
  chrome.runtime.getManifest = () => ({ name: "SignalStart Watcher (dev)" });
  data.settings.notificationsEnabled = true;
  delete data.mt5Connection;
  const connected = sharedMt5Folder();
  const candidate = sharedMt5Folder("SignalStart MT5", false);
  const foreign = "Another application's data";
  candidate.setFile("snapshot.tsv", foreign);
  await import("../background.js?safe-mt5-selection");
  assert.deepEqual(await send("CONNECT_MT5"), { ok: true });
  mt5FolderStore.set("pendingFolder", { id: "failed", folder: candidate.folder });
  const rejected = await send("CONNECT_MT5", { selectionId: "failed" });
  assert.match(rejected.error, /existing snapshot/);
  assert.equal(candidate.readFile("snapshot.tsv"), foreign);
  assert.equal(candidate.writes(), 0);
  assert.equal(mt5FolderStore.get("folder").folder, connected.folder);
  assert.equal(mt5FolderStore.has("pendingFolder"), false);

  const occupied = sharedMt5Folder("Other setup", false);
  occupied.setFile("results.tsv", "SSB5\t99999\tDemo\r\nEND\r\n");
  mt5FolderStore.set("pendingFolder", { id: "occupied", folder: occupied.folder });
  assert.match((await send("CONNECT_MT5", { selectionId: "occupied" })).error, /existing results file/);
  assert.equal(occupied.writes(), 0);
  assert.equal(mt5FolderStore.get("folder").folder, connected.folder);

  const defaultFolder = sharedMt5Folder("SignalStart MT5", false);
  mt5FolderStore.set("pendingFolder", { id: "valid", folder: defaultFolder.folder });
  assert.deepEqual(await send("CONNECT_MT5", { selectionId: "valid" }), { ok: true });
  assert.equal(mt5FolderStore.get("folder").folder, defaultFolder.folder);
  assert.equal(mt5FolderStore.has("pendingFolder"), false);
  await send("SET_MT5", { signalIds: ["123"], copyTrades: true });
  const notificationCount = notifications.filter(entry => entry.id === "signalstart-mt5-folder-permission").length;
  defaultFolder.setWritable(false);
  assert.match((await send("CONNECT_MT5")).error, /Allow on every visit/);
  assert.equal(data.mt5Status.state, "permission");
  assert.equal(mt5FolderStore.get("folder").folder, defaultFolder.folder);
  assert.equal((await send("GET_STATE")).mt5Connection.copyTrades, false);
  assert.match((await send("CONNECT_MT5")).error, /Restore folder access/);
  assert.equal(notifications.filter(entry => entry.id === "signalstart-mt5-folder-permission").length, notificationCount + 1);

  defaultFolder.setWritable(true);
  assert.deepEqual(await send("CONNECT_MT5"), { ok: true });
  assert.equal((await send("GET_STATE")).mt5Connection.copyTrades, false, "restoring access requires rearming orders");
  defaultFolder.interruptWrite("NotAllowedError");
  assert.match((await send("CONNECT_MT5")).error, /Retry the connection/);
  assert.equal(data.mt5Status.state, "error", "a filesystem refusal with a valid browser grant is a file error");
  assert.equal(mt5FolderStore.get("folder").folder, defaultFolder.folder);
  assert.equal(notifications.filter(entry => entry.id === "signalstart-mt5-folder-permission").length, notificationCount + 1);
  assert.deepEqual(await send("CONNECT_MT5"), { ok: true });

  await defaultFolder.folder.removeEntry("receiver.tsv");
  assert.match((await send("CONNECT_MT5")).error, /Choose the MT5 trade folder again/);
  assert.equal(data.mt5Status.state, "setup");
  assert.equal(data.mt5Status.folderCleared, true);
  assert.equal(mt5FolderStore.has("folder"), false);
  assert.equal((await send("GET_STATE")).mt5Connection.copyTrades, false);

  defaultFolder.setWritable(true);
  const written = defaultFolder.writes();
  assert.match((await send("CONNECT_MT5")).error, /Choose the MT5 trade folder/);
  assert.equal(defaultFolder.writes(), written, "access returning cannot reactivate a cleared default");
});

test("MT5 publishes the P/L, open count and copying state of each selected signal", async () => {
  const { folder } = await startMt5Regression("mt5-panel-rows");
  const first = { ...signal, floatingValue: -4.25, floatingDisplay: "-$4.25", openTrades: 2,
    openTradeKeys: ['["07/12/2026","XAUUSD"]', '["07/12/2026","EURUSD"]'] };
  const second = { ...signal, id: "456", name: "Another provider", floatingValue: 9.5, floatingDisplay: "$9.50", openTrades: 3 };
  const ignored = { ...signal, id: "789", name: "Unselected" };
  data.signals = { [first.id]: first, [second.id]: second, [ignored.id]: ignored };
  await send("SET_MT5", { signalIds: ["123", "456"], copyTrades: true });
  const values = () => folder.signalRows().map(row => [row[0], row[1], row[3], ...row.slice(4,5), ...row.slice(6,8)]);
  assert.deepEqual(values(), [
    ["123", "Example", "-$4.25", "2", "1", "1"], ["456", "Another provider", "$9.50", "3", "1", "1"]
  ]);
  assert.equal(folder.signalRows()[0][9], "XAUUSD|EURUSD");
  assert.equal(folder.signalRows()[1][9], "-");
  await send("SET_ENABLED", { id: "456", enabled: false });
  await waitFor(() => folder.signalRows()[1]?.[6] === "0");
  assert.deepEqual(values()[1], ["456", "Another provider", "$9.50", "3", "0", "0"]);
  await send("SET_MT5", { signalIds: ["123", "456"], copyTrades: false });
  assert.equal(values()[0].at(-1), "0");
  assert.deepEqual(values().map(row => row[0]), ["123", "456"]);

  const history = `<table id="historyTable">
    <thead><tr><th>Close date</th><th>Symbol</th><th>Action</th></tr></thead>
    <tbody>
      <tr><td>30.12.2026 23:59:59</td><td>SUMMARY</td><td>Buy</td></tr>
      <tr><td>08.12.2026 01:05:00</td><td>GBPJPY</td><td>Sell</td></tr>
      <tr><td>-</td><td>-</td><td>Withdrawal</td></tr>
      <tr><td>08.12.2026 01:10:00</td><td><nobr>US30</nobr></td><td>Buy</td></tr>
    </tbody></table>`;
  let count = 2;
  const previousFetch = fetchImpl;
  fetchImpl = async () => {
    const existing = htmlResponse("-$4.25", count, count ? [["07/12/2026", "XAUUSD"], ["07/12/2026", "EURUSD"]] : []);
    return { ok: true, text: async () => (await existing.text()) + history };
  };
  try {
    await send("POLL_NOW");
    assert.equal(data.signals["123"].latestClosedTrade.symbol, "US30");
    await waitFor(() => folder.signalRows()[0][9] === "EURUSD|XAUUSD");
    count = 0;
    await send("POLL_NOW");
    await waitFor(() => folder.signalRows()[0][9] === "H:US30");
    assert.equal(folder.signalRows()[0][4], "0");
    assert.equal(folder.rows().some(row => row[0] === "O"), false);
  } finally {
    fetchImpl = previousFetch;
  }
});

test("shared MT5 queue baselines both signals and preserves open trades through a five-minute interval", async context => {
  chrome.runtime.getManifest ??= () => ({ name: "SignalStart Floating PL Watcher" });
  let now = Math.floor(Date.now() / 10_000) * 10_000;
  context.mock.method(Date, "now", () => now);
  context.mock.method(performance, "now", () => now - performance.timeOrigin);
  const first = { ...signal };
  const second = { ...signal, id: "456", name: "Second", url: "https://www.signalstart.com/analysis/second/456" };
  Object.assign(data.signals, { [first.id]: first, [second.id]: second });
  data.settings.pollMinutes = 5;
  data.mt5Connection = { signalId: first.id, checkSeconds: 12, copyTrades: true };
  delete data.mt5Trades;
  const folder = sharedMt5Folder();
  await import("../background.js?multiple-mt5-file");
  assert.deepEqual(await send("CONNECT_MT5"), { ok: true });
  assert.deepEqual(folder.rows().find(row => row[0] === "C"), ["C", "5"], "the background interval replaces the legacy receiver interval");
  assert.equal((await send("GET_STATE")).mt5Connection.copyTrades, false, "legacy copying needs fresh arming");

  const row = (ticket, side = 1) => ({ ticket, symbol: "US30", side, lots: 0.1, sl: 0, tp: 0 });
  const report = (source, rows, documentId = `tab-${source.id}`) => new Promise(resolve => {
    const { url } = source;
    listeners.message({ type: "LIVE_MT5_TRADES", payload: { url, capturedAt: now, sourceAt: now, online: true, count: rows.length, rows } },
      { url, frameId: 0, documentId }, resolve);
  });
  const ordersOnDisk = () => folder.rows().filter(fields => fields[0] === "O");
  const old = row("existing"), sell = { ...row("shared", -1), symbol: "XAUUSD+" };
  const buy = { ...row("shared"), group: '["07/12/2026 09:31","US30"]' };
  const locked = { ...row("locked", 0), group: '["07/12/2026 09:32","US30"]' };
  const configure = (enabled = true) => send("SET_MT5", { signalIds: ["123", "456"], copyTrades: enabled });
  assert.deepEqual(await configure(), { ok: true });
  await report(first, [old]);
  await report(second, [old]);
  assert.deepEqual(data.mt5Trades.orders, []);
  const writes = folder.writes();
  now += 1000;
  await report(first, [old]);
  await report(second, [old]);
  assert.equal(folder.writes(), writes);

  now += 1000;
  await report(first, [old, buy, locked], "duplicate-tab");
  assert.deepEqual(data.mt5Trades.orders, []);
  await report(first, [old, locked, buy]);
  await report(second, [old, sell]);
  await waitFor(() => ordersOnDisk().length === 2);
  const [buyEvent, sellEvent] = ordersOnDisk();
  assert.deepEqual([buyEvent[3], sellEvent[3]], ["123", "456"]);
  assert.equal(sellEvent[4], "XAUUSD+");
  assert.notEqual(buyEvent[1], sellEvent[1]);
  assert.deepEqual(data.mt5Trades.orders.map(order => [order.status, order.symbolTradeIndex]), [
    ["skipped", 2], ["sent", 1], ["sent", 1]
  ]);
  assert.deepEqual([buyEvent.at(-2), sellEvent.at(-2)], ["1", "1"]);
  assert.deepEqual([buyEvent[9], sellEvent[9]], ["Example", "Second"]);
  assert.equal(auxiliaryAlarms.get("signalstart-mt5-receipts").periodInMinutes, 5);

  for (let step = 0; step < 29; step++) {
    now += 10_000;
    await report(second, [old, sell]);
  }
  await waitFor(() => Number(ordersOnDisk().find(row => row[1] === sellEvent[1])?.at(-1)) > now);
  assert.equal(ordersOnDisk().find(row => row[1] === buyEvent[1]).at(-1), "0");
  assert.equal(data.mt5Trades.orders.at(-1).expiresAt - data.mt5Trades.orders.at(-1).at, 315_000);

  folder.receipts([[sellEvent[1], "filled", "1144", "Deal confirmed"]]);
  listeners.alarm({ name: "signalstart-mt5-receipts" });
  await waitFor(() => data.mt5Trades.orders.at(-1).ticket === "1144");

  now += 1000;
  const newer = row("closed-before-check");
  await report(second, [old, sell, newer]);
  const newId = data.mt5Trades.orders.at(-1).id;
  await waitFor(() => Number(ordersOnDisk().find(row => row[1] === newId)?.at(-1)) > now);
  now += 1000;
  await report(second, [old, sell]);
  await waitFor(() => ordersOnDisk().find(row => row[1] === newId)?.at(-1) === "0");
  assert.equal(data.mt5Trades.orders.at(-1).cancelled, true);

  assert.deepEqual(await send("SAVE_SETTINGS", { settings: { pollMinutes: 2 } }), { ok: true });
  const scheduleFile = `schedule-${mt5FolderStore.get("folder").writer}.tsv`;
  await waitFor(() => folder.readFile(scheduleFile)?.split("\t")[4] === "2");
  assert.equal(alarm.periodInMinutes, 2);
  assert.equal(alarm.scheduledTime, now + 120_000);
  assert.deepEqual(folder.readFile(scheduleFile).split("\r\n")[0].split("\t").slice(4), ["2", String(alarm.scheduledTime)]);
  assert.deepEqual(folder.rows().find(row => row[0] === "C"), ["C", "2"]);
  assert.equal((await send("GET_STATE")).mt5Connection.copyTrades, true);
  assert.equal(auxiliaryAlarms.get("signalstart-mt5-receipts").periodInMinutes, 2);
  assert.deepEqual(await configure(false), { ok: true });
  assert.ok(ordersOnDisk().every(row => row.at(-1) === "0"));
  assert.deepEqual(data.mt5Trades.symbolTradeNumbers, { "123": { US30: 2 }, "456": { "XAUUSD+": 1, US30: 1 } });

  await import("../background.js?mt5-index-worker-restart");
  assert.deepEqual(await configure(), { ok: true });
  now += 1000;
  await report(first, [old, buy]);
  now += 1000;
  await report(first, [old, buy, row("third")]);
  await waitFor(() => ordersOnDisk().some(event => event[3] === "123" && event.at(-2) === "3"));
});

test("MT5 fills blank symbols on connection and skips cash-only History pages", async () => {
  const firstPage = `<li>Floating PL: <span>$0.00</span></li><a href="#openTradesListData">Open Trades (0)</a>
    <input id="pageNumInputhistoryListData" onkeydown="inputPage(event,this,11,'historyListData','pt=4&amp;sb=28&amp;st=2&amp;ts=102&amp;id=123')" value="1">`;
  const table = rows => `<table id="historyTable">
    <thead><tr><th>Close date</th><th>Symbol</th><th>Action</th></tr></thead><tbody>${rows}</tbody></table>`;
  const withdrawal = table("<tr><td>-</td><td>-</td><td>Withdrawal</td></tr>");
  const trade = table(`<tr><td>04.12.2026 15:31:32</td><td>0</td><td>Buy</td></tr>
    <tr><td>04.12.2026 15:30:32</td><td>XAUUSD+</td><td>Buy</td></tr>`);
  const pages = [];
  const previousFetch = fetchImpl;
  fetchImpl = async url => {
    const request = new URL(url);
    if (request.pathname === "/paging.html") {
      assert.equal(request.searchParams.get("id"), "123");
      assert.equal(request.searchParams.get("ps"), "100");
      pages.push(request.searchParams.get("p"));
      return { ok: true, text: async () => pages.at(-1) === "2" ? trade : withdrawal };
    }
    return { ok: true, text: async () => firstPage + withdrawal };
  };
  try {
    const { folder, orderRows } = await startMt5Regression("mt5-history-backfill");
    await waitFor(() => folder.signalRows()[0]?.[9] === "H:XAUUSD+");
    assert.deepEqual(pages, ["1", "2"]);
    assert.equal(folder.signalRows()[0][4], "0");
    assert.equal(orderRows().length, 0);
  } finally {
    fetchImpl = previousFetch;
  }
});

test("a frozen feed, offline tab and observation gaps cannot renew or catch up", async context => {
  let now = Math.floor(Date.now() / 10_000) * 10_000;
  context.mock.method(Date, "now", () => now);
  const { folder, report, orderRows } = await startMt5Regression("fresh-feed");
  const first = copyRow("first");
  const originalSample = now;
  await report([]);
  now += 5000;
  await report([first], originalSample);
  await waitFor(() => orderRows()[0] && Number(orderRows()[0].at(-1)) > now);
  const firstLease = Number(orderRows()[0].at(-1));
  for (let step = 0; step < 6; step++) {
    now += 5000;
    await report([first], originalSample);
  }
  await waitFor(() => orderRows()[0]?.at(-1) === "0");
  assert.ok(firstLease <= now);
  assert.match(data.mt5Trades.notes["123"], /fresh SignalStart update/);

  now += 1000;
  await report([first, copyRow("existing-after-gap")]);
  assert.equal(data.mt5Trades.orders.length, 1);
  now += 5000;
  await report([first, copyRow("existing-after-gap"), copyRow("second")]);
  await waitFor(() => orderRows().some(line => Number(line.at(-1)) > now));
  now += 5000;
  await report([first, copyRow("second")], now, false);
  await waitFor(() => orderRows().every(line => line.at(-1) === "0"));
  assert.equal(data.mt5Trades.orders.length, 2);
  assert.ok(folder.writes() > 0);
});

test("volume and stop changes revoke the old payload and settle a racing fill", async context => {
  let now = Date.now();
  context.mock.method(Date, "now", () => now);
  const { folder, report, orderRows } = await startMt5Regression("changed-order");
  const first = copyRow("volume"), second = copyRow("stop");
  await report([]);
  now += 1000;
  await report([first, second]);
  await waitFor(() => orderRows().length === 2 && data.mt5Trades.orders.every(order => order.status === "sent"));
  const [id, stopId] = data.mt5Trades.orders.map(order => order.id);
  now += 1000;
  await report([{ ...first, lots: 0.02 }, { ...second, sl: 4100 }]);
  await waitFor(() => orderRows().every(line => line.at(-1) === "0"));
  assert.equal(data.mt5Trades.orders.length, 2);
  assert.ok(data.mt5Trades.orders.every(order => order.cancelled && order.status === "review"));
  folder.receipts([[id, "partial", "77", "Partially executed", "0.04", "0.06"]]);
  await send("CONNECT_MT5");
  await waitFor(() => data.mt5Trades.orders[0].status === "partial");
  assert.equal(data.mt5Trades.orders[0].filledLots, 0.04);
  folder.receipts([[id, "partial_closed", "77", "Remaining volume cancelled", "0.04", "0.06"],
    [stopId, "filled", "78", "Volume confirmed", "0.1", "0"]]);
  await send("CONNECT_MT5");
  await waitFor(() => data.mt5Trades.orders[0].status === "partial_closed" && data.mt5Trades.orders[1].status === "filled");
});

test("disarm distinguishes file failure and recovery requires explicit rearming", async context => {
  let now = Date.now();
  context.mock.method(Date, "now", () => now);
  const { folder, report, orderRows } = await startMt5Regression("disarm");
  await report([]);
  now += 1000;
  await report([copyRow("pending")]);
  await waitFor(() => orderRows()[0] && data.mt5Trades.orders[0].status === "sent");
  const lease = Number(orderRows()[0].at(-1));
  folder.setWritable(false);
  const paused = await send("SET_MT5", { signalIds: ["123"], copyTrades: false });
  assert.equal(paused.applied, true);
  assert.match(paused.error, /up to 30 seconds/);
  assert.ok(lease > now && lease <= now + 30_000);
  assert.equal((await send("GET_STATE")).mt5Connection.copyTrades, false);
  now = lease + 1000;
  assert.ok(Number(orderRows()[0].at(-1)) < now);
  folder.setWritable(true);
  await send("CONNECT_MT5");
  assert.equal(orderRows()[0].at(-1), "0");
  assert.equal((await send("GET_STATE")).mt5Connection.copyTrades, false);
});

test("an explicit MT5 connection waits briefly for the EA’s receiver file", async context => {
  const { folder } = await startMt5Regression("wait-for-receiver");
  assert.deepEqual(await send("SET_MT5", { signalIds: ["123"], copyTrades: false }), { ok: true });
  const candidate = sharedMt5Folder("Starting terminal", false);
  const receiver = candidate.readFile("receiver.tsv");
  await candidate.folder.removeEntry("receiver.tsv");
  mt5FolderStore.set("pendingFolder", { id: "waiting", folder: candidate.folder });

  const retries = [];
  const setTimer = globalThis.setTimeout;
  context.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (ms !== 1000) return setTimer(fn, ms, ...args);
    retries.push(() => fn(...args));
  });

  const connecting = send("CONNECT_MT5", { selectionId: "waiting" });
  await waitFor(() => retries.length === 1);
  assert.equal(mt5FolderStore.get("folder").folder, folder.folder);
  assert.equal(candidate.writes(), 0);
  candidate.setFile("receiver.tsv", receiver);
  retries.shift()();
  assert.deepEqual(await connecting, { ok: true });
  assert.equal(mt5FolderStore.get("folder").folder, candidate.folder);

  const missing = sharedMt5Folder("Missing receiver", false);
  await missing.folder.removeEntry("receiver.tsv");
  mt5FolderStore.set("pendingFolder", { id: "timeout", folder: missing.folder });
  const timingOut = send("CONNECT_MT5", { selectionId: "timeout" });
  for (let retry = 0; retry < 5; retry++) {
    await waitFor(() => retries.length === 1);
    retries.shift()();
  }
  assert.match((await timingOut).error, /receiver\.tsv.*press Refresh/);
  assert.equal(retries.length, 0);
  assert.equal(mt5FolderStore.has("pendingFolder"), false);
  assert.equal(mt5FolderStore.get("folder").folder, candidate.folder);
  assert.equal(missing.writes(), 0);

  mt5FolderStore.set("pendingFolder", { id: "superseded", folder: missing.folder });
  const superseded = send("CONNECT_MT5", { selectionId: "superseded" });
  await waitFor(() => retries.length === 1);
  mt5FolderStore.set("pendingFolder", { id: "newer", folder: folder.folder });
  missing.setFile("receiver.tsv", receiver);
  retries.shift()();
  assert.match((await superseded).error, /folder selection changed/);
  assert.equal(mt5FolderStore.get("pendingFolder").id, "newer");
  assert.equal(mt5FolderStore.get("folder").folder, candidate.folder);
  assert.equal(missing.writes(), 0);
  mt5FolderStore.delete("pendingFolder");
});

test("folder activation survives interrupted writes, competing writers and status failures", async context => {
  const { folder } = await startMt5Regression("activation");
  await send("SET_MT5", { signalIds: ["123"], copyTrades: false });
  const candidate = sharedMt5Folder("Candidate", false);
  candidate.interruptWrite();
  mt5FolderStore.set("pendingFolder", { id: "first", folder: candidate.folder });
  assert.match((await send("CONNECT_MT5", { selectionId: "first" })).error, /interrupted write/);
  assert.equal(candidate.readFile("owned snapshot"), "");
  assert.equal(mt5FolderStore.get("folder").folder, folder.folder);

  const originalSet = chrome.storage.local.set;
  context.mock.method(chrome.storage.local, "set", async next => {
    if (next.mt5Connection) throw new Error("Copy setting refused");
    await originalSet(next);
  });
  mt5FolderStore.set("pendingFolder", { id: "second", folder: candidate.folder });
  assert.match((await send("CONNECT_MT5", { selectionId: "second" })).error, /setting refused/);
  assert.equal(mt5FolderStore.get("folder").folder, folder.folder);
  context.mock.restoreAll();

  mt5FolderStore.set("pendingFolder", { id: "third", folder: candidate.folder });
  context.mock.method(chrome.storage.local, "set", async next => {
    if (next.mt5Status) throw new Error("Status write refused");
    await originalSet(next);
  });
  const committed = await send("CONNECT_MT5", { selectionId: "third" });
  assert.equal(committed.applied, true);
  assert.match(committed.error, /save the MT5 connection status/);
  assert.equal(mt5FolderStore.get("folder").folder, candidate.folder);
  context.mock.restoreAll();
  await import("../background.js?activation-restarted");
  await send("CONNECT_MT5");
  assert.equal(data.mt5Status.folder, "Candidate");
  const snapshot = candidate.readFile("owned snapshot");
  const firstWriter = mt5FolderStore.get("writerId");
  const previousWriter = data.mt5WriterId;
  mt5FolderStore.delete("writerId");
  delete data.mt5WriterId;
  mt5FolderStore.set("pendingFolder", { id: "other-writer", folder: candidate.folder });
  assert.match((await send("CONNECT_MT5", { selectionId: "other-writer" })).error, /Another browser installation/);
  assert.equal(candidate.readFile("owned snapshot"), snapshot);
  mt5FolderStore.set("writerId", firstWriter);
  data.mt5WriterId = previousWriter;
});

test("the original MT5 folder can be reselected after the browser evicts IndexedDB", async () => {
  chrome.runtime.getManifest = () => ({ name: "SignalStart Watcher (dev)" });
  const connected = sharedMt5Folder("Existing MT5 connection");
  const legacy = crypto.randomUUID();
  const saved = mt5FolderStore.get("folder");
  mt5FolderStore.set("folder", { ...saved, id: "legacy-folder", writer: legacy });
  mt5FolderStore.set("writerId", legacy);
  connected.setFile(`writer-${legacy}.claim`, "");
  delete data.mt5WriterId;
  await import("../background.js?mt5-before-eviction");
  assert.deepEqual(await send("CONNECT_MT5"), { ok: true });
  assert.equal(data.mt5WriterId, legacy, "migrate the existing writer without changing its claim");

  mt5FolderStore.clear();
  await import("../background.js?mt5-after-eviction");
  assert.match((await send("CONNECT_MT5")).error, /lost the saved MT5 folder selection/);
  assert.equal(data.mt5Status.state, "setup");
  mt5FolderStore.set("pendingFolder", { id: "restore-original-folder", folder: connected.folder });
  assert.deepEqual(await send("CONNECT_MT5", { selectionId: "restore-original-folder" }), { ok: true });
  assert.equal(mt5FolderStore.get("folder").writer, legacy);
  const claims = [];
  for await (const name of connected.folder.keys()) if (name.endsWith(".claim")) claims.push(name);
  assert.deepEqual(claims, [`writer-${legacy}.claim`]);
});

test("a concurrent first-time claim preserves the other profile's files", async () => {
  const { folder } = await startMt5Regression("claim-race");
  await send("SET_MT5", { signalIds: ["123"], copyTrades: false });
  const candidate = sharedMt5Folder("Concurrent candidate", false);
  const other = "11111111-1111-1111-1111-111111111111";
  const keys = candidate.folder.keys;
  let scans = 0;
  candidate.folder.keys = async function* () {
    if (++scans === 2) candidate.setFile(`writer-${other}.claim`, "");
    yield* keys();
  };
  mt5FolderStore.set("pendingFolder", { id: "simultaneous-claim", folder: candidate.folder });
  assert.match((await send("CONNECT_MT5", { selectionId: "simultaneous-claim" })).error, /Another browser installation/);
  assert.deepEqual((await Array.fromAsync(candidate.folder.keys())).sort(), ["receiver.tsv", `writer-${other}.claim`]);
  assert.equal(mt5FolderStore.get("folder").folder, folder.folder);
});

test("late receipts reconcile and review history leaves room for new trades", async context => {
  let now = Date.now();
  context.mock.method(Date, "now", () => now);
  const { folder, report, orderRows } = await startMt5Regression("queue-capacity");
  const oldOrder = (index, age, status) => ({
    id: index.toString(16).padStart(28, "0"), status, at: now - age, expiresAt: now - age + 60_000,
    symbol: "US30", side: 1, lots: 0.1, sl: 0, tp: 0, signalId: "123"
  });
  const late = oldOrder(900, 8 * 86_400_000, "sent");
  data.mt5Trades = { orders: [...Array.from({ length: 100 }, (_, index) => oldOrder(index, 3_600_000, "review")), late], notes: {} };
  folder.receipts([[late.id, "filled", "9898", "Confirmed"]]);
  await send("CONNECT_MT5");
  await waitFor(() => data.mt5Trades.orders.at(-1).status === "filled");
  await report([]);
  now += 1000;
  await report([copyRow("new-entry")]);
  await waitFor(() => orderRows().some(row => Number(row.at(-1)) > now));
  assert.equal(data.mt5Trades.orders.length, 102);
  assert.equal(orderRows().filter(row => Number(row.at(-1)) > now).length, 1);
  assert.ok(orderRows().length <= 101);
});

test("a damaged results file is preserved and cannot authorize new writes", async () => {
  const { folder } = await startMt5Regression("bad-results");
  const prior = folder.readFile("owned snapshot");
  const broken = "SSB5\t12345\tDemo\r\ninvalid result record\r\nEND\r\n";
  folder.setFile("results.tsv", broken);
  const result = await send("CONNECT_MT5");
  assert.match(result.error, /invalid order records/);
  assert.equal(folder.readFile("owned snapshot"), prior);
  assert.equal(folder.readFile("results.tsv"), broken);
});

test("MT5 alert storage errors preserve independent desktop and Telegram alerts", async context => {
  await startMt5Regression("independent-channels");
  const calls = [];
  fetchImpl = async (url, options) => {
    const method = url.split("/").at(-1);
    if (method === "getMe") return Response.json({ ok: true, result: { is_bot: true, username: "fixture_bot" } });
    if (method === "getUpdates") return Response.json({ ok: true, result: [
      { message: { text: `/start ${telegramConnection.code}`, chat: { id: 789, type: "private" } } }
    ] });
    calls.push(JSON.parse(options.body));
    return Response.json({ ok: true, result: {} });
  };
  await send("BEGIN_TELEGRAM", { token: "123:test_bot" });
  await send("FINISH_TELEGRAM");
  await send("TOGGLE_TELEGRAM", { enabled: true });
  await send("SAVE_SETTINGS", { settings: { notificationsEnabled: true, alertOnOpenTrades: true } });
  const originalSet = chrome.storage.local.set;
  context.mock.method(chrome.storage.local, "set", async next => {
    if (next.mt5Alerts) throw new Error("Simulated MT5 alert storage failure");
    await originalSet(next);
  });
  const count = notifications.length;
  await live(0, 1);
  await live(0, 1);
  assert.equal(notifications.length, count + 1);
  assert.equal(calls.length, 1);
  await live(0, 2);
  assert.match(data.signals["123"].error, /MT5 notification failed/);
  await send("DISCONNECT_TELEGRAM");
});

test("a timed-out poll retries once while another watched signal progresses", async context => {
  chrome.runtime.getManifest ??= () => ({ name: "SignalStart Floating PL Watcher" });
  await startMt5Regression("poll-timeouts");
  const second = { ...signal, id: "456", url: "https://www.signalstart.com/analysis/second/456" };
  const third = { ...signal, id: "789", url: "https://www.signalstart.com/analysis/third/789" };
  Object.assign(data.signals, { [second.id]: second, [third.id]: third });
  const setTimer = globalThis.setTimeout;
  context.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => setTimer(callback, ms === 12_000 ? 80 : ms, ...args));
  const hang = signal => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const attempts = new Map();
  const firstRequestTimes = [];
  const previousFetch = fetchImpl;
  context.after(() => { fetchImpl = previousFetch; });
  fetchImpl = (url, options) => {
    const attempt = (attempts.get(url) ?? 0) + 1;
    attempts.set(url, attempt);
    if (url === signal.url) {
      firstRequestTimes.push(performance.timeOrigin + performance.now());
      return attempt === 1 ? hang(options.signal) : htmlResponse("$17");
    }
    if (url === second.url) return { ok: true, text: () => hang(options.signal) };
    return htmlResponse("$42");
  };
  const poll = send("POLL_NOW");
  await waitFor(() => data.signals["789"].floatingValue === 42);
  assert.equal(attempts.get(signal.url), 1, "another signal can finish before the retry");
  assert.deepEqual(await poll, { ok: true });
  assert.equal(data.signals["123"].floatingValue, 17);
  assert.equal(data.signals["123"].error, null);
  assert.ok(data.signals["123"].sampleAt > firstRequestTimes[0] &&
    data.signals["123"].sampleAt <= firstRequestTimes[1], "the successful retry uses its own request time");
  assert.match(data.signals["456"].error, /timed out/);
  assert.deepEqual([attempts.get(signal.url), attempts.get(second.url), attempts.get(third.url)], [2, 2, 1]);
  assert.equal(data.monitoringPaused ?? "", "");
});

test("the extension-selected signal buffers direction samples while trade copying is off and invalidates an interrupted feed", async context => {
  let now = Date.now();
  context.mock.method(Date, "now", () => now);
  const { folder, orderRows } = await startMt5Regression("direction-feed");
  const source = { ...signal, id: "423987", name: "Sample FX", url: "https://www.signalstart.com/analysis/sample-fx/423987" };
  data.signals[source.id] = source;
  assert.deepEqual(await send("SET_MT5", { signalIds: [source.id], copyTrades: false }), { ok: true });
  assert.deepEqual((await send("GET_STATE")).mt5DirectionSignalIds, [source.id]);
  const writer = mt5FolderStore.get("folder").writer;
  const name = `direction-${source.id}-${writer}.tsv`;
  const rows = (id = source.id) => folder.readFile(`direction-${id}-${writer}.tsv`)?.trimEnd().split("\r\n").slice(1,-1).map(line => line.split("\t")) || [];
  const report = (count, pl, sourceAt = now, documentId = "source-tab", key = '["07/12/2026","EURUSD"]', url = source.url) =>
    new Promise(resolve => {
      listeners.message({ type: "LIVE_MT5_DIRECTION", payload: {
        url, capturedAt: now, sourceAt, count, key: count === 1 ? key : null, pl
      } }, { url, frameId: 0, documentId }, resolve);
    });
  const observeTrades = (trades, sourceAt = now) => new Promise(resolve => {
    const url = source.url;
    listeners.message({ type: "LIVE_MT5_TRADES",
      payload: { url, capturedAt: now, sourceAt, online: true, count: trades.length, rows: trades } },
    { url, frameId: 0, documentId: "source-tab" }, resolve);
  });
  await observeTrades([]);
  await report(0, 0);
  const openedAt = now += 5000;
  await observeTrades([{ ...copyRow("estimate-1"), symbol: "EURUSD", group: '["07/12/2026","EURUSD"]' }]);
  await report(1, -5);
  now += 1000;
  await report(1, -11, now, "duplicate-tab");
  now += 1000;
  await report(1, -4, openedAt); // An unchanged provider sample supplies no new evidence.
  now += 1000;
  await report(1, -3);
  await waitFor(() => rows().length === 4);
  assert.deepEqual(rows().map(row => Number(row[2])), [-1, 0, 1, 1]);
  assert.deepEqual(rows().filter(row => row[2] === "1").map(row => Number(row[3])), [-5, -3]);
  assert.equal(rows().find(row => row[2] === "1")[6], "1");
  const latestSourceAt = now;
  now += 1000;
  await observeTrades([{ ...copyRow("estimate-replacement"), symbol: "EURUSD", group: '["07/12/2026","EURUSD"]' }], latestSourceAt);
  await report(1, -3, latestSourceAt);
  await waitFor(() => rows().at(-1)?.[2] === "-1");
  now += 5000;
  await report(1, -3, null);
  await waitFor(() => rows().at(-1)?.[2] === "-1");
  assert.equal(orderRows().length, 0);
  assert.equal(folder.readFile(name).split("\r\n")[0].split("\t").at(-1), source.id);
  assert.deepEqual(rows().filter(row => row[2] === "1").map(row => row[5]), ["EURUSD", "EURUSD"]);

  // Both sources retain independent observations, including simultaneous openings.
  await send("SET_MT5", { signalIds: [signal.id, source.id], copyTrades: false });
  assert.deepEqual((await send("GET_STATE")).mt5DirectionSignalIds, [signal.id, source.id]);
  now += 5000;
  await report(0, 0);
  await report(0, 0, now, "next-tab", null, signal.url);
  now += 5000;
  await report(1, -5, now, "source-tab", '["08/12/2026","GBPUSD"]');
  await report(1, 3, now, "next-tab", '["08/12/2026","GBPJPY"]', signal.url);
  await waitFor(() => rows().at(-1)?.[5] === "GBPUSD" && rows(signal.id).at(-1)?.[5] === "GBPJPY");
  // A verified order and an estimate must never be produced for the same visible opening.
  await send("SET_MT5", { signalIds: [signal.id, source.id], copyTrades: true });
  now += 5000;
  await observeTrades([]);
  await report(0, 0);
  now += 5000;
  const group = '["08/12/2026","EURUSD"]';
  await observeTrades([{ ...copyRow("visible"), symbol: "EURUSD", group }]);
  await report(1, 3, now, "source-tab", group);
  await waitFor(() => rows().at(-1)?.[2] === "-1" && orderRows().some(row => row[4] === "EURUSD"));
  now += 5000;
  await observeTrades([]);
  await report(0, 0);
  now += 5000;
  await observeTrades([{ ...copyRow("locked"), symbol: "GBPUSD", group: '["08/12/2026","GBPUSD"]', side: 0, lots: null }]);
  await report(1, -1, now, "source-tab", '["08/12/2026","GBPUSD"]');
  await waitFor(() => rows().at(-1)?.[5] === "GBPUSD");
  assert.ok(!orderRows().some(row => row[4] === "GBPUSD"));
  await send("SET_ENABLED", { id: signal.id, enabled: false });
  await waitFor(() => rows(signal.id).length === 0);
  assert.deepEqual((await send("GET_STATE")).mt5DirectionSignalIds, [source.id]);
  assert.equal(rows().at(-1)[5], "GBPUSD");
  await send("SET_MT5", { signalIds: [], copyTrades: false });
  assert.equal(rows().length, 0);
});

for (const [existingCount, trigger] of [[0, "poll"], [3, "poll"], [1, "live"], [0, "live"], [0, "poll-retry"]]) {
  test(`a ${trigger} update alerts and checks a locked opening from ${existingCount} to ${existingCount + 1}`, async context => {
    const { folder, orderRows } = await startMt5Regression(`opening-${trigger}-${existingCount}`);
    if (existingCount === 3) folder.setFile("receiver-mixed-estimates.tsv", "SSME1\t12345\tDemo\t1\r\n");
    const writer = mt5FolderStore.get("folder").writer;
    const name = `direction-123-${writer}.tsv`;
    const rows = () => (folder.readFile(name) || "").trimEnd().split("\r\n").slice(1, -1).map(line => line.split("\t"));
    const schedule = () => folder.readFile(`schedule-${writer}.tsv`);
    const setTimer = globalThis.setTimeout;
    const followups = [];
    context.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
      if (ms !== 8000) return setTimer(callback, ms, ...args);
      followups.push(callback);
      return { unref() {} };
    });
    const before = Date.now() - 5000;
    const existing = Array.from({ length: existingCount }, () => ["04/12/2026", "AUDCAD"]);
    const added = ["09/12/2026", "AUDCAD"];
    data.signals["123"] = { ...signal, openTrades: existingCount, openTradesSampleAt: before, sampleAt: before,
      openTradeKeys: existing.map(row => JSON.stringify(row)) };
    data.settings = { ...data.settings, notificationsEnabled: true, alertOnOpenTrades: true };
    const page = (open, pl) => htmlResponse(pl, open.length, open);
    let incomplete = trigger === "poll-retry";
    fetchImpl = async () => {
      if (incomplete) {
        incomplete = false;
        return htmlResponse("-$1.00", 1);
      }
      return page([...existing, added], "-$1.00");
    };
    context.after(() => { fetchImpl = async () => htmlResponse("$0.00"); });

    if (trigger === "live") {
      const payload = { url: signal.url, openTrades: existingCount + 1, capturedAt: performance.timeOrigin + performance.now(),
        openTradeKeys: existingCount ? [...existing, added].map(row => JSON.stringify(row)) : null };
      let finishNotification;
      if (existingCount === 0) {
        context.mock.method(chrome.notifications, "create", async id => {
          if (finishNotification) return id;
          return new Promise(resolve => { finishNotification = () => resolve(id); });
        });
      }
      const observed = send("LIVE_STATS", { payload });
      try {
        if (existingCount === 0) await waitFor(() => finishNotification && rows().some(row => row[7] === "1"));
      } finally {
        finishNotification?.();
        await observed;
      }
    } else {
      await send("POLL_NOW");
    }
    await waitFor(() => rows().some(row => row[7] === "1") && data.mt5Alerts.length === 1);
    assert.match(data.mt5Alerts[0].title, /New trade opened/);
    assert.equal(rows()[0][2], String(existingCount + 1));
    assert.equal(rows()[0][4], added[0]);
    assert.equal(rows()[0][5], added[1]);
    assert.equal(rows()[0][0], rows()[0][1], "the opening uses the time of the refresh");
    assert.equal(rows()[0][6], "1");
    assert.equal(folder.readFile(`mixed-direction-123-${writer}.tsv`), undefined);
    assert.equal(orderRows().length, 0);
    assert.match(data.mt5Trades.estimateNotes["123"].text, /queued for direction estimation/);
    assert.equal(followups.length, 1);
    const openingSchedule = schedule();
    assert.deepEqual(openingSchedule.split("\r\n")[0].split("\t").slice(4), [
      String(alarm.periodInMinutes), String(alarm.scheduledTime)
    ]);

    fetchImpl = async () => page([added, ...existing], "-$2.00");
    await new Promise(resolve => setTimer(resolve, 5));
    await followups.shift()();
    await waitFor(() => rows().at(-1)?.[3] === "-2.000000");
    assert.equal(rows().filter(row => row[7] === "1").length, 1);
    assert.equal(schedule(), openingSchedule, "P/L follow-ups do not wake the idle receiver");

    fetchImpl = async () => page(existing, "$0.00");
    await new Promise(resolve => setTimer(resolve, 5));
    await send("POLL_NOW");
    await waitFor(() => rows().at(-1)?.[2] === (existingCount ? "-1" : "0"));
    const closeFile = `closes-${writer}.tsv`;
    await waitFor(() => folder.readFile(closeFile)?.includes("\nG\t") && schedule() !== openingSchedule);
    const queuedAt = Number(folder.readFile(closeFile).split("\r\n")[1].split("\t")[2]);
    assert.ok(queuedAt >= before);
    fetchImpl = async () => { throw new Error("A closed estimate must stop fetching."); };
    for (const followup of followups) await followup();
    assert.equal(data.mt5Trades.closes.filter(close => close.group).length, 1);
  });
}

for (const [limit, minutes, age, eligible] of [
  [undefined, 5, 566_000, true], [4, 5, 600_001, false],
  [12, 5, 660_000, true], [10, 15, 915_000, true]
]) {
  test(`estimated opening with a previous count ${age}ms old at a ${minutes}-minute interval`, async context => {
    chrome.runtime.getManifest ??= () => ({ name: "SignalStart Watcher (dev)" });
    delete data.settings.maxPreviousTradeCountAgeMinutes;
    const { folder } = await startMt5Regression(`old-opening-baseline-${age}`);
    await send("SAVE_SETTINGS", { settings: { pollMinutes: minutes,
      ...(limit !== undefined && { maxPreviousTradeCountAgeMinutes: limit }) } });
    assert.equal(data.settings.maxPreviousTradeCountAgeMinutes, Math.max(10, limit ?? 10));
    const now = Date.now();
    context.mock.method(Date, "now", () => now);
    context.mock.method(performance, "now", () => now - performance.timeOrigin);
    const setTimer = globalThis.setTimeout;
    context.mock.method(globalThis, "setTimeout", (callback, delay, ...args) =>
      delay === 8000 ? { unref() {} } : setTimer(callback, delay, ...args));
    data.signals["123"] = { ...signal, openTradesSampleAt: now - age, openTradeKeys: [] };
    fetchImpl = async () => htmlResponse("-$1.00", 1, [["09/12/2026", "XAUUSDM"]]);
    context.after(() => { fetchImpl = async () => htmlResponse("$0.00"); });

    await send("POLL_NOW");
    const writer = mt5FolderStore.get("folder").writer;
    const path = `direction-123-${writer}.tsv`;
    assert.match(data.mt5Trades.estimateNotes["123"].text, eligible ? /queued for direction estimation/ : /previous open-trade count was too old/);
    assert.equal(!!folder.readFile(path), eligible);
  });
}

for (const [label, seconds, lossAt] of [["legacy", null, 240_000], ["default", 800, 720_000],
  ["custom shorter", 180, 160_000], ["custom longer", 600, 480_000]]) {
  test(`the ${label} follow-up window delivers slow P/L changes and stops at the EA deadline`, async context => {
    chrome.runtime.getManifest ??= () => ({ name: "SignalStart Watcher (dev)" });
    const { folder } = await startMt5Regression(`gold-slow-direction-${label}`);
    if (seconds !== null) folder.setFile("receiver-estimates.tsv", `SSE1\t12345\tDemo\t${seconds}\r\n`);
    const now = Date.now();
    let elapsed = 0;
    context.mock.method(Date, "now", () => now + elapsed);
    context.mock.method(performance, "now", () => now - performance.timeOrigin + elapsed);
    const setTimer = globalThis.setTimeout;
    const followups = [];
    context.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
      if (ms !== 8000) return setTimer(callback, ms, ...args);
      followups.push(callback);
      return { unref() {} };
    });
    const open = [["09/12/2026", "XAUUSDM"]];
    const path = `direction-123-${mt5FolderStore.get("folder").writer}.tsv`;
    const samples = () => folder.readFile(path)?.trimEnd().split("\r\n").slice(1, -1)
      .map(line => line.split("\t")) || [];
    data.signals["123"] = { ...signal, openTradesSampleAt: now - 5_000, openTradeKeys: [] };
    context.after(() => { fetchImpl = async () => htmlResponse("$0.00"); });
    fetchImpl = async () => htmlResponse("-$3.29", 1, open);
    await send("POLL_NOW");
    await waitFor(() => samples()[0]?.[7] === "1");

    for (elapsed = 8_000; elapsed < (seconds ?? 270) * 1000; elapsed += 8_000) {
      const pl = elapsed < 120_000 ? "-$3.29" : elapsed < lossAt ? "-$6.19" : "-$9.10";
      const incomplete = elapsed === 32_000;
      fetchImpl = async () => htmlResponse(pl, 1, incomplete ? undefined : open);
      assert.equal(followups.length, 1);
      await followups.shift()();
      if (!incomplete) await waitFor(() => Number(samples().at(-1)?.[0]) === now + elapsed);
    }
    assert.equal(followups.length, 0, "the extension stops checking after the bounded opening window");
    assert.deepEqual([...new Set(samples().map(row => row[3]))], ["-3.290000", "-6.190000", "-9.100000"]);
    assert.ok(samples().every(row => row[2] === "1"), "a partial response did not report a closed or replaced trade");
    assert.equal(samples().filter(row => row[7] === "1").length, 1);
  });
}

test("a close seen by a follow-up establishes the baseline for a later opening with the same date and symbol", async context => {
  chrome.runtime.getManifest = () => ({ name: "SignalStart Watcher (dev)" });
  const { folder, orderRows } = await startMt5Regression("follow-up-close-then-same-group-opening");
  let now = Date.now();
  context.mock.method(Date, "now", () => now);
  context.mock.method(performance, "now", () => now - performance.timeOrigin);
  const setTimer = globalThis.setTimeout;
  const followups = [];
  context.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
    if (ms !== 8000) return setTimer(callback, ms, ...args);
    followups.push(callback);
    return { unref() {} };
  });
  context.after(() => { fetchImpl = async () => htmlResponse("$0.00"); });

  const open = [["10/12/2026", "XAUUSD"]];
  const writer = mt5FolderStore.get("folder").writer;
  const samples = () => (folder.readFile(`direction-123-${writer}.tsv`) || "").trimEnd()
    .split("\r\n").slice(1, -1).map(line => line.split("\t"));
  const openings = () => samples().filter(row => row[7] === "1");
  data.signals["123"] = { ...signal, openTradesSampleAt: now - 5000, openTradeKeys: [] };

  fetchImpl = async () => htmlResponse("$0.07", 1, open);
  await send("POLL_NOW");
  await waitFor(() => openings().length === 1);
  assert.equal(openings()[0][6], "1");
  const historyCheckedAt = data.signals["123"].historyCheckedAt;

  now += 8000;
  fetchImpl = async () => htmlResponse("$0.00", 0);
  assert.equal(followups.length, 1);
  await followups.shift()();
  await waitFor(() => samples().at(-1)?.[2] === "0");
  assert.equal(samples().at(-1)?.[1], String(now), "confirmed flat is distinct from an interrupted feed");
  assert.equal(data.signals["123"].openTrades, 0);
  assert.equal(data.signals["123"].openTradesSampleAt, now);
  assert.deepEqual(data.signals["123"].openTradeKeys, []);
  assert.equal(data.signals["123"].historyCheckedAt, historyCheckedAt);
  assert.equal(followups.length, 0);

  // A worker restart can discard the temporary estimate, but the verified count is saved.
  await import("../background.js?restart-after-follow-up-close");
  now += 60_000;
  fetchImpl = async () => htmlResponse("-$1.22", 1, open);
  await send("POLL_NOW");
  await waitFor(() => openings().some(row => Number(row[0]) === now));
  assert.deepEqual(openings().at(-1).slice(4, 7), ["10/12/2026", "XAUUSD", "2"]);
  assert.equal(data.mt5Trades.symbolTradeNumbers["123"].XAUUSD, 2);
  assert.deepEqual(orderRows(), []);
});

for (const transition of ["disabled", "close", "replace"]) {
  const enabled = transition !== "disabled";
  test(`mixed-symbol inference ${enabled ? `uses its own feed and cancels on ${transition}` : "is off by default"}`, async context => {
    chrome.runtime.getManifest = () => ({ name: "SignalStart Watcher (dev)" });
    const { folder, orderRows, report } = await startMt5Regression(`mixed-inference-${transition}`);
    if (enabled) folder.setFile("receiver-mixed-estimates.tsv", "SSME1\t12345\tDemo\t1\r\n");
    let now = Date.now();
    context.mock.method(Date, "now", () => now);
    context.mock.method(performance, "now", () => now - performance.timeOrigin);
    const setTimer = globalThis.setTimeout;
    const followups = [];
    context.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
      if (ms !== 8000) return setTimer(callback, ms, ...args);
      followups.push(callback);
      return { unref() {} };
    });
    context.after(() => { fetchImpl = async () => htmlResponse("$0.00"); });

    const old = [["03/12/2026", "USOUSD"], ["03/12/2026", "USOUSD"],
      ["04/12/2026", "USOUSD"], ["10/12/2026", "GBPCAD.I"]];
    const added = ["10/12/2026", "AUDNZD.I"];
    data.signals["123"] = { ...signal, openTrades: old.length };
    for (let i = 1; i <= 7; i++) {
      now += 5 * 60_000;
      fetchImpl = async () => htmlResponse(`$${i}.00`, old.length, old);
      await send("POLL_NOW");
    }
    assert.equal(data.signals["123"].mixedDirectionBaseline?.samples.length, enabled ? 7 : undefined);

    // The baseline must be available even when the browser worker restarts between polls.
    await import(`../background.js?mixed-inference-restart-${transition}`);
    now += 5 * 60_000;
    const liveRows = entries => entries.map(([date, symbol]) => {
      const group = JSON.stringify([date, symbol]);
      return { symbol, group, fallback: group, side: 0 };
    });
    if (enabled) await report(liveRows(old));
    fetchImpl = async () => htmlResponse("$9.00", 5, [added, ...old]);
    await send("POLL_NOW");
    const writer = mt5FolderStore.get("folder").writer;
    const path = `mixed-direction-123-${writer}.tsv`;
    const lines = () => folder.readFile(path)?.trimEnd().split("\r\n") || [];
    assert.equal(folder.readFile(`direction-123-${writer}.tsv`), undefined);
    assert.deepEqual(orderRows(), []);
    if (!enabled) {
      assert.equal(folder.readFile(path), undefined);
      assert.equal(followups.length, 0);
      return;
    }
    await waitFor(() => lines().length === 10);
    assert.deepEqual(lines()[0].split("\t").slice(4), [
      "123", String(now), "5", "AUDNZD.I", "10/12/2026", "1", "GBPCAD.I|USOUSD", "7", "1"
    ]);
    assert.equal(followups.length, 1);
    now += 1000;
    await report(liveRows([added, ...old]));
    assert.equal(data.mt5Trades.symbolTradeNumbers["123"]["AUDNZD.I"], 1,
      "a live observation of the same opening keeps its mixed estimate's index");
    now += 8000;
    fetchImpl = async () => htmlResponse("$8.00", 5, [added, ...old]);
    await followups.shift()();
    await waitFor(() => lines().at(-2) === `${now}\t8.000000`);
    now += 8000;
    const replacement = ["11/12/2026", "GBPCAD.I"];
    const changed = transition === "close" ? old : [added, ...old.slice(0, 3), replacement];
    const removed = transition === "close" ? added : old.at(-1);
    fetchImpl = async () => htmlResponse("$7.00", changed.length, changed);
    await followups.shift()();
    await waitFor(() => lines().length === 2 && data.mt5Trades.closes?.some(close => close.sourceGroup === JSON.stringify(removed)));
    assert.equal(followups.length, 0);
    assert.deepEqual(orderRows(), []);
  });
}

test("unusable EA settings stop an earlier estimate when the open trades change", async context => {
  const { folder } = await startMt5Regression("invalid-estimate-window");
  const path = `direction-123-${mt5FolderStore.get("folder").writer}.tsv`;
  const samples = () => folder.readFile(path)?.trimEnd().split("\r\n").slice(1, -1).map(line => line.split("\t")) || [];
  const first = ["09/12/2026 14:00:07", "GBPUSD"];
  const second = ["09/12/2026 15:00:12", "GBPUSD"];
  data.signals["123"] = { ...signal, openTradesSampleAt: Date.now() - 5000, openTradeKeys: [] };
  context.after(() => { fetchImpl = async () => htmlResponse("$0.00"); });

  folder.setFile("receiver-estimates.tsv", "SSE1\t12345\tDemo\t600\r\n");
  fetchImpl = async () => htmlResponse("-$1.00", 1, [first]);
  await send("POLL_NOW");
  await waitFor(() => samples()[0]?.[7] === "1");

  folder.setFile("receiver-estimates.tsv", "SSE1\t99999\tDemo\t600\r\n");
  fetchImpl = async () => htmlResponse("-$2.00", 2, [second, first]);
  await send("POLL_NOW");
  await waitFor(() => samples().at(-1)?.[2] === "-1");
  assert.match(data.mt5Trades.estimateNotes["123"].text, /Could not validate the direction follow-up window/);
  assert.equal(samples().filter(row => row[7] === "1").length, 1);
});

test("a refresh that shows a different trade records a skip without arming an estimate", async context => {
  const { folder, orderRows } = await startMt5Regression("recheck-different-opening");
  const before = Date.now() - 5000;
  data.signals["123"] = { ...signal, openTrades: 0, openTradesSampleAt: before, openTradeKeys: [] };
  fetchImpl = async () => htmlResponse("-$2.00", 1, [["09/12/2026", "XAUUSD"]]);
  context.after(() => { fetchImpl = async () => htmlResponse("$0.00"); });

  await send("LIVE_STATS", { payload: {
    url: signal.url, openTrades: 1, openTradeKeys: ['["09/12/2026","AUDCAD"]'],
    capturedAt: performance.timeOrigin + performance.now()
  } });
  assert.match(data.mt5Trades.estimateNotes["123"].text, /could not confirm the same opening/);
  assert.equal(folder.readFile(`direction-123-${mt5FolderStore.get("folder").writer}.tsv`), undefined);
  assert.equal(orderRows().length, 0);
});

for (const ambiguous of [false, true]) {
  test(`a live count jump ${ambiguous ? "isolates the unique addition" : "queues each identifiable opening"}`, async context => {
    const { folder, orderRows } = await startMt5Regression(`batch-opening-${ambiguous}`);
    const before = Date.now() - 5000;
    const old = ["08/12/2026", "AUDCAD"];
    const first = ["09/12/2026 09:31", "AUDCAD"];
    const second = ["09/12/2026 09:32", "AUDCAD"];
    const open = [old, ambiguous ? old : first, second];
    data.signals["123"] = { ...signal, openTrades: 1, openTradesSampleAt: before,
      openTradeKeys: [JSON.stringify(old)] };
    let requests = 0;
    fetchImpl = async () => { requests++; return htmlResponse("-$2.00", 3, open); };
    context.after(() => { fetchImpl = async () => htmlResponse("$0.00"); });
    const setTimer = globalThis.setTimeout;
    const followups = [];
    context.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
      if (ms !== 8000) return setTimer(callback, ms, ...args);
      followups.push(callback);
      return { unref() {} };
    });

    await send("LIVE_STATS", { payload: {
      url: signal.url, openTrades: 3, openTradeKeys: open.map(row => JSON.stringify(row)),
      capturedAt: performance.timeOrigin + performance.now()
    } });
    const writer = mt5FolderStore.get("folder").writer;
    const file = `direction-123-${writer}.tsv`;
    const samples = () => folder.readFile(file)?.trimEnd().split("\r\n").slice(1, -1).map(line => line.split("\t")) || [];
    await waitFor(() => samples().some(row => row[7] === "1"));
    assert.equal(requests, 1, "one immediate refresh covers all added trades");
    assert.equal(followups.length, 1, "one P/L sampling loop serves the whole basket");
    const [opening] = samples();
    assert.deepEqual(opening.slice(2), [
      "3", "-2.000000", second[0], "AUDCAD", ambiguous ? "1" : "2", "1", ambiguous ? "1|-" : `1|${first[0]}=1`
    ]);
    assert.equal(data.mt5Trades.symbolTradeNumbers["123"].AUDCAD, ambiguous ? 1 : 2);
    assert.match(data.mt5Trades.estimateNotes["123"].text, ambiguous ? /1 of 2 openings/ : /2 of 2 openings/);
    assert.deepEqual(orderRows(), []);

    fetchImpl = async () => htmlResponse("-$3.00", 3, [...open].reverse());
    await new Promise(resolve => setTimer(resolve, 5));
    await followups.shift()();
    await waitFor(() => samples().at(-1)?.[3] === "-3.000000");
    assert.equal(samples().filter(row => row[7] === "1").length, 1);
    assert.equal(samples().at(-1).length, 7, "follow-ups carry one shared P/L sample");

    fetchImpl = async () => htmlResponse("-$1.00", 2, open.slice(0, 2));
    await new Promise(resolve => setTimer(resolve, 5));
    await send("POLL_NOW");
    await waitFor(() => samples().at(-1)?.[2] === "-1");
    const groups = data.mt5Trades.closes.filter(close => close.group);
    assert.deepEqual(groups.map(close => close.sourceGroup), [JSON.stringify(second)]);
  });
}

function copyRow(ticket) {
  return { ticket, side: 1, symbol: "US30", lots: 0.1, sl: 0, tp: 0 };
}

async function startMt5Regression(name) {
  data.settings.pollMinutes = 5;
  data.mt5Status = undefined;
  data.mt5Connection = undefined;
  data.mt5Trades = undefined;
  data.mt5Alerts = [];
  data.signals = { "123": { ...signal } };
  const folder = sharedMt5Folder();
  await import(`../background.js?${name}`);
  assert.deepEqual(await send("CONNECT_MT5"), { ok: true });
  assert.deepEqual(await send("SET_MT5", { signalIds: ["123"], copyTrades: true }), { ok: true });
  const report = (rows, sourceAt = Date.now(), online = true) => new Promise(resolve => {
    listeners.message({ type: "LIVE_MT5_TRADES", payload: {
      url: signal.url, capturedAt: Date.now(), sourceAt, online, rows, count: rows.length
    } }, { url: signal.url, frameId: 0, documentId: "A" }, resolve);
  });
  return { folder, report, orderRows: () => folder.rows().filter(row => row[0] === "O") };
}


test("panel direction samples track an existing open trade without authorizing an entry", async context => {
  chrome.runtime.getManifest = () => ({ name: "SignalStart Watcher (dev)" });
  const { folder, orderRows } = await startMt5Regression("panel-direction");
  assert.deepEqual(await send("SET_MT5", { signalIds: ["123"], copyTrades: false }), { ok: true });
  const writer = mt5FolderStore.get("folder").writer;
  const path = `panel-direction-${writer}.tsv`;
  const rows = () => folder.readFile(path)?.trimEnd().split("\r\n").slice(1,-1).map(line => line.split("\t")) || [];
  const existing = ["08/12/2026 09:31", "GBPUSD"];
  data.signals["123"] = { ...signal, openTrades: 1, sampleAt: Date.now() - 1000 };
  const fetchBefore = fetchImpl;
  context.after(() => { fetchImpl = fetchBefore; });

  fetchImpl = async () => htmlResponse("-$1.25", 1, [existing]);
  await send("POLL_NOW");
  await waitFor(() => rows()[0]?.[4] === "-1.250000");
  const [first] = rows();
  assert.deepEqual(first.slice(0, 2), ["123", "GBPUSD"]);

  fetchImpl = async () => htmlResponse("-$2.75", 1, [existing]);
  await send("POLL_NOW");
  const [next] = rows();
  assert.equal(next[2], first[2]);
  assert.equal(next[4], "-2.750000");
  assert.equal(folder.readFile(`direction-123-${writer}.tsv`), undefined);
  assert.deepEqual(orderRows(), []);

  fetchImpl = async () => htmlResponse("-$6.00", 2, [existing, ["08/12/2026 09:32", "AUDCAD"]]);
  await send("POLL_NOW");
  assert.deepEqual(rows(), []);

  const added = ["08/12/2026 09:32", "GBPUSD"];
  fetchImpl = async () => htmlResponse("-$3.00", 2, [existing, added]);
  await send("POLL_NOW");
  const [basket] = rows();
  assert.deepEqual(basket.slice(0, 2), ["123", "GBPUSD"]);
  assert.notEqual(basket[2], first[2]);

  fetchImpl = async () => htmlResponse("-$5.00", 2, [added, existing]);
  await send("POLL_NOW");
  assert.equal(rows()[0][2], basket[2]);
  assert.equal(rows()[0][4], "-5.000000");
  assert.equal(folder.readFile(`direction-123-${writer}.tsv`), undefined);
  assert.deepEqual(orderRows(), []);
});

test("the first background refresh can close one of several verified copies", async context => {
  chrome.runtime.getManifest = () => ({ name: "SignalStart Watcher (dev)" });
  const { folder, report, orderRows } = await startMt5Regression("polled-verified-close");
  const older = { ...copyRow("older"), symbol: "EURUSD", group: '["07/12/2026","EURUSD"]' };
  const newer = { ...copyRow("newer"), symbol: "GBPUSD", group: '["08/12/2026","GBPUSD"]' };
  await report([]);
  await new Promise(resolve => setTimeout(resolve, 5));
  await report([older, newer]);
  await waitFor(() => orderRows().length === 2);
  const removed = orderRows().find(row => row[4] === "GBPUSD")[1];
  const remaining = orderRows().find(row => row[4] === "EURUSD")[1];
  folder.receipts([[removed, "filled", "123", "Deal confirmed"], [remaining, "filled", "456", "Deal confirmed"]]);
  const resumed = await new Promise(resolve => listeners.message({ type: "RESUME_MONITORING" },
    { url: new URL("../popup.html", import.meta.url).href }, resolve));
  assert.deepEqual(resumed, { ok: true });
  assert.ok(data.mt5Trades.orders.every(order => order.status === "filled"), "the popup waits for receipts to be recorded");
  fetchImpl = async () => ({ ok: true, text: async () => `
    <li>Floating PL: <span class="pull-right">-$1.00</span></li>
    <a href="#openTradesListData">Open Trades (1)</a>
    <table id="openTradesTable">
      <thead><tr><th>Open Date</th><th>Symbol</th><th>Action</th><th>Lots</th></tr></thead>
      <tbody><tr data-trade-id="older"><td>07/12/2026</td><td>EURUSD</td><td>Buy</td><td>0.1</td></tr></tbody>
    </table>` });
  context.after(() => { fetchImpl = async () => htmlResponse("$0.00"); });
  await new Promise(resolve => setTimeout(resolve, 5));
  await send("POLL_NOW");
  const file = `closes-${mt5FolderStore.get("folder").writer}.tsv`;
  await waitFor(() => folder.readFile(file)?.includes(`\nX\t${removed}\t`));
  assert.ok(!folder.readFile(file).includes(`\nX\t${remaining}\t`));
});

test("a fresh live update closes a removed verified copy while an estimated opening remains", async context => {
  const started = Date.now();
  let now = started;
  context.mock.method(Date, "now", () => now);
  context.mock.method(performance, "now", () => now - performance.timeOrigin);
  chrome.runtime.getManifest = () => ({ name: "SignalStart Watcher (dev)" });
  const { folder, report, orderRows } = await startMt5Regression("close-while-estimating");
  const first = { ...copyRow("first"), symbol: "GBPUSD", side: -1, group: '["09/12/2026 14:00:07","GBPUSD"]' };
  const group = '["09/12/2026 15:00:12","GBPUSD"]';
  const second = { fallback: group, group, symbol: "GBPUSD" };
  const writer = mt5FolderStore.get("folder").writer;
  await report([]);
  now += 5000;
  await report([first]);
  await waitFor(() => orderRows().length === 1);
  const firstId = orderRows()[0][1];
  data.signals["123"] = { ...signal, openTrades: 1, openTradesSampleAt: now, openTradeKeys: [first.group] };
  now += 5000;
  fetchImpl = async () => ({ ok: true, text: async () => `
    <li>Floating PL: <span>-$1.00</span></li><a href="#openTradesListData">Open Trades (2)</a>
    <table id="openTradesTable"><thead><tr><th>Open Date</th><th>Symbol</th><th>Action</th></tr></thead><tbody>
      <tr><td>09/12/2026 15:00:12</td><td>GBPUSD</td><td><span class="fa-lock"></span></td></tr>
      <tr data-trade-id="first"><td>09/12/2026 14:00:07</td><td>GBPUSD</td><td>Sell</td></tr>
    </tbody></table>` });
  context.after(() => { fetchImpl = async () => htmlResponse("$0.00"); });
  await send("POLL_NOW");
  await waitFor(() => folder.readFile(`direction-123-${writer}.tsv`)?.includes("\tGBPUSD\t2\t1"));

  now += 5000;
  await report([second, first]);
  now += 5000;
  await report([second]);
  const file = `closes-${writer}.tsv`;
  await waitFor(() => folder.readFile(file)?.includes(`\nX\t${firstId}\t`));
  assert.deepEqual(data.mt5Trades.closes.map(close => close.sourceGroup), [first.group, first.group]);
  assert.equal(data.mt5Trades.orders.length, 1, "the estimated opening did not become a verified copy");
});

test("one fresh update after a worker restart queues every identifiable copied position that closed", async context => {
  chrome.runtime.getManifest = () => ({ name: "SignalStart Watcher (dev)" });
  const { folder, report, orderRows } = await startMt5Regression("close-after-worker-restart");
  const first = { ...copyRow("first"), symbol: "GBPUSD", group: '["09/12/2026 14:00:07","GBPUSD"]' };
  const second = { ...copyRow("second"), symbol: "GBPUSD", group: '["09/12/2026 15:00:12","GBPUSD"]' };
  await report([]);
  await new Promise(resolve => setTimeout(resolve, 5));
  await report([second, first]);
  await waitFor(() => orderRows().length === 2);
  const ids = orderRows().map(row => row[1]).sort();
  folder.receipts(ids.map((id, index) => [id, "filled", String(300 + index), "Deal confirmed"]));
  listeners.alarm({ name: "signalstart-mt5-receipts" });
  await waitFor(() => data.mt5Trades.orders.every(order => order.status === "filled"));
  data.signals["123"] = { ...signal, openTrades: 2, openTradesSampleAt: Date.now(), openTradeKeys: [first.group, second.group] };
  await import("../background.js?restart-before-verified-close");

  fetchImpl = async () => htmlResponse("-$1.00", 2);
  context.after(() => { fetchImpl = async () => htmlResponse("$0.00"); });
  const file = `closes-${mt5FolderStore.get("folder").writer}.tsv`;
  await new Promise(resolve => setTimeout(resolve, 5));
  await send("POLL_NOW");
  assert.equal(folder.readFile(file), undefined, "an incomplete response cannot authorize a close");
  assert.deepEqual(data.signals["123"].openTradeKeys, [first.group, second.group]);
  fetchImpl = async () => htmlResponse("$0.00", 0);
  await new Promise(resolve => setTimeout(resolve, 5));
  await send("POLL_NOW");
  await waitFor(() => folder.readFile(file)?.includes("\nX\t"));
  const closes = () => folder.readFile(file).trimEnd().split("\r\n").slice(1, -1).map(row => row.split("\t"));
  assert.deepEqual(closes().filter(row => row[0] === "X").map(row => row[1]).sort(), ids);
  assert.equal(closes().filter(row => row[0] === "G").length, 2);
  const delivered = folder.readFile(file);
  await send("POLL_NOW");
  assert.equal(folder.readFile(file), delivered, "an unchanged flat update does not duplicate the close requests");
});

test("MT5 counts trades independently per symbol and publishes the leading displayed trade index", async context => {
  let now = Math.floor(Date.now() / 1000) * 1000;
  context.mock.method(Date, "now", () => now);
  chrome.runtime.getManifest = () => ({ name: "SignalStart Watcher (dev)" });
  const { folder, report, orderRows } = await startMt5Regression("symbol-trade-index");
  data.mt5Trades = { ...data.mt5Trades, tradeNumbers: { "123": 20 } };
  const indicesFile = `indices-${mt5FolderStore.get("folder").writer}.tsv`;
  const indices = () => folder.readFile(indicesFile)?.trimEnd().split("\r\n").slice(1, -1).map(row => row.split("\t"));
  assert.deepEqual(indices(), [], "the index feed is available even before the first counted trade");
  data.signals["123"] = { ...signal, openTrades: 4, openTradeSymbols: ["EURUSD", "GBPUSD"] };
  const row = (ticket, symbol) => ({ ...copyRow(ticket), symbol });
  const baseline = row("existing", "GBPUSD");
  const eur1 = row("eur-1", "EURUSD"), gbp1 = row("gbp-1", "GBPUSD"), eur2 = row("eur-2", "eurusd");
  await report([baseline]);
  now += 5000;
  await report([baseline, eur1, gbp1]);
  await waitFor(() => orderRows().length === 2);
  assert.deepEqual(orderRows().map(order => [order[4], order.at(-2)]), [["EURUSD", "1"], ["GBPUSD", "1"]]);
  now += 5000;
  await report([baseline, eur1, gbp1, eur2]);
  await waitFor(() => indices()?.[0]?.[2] === "2");
  assert.deepEqual(indices(), [["123", "EURUSD", "2"]]);
  assert.deepEqual(data.mt5Trades.symbolTradeNumbers, { "123": { EURUSD: 2, GBPUSD: 1 } });
  assert.deepEqual(data.mt5Trades.tradeNumbers, { "123": 20 }, "old totals are retained without seeding a symbol");
  assert.equal(orderRows().find(order => order[4] === "eurusd").at(-2), "2");
});

test("MT5 queues new GBPUSD sells after the first fill, newest first within the same update", async context => {
  let now = Math.floor(Date.now() / 1000) * 1000;
  context.mock.method(Date, "now", () => now);
  chrome.runtime.getManifest = () => ({ name: "SignalStart Watcher (dev)" });
  const { folder, report, orderRows } = await startMt5Regression("subsequent-sells");
  const sell = (ticket, time, lots) => ({ ...copyRow(ticket), symbol: "GBPUSD", side: -1, lots,
    group: JSON.stringify([`09.12.2026 ${time}`, "GBPUSD"]) });
  const first = sell("first", "14:00:07", 0.01);
  const second = sell("second", "15:00:12", 0.02);
  const third = sell("third", "15:00:13", 0.03);

  await report([]);
  now += 5000;
  await report([first]);
  await waitFor(() => data.mt5Trades.orders[0]?.status === "sent");
  const [{ id }] = data.mt5Trades.orders;
  folder.receipts([[id, "filled", "1144", "Deal confirmed"]]);
  listeners.alarm({ name: "signalstart-mt5-receipts" });
  await waitFor(() => data.mt5Trades.orders[0].status === "filled");

  now += 5000;
  await report([first, second, third]);
  await waitFor(() => orderRows().length === 2);
  assert.deepEqual(orderRows().map(order => [order[4], order[5], order[6], order.at(-2)]), [
    ["GBPUSD", "-1", "0.03", "3"], ["GBPUSD", "-1", "0.02", "2"]
  ]);
  assert.equal(new Set(data.mt5Trades.orders.map(order => order.id)).size, 3);

  now += 5000;
  await report([third, second, first]);
  assert.equal(data.mt5Trades.orders.length, 3, "reordering the existing positions does not copy them again");
});

test("MT5 queues a close on the first fresh removal without closing reordered or indistinguishable rows", async context => {
  let now = Math.floor(Date.now() / 1000) * 1000;
  context.mock.method(Date, "now", () => now);
  chrome.runtime.getManifest = () => ({ name: "SignalStart Watcher (dev)" });
  const { folder, report, orderRows } = await startMt5Regression("copy-closes");
  const file = `closes-${mt5FolderStore.get("folder").writer}.tsv`;
  const closes = () => folder.readFile(file)?.trimEnd().split("\r\n").slice(1, -1).map(line => line.split("\t")) || [];
  const oldGroup = '["07/12/2026","EURCAD"]';
  const newGroup = '["08/12/2026","EURCAD"]';
  const older = { fallback: oldGroup, group: oldGroup, symbol: "EURCAD" };
  const newest = { ...copyRow("newest"), group: newGroup, symbol: "EURCAD", tp: 1.55 };

  await report([older, older]);
  now += 5000;
  await report([newest, older, older]);
  await waitFor(() => orderRows().length === 1);
  const orderId = orderRows()[0][1];
  const copiedOrder = () => data.mt5Trades.orders.find(order => order.id === orderId);
  await waitFor(() => copiedOrder().status === "sent");
  folder.receipts([[orderId, "filled", "1144", "Deal confirmed"]]);
  listeners.alarm({ name: "signalstart-mt5-receipts" });
  await waitFor(() => copiedOrder().status === "filled");

  now += 5000;
  await report([older, newest]); // One indistinguishable row disappeared and the newest row moved.
  now += 5000;
  await report([newest, older]);
  assert.deepEqual(closes(), []);

  now += 5000;
  const disappearedAt = now;
  await report([older]);
  await waitFor(() => closes().length === 2);
  const expectedGroup = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("close|123|08/12/2026|EURCAD"));
  const groupId = Array.from(new Uint8Array(expectedGroup).slice(0, 14), value => value.toString(16).padStart(2, "0")).join("");
  assert.deepEqual(closes().map(row => row.slice(0, 3)), [["X", orderId, String(disappearedAt)], ["G", groupId, String(disappearedAt)]]);
  assert.ok(closes().every(row => Number(row[3]) === disappearedAt + 315_000), "the close survives the next five-minute receiver check");

  now += 5000;
  await report([newest, older]);
  await waitFor(() => closes().length === 0);
  now += 5000;
  const previousAt = now - 5000;
  await report([], previousAt);
  assert.deepEqual(closes(), [], "a repeated source timestamp cannot authorize a close");
  now += 5000;
  await report([], now, false);
  now += 5000;
  await report([]);
  assert.deepEqual(closes(), [], "losing continuity cannot authorize a close");
});
