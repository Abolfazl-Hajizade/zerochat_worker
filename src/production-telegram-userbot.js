import { DurableObject } from "cloudflare:workers";
import "./wasm_exec.js";
import wasmModule from "./mtgo-wasm.wasm";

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
  if ((type === "updateNewMessage" || type === "updateNewChannelMessage") && value.message) {
    out.push(value.message);
  } else if (type === "updateShortMessage") {
    // Telegram may deliver a private message without wrapping it in Updates.
    out.push({
      _: "message",
      id: value.id,
      message: value.message,
      date: value.date,
      out: value.out,
      from_id: { _: "peerUser", user_id: value.user_id },
      peer_id: { _: "peerUser", user_id: value.user_id },
    });
  } else if (type === "updateShort") {
    newMessages(value.update, out);
  }
  if (Array.isArray(value.updates)) for (const item of value.updates) newMessages(item, out);
  if (value.update && typeof value.update === "object") newMessages(value.update, out);
  return out;
}

function senderId(message) {
  const from = message?.from_id ?? message?.fromId ?? message?.from;
  if (typeof from === "number" || typeof from === "string") return text(from);
  return text(from?.user_id ?? from?.userId ?? from?.id);
}

function collectUsers(value, out = []) {
  if (!value || typeof value !== "object") return out;
  if (Array.isArray(value)) {
    for (const item of value) collectUsers(item, out);
    return out;
  }
  if (Array.isArray(value.users)) {
    for (const user of value.users) {
      if (user && typeof user === "object") out.push(user);
    }
  }
  if (Array.isArray(value.chats)) {
    for (const chat of value.chats) {
      if (chat && typeof chat === "object" && (chat._ === "user" || chat.access_hash != null)) out.push(chat);
    }
  }
  if (Array.isArray(value.updates)) {
    for (const item of value.updates) collectUsers(item, out);
  }
  return out;
}

