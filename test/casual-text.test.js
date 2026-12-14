import test from "node:test";
import assert from "node:assert/strict";
import { filterCasualPunctuation } from "../src/casual-text.js";

test("removes formal commas periods colons semicolons and parentheses", () => {
  assert.equal(
    filterCasualPunctuation("سلام، خوبی؟ من خوبم. (امروز) ساعت ۵:۳۰؛ عالیه۔"),
    "سلام خوبی؟ من خوبم امروز ساعت ۵ ۳۰ عالیه",
  );
});

test("normalizes whitespace created by punctuation removal", () => {
  assert.equal(filterCasualPunctuation("سلام ,  خوبی :"), "سلام خوبی");
});

test("preserves natural question and exclamation marks", () => {
  assert.equal(filterCasualPunctuation("واقعاً؟ عالیه!"), "واقعاً؟ عالیه!");
});

test("handles empty and non-string values", () => {
  assert.equal(filterCasualPunctuation(""), "");
  assert.equal(filterCasualPunctuation(null), "");
});
