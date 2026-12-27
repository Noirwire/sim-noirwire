import {
  Keypair,
  PublicKey,
  Transaction,
  type Connection,
  type TransactionInstruction,
} from "@solana/web3.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** The root record's gates and the exchange's layout word, as the stand-in chain holds them. */
const chain = vi.hoisted(() => ({ gates: 0, layoutWord: 0 }));

vi.mock("@noirwire/orderbook", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@noirwire/orderbook")>();
  return {
    ...actual,
    decodeRoot4: () => ({ gates: chain.gates }),
    decodeExchange: () => ({
      paused: false,
      quote: { account: PublicKey.default, okUntil: 0n },
      maxSeatsPerDay: 5,
      seatCapacity: 2_048,
      layout: chain.layoutWord,
    }),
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
import { prepareRequest } from "../scripts/fund-client.js";
import { ManualClock } from "../src/engine/clock.js";
import type { ChainExchange, ChainLayout } from "../src/rollup/chain-types.js";
import { Session } from "../src/rollup/connections.js";
import { FundDesk } from "../src/rollup/fund-desk.js";
import { Program, firstOrderKeys } from "../src/rollup/program.js";

const PROGRAM_ID = Keypair.generate().publicKey;
const gate = Keypair.generate();
const faucet = Keypair.generate();
const owner = Keypair.generate();
const TOKEN = { mint: Keypair.generate().publicKey.toBase58(), custodyNonce: "7" };
const custody = { mint: new PublicKey(TOKEN.mint), custodyNonce: 7n };
const AMOUNT = 5_000_000_000n;
const current = new Instructions(PROGRAM_ID);
const next = new InstructionsV4(PROGRAM_ID);

const connection = {
  getAccountInfo: async () => ({ data: Buffer.alloc(8) }),
  getLatestBlockhash: async () => ({
    blockhash: PublicKey.default.toBase58(),
    lastValidBlockHeight: 1,
  }),
} as unknown as Connection;

const exchangeOn = (layout: ChainLayout): ChainExchange => ({
  paused: false,
  quoteGuardOkUntilSeconds: null,
  maxSeatsPerDay: 5,
  seatCapacity: 2_048,
  layout,
});

/** The instructions of the transaction the fund desk prepares for `owner` on an exchange on `layout`. */
const preparedOn = async (layout: ChainLayout) => {
  const desk = new FundDesk({
    program: new Program(PROGRAM_ID.toBase58()),
    session: Session.of(connection),
    gate,
    faucet,
    token: TOKEN,
    amountAtoms: AMOUNT,
    exchange: () => exchangeOn(layout),
    clock: new ManualClock(1_000),
    onError: () => {},
  });
  const request = prepareRequest(owner);
  const prepared = await desk.prepare(request.owner, request.orderKeys);
  if (!prepared.ok) throw new Error(`prepare failed: ${prepared.reason}`);
  return Transaction.from(Buffer.from(prepared.transaction, "base64")).instructions;
};

/** Compiling a transaction marks its fee payer writable, so the accounts are compared by address and order. */
const expectSameInstructions = (
  built: readonly TransactionInstruction[],
  wanted: readonly TransactionInstruction[],
) => {
  const shape = (one: TransactionInstruction) => ({
    programId: one.programId.toBase58(),
    data: one.data,
    accounts: one.keys.map((key) => key.pubkey.toBase58()),
  });
  expect(built.map(shape)).toEqual(wanted.map(shape));
};

const ata = associatedTokenAddress(faucet.publicKey, custody.mint);
const COLLATERAL = { collateral: true } as const;

beforeEach(() => {
  chain.gates = 0;
  chain.layoutWord = EXCHANGE_LAYOUT;
});

describe("a user's account opened and funded on the next layout", () => {
  it("opens with open_trader_v4 and funds with deposit_v4, naming the principal while profit waits", async () => {
    chain.gates = PROFIT_WAIT;

    expectSameInstructions(await preparedOn("next"), [
      next.openTrader(gate.publicKey, owner.publicKey, firstOrderKeys(owner)),
      next.deposit(faucet.publicKey, ata, custody, owner.publicKey, COLLATERAL, AMOUNT, true),
    ]);
  });

  it("funds with deposit_v4 and no principal while profit does not wait", async () => {
    expectSameInstructions(await preparedOn("next"), [
      next.openTrader(gate.publicKey, owner.publicKey, firstOrderKeys(owner)),
      next.deposit(faucet.publicKey, ata, custody, owner.publicKey, COLLATERAL, AMOUNT),
    ]);
  });

  it("keeps the current layout's open_trader and deposit on the current layout", async () => {
    chain.gates = PROFIT_WAIT;

    expectSameInstructions(await preparedOn("current"), [
      current.openTrader(gate.publicKey, owner.publicKey, firstOrderKeys(owner)),
      current.deposit(faucet.publicKey, ata, custody, owner.publicKey, COLLATERAL, AMOUNT),
    ]);
  });
});

describe("the exchange as the service follows it", () => {
  it("says which layout its accounts are on", async () => {
    const program = new Program(PROGRAM_ID.toBase58());

    expect((await program.exchange(connection)).layout).toBe("current");
    chain.layoutWord = EXCHANGE_LAYOUT_NEXT;
    expect((await program.exchange(connection)).layout).toBe("next");
  });
});