export class TelegramUserbotDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.client = null;
    this.userAccessHashes = new Map();
    this.starting = null;
    this.updateChain = Promise.resolve();
    this.status = { connected: false, phase: "idle" };
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/status" && request.method === "GET") return Response.json({ ok: true, ...this.status });
    if (!["/start", "/send-test"].includes(path) || request.method !== "POST") return Response.json({ ok: false, error: "not_found" }, { status: 404 });
    if (!this.env.ADMIN_SECRET || request.headers.get("authorization") !== "Bearer " + this.env.ADMIN_SECRET) {
      return new Response("Unauthorized", { status: 401 });
    }
    try {
      await this.start();
      if (path === "/send-test") {
        const result = await this.sendTestMessage();
        return Response.json({ ok: true, ...result });
      }
      return Response.json({ ok: true, ...this.status });
    } catch (error) {
      const rawError = String(error?.message || error);
      console.error("Userbot request failed:", rawError);
      let parsedError = null;
      try { parsedError = JSON.parse(rawError); } catch {}
      if (path === "/send-test" && parsedError && typeof parsedError === "object") {
        return Response.json({
          ok: false,
          error: String(parsedError.message || "Telegram send failed").slice(0, 1000),
          diagnostics: parsedError.diagnostics || null,
        }, { status: 503 });
      }
      return Response.json({ ok: false, error: rawError.slice(0, 1000) }, { status: 503 });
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

    // Seed user access hashes from the account's existing private dialogs.
    await this.refreshDialogUsers();

    this.status = {
      connected: true,
      phase: "connected",
      accountId: text(me.id),
      privateMessagesEnabled: true,
    };
    await this.ctx.storage.setAlarm(Date.now() + 12 * 60 * 1000);
  }

  createRandomId() {
    const words = new Uint32Array(2);
    crypto.getRandomValues(words);
    words[0] &= 0x7fffffff;
    return ((BigInt(words[0]) << 32n) | BigInt(words[1])).toString();
  }

  async sendTestMessage() {
    if (!this.client || !this.status.connected) throw new Error("Telegram account is not connected.");
    const resolved = await this.client.invoke("contacts.resolveUsername", { username: "zero_d4y" });
    const peer = resolved?.peer;
    const targetId = text(peer?.user_id ?? peer?.userId);
    const resolvedUsers = Array.isArray(resolved?.users) ? resolved.users : [];
    let target = resolvedUsers.find((user) => text(user.id ?? user.user_id ?? user.userId) === targetId);
    let accessHash = text(target?.access_hash ?? target?.accessHash);
    if (!accessHash) accessHash = text(peer?.access_hash ?? peer?.accessHash);
    const diagnostics = {
      resolvedType: resolved?._ || resolved?.constructorName || typeof resolved,
      resolvedKeys: resolved && typeof resolved === "object" ? Object.keys(resolved) : [],
      peerType: peer?._ || peer?.constructorName || typeof peer,
      peerKeys: peer && typeof peer === "object" ? Object.keys(peer) : [],
      targetId: targetId || null,
      resolvedUsers: resolvedUsers.map((user) => ({
        id: text(user?.id ?? user?.user_id ?? user?.userId) || null,
        type: user?._ || user?.constructorName || typeof user,
        hasAccessHash: user?.access_hash != null || user?.accessHash != null,
        accessHashType: typeof (user?.access_hash ?? user?.accessHash),
      })),
      selectedTargetFound: Boolean(target),
      peerHasAccessHash: peer?.access_hash != null || peer?.accessHash != null,
      selectedAccessHashPresent: Boolean(accessHash),
      selectedAccessHashType: typeof (target?.access_hash ?? target?.accessHash ?? peer?.access_hash ?? peer?.accessHash),
    };
    console.log("Telegram test-send peer diagnostics:", diagnostics);
    if (!targetId) throw new Error(JSON.stringify({ message: "Telegram username @zero_d4y did not resolve to a user.", diagnostics }));
    if (!accessHash) throw new Error(JSON.stringify({ message: "Telegram resolved @zero_d4y but did not return its access hash.", diagnostics }));
    try {
      await this.client.invoke("messages.sendMessage", {
        peer: { _: "inputPeerUser", user_id: Number(targetId), access_hash: accessHash },
        message: "hello",
        random_id: this.createRandomId(),
      });
    } catch (error) {
      throw new Error(JSON.stringify({ message: String(error?.message || error), diagnostics }));
    }
    return { sent: true, to: "@zero_d4y", message: "hello", targetUserId: targetId, diagnostics };
  }

  async refreshDialogUsers() {
    if (!this.client) return;
    try {
      const dialogs = await this.client.invoke("messages.getDialogs", {
        offset_date: 0,
        offset_id: 0,
        offset_peer: { _: "inputPeerEmpty" },
        limit: 100,
        hash: 0,
      });
      for (const user of collectUsers(dialogs)) {
        const id = text(user.id ?? user.user_id ?? user.userId);
        const accessHash = text(user.access_hash ?? user.accessHash);
        if (id && accessHash) this.userAccessHashes.set(id, accessHash);
      }
    } catch (error) {
      console.warn("Could not preload Telegram dialog users:", error?.message || error);
    }
  }

  async handleUpdate(update) {
    if (!this.client) return;
    for (const user of collectUsers(update)) {
      const id = text(user.id ?? user.user_id ?? user.userId);
      const accessHash = text(user.access_hash ?? user.accessHash);
      if (id && accessHash) this.userAccessHashes.set(id, accessHash);
    }

    for (const message of newMessages(update)) {
      if (message.out === true || message._ === "messageService" || !message.message) continue;
      const fromId = senderId(message);
      const peer = message.peer_id ?? message.peerId;
      const peerUserId = text(peer?.user_id ?? peer?.userId);
      // Only one-to-one private messages are handled; groups and channels are ignored.
      if (!fromId || fromId !== peerUserId) continue;
      let accessHash = this.userAccessHashes.get(fromId);
      if (!accessHash) {
        await this.refreshDialogUsers();
        accessHash = this.userAccessHashes.get(fromId);
      }
      if (!accessHash) {
        console.warn("Skipping private Telegram message: sender access hash is unavailable.", { senderId: fromId, updateType: update?._ });
        continue;
      }
      const messageId = Number(message.id);
      if (!Number.isSafeInteger(messageId) || messageId <= 0) continue;

      const key = "handled:" + fromId + ":" + messageId;
      if (await this.ctx.storage.get(key)) continue;
      await this.ctx.storage.put(key, { state: "processing", at: Date.now() });
      try {
        const answer = "hello";
        await this.client.invoke("messages.sendMessage", {
          peer: { _: "inputPeerUser", user_id: Number(fromId), access_hash: accessHash },
          message: answer.slice(0, 4000),
          random_id: this.createRandomId(),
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
