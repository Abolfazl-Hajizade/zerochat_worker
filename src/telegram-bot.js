import { DurableObject } from "cloudflare:workers";

const BOT_WEBHOOK_URL = "https://zerochat-worker.zeroday1010.workers.dev/telegram/webhook";
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const GROQ_MODEL = "openai/gpt-oss-120b";

async function webhookSecret(token) {
  const bytes = new TextEncoder().encode(token + ":qubo-telegram-webhook");
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join("");
}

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

async function ensureWebhook(env) {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN is not configured.");
  const info = await telegramApi(env, "getWebhookInfo");
  const secret = await webhookSecret(env.TELEGRAM_BOT_TOKEN);
  if (info.url !== BOT_WEBHOOK_URL) {
    await telegramApi(env, "setWebhook", {
      url: BOT_WEBHOOK_URL,
      secret_token: secret,
      allowed_updates: ["message"],
      drop_pending_updates: false,
    });
  }
  return { configured: true, url: BOT_WEBHOOK_URL };
}

async function generateAIReply(env, incomingText) {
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
        messages: [{ role: "user", content: incomingText }],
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
    if (command === "start") {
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
    const answer = await generateAIReply(env, message.text);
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
      await this.ctx.storage.put("message:" + updateId, {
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
      await ensureWebhook(env);
    } catch (error) {
      console.error("Telegram webhook setup failed:", String(error?.message || error).slice(0, 200));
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
    if (url.pathname !== "/telegram/webhook" || request.method !== "POST") {
      return Response.json({ ok: false, error: "not_found" }, { status: 404 });
    }
    if (!env.TELEGRAM_BOT_TOKEN || !env.GROQ_API_KEY) {
      return Response.json({ ok: false, error: "service_not_configured" }, { status: 503 });
    }
    const expectedSecret = await webhookSecret(env.TELEGRAM_BOT_TOKEN);
    if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== expectedSecret) {
      return new Response("Unauthorized", { status: 401 });
    }
    try {
      const update = await request.json();
      const database = env.TELEGRAM_USERBOT.getByName("qubo-bot-database");
      await handleTelegramUpdate(update, env, database);
      return Response.json({ ok: true });
    } catch (error) {
      console.error("Telegram bot update failed:", String(error?.message || error).slice(0, 240));
      return Response.json({ ok: false }, { status: 500 });
    }
  },
};
