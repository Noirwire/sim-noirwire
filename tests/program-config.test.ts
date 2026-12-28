import { describe, expect, it } from "vitest";
import {
  assertProgramMakerConfig,
  programMakerConfigOf,
  programMakerProblems,
} from "../src/config/program-maker.js";
import { loadConfig } from "../src/config/config.js";
import { systemClock } from "../src/engine/clock.js";
import { MARKETS } from "../src/engine/markets.js";
import { MemoryVenue } from "../src/engine/memory-venue.js";
import { SCALE } from "../src/engine/money.js";
import { openBots } from "../src/wiring/bots.js";
import { makerWiring } from "./helpers.js";
import { testConfig } from "./program-helpers.js";

describe("the program layout switch", () => {
  it("is off by default, with the budget of 600 and its limits", () => {
    const config = loadConfig({});
    expect(config.HOUSE_MAKER_PROGRAM_LAYOUT).toBe(false);
    expect(config.HOUSE_MAKER_PROGRAM_BUDGET_NUSD).toBe(600n * SCALE);
    expect(programMakerProblems(programMakerConfigOf(config))).toEqual([]);
  });

  it("is switched on with HOUSE_MAKER_PROGRAM_LAYOUT=1", () => {
    expect(loadConfig({ HOUSE_MAKER_PROGRAM_LAYOUT: "1" }).HOUSE_MAKER_PROGRAM_LAYOUT).toBe(true);
  });
});

describe("the exit traders", () => {
  it("are off by default", () => {
    const config = loadConfig({});
    expect(config.EXIT_TRADERS).toBe(0);
    expect(config.EXIT_TRADER_INTERVAL_MS).toBe(5_000);
  });

  it("are turned on with a count and a pace", () => {
    const config = loadConfig({ EXIT_TRADERS: "3", EXIT_TRADER_INTERVAL_MS: "2000" });
    expect(config.EXIT_TRADERS).toBe(3);
    expect(config.EXIT_TRADER_INTERVAL_MS).toBe(2_000);
  });

  it("refuse a count that is not a whole number of traders", () => {
    expect(() => loadConfig({ EXIT_TRADERS: "-1" })).toThrow("EXIT_TRADERS");
    expect(() => loadConfig({ EXIT_TRADERS: "1.5" })).toThrow("EXIT_TRADERS");
  });

  it("never run on mainnet", () => {
    expect(() => loadConfig({ NETWORK: "mainnet", EXIT_TRADERS: "1" })).toThrow(
      "EXIT_TRADERS is set. It configures the exit traders, which never runs on mainnet.",
    );
  });
});

const ownSeatBots = [
  {
    what: "the isolated traders",
    count: "ISOLATED_TRADERS",
    pace: "ISOLATED_TRADER_INTERVAL_MS",
    paceByDefault: 5_000,
  },
  {
    what: "the withdrawers",
    count: "WITHDRAWERS",
    pace: "WITHDRAWER_INTERVAL_MS",
    paceByDefault: 5_000,
  },
  {
    what: "the vault depositors",
    count: "VAULT_DEPOSITORS",
    pace: "VAULT_DEPOSITOR_INTERVAL_MS",
    paceByDefault: 10_000,
  },
] as const;

for (const { what, count, pace, paceByDefault } of ownSeatBots) {
  describe(what, () => {
    it("are off by default", () => {
      const config = loadConfig({});
      expect(config[count]).toBe(0);
      expect(config[pace]).toBe(paceByDefault);
    });

    it("are turned on with a count and a pace", () => {
      const config = loadConfig({ [count]: "2", [pace]: "3000" });
      expect(config[count]).toBe(2);
      expect(config[pace]).toBe(3_000);
    });

    it("refuse a count that is not a whole number of bots", () => {
      expect(() => loadConfig({ [count]: "-1" })).toThrow(count);
      expect(() => loadConfig({ [count]: "1.5" })).toThrow(count);
    });

    it("never run on mainnet", () => {
      expect(() => loadConfig({ NETWORK: "mainnet", [count]: "1" })).toThrow(
        `${count} is set. It configures ${what}, which never runs on mainnet.`,
      );
      expect(() => loadConfig({ NETWORK: "mainnet", [pace]: "3000" })).toThrow(
        `${pace} is set. It configures ${what}, which never runs on mainnet.`,
      );
    });
  });
}

