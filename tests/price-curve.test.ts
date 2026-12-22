import { describe, expect, it } from "vitest";
import type { Side } from "../src/engine/types.js";
import {
  type CurveLevel,
  type PriceCurve,
  buildCurve,
  priceForSize,
} from "../src/markets/price-curve.js";
import { seededRandom } from "./quote-plan-helpers.js";

const curveOf = (bids: CurveLevel[], asks: CurveLevel[], referencePrice: bigint | null = 100n) =>
  ({
    market: "NSOL-PERP",
    sequence: 1,
    referencePrice,
    asOfMs: 0,
    bids,
    asks,
    reason: null,
  }) satisfies PriceCurve;

/** A random curve with small whole numbers, so that a walk can take one unit at a time. */
const randomCurve = (random: () => number): PriceCurve => {
  const levels = (start: number, direction: 1 | -1): CurveLevel[] => {
    let price = start;
    return Array.from({ length: Math.floor(random() * 5) }, () => {
      const level = { price: BigInt(price), size: BigInt(1 + Math.floor(random() * 9)) };
      price += direction * (1 + Math.floor(random() * 3));
      return level;
    });
  };
  return curveOf(levels(99, -1), levels(101, 1), BigInt(95 + Math.floor(random() * 10)));
};

/** The walk done one unit of size at a time, kept apart from the code under test. */
const unitWalk = (curve: PriceCurve, side: Side, size: bigint) => {
  const units: bigint[] = [];
  for (const level of side === "buy" ? curve.asks : curve.bids) {
    for (let unit = 0n; unit < level.size; unit += 1n) units.push(level.price);
  }
  const taken = units.slice(0, Number(size > 0n ? size : 0n));
  return {
    filled: BigInt(taken.length),
    total: taken.reduce((sum, price) => sum + price, 0n),
    last: taken.at(-1) ?? null,
  };
};

describe("priceForSize", () => {
  it("matches a unit by unit walk of random curves, rounding against the user", () => {
    const random = seededRandom(7);
    for (let round = 0; round < 400; round += 1) {
      const curve = randomCurve(random);
      for (const side of ["buy", "sell"] as const) {
        const size = BigInt(Math.floor(random() * 60));
        const result = priceForSize(curve, side, size);
        const walk = unitWalk(curve, side, size);
        expect(result.filledSize).toBe(walk.filled);
        expect(result.fullyFills).toBe(size > 0n && walk.filled === size);
        if (walk.filled === 0n) {
          expect(result.averagePrice).toBeNull();
          expect(result.worstPrice).toBeNull();
          expect(result.slippageBps).toBeNull();
          continue;
        }
        const average = result.averagePrice!;
        if (side === "buy") {
          // At least the true average, and less than one unit above it.
          expect(average * walk.filled).toBeGreaterThanOrEqual(walk.total);
          expect((average - 1n) * walk.filled).toBeLessThan(walk.total);
        } else {
          expect(average * walk.filled).toBeLessThanOrEqual(walk.total);
          expect((average + 1n) * walk.filled).toBeGreaterThan(walk.total);
        }
        expect(result.worstPrice).toBe(walk.last);
      }
    }
  });

  it("never gives a larger size a better average price", () => {
    const random = seededRandom(11);
    for (let round = 0; round < 300; round += 1) {
      const curve = randomCurve(random);
      for (const side of ["buy", "sell"] as const) {
        let before: bigint | null = null;
        for (let size = 1n; size <= 60n; size += 1n) {
          const average = priceForSize(curve, side, size).averagePrice;
          if (average === null) continue;
          if (before !== null) {
            expect(side === "buy" ? average >= before : average <= before).toBe(true);
          }
          before = average;
        }
      }
    }
  });

  it("reports a partial fill with the depth that exists when the size is larger", () => {
    const curve = curveOf(
      [],
      [
        { price: 101n, size: 3n },
        { price: 103n, size: 2n },
      ],
    );
    const result = priceForSize(curve, "buy", 9n);
    expect(result.filledSize).toBe(5n);
    expect(result.fullyFills).toBe(false);
    expect(result.worstPrice).toBe(103n);
    // (101 * 3 + 103 * 2) / 5 = 101.8, rounded up for a buyer.
    expect(result.averagePrice).toBe(102n);
  });

  it("rounds a seller's average down and states slippage against the reference price, rounded up", () => {
    const curve = curveOf(
      [
        { price: 99n, size: 1n },
        { price: 98n, size: 1n },
      ],
      [],
      100_000n,
    );
    const result = priceForSize(curve, "sell", 2n);
    // (99 + 98) / 2 = 98.5, rounded down.
    expect(result.averagePrice).toBe(98n);
    // (100000 - 98) * 10000 / 100000 = 9990.2, rounded up.
    expect(result.slippageBps).toBe(9_991n);
  });

  it("fills nothing on an empty side, for a size of zero, and has no slippage without a reference", () => {
    const empty = curveOf([], []);
    expect(priceForSize(empty, "buy", 5n)).toEqual({
      averagePrice: null,
      filledSize: 0n,
      fullyFills: false,
      worstPrice: null,
      slippageBps: null,
    });
    const one = curveOf([], [{ price: 101n, size: 3n }], null);
    expect(priceForSize(one, "buy", 0n).filledSize).toBe(0n);
    const result = priceForSize(one, "buy", 3n);
    expect(result.fullyFills).toBe(true);
    expect(result.slippageBps).toBeNull();
  });
});

describe("buildCurve", () => {
  const input = {
    market: "NSOL-PERP",
    sequence: 4,
    referencePrice: 100n,
    asOfMs: 5,
    headroom: null,
    reason: null,
  } as const;

  it("orders each side from best outward and adds orders at one price together", () => {
    const curve = buildCurve({
      ...input,
      resting: [
        { side: "buy", price: 98n, size: 2n },
        { side: "buy", price: 99n, size: 1n },
        { side: "buy", price: 99n, size: 3n },
        { side: "sell", price: 103n, size: 1n },
        { side: "sell", price: 101n, size: 2n },
      ],
    });
    expect(curve.bids).toEqual([
      { price: 99n, size: 4n },
      { price: 98n, size: 2n },
    ]);
    expect(curve.asks).toEqual([
      { price: 101n, size: 2n },
      { price: 103n, size: 1n },
    ]);
  });

  it("cuts sizes to the headroom from the best level outward and drops what does not fit", () => {
    const curve = buildCurve({
      ...input,
      headroom: { buy: 5n, sell: 0n },
      resting: [
        { side: "buy", price: 99n, size: 4n },
        { side: "buy", price: 98n, size: 4n },
        { side: "buy", price: 97n, size: 4n },
        { side: "sell", price: 101n, size: 4n },
      ],
    });
    expect(curve.bids).toEqual([
      { price: 99n, size: 4n },
      { price: 98n, size: 1n },
    ]);
    expect(curve.asks).toEqual([]);
  });

  it("has no levels while there is a reason, whatever rests", () => {
    const curve = buildCurve({
      ...input,
      reason: "paused",
      resting: [{ side: "buy", price: 99n, size: 4n }],
    });
    expect(curve.bids).toEqual([]);
    expect(curve.asks).toEqual([]);
    expect(curve.reason).toBe("paused");
  });
});
