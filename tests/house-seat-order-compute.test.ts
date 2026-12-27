import {
  ComputeBudgetInstruction,
  ComputeBudgetProgram,
  Keypair,
  type Connection,
  type TransactionInstruction,
} from "@solana/web3.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_COMPUTE_UNITS,
  OrderKeyManager,
  TraderClient,
  VaultInstructionsV4,
  randomSecret,
} from "@noirwire/orderbook";
import { SharedMakerCalls } from "../src/rollup/program-next-layout.js";
import { ProgramTrader } from "../src/rollup/program.js";

/** What the client's keyed call is handed: the instructions it would sign for one order. */
type Build = (use: unknown, clientOrderId: bigint, expiresAt: bigint) => TransactionInstruction[];

/** The client's private steps an order goes through, stood in for so nothing reaches a network. */
const clientSteps = TraderClient.prototype as unknown as {
  checkAgainstMarket(): Promise<void>;
  perpMarkets(): Promise<number[]>;
  keyedCall(kind: number, expirySeconds: number, waits: unknown, build: Build): Promise<unknown>;
};

const PROGRAM_ID = Keypair.generate().publicKey;
const owner = Keypair.generate();
const anyKey = Keypair.generate().publicKey;
/** The first eight bytes of an instruction's data name it. */
const SHARED_ORDER = new VaultInstructionsV4(PROGRAM_ID)
  .placeSharedOrder(
    {
      orderKey: anyKey,
      owner: anyKey,
      expiresAt: 0n,
      replacement: anyKey,
      clientOrderId: 0n,
      marketId: 0,
      riskPages: [0],
      withExt: false,
    },
    0,
    { side: 0, orderType: 1, price: 1n, size: 1n, reduceOnly: false, secret: randomSecret() },
  )
  .data.subarray(0, 8);

afterEach(() => vi.restoreAllMocks());

/** The instructions a trader would sign for one quote, captured where the client builds them. */
const signedForOneQuote = async (calls?: SharedMakerCalls): Promise<TransactionInstruction[]> => {
  vi.spyOn(clientSteps, "checkAgainstMarket").mockResolvedValue();
  vi.spyOn(clientSteps, "perpMarkets").mockResolvedValue([0, 1]);
  let built: TransactionInstruction[] = [];
  vi.spyOn(clientSteps, "keyedCall").mockImplementation(async (_kind, _expiry, _waits, build) => {
    const key = Keypair.generate();
    built = build({ keypair: key, replacement: key }, 7n, 1_700_000_100n);
    throw new Error("captured before signing");
  });
  const trader = new ProgramTrader(
    "http://rollup.example",
    owner,
    OrderKeyManager.fresh(new Uint8Array(32).fill(5)),
    PROGRAM_ID,
    {} as Connection,
    undefined,
    calls,
  );
  await expect(
    trader.place(1, {
      side: "buy",
      type: "postOnly",
      price: 100n,
      size: 1n,
      reduceOnly: false,
      secret: randomSecret(),
    }),
  ).rejects.toThrow("captured before signing");
  trader.close();
  return built;
};

describe("a quote of the house seat on the next layout", () => {
  it("asks for the most compute a transaction may have, ahead of the shared order", async () => {
    const calls = new SharedMakerCalls(PROGRAM_ID);
    calls.seatedAt(3);
    calls.pages([0], undefined, []);

    const built = await signedForOneQuote(calls);

    expect(built).toHaveLength(2);
    expect(built[0].programId.equals(ComputeBudgetProgram.programId)).toBe(true);
    expect(ComputeBudgetInstruction.decodeSetComputeUnitLimit(built[0]).units).toBe(
      MAX_COMPUTE_UNITS,
    );
    expect(built[1].programId.equals(PROGRAM_ID)).toBe(true);
    expect(built[1].data.subarray(0, 8)).toEqual(SHARED_ORDER);
  });

  it("is the only order that does: a seat on the current layout sends its order alone", async () => {
    const built = await signedForOneQuote();

    expect(built).toHaveLength(1);
    expect(built[0].programId.equals(PROGRAM_ID)).toBe(true);
  });
});
