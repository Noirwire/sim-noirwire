import { Keypair, PublicKey, type Connection, type TransactionInstruction } from "@solana/web3.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** What the stand-in chain holds, and every instruction sent to it. */
const chain = vi.hoisted(() => ({
  viewKeys: [] as unknown[],
  gates: 0,
  layoutWord: 0,
  sent: [] as TransactionInstruction[][],
  deposited: [] as TransactionInstruction[][],
}));

vi.mock("@noirwire/orderbook", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@noirwire/orderbook")>();
  return {
    ...actual,
    decodeView: () => ({ orderKeys: chain.viewKeys }),
    decodeRoot4: () => ({ gates: chain.gates }),
    decodeExchange: () => ({
      paused: false,
      quote: { account: PublicKey.default, okUntil: 0n },
      maxSeatsPerDay: 5,
      seatCapacity: 2_048,
      layout: chain.layoutWord,
    }),
    sendAndConfirm: async (_connection: unknown, instructions: TransactionInstruction[]) => {
      chain.sent.push(instructions);
    },
  };
});

vi.mock("../src/rollup/transactions.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/rollup/transactions.js")>();
  return {
    ...actual,
    sendDepositAndConfirm: async (
      _connection: unknown,
      transaction: { instructions: TransactionInstruction[] },
    ) => {
      chain.deposited.push(transaction.instructions);
      return "signature";
    },
  };
});

import {
  EXCHANGE_LAYOUT,
  EXCHANGE_LAYOUT_NEXT,
  Instructions,
  InstructionsV4,
  PROFIT_WAIT,
  associatedTokenAddress,
} from "@noirwire/orderbook";
import { houseSeatTraderKey, makerTraderKey } from "../src/bots/bot-traders.js";
import { SCALE } from "../src/engine/money.js";
import { BotAccounts } from "../src/rollup/bot-accounts.js";
import { Session } from "../src/rollup/connections.js";
import { SharedMakerCalls } from "../src/rollup/program-next-layout.js";
import {
  type CustodyTokenRef,
  type GateAccess,
  Program,
  type ProgramTrader,
  firstOrderKeys,
} from "../src/rollup/program.js";
import { resetCandidates } from "../src/rollup/reset-order-keys.js";
import type { RollupSettings } from "../src/rollup/settings.js";

const PROGRAM_ID = Keypair.generate().publicKey;
const owner = Keypair.generate();
const gateKey = Keypair.generate();
const faucet = Keypair.generate();
const TOKEN: CustodyTokenRef = {
  mint: Keypair.generate().publicKey.toBase58(),
  custodyNonce: "7",
};
const custody = { mint: new PublicKey(TOKEN.mint), custodyNonce: 7n };
const current = new Instructions(PROGRAM_ID);
const next = new InstructionsV4(PROGRAM_ID);

/** A program whose owner sign-in goes to a stand-in connection on which the seat exists or not. */
class StandInProgram extends Program {
  seatExists = true;

  constructor() {
    super(
      PROGRAM_ID.toBase58(),
      async () => {},
      () => {},
    );
  }

  protected override async ownerConnection(): Promise<Connection> {
    return {
      getAccountInfo: async () => (this.seatExists ? { data: Buffer.alloc(8) } : null),
    } as unknown as Connection;
  }
}

const faucetConnection = {
  getAccountInfo: async () => ({ data: Buffer.alloc(8) }),
  getLatestBlockhash: async () => ({
    blockhash: Keypair.generate().publicKey.toBase58(),
    lastValidBlockHeight: 1,
  }),
} as unknown as Connection;

/** A gate that sends the open and then stops the start, so no trader signs in afterwards. */
const stoppingGate: GateAccess = {
  key: gateKey,
  use: async (work) => {
    await work(faucetConnection);
    throw new Error("stopped after the open");
  },
};

const expectSame = (built: TransactionInstruction | undefined, wanted: TransactionInstruction) => {
  expect(built?.programId.equals(wanted.programId)).toBe(true);
  expect(built?.data).toEqual(wanted.data);
  expect(built?.keys).toEqual(wanted.keys);
};

const strangerKeys = (): PublicKey[] =>
  Array.from({ length: 4 }, () => Keypair.generate().publicKey);

/** Opens the owner's seat through the stopping gate, as a start with no seat yet does. */
const openWith = (program: Program, calls?: SharedMakerCalls) =>
  program.openOwnTrader(
    "http://rollup.example",
    owner,
    stoppingGate,
    undefined,
    undefined,
    "refuse",
    calls,
  );

/** Funds the owner's seat with 500 atoms of collateral from the faucet. */
const fundWith = (program: Program, calls?: SharedMakerCalls) =>
  program.deposit(
    faucetConnection,
    faucet,
    TOKEN,
    owner.publicKey.toBase58(),
    "collateral",
    500n,
    calls,
  );

const ata = associatedTokenAddress(faucet.publicKey, custody.mint);
const COLLATERAL = { collateral: true } as const;

beforeEach(() => {
  chain.viewKeys = strangerKeys();
  chain.gates = 0;
  chain.layoutWord = EXCHANGE_LAYOUT_NEXT;
  chain.sent = [];
  chain.deposited = [];
});

