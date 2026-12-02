const databaseName = "signalstart-telegram";
const storeName = "connection";
const connectionKey = "bot";
let connection;
let settingsQueue = Promise.resolve();
let deliveryQueue = Promise.resolve();
let nextMessageAt = 0;

async function withConnectionStore(mode, use) {
  const database = await new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error("Could not open Telegram settings."));
  });
  try {
    return await new Promise((resolve, reject) => {
      // Wait for settings writes to reach disk before confirming the save.
      const durability = mode === "readwrite" ? "strict" : "default";
      const transaction = database.transaction(storeName, mode, { durability });
      const request = use(transaction.objectStore(storeName));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(new Error("Could not access Telegram settings."));
    });
  } finally {
    database.close();
  }
}

function readConnection() {
  connection ??= withConnectionStore("readonly", store => store.get(connectionKey)).catch(error => {
    connection = undefined;
    throw error;
  });
  return connection;
}

async function saveConnection(config) {
  await withConnectionStore("readwrite", store => config
    ? store.put(config, connectionKey) : store.delete(connectionKey));
  connection = Promise.resolve(config);
  return publicStatus(config);
}

function publicStatus(config) {
  if (!config) return { state: "disconnected" };
  if (config.code) {
    return { state: "pairing", username: config.username, code: config.code };
  }
  return { state: "connected", username: config.username, enabled: config.enabled };
}

async function telegramRequest(token, method, parameters = {}) {
  let response;
  let body;
  try {
    response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(parameters),
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(8000)
    });
    body = await response.json();
  } catch {
    throw new Error("Could not reach Telegram. Check your connection and Telegram site access in the browser.");
  }
  if (response.ok && body?.ok === true) return body.result;
  // Do not pass request URLs or raw service errors containing credentials to the UI.
  switch (body?.error_code || response.status) {
    case 401:
    case 404:
      throw new Error("Telegram rejected the bot token. Get the current token from BotFather.");
    case 403:
      throw new Error("Telegram blocked the bot from messaging this chat. Check that the bot is unblocked.");
    case 409:
      throw new Error("Telegram could not read this bot’s messages. Create a dedicated bot for SignalStart Watcher.");
    case 429:
      throw new Error("Telegram is receiving too many requests. Try again shortly.");
    default:
      throw new Error(`Telegram rejected the request (HTTP ${response.status}).`);
  }
}

async function beginPairing(rawToken) {
  const token = typeof rawToken === "string" ? rawToken.trim() : "";
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(token)) throw new Error("Enter the bot token from BotFather.");
  const bot = await telegramRequest(token, "getMe");
  if (bot?.is_bot !== true || !/^[A-Za-z0-9_]+$/.test(bot.username || "")) {
    throw new Error("Could not identify the Telegram bot.");
  }
  return saveConnection({ token, username: bot.username, code: crypto.randomUUID() });
}

async function finishPairing(config) {
  if (!config?.code) throw new Error("Start the Telegram setup again.");
  const updates = await telegramRequest(config.token, "getUpdates");
  const chatIds = new Set();
  for (const { message } of updates) {
    if (message?.text === `/start ${config.code}` && message.chat?.type === "private" &&
        Number.isSafeInteger(message.chat.id)) {
      chatIds.add(message.chat.id);
    }
  }
  if (!chatIds.size) throw new Error("Open the bot link and press Start in Telegram, then try again.");
  if (chatIds.size > 1) throw new Error("This link was used by multiple chats. Cancel and create a new link.");
  return saveConnection({ token: config.token, username: config.username, chatId: [...chatIds][0], enabled: false });
}

export async function handleTelegramMessage(message) {
  if (message.type === "GET_TELEGRAM") return publicStatus(await readConnection());
  if (message.type === "TEST_TELEGRAM") {
    const config = await readConnection();
    if (!config?.chatId) throw new Error("Connect a Telegram bot first.");
    if (!await queueMessage(config, "This is a test alert from SignalStart Watcher.")) {
      throw new Error("The Telegram connection changed. Try again.");
    }
    return { ok: true };
  }

  const change = settingsQueue.then(async () => {
    const config = await readConnection();
    switch (message.type) {
      case "BEGIN_TELEGRAM":
        if (config) throw new Error("Disconnect this bot before setting up another one.");
        return beginPairing(message.token);
      case "FINISH_TELEGRAM":
        return finishPairing(config);
      case "TOGGLE_TELEGRAM":
        if (!config?.chatId) throw new Error("Connect a Telegram bot first.");
        return saveConnection({ ...config, enabled: message.enabled === true });
      case "DISCONNECT_TELEGRAM":
        return saveConnection(undefined);
    }
  });
  settingsQueue = change.catch(() => {});
  return change;
}

export async function sendTelegramAlert(signal, decision, isWatching) {
  const config = await readConnection();
  if (!config?.enabled) return false;
  return queueMessage(config, `${signal.name}: ${decision.title}\n${decision.message}`, isWatching);
}

function queueMessage(config, text, isWatching) {
  const delivery = deliveryQueue.then(async () => {
    // Space out messages when several watched signals alert at once.
    const wait = nextMessageAt - performance.now();
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    if ((isWatching && !await isWatching()) || await readConnection() !== config) return false;
    nextMessageAt = performance.now() + 1000;
    await telegramRequest(config.token, "sendMessage", { chat_id: config.chatId, text });
    return true;
  });
  deliveryQueue = delivery.catch(() => {});
  return delivery;
}
