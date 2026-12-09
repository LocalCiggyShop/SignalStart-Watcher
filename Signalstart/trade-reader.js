// Loaded in Chrome's isolated content-script world, and shared with the background validator.
globalThis.SignalStartTradeReader = (() => {
  const text = value => String(value ?? "").replace(/\s+/g, " ").trim();
  const validSymbol = value => typeof value === "string" && value !== "0" && /^[A-Za-z0-9][A-Za-z0-9._#& +-]{0,39}$/.test(value);
  const number = value => {
    const raw = text(value);
    if (!/^(?:\d+(?:\.\d+)?|\d{1,3}(?:,\d{3})+(?:\.\d+)?)$/.test(raw)) return null;
    const result = Number(raw.replace(/,/g, ""));
    return Number.isFinite(result) ? result : null;
  };
  const unavailable = reason => ({ status: "unavailable", reason });
  function validate(details, count) {
    if (count === 0) return { status: "flat", reason: "Waiting for a new open trade." };
    if (count > 1) return { status: "multiple", reason: "Multiple open trades: alerts only." };
    if (count !== 1) return unavailable("Open-trade count is unavailable.");
    if (details?.status !== "ready") return unavailable(text(details?.reason || "Waiting for visible open-trade details.").slice(0, 180));
    const symbol = text(details.symbol);
    if (!validSymbol(symbol) || symbol.includes("+")) return unavailable("The open-trade symbol is unavailable.");
    if (!Number.isFinite(details.lots) || details.lots <= 0) return unavailable("The open-trade lot size is unavailable.");
    if (![details.sl, details.tp].every(value => Number.isFinite(value) && value >= 0))
      return unavailable("SL/TP are hidden or unavailable; they cannot be assumed absent.");
    return { status: "ready", reason: "", symbol, lots: details.lots, sl: details.sl, tp: details.tp,
      side: details.side === 1 || details.side === -1 ? details.side : 0,
      identity: text(details.identity).slice(0, 120) };
  }
  function read(doc, count) {
    if (count !== 1) return validate(null, count);
    // Never consult History, aggregate Lots, or Open Orders for a live position.
    const section = doc.getElementById("openTradesListData");
    const table = section?.querySelector("#openTradesTable");
    if (!table) return unavailable("The live Open Trades table is unavailable.");
    const headers = [...table.querySelectorAll("thead th")].map(cell => text(cell.textContent).toLowerCase().replace(/[^a-z0-9]/g, ""));
    const rows = [...table.querySelectorAll("tbody tr")].filter(row => row.querySelectorAll("td").length > 1);
    if (rows.length !== 1) return unavailable("Waiting for one complete Open Trades row matching the counter.");
    const cells = [...rows[0].querySelectorAll("td")];
    function cell(names) {
      const index = headers.findIndex(header => names.includes(header));
      if (index < 0 || !cells[index]) return null;
      const element = cells[index];
      if (element.querySelector(".fa-lock, .glyphicon-lock, [data-content*='subscription']")) return null;
      return text(element.textContent);
    }
    const symbol = cell(["symbol"]), lots = number(cell(["lots", "volumelots"]));
    if (!symbol) return unavailable("SignalStart has hidden the open-trade symbol.");
    if (lots == null || lots <= 0) return unavailable("SignalStart has hidden the lot size. The page must expose it to copy a trade.");
    const slText = cell(["sl", "stoploss"]), tpText = cell(["tp", "takeprofit"]);
    const stop = value => value != null && /^(?:-|—|–|none)$/i.test(value) ? 0 : number(value);
    const action = cell(["action", "type"]);
    return validate({ status: "ready", symbol, lots, sl: stop(slText), tp: stop(tpText),
      side: /^buy$/i.test(action || "") ? 1 : /^sell$/i.test(action || "") ? -1 : 0,
      identity: [cell(["opendate"]), symbol, action, lots].join("|") }, count);
  }

  function validateOpenTradeKeys(keys, count) {
    if (count === 0) return [];
    if (!Array.isArray(keys) || keys.length !== count || keys.length > 1000 ||
        keys.some(key => typeof key !== "string" || !key.length || key.length > 180)) return null;
    return [...keys].sort();
  }

  function openTradeCount(label) {
    const match = text(label).match(/^Open\s*Trades\s*\(\s*(\d+)\s*\)$/i);
    const count = match ? Number(match[1]) : null;
    return Number.isSafeInteger(count) ? count : null;
  }

  function validateOpenTradeSymbols(symbols, count) {
    if (count === 0) return [];
    if (!Array.isArray(symbols) || symbols.length > Math.min(count, 1000) || !symbols.every(validSymbol)) return null;
    return [...new Set(symbols.map(symbol => symbol.toUpperCase()))].sort();
  }

  function latestClosedTradeFromRows(headers, rows) {
    const columns = headers.map(header => text(header).toLowerCase().replace(/[^a-z0-9]/g, ""));
    const symbolColumn = columns.indexOf("symbol");
    const closeColumn = columns.findIndex(column => ["closedate", "closetime", "closedateandtime"].includes(column));
    const actionColumn = columns.findIndex(column => column === "action" || column === "type");
    if (symbolColumn < 0 || closeColumn < 0 || actionColumn < 0) return null;

    let latest = null;
    for (const row of rows) {
      const symbol = text(row[symbolColumn]).toUpperCase();
      if (!validSymbol(symbol) || symbol === "SUMMARY" || !/^(buy|sell)$/i.test(text(row[actionColumn]))) continue;
      // SignalStart reports close dates in the broker's timezone. Compare the displayed timestamps directly.
      const date = text(row[closeColumn]).match(/^(\d{1,2})[./](\d{1,2})[./](\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})$/);
      if (!date) continue;
      const [, day, month, year, hour, minute, second] = date.map(Number);
      if (year < 1970 || month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) continue;
      const closedAt = Date.UTC(year, month - 1, day, hour, minute, second);
      if (new Date(closedAt).getUTCDate() === day && (!latest || closedAt > latest.closedAt))
        latest = { symbol, closedAt };
    }
    return latest;
  }

  function openTradeDetailsFromRows(headers, rows, count) {
    if (count === 0) return { openTradeKeys: [], openTradeSymbols: [] };
    const trades = rows.filter(cells => cells.length > 1);
    if (!Number.isSafeInteger(count) || count <= 0 || trades.length !== count || count > 1000)
      return { openTradeKeys: null, openTradeSymbols: null };
    const columns = headers.map(header => text(header).toLowerCase().replace(/[^a-z0-9]/g, ""));
    const date = columns.findIndex(header => header === "opendate" || header === "opentime");
    const symbol = columns.indexOf("symbol");

    const keys = [];
    const symbols = [];
    for (const cells of trades) {
      const openedAt = text(cells[date]);
      const instrument = text(cells[symbol]).toUpperCase();
      if (validSymbol(instrument)) symbols.push(instrument);
      if (openedAt && instrument) keys.push(JSON.stringify([openedAt, instrument]));
    }
    return { openTradeKeys: validateOpenTradeKeys(keys, count), openTradeSymbols: validateOpenTradeSymbols(symbols, count) };
  }

  function readOpenTradeDetails(doc, count) {
    if (!Number.isSafeInteger(count) || count <= 0) return openTradeDetailsFromRows([], [], count);
    const table = doc.getElementById("openTradesListData")?.querySelector("#openTradesTable");
    if (!table) return { openTradeKeys: null, openTradeSymbols: null };
    const headers = [...table.querySelectorAll("thead th")].map(cell => cell.textContent);
    const rows = [...table.querySelectorAll("tbody tr")].map(
      row => [...row.querySelectorAll("td")].map(cell => cell.textContent)
    );
    return openTradeDetailsFromRows(headers, rows, count);
  }

  function readCopyRows(doc, count) {
    if (!Number.isSafeInteger(count) || count < 0 || count > 100) return null;
    const table = doc.getElementById("openTradesListData")?.querySelector("#openTradesTable");
    if (!table) return count === 0 ? [] : null;
    const headers = [...table.querySelectorAll("thead th")].map(cell => cell.textContent);
    const rows = [...table.querySelectorAll("tbody tr")].filter(row => row.querySelectorAll("td").length > 1);
    return copyRowsFromCells(headers, rows.map(row => ({
      cells: [...row.querySelectorAll("td")].map(cell =>
        cell.querySelector(".fa-lock, .glyphicon-lock, [data-content*='subscription']") ? null : text(cell.textContent)),
      ticket: row.getAttribute?.("data-trade-id")
    })), count);
  }

  function copyRowsFromCells(headers, rows, count) {
    if (!Number.isSafeInteger(count) || count < 0 || count > 100 || rows.length !== count) return null;
    const columns = headers.map(header => text(header).toLowerCase().replace(/[^a-z0-9]/g, ""));
    return rows.map(row => {
      const cell = (...names) => row.cells[columns.findIndex(header => names.includes(header))] ?? null;
      const symbol = cell("symbol"), opened = cell("opendate", "opentime");
      const ticket = cell("ticket", "tradeid", "positionid") || row.ticket;
      const side = /^buy$/i.test(cell("action", "type") || "") ? 1
        : /^sell$/i.test(cell("action", "type") || "") ? -1 : 0;
      const openPrice = number(cell("openprice"));
      const group = opened && symbol ? JSON.stringify([opened, symbol.toUpperCase()]) : "";
      const precise = Boolean(group && side && openPrice > 0);
      const stop = value => value != null && /^(?:-|—|–|none)$/i.test(value) ? 0 : number(value);
      return {
        ticket: /^[A-Za-z0-9_-]{1,64}$/.test(ticket || "") ? ticket : "",
        group, precise, fallback: precise ? JSON.stringify([group, side, openPrice]) : group,
        symbol, side, lots: number(cell("lots", "volumelots")),
        sl: stop(cell("sl", "stoploss")), tp: stop(cell("tp", "takeprofit"))
      };
    });
  }

  function sourceSample(caption, now, previous) {
    const timestamp = caption?.querySelector("time[datetime]")?.getAttribute("datetime");
    if (timestamp && /(?:Z|[+-]\d{2}:\d{2})$/i.test(timestamp)) {
      const at = Date.parse(timestamp);
      return Number.isFinite(at) && at <= now ? { at, age: null } : null;
    }
    const ageText = text(caption?.textContent);
    const minutes = ageText.match(/^(a|\d+)\s+minutes?\s+ago$/i);
    if (minutes) {
      const age = (minutes[1].toLowerCase() === "a" ? 1 : Number(minutes[1])) * 60;
      if (age < 60 || !Number.isSafeInteger(age)) return null;
      return { age, at: Math.min(now - age * 1000, previous?.at ?? now) };
    }
    const seconds = ageText.match(/^(\d{1,2})\s+seconds?\s+ago$/i);
    if (!seconds && !/^(?:just now|a second ago)$/i.test(ageText)) return null;
    const age = seconds ? Number(seconds[1]) + 1 : 2;
    // A frozen age label or an age counter ticking upwards is not a provider update.
    const at = previous?.age != null && age >= previous.age ? Math.min(previous.at, now - age * 1000) : now - age * 1000;
    return { at, age };
  }

  return Object.freeze({ read, validate, validSymbol, openTradeCount, readOpenTradeDetails, openTradeDetailsFromRows,
    validateOpenTradeKeys, validateOpenTradeSymbols, latestClosedTradeFromRows, readCopyRows, copyRowsFromCells, sourceSample });
})();
