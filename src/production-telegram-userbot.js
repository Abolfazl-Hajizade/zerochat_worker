import { DurableObject } from "cloudflare:workers";
import "./wasm_exec.js";
import wasmModule from "./mtgo-wasm.wasm";

const TARGET_USERNAME = "zero_d4y";
let runtimePromise;

async function loadMtgoRuntime() {
  if (!runtimePromise) {
    runtimePromise = (async () => {
      const go = new globalThis.Go();
      const instance = new WebAssembly.Instance(wasmModule, go.importObject);
      void go.run(instance).catch((error) => {
        runtimePromise = null;
        console.error("MTProto WASM stopped:", error?.message || error);
      });
      for (let i = 0; i < 20 && !globalThis.MTGoWasm; i++) await new Promise((resolve) => setTimeout(resolve, 0));
      if (typeof globalThis.MTGoWasm?.createClient !== "function") throw new Error("MTProto WASM bridge did not initialize.");
      return globalThis.MTGoWasm;
    })().catch((error) => {
      runtimePromise = null;
      throw error;
    });
  }
  return runtimePromise;
}

function text(value) { return value == null ? "" : String(value); }

function newMessages(value, out = []) {
  if (!value || typeof value !== "object") return out;
  if (Array.isArray(value)) {
    for (const item of value) newMessages(item, out);
    return out;
  }
  const type = String(value._ || value.constructorName || "");
  if ((type === "updateNewMessage" || type === "updateNewChannelMessage") && value.message) out.push(value.message);
  if (Array.isArray(value.updates)) for (const item of value.updates) newMessages(item, out);
  return out;
}

function senderId(message) {
  const from = message?.from_id ?? message?.fromId ?? message?.from;
  if (typeof from === "number" || typeof from === "string") return text(from);
  return text(from?.user_id ?? from?.userId ?? from?.id);
}

export class TelegramUserbotDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.client = null;
    this.target = null;
    this.starting = null;
    this.updateChain = Promise.resolve();
    this.status = { connected: false, phase: "idle" };
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/status" && request.method === "GET") return Response.json({ ok: true, ...this.status });
    if (path !== "/start" || request.method !== "POST") return Response.json({ ok: false, error: "not_found" }, { status: 404 });
    if (!this.env.ADMIN_SECRET || request.headers.get("authorization") !== "Bearer " + this.env.ADMIN_SECRET) {
      return new Response("Unauthorized", { status: 401 });
    }
    try {
      await this.start();
      return Response.json({ ok: true, ...this.status });
    } catch (error) {
      this.status = { connected: false, phase: "error", error: String(error?.message || error).slice(0, 300) };
      return Response.json({ ok: false, ...this.status }, { status: 503 });
    }
  }

  async start() {
    if (this.client && this.status.connected) return;
    if (this.starting) return this.starting;
    this.starting = this.connectTelegram();
    try { await this.starting; } finally { this.starting = null; }
  }

  async connectTelegram() {
    const sessionString = this.env.TELEGRAM_SESSION;
    const apiID = Number(this.env.TELEGRAM_API_ID);
    const apiHash = this.env.TELEGRAM_API_HASH;
    if (!sessionString || !Number.isSafeInteger(apiID) || apiID <= 0 || !apiHash) {
      throw new Error("Telegram MTProto secret bindings are incomplete.");
    }

    this.status = { connected: false, phase: "loading_wasm" };
    const mtgo = await loadMtgoRuntime();
    const client = mtgo.createClient({
      apiID, apiHash, sessionString, timeout: 60,
      onUpdate: (update) => {
        const task = this.updateChain.then(() => this.handleUpdate(update));
        this.updateChain = task.catch((error) => console.error("Telegram update failed:", error?.message || error));
        this.ctx.waitUntil(this.updateChain);
      },
    });

    this.status = { connected: false, phase: "connecting" };
    this.client = client;
    await client.connect();
    const me = client.me();
    if (!me || me.is_bot) throw new Error("The configured Telegram session is not an authenticated personal account.");

    const resolved = await client.resolveUsername({ username: TARGET_USERNAME });
    const target = resolved?.users?.find((user) => String(user.username || "").toLowerCase() === TARGET_USERNAME);
    if (!target?.id || !target?.access_hash) throw new Error("Could not resolve @zero_d4y to a Telegram user ID.");

    this.target = { id: text(target.id), accessHash: text(target.access_hash) };
    this.status = { connected: true, phase: "connected", accountId: text(me.id), targetResolved: true };
    await this.ctx.storage.setAlarm(Date.now() + 12 * 60 * 1000);
  }

  async handleUpdate(update) {
    if (!this.client || !this.target) return;
    for (const message of newMessages(update)) {
      if (message.out === true || message._ === "messageService" || !message.message) continue;
      if (senderId(message) !== this.target.id) continue;
      const peer = message.peer_id ?? message.peerId;
      if (!peer || text(peer.user_id ?? peer.userId) !== this.target.id) continue;
      const messageId = Number(message.id);
      if (!Number.isSafeInteger(messageId) || messageId <= 0) continue;

      const key = "handled:" + this.target.id + ":" + messageId;
      if (await this.ctx.storage.get(key)) continue;
      await this.ctx.storage.put(key, { state: "processing", at: Date.now() });
      try {
        const prompt = String(message.message).trim().slice(0, 6000);
        if (!prompt || !this.env.GROQ_API_KEY) throw new Error("AI reply service is unavailable.");
        const ai = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: { authorization: "Bearer " + this.env.GROQ_API_KEY, "content-type": "application/json" },
          body: JSON.stringify({
            model: this.env.GROQ_MODEL || "llama-3.3-70b-versatile",
            messages: [
              { role: "system", content: "You are a helpful, concise Telegram personal assistant. Reply in the same language as the incoming message. Do not claim to be the account owner. Keep the answer appropriate for a private chat." },
              { role: "user", content: prompt },
            ],
            temperature: 0.6,
            max_tokens: 700,
          }),
        });
        if (!ai.ok) throw new Error("AI provider HTTP " + ai.status);
        const data = await ai.json();
        const answer = String(data.choices?.[0]?.message?.content || "").trim();
        if (!answer) throw new Error("AI provider returned an empty answer.");
        await this.client.sendMessage({
          peer: { _: "inputPeerUser", user_id: Number(this.target.id), access_hash: this.target.accessHash },
          message: answer.slice(0, 4000),
          reply_to: { _: "inputReplyToMessage", reply_to_msg_id: messageId },
        });
        await this.ctx.storage.put(key, { state: "sent", at: Date.now() });
      } catch (error) {
        await this.ctx.storage.delete(key);
        console.error("Telegram auto-reply failed:", error?.message || error);
      }
    }
  }

  async alarm() {
    try {
      if (this.client) await this.client.disconnect();
      this.client = null;
      this.target = null;
      this.status = { connected: false, phase: "reconnecting" };
      await this.start();
    } catch (error) {
      this.status = { connected: false, phase: "error", error: String(error?.message || error).slice(0, 300) };
      console.error("Telegram MTProto reconnect failed:", error?.message || error);
      await this.ctx.storage.setAlarm(Date.now() + 60 * 1000);
    }
  }
}

export { loadMtgoRuntime };
