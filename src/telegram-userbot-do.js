import { loadMtgoRuntime } from "./wasm-runtime.js";

const TARGET_USERNAME = "zero_d4y";

function asString(value) {
  return value == null ? "" : String(value);
}

function collectMessages(value, out = []) {
  if (!value || typeof value !== "object") return out;
  if (Array.isArray(value)) {
    for (const item of value) collectMessages(item, out);
    return out;
  }
  const kind = String(value._ || value.constructorName || "");
  if ((kind === "updateNewMessage" || kind === "updateNewChannelMessage") && value.message) {
    out.push(value.message);
  } else if (value.message && typeof value.message === "object" &&
      (value.message.id != null || value.message.message != null)) {
    out.push(value.message);
  }
  if (Array.isArray(value.updates)) {
    for (const item of value.updates) collectMessages(item, out);
  }
  return out;
}

function senderIdOf(message) {
  const from = message?.from_id ?? message?.fromId ?? message?.from;
  if (typeof from === "number" || typeof from === "string") return asString(from);
  return asString(from?.user_id ?? from?.userId ?? from?.id);
}

export class TelegramUserbotDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.client = null;
    this.started = false;
    this.starting = null;
    this.status = { connected: false, phase: "idle" };
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/status") return Response.json({ ok: true, ...this.status });
    if (url.pathname !== "/start" || request.method !== "POST") {
      return Response.json({ ok: false, error: "Not found" }, { status: 404 });
    }
    if (!this.env.ADMIN_SECRET ||
        request.headers.get("authorization") !== `Bearer ${this.env.ADMIN_SECRET}`) {
      return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
    }
    try {
      await this.start();
      return Response.json({ ok: true, ...this.status });
    } catch (error) {
      this.status = { connected: false, phase: "error", error: String(error?.message || error) };
      return Response.json({ ok: false, ...this.status }, { status: 503 });
    }
  }

  async start() {
    if (this.started && this.status.connected) return;
    if (this.starting) return this.starting;
    this.starting = this.connectTelegram();
    try { await this.starting; } finally { this.starting = null; }
  }

  async connectTelegram() {
    const sessionString = this.env.TELEGRAM_SESSION;
    const apiID = Number(this.env.TELEGRAM_API_ID);
    const apiHash = this.env.TELEGRAM_API_HASH;
    if (!sessionString || !Number.isSafeInteger(apiID) || apiID <= 0 || !apiHash) {
      throw new Error("Missing TELEGRAM_SESSION, TELEGRAM_API_ID, or TELEGRAM_API_HASH secret binding.");
    }

    this.status = { connected: false, phase: "loading-wasm" };
    const mtgo = await loadMtgoRuntime(this.env.ASSETS);
    const client = mtgo.createClient({
      apiID, apiHash, sessionString, timeout: 45,
      onUpdate: (update) => {
        this.ctx.waitUntil(this.handleUpdate(update).catch((error) => {
          console.error("MTProto update handler failed:", error?.message || error);
        }));
      },
    });

    this.status = { connected: false, phase: "connecting" };
    await client.connect();
    const me = client.me();
    if (!me || me.is_bot) {
      await client.disconnect();
      throw new Error("Session did not authenticate as a personal Telegram account.");
    }

    const resolved = await client.resolveUsername({ username: TARGET_USERNAME });
    const target = resolved?.users?.find((user) =>
      String(user.username || "").toLowerCase() === TARGET_USERNAME);
    if (!target?.id || !target?.access_hash) {
      await client.disconnect();
      throw new Error("Could not resolve @zero_d4y to a user ID and access hash.");
    }

    this.client = client;
    this.target = { id: asString(target.id), accessHash: asString(target.access_hash) };
    this.started = true;
    this.status = {
      connected: true, phase: "connected",
      accountId: asString(me.id), targetResolved: true, targetUserId: this.target.id,
    };
    // Recycle before Cloudflare's outbound-WebSocket lifetime ceiling.
    await this.ctx.storage.setAlarm(Date.now() + 12 * 60 * 1000);
  }

  async handleUpdate(update) {
    if (!this.client || !this.target) return;
    for (const message of collectMessages(update)) {
      if (message.out === true || message._ === "messageService") continue;
      if (senderIdOf(message) !== this.target.id) continue;
      const messageId = message.id;
      const peer = message.peer_id ?? message.peerId;
      if (messageId == null || !peer || typeof message.message !== "string" ||
          !message.message.trim()) continue;
      const peerUserId = asString(peer.user_id ?? peer.userId);
      if (peerUserId !== this.target.id) continue;

      const key = `handled:${peerUserId}:${messageId}`;
      if (await this.ctx.storage.get(key)) continue;
      await this.ctx.storage.put(key, Date.now());
      await this.client.sendMessage({
        peer: { _: "inputPeerUser", user_id: Number(this.target.id), access_hash: this.target.accessHash },
        message: "پیامت دریافت شد.",
        reply_to: { _: "inputReplyToMessage", reply_to_msg_id: Number(messageId) },
      });
    }
  }

  async alarm() {
    try {
      if (this.client) await this.client.disconnect();
      this.client = null;
      this.started = false;
      this.status = { connected: false, phase: "reconnecting" };
      await this.start();
    } catch (error) {
      this.status = { connected: false, phase: "error", error: String(error?.message || error) };
      console.error("MTProto reconnect failed:", error?.message || error);
      await this.ctx.storage.setAlarm(Date.now() + 60 * 1000);
    }
  }
}
