import { DurableObject } from "cloudflare:workers";

const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const GROQ_MODEL = "openai/gpt-oss-120b";

async function telegramApi(env, method, payload = {}) {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN is not configured.");
  const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const result = await response.json();
  if (!response.ok || result?.ok !== true) {
    throw new Error(`Telegram Bot API ${method} failed with HTTP ${response.status}.`);
  }
  return result.result;
}

const PAGES_WEBHOOK_URL = "https://qubo-c0i.pages.dev/api/telegram";

async function webhookSecret(token) {
  const bytes = new TextEncoder().encode(token + ":qubo-telegram-webhook");
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join("");
}

async function ensurePagesWebhook(env) {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN is not configured.");
  const info = await telegramApi(env, "getWebhookInfo");
  if (info.url !== PAGES_WEBHOOK_URL || !info.allowed_updates?.includes("callback_query")) {
    await telegramApi(env, "setWebhook", {
      url: PAGES_WEBHOOK_URL,
      secret_token: await webhookSecret(env.TELEGRAM_BOT_TOKEN),
      allowed_updates: ["message", "inline_query", "callback_query"],
      drop_pending_updates: false,
    });
  }
}

async function getLatestPreviousMessages(database, userId, updateId) {
  const response = await database.fetch("https://database/context/recent", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ userId, updateId, limit: 5 }),
  });
  if (!response.ok) throw new Error("Could not load recent conversation messages.");
  const result = await response.json();
  return Array.isArray(result.messages) ? result.messages : [];
}

async function generateAIReply(env, incomingText, previousMessages = []) {
  if (!env.GROQ_API_KEY) throw new Error("GROQ_API_KEY is not configured.");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort("AI request timed out"), 20000);
  try {
    const response = await fetch(GROQ_URL, {
      method: "POST",
      headers: {
        authorization: "Bearer " + env.GROQ_API_KEY,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: GROQ_MODEL,
        messages: [{
          role: "user",
          content: [
            "Instruction: Answer the current user message using recent user messages only when relevant. If you do not know the answer based on the available information, append exactly #unknow to the end of your reply. Do not invent facts. با یه شخصیت INFP شوخ طبع جواب بده با لحن فارسی روان. درمورد شخصیتت هیچ توضیحی نده. کلمه INFP رو توی جوابت اصلا نگو. پیام تکراری رو با تیکه کنایه شوخی جواب بده. جواب کوتاه بده.",
            previousMessages.length ? "The five most recent previous user messages (oldest to newest):\\n" + previousMessages.map((item, index) => (index + 1) + ". " + item.text).join("\\n") : "There are no previous user messages.",
            "New user message:\\n" + incomingText,
          ].join("\\n\\n"),
        }],
        max_completion_tokens: 500,
        temperature: 0.7,
      }),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error("AI provider returned HTTP " + response.status + ".");
    const payload = await response.json();
    const answer = payload?.choices?.[0]?.message?.content;
    if (typeof answer !== "string" || !answer.trim()) throw new Error("AI provider returned an empty reply.");
    return answer.trim().slice(0, 4000);
  } finally {
    clearTimeout(timeout);
  }
}


async function generateFallbackCheck(env, incomingText, previousMessages = []) {
  if (!env.AI) throw new Error("Workers AI binding is not configured.");
  const prompt = [
    "Instruction: Answer the current user message using recent user messages only when relevant. If you do not know the answer based on the available information, append exactly #unknow to the end of your reply. Do not invent facts. با یه شخصیت INFP شوخ طبع جواب بده با لحن فارسی روان. درمورد شخصیتت هیچ توضیحی نده. کلمه INFP رو توی جوابت اصلا نگو. پیام تکراری رو با تیکه کنایه شوخی جواب بده. جواب کوتاه بده.",
    previousMessages.length ? "The five most recent previous user messages (oldest to newest):\\n" + previousMessages.map((item, index) => (index + 1) + ". " + item.text).join("\\n") : "There are no previous user messages.",
    "New user message:\\n" + incomingText,
  ].join("\\n\\n");
  const result = await env.AI.run("@cf/openai/gpt-oss-120b", {
    messages: [{ role: "user", content: prompt }],
    max_tokens: 500,
    temperature: 0.7,
  });
  const answer = result?.choices?.[0]?.message?.content
    ?? result?.response
    ?? result?.output_text
    ?? result?.result?.response;
  if (typeof answer !== "string" || !answer.trim()) throw new Error("Workers AI fallback check returned an empty reply.");
  return answer.trim().slice(0, 4000);
}

