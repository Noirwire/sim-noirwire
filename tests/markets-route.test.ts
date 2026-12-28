import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { Activity } from "../src/activity/activity.js";
import { loadConfig } from "../src/config/config.js";
import { CandleAggregator } from "../src/data/candles.js";
import { FundLedger } from "../src/data/fund-ledger.js";
import { StatsTracker } from "../src/data/stats.js";
import { TapeStore } from "../src/data/tape-store.js";
import { ManualClock } from "../src/engine/clock.js";
import { MemoryVenue } from "../src/engine/memory-venue.js";
import { MARKETS } from "../src/engine/markets.js";
import type { MarketInfo } from "../src/engine/types.js";
import type { AppContext } from "../src/http/context.js";
import { Hub } from "../src/http/hub.js";
import { buildServer } from "../src/http/server.js";
import { enabledMarkets } from "../src/markets/enabled-markets.js";

const at = (utc: string): number => Date.parse(`${utc}Z`);

const WEDNESDAY_NOON_NEW_YORK = at("2026-12-23T17:00:00");
const SATURDAY_NOON_NEW_YORK = at("2026-12-19T17:00:00");

interface ListedMarket {
  id: string;
  group: string;
  name: string;
  priceDecimals: number;
  minOrderNotional: string;
  session: { open: boolean; nextChangeAtMs: number | null; followingChangeAtMs: number | null };
  [field: string]: unknown;
}

let app: FastifyInstance | null = null;

afterEach(async () => {
  await app?.close();
  app = null;
});

const listMarkets = async (
  nowMs: number,
  symbols?: string,
  decorate?: (market: MarketInfo) => MarketInfo,
): Promise<Record<string, ListedMarket>> => {
  const config = loadConfig({
    ALLOWED_ORIGINS: "http://localhost:9999",
    ...(symbols ? { ENABLED_MARKETS: symbols } : {}),
  } as NodeJS.ProcessEnv);
  const clock = new ManualClock(nowMs);
  const memory = new MemoryVenue({ clock, markets: symbols ? enabledMarkets(config) : MARKETS });
  const ctx: AppContext = {
    config,
    venue: decorate
      ? Object.assign(Object.create(memory) as MemoryVenue, {
          markets: async () => (await memory.markets()).map(decorate),
        })
      : memory,
    clock,
    tape: new TapeStore(),
    candles: new CandleAggregator(),
    stats: new StatsTracker(),
    fundLedger: new FundLedger({ perIpLimit: 20, perIpWindowMs: 60_000, clock }),
    hub: new Hub(),
    activity: new Activity({
      lifecycle: { wake: async () => {}, sleep: async () => {} },
      idleAfterMs: 600_000,
      idleAfterLastSocketMs: 15_000,
      onError: () => {},
    }),
  };
  app = await buildServer(ctx);
  const response = await app.inject({ method: "GET", url: "/v1/markets" });
  expect(response.statusCode).toBe(200);
  const body = JSON.parse(response.body) as { markets: ListedMarket[] };
  return Object.fromEntries(body.markets.map((market) => [market.id, market]));
};

const ALL = "SOL,BTC,ETH,HYPE,NVDA,TSLA,AAPL,GME,SPYx,XAU,XAG";

