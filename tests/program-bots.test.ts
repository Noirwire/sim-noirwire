import { describe, expect, it, vi } from "vitest";
import {
  exitTraderKey,
  houseSeatTraderKey,
  isolatedTraderKey,
  vaultDepositorKey,
  withdrawerKey,
} from "../src/bots/bot-traders.js";
import type { ListedExit } from "../src/bots/exit-book.js";
import type { ExitChain, ExitCounter } from "../src/bots/exit-trader.js";
import type { IsolatedChain } from "../src/bots/isolated-trader.js";
import type { VaultChain } from "../src/bots/vault-depositor.js";
import type { WithdrawerChain } from "../src/bots/withdrawer.js";
import { loadConfig } from "../src/config/config.js";
import { MARKETS } from "../src/engine/markets.js";
import type {
  ChainMarketReading,
  ChainPlacement,
  ChainReading,
  ProgramChain,
} from "../src/markets/program-chain.js";
import { openBots } from "../src/wiring/bots.js";
import type { VenueWiring } from "../src/wiring/venue-wiring.js";

const quiet = { onError: () => {}, onRecovered: () => {} };

const env = {
  VENUE: "rollup",
  NOISE_TAKERS_ENABLED: "0",
  LIQUIDATOR_ENABLED: "0",
  HOUSE_MAKER_PROGRAM_LAYOUT: "1",
  HOUSE_MAKER_TICK_MS: "1000",
};

class StubChain implements ProgramChain {
  cancelledAll: number[] = [];
  constructor(private readonly failing: number[] = []) {}
  async read(): Promise<ChainReading> {
    const market: ChainMarketReading = {
      marketId: 0,
      baseLot: 1_000n,
      baseDecimals: 9,
      tick: 10n,
      minSize: 100n,
      minNotional: 5_000_000n,
      maxOpenOrders: 32,
      imBps: 2_000,
      mmBps: 1_000,
      maxPriceAgeSeconds: 30,
      mark: 150n,
      publishTimeSeconds: Math.floor(Date.now() / 1_000),
      oracleHealthy: true,
      status: "active",
      session: "open",
      sessionChangedAtSeconds: 0,
      fundingIndex: 0n,
    };
    return {
      nowSeconds: Math.floor(Date.now() / 1_000),
      exchangePaused: false,
      quoteGuardOk: true,
      showCap: 200_000_000n,
      markets: [market],
      collateral: 600_000_000n,
      positions: [],
      orders: [],
    };
  }
  async placeShared(): Promise<ChainPlacement> {
    return { kind: "rested", orderSeq: 1n };
  }
  async cancel(): Promise<void> {}
  async cancelAll(marketId: number): Promise<void> {
    if (this.failing.includes(marketId)) throw new Error("the rollup did not answer");
    this.cancelledAll.push(marketId);
  }
}

const wiringWith = (chain: StubChain, missing: string[] = []) => {
  const venue = { openTrader: vi.fn(async () => {}), deposit: vi.fn(async () => {}) };
  const wiring = {
    venue,
    botVenue: venue,
    botMarkets: [MARKETS[0]],
    afterMakersOpen: vi.fn(async () => {}),
    houseProgram: async () => ({ chain, problems: async () => missing }),
    needsFundingUpdater: false,
    liquidationTargets: () => [],
  } as unknown as VenueWiring;
  return { wiring, venue };
};