async function generateHistoryAnswer(env, database, userId, updateId, incomingText) {
  if (!env.AI) throw new Error("Workers AI binding is not configured.");
  const response = await database.fetch("https://database/context", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ userId, updateId }),
  });
  if (!response.ok) throw new Error("Could not load full conversation history.");
  const context = await response.json();
  const history = Array.isArray(context.messages) ? context.messages : [];
  const prompt = [
    "طبق تاریخچه کاربر به سوالش جواب بده و اگر جوابی پیدا نکردی خروجی مناسب برای ندونستن بده.",
    "با یه شخصیت INFP شوخ طبع جواب بده با لحن فارسی روان. درمورد شخصیتت هیچ توضیحی نده. کلمه INFP رو توی جوابت اصلا نگو. پیام تکراری رو با تیکه کنایه شوخی جواب بده.",
    "تاریخچه پیام‌های کاربر (قدیمی به جدید):",
    ...history.map((item, index) => (index + 1) + ". " + String(item.text || "")),
    "سؤال فعلی کاربر:",
    incomingText,
  ].join("\n\n");
  const result = await env.AI.run("@cf/openai/gpt-oss-120b", {
    messages: [{ role: "user", content: prompt }],
    max_tokens: 700,
    temperature: 0.7,
  });
  const answer = result?.choices?.[0]?.message?.content
    ?? result?.response
    ?? result?.output_text
    ?? result?.result?.response;
  if (typeof answer !== "string" || !answer.trim()) throw new Error("Workers AI returned an empty reply.");
  return answer.trim().slice(0, 4000);
}


function extractStatusText(value) {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) return value.map((part) => typeof part === "string" ? part : (typeof part?.text === "string" ? part.text : "")).join("").trim();
  if (value && typeof value === "object") {
    if (typeof value.text === "string") return value.text.trim();
    if (typeof value.content === "string") return value.content.trim();
  }
  return "";
}

async function checkGroqStatus(env) {
  if (!env.GROQ_API_KEY) return { active: false, reply: "", detail: "کلید Groq روی Worker تنظیم نشده" };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort("status check timed out"), 20000);
  try {
    const response = await fetch(GROQ_URL, {
      method: "POST",
      headers: { authorization: "Bearer " + env.GROQ_API_KEY, "content-type": "application/json" },
      body: JSON.stringify({ model: GROQ_MODEL, messages: [{ role: "user", content: "سلام؛ لطفاً کوتاه جواب بده." }], max_completion_tokens: 512, temperature: 0 }),
      signal: controller.signal,
      cache: "no-store",
    });
    const payload = await response.json();
    const message = payload?.choices?.[0]?.message;
    const reply = extractStatusText(message?.content) || extractStatusText(message?.reasoning) || extractStatusText(payload?.output_text);
    if (!response.ok) return { active: false, reply: "", detail: "HTTP " + response.status + ": " + (payload?.error?.message || "درخواست ناموفق بود") };
    return { active: true, reply, detail: reply ? "" : "API پاسخ موفق داد اما متن پاسخ در خروجی نبود" };
  } catch (error) {
    return { active: false, reply: "", detail: String(error?.message || error).slice(0, 180) };
  } finally {
    clearTimeout(timeout);
  }
}

async function checkWorkersAIStatus(env) {
  if (!env.AI) return { active: false, reply: "", detail: "اتصال Workers AI روی Worker تنظیم نشده" };
  try {
    const result = await env.AI.run("@cf/openai/gpt-oss-120b", {
      messages: [{ role: "user", content: "سلام؛ لطفاً کوتاه جواب بده." }],
      max_tokens: 256,
      temperature: 0,
    });
    const reply = extractStatusText(result?.response) || extractStatusText(result?.output_text) || extractStatusText(result?.output) || extractStatusText(result?.choices?.[0]?.message?.content) || extractStatusText(result?.result?.response);
    return { active: true, reply, detail: reply ? "" : "درخواست به Workers AI موفق بود اما متن پاسخ در خروجی نبود" };
  } catch (error) {
    return { active: false, reply: "", detail: String(error?.message || error).slice(0, 180) };
  }
}

