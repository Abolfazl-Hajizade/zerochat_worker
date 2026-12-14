import { DurableObject } from "cloudflare:workers";
import "./wasm_exec.js";
import wasmModule from "./mtgo-wasm.wasm";
import { compressConversationHistory, MAX_STORED_MESSAGES } from "./conversation-history.js";
import { filterCasualPunctuation } from "./casual-text.js";

let runtimePromise;
// Auto-reply is restricted to the explicitly approved Telegram user @zero_d4y.
const AUTO_REPLY_ALLOWED_USER_ID = "319795996";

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

function safeTelegramErrorDetails(error) {
  const errorName = String(error?.name || "Error").slice(0, 60);
  const errorCode = String(error?.code ?? error?.error_code ?? error?.errorCode ?? "").slice(0, 60);
  const errorMessage = String(error?.message || "")
    .replace(/https?:\/\/\S+/gi, "[redacted-url]")
    .replace(/(["'`])(?:\\.|(?!\1)[\s\S])*?\1/g, "[redacted]")
    .replace(/@[A-Za-z0-9_]{3,}/g, "@[redacted]")
    .replace(/\b\d{5,}\b/g, "[redacted-number]")
    .replace(/[A-Fa-f0-9]{24,}/g, "[redacted-token]")
    .replace(/(session|access_hash|api_hash|token|secret)\s*[:=]\s*\S+/gi, "$1=[redacted]")
    .replace(/\b(user_id|chat_id|channel_id)\s*[:=]\s*\S+/gi, "$1=[redacted]")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, 240);
  return { errorName, errorCode: errorCode || null, errorMessage: errorMessage || null };
}

async function generateAIReply(env, incomingText, history = []) {
  if (!env.GROQ_API_KEY) throw new Error("GROQ_API_KEY is not configured.");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort("Groq request timed out"), 12000);
  const compressed = compressConversationHistory(history.length ? history : [{ role: "user", content: incomingText }]);
  const messages = [
    {
      role: "system",
      content: "Write natural Telegram replies in the voice and casual style of the account owner. Match the incoming message's language, tone, and level of formality; for Persian, use fluent everyday conversational Persian. Keep replies concise, warm, and relevant. Be willing to discuss any topic the user brings up openly and directly, without unnecessary avoidance or moralizing, while following applicable safety requirements. Avoid generic assistant phrasing, robotic language, unnecessary explanations, and AI-style disclaimers. Do not announce that you are an AI or bot. Do not invent personal experiences, facts, plans, promises, or actions on the account owner's behalf; when context is missing, keep the reply neutral and brief.",
    },
    ...compressed.messages,
  ];
  const historyMessages = messages.slice(1);
  console.log(JSON.stringify({
    event: "groq_request_prepared",
    historyMessagesSent: historyMessages.length,
    historyCharactersBeforeCompression: compressed.originalCharacters,
    historyCharactersAfterCompression: compressed.compactedCharacters,
    historyCompressionRatio: compressed.compressionRatio,
    userMessagesSent: historyMessages.filter((item) => item.role === "user").length,
    assistantMessagesSent: historyMessages.filter((item) => item.role === "assistant").length,
    historyCharactersSent: historyMessages.reduce((total, item) => total + item.content.length, 0),
    usedIncomingMessageFallback: history.length === 0,
  }));
  try {
    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "authorization": "Bearer " + env.GROQ_API_KEY,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "openai/gpt-oss-20b",
        messages,
        max_completion_tokens: 300,
        temperature: 0.7,
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error("Groq API returned HTTP " + response.status + (detail ? ": " + detail.slice(0, 300) : ""));
    }
    const payload = await response.json();
    const answer = payload?.choices?.[0]?.message?.content;
    if (typeof answer !== "string" || !answer.trim()) throw new Error("Groq returned an empty reply.");
    console.log(JSON.stringify({ event: "groq_reply_received", historyMessagesSent: historyMessages.length }));
    return filterCasualPunctuation(answer).slice(0, 4000);
  } finally {
    clearTimeout(timeout);
  }
}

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

function isTelegramUser(value) {
  if (!value || typeof value !== "object") return false;
  const type = String(value._ || value.constructorName || "");
  return type === "user";
}