describe("the house maker on the program layout", () => {
  it("opens the house seat, funds it with the budget and starts one loop", async () => {
    const { wiring, venue } = wiringWith(new StubChain());
    const bots = await openBots(loadConfig(env), wiring, quiet);
    expect(venue.openTrader).toHaveBeenCalledWith(houseSeatTraderKey);
    expect(venue.deposit).toHaveBeenCalledWith(houseSeatTraderKey, "nUSD", 600_000_000n);
    const loops = bots.start();
    expect(loops).toHaveLength(1);
    for (const loop of loops) loop.stop();
  });

  it("refuses to start, saying which admin step is missing", async () => {
    const { wiring } = wiringWith(new StubChain(), [
      "The shared_budget gate (bit 7) is closed: the admin has to open it.",
    ]);
    await expect(openBots(loadConfig(env), wiring, quiet)).rejects.toThrow(
      "HOUSE_MAKER_PROGRAM_LAYOUT=1 cannot start: The shared_budget gate (bit 7) is closed",
    );
  });

  it("refuses to run beside the per-market bots", async () => {
    const { wiring } = wiringWith(new StubChain());
    await expect(
      openBots(loadConfig({ ...env, NOISE_TAKERS_ENABLED: "1" }), wiring, quiet),
    ).rejects.toThrow("NOISE_TAKERS_ENABLED");
  });

  it("is not ready to trade before its first round, and ready after a good one", async () => {
    vi.useFakeTimers();
    try {
      const { wiring } = wiringWith(new StubChain());
      const bots = await openBots(loadConfig(env), wiring, quiet);
      const loops = bots.start();
      expect(bots.trading().ready).toBe(false);
      await vi.advanceTimersByTimeAsync(1_100);
      expect(bots.trading()).toEqual({ ready: true });
      for (const loop of loops) loop.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes every market's orders off at shutdown and says which it could not", async () => {
    const chain = new StubChain([3]);
    const { wiring } = wiringWith(chain);
    const lines: string[] = [];
    const bots = await openBots(loadConfig(env), wiring, {
      onError: (what) => lines.push(what),
      onRecovered: () => {},
    });
    await bots.withdrawQuotes();
    expect(chain.cancelledAll).toHaveLength(10);
    expect(chain.cancelledAll).not.toContain(3);
    expect(lines.join(" ")).toContain("markets 3");
  });

  it("changes nothing with the switch off", async () => {
    const { wiring, venue } = wiringWith(new StubChain());
    await openBots(loadConfig({ ...env, HOUSE_MAKER_PROGRAM_LAYOUT: "0" }), wiring, quiet).catch(
      () => {},
    );
    expect(venue.deposit).not.toHaveBeenCalledWith(houseSeatTraderKey, "nUSD", expect.anything());
  });
});

describe("the exit traders beside the house maker", () => {
  /** A seat holding no position whose listings show `listed` once it has started. */
  const seatListing = (listed: ListedExit[]) => {
    let listings = 0;
    const chain = {
      market: vi.fn(async () => ({ mark: 150n, tick: 10n, minSize: 1n, minNotional: 1n })),
      place: vi.fn(async () => ({ filled: 0n, cut: false, exits: [] })),
      list: vi.fn(async () => ({ exits: (listings += 1) > 2 ? listed : [], position: 0n })),
      replace: vi.fn(),
      cancel: vi.fn(),
      cancelAll: vi.fn(async () => 0),
    } satisfies ExitChain;
    return chain;
  };

  it("start one loop each beside the house maker's, and count what they do", async () => {
    vi.useFakeTimers();
    try {
      const chain = seatListing([]);
      const counted: [ExitCounter, number][] = [];
      const { wiring } = wiringWith(new StubChain());
      wiring.exitTraders = async () => [
        { key: exitTraderKey(0), chain, count: (counter, by) => counted.push([counter, by]) },
      ];
      const bots = await openBots(
        loadConfig({ ...env, EXIT_TRADERS: "1", EXIT_TRADER_INTERVAL_MS: "1000" }),
        wiring,
        quiet,
      );

      const loops = bots.start();
      await vi.advanceTimersByTimeAsync(1_100);

      expect(loops).toHaveLength(2);
      expect(chain.cancelAll).toHaveBeenCalledTimes(1);
      expect(counted).toContainEqual(["listed", 1]);
      for (const loop of loops) loop.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("name an invariant failure loudly on the bots' error line", async () => {
    vi.useFakeTimers();
    try {
      const stranger: ListedExit = {
        handle: 9n,
        kind: "stopLoss",
        trigger: 100n,
        shareBps: 0,
        whole: true,
        parentDone: true,
        lots: 0,
        executed: 0,
        cum: 0,
      };
      const { wiring } = wiringWith(new StubChain());
      wiring.exitTraders = async () => [
        { key: exitTraderKey(0), chain: seatListing([stranger]), count: () => {} },
      ];
      const lines: string[] = [];
      const bots = await openBots(
        loadConfig({ ...env, EXIT_TRADERS: "1", EXIT_TRADER_INTERVAL_MS: "1000" }),
        wiring,
        { onError: (line) => lines.push(line), onRecovered: () => {} },
      );

      const loops = bots.start();
      await vi.advanceTimersByTimeAsync(2_100);

      expect(lines).toContain(
        "INVARIANT FAILED bot:exits:0: exit 9 is extra: listed though the trader never set it",
      );
      for (const loop of loops) loop.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuse to start without the house maker on the program layout", async () => {
    const { wiring } = wiringWith(new StubChain());
    await expect(
      openBots(
        loadConfig({ ...env, HOUSE_MAKER_PROGRAM_LAYOUT: "0", EXIT_TRADERS: "2" }),
        wiring,
        quiet,
      ),
    ).rejects.toThrow("EXIT_TRADERS");
  });
});

describe("the isolated traders, withdrawers and vault depositors beside the house maker", () => {
  const market = { mark: 150n, tick: 10n, minSize: 1n, minNotional: 1n, fundingIndex: 0n };

  /** An exchange whose isolated margin gate is closed: the trader waits for it. */
  const isolatedChain = () =>
    ({
      market: vi.fn(async () => ({ ...market, imBps: 2_000, isolatedOpen: false })),
      seat: vi.fn(),
      setMode: vi.fn(),
      move: vi.fn(),
      place: vi.fn(),
    }) satisfies IsolatedChain;

  /** An owner with no token account for the collateral, which cannot be made: the withdrawer waits for one. */
  const withdrawerChain = () =>
    ({
      market: vi.fn(async () => market),
      read: vi.fn(async () => ({
        collateral: 1_000n,
        base: 0n,
        quote: 0n,
        wallet: null,
        profitWaits: false,
      })),
      makeWallet: vi.fn(async () => ({ waits: "the custody is sealed" })),
      deposit: vi.fn(),
      topUp: vi.fn(),
      withdraw: vi.fn(),
      place: vi.fn(),
    }) satisfies WithdrawerChain;

  /** A vault whose switch is off: the depositor waits. */
  const vaultChain = () =>
    ({
      read: vi.fn(async () => ({
        closed: "the exchange keeps its vault gate closed",
        admits: false,
        epoch: 0,
        totalShares: 0n,
        equity: 0n,
        priced: 0n,
        paidOut: 0n,
        minDeposit: 0n,
        nextCutoff: 0,
        nowSeconds: 0,
        entry: { shares: 0n, pendingDeposit: 0n, pendingWithdraw: 0n, claim: 0n },
        collateral: 0n,
      })),
      requestDeposit: vi.fn(),
      requestWithdraw: vi.fn(),
      closeEpoch: vi.fn(),
      claim: vi.fn(),
    }) satisfies VaultChain;

  const counts = {
    ISOLATED_TRADERS: "1",
    ISOLATED_TRADER_INTERVAL_MS: "1000",
    WITHDRAWERS: "1",
    WITHDRAWER_INTERVAL_MS: "1000",
    VAULT_DEPOSITORS: "1",
    VAULT_DEPOSITOR_INTERVAL_MS: "1000",
  };

  it("start one loop each beside the house maker's, and each says once why it waits", async () => {
    vi.useFakeTimers();
    try {
      const chains = {
        isolated: isolatedChain(),
        withdrawer: withdrawerChain(),
        vault: vaultChain(),
      };
      const { wiring } = wiringWith(new StubChain());
      wiring.isolatedTraders = async () => [
        { key: isolatedTraderKey(0), chain: chains.isolated, count: () => {} },
      ];
      wiring.withdrawers = async () => [
        { key: withdrawerKey(0), chain: chains.withdrawer, count: () => {} },
      ];
      wiring.vaultDepositors = async () => [
        { key: vaultDepositorKey(0), owner: "Owner1111", chain: chains.vault, count: () => {} },
      ];
      const lines: string[] = [];
      const bots = await openBots(loadConfig({ ...env, ...counts }), wiring, {
        onError: (line) => lines.push(line),
        onRecovered: () => {},
      });

      const loops = bots.start();
      await vi.advanceTimersByTimeAsync(2_100);

      expect(loops).toHaveLength(4);
      expect(chains.isolated.market).toHaveBeenCalledTimes(2);
      expect(chains.withdrawer.read).toHaveBeenCalled();
      expect(chains.vault.read).toHaveBeenCalledTimes(2);
      expect(lines.filter((line) => line.startsWith(isolatedTraderKey(0)))).toHaveLength(1);
      expect(lines.filter((line) => line.startsWith(withdrawerKey(0)))).toHaveLength(1);
      expect(lines).toContain(
        `${vaultDepositorKey(0)}: the exchange keeps its vault gate closed, so the depositor waits`,
      );
      for (const loop of loops) loop.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("start none while their counts are 0", async () => {
    const { wiring } = wiringWith(new StubChain());
    const bots = await openBots(loadConfig(env), wiring, quiet);

    const loops = bots.start();

    expect(loops).toHaveLength(1);
    for (const loop of loops) loop.stop();
  });

  for (const name of ["ISOLATED_TRADERS", "WITHDRAWERS", "VAULT_DEPOSITORS"]) {
    it(`refuse ${name} without the house maker on the program layout`, async () => {
      const { wiring } = wiringWith(new StubChain());
      await expect(
        openBots(
          loadConfig({ ...env, HOUSE_MAKER_PROGRAM_LAYOUT: "0", [name]: "1" }),
          wiring,
          quiet,
        ),
      ).rejects.toThrow(`${name} runs only beside the house maker on the program layout`);
    });
  }
});

describe("the program layout with the per-market risk flag set", () => {
  it("starts: that flag belongs to the maker that is not running", async () => {
    const { wiring } = wiringWith(new StubChain());
    const bots = await openBots(
      loadConfig({ ...env, HOUSE_MAKER_RISK_RULES: "1", MAGICBLOCK_REFERENCE: "on" }),
      wiring,
      quiet,
    );
    expect(bots.start()).toHaveLength(1);
  });

  it("starts with the flag off and the MagicBlock reference on", async () => {
    const { wiring } = wiringWith(new StubChain());
    await expect(
      openBots(loadConfig({ ...env, MAGICBLOCK_REFERENCE: "on" }), wiring, quiet),
    ).resolves.toBeDefined();
  });
});