async function handleTelegramUpdate(update, env, database) {
  const message = update?.message;
  if (!message || typeof message.text !== "string" || !message.text.trim()) return;
  const chatId = message.chat?.id;
  const fromId = message.from?.id;
  if (chatId == null || fromId == null) return;

  // Handle Telegram commands explicitly. /start activates the chat with a welcome message
  // and is never forwarded to the AI provider.
  const command = message.text.trim().match(/^\/([a-z0-9_]+)(?:@[a-z0-9_]+)?(?:\s|$)/i)?.[1]?.toLowerCase();
  if (command) {
    if (command === "status") {
      if (String(fromId) !== "7431567147") {
        await telegramApi(env, "sendMessage", { chat_id: chatId, text: "این دستور فقط برای مدیر ربات فعاله." });
        return;
      }
      const [groqActive, workersAIActive] = await Promise.all([
        checkGroqStatus(env),
        checkWorkersAIStatus(env),
      ]);
      await telegramApi(env, "sendMessage", {
        chat_id: chatId,
        text: "وضعیت سرویس‌ها:\\nجیروک: " + (groqActive ? "فعال ✅" : "غیرفعال ❌") +
          "\\nورکر هوش مصنوعی: " + (workersAIActive ? "فعال ✅" : "غیرفعال ❌"),
      });
    } else if (command === "start") {
      await telegramApi(env, "sendMessage", {
        chat_id: chatId,
        text: "سلام! به کوبو خوش اومدی. پیام‌ات رو بفرست تا هوش مصنوعی پاسخ بده.",
      });
    } else if (command === "help") {
      await telegramApi(env, "sendMessage", {
        chat_id: chatId,
        text: "برای گفتگو، پیام خودت رو همین‌جا ارسال کن.",
      });
    }
    return;
  }

  const claim = await database.fetch("https://database/claim", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      updateId: update.update_id,
      chatId,
      fromId,
      text: message.text,
      date: message.date || Math.floor(Date.now() / 1000),
      chatType: message.chat?.type || "private",
    }),
  });
  const claimResult = await claim.json();
  if (!claim.ok) throw new Error("Could not save incoming Telegram message.");
  if (claimResult.duplicate) return;

  try {
    const previousMessages = await getLatestPreviousMessages(database, String(fromId), update.update_id);
    let answer;
    try {
      const groqAnswer = await generateAIReply(env, message.text, previousMessages);
      answer = groqAnswer.includes("#unknow")
        ? await generateHistoryAnswer(env, database, String(fromId), update.update_id, message.text)
        : groqAnswer.replace(/#unknow/g, "").trim();
    } catch (groqError) {
      console.error("Groq failed; falling back to Workers AI:", String(groqError?.message || groqError).slice(0, 200));
      try {
        const fallbackAnswer = await generateFallbackCheck(env, message.text, previousMessages);
        answer = fallbackAnswer.includes("#unknow")
          ? await generateHistoryAnswer(env, database, String(fromId), update.update_id, message.text)
          : fallbackAnswer.replace(/#unknow/g, "").trim();
      } catch (workersAiError) {
        console.error("Workers AI also failed; sending fallback message:", String(workersAiError?.message || workersAiError).slice(0, 200));
        await telegramApi(env, "sendMessage", {
          chat_id: chatId,
          text: "الان نمیتونم حرف بزنم بزاریم برای بعدا 😡😡😒😂",
        });
        await database.fetch("https://database/complete", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ updateId: update.update_id }),
        });
        return;
      }
    }
    if (!answer) throw new Error("AI providers returned an empty reply.");
    await telegramApi(env, "sendMessage", { chat_id: chatId, text: answer });
    await database.fetch("https://database/complete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ updateId: update.update_id }),
    });
  } catch (error) {
    await database.fetch("https://database/release", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ updateId: update.update_id }),
    });
    throw error;
  }
}