describe("the house seat on the next layout is opened, re-keyed and funded with that layout's calls", () => {
  const calls = () => new SharedMakerCalls(PROGRAM_ID);

  it("opens its seat with open_trader_v4", async () => {
    const program = new StandInProgram();
    program.seatExists = false;

    await expect(openWith(program, calls())).rejects.toThrow("stopped after the open");

    expectSame(
      chain.sent[0]?.[0],
      next.openTrader(gateKey.publicKey, owner.publicKey, firstOrderKeys(owner)),
    );
  });

  it("replaces order keys no checkpoint accounts for with set_order_keys_v4", async () => {
    const program = new StandInProgram();

    const trader = await program.ownTrader(
      "http://rollup.example",
      owner,
      undefined,
      undefined,
      "replace",
      calls(),
    );
    trader?.close();

    expectSame(chain.sent[0]?.[0], next.setOrderKeys(owner.publicKey, firstOrderKeys(owner)));
  });

  it("resets its order keys deliberately with set_order_keys_v4", async () => {
    const program = new StandInProgram();

    await program.resetOrderKeys("http://rollup.example", owner, undefined, calls());

    expectSame(chain.sent[0]?.[0], next.setOrderKeys(owner.publicKey, firstOrderKeys(owner)));
  });

  it("funds it with deposit_v4 naming the seat's principal while the root record makes profit wait", async () => {
    chain.gates = PROFIT_WAIT;

    await fundWith(new StandInProgram(), calls());

    expectSame(
      chain.deposited[0]?.[0],
      next.deposit(faucet.publicKey, ata, custody, owner.publicKey, COLLATERAL, 500n, true),
    );
  });

  it("funds it with deposit_v4 and no principal while profit does not wait", async () => {
    await fundWith(new StandInProgram(), calls());

    expectSame(
      chain.deposited[0]?.[0],
      next.deposit(faucet.publicKey, ata, custody, owner.publicKey, COLLATERAL, 500n),
    );
  });

  it("refuses in plain words to open, fund or re-key it while the exchange is still on the current layout", async () => {
    chain.layoutWord = EXCHANGE_LAYOUT;
    const program = new StandInProgram();
    program.seatExists = false;

    await expect(openWith(program, calls())).rejects.toThrow("not on its next layout");
    await expect(fundWith(program, calls())).rejects.toThrow("not on its next layout");
    await expect(
      new StandInProgram().resetOrderKeys("http://rollup.example", owner, undefined, calls()),
    ).rejects.toThrow("not on its next layout");
    expect(chain.sent).toEqual([]);
    expect(chain.deposited).toEqual([]);
  });

  it("offers the house seat alone to the operator's key reset", () => {
    const owners = [Keypair.generate(), Keypair.generate()];

    expect(resetCandidates([{ id: "NSOL-PERP" }, { id: "NBTC-PERP" }], owners, true)).toEqual([
      { market: "the house seat (every market)", owner: owners[0] },
    ]);
    expect(resetCandidates([{ id: "NSOL-PERP" }, { id: "NBTC-PERP" }], owners, false)).toEqual([
      { market: "NSOL-PERP", owner: owners[0] },
      { market: "NBTC-PERP", owner: owners[1] },
    ]);
  });
});

describe("a seat on the current layout keeps the current layout's calls", () => {
  it("opens with open_trader", async () => {
    const program = new StandInProgram();
    program.seatExists = false;

    await expect(openWith(program)).rejects.toThrow("stopped after the open");

    expectSame(
      chain.sent[0]?.[0],
      current.openTrader(gateKey.publicKey, owner.publicKey, firstOrderKeys(owner)),
    );
  });

  it("replaces its order keys with set_order_keys", async () => {
    const trader = await new StandInProgram().ownTrader(
      "http://rollup.example",
      owner,
      undefined,
      undefined,
      "replace",
    );
    trader?.close();

    expectSame(chain.sent[0]?.[0], current.setOrderKeys(owner.publicKey, firstOrderKeys(owner)));
  });

  it("funds it with the current deposit", async () => {
    chain.gates = PROFIT_WAIT;

    await fundWith(new StandInProgram());

    expectSame(
      chain.deposited[0]?.[0],
      current.deposit(faucet.publicKey, ata, custody, owner.publicKey, COLLATERAL, 500n),
    );
  });
});

describe("a bot's top-up", () => {
  const settings = {
    rollupRpcUrl: "http://rollup.example",
    gate: null,
    faucet,
    deployment: {
      tokens: [{ index: 0, symbol: "nUSD", decimals: 6, ...TOKEN }],
    },
  } as unknown as RollupSettings;

  const emptySeat = {
    address: owner.publicKey.toBase58(),
    sync: async () => true,
    view: async () => ({ collateral: 0n, spot: [{ available: 0n, locked: 0n }] }),
    close: () => {},
  } as unknown as ProgramTrader;

  const deposits = async (key: string, calls?: SharedMakerCalls) => {
    const deposit = vi.fn(async (..._args: unknown[]) => "signature");
    const program = {
      openOwnTrader: async () => emptySeat,
      deposit,
    } as unknown as Program;
    const accounts = new BotAccounts({
      program,
      settings,
      bots: [{ key, owner, tradesPerps: true, tradesSpot: false, calls }],
      gate: null,
      faucet: new Session(async () => faucetConnection),
      keyCheckpoints: {},
      syncMarketId: 0,
      life: () => undefined,
    });
    await accounts.topUp(key, "nUSD", 600n * SCALE);
    return deposit.mock.calls;
  };

  it("funds the house seat on the next layout with that layout's deposit", async () => {
    const calls = new SharedMakerCalls(PROGRAM_ID);

    const made = await deposits(houseSeatTraderKey, calls);

    expect(made).toHaveLength(1);
    expect(made[0]?.[6]).toBe(calls);
  });

  it("funds a per-market maker with the current deposit", async () => {
    const made = await deposits(makerTraderKey("NSOL-PERP"));

    expect(made).toHaveLength(1);
    expect(made[0]?.[6]).toBeUndefined();
  });
});