describe("starting the bots with the switch on", () => {
  const venue = (): MemoryVenue => new MemoryVenue({ clock: systemClock });
  const env = { VENUE: "memory", NOISE_TAKERS_ENABLED: "0", LIQUIDATOR_ENABLED: "0" };
  const quiet = { onError: () => {}, onRecovered: () => {} };

  it("says plainly that the in-memory venue has no such layout", async () => {
    const memory = venue();
    const config = loadConfig({ ...env, HOUSE_MAKER_PROGRAM_LAYOUT: "1" });
    await expect(
      openBots(config, { ...makerWiring(memory, MARKETS[0]), botMarkets: [MARKETS[0]] }, quiet),
    ).rejects.toThrow("runs only on the rollup venue");
  });

  it("lists what is wrong with the settings first", async () => {
    const memory = venue();
    const config = loadConfig({
      ...env,
      HOUSE_MAKER_PROGRAM_LAYOUT: "1",
      HOUSE_MAKER_PROGRAM_TOTAL_LIMIT_NUSD: "9000",
    });
    await expect(
      openBots(config, { ...makerWiring(memory, MARKETS[0]), botMarkets: [MARKETS[0]] }, quiet),
    ).rejects.toThrow("HOUSE_MAKER_PROGRAM_TOTAL_LIMIT_NUSD is above");
  });

  it("changes nothing with the switch off", async () => {
    const memory = venue();
    const bots = await openBots(
      loadConfig(env),
      { ...makerWiring(memory, MARKETS[0]), botMarkets: [MARKETS[0]] },
      quiet,
    );
    expect(bots).toBeDefined();
  });
});

describe("the eleven markets", () => {
  it("are ids 0 to 10 in the order SOL, BTC, ETH, HYPE, NVDA, TSLA, AAPL, GME, SPYx, XAU, XAG", () => {
    const { markets } = testConfig();
    expect(markets.map((market) => market.marketId)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(markets.map((market) => market.symbol)).toEqual([
      "SOL",
      "BTC",
      "ETH",
      "HYPE",
      "NVDA",
      "TSLA",
      "AAPL",
      "GME",
      "SPYx",
      "XAU",
      "XAG",
    ]);
  });
});

describe("what is refused at the start, in plain words", () => {
  it("a missing market", () => {
    const config = testConfig();
    config.markets.pop();
    expect(programMakerProblems(config)).toEqual([
      "The markets must be ids 0 to 10, each once, in order.",
    ]);
  });

  it("a market with no levels or no size", () => {
    const config = testConfig();
    config.markets[2] = { ...config.markets[2]!, levels: 0, sizePerSide: 0n };
    expect(programMakerProblems(config)).toEqual([
      "Market 2 (ETH): levels must be a whole number from 1 to 5.",
      "Market 2 (ETH): sizePerSide must be above zero.",
    ]);
  });

  it("a total limit the budget cannot carry", () => {
    const problems = programMakerProblems(testConfig({ totalInventoryLimit: 5_000n * SCALE }));
    expect(problems).toEqual([
      "HOUSE_MAKER_PROGRAM_TOTAL_LIMIT_NUSD is above what the budget carries at 5x with its safety margin (2700 nUSD).",
    ]);
  });

  it("a safety margin outside 5 to 50 percent, and a spread under the least the maker keeps", () => {
    const config = testConfig({ safetyMarginFraction: 0.01 });
    config.markets[0] = { ...config.markets[0]!, baseHalfSpreadBps: 3 };
    expect(programMakerProblems(config)).toEqual([
      "HOUSE_MAKER_PROGRAM_SAFETY_BPS must be between 500 and 5000.",
      "Market 0 (SOL): baseHalfSpreadBps must be at least 15.",
    ]);
  });

  it("a call budget too small to replace one market", () => {
    expect(programMakerProblems(testConfig({ maxWritesPerRound: 3 }))).toHaveLength(1);
  });

  it("stops the start with every problem listed", () => {
    expect(() => assertProgramMakerConfig(testConfig({ budget: 0n }))).toThrow(
      /cannot start\. What to fix:\n- HOUSE_MAKER_PROGRAM_BUDGET_NUSD must be above zero\./,
    );
  });
});