export class TelegramUserbotDO extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method !== "POST") return Response.json({ ok: false }, { status: 405 });
    if (url.pathname === "/maintenance/delete-profiles") {
      const marker = "maintenance:profiles-deleted:v1";
      if (await this.ctx.storage.get(marker)) return Response.json({ ok: true, deleted: 0, alreadyDone: true });
      const entries = await this.ctx.storage.list({ prefix: "profile:" });
      const keys = [...entries.keys()];
      if (keys.length) await this.ctx.storage.delete(keys);
      await this.ctx.storage.put(marker, { at: Date.now(), deleted: keys.length });
      return Response.json({ ok: true, deleted: keys.length, alreadyDone: false });
    }
    const data = await request.json();
    if (url.pathname === "/claim") {
      const updateId = String(data.updateId ?? "");
      if (!updateId || data.chatId == null || data.fromId == null || typeof data.text !== "string") {
        return Response.json({ ok: false, error: "invalid_message" }, { status: 400 });
      }
      const stateKey = "update:" + updateId;
      const previous = await this.ctx.storage.get(stateKey);
      if (previous?.state === "done" || (previous?.state === "processing" && Date.now() - previous.at < 60000)) {
        return Response.json({ ok: true, duplicate: true });
      }
      // Persist only the incoming user message. AI replies are never written to storage.
      await this.ctx.storage.put("message:" + String(data.fromId) + ":" + updateId, {
        updateId,
        chatId: String(data.chatId),
        userId: String(data.fromId),
        text: data.text,
        date: Number(data.date) || Math.floor(Date.now() / 1000),
        chatType: String(data.chatType || "private"),
        storedAt: Date.now(),
      });
      await this.ctx.storage.put(stateKey, { state: "processing", at: Date.now() });
      return Response.json({ ok: true, duplicate: false });
    }
    if (url.pathname === "/history/users") {
      const users = new Map();
      let cursor;
      let pages = 0;
      do {
        const page = await this.ctx.storage.list({ prefix: "message:", limit: 1000, ...(cursor ? { cursor } : {}) });
        for (const [key, item] of page.entries()) {
          if (!item || typeof item.text !== "string") continue;
          const userId = String(item.userId ?? key.split(":")[1] ?? "");
          if (!userId) continue;
          const current = users.get(userId) || { userId, count: 0, latest: 0 };
          current.count += 1;
          current.latest = Math.max(current.latest, Number(item.date) || 0);
          users.set(userId, current);
        }
        cursor = page.list_complete ? undefined : page.cursor;
        pages += 1;
      } while (cursor && pages < 100);
      return Response.json({ ok: true, users: [...users.values()].sort((a, b) => b.latest - a.latest), truncated: Boolean(cursor) });
    }
    if (url.pathname === "/history/user") {
      const userId = String(data.userId ?? "");
      if (!userId) return Response.json({ ok: false, error: "user_id_required" }, { status: 400 });
      const entries = await this.ctx.storage.list({ prefix: "message:" + userId + ":", limit: 1000 });
      const messages = [...entries.values()]
        .filter((item) => item && typeof item.text === "string")
        .sort((a, b) => Number(a.date) - Number(b.date) || Number(a.updateId) - Number(b.updateId))
        .slice(-40)
        .map((item) => ({ text: String(item.text).slice(0, 2000), date: item.date, updateId: item.updateId }));
      return Response.json({ ok: true, userId, messages });
    }
    if (url.pathname === "/context/recent") {
      const userId = String(data.userId ?? "");
      if (!userId) return Response.json({ ok: false }, { status: 400 });
      const entries = await this.ctx.storage.list({ prefix: "message:" + userId + ":", limit: 1000 });
      const messages = [...entries.values()]
        .filter((item) => item && String(item.updateId) !== String(data.updateId) && typeof item.text === "string")
        .sort((a, b) => Number(a.date) - Number(b.date) || Number(a.updateId) - Number(b.updateId))
        .slice(-5)
        .map((item) => ({ text: item.text.slice(0, 2000), date: item.date }));
      return Response.json({ ok: true, messages });
    }
    if (url.pathname === "/context/latest") {
      const userId = String(data.userId ?? "");
      if (!userId) return Response.json({ ok: false }, { status: 400 });
      const entries = await this.ctx.storage.list({ prefix: "message:" + userId + ":", limit: 200 });
      const messages = [...entries.values()]
        .filter((item) => item && String(item.updateId) !== String(data.updateId) && typeof item.text === "string")
        .sort((a, b) => Number(a.date) - Number(b.date) || Number(a.updateId) - Number(b.updateId));
      const message = messages.length ? messages[messages.length - 1] : null;
      return Response.json({ ok: true, message: message ? { text: message.text, date: message.date } : null });
    }
    if (url.pathname === "/context") {
      const userId = String(data.userId ?? "");
      if (!userId) return Response.json({ ok: false }, { status: 400 });
      const [entries, legacyEntries] = await Promise.all([this.ctx.storage.list({ prefix: "message:" + userId + ":", limit: 200 }), this.ctx.storage.list({ prefix: "message:", limit: 1000 })]);
      const unique = new Map();
      for (const item of [...legacyEntries.values(), ...entries.values()]) {
        if (item && String(item.userId) === userId && typeof item.text === "string" && String(item.updateId) !== String(data.updateId)) unique.set(String(item.updateId), item);
      }
      const messages = [...unique.values()].sort((a, b) => Number(a.date) - Number(b.date) || Number(a.updateId) - Number(b.updateId)).slice(-80).map((item) => ({ text: item.text.slice(0, 2000), date: item.date }));
      return Response.json({ ok: true, messages });
    }
    if (url.pathname === "/complete" || url.pathname === "/release") {
      const updateId = String(data.updateId ?? "");
      if (!updateId) return Response.json({ ok: false }, { status: 400 });
      if (url.pathname === "/complete") {
        await this.ctx.storage.put("update:" + updateId, { state: "done", at: Date.now() });
      } else {
        await this.ctx.storage.delete("update:" + updateId);
      }
      return Response.json({ ok: true });
    }
    return Response.json({ ok: false }, { status: 404 });
  }
}