describe("GET /v1/markets listing fields", () => {
  it("describes a crypto market, always open", async () => {
    const markets = await listMarkets(WEDNESDAY_NOON_NEW_YORK, ALL);

    expect(markets["NSOL-PERP"]).toMatchObject({
      group: "crypto",
      name: "Solana",
      priceDecimals: 2,
      minOrderNotional: "1.000000",
      session: { open: true, nextChangeAtMs: null, followingChangeAtMs: null },
    });
    expect(markets["NBTC-PERP"]?.priceDecimals).toBe(0);
    expect(markets["NETH-PERP"]?.priceDecimals).toBe(1);
    expect(markets["NHYPE-PERP"]?.priceDecimals).toBe(3);
  });

  it("describes a stock inside its session, with when it closes", async () => {
    const markets = await listMarkets(WEDNESDAY_NOON_NEW_YORK, ALL);

    expect(markets["NNVDA-PERP"]).toMatchObject({
      group: "stock",
      name: "NVIDIA",
      priceDecimals: 2,
      minOrderNotional: "1.000000",
      session: {
        open: true,
        nextChangeAtMs: at("2026-12-24T18:00:00"),
        followingChangeAtMs: at("2026-12-28T01:00:00"),
      },
    });
  });

  it("describes a stock outside its session, with when it opens", async () => {
    const markets = await listMarkets(SATURDAY_NOON_NEW_YORK, ALL);

    expect(markets["NNVDA-PERP"]?.session).toEqual({
      open: false,
      nextChangeAtMs: at("2026-12-21T01:00:00"),
      followingChangeAtMs: at("2026-12-24T18:00:00"),
    });
  });

  it("describes a metal on the metals session", async () => {
    const markets = await listMarkets(at("2026-12-23T12:00:00"), ALL);

    expect(markets["NXAU-PERP"]).toMatchObject({
      group: "metal",
      name: "Gold",
      priceDecimals: 2,
      session: {
        open: true,
        nextChangeAtMs: at("2026-12-23T22:00:00"),
        followingChangeAtMs: at("2026-12-23T23:00:00"),
      },
    });
    expect(markets["NXAG-PERP"]?.priceDecimals).toBe(3);
  });

  it("describes an index, always open", async () => {
    const markets = await listMarkets(SATURDAY_NOON_NEW_YORK, ALL);

    expect(markets["NSPYX-PERP"]).toMatchObject({
      group: "index",
      name: "S&P 500 token",
      priceDecimals: 2,
      session: { open: true, nextChangeAtMs: null, followingChangeAtMs: null },
    });
  });

  it("gives a market the catalogue does not list its base as a name, crypto, always open, one USDC minimum", async () => {
    const markets = await listMarkets(SATURDAY_NOON_NEW_YORK);

    expect(markets["NSOL-NUSD"]).toMatchObject({
      group: "crypto",
      name: "SOL",
      priceDecimals: 2,
      minOrderNotional: "1.000000",
      session: { open: true, nextChangeAtMs: null, followingChangeAtMs: null },
    });
  });

  it("describes the legacy built-in perpetuals from the catalogue", async () => {
    const markets = await listMarkets(SATURDAY_NOON_NEW_YORK);

    expect(markets["NSOL-PERP"]?.group).toBe("crypto");
    expect(markets["NNVDA-PERP"]).toMatchObject({ group: "stock", session: { open: false } });
  });

  it("lists a market that is winding down as such, and no other", async () => {
    const markets = await listMarkets(WEDNESDAY_NOON_NEW_YORK, "SOL,BTC", (market) =>
      market.id === "NSOL-PERP" ? { ...market, windingDown: true } : market,
    );

    expect(markets["NSOL-PERP"]?.windingDown).toBe(true);
    expect(markets["NBTC-PERP"]).not.toHaveProperty("windingDown");
  });

  it("keeps every field it had before, with the same values", async () => {
    const markets = await listMarkets(SATURDAY_NOON_NEW_YORK);

    expect(markets["NSOL-NUSD"]).toEqual({
      id: "NSOL-NUSD",
      kind: "spot",
      base: "SOL",
      quote: "nUSD",
      tickSize: "0.010000",
      lotSize: "0.001000",
      maxLeverage: 0,
      markPrice: null,
      markPriceUpdatedAtMs: null,
      warmingUp: true,
      change24hPercent: null,
      volume24h: "0.000000",
      openInterest: null,
      group: "crypto",
      name: "SOL",
      priceDecimals: 2,
      minOrderNotional: "1.000000",
      session: { open: true, nextChangeAtMs: null, followingChangeAtMs: null },
    });
  });
});
