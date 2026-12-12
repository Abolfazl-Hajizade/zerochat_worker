import test from "node:test";
import assert from "node:assert/strict";
import { createIncomingMessageHandler } from "../src/handler.js";

function fixture() {
  const values = new Map();
  const replies = [];
  const handler = createIncomingMessageHandler({
    targetUserId: "123456789",
    storage: {
      get: async (key) => values.get(key),
      put: async (key, value) => values.set(key, value),
    },
    reply: async (payload) => replies.push(payload),
  });
  return { handler, replies };
}

test("replies only to the resolved target user", async () => {
  const { handler, replies } = fixture();
  assert.deepEqual(await handler({ id: 8, chatId: 99, senderId: 123456789, message: "hello" }), { replied: true });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].text, "hello");
});

test("ignores every other sender", async () => {
  const { handler, replies } = fixture();
  assert.deepEqual(await handler({ id: 9, chatId: 99, senderId: 555, message: "not target" }), { ignored: "sender" });
  assert.equal(replies.length, 0);
});

test("ignores outgoing and service updates", async () => {
  const { handler, replies } = fixture();
  assert.deepEqual(await handler({ id: 1, chatId: 99, senderId: 123456789, out: true, message: "self" }), { ignored: "outgoing" });
  assert.deepEqual(await handler({ id: 2, chatId: 99, senderId: 123456789, service: true }), { ignored: "service" });
  assert.equal(replies.length, 0);
});

test("deduplicates redelivered updates", async () => {
  const { handler, replies } = fixture();
  const update = { id: 10, chatId: 99, senderId: 123456789, message: "once" };
  assert.deepEqual(await handler(update), { replied: true });
  assert.deepEqual(await handler(update), { ignored: "duplicate" });
  assert.equal(replies.length, 1);
});

test("requires a numeric resolved Telegram user ID", () => {
  assert.throws(() => createIncomingMessageHandler({
    targetUserId: "@zero_d4y",
    storage: { get: async () => null, put: async () => {} },
    reply: async () => {},
  }), /numeric TARGET_USER_ID/);
});