function collectUsers(value, out = []) {
  if (!value || typeof value !== "object") return out;
  if (Array.isArray(value)) {
    for (const item of value) collectUsers(item, out);
    return out;
  }
  // The TL "users" vector contains users; still verify the discriminator
  // so a malformed or mixed vector cannot seed a non-user access hash.
  if (Array.isArray(value.users)) {
    for (const user of value.users) {
      if (isTelegramUser(user)) out.push(user);
    }
  }
  // Telegram's "chats" vector may contain basic groups, channels, and
  // occasionally users. Never treat a channel's access_hash as a user hash.
  if (Array.isArray(value.chats)) {
    for (const chat of value.chats) {
      if (isTelegramUser(chat)) out.push(chat);
    }
  }
  if (Array.isArray(value.updates)) {
    for (const item of value.updates) collectUsers(item, out);
  }
  if (value.update && typeof value.update === "object") {
    collectUsers(value.update, out);
  }
  return out;
}

function collectChannels(value, out = []) {
  if (!value || typeof value !== "object") return out;
  if (Array.isArray(value)) {
    for (const item of value) collectChannels(item, out);
    return out;
  }
  if (Array.isArray(value.chats)) {
    for (const chat of value.chats) {
      const type = String(chat?._ || chat?.constructorName || "").toLowerCase();
      if (type === "channel" && chat.access_hash != null) out.push(chat);
    }
  }
  if (Array.isArray(value.updates)) {
    for (const item of value.updates) collectChannels(item, out);
  }
  if (value.update && typeof value.update === "object") collectChannels(value.update, out);
  return out;
}

function dialogPeerInput(peer, userHashes, channelHashes) {
  const type = String(peer?._ || peer?.constructorName || "").toLowerCase();
  if (type === "peeruser") {
    const id = text(peer.user_id ?? peer.userId);
    const accessHash = userHashes.get(id);
    return id && accessHash ? { _: "inputPeerUser", user_id: id, access_hash: accessHash } : null;
  }
  if (type === "peerchat") {
    const id = text(peer.chat_id ?? peer.chatId);
    return id ? { _: "inputPeerChat", chat_id: id } : null;
  }
  if (type === "peerchannel") {
    const id = text(peer.channel_id ?? peer.channelId);
    const accessHash = channelHashes.get(id);
    return id && accessHash ? { _: "inputPeerChannel", channel_id: id, access_hash: accessHash } : null;
  }
  return null;
}


function toSafeStatusValue(value, seen = new WeakSet(), depth = 0) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value.slice(0, 2000);
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "function" || typeof value === "symbol") return String(value);
  if (depth >= 5) return "[depth-limited]";
  if (typeof value === "object") {
    if (seen.has(value)) return "[circular]";
    seen.add(value);
    if (value instanceof Error) {
      return { name: String(value.name || "Error"), message: String(value.message || "").slice(0, 500) };
    }
    if (Array.isArray(value)) return value.slice(0, 100).map((item) => toSafeStatusValue(item, seen, depth + 1));
    const output = {};
    for (const [key, item] of Object.entries(value).slice(0, 200)) {
      output[String(key).slice(0, 120)] = toSafeStatusValue(item, seen, depth + 1);
    }
    return output;
  }
  return String(value);
}

