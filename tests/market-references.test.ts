import { describe, expect, it } from "vitest";
import { MarketReferences, type Reference } from "../src/prices/reference-price.js";
import { dollars } from "./helpers.js";

const fixed = (price: bigint) => ({
  read: async (): Promise<Reference> => ({ ok: true, price }),
});

describe("the reference price of each market", () => {
  it("gives each market the price of its own reader", async () => {
    const references = new MarketReferences(
      new Map([
        ["NSOL-PERP", fixed(dollars(150))],
        ["NBTC-PERP", fixed(dollars(95_000))],
      ]),
    );
    expect(await references.read("NSOL-PERP")).toEqual({ ok: true, price: dollars(150) });
    expect(await references.read("NBTC-PERP")).toEqual({ ok: true, price: dollars(95_000) });
  });

  it("asks a reader for the market it was asked about", async () => {
    const asked: string[] = [];
    const references = new MarketReferences(
      new Map([
        [
          "NSOL-PERP",
          {
            read: async (market: string): Promise<Reference> => {
              asked.push(market);
              return { ok: true, price: dollars(150) };
            },
          },
        ],
      ]),
    );
    await references.read("NSOL-PERP");
    expect(asked).toEqual(["NSOL-PERP"]);
  });

  it("gives no price, with the reason, to a market that has no source", async () => {
    const references = new MarketReferences(new Map([["NSOL-PERP", fixed(dollars(150))]]));
    expect(await references.read("NNVDA-PERP")).toEqual({
      ok: false,
      reason: "no reference price source is set for NNVDA-PERP",
    });
  });
});
