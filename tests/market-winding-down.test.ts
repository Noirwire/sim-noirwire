import { Keypair, type Connection } from "@solana/web3.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** The market and its extension as the stand-in chain holds them; a null extension is no account. */
const chain = vi.hoisted(() => ({
  status: 0,
  extension: null as null | { price: bigint },
  extensionReads: 0,
}));

vi.mock("@noirwire/orderbook", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@noirwire/orderbook")>();
  return {
    ...actual,
    decodeMarket: () => ({
      params: {
        marketId: 0,
        kind: actual.MARKET_KIND.perp,
        status: chain.status,
        oracleHealth: actual.ORACLE_HEALTH.healthy,
        maxPriceAge: 30n,
        fundingInterval: 60n,
      },
    }),
    decodeMarketExt: () => ({ windDown: { price: chain.extension?.price ?? 0n, shortLots: 0n } }),
  };
});

import { MARKET_STATUS, marketExtAddress } from "@noirwire/orderbook";
import { Program } from "../src/rollup/program.js";

const PROGRAM_ID = Keypair.generate().publicKey;

const connection = {
  getAccountInfo: async (address: { equals(other: unknown): boolean }) => {
    if (address.equals(marketExtAddress(PROGRAM_ID, 0))) {
      chain.extensionReads += 1;
      return chain.extension === null ? null : { data: Buffer.alloc(8) };
    }
    return { data: Buffer.alloc(8) };
  },
} as unknown as Connection;

const statusOfMarket = async (): Promise<string> =>
  (await new Program(PROGRAM_ID.toBase58()).market(connection, 0)).status;

beforeEach(() => {
  chain.status = MARKET_STATUS.active;
  chain.extension = null;
  chain.extensionReads = 0;
});

describe("a market read from the program", () => {
  it("is winding down once it is paused and its extension holds a settlement price", async () => {
    chain.status = MARKET_STATUS.paused;
    chain.extension = { price: 150n };

    expect(await statusOfMarket()).toBe("windingDown");
  });

  it("is only paused while its extension holds no settlement price, or it has no extension", async () => {
    chain.status = MARKET_STATUS.paused;
    chain.extension = { price: 0n };
    expect(await statusOfMarket()).toBe("paused");

    chain.extension = null;
    expect(await statusOfMarket()).toBe("paused");
  });

  it("reads no extension for a market that is not paused", async () => {
    chain.extension = { price: 150n };

    expect(await statusOfMarket()).toBe("active");
    expect(chain.extensionReads).toBe(0);
  });
});
