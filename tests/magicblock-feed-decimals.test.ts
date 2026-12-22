import { PublicKey } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { SeededRandom } from "../src/bots/rng.js";
import {
  FEED_DECIMALS,
  MAGICBLOCK_ORACLE_ID,
  feedPriceToScaled,
  readMagicblockAccount,
} from "../src/prices/magicblock-price.js";

/** The mainnet SOL/USD account as the rollup served it, 134 bytes, 8 decimals. */
const SOL = Uint8Array.from([
  234, 161, 14, 36, 172, 239, 15, 232, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 198, 173, 62, 132, 29, 156, 15, 36, 138, 223, 249, 12, 247,
  118, 248, 57, 253, 89, 241, 203, 216, 255, 188, 143, 148, 2, 136, 62, 161, 110, 132, 32, 223, 150,
  2, 221, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 8, 0, 0, 0, 200, 78, 247, 106, 0, 0, 0, 0, 200, 78,
  247, 106, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 85, 42, 17, 26, 0, 0, 0, 0,
  0,
]);
const address = new PublicKey("ENYwebBThHzmzwPLAQvCucUTsjyfBSZdD9ViXksS4jPu");

/** The account as the oracle would publish `raw` at `decimals` stored decimals. */
const account = (raw: bigint, decimals: number) => {
  const data = Uint8Array.from(SOL);
  const view = new DataView(data.buffer);
  view.setInt32(89, decimals, true);
  view.setBigInt64(73, raw, true);
  return { data, owner: MAGICBLOCK_ORACLE_ID };
};

const priceOf = (raw: bigint, decimals: number): bigint =>
  readMagicblockAccount(account(raw, decimals), address).price;

describe("the MagicBlock price at each stored decimals", () => {
  it("allows 8, 5 and 3 decimals", () => {
    expect([...FEED_DECIMALS]).toEqual([8, 5, 3]);
  });

  it("reads a SOL price of 80.02901727 stored in 8 decimals as 80.029017, the last two digits dropped", () => {
    expect(priceOf(8_002_901_727n, 8)).toBe(80_029_017n);
  });

  it("reads an NVDA price of 180.12345 stored in 5 decimals exactly", () => {
    expect(priceOf(18_012_345n, 5)).toBe(180_123_450n);
  });

  it("reads a gold price of 4350.123 stored in 3 decimals exactly", () => {
    expect(priceOf(4_350_123n, 3)).toBe(4_350_123_000n);
  });

  it("rounds an 8 decimal price down, never up", () => {
    expect(priceOf(100n, 8)).toBe(1n);
    expect(priceOf(199n, 8)).toBe(1n);
  });

  it("refuses an 8 decimal price too small to hold one scaled unit", () => {
    expect(() => priceOf(99n, 8)).toThrow("not above zero");
  });

  it("refuses every other number of decimals", () => {
    for (const decimals of [-5, 0, 1, 2, 4, 6, 7, 9, 10, 18]) {
      expect(() => priceOf(1_000_000n, decimals)).toThrow("exponent other than 8, 5 or 3");
    }
  });

  it("converts every raw price to the largest scaled price not above it, exactly where the feed is coarser", () => {
    const random = new SeededRandom(20_261_222);
    for (let round = 0; round < 3_000; round += 1) {
      const decimals = random.pick(FEED_DECIMALS);
      const digits = random.nextInt(1, 17);
      const raw =
        BigInt(random.nextInt(1, 9)) * 10n ** BigInt(digits) +
        BigInt(random.nextInt(0, 999_999_999));
      const scaled = feedPriceToScaled(raw, decimals);
      const feedScale = 10n ** BigInt(decimals);
      const rawValueTimesFeedScale = raw * 1_000_000n;
      expect(scaled * feedScale).toBeLessThanOrEqual(rawValueTimesFeedScale);
      expect((scaled + 1n) * feedScale).toBeGreaterThan(rawValueTimesFeedScale);
      if (decimals <= 6) expect(scaled * feedScale).toBe(rawValueTimesFeedScale);
      expect(priceOf(raw, decimals)).toBe(scaled);
    }
  });
});
