function text(value) {
  return value == null ? "" : String(value);
}

function senderId(message) {
  const from = message?.from_id ?? message?.fromId ?? message?.from;
  if (typeof from === "number" || typeof from === "string") return text(from);
  return text(from?.user_id ?? from?.userId ?? from?.id);
}

function peerUserId(message) {
  const peer = message?.peer_id ?? message?.peerId;
  if (!peer || typeof peer !== "object") return "";
  const type = String(peer._ || peer.constructorName || "").toLowerCase();
  if (type && type !== "peeruser" && type !== "inputpeeruser") return "!non-private-peer";
  return text(peer.user_id ?? peer.userId);
}

// messages.getHistory is already scoped to inputPeerUser(userId). Some MTProto
// decoders omit peer_id on individual Message objects, so absence is not a
// reason to discard a message. If peer_id is present, however, it must match.
export function mapPrivateConversationHistory(items, userId, currentMessage, currentMessageId) {
  const targetId = text(userId);
  const mapped = [];
  const seenIds = new Set();

  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item.message !== "string" || !item.message.trim()) continue;
    const peerId = peerUserId(item);
    if (peerId === "!non-private-peer" || (peerId && peerId !== targetId)) continue;

    const outgoing = item.out === true;
    if (!outgoing && senderId(item) !== targetId) continue;

    const id = Number(item.id) || 0;
    if (id > 0 && seenIds.has(id)) continue;
    if (id > 0) seenIds.add(id);
    mapped.push({
      id,
      role: outgoing ? "assistant" : "user",
      content: item.message.trim().slice(0, 1500),
    });
  }

  mapped.sort((a, b) => a.id - b.id);
  const currentId = Number(currentMessageId) || 0;
  const includesCurrentMessage = Boolean(currentId && mapped.some((item) => item.id === currentId));
  if (!includesCurrentMessage) {
    mapped.push({
      id: currentId || Number.MAX_SAFE_INTEGER,
      role: "user",
      content: String(currentMessage).slice(0, 1500),
    });
  }

  const bounded = [];
  let chars = 0;
  for (let i = mapped.length - 1; i >= 0 && bounded.length < 10; i--) {
    const item = mapped[i];
    if (chars + item.content.length > 7000) continue;
    bounded.unshift({ role: item.role, content: item.content });
    chars += item.content.length;
  }
  const fallback = [{ role: "user", content: String(currentMessage).slice(0, 1500) }];
  return {
    history: bounded.length ? bounded : fallback,
    textMessagesForPrivateChat: mapped.length,
    includesCurrentMessage,
  };
}
