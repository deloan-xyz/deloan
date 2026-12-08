// node --test web/test/fmt.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseUnits, parseAmount, clock, when, esc } from "../js/fmt.js";

test("parseAmount reads digits and one dot", () => {
  assert.deepEqual(parseAmount("1.5", 6), { value: 1_500_000n });
  assert.deepEqual(parseAmount(" 2 ", 6), { value: 2_000_000n });
  assert.deepEqual(parseAmount(".5", 6), { value: 500_000n });
  assert.deepEqual(parseAmount("5.", 6), { value: 5_000_000n });
  assert.deepEqual(parseAmount("0.000001", 6), { value: 1n });
  assert.deepEqual(parseAmount("1500", 6), { value: 1_500_000_000n });
});

test("a comma is refused, not guessed at", () => {
  for (const s of ["1,5", "1,500", "1,500.25", ",5"]) {
    assert.match(parseAmount(s, 6).error, /Use a dot for decimals and no thousands separators/, s);
    assert.equal(parseUnits(s, 6), null, s);
  }
});

test("too many decimals, and text that is no amount", () => {
  assert.deepEqual(parseAmount("1.1234567", 6), { error: "At most 6 decimals." });
  assert.deepEqual(parseAmount("0.1", 0), { error: "At most 0 decimals." });
  for (const s of ["abc", "1.2.3", "-1", "1e6", ".", "", " "]) assert.deepEqual(parseAmount(s, 6), { error: "Enter a valid amount." }, s);
});

test("clock and esc", () => {
  assert.equal(clock(0), "00:00:00 UTC");
  assert.equal(clock(Date.UTC(2026, 11, 18, 1, 2, 3)), "01:02:03 UTC");
  assert.equal(esc(`<b a="1" b='2'>&`), "&lt;b a=&quot;1&quot; b=&#39;2&#39;&gt;&amp;");
  assert.equal(esc(5), "5");
});

test("when: a date in UTC, or n/a for a time no date can show (it must not stop a page rendering)", () => {
  assert.equal(when(1_796_652_000), "2026-12-07 14:00 UTC");
  assert.equal(when("1796652000"), "2026-12-07 14:00 UTC");
  for (const t of [NaN, "soon", 9e15, Infinity, undefined]) assert.equal(when(t), "n/a", String(t));
});
