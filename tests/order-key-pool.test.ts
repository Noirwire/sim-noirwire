import { OrderKeyManager, OrderKeysRecovering, REUSE_COOLDOWN_MS } from "@noirwire/orderbook";
import { describe, expect, it } from "vitest";
import { readKeyCheckpoints } from "../src/rollup/program.js";

const SEED = Uint8Array.from(Array(32).fill(7));
const REFRESH_MS = 5_000;
const REFRESHES = 400;

/** One quote refresh: every slot signs one swap, which then lands. */
const refresh = (keys: OrderKeyManager, used: Map<number, number>, now: number): void => {
  for (let slot = 0; slot < 4; slot += 1) {
    const use = keys.take();
    const last = used.get(use.replacementIndex);
    if (last !== undefined) expect(now - last).toBeGreaterThanOrEqual(REUSE_COOLDOWN_MS);
    used.set(use.replacementIndex, now);
    keys.confirm(use);
  }
};

describe("the maker's order keys settle on a pool", () => {
  it("keeps the number of distinct keys bounded, and reuses none inside the cooldown", () => {
    let now = 1_000_000;
    const keys = OrderKeyManager.fresh(SEED, { nowMs: () => now });
    const used = new Map<number, number>();
    for (let at = 0; at < REFRESHES; at += 1) {
      refresh(keys, used, now);
      now += REFRESH_MS;
    }
    const cooldownRefreshes = Math.ceil(REUSE_COOLDOWN_MS / REFRESH_MS);
    const bound = 4 + 4 * (cooldownRefreshes + 1);
    expect(keys.checkpoint.nextIndex).toBeLessThanOrEqual(bound);
    expect(keys.checkpoint.nextIndex).toBeLessThan(REFRESHES);
  });

  it("keeps settling after a restart that restores the saved checkpoint", () => {
    let now = 1_000_000;
    const first = OrderKeyManager.fresh(SEED, { nowMs: () => now });
    const used = new Map<number, number>();
    for (let at = 0; at < 60; at += 1) {
      refresh(first, used, now);
      now += REFRESH_MS;
    }
    const saved = readKeyCheckpoints({ maker: JSON.parse(JSON.stringify(first.checkpoint)) });
    expect(saved.maker?.cooling?.length).toBeGreaterThan(0);

    const view = { orderKeys: first.publicKeys };
    const second = OrderKeyManager.restore(SEED, view, saved.maker!, undefined, {
      nowMs: () => now,
    });
    const before = second.checkpoint.nextIndex;
    for (let at = 0; at < 200; at += 1) {
      refresh(second, used, now);
      now += REFRESH_MS;
    }
    const cooldownRefreshes = Math.ceil(REUSE_COOLDOWN_MS / REFRESH_MS);
    expect(second.checkpoint.nextIndex).toBeLessThanOrEqual(before + 4 * (cooldownRefreshes + 1));
  });

  it("recovers from a checkpoint that no longer fits: take refuses for one cooldown, then works", () => {
    let now = 1_000_000;
    const live = OrderKeyManager.fresh(SEED, { nowMs: () => now });
    const view = { orderKeys: live.publicKeys };
    const stale = { indices: [0, 1, 2, 5], nextIndex: 6 };
    const keys = OrderKeyManager.restore(SEED, view, stale, undefined, { nowMs: () => now });

    expect(keys.recovering).toBe(true);
    expect(() => keys.take()).toThrow(OrderKeysRecovering);
    const saved = readKeyCheckpoints({ maker: keys.checkpoint });
    expect(saved.maker?.recoveringUntil).toBe(now + REUSE_COOLDOWN_MS);

    now += REUSE_COOLDOWN_MS;
    expect(keys.recovering).toBe(false);
    expect(() => keys.take()).not.toThrow();
  });

  it("drops a saved checkpoint that is malformed", () => {
    expect(readKeyCheckpoints({ bad: { indices: "no" }, none: null })).toEqual({});
    expect(readKeyCheckpoints(undefined)).toEqual({});
  });
});