export default {
  async scheduled(_controller, env) {
    try {
      const database = env.TELEGRAM_USERBOT.getByName("qubo-bot-database");
      await database.fetch("https://database/maintenance/delete-profiles", { method: "POST" });
    } catch (error) {
      console.error("Profile cleanup failed:", String(error?.message || error).slice(0, 200));
    }
    try {
      await ensurePagesWebhook(env);
    } catch (error) {
      console.error("Telegram Pages webhook setup failed:", String(error?.message || error).slice(0, 200));
    }
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({
        ok: true,
        service: "qubo-telegram-bot",
        botTokenConfigured: Boolean(env.TELEGRAM_BOT_TOKEN),
        aiConfigured: Boolean(env.GROQ_API_KEY),
      });
    }
    const isStatus = url.pathname === "/internal/telegram/status";
    const isHistory = url.pathname === "/internal/telegram/history";
    const isMessage = url.pathname === "/internal/telegram/message";
    if ((!isStatus && !isHistory && !isMessage) || request.method !== "POST") {
      return Response.json({ ok: false, error: "not_found" }, { status: 404 });
    }
    if (!env.TELEGRAM_BOT_TOKEN) {
      return Response.json({ ok: false, error: "bot_not_configured" }, { status: 503 });
    }
    if (request.headers.get("Authorization") !== "Bearer " + env.TELEGRAM_BOT_TOKEN) {
      return new Response("Unauthorized", { status: 401 });
    }
    try {
      const update = await request.json();
      if (isHistory) {
        const callback = update?.callback_query;
        if (callback && !/^history:\d+$/.test(String(callback.data ?? ""))) {
          return Response.json({ ok: false, error: "invalid_callback" }, { status: 400 });
        }
        const message = update?.message ?? (callback ? {
          ...callback.message,
          from: callback.from,
          text: "/history " + String(callback.data).slice("history:".length),
        } : null);
        const chatId = message?.chat?.id;
        const senderId = message?.from?.id;
        if (String(senderId ?? "") !== "7431567147" || String(chatId ?? "") !== "7431567147" || message?.chat?.type !== "private") {
          return Response.json({ ok: false, error: "forbidden" }, { status: 403 });
        }
        if (callback) await telegramApi(env, "answerCallbackQuery", { callback_query_id: callback.id });
        const match = String(message?.text ?? "").trim().match(/^\/history(?:@\w+)?(?:\s+(\d+))?$/i);
        if (!match) {
          await telegramApi(env, "sendMessage", { chat_id: chatId, text: "Usage: /history or /history <user_id>" });
          return Response.json({ ok: true });
        }
        const database = env.TELEGRAM_USERBOT.getByName("qubo-bot-database");
        if (match[1]) {
          const response = await database.fetch("https://database/history/user", {
            method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ userId: match[1] }),
          });
          if (!response.ok) throw new Error("Could not read requested history.");
          const result = await response.json();
          const messages = Array.isArray(result.messages) ? result.messages : [];
          const escapeHtml = (value) => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
          const lines = ["<b>User history: " + match[1] + " (" + messages.length + " messages)</b>", "",
            ...messages.map((item, index) => (index + 1) + ". [" + new Date(Number(item.date) * 1000).toLocaleString("en-GB", { timeZone: "UTC", hour12: false }) + " UTC] " + escapeHtml(item.text))];
          const chunks = [];
          let current = "";
          for (const line of lines) {
            const nextLine = current ? current + "\n" + line : line;
            if (nextLine.length > 3500 && current) { chunks.push(current); current = line; } else current = nextLine;
          }
          if (current) chunks.push(current);
          for (const chunk of chunks) await telegramApi(env, "sendMessage", { chat_id: chatId, text: chunk, parse_mode: "HTML" });
        } else {
          const response = await database.fetch("https://database/history/users", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
          if (!response.ok) throw new Error("Could not list users with history.");
          const result = await response.json();
          const users = Array.isArray(result.users) ? result.users : [];
          const shownUsers = users.slice(0, 80);
          const escapeHtml = (value) => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
          const me = await telegramApi(env, "getMe", {});
          const botUsername = me?.result?.username;
          const lines = ["<b>Users with history: " + users.length + "</b>", "",
            ...shownUsers.map((item, index) => {
              const historyLink = botUsername
                ? "https://t.me/" + botUsername + "?start=history_" + encodeURIComponent(item.userId)
                : "tg://user?id=" + encodeURIComponent(item.userId);
              return (index + 1) + '. <a href="' + historyLink + '">' + escapeHtml(item.userId) + "</a> | Messages: " + item.count;
            })];
          if (result.truncated || users.length > shownUsers.length) lines.push("", "List limited to the first 80 users.");
          await telegramApi(env, "sendMessage", {
            chat_id: chatId,
            text: lines.join("\n"),
            parse_mode: "HTML",
            disable_web_page_preview: true,
          });
        }
        return Response.json({ ok: true });
      }
      if (isStatus) {
        const message = update?.message;
        const chatId = message?.chat?.id;
        const senderId = message?.from?.id;
        if (String(senderId ?? "") !== "7431567147" || String(chatId ?? "") !== "7431567147" || message?.chat?.type !== "private") {
          return Response.json({ ok: false, error: "forbidden" }, { status: 403 });
        }
        const [groq, workersAI] = await Promise.all([
          checkGroqStatus(env),
          checkWorkersAIStatus(env),
        ]);
        const checkedAt = new Date().toISOString();
        const report = [
          "گزارش تازه تست سرویس‌ها",
          "زمان بررسی: " + checkedAt,
          "شناسه درخواست: " + String(update?.update_id ?? "نامشخص"),
          "",
          "Groq: " + (groq.active ? "فعال ✅" : "غیرفعال ❌"),
          "پاسخ: " + (groq.reply || groq.detail || "پاسخی دریافت نشد"),
          "",
          "Workers AI: " + (workersAI.active ? "فعال ✅" : "غیرفعال ❌"),
          "پاسخ: " + (workersAI.reply || workersAI.detail || "پاسخی دریافت نشد"),
        ].join("\n");
        await telegramApi(env, "sendMessage", { chat_id: chatId, text: report });
        return Response.json({ ok: true });
      }
      if (!env.GROQ_API_KEY) return Response.json({ ok: false, error: "service_not_configured" }, { status: 503 });
      const database = env.TELEGRAM_USERBOT.getByName("qubo-bot-database");
      await handleTelegramUpdate(update, env, database);
      return Response.json({ ok: true });
    } catch (error) {
      console.error("Telegram bot update failed:", String(error?.message || error).slice(0, 240));
      return Response.json({ ok: false }, { status: 500 });
    }
  },
};
