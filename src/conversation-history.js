const MAX_STORED_MESSAGES = 200;
const MAX_PROMPT_MESSAGES = 20;
const MAX_PROMPT_CHARACTERS = 6000;
const MAX_MESSAGE_CHARACTERS = 1200;

function normalizeMessage(value) {
  return String(value ?? "")
    .replace(/[\\t\\r\\n]+/g, " ")
    .replace(/\\s{2,}/g, " ")
    .trim()
    .slice(0, MAX_MESSAGE_CHARACTERS);
}

// Deterministic, privacy-preserving compaction: normalize whitespace, remove
// adjacent duplicate turns, retain the newest turns, and enforce a hard budget.
export function compressConversationHistory(history) {
  const source = Array.isArray(history) ? history : [];
  const originalCharacters = source.reduce((sum, item) => sum + String(item?.content || "").length, 0);
  const normalized = [];
  for (const item of source) {
    const content = normalizeMessage(item?.content);
    if (!content) continue;
    const role = item?.role === "assistant" ? "assistant" : "user";
    const previous = normalized[normalized.length - 1];
    if (previous && previous.role === role && previous.content === content) continue;
    normalized.push({ role, content });
  }

  const selected = normalized.slice(-MAX_PROMPT_MESSAGES);
  const bounded = [];
  let remaining = MAX_PROMPT_CHARACTERS;
  for (let i = selected.length - 1; i >= 0 && remaining > 0; i--) {
    const item = selected[i];
    const content = item.content.slice(-Math.min(MAX_MESSAGE_CHARACTERS, remaining));
    if (!content) continue;
    bounded.unshift({ role: item.role, content });
    remaining -= content.length;
  }
  const compactedCharacters = bounded.reduce((sum, item) => sum + item.content.length, 0);
  return {
    messages: bounded,
    originalCharacters,
    compactedCharacters,
    compressionRatio: originalCharacters ? Number((1 - compactedCharacters / originalCharacters).toFixed(3)) : 0,
  };
}

export { MAX_STORED_MESSAGES };
