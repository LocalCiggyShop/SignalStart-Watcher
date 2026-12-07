import "./trade-reader.js";

export const COPY_SOURCE_TIMEOUT = 15_000;

export function sourceTradeSymbols(signal) {
  if (!(signal.openTrades > 0)) return [];
  const { validSymbol } = globalThis.SignalStartTradeReader;
  if (signal.openTradeSymbols !== undefined)
    return Array.isArray(signal.openTradeSymbols) ? signal.openTradeSymbols.filter(validSymbol) : [];
  const symbols = new Set();
  if (!Array.isArray(signal.openTradeKeys)) return [];
  for (const key of signal.openTradeKeys) {
    if (typeof key !== "string") continue;
    try {
      const trade = JSON.parse(key);
      if (Array.isArray(trade) && validSymbol(trade[1])) symbols.add(trade[1]);
    } catch {}
  }
  return [...symbols];
}

export function validateCopyRows(rows, count) {
  if (!Array.isArray(rows) || rows.length !== count || rows.length > 100) return null;
  const { validSymbol } = globalThis.SignalStartTradeReader;
  const validated = [];
  for (const row of rows) {
    const ticket = typeof row?.ticket === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(row.ticket) ? row.ticket : "";
    const fallback = typeof row?.fallback === "string" && row.fallback.length <= 180 ? row.fallback : "";
    const group = typeof row?.group === "string" && row.group.length <= 180 ? row.group : "";
    if (!ticket && !fallback) return null;
    const key = ticket ? `ticket:${ticket}` : `row:${fallback}`;
    const symbol = validSymbol(row.symbol) ? row.symbol : "";
    const side = row.side === 1 || row.side === -1 ? row.side : 0;
    const validStops = [row.sl, row.tp].every(value => Number.isFinite(value) && value >= 0);
    const reason = !symbol ? "Source symbol is hidden or unavailable."
      : !side ? "Source Buy/Sell direction is hidden or unavailable."
      : !Number.isFinite(row.lots) || row.lots <= 0 ? "Source lot size is hidden or invalid."
      : !validStops ? "Source SL/TP are hidden or unavailable." : "";
    validated.push({ ticket, fallback, group, precise: row.precise === true, key, symbol, side,
      lots: row.lots, sl: row.sl, tp: row.tp, reason });
  }
  return validated;
}

export function newCopyRows(previous, current) {
  const known = new Set(previous.map(row => row.key));
  const newRows = new Map();
  for (const row of current) {
    const sameFallback = other => (!row.ticket || !other.ticket) &&
      ((row.fallback && row.fallback === other.fallback) ||
       (row.group && row.group === other.group && (!row.precise || !other.precise)));
    const previouslySeen = known.has(row.key);
    const overlap = current.some(other => other !== row && (row.key === other.key || sameFallback(other)));
    if (previouslySeen && !overlap) continue;
    const ambiguous = overlap || previous.some(sameFallback);
    const key = ambiguous ? `ambiguous:${row.key}` : row.key;
    newRows.set(key, ambiguous ? { ...row, key, reason: "Source rows cannot be matched to unique trades." } : row);
  }
  return [...newRows.values()];
}

export function sortNewTrades(rows) {
  const dated = rows.map(row => {
    const match = row.group.match(/^\["(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?",/);
    return { row, at: match ? Date.UTC(+match[3], +match[2] - 1, +match[1], +(match[4] || 0),
      +(match[5] || 0), +(match[6] || 0)) : null };
  });
  return dated.every(entry => entry.at !== null) ? dated.sort((a, b) => a.at - b.at).map(entry => entry.row) : rows;
}

export async function copyOrder(signalId, row, at) {
  const input = new TextEncoder().encode(JSON.stringify([signalId, row.key]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  // Keep the full identity in the bridge and the EA's durable receipt.
  const id = [...digest.slice(0, 14)].map(byte => byte.toString(16).padStart(2, "0")).join("");
  const { symbol, side, lots, sl, tp, reason } = row;
  return { id, signalId, at, symbol, side, lots, sl, tp, status: reason ? "skipped" : "detected", reason };
}
