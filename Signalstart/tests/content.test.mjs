import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { runInThisContext } from "node:vm";

const messages = [];
const parts = new Map();
const root = {
  innerHTML: "",
  id: "",
  contains(target) { return target === this || parts.has(target); },
  querySelector(selector) {
    if (!parts.has(selector)) {
      parts.set(selector, {
        textContent: "",
        className: "",
        classList: { toggle() {} },
        addEventListener() {}
      });
    }
    return parts.get(selector);
  }
};
let floatingDisplay = "$0.00";
let observer;
let openTrades = 0;
let openDate = "16/10/2026";
const tradeTable = {
  querySelectorAll(selector) {
    if (selector === "thead th") return [{ textContent: "Open Date" }, { textContent: "Symbol" }];
    return [{ querySelectorAll: () => [{ textContent: openDate }, { textContent: "US30" }] }];
  }
};

globalThis.location = { href: "https://www.signalstart.com/analysis/example/123" };
globalThis.window = { setTimeout, clearTimeout, setInterval, clearInterval };
globalThis.MutationObserver = class {
  constructor(callback) { this.callback = callback; observer = this; }
  observe() {}
  disconnect() {}
};
globalThis.document = {
  documentElement: { appendChild() {} },
  createElement() { return root; },
  getElementById() { return { querySelector() { return tradeTable; } }; },
  querySelector(selector) {
    if (selector === "h1") return { textContent: "Example Forex Signals" };
    return null;
  },
  querySelectorAll(selector) {
    if (selector === "li.list-group-item") {
      return [{
        textContent: "Floating PL",
        querySelector() { return { textContent: floatingDisplay }; }
      }];
    }
    return [{ textContent: `Open Trades (${openTrades})` }];
  }
};
globalThis.chrome = {
  runtime: {
    id: "test-extension",
    sendMessage(message, respond) {
      if (message.type === "GET_STATE") {
        respond({ signals: { "123": { enabled: true, floatingDisplay: "$0.00" } }, settings: {} });
        return;
      }
      messages.push(message);
      respond({ ok: true });
    }
  }
};

await import("../trade-reader.js");
await import("../content.js");

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for page watcher");
}

test("reports later page changes without repeating unchanged values", async () => {
  await waitFor(() => messages.length === 1);
  assert.equal(messages[0].payload.floatingValue, 0);

  floatingDisplay = "$10.00";
  observer.callback([{ target: {} }]);
  await waitFor(() => messages.length === 2);
  assert.equal(messages[1].payload.floatingValue, 10);
  assert.equal(messages[1].payload.openTrades, undefined, "a P/L-only update should not replay the trade count");

  observer.callback([{ target: {} }]);
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.equal(messages.length, 2);
});

test("reports open trades and row replacements even when Floating PL is unchanged", async () => {
  const count = messages.length;
  openTrades = 1;
  observer.callback([{ target: {} }]);
  await waitFor(() => messages.length === count + 1);
  assert.equal(messages.at(-1).payload.floatingValue, undefined, "a trade-only update should not replay P/L");
  assert.equal(messages.at(-1).payload.openTrades, 1);
  assert.deepEqual(messages.at(-1).payload.openTradeKeys, ['["16/10/2026","US30"]']);

  openDate = "17/10/2026";
  observer.callback([{ target: {} }]);
  await waitFor(() => messages.length === count + 2);
  assert.deepEqual(messages.at(-1).payload.openTradeKeys, ['["17/10/2026","US30"]']);

  floatingDisplay = "—";
  openTrades = 0;
  observer.callback([{ target: {} }]);
  await waitFor(() => messages.length === count + 3);
  assert.equal(messages.at(-1).payload.openTrades, 0);
  assert.deepEqual(messages.at(-1).payload.openTradeKeys, []);
});

test("the extension-selected tab forwards complete direction observations with copy mode disabled", async context => {
  const url = "https://www.signalstart.com/analysis/sample-fx/423987";
  let sourceAt = Date.now() - 2500;
  let paperCount = 0;
  const paperMessages = [];
  const tradeMessages = [];
  const intervals = [];
  context.mock.method(window, "setInterval", (...args) => {
    const interval = setInterval(...args);
    intervals.push(interval);
    return interval;
  });
  context.after(() => intervals.forEach(clearInterval));
  const caption = { querySelector: () => ({ getAttribute: () => new Date(sourceAt).toISOString() }) };
  const count = { isConnected: true, get textContent() { return `Open Trades (${paperCount})`; } };
  const description = { textContent: "Rank #13, RoboForex, $45.00/Month", querySelector: () => null };
  const getElement = document.getElementById.bind(document);
  context.mock.method(document, "getElementById", id => id === "advanceStatisticsTabs" ? {
    closest: () => ({ querySelector: selector =>
      selector === ":scope > .portlet-title .caption.pull-right .caption-helper" ? caption : null })
  } : getElement(id));
  context.mock.method(document, "querySelector", selector => selector === ".caption-helper" ? description : count);
  context.mock.method(tradeTable, "querySelectorAll", selector => {
    if (selector === "thead th") return [{ textContent: "Open Date" }, { textContent: "Symbol" }];
    return paperCount === 1 ? [{ querySelectorAll: () => ["07/12/2026", "EURUSD"].map(
      textContent => ({ textContent, querySelector: () => null })) }] : [];
  });
  context.mock.method(chrome.runtime, "sendMessage", (message, respond) => {
    if (message.type === "GET_STATE") respond({
      mt5DirectionSignalIds: ["123", "423987"], mt5Connection: { signalIds: ["423987"], copyTrades: false },
      signals: { "423987": { enabled: true } }
    });
    else {
      if (message.type === "LIVE_MT5_DIRECTION") paperMessages.push(message.payload);
      if (message.type === "LIVE_MT5_TRADES") tradeMessages.push(message.payload);
      respond({ ok: true });
    }
  });
  location.href = url;
  floatingDisplay = "$0.00";
  runInThisContext(await readFile(new URL("../content.js", import.meta.url), "utf8"));
  await waitFor(() => paperMessages.length === 1);
  assert.equal(paperMessages[0].count, 0);
  assert.equal(paperMessages[0].sourceAt, sourceAt);
  sourceAt += 1000;
  paperCount = 1;
  floatingDisplay = "-$5.00";
  observer.callback([{ target: caption }, { target: count }]);
  await waitFor(() => paperMessages.length === 2);
  assert.equal(tradeMessages.at(-1).rows[0].group, '["07/12/2026","EURUSD"]');
  assert.deepEqual([paperMessages[1].count, paperMessages[1].pl, paperMessages[1].key],
    [1, -5, '["07/12/2026","EURUSD"]']);
  sourceAt += 1000;
  observer.callback([{ target: caption }]);
  await waitFor(() => paperMessages.length === 3);
  assert.equal(paperMessages[2].pl, -5, "provider updates can preserve the same P/L");
});
