import test from "node:test";
import assert from "node:assert/strict";
import { compressConversationHistory } from "../src/conversation-history.js";

test("compresses whitespace and drops adjacent duplicate turns", () => {
  const result = compressConversationHistory([
    { role: "user", content: "  hello\n   there " },
    { role: "user", content: "hello there" },
    { role: "assistant", content: " hi   " },
  ]);
  assert.deepEqual(result.messages, [
    { role: "user", content: "hello there" },
    { role: "assistant", content: "hi" },
  ]);
  assert.ok(result.compactedCharacters < result.originalCharacters);
});

test("keeps only the newest 20 messages", () => {
  const result = compressConversationHistory(Array.from({ length: 30 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    content: String(i).padEnd(20, "x"),
  })));
  assert.equal(result.messages.length, 20);
  assert.ok(result.messages.at(-1).content.startsWith("29"));
});

test("enforces the 6000-character prompt budget", () => {
  const result = compressConversationHistory(Array.from({ length: 30 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    content: String(i).padEnd(1500, "x"),
  })));
  assert.ok(result.compactedCharacters <= 6000);
  assert.ok(result.messages.at(-1).content.startsWith("29"));
});

test("returns empty output for invalid history", () => {
  assert.deepEqual(compressConversationHistory(null).messages, []);
});
