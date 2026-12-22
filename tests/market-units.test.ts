import { describe, expect, it } from "vitest";
import { SeededRandom } from "../src/bots/rng.js";
import { SCALE } from "../src/engine/money.js";
import {
  marketUnits,
  toChainPrice,
  toChainSize,
  toSimPrice,
  toSimSize,
} from "../src/rollup/units.js";

/** The conversion as it was while a lot finer than six decimals was refused. */
const refusedBefore = (baseLot: bigint, baseDecimals: number) => {
  const atomsPerUnit = 10n ** BigInt(baseDecimals);
  if (baseLot <= 0n || atomsPerUnit % baseLot !== 0n) return null;
  const lotsPerUnit = atomsPerUnit / baseLot;
  if (SCALE % lotsPerUnit !== 0n) return null;
  const sizePerLot = SCALE / lotsPerUnit;
  return {
    toSimPrice: (price: bigint) => price * lotsPerUnit,
    toSimSize: (lots: bigint) => lots * sizePerLot,
    toChainPrice: (price: bigint) => (price % lotsPerUnit === 0n ? price / lotsPerUnit : null),
    toChainSize: (size: bigint) => (size % sizePerLot === 0n ? size / sizePerLot : null),
  };
};

describe("units for a lot of the SOL market", () => {
  const sol = marketUnits(1_000_000n, 9);

  it("keeps the numbers it always gave", () => {
    expect(toSimPrice(sol, 150_000n)).toBe(150_000_000n);
    expect(toChainPrice(sol, 150_000_000n)).toBe(150_000n);
    expect(toSimSize(sol, 7n)).toBe(7_000n);
    expect(toChainSize(sol, 5_000n)).toBe(5n);
    expect(toChainSize(sol, 5_500n)).toBeNull();
  });

  it("agrees with the conversion it replaces on every input that one accepted", () => {
    const random = new SeededRandom(20_261_223);
    let compared = 0;
    for (let round = 0; round < 4_000; round += 1) {
      const decimals = random.nextInt(0, 12);
      const baseLot = 10n ** BigInt(random.nextInt(0, decimals)) * BigInt(random.pick([1, 2, 5]));
      const before = refusedBefore(baseLot, decimals);
      if (!before) {
        if (10n ** BigInt(decimals) % baseLot !== 0n) {
          expect(() => marketUnits(baseLot, decimals)).toThrow("does not divide");
        }
        continue;
      }
      compared += 1;
      const units = marketUnits(baseLot, decimals);
      const value = BigInt(random.nextInt(-1_000_000, 1_000_000)) * BigInt(random.nextInt(1, 999));
      expect(toSimPrice(units, value)).toBe(before.toSimPrice(value));
      expect(toSimSize(units, value)).toBe(before.toSimSize(value));
      expect(toChainPrice(units, value)).toBe(before.toChainPrice(value));
      expect(toChainSize(units, value)).toBe(before.toChainSize(value));
    }
    expect(compared).toBeGreaterThan(500);
  });
});

describe("units for a lot finer than six decimals", () => {
  /** 9 decimals and a lot of one atom: 1e9 lots to the unit. */
  const fine = marketUnits(1n, 9);

  it("takes a price per lot to a price per unit and back exactly", () => {
    expect(toSimPrice(fine, 150n)).toBe(150_000_000_000n);
    expect(toChainPrice(fine, 150_000_000_000n)).toBe(150n);
    expect(toChainPrice(fine, 150_000_000_001n)).toBeNull();
  });

  it("rounds a size down to the scaled size it falls in", () => {
    expect(toSimSize(fine, 1_000n)).toBe(1n);
    expect(toSimSize(fine, 1_999n)).toBe(1n);
    expect(toSimSize(fine, 999n)).toBe(0n);
  });

  it("takes a scaled size to lots only when it is a whole number of lots", () => {
    expect(toChainSize(fine, 1n)).toBe(1_000n);
    expect(toChainSize(fine, 2_500n)).toBe(2_500_000n);
  });

  it("converts a size to lots and back unchanged, for every size", () => {
    const random = new SeededRandom(20_261_224);
    for (let round = 0; round < 1_000; round += 1) {
      const lotsPerUnitDecimals = random.nextInt(7, 12);
      const units = marketUnits(1n, lotsPerUnitDecimals);
      const size = BigInt(random.nextInt(0, 1_000_000_000));
      const lots = toChainSize(units, size);
      expect(lots).not.toBeNull();
      expect(toSimSize(units, lots as bigint)).toBe(size);
    }
  });

  it("still refuses a lot that does not divide the unit", () => {
    expect(() => marketUnits(3n, 9)).toThrow("does not divide");
    expect(() => marketUnits(0n, 9)).toThrow("does not divide");
  });
});
