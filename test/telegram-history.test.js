import test from "node:test";
import assert from "node:assert/strict";
import { mapPrivateConversationHistory } from "../src/telegram-history.js";

test("keeps scoped private messages when decoder omits peer_id", () => {
  const result = mapPrivateConversationHistory([
    { id: 10, message: "old incoming", from_id: { _: "peerUser", user_id: 42 }, out: false },
    { id: 11, message: "my reply", out: true },
    { id: 12, message: "latest incoming", from_id: { _: "peerUser", user_id: 42 }, out: false },
  ], "42", "latest incoming", 12);
  assert.deepEqual(result.history, [
    { role: "user", content: "old incoming" },
    { role: "assistant", content: "my reply" },
    { role: "user", content: "latest incoming" },
  ]);
  assert.equal(result.includesCurrentMessage, true);
});

test("rejects explicitly mismatched peers and non-private peers", () => {
  const result = mapPrivateConversationHistory([
    { id: 1, message: "wrong peer", out: true, peer_id: { _: "peerUser", user_id: 99 } },
    { id: 2, message: "group", out: true, peer_id: { _: "peerChat", chat_id: 7 } },
    { id: 3, message: "valid", from_id: { _: "peerUser", user_id: 42 }, peer_id: { _: "peerUser", user_id: 42 } },
  ], "42", "current", 4);
  assert.deepEqual(result.history, [
    { role: "user", content: "valid" },
    { role: "user", content: "current" },
  ]);
});

test("deduplicates message IDs and appends the current message only once", () => {
  const result = mapPrivateConversationHistory([
    { id: 5, message: "hello", from_id: { user_id: 42 } },
    { id: 5, message: "duplicate", from_id: { user_id: 42 } },
  ], "42", "hello", 5);
  assert.deepEqual(result.history, [{ role: "user", content: "hello" }]);
  assert.equal(result.includesCurrentMessage, true);
});

test("bounds history to ten messages and 7000 characters", () => {
  const items = Array.from({ length: 14 }, (_, index) => ({
    id: index + 1,
    message: "m".repeat(900),
    from_id: { user_id: 42 },
  }));
  const result = mapPrivateConversationHistory(items, "42", "current", 15);
  assert.ok(result.history.length <= 10);
  assert.ok(result.history.reduce((sum, item) => sum + item.content.length, 0) <= 7000);
  assert.equal(result.history.at(-1).content, "current");
});
