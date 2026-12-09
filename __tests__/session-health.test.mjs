// Session health classifier (analytics/session-health.mjs). Synthetic fixtures only.
import test from "node:test";
import assert from "node:assert/strict";
import * as H from "../analytics/session-health.mjs";
import { cascade } from "../analytics/cascade.mjs";

const turn = (input, output, cacheCreate, cacheRead) => ({ input, output, cacheCreate, cacheRead });

test("STATES is a single frozen map with stable keys", () => {
  assert.deepEqual(Object.keys(H.STATES), ["steady", "wandering", "stuck"]);
  assert.ok(Object.isFrozen(H.STATES));
  assert.deepEqual(Object.values(H.STATES), ["flow", "wander", "thrash"]);
});

test("steady turn: good cache, real output", () => {
  assert.equal(H.classifyTurn(turn(100, 800, 50, 5000)), "steady");
});

test("wandering turn: heavy fresh context per output token", () => {
  assert.equal(H.classifyTurn(turn(5000, 100, 0, 20000)), "wandering");
});

test("wandering turn: cache hit collapses after the first turn, not on the first", () => {
  const t = turn(900, 800, 0, 100); // hit 0.1, fresh/out ~1.1
  assert.equal(H.classifyTurn(t), "wandering");
  assert.equal(H.classifyTurn(t, { isFirst: true }), "steady");
});

test("stuck turn: tiny output on a heavy context", () => {
  assert.equal(H.classifyTurn(turn(200, 40, 0, 50000)), "stuck");
});

test("cache-hit rate formula and zero denominator", () => {
  assert.equal(H.cacheHitRate(turn(100, 0, 0, 300)), 0.75);
  assert.equal(H.cacheHitRate(turn(0, 5, 9, 0)), null);
});

test("bloat ratio: mean context growth per turn", () => {
  const turns = [turn(100, 1, 0, 0), turn(100, 1, 0, 100), turn(100, 1, 0, 200)];
  assert.equal(H.bloatRatio(turns), 1); // (300-100)/(100*2)
  assert.equal(H.bloatRatio([turn(1, 1, 0, 0)]), null);
  assert.equal(H.bloatRatio([turn(0, 1, 0, 0), turn(5, 1, 0, 0)]), null);
});

test("missing cache fields and junk values are treated as zero", () => {
  assert.equal(H.classifyTurn({ input: 10, output: 500 }, { isFirst: true }), "steady");
  assert.equal(H.cacheHitRate({ input: 10 }), 0);
  assert.doesNotThrow(() => H.sessionHealth({ session: 1, turns: [{}, { input: NaN, output: -5 }] }));
});

test("single-turn and empty sessions", () => {
  const h = H.sessionHealth({ session: 7, turns: [turn(10, 500, 0, 0)] });
  assert.equal(h.turns, 1);
  assert.equal(h.bloatRatio, null);
  assert.equal(h.yield, null);
  assert.deepEqual(h.states, { steady: 1, wandering: 0, stuck: 0 });
  assert.equal(H.sessionHealth({ session: 8, turns: [] }).turns, 0);
  assert.deepEqual(H.sessionsHealth(undefined), []);
});

test("zero input: yield delta is null, not a crash", () => {
  const turns = Array.from({ length: 6 }, () => turn(0, 100, 0, 1000));
  assert.equal(H.sessionHealth({ turns }).yield, null);
});

test("yield delta comes from cascade() on first vs last window", () => {
  const w = H.YIELD_WINDOW_TURNS;
  const early = turn(100, 500, 0, 1000);
  const late = turn(400, 100, 0, 1000);
  const turns = [turn(9999, 1, 0, 0), ...Array(w).fill(early), turn(1, 1, 0, 0), ...Array(w).fill(late)];
  const sum = (t) => ({ input: t.input * w, output: t.output * w, cacheCreate: 0, cacheRead: t.cacheRead * w });
  const first = cascade(sum(early)).yield;
  const last = cascade(sum(late)).yield;
  const y = H.yieldDelta(turns);
  assert.equal(y.first, first);
  assert.equal(y.last, last);
  assert.equal(y.delta, last - first);
  assert.equal(H.yieldDelta(turns.slice(0, 2 * w)), null); // needs 2w+1 turns
  // a wild first turn does not move the delta
  const alt = [turn(1, 1, 0, 0), ...turns.slice(1)];
  assert.equal(H.yieldDelta(alt).delta, y.delta);
});

test("sessionHealth counts states across a mixed session", () => {
  const turns = [
    turn(100, 800, 50, 5000),   // steady (first)
    turn(100, 800, 50, 6000),   // steady
    turn(5000, 100, 0, 20000), // wandering
    turn(200, 40, 0, 50000),    // stuck
  ];
  const h = H.sessionHealth({ session: 1, turns });
  assert.deepEqual(h.states, { steady: 2, wandering: 1, stuck: 1 });
  assert.ok(h.cacheHitRate > 0.9);
});

test("null and non-array inputs do not throw", () => {
  assert.doesNotThrow(() => H.sessionHealth({ session: 1, turns: [null, undefined, turn(5, 5, 0, 0)] }));
  assert.doesNotThrow(() => H.classifyTurn(null));
  assert.equal(H.cacheHitRate(null), null);
  assert.equal(H.sessionHealth({ session: 2, turns: "nope" }).turns, 0);
  assert.equal(H.sessionHealth(null).turns, 0);
  assert.equal(H.bloatRatio(null), null);
});

test("yieldDelta guards a bad windowSize", async () => {
  const { yieldDelta } = await import("../analytics/session-health.mjs");
  const turns = Array.from({ length: 9 }, () => ({ input: 100, output: 100, cacheCreate: 10, cacheRead: 1000 }));
  for (const w of [0, -1, 2.5, "3", NaN]) assert.equal(yieldDelta(turns, w), null);
  assert.equal(yieldDelta(turns, 20), null);
});
