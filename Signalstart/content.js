(() => {
  const parsed = parseUrl(location.href);
  if (!parsed) return;

  const ui = mountUi();
  let watching = false;
  let observer = null;
  let readTimer = 0;
  let lastFloatingReport = null;
  let lastTradeReport = null;
  let watchedSignal = null;
  let floatingNode = null;
  let tradesNode = null;
  let contextInvalidated = false;
  let monitoringPaused = "";
  let stateRevision = 0;
  let copySelected = false;
  let directionSelected = false;
  let lastDirectionReport;
  let copyTimer = 0;
  let copyRowsDirty = true;
  let copyReport;
  let copyTable;
  let lastCopyReportAt = 0;
  let lastCopySourceAt;
  let sourceSample;
  let providerCaption;

  ui.button.addEventListener("click", async () => {
    if (contextInvalidated) {
      location.reload();
      return;
    }
    if (!runtimeAvailable()) return;
    try {
      if (watching) {
        await sendMessage({ type: "REMOVE_SIGNAL", id: parsed.id });
      } else {
        await sendMessage({
          type: "ADD_SIGNAL",
          payload: {
            id: parsed.id,
            name: readName(),
            url: parsed.url
          }
        });
      }
      await refreshWatchState();
    } catch (error) {
      if (!contextInvalidated) ui.status.textContent = `Watcher unavailable: ${error.message || error}`;
    }
  });

  refreshWatchState();
  if (runtimeAvailable()) {
    try {
      chrome.storage?.onChanged?.addListener(onStorageChanged);
    } catch (error) {
      handleContextError(error);
    }
  }

  chrome.runtime?.onMessage?.addListener((message, sender) => {
    if (message?.type !== "REFRESH_MT5_SOURCE" || sender.id !== chrome.runtime.id || !watching || !copySelected) return;
    copyRowsDirty = true;
    readAndReport();
  });

  window.addEventListener?.("offline", () => {
    copyRowsDirty = true;
    reportCopyRows();
    if (directionSelected) readAndReport();
  });
  window.addEventListener?.("online", () => {
    copyRowsDirty = true;
    readAndReport();
  });

  function onStorageChanged(changes, area) {
    if (area !== "local" || !runtimeAvailable()) return;
    if (changes.signals || changes.monitoringPaused || changes.mt5Connection || changes.mt5Status) stateRevision++;
    if (changes.monitoringPaused) monitoringPaused = changes.monitoringPaused.newValue === "browser" ? "browser" : "";
    if (changes.signals) watchedSignal = changes.signals.newValue?.[parsed.id];
    if (changes.signals || changes.monitoringPaused) applyWatchState();
    if (changes.mt5Connection || changes.mt5Status) void refreshWatchState();
  }

  function runtimeAvailable() {
    if (contextInvalidated) return false;
    try {
      if (chrome.runtime?.id) return true;
    } catch {}
    invalidateContext();
    return false;
  }

  function handleContextError(error) {
    if (/Extension context invalidated/i.test(String(error?.message || error))) {
      // Some Chrome versions throw before runtime.id disappears.
      invalidateContext();
    } else {
      runtimeAvailable();
    }
  }

  function invalidateContext() {
    if (contextInvalidated) return;
    contextInvalidated = true;
    watching = false;
    stopLiveWatchers();
    try { chrome.storage?.onChanged?.removeListener(onStorageChanged); } catch {}
    ui.button.textContent = "Reload page";
    ui.button.disabled = false;
    ui.button.classList.toggle("active", false);
    ui.status.textContent = "Extension disconnected. Reload this page to reconnect.";
  }

  function sendMessage(message) {
    return new Promise((resolve, reject) => {
      const failed = error => {
        handleContextError(error);
        // A reload disconnect is terminal for this script, not a retryable rejection.
        if (contextInvalidated) resolve(null);
        else reject(error);
      };
      if (!runtimeAvailable()) {
        resolve(null);
        return;
      }
      try {
        chrome.runtime.sendMessage(message, response => {
          try {
            // Chrome exposes callback failures only while this callback is running.
            const error = chrome.runtime.lastError;
            if (error) failed(new Error(error.message || String(error)));
            else resolve(runtimeAvailable() ? response : null);
          } catch (error) {
            failed(error);
          }
        });
      } catch (error) {
        failed(error);
      }
    });
  }

  async function refreshWatchState() {
    if (!runtimeAvailable()) return;
    const revision = stateRevision;
    try {
      const state = await sendMessage({ type: "GET_STATE" });
      if (!runtimeAvailable()) return;
      if (revision !== stateRevision) return refreshWatchState();
      monitoringPaused = state?.monitoringPaused || "";
      const directionWasSelected = directionSelected;
      directionSelected = state?.mt5DirectionSignalIds?.includes(parsed.id) === true;
      copySelected = directionSelected || isCopySelected(state?.mt5Connection);
      if (!directionSelected) lastDirectionReport = undefined;
      watchedSignal = state?.signals?.[parsed.id];
      applyWatchState();
      if (watching && directionSelected && !directionWasSelected) readAndReport();
    } catch {
      if (contextInvalidated) return;
      ui.status.textContent = "Watcher unavailable";
      stopLiveWatchers();
    }
  }

  function applyWatchState() {
    const signal = watchedSignal;
    watching = !!(signal && signal.enabled !== false && !monitoringPaused);
    ui.button.disabled = !!monitoringPaused;
    ui.button.textContent = watching ? "Stop watching" : "Watch signal";
    ui.button.classList.toggle("active", watching);
    renderPnl(signal?.floatingDisplay || "—", signal?.floatingValue || 0);
    ui.status.textContent = watching ? "Watching this signal" : signal ? "Watch paused" : "Ready to watch";
    if (monitoringPaused) {
      ui.button.textContent = "Paused";
      ui.status.textContent = "Reopen the extension popup to resume.";
    }
    syncLiveWatchers();
  }

  function syncLiveWatchers() {
    if (watching) {
      startLiveWatchers();
      syncCopyWatcher();
    } else stopLiveWatchers();
  }

  function isCopySelected(connection) {
    return connection?.copyTrades === true && (connection.signalIds ?? [connection.signalId]).includes(parsed.id);
  }

  function syncCopyWatcher() {
    if (!watching || !copySelected) {
      stopCopyWatcher();
    } else if (!copyTimer) {
      copyRowsDirty = true;
      copyTimer = window.setInterval(reportCopyRows, 5000);
      readAndReport();
    }
  }

  function stopCopyWatcher() {
    if (copyTimer) window.clearInterval(copyTimer);
    copyTimer = 0;
    copyRowsDirty = true;
    copyReport = undefined;
    copyTable = undefined;
    lastCopyReportAt = 0;
  }

  function updateCaption() {
    if (providerCaption?.isConnected) return providerCaption;
    const statistics = document.getElementById("advanceStatisticsTabs")?.closest?.(".portlet");
    if (statistics) {
      providerCaption = statistics.querySelector(":scope > .portlet-title .caption.pull-right .caption-helper");
      return providerCaption;
    }
    // Older layouts can have a single age caption without the statistics container.
    const captions = [...document.querySelectorAll(".caption-helper")].filter(caption =>
      caption.querySelector?.("time[datetime]") ||
      /^(?:just now|(?:an?|\d+) (?:second|minute|hour|day)s? ago)$/i.test(caption.textContent.trim()));
    return captions.length === 1 ? captions[0] : null;
  }

  function reportCopyRows() {
    if (!watching || !copySelected || !runtimeAvailable()) return;
    const capturedAt = performance.timeOrigin + performance.now();
    const reader = globalThis.SignalStartTradeReader;
    const sample = reader.sourceSample(updateCaption(), capturedAt, sourceSample);
    // Retain the last relative anchor when the caption temporarily disappears.
    if (sample) sourceSample = sample;
    const online = globalThis.navigator?.onLine !== false;
    const sourceAt = online ? sample?.at : null;
    if (!copyRowsDirty && sourceAt === lastCopySourceAt && capturedAt - lastCopyReportAt < 4900) return;
    lastCopySourceAt = sourceAt;
    if (copyRowsDirty) {
      const count = reader.openTradeCount(tradesNode?.isConnected ? tradesNode.textContent : null);
      copyTable = document.getElementById("openTradesListData");
      copyReport = { count, rows: reader.readCopyRows(document, count) };
      copyRowsDirty = false;
    }
    lastCopyReportAt = capturedAt;
    void sendMessage({ type: "LIVE_MT5_TRADES",
      payload: { url: location.href, ...copyReport, capturedAt, sourceAt, online } })
      .catch(() => {});
  }

  function startLiveWatchers() {
    if (observer || !runtimeAvailable()) return;
    observer = new MutationObserver((mutations) => {
      if (!runtimeAvailable()) return;
      const table = document.getElementById("openTradesListData");
      const caption = updateCaption();
      const affected = (target, root) => root && (root.isConnected === false || root === target ||
        root.contains?.(target) || target.contains?.(root) || !root.contains);
      const relevant = mutations.filter(({ target }) => !ui.root.contains(target));
      if (copySelected && (table !== copyTable ||
          relevant.some(({ target }) => affected(target, tradesNode) || affected(target, table)))) {
        copyRowsDirty = true;
      }
      const lookingForStats = !floatingNode?.isConnected || !tradesNode?.isConnected;
      if (!readTimer && relevant.some(({ target }) => lookingForStats || affected(target, floatingNode) ||
          affected(target, tradesNode) || affected(target, table) || affected(target, caption))) {
        // Bound batching latency even if unrelated page animations never stop.
        readTimer = window.setTimeout(readAndReport, 25);
      }
    });
    observer.observe(document.documentElement, {
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["class", "data-trade-id", "data-content", "datetime"],
      subtree: true
    });
    readAndReport();
  }

  function stopLiveWatchers() {
    observer?.disconnect();
    observer = null;
    window.clearTimeout(readTimer);
    readTimer = 0;
    lastFloatingReport = null;
    lastTradeReport = null;
    lastDirectionReport = undefined;
    floatingNode = null;
    tradesNode = null;
    stopCopyWatcher();
  }

  function reportDirectionStats(stats) {
    if (!directionSelected) return;
    const capturedAt = stats?.capturedAt ?? (performance.timeOrigin + performance.now());
    const online = globalThis.navigator?.onLine !== false;
    const sample = globalThis.SignalStartTradeReader.sourceSample(
      updateCaption(), capturedAt, sourceSample);
    if (sample) sourceSample = sample;
    const sourceAt = online && sample && capturedAt - sample.at < 30_000 ? sample.at : null;
    const key = stats?.openTradeKeys?.length === 1 ? stats.openTradeKeys[0] : null;
    const count = stats?.openTrades;
    const pl = stats?.floatingValue;
    const row = copyReport?.rows?.length === 1 ? copyReport.rows[0] : null;
    const rowIdentity = row?.ticket || row?.fallback;
    const report = JSON.stringify([sourceAt, count, key, pl, rowIdentity]);
    if (lastDirectionReport === report) return;
    lastDirectionReport = report;
    void sendMessage({ type: "LIVE_MT5_DIRECTION",
      payload: { url: location.href, capturedAt, sourceAt, count, key, pl } })
      .then(result => { if (result?.error && lastDirectionReport === report) lastDirectionReport = undefined; })
      .catch(() => { if (lastDirectionReport === report) lastDirectionReport = undefined; });
  }

  function renderPnl(display, value) {
    ui.pnl.textContent = display;
    ui.pnl.className = "ss-watcher-pnl " +
      (Math.abs(value) < 0.005 ? "zero" : value > 0 ? "pos" : "neg");
  }

  function readAndReport() {
    window.clearTimeout(readTimer);
    readTimer = 0;
    if (!watching || !runtimeAvailable()) return;
    const stats = readStats();
    reportCopyRows();
    reportDirectionStats(stats);
    if (!stats) return;
    const { floatingDisplay, floatingValue, openTrades, openTradeKeys, openTradeSymbols, ...payload } = stats;
    const floatingChanged = floatingValue != null && floatingValue !== lastFloatingReport;
    const keys = openTradeKeys && JSON.stringify(openTradeKeys);
    const symbols = openTradeSymbols && JSON.stringify(openTradeSymbols);
    const tradesChanged = openTrades != null && (openTrades !== lastTradeReport?.count ||
      (keys != null && keys !== lastTradeReport.keys) || symbols !== lastTradeReport?.symbols);
    if (!floatingChanged && !tradesChanged) return;
    const tradeReport = tradesChanged ? { count: openTrades, keys, symbols } : null;
    if (floatingChanged) {
      renderPnl(floatingDisplay, floatingValue);
      lastFloatingReport = floatingValue;
      Object.assign(payload, { floatingDisplay, floatingValue });
    }
    if (tradesChanged) {
      lastTradeReport = tradeReport;
      Object.assign(payload, { openTrades, openTradeKeys, openTradeSymbols });
    }
    const retryOnNextRead = () => {
      if (floatingChanged && lastFloatingReport === floatingValue) lastFloatingReport = null;
      if (tradesChanged && lastTradeReport === tradeReport) lastTradeReport = null;
    };
    sendMessage({ type: "LIVE_STATS", payload })
      .then((response) => {
        if (response?.error) retryOnNextRead();
      })
      .catch(retryOnNextRead);
  }

  function readStats() {
    if (!floatingNode?.isConnected) floatingNode = [...document.querySelectorAll("li.list-group-item")]
      .find(el => /Floating\s*PL/i.test(el.textContent || ""));
    const display = (floatingNode?.querySelector(".pull-right")?.textContent || "")
      .replace(/\s+/g, " ")
      .trim();
    const value = parseMoney(display);
    const tradeReader = globalThis.SignalStartTradeReader;
    if (!tradesNode?.isConnected) tradesNode = document.querySelector(
      '[href="#openTradesListData"], [data-target="#openTradesListData"], [aria-controls="openTradesListData"]'
    ) || [...document.querySelectorAll('a, button, [role="tab"], li')].find((el) =>
      tradeReader.openTradeCount(el.textContent) != null
    );
    const openTrades = tradeReader.openTradeCount(tradesNode?.textContent);
    if (value == null && openTrades == null) return null;
    const freshness = updateCaption()?.textContent?.trim() || null;

    return {
      url: location.href,
      floatingDisplay: display,
      floatingValue: value,
      openTrades,
      ...tradeReader.readOpenTradeDetails(document, openTrades),
      freshness,
      name: readName(),
      capturedAt: performance.timeOrigin + performance.now()
    };
  }

  function parseMoney(text) {
    const decoded = String(text || "").replace(/\s+/g, " ").trim();
    if (!decoded) return null;
    const compact = decoded.replace(/\s+/g, "");
    const negative =
      /^\(.*\)$/.test(compact) ||
      /^[-−–]/.test(compact) ||
      /[-−–][$€£¥]/.test(compact) ||
      /[$€£¥][-−–]/.test(compact);
    const numeric = decoded.replace(/[^\d,.]/g, "").replace(/,/g, "");
    if (!numeric) return null;
    const value = Number(numeric);
    if (!Number.isFinite(value)) return null;
    return negative ? -Math.abs(value) : value;
  }

  function parseUrl(url) {
    const match = String(url).match(
      /(?:https?:\/\/(?:www\.)?signalstart\.com)?\/analysis\/([^/?#]+)\/(\d+)/i
    );
    if (!match) return null;
    return {
      slug: match[1],
      id: match[2],
      url: `https://www.signalstart.com/analysis/${match[1]}/${match[2]}`
    };
  }

  function readName() {
    const heading = document.querySelector("h1");
    if (!heading) return parsed.slug;
    return heading.textContent.replace(/\s*Forex Signals\s*/i, "").trim() || parsed.slug;
  }

  function mountUi() {
    const root = document.createElement("div");
    root.id = "ss-pnl-watcher";
    root.innerHTML = `
      <div class="ss-watcher-copy">
        <strong>SignalStart Watcher</strong>
        <span class="ss-watcher-status" role="status">Ready to watch</span>
      </div>
      <span class="ss-watcher-pnl zero" aria-label="Floating P/L">—</span>
      <button type="button" class="ss-watcher-btn">Watch signal</button>
    `;
    document.documentElement.appendChild(root);
    return {
      root,
      button: root.querySelector(".ss-watcher-btn"),
      status: root.querySelector(".ss-watcher-status"),
      pnl: root.querySelector(".ss-watcher-pnl")
    };
  }
})();