export class TelegramUserbotDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.client = null;
    this.userAccessHashes = new Map();
    this.channelAccessHashes = new Map();
    this.dialogRefreshPromise = null;
    this.starting = null;
    this.updateChain = Promise.resolve();
    this.status = { connected: false, phase: "idle" };
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/status" && request.method === "GET") {
      try {
        const safeStatus = toSafeStatusValue(this.status);
        const statusPayload = safeStatus && typeof safeStatus === "object" && !Array.isArray(safeStatus) ? { ...safeStatus } : { status: safeStatus };
        // The latest private message text is sensitive; expose it only to authenticated status requests.
        if (request.headers.get("authorization") !== "Bearer " + this.env.ADMIN_SECRET) {
          delete statusPayload.lastPrivateIncomingText;
        }
        return Response.json({ ok: true, ...statusPayload });
      } catch (error) {
        console.error("Status serialization failed:", String(error?.message || error).slice(0, 300));
        return Response.json({ ok: false, phase: "status_serialization_error", error: "Status data could not be serialized." }, { status: 500 });
      }
    }
    if (!["/start", "/send-test", "/reset", "/ensure"].includes(path) || request.method !== "POST") return Response.json({ ok: false, error: "not_found" }, { status: 404 });
    if (!this.env.ADMIN_SECRET || request.headers.get("authorization") !== "Bearer " + this.env.ADMIN_SECRET) {
      return new Response("Unauthorized", { status: 401 });
    }
    if (path === "/ensure") {
      try {
        await this.ensureConnection();
        return Response.json({ ok: true, ...this.status });
      } catch (error) {
        return Response.json({ ok: false, error: String(error?.message || error).slice(0, 300) }, { status: 503 });
      }
    }
    if (path === "/reset") {
      try {
        if (this.client) {
          try { await this.client.disconnect(); } catch (error) {
            console.error("Legacy Telegram disconnect failed:", String(error?.message || error).slice(0, 200));
          }
        }
        this.client = null;
        await this.ctx.storage.deleteAlarm();
        await this.ctx.storage.deleteAll();
        this.userAccessHashes.clear();
        this.channelAccessHashes.clear();
        this.dialogRefreshPromise = null;
        this.updateChain = Promise.resolve();
        this.status = { connected: false, phase: "reset", legacyDataCleared: true };
        return Response.json({ ok: true, phase: "reset", legacyDataCleared: true });
      } catch (error) {
        console.error("Legacy Durable Object reset failed:", String(error?.message || error).slice(0, 300));
        return Response.json({ ok: false, error: "legacy_reset_failed" }, { status: 500 });
      }
    }
    if (path === "/migrate-legacy") {
      const alreadyDone = await this.ctx.storage.get("legacyInstancesReset");
      if (alreadyDone === true) return Response.json({ ok: true, alreadyDone: true });
      const names = ["personal-account", "personal-account-v2", "personal-account-v3"];
      const results = [];
      for (const name of names) {
        try {
          const legacy = this.env.TELEGRAM_USERBOT.getByName(name);
          const response = await legacy.fetch(new Request("https://userbot/reset", {
            method: "POST",
            headers: { authorization: "Bearer " + this.env.ADMIN_SECRET },
          }));
          const payload = await response.json().catch(() => ({}));
          results.push({ name, ok: response.ok, result: payload });
        } catch (error) {
          results.push({ name, ok: false, error: String(error?.message || error).slice(0, 200) });
        }
      }
      if (!results.every((item) => item.ok)) {
        return Response.json({ ok: false, results }, { status: 503 });
      }
      await this.ctx.storage.put("legacyInstancesReset", true);
      return Response.json({ ok: true, alreadyDone: false, results });
    }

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
      onUpdate: (update, goDiagnostics = {}) => {
        const extracted = newMessages(update);
        const updateType = String(update?._ || update?.constructorName || "unknown");
        const safeGoDiagnostics = {
          goType: String(goDiagnostics?.goType || "unknown").slice(0, 120),
          constructorId: String(goDiagnostics?.constructorId || "").slice(0, 20),
          updatesCount: Number.isSafeInteger(goDiagnostics?.updatesCount) ? goDiagnostics.updatesCount : 0,
          nestedUpdateTypes: Array.isArray(goDiagnostics?.nestedUpdateTypes) ? goDiagnostics.nestedUpdateTypes.slice(0, 20).map((v) => String(v).slice(0, 120)) : [],
          messageTypes: Array.isArray(goDiagnostics?.messageTypes) ? goDiagnostics.messageTypes.slice(0, 20).map((v) => String(v).slice(0, 120)) : [],
          messagePeerTypes: Array.isArray(goDiagnostics?.messagePeerTypes) ? goDiagnostics.messagePeerTypes.slice(0, 20).map((v) => String(v).slice(0, 120)) : [],
          messageOutFlags: Array.isArray(goDiagnostics?.messageOutFlags) ? goDiagnostics.messageOutFlags.slice(0, 20).map((v) => v === true) : [],
          messageTextLengths: Array.isArray(goDiagnostics?.messageTextLengths) ? goDiagnostics.messageTextLengths.slice(0, 20).map((v) => Number.isSafeInteger(v) ? v : -1) : [],
          messageMediaTypes: Array.isArray(goDiagnostics?.messageMediaTypes) ? goDiagnostics.messageMediaTypes.slice(0, 20).map((v) => String(v).slice(0, 120)) : [],
        };
        const eventCounts = { privateIncoming: 0, privateOutgoing: 0, group: 0, channel: 0, unknown: 0 };
        for (let i = 0; i < safeGoDiagnostics.messagePeerTypes.length; i++) {
          const peerType = safeGoDiagnostics.messagePeerTypes[i];
          const outgoing = safeGoDiagnostics.messageOutFlags[i] === true;
          if (peerType.includes("PeerUser")) eventCounts[outgoing ? "privateOutgoing" : "privateIncoming"]++;
          else if (peerType.includes("PeerChat")) eventCounts.group++;
          else if (peerType.includes("PeerChannel")) eventCounts.channel++;
          else eventCounts.unknown++;
        }
        const privateIncomingEvent = eventCounts.privateIncoming > 0;
        const privateUpdateTypes = safeGoDiagnostics.nestedUpdateTypes
          .filter((value) => /Update(New|Edit)/.test(value))
          .map((value) => value.slice(0, 120));
        const privateTypeCounts = { ...(this.status.privateIncomingUpdateTypeCounts || {}) };
        if (privateIncomingEvent) {
          for (const type of privateUpdateTypes) privateTypeCounts[type] = (privateTypeCounts[type] || 0) + 1;
        }
        console.log("Telegram update received:", { updateType, extractedMessages: extracted.length, ...safeGoDiagnostics, eventCounts });
        this.status = {
          ...this.status,
          privateIncomingUpdateEvents: (this.status.privateIncomingUpdateEvents || 0) + eventCounts.privateIncoming,
          privateOutgoingUpdateEvents: (this.status.privateOutgoingUpdateEvents || 0) + eventCounts.privateOutgoing,
          groupUpdateEvents: (this.status.groupUpdateEvents || 0) + eventCounts.group,
          channelUpdateEvents: (this.status.channelUpdateEvents || 0) + eventCounts.channel,
          unknownPeerUpdateEvents: (this.status.unknownPeerUpdateEvents || 0) + eventCounts.unknown,
          privateIncomingExtractedMessagesTotal: (this.status.privateIncomingExtractedMessagesTotal || 0) + (privateIncomingEvent ? extracted.length : 0),
          privateIncomingUpdateTypeCounts: privateTypeCounts,
          ...(privateIncomingEvent ? {
            lastPrivateIncomingAt: Date.now(),
            lastPrivateIncomingUpdateTypes: privateUpdateTypes,
            lastPrivateIncomingExtractedMessages: extracted.length,
            lastPrivateIncomingPeerTypes: safeGoDiagnostics.messagePeerTypes,
            lastPrivateIncomingOutFlags: safeGoDiagnostics.messageOutFlags,
            lastPrivateIncomingTextLengths: safeGoDiagnostics.messageTextLengths,
            lastPrivateIncomingMediaTypes: safeGoDiagnostics.messageMediaTypes,
          } : {}),
          lastUpdateAt: Date.now(),
          lastUpdateType: updateType,
          lastUpdateMessages: extracted.length,
          lastUpdateGoType: safeGoDiagnostics.goType,
          lastUpdateConstructorId: safeGoDiagnostics.constructorId,
          lastUpdateUpdatesCount: safeGoDiagnostics.updatesCount,
          lastUpdateNestedUpdateTypes: safeGoDiagnostics.nestedUpdateTypes,
          lastUpdateMessageTypes: safeGoDiagnostics.messageTypes,
          lastUpdateMessagePeerTypes: safeGoDiagnostics.messagePeerTypes,
          lastUpdateMessageOutFlags: safeGoDiagnostics.messageOutFlags,
          lastUpdateMessageTextLengths: safeGoDiagnostics.messageTextLengths,
          lastUpdateMessageMediaTypes: safeGoDiagnostics.messageMediaTypes,
          lastUpdatePrivateIncoming: eventCounts.privateIncoming,
          lastUpdatePrivateOutgoing: eventCounts.privateOutgoing,
          lastUpdateGroupMessages: eventCounts.group,
          lastUpdateChannelMessages: eventCounts.channel,
          lastUpdateUnknownPeerMessages: eventCounts.unknown,
        };
        const task = this.updateChain.then(() => this.handleUpdate(update, { ...safeGoDiagnostics, eventCounts, privateIncomingEvent }));
        this.updateChain = task.catch((error) => {
          console.error("Telegram update handler failed:", { updateType, error: String(error?.message || error).slice(0, 300) });
          this.status = { ...this.status, lastHandlerErrorAt: Date.now(), lastHandlerError: String(error?.message || error).slice(0, 300) };
        });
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
  }

  createRandomId() {
    const words = new Uint32Array(2);
    crypto.getRandomValues(words);
    words[0] &= 0x7fffffff;
    return ((BigInt(words[0]) << 32n) | BigInt(words[1])).toString();
  }

  async sendTestMessage() {
    if (!this.client || !this.status.connected) throw new Error("Telegram account is not connected.");
    if (typeof this.client.resolvePeer !== "function") {
      throw new Error("MTProto peer resolver is unavailable in the deployed WASM bridge.");
    }

    const sendResult = await this.client.sendMessageToUsername("@zero_d4y", "hello");
    const peer = sendResult?.peer || {};
    const diagnostics = {
      resolver: "MTGo Client.ResolvePeer + typed MessagesSendMessageRequest",
      peerType: sendResult?.peer_type || null,
      peerKeys: peer && typeof peer === "object" ? Object.keys(peer) : [],
      userId: text(peer?.user_id ?? peer?.userId) || null,
      hasAccessHash: peer?.access_hash != null || peer?.accessHash != null,
      accessHashType: typeof (peer?.access_hash ?? peer?.accessHash),
      rpcResultType: sendResult?.result?._ || sendResult?.result?.constructorName || null,
    };
    console.log("Telegram typed send completed:", diagnostics);
    return { sent: true, to: "@zero_d4y", message: "hello", targetUserId: diagnostics.userId, diagnostics };
  }

  async refreshDialogUsers() {
    if (!this.client) return;
    if (this.dialogRefreshPromise) return this.dialogRefreshPromise;
    this.dialogRefreshPromise = (async () => {
      let pagesFetched = 0;
      const seenCursors = new Set();
      let offsetDate = 0;
      let offsetId = 0;
      let offsetPeer = { _: "inputPeerEmpty" };
      try {
        // Fetch up to 20 pages (2,000 dialogs), advancing with Telegram's
        // required offset_date / offset_id / offset_peer cursor tuple.
        for (let page = 0; page < 20; page++) {
          const result = await this.client.invoke("messages.getDialogs", {
            offset_date: offsetDate,
            offset_id: offsetId,
            offset_peer: offsetPeer,
            limit: 100,
            hash: 0,
          });
          pagesFetched++;
          for (const user of collectUsers(result)) {
            const id = text(user.id ?? user.user_id ?? user.userId);
            const accessHash = text(user.access_hash ?? user.accessHash);
            if (id && accessHash) this.userAccessHashes.set(id, accessHash);
          }
          for (const channel of collectChannels(result)) {
            const id = text(channel.id ?? channel.channel_id ?? channel.channelId);
            const accessHash = text(channel.access_hash ?? channel.accessHash);
            if (id && accessHash) this.channelAccessHashes.set(id, accessHash);
          }
          const pageDialogs = Array.isArray(result?.dialogs) ? result.dialogs : [];
          if (pageDialogs.length < 100) break;
          const lastDialog = pageDialogs[pageDialogs.length - 1];
          const nextOffsetId = Number(lastDialog?.top_message ?? lastDialog?.topMessage);
          if (!Number.isSafeInteger(nextOffsetId) || nextOffsetId <= 0) break;
          const nextOffsetPeer = dialogPeerInput(lastDialog?.peer, this.userAccessHashes, this.channelAccessHashes);
          if (!nextOffsetPeer) break;
          const pageMessages = Array.isArray(result?.messages) ? result.messages : [];
          const topMessage = pageMessages.find((message) => Number(message?.id) === nextOffsetId);
          const nextOffsetDate = Number(topMessage?.date);
          if (!Number.isSafeInteger(nextOffsetDate) || nextOffsetDate <= 0) break;
          const cursor = [JSON.stringify(nextOffsetPeer), nextOffsetId, nextOffsetDate].join(":");
          if (seenCursors.has(cursor)) break;
          seenCursors.add(cursor);
          offsetPeer = nextOffsetPeer;
          offsetId = nextOffsetId;
          offsetDate = nextOffsetDate;
        }
      } catch (error) {
        console.warn("Could not fully preload Telegram dialog users:", error?.message || error);
      } finally {
        this.status = {
          ...this.status,
          dialogPagesFetched: pagesFetched,
          dialogUsersCached: this.userAccessHashes.size,
          dialogChannelsCached: this.channelAccessHashes.size,
          dialogRefreshAt: Date.now(),
        };
      }
    })();
    try {
      await this.dialogRefreshPromise;
    } finally {
      this.dialogRefreshPromise = null;
    }
  }

  async appendConversationMessage(userId, entry) {
    if (text(userId) !== AUTO_REPLY_ALLOWED_USER_ID) throw new Error("Conversation history is restricted to the approved private chat.");
    const key = "conversation-history:" + text(userId);
    const entries = await this.ctx.storage.get(key) || [];
    const messageKey = String(entry.id);
    if (entries.some((item) => String(item.id) === messageKey)) return { saved: false, count: entries.length };
    const next = [...entries, {
      id: messageKey,
      role: entry.role === "assistant" ? "assistant" : "user",
      content: String(entry.content || "").slice(0, 6000),
      timestamp: Number(entry.timestamp) || Date.now(),
    }].slice(-MAX_STORED_MESSAGES);
    await this.ctx.storage.put(key, next);
    return { saved: true, count: next.length };
  }

  async loadConversationHistory(userId, currentMessage, currentMessageId) {
    const fallback = [{ role: "user", content: String(currentMessage).slice(0, 1200) }];
    try {
      if (text(userId) !== AUTO_REPLY_ALLOWED_USER_ID) throw new Error("Conversation history access denied.");
      const stored = await this.ctx.storage.get("conversation-history:" + text(userId));
      const entries = Array.isArray(stored) ? stored : [];
      const currentKey = "telegram:" + String(currentMessageId);
      const withCurrent = entries.some((item) => String(item.id) === currentKey)
        ? entries
        : [...entries, { id: currentKey, role: "user", content: String(currentMessage), timestamp: Date.now() }];
      const history = withCurrent.slice(-40).map(({ role, content }) => ({ role, content }));
      this.status = {
        ...this.status,
        lastConversationHistoryAt: Date.now(),
        lastConversationHistorySource: "durable_object_storage",
        lastConversationHistoryCount: history.length,
        lastConversationHistoryCharacters: history.reduce((total, item) => total + item.content.length, 0),
      };
      console.log(JSON.stringify({
        event: "conversation_history_loaded",
        source: "durable_object_storage",
        historyMessagesSelected: history.length,
        historyCharactersSelected: history.reduce((total, item) => total + item.content.length, 0),
      }));
      return history.length ? history : fallback;
    } catch (error) {
      console.warn(JSON.stringify({ event: "conversation_history_load_failed", errorName: String(error?.name || "Error").slice(0, 60) }));
      return fallback;
    }
  }

  async handleUpdate(update, updateDiagnostics = {}) {
    if (!this.client) return;
    const messages = newMessages(update);
    let privateCandidates = 0;
    let repliesSent = 0;
    let repliesFailed = 0;
    const skipCounts = {
      outgoing: 0,
      serviceMessage: 0,
      emptyText: 0,
      missingSender: 0,
      missingOrNonPrivatePeer: 0,
      senderPeerMismatch: 0,
      senderNotAllowed: 0,
      missingAccessHash: 0,
      invalidMessageId: 0,
      duplicate: 0,
    };
    console.log("Telegram update processing:", { updateType: String(update?._ || update?.constructorName || "unknown"), extractedMessages: messages.length, privateIncomingEvent: updateDiagnostics.privateIncomingEvent === true });
    for (const user of collectUsers(update)) {
      const id = text(user.id ?? user.user_id ?? user.userId);
      const accessHash = text(user.access_hash ?? user.accessHash);
      if (id && accessHash) this.userAccessHashes.set(id, accessHash);
    }

    for (const message of messages) {
      if (message.out === true) { skipCounts.outgoing++; continue; }
      if (message._ === "messageService") { skipCounts.serviceMessage++; continue; }
      if (!message.message) { skipCounts.emptyText++; continue; }
      const fromId = senderId(message);
      if (!fromId) { skipCounts.missingSender++; continue; }
      const peer = message.peer_id ?? message.peerId;
      const peerUserId = text(peer?.user_id ?? peer?.userId);
      // Only one-to-one private messages are handled; groups and channels are ignored.
      if (!peerUserId) { skipCounts.missingOrNonPrivatePeer++; continue; }
      if (fromId !== peerUserId) { skipCounts.senderPeerMismatch++; continue; }
      // Hard allowlist: never resolve or reply to any other private account.
      if (fromId !== AUTO_REPLY_ALLOWED_USER_ID) { skipCounts.senderNotAllowed++; continue; }
      // Keep the most recent allowlisted private message available in authenticated /status diagnostics.
      this.status = {
        ...this.status,
        lastPrivateIncomingAt: Date.now(),
        lastPrivateIncomingText: String(message.message).replace(/[\\r\\n\\t]+/g, " ").slice(0, 1000),
      };
      privateCandidates++;
      // Always resolve the destination from the approved account's current
      // Telegram username, then verify it matches the peer ID on this incoming
      // message. Do not reuse a possibly stale access_hash from dialog storage.
      let accessHash = "";
      try {
        if (typeof this.client.resolvePeer !== "function") {
          throw new Error("MTProto username peer resolver is unavailable.");
        }
        const resolvedPeer = await this.client.resolvePeer("@zero_d4y");
        const resolvedUserId = text(resolvedPeer?.user_id ?? resolvedPeer?.userId);
        const resolvedAccessHash = text(resolvedPeer?.access_hash ?? resolvedPeer?.accessHash);
        if (resolvedUserId !== peerUserId || !resolvedAccessHash) {
          throw new Error("Resolved Telegram peer does not match the latest incoming private peer.");
        }
        accessHash = resolvedAccessHash;
        this.userAccessHashes.set(peerUserId, accessHash);
        this.status = {
          ...this.status,
          lastPeerResolveSucceeded: true,
          lastPeerResolvePeerType: String(resolvedPeer?._ || resolvedPeer?.constructorName || "InputPeerUser"),
          lastPeerResolveAt: Date.now(),
          peerResolveSuccessCount: (this.status.peerResolveSuccessCount || 0) + 1,
        };
      } catch (error) {
        skipCounts.missingAccessHash++;
        this.status = {
          ...this.status,
          lastPeerResolveSucceeded: false,
          lastPeerResolveAt: Date.now(),
          lastPeerResolveErrorName: String(error?.name || "Error").slice(0, 60),
          peerResolveFailureCount: (this.status.peerResolveFailureCount || 0) + 1,
        };
        console.warn("Could not resolve the latest incoming Telegram peer:", String(error?.message || error).slice(0, 200));
        continue;
      }
      const messageId = Number(message.id);
      if (!Number.isSafeInteger(messageId) || messageId <= 0) { skipCounts.invalidMessageId++; continue; }

      const key = "handled:" + fromId + ":" + messageId;
      if (await this.ctx.storage.get(key)) { skipCounts.duplicate++; continue; }
      await this.ctx.storage.put(key, { state: "processing", at: Date.now() });
      const sendAttemptAt = Date.now();
      this.status = { ...this.status, lastAutoReplyAttemptAt: sendAttemptAt, lastAutoReplyStage: "sendMessageToUser" };
      try {
        await this.appendConversationMessage(fromId, { id: "telegram:" + messageId, role: "user", content: message.message, timestamp: Number(message.date) > 0 ? Number(message.date) * 1000 : Date.now() });
        // Generate the AI response while preserving the 7-second minimum typing delay.
        const typingPeer = {
          _: "inputPeerUser",
          user_id: fromId,
          access_hash: accessHash,
        };
        const sendTypingAction = async () => {
          if (typeof this.client.setTyping !== "function") {
            throw new Error("Typed MTProto typing bridge is unavailable.");
          }
          await this.client.setTyping(fromId, accessHash);
          this.status = { ...this.status, lastTypingSucceededAt: Date.now(), typingSuccessCount: (this.status.typingSuccessCount || 0) + 1 };
        };
        try {
          await sendTypingAction();
        } catch (error) {
          const typingError = String(error?.message || error).slice(0, 200);
          this.status = { ...this.status, lastTypingErrorAt: Date.now(), lastTypingError: typingError };
          console.warn("Telegram typing indicator could not be started:", typingError);
        }
        let aiReplyReady = false;
        const historyPromise = this.loadConversationHistory(fromId, message.message, messageId);
        const aiReplyPromise = historyPromise.then((history) => generateAIReply(this.env, message.message, history)).then(
          (reply) => {
            aiReplyReady = true;
            return reply;
          },
          (error) => {
            aiReplyReady = true;
            throw error;
          },
        );
        const typingDeadline = Date.now() + 7000;
        while (!aiReplyReady || Date.now() < typingDeadline) {
          const remaining = typingDeadline - Date.now();
          if (remaining > 0) {
            await new Promise((resolve) => setTimeout(resolve, Math.min(4000, remaining)));
          } else if (!aiReplyReady) {
            await Promise.race([
              aiReplyPromise.then(() => undefined, () => undefined),
              new Promise((resolve) => setTimeout(resolve, 3500)),
            ]);
          }
          if (!aiReplyReady || Date.now() < typingDeadline) {
            try {
              await sendTypingAction();
            } catch (error) {
              const typingError = String(error?.message || error).slice(0, 200);
              this.status = { ...this.status, lastTypingErrorAt: Date.now(), lastTypingError: typingError };
              console.warn("Telegram typing indicator refresh failed:", typingError);
            }
          }
        }
        const answer = await aiReplyPromise;
        if (typeof this.client.sendMessageToUser !== "function") {
          throw new Error("Typed Telegram private-message sender is unavailable in the deployed WASM bridge.");
        }
        await this.client.sendMessageToUser(fromId, accessHash, answer.slice(0, 4000));
        await this.appendConversationMessage(fromId, { id: "reply:" + messageId, role: "assistant", content: answer.slice(0, 4000), timestamp: Date.now() });
        repliesSent++;
        this.status = { ...this.status, lastAutoReplySucceededAt: Date.now(), lastAutoReplyStage: "completed" };
        await this.ctx.storage.put(key, { state: "sent", at: Date.now() });
      } catch (error) {
        await this.ctx.storage.delete(key);
        repliesFailed++;
        const rawError = String(error?.message || error);
        const safeError = rawError
          .replace(/@[A-Za-z0-9_]{3,}/g, "@[redacted]")
          .replace(/\b\d{5,}\b/g, "[redacted-number]")
          .replace(/[A-Fa-f0-9]{24,}/g, "[redacted-token]")
          .replace(/(session|access_hash|api_hash|token|secret)\s*[:=]\s*\S+/gi, "$1=[redacted]")
          .slice(0, 240);
        const errorName = String(error?.name || "Error").slice(0, 60);
        const errorCode = String(error?.code || error?.error_code || "").slice(0, 60);
        const errorType = error === null ? "null" : Array.isArray(error) ? "array" : typeof error;
        this.status = {
          ...this.status,
          lastAutoReplyAttemptAt: sendAttemptAt,
          lastAutoReplyStage: "sendMessageToUser",
          autoReplyErrorCount: (this.status.autoReplyErrorCount || 0) + 1,
          lastAutoReplyErrorAt: Date.now(),
          lastAutoReplyErrorName: errorName,
          lastAutoReplyErrorType: errorType,
          lastAutoReplyErrorCode: errorCode || null,
          lastAutoReplyError: safeError,
        };
        console.error("Telegram auto-reply failed:", { name: errorName, type: errorType, code: errorCode || null, message: safeError });
      }
    }
    const privateIncomingEvent = updateDiagnostics.privateIncomingEvent === true;
    const previousSkipTotals = this.status.privateMessageSkipTotals || {};
    const privateMessageSkipTotals = { ...previousSkipTotals };
    if (privateIncomingEvent) {
      for (const [reason, count] of Object.entries(skipCounts)) {
        privateMessageSkipTotals[reason] = (privateMessageSkipTotals[reason] || 0) + count;
      }
    }
    const diagnostics = {
      lastProcessedAt: Date.now(),
      lastProcessedMessages: messages.length,
      privateCandidates,
      repliesSent,
      repliesFailed,
      privateCandidatesTotal: (this.status.privateCandidatesTotal || 0) + privateCandidates,
      repliesSentTotal: (this.status.repliesSentTotal || 0) + repliesSent,
      repliesFailedTotal: (this.status.repliesFailedTotal || 0) + repliesFailed,
      privateMessageSkipTotals,
      ...(privateIncomingEvent ? {
        lastPrivateProcessingAt: Date.now(),
        lastPrivateProcessingMessages: messages.length,
        lastPrivateProcessingCandidates: privateCandidates,
        lastPrivateProcessingRepliesSent: repliesSent,
        lastPrivateProcessingRepliesFailed: repliesFailed,
        lastPrivateProcessingSkipCounts: skipCounts,
        lastPrivateProcessingUpdateTypes: updateDiagnostics.nestedUpdateTypes || [],
      } : {}),
    };
    this.status = { ...this.status, ...diagnostics };
    console.log("Telegram update processing completed:", diagnostics);
  }

  async ensureConnection() {
    if (!this.client || !this.status.connected) {
      this.client = null;
      await this.start();
      return;
    }
    try {
      await this.client.invoke("updates.getState", {});
      this.status = { ...this.status, connected: true, phase: "connected", lastConnectionCheckAt: Date.now() };
    } catch (error) {
      this.status = { ...this.status, connected: false, phase: "reconnecting", lastConnectionCheckAt: Date.now(), lastConnectionCheckError: String(error?.message || error).slice(0, 200) };
      try { await this.client.disconnect(); } catch {}
      this.client = null;
      await this.start();
    }
  }


  async alarm() {
    try {
      await this.ensureConnection();
    } catch (error) {
      this.status = { ...this.status, connected: false, phase: "error", error: String(error?.message || error).slice(0, 300) };
      console.error("Telegram MTProto alarm reconnect failed:", error?.message || error);
    }
  }
}

export { loadMtgoRuntime };
