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

export function orderNewTrades(rows) {
  if (rows.length < 2) return { byOpening: rows, newestFirst: rows };
  const dated = rows.map(row => {
    const match = row.group.match(/^\["(\d{1,2})[./](\d{1,2})[./](\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?",/);
    return { row, at: match ? Date.UTC(+match[3], +match[2] - 1, +match[1], +(match[4] || 0),
      +(match[5] || 0), +(match[6] || 0)) : null };
  });
  if (dated.some(entry => entry.at === null)) return { byOpening: rows, newestFirst: rows };
  // Trade Index counts forward by opening time. Delivery gives newer openings priority.
  const byOpening = dated.sort((a, b) => a.at - b.at).map(entry => entry.row);
  const newestFirst = dated.sort((a, b) => b.at - a.at).map(entry => entry.row);
  return { byOpening, newestFirst };
}

async function copyId(value) {
  const input = new TextEncoder().encode(value);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  return [...digest.slice(0, 14)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

export function copyCloseGroup(signalId, group) {
  try {
    const [date, symbol] = JSON.parse(group);
    if (typeof date !== "string" || !/^[0-9/:. -]{4,35}$/.test(date) ||
        !globalThis.SignalStartTradeReader.validSymbol(symbol) || symbol !== symbol.toUpperCase()) return;
    return copyId(`close|${signalId}|${date}|${symbol}`);
  } catch {}
}

export function missingCopyRow(row, previous, current) {
  if (previous.filter(other => other.key === row.key).length !== 1 ||
      current.some(other => other.key === row.key)) return false;
  const peers = current.filter(other => other.group && other.group === row.group);
  if (row.ticket && current.every(other => other.ticket)) return true;
  if (!row.group || current.some(other => !other.group && !other.ticket)) return false;
  if (!peers.length) return true;
  // A row can gain or lose a ticket or reveal more columns without closing.
  return row.precise && peers.every(other => other.precise &&
    other.fallback !== row.fallback && previous.some(known => known.key === other.key));
}

export function copyCloseCandidates(previous, current) {
  const rows = previous.filter(row => missingCopyRow(row, previous, current));
  const groups = new Set(previous.map(row => row.group).filter(Boolean));
  // An incomplete identity could belong to any group. Wait for a complete table.
  for (const row of current) {
    if (!row.group) return { rows, groups: [] };
    groups.delete(row.group);
  }
  return { rows, groups: [...groups] };
}

export async function copyOrder(signalId, row, at) {
  // Keep the full identity in the bridge and the EA's durable receipt.
  const id = await copyId(JSON.stringify([signalId, row.key]));
  const { symbol, side, lots, sl, tp, reason } = row;
  return { id, signalId, at, symbol, side, lots, sl, tp, status: reason ? "skipped" : "detected", reason };
}
