import "./trade-reader.js";

export const STORAGE_KEYS = {
  signals: "signals",
  settings: "settings"
};

export const DEFAULT_SETTINGS = {
  pollMinutes: 5,
  maxPreviousTradeCountAgeMinutes: 10,
  alertOnLeaveZero: true,
  alertOnAnyChange: true,
  alertOnOpenTrades: true,
  alertOnDrawdown: false,
  drawdownAmount: 100,
  playSound: true,
  notificationsEnabled: true
};

export const POLL_MINUTES_OPTIONS = [2, 5, 15, 30, 60];

export function pollMinutesFromSettings(settings) {
  const minutes = Number(settings?.pollMinutes);
  return POLL_MINUTES_OPTIONS.includes(minutes) ? minutes : 5;
}

export function previousTradeCountAgeMinutes(value) {
  const minutes = Number(value);
  const minimum = DEFAULT_SETTINGS.maxPreviousTradeCountAgeMinutes;
  return Number.isSafeInteger(minutes * 60_000) && Number.isInteger(minutes) ? Math.max(minimum, minutes) : minimum;
}

const ANALYSIS_RE =
  /(?:https?:\/\/(?:www\.)?signalstart\.com)?\/analysis\/([^/?#]+)\/(\d+)/i;
const LINK_RE =
  /href=["'](?:https?:\/\/(?:www\.)?signalstart\.com)?\/analysis\/([^/"'?#]+)\/(\d+)["'][^>]*>([^<]+)/gi;

export function parseAnalysisUrl(url) {
  if (!url) return null;
  const match = String(url).trim().match(ANALYSIS_RE);
  if (!match) return null;
  return {
    slug: match[1],
    id: match[2],
    url: `https://www.signalstart.com/analysis/${match[1]}/${match[2]}`
  };
}

export function decodeHtmlEntities(value) {
  return String(value)
    .replace(/&nbsp;/gi, " ")
    .replace(/&minus;/gi, "-")
    .replace(/&#36;/g, "$")
    .replace(/&#128;/g, "€")
    .replace(/&#8364;/g, "€")
    .replace(/&euro;/gi, "€")
    .replace(/&#163;/g, "£")
    .replace(/&pound;/gi, "£")
    .replace(/&#165;/g, "¥")
    .replace(/&yen;/gi, "¥")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) =>
      String.fromCharCode(parseInt(hex, 16))
    )
    .replace(/&#(\d+);/g, (_, num) => {
      const code = Number(num);
      if (code === 128) return "€";
      return String.fromCharCode(code);
    })
    .replace(/&amp;/g, "&");
}

export function parseMoney(text) {
  if (text == null) return null;
  const decoded = decodeHtmlEntities(String(text)).replace(/\s+/g, " ").trim();
  if (!decoded) return null;
  const compact = decoded.replace(/\s+/g, "");
  const negative =
    /^\(.*\)$/.test(compact) ||
    /^[-−–]/.test(compact) ||
    /[-−–][$€£¥]/.test(compact) ||
    /[$€£¥][-−–]/.test(compact);
  const numeric = decoded
    .replace(/[()]/g, "")
    .replace(/[^\d,.]/g, "")
    .replace(/,/g, "");
  if (!numeric) return null;
  const value = Number(numeric);
  if (!Number.isFinite(value)) return null;
  return negative ? -Math.abs(value) : value;
}

function extractLabeledValue(html, label) {
  const re = new RegExp(
    `${label}\\s*:\\s*<span[^>]*>\\s*([\\s\\S]*?)</span>`,
    "i"
  );
  const match = html.match(re);
  if (!match) return null;
  const display = decodeHtmlEntities(match[1])
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return {
    display,
    value: parseMoney(display)
  };
}

function tradeTableFromHtml(html, id, includeLocked = false) {
  const pattern = new RegExp(`<table\\b[^>]*\\sid\\s*=\\s*["']${id}["'][^>]*>([\\s\\S]*?)<\\/table>`, "i");
  const table = html.match(pattern)?.[1];
  const head = table?.match(/<thead\b[^>]*>([\s\S]*?)<\/thead>/i)?.[1];
  const body = table?.match(/<tbody\b[^>]*>([\s\S]*?)<\/tbody>/i)?.[1];
  if (!head || !body) return { headers: [], rows: [] };

  const cellText = ([, content]) => decodeHtmlEntities(content.replace(/<[^>]+>/g, ""));
  const headers = Array.from(head.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi), cellText);
  const rows = Array.from(body.matchAll(/<tr\b([^>]*)>([\s\S]*?)<\/tr>/gi), ([, attributes, row]) => ({
    ticket: attributes.match(/\bdata-trade-id=["']([A-Za-z0-9_-]+)["']/i)?.[1],
    cells: Array.from(row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi), match =>
      includeLocked && /<[^>]+(?:\bfa-lock\b|\bglyphicon-lock\b|data-content=["'][^"']*subscription)/i.test(match[1])
        ? null : cellText(match))
  }));
  return { headers, rows: rows.map(row => row.cells), copyRows: rows.filter(row => row.cells.length > 1) };
}

export function parseStatsFromHtml(html, { includeCopyRows = false } = {}) {
  if (!html) return null;
  const floating = extractLabeledValue(html, "Floating\\s*PL");
  const tradesLabel = html.match(/<(a|button|div)\b[^>]*\s(?:href|data-target|aria-controls)\s*=\s*["']#?openTradesListData["'][^>]*>([\s\S]*?)<\/\1>/i)?.[2];
  const openTrades = globalThis.SignalStartTradeReader.openTradeCount(
    tradesLabel && decodeHtmlEntities(tradesLabel.replace(/<[^>]+>/g, " "))
  );
  if (floating?.value == null && openTrades == null) return null;
  const freshnessMatch = html.match(/caption-helper[^>]*>\s*([^<]+?ago)\s*</i);
  const nameMatch =
    html.match(/<h1[^>]*>\s*([^<]+?)\s*(?:Forex Signals)?\s*<\/h1>/i) ||
    html.match(/<title>\s*Forex Signals by ([^<]+?)\s*\|/i);

  let name = nameMatch ? decodeHtmlEntities(nameMatch[1]).trim() : "";
  name = name.replace(/\s*Forex Signals\s*$/i, "").trim();
  const reader = globalThis.SignalStartTradeReader;
  const openTable = openTrades > 0 ? tradeTableFromHtml(html, "openTradesTable", includeCopyRows) : { headers: [], rows: [] };
  const history = tradeTableFromHtml(html, "historyTable");

  return {
    floatingDisplay: floating?.display ?? null,
    floatingValue: floating?.value ?? null,
    openTrades,
    ...reader.openTradeDetailsFromRows(openTable.headers, openTable.rows, openTrades),
    latestClosedTrade: reader.latestClosedTradeFromRows(history.headers, history.rows),
    ...(includeCopyRows && { copyRows: reader.copyRowsFromCells(openTable.headers, openTable.copyRows || [], openTrades) }),
    freshness: freshnessMatch ? decodeHtmlEntities(freshnessMatch[1]).trim() : null,
    name: name || null
  };
}

export function parseSignalLinks(html) {
  const seen = new Set();
  const results = [];
  LINK_RE.lastIndex = 0;
  let match;
  while ((match = LINK_RE.exec(html))) {
    const id = match[2];
    if (seen.has(id)) continue;
    seen.add(id);
    const name = decodeHtmlEntities(match[3]).replace(/\s+/g, " ").trim();
    if (!name) continue;
    results.push({
      id,
      name,
      url: `https://www.signalstart.com/analysis/${match[1]}/${id}`
    });
  }
  return results;
}

export function tidyName(next, fallback) {
  const value = String(next || "")
    .replace(/\s*Forex Signals\s*/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  return value || fallback || "Signal";
}

export function isZero(value) {
  return Math.abs(Number(value) || 0) < 0.005;
}

export function valuesEqual(a, b) {
  return Math.abs((Number(a) || 0) - (Number(b) || 0)) < 0.005;
}

export function percentChange(from, to) {
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
  if (isZero(from)) return isZero(to) ? 0 : null;
  return ((to - from) / Math.abs(from)) * 100;
}

export function formatPercent(pct) {
  if (pct == null || !Number.isFinite(pct)) return null;
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(2)}%`;
}

export function evaluateAlert(previous, next, settings) {
  const merged = { ...DEFAULT_SETTINGS, ...settings };
  const floating = evaluateFloatingAlert(previous, next, merged);
  if (!merged.alertOnOpenTrades || !Number.isSafeInteger(previous?.openTrades) ||
      !Number.isSafeInteger(next?.openTrades)) return floating;

  const countChange = next.openTrades - previous.openTrades;
  let newEntries = 0;
  if (Array.isArray(previous.openTradeKeys) && Array.isArray(next.openTradeKeys) &&
      previous.openTradeKeys.length === previous.openTrades && next.openTradeKeys.length === next.openTrades) {
    const existing = new Map();
    for (const key of previous.openTradeKeys) {
      existing.set(key, (existing.get(key) || 0) + 1);
    }
    for (const key of next.openTradeKeys) {
      const remaining = existing.get(key) || 0;
      if (remaining) existing.set(key, remaining - 1);
      else newEntries++;
    }
  }
  const opened = Math.max(countChange, newEntries);
  // The net change equals the number of openings minus the number of removals.
  const removed = opened - countChange;
  if (opened === 0 && removed === 0) return floating;

  const tradeMessage = countChange
    ? `Open trades ${countChange > 0 ? "increased" : "decreased"} from ${previous.openTrades} to ${next.openTrades}.`
    : `${next.openTrades} open ${next.openTrades === 1 ? "trade" : "trades"} now.`;
  let title;
  if (opened && removed) {
    title = `${opened} ${opened === 1 ? "trade" : "trades"} opened, ${removed} removed`;
  } else if (opened) {
    title = opened === 1 ? "New trade opened" : `${opened} new trades opened`;
  } else {
    title = removed === 1 ? "Trade removed" : `${removed} trades removed`;
  }
  return {
    shouldAlert: true,
    kind: "open-trades",
    title,
    message: floating.shouldAlert ? `${tradeMessage} ${floating.message}` : tradeMessage
  };
}

function evaluateFloatingAlert(previous, next, settings) {
  if (!next || next.floatingValue == null) {
    return { shouldAlert: false, reason: "missing" };
  }
  if (previous == null || previous.floatingValue == null) {
    return { shouldAlert: false, reason: "baseline" };
  }

  const prevZero = isZero(previous.floatingValue);
  const nextZero = isZero(next.floatingValue);
  const plChanged = !valuesEqual(previous.floatingValue, next.floatingValue);
  const pct = percentChange(previous.floatingValue, next.floatingValue);
  const pctText = formatPercent(pct);
  const changeSuffix = pctText ? ` (${pctText} since last check)` : "";
  const drawdownAmount = Number(settings.drawdownAmount);
  if (
    settings.alertOnDrawdown &&
    Number.isFinite(drawdownAmount) &&
    drawdownAmount >= 0.01 &&
    Number.isFinite(previous.floatingValue) &&
    Number.isFinite(next.floatingValue) &&
    previous.floatingValue > -drawdownAmount &&
    next.floatingValue <= -drawdownAmount
  ) {
    return {
      shouldAlert: true,
      kind: "drawdown",
      title: "Floating PL loss threshold reached",
      message: `Floating PL moved from ${previous.floatingDisplay} to ${next.floatingDisplay}, reaching your loss threshold of ${drawdownAmount}.`
    };
  }

  if (prevZero && nextZero) {
    return { shouldAlert: false, reason: "still-zero" };
  }

  if (prevZero && !nextZero && settings.alertOnLeaveZero) {
    const wentNegative = next.floatingValue < 0;
    return {
      shouldAlert: true,
      kind: "left-zero",
      title: wentNegative ? "Floating PL went negative" : "Floating PL left $0",
      message: `Floating PL moved from ${previous.floatingDisplay} to ${next.floatingDisplay}`
    };
  }

  if (plChanged && settings.alertOnAnyChange) {
    return {
      shouldAlert: true,
      kind: nextZero ? "returned-zero" : "changed",
      title: nextZero ? "Floating PL returned to $0" : "Floating PL changed",
      message: `Floating PL moved from ${previous.floatingDisplay} to ${next.floatingDisplay}${changeSuffix}`
    };
  }

  return { shouldAlert: false, reason: "unchanged" };
}

function unwrapSearchList(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.data)) return data.data;
  if (Array.isArray(data?.accounts)) return data.accounts;
  if (Array.isArray(data?.data?.accounts)) return data.data.accounts;
  if (Array.isArray(data?.content)) return data.content;
  if (Array.isArray(data?.content?.data)) return data.content.data;
  if (Array.isArray(data?.content?.accounts)) return data.content.accounts;
  return [];
}

function mapSearchItem(item) {
  if (!item || typeof item !== "object") return null;
  const parsedLink = parseAnalysisUrl(item.link || item.url || "");
  const id = String(parsedLink?.id || item.oid || item.id || "").replace(/^S/i, "");
  const slug = parsedLink?.slug;
  const name = String(item.name || item.label || slug || "").trim();
  if (!id || !name) return null;
  return {
    id,
    name,
    url: parsedLink?.url || (slug ? `https://www.signalstart.com/analysis/${slug}/${id}` : null),
    gain: item.gain
  };
}

export async function searchSignals(query) {
  const input = String(query || "").trim();
  if (!input) return [];

  const parsed = parseAnalysisUrl(input);
  if (parsed) {
    return [
      {
        id: parsed.id,
        name: parsed.slug.replace(/-/g, " "),
        url: parsed.url
      }
    ];
  }

  try {
    const response = await fetch("https://www.signalstart.com/autoCompleteSearch.json", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
        Accept: "application/json"
      },
      body: new URLSearchParams({ input }),
      cache: "no-store",
      credentials: "include"
    });
    if (response.ok) {
      const data = await response.json();
      const mapped = unwrapSearchList(data).map(mapSearchItem).filter((item) => item && item.url);
      if (mapped.length) return mapped;
    }
  } catch {
    // Fall through to HTML search.
  }

  try {
    const response = await fetch("https://www.signalstart.com/paging.html", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8"
      },
      body: new URLSearchParams({
        pt: "1",
        st: "0",
        sb: "3",
        p: "1",
        ps: "40",
        searchVal: input
      }),
      cache: "no-store",
      credentials: "include"
    });
    if (response.ok) {
      const matches = parseSignalLinks(await response.text());
      if (matches.length) return matches;
    }
  } catch {
    // Fall through to the public catalog.
  }

  const catalogResponse = await fetch("https://www.signalstart.com/search-signals", {
    cache: "no-store",
    credentials: "include"
  });
  if (!catalogResponse.ok) return [];
  const needle = input.toLowerCase();
  return parseSignalLinks(await catalogResponse.text()).filter((item) =>
    item.name.toLowerCase().includes(needle)
  );
}

export async function fetchSignalStats(url, { signal, includeCopyRows = false, includeHistory = true } = {}) {
  const parsed = parseAnalysisUrl(url);
  if (!parsed) {
    throw new Error("Invalid SignalStart analysis URL");
  }
  const response = await fetch(parsed.url, {
    cache: "no-store",
    signal,
    credentials: "include",
    headers: { Accept: "text/html" }
  });
  if (!response.ok) {
    throw new Error(`Could not load signal page (${response.status})`);
  }
  const html = await response.text();
  const stats = parseStatsFromHtml(html, { includeCopyRows });
  if (!stats) {
    throw new Error("Could not find Floating P/L or Open Trades on that page");
  }
  if (includeHistory && !stats.latestClosedTrade && !stats.openTradeSymbols?.length) {
    const pager = html.match(/<input\b[^>]*\bid\s*=\s*["']pageNumInputhistoryListData["'][^>]*>/i)?.[0] || "";
    const pagination = decodeHtmlEntities(pager).match(/\bpt=4&sb=28&st=2&ts=(\d+)&id=(\d+)\b/);
    const total = pagination?.[2] === parsed.id ? Number(pagination[1]) : 0;
    if (Number.isSafeInteger(total) && total > 10) {
      try {
        // Use the same newest-first History view as the site's 100-record option.
        const pageSize = 100;
        const pageUrl = new URL("/paging.html", parsed.url);
        for (let page = 1; page <= Math.ceil(total / pageSize); page++) {
          if (signal?.aborted) break;
          pageUrl.search = new URLSearchParams({
            pt: "4", sb: "28", st: "2", ts: String(total), id: parsed.id, p: String(page), ps: String(pageSize)
          }).toString();
          const response = await fetch(pageUrl.href, {
            cache: "no-store", credentials: "include", signal, headers: { "X-Requested-With": "XMLHttpRequest" }
          });
          if (!response.ok) break;
          const { headers, rows } = tradeTableFromHtml(await response.text(), "historyTable");
          if (!rows.length) break;
          stats.latestClosedTrade = globalThis.SignalStartTradeReader.latestClosedTradeFromRows(headers, rows);
          if (stats.latestClosedTrade) break;
        }
      } catch {
        // Signal monitoring can still use the main page when the History request is unavailable.
      }
    }
  }
  return { ...parsed, ...stats };
}

export function createTrackedSignal({ id, name, url, slug }) {
  const parsed = parseAnalysisUrl(url) || { id, slug, url };
  return {
    id: String(parsed.id || id),
    name: tidyName(name, parsed.slug || String(id)),
    slug: parsed.slug || slug || "",
    url: parsed.url || url,
    enabled: true,
    floatingValue: null,
    floatingDisplay: "—",
    openTrades: null,
    freshness: null,
    lastCheckedAt: null,
    lastAlertAt: null,
    lastKind: null,
    lastSource: null,
    lastChangePercent: null,
    error: null
  };
}
