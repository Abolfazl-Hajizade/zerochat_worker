/**
 * Transport-independent message gate for the MTProto update adapter.
 * Resolve @zero_d4y once at startup and pass its numeric Telegram user ID.
 */
export function createIncomingMessageHandler({ targetUserId, storage, reply }) {
  const target = String(targetUserId ?? "").trim();
  if (!/^\d+$/.test(target)) throw new TypeError("A resolved numeric TARGET_USER_ID is required.");
  if (!storage || typeof storage.get !== "function" || typeof storage.put !== "function") {
    throw new TypeError("Durable storage with get() and put() is required.");
  }
  if (typeof reply !== "function") throw new TypeError("reply must be a function.");

  return async function handle(update) {
    // Telegram updates may contain a nested message object; plain messages
    // also have a string-valued .message field, so do not unwrap that string.
    const message = update?.message && typeof update.message === "object"
      ? update.message
      : update;
    const rawSender = message?.senderId ?? message?.fromId?.userId ?? message?.from?.id;
    const senderId = rawSender && typeof rawSender === "object"
      ? rawSender.userId ?? rawSender.id
      : rawSender;
    const chatId = message?.chatId ?? message?.peerId?.channelId ??
      message?.peerId?.chatId ?? message?.peerId?.userId;
    const messageId = message?.id ?? message?.messageId;

    if (message?.out === true || message?.isOutgoing === true) return { ignored: "outgoing" };
    if (message?.service === true || message?.isService === true) return { ignored: "service" };
    if (senderId == null || String(senderId) !== target) return { ignored: "sender" };
    if (chatId == null || messageId == null) return { ignored: "incomplete" };

    const key = `telegram:handled:${String(chatId)}:${String(messageId)}`;
    if (await storage.get(key)) return { ignored: "duplicate" };

    const text = typeof message.message === "string" ? message.message : message.text;
    if (typeof text !== "string" || !text.trim()) return { ignored: "empty" };

    // Mark before replying: at-most-once semantics avoid duplicate responses
    // if Telegram redelivers an update after a transient failure.
    await storage.put(key, { handledAt: Date.now() });
    await reply({ chatId: String(chatId), messageId, text });
    return { replied: true };
  };
}
