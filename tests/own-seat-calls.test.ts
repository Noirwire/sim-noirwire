import { Keypair, type Connection, type TransactionInstruction } from "@solana/web3.js";
import {
  InstructionsV4,
  OrderKeyManager,
  POOL_PAGE_NUMBERS,
  RESULT_MARGIN_MODE,
  RESULT_MOVE_ISOLATED,
  TransactionFailed,
  VaultInstructionsV4,
  type OrderResult,
} from "@noirwire/orderbook";
import { describe, expect, it } from "vitest";
import {
  NextLayoutIsolated,
  NextLayoutVault,
  NextLayoutWithdrawals,
  OwnSeatCalls,
} from "../src/rollup/program-next-layout.js";
import { ProgramTrader } from "../src/rollup/program.js";

const PROGRAM_ID = Keypair.generate().publicKey;
const owner = Keypair.generate();
const wallet = Keypair.generate().publicKey;
const token = { mint: Keypair.generate().publicKey, custodyNonce: 11n };
const tokenRef = { mint: token.mint.toBase58(), custodyNonce: "11" };
const COLLATERAL = { collateral: true } as const;

const same = (built: TransactionInstruction, expected: TransactionInstruction) => {
  expect(built.data).toEqual(expected.data);
  expect(built.keys.map((key) => key.pubkey.toBase58())).toEqual(
    expected.keys.map((key) => key.pubkey.toBase58()),
  );
};

const callsWith = (poolPages: number[] | undefined): OwnSeatCalls => {
  const calls = new OwnSeatCalls(PROGRAM_ID);
  calls.pages([0, 1], poolPages, [], []);
  return calls;
};

describe("what a seat of its own signs with on the next layout", () => {
  const next = new InstructionsV4(PROGRAM_ID);
  const vault = new VaultInstructionsV4(PROGRAM_ID);

  it("withdraws to the owner's wallet naming the principal once the pool is on", () => {
    same(
      callsWith(POOL_PAGE_NUMBERS).withdrawToWallet(owner.publicKey, wallet, token, 5n),
      next.withdraw(
        owner.publicKey,
        wallet,
        token,
        COLLATERAL,
        5n,
        [0, 1],
        POOL_PAGE_NUMBERS,
        true,
      ),
    );
  });

  it("withdraws without naming the principal while the pool is off", () => {
    same(
      callsWith(undefined).withdrawToWallet(owner.publicKey, wallet, token, 5n),
      next.withdraw(owner.publicKey, wallet, token, COLLATERAL, 5n, [0, 1], undefined, false),
    );
  });

  it("deposits from the owner's wallet naming the principal only once the pool is on", () => {
    same(
      callsWith(POOL_PAGE_NUMBERS).depositFromWallet(owner.publicKey, wallet, token, 5n),
      next.deposit(owner.publicKey, wallet, token, owner.publicKey, COLLATERAL, 5n, true),
    );
    same(
      callsWith(undefined).depositFromWallet(owner.publicKey, wallet, token, 5n),
      next.deposit(owner.publicKey, wallet, token, owner.publicKey, COLLATERAL, 5n, false),
    );
  });

  it("asks the vault for a deposit and closes its epoch valued against the pages", () => {
    const calls = callsWith(POOL_PAGE_NUMBERS);
    const pages = { riskPages: [0, 1], poolPages: POOL_PAGE_NUMBERS };
    same(
      calls.requestVaultDeposit(owner.publicKey, 3, 50n),
      vault.requestDeposit(owner.publicKey, 3, 50n, pages),
    );
    same(calls.closeVaultEpoch(owner.publicKey), vault.closeEpoch(owner.publicKey, pages));
    same(calls.claimFromVault(owner.publicKey, 3), vault.claim(owner.publicKey, 3));
    same(
      calls.requestVaultWithdraw(owner.publicKey, 9n),
      vault.requestWithdraw(owner.publicKey, 9n),
    );
  });
});

const result = (fields: Partial<OrderResult>): OrderResult => ({
  clientOrderId: 7n,
  orderSeq: 0n,
  filled: 0n,
  filledNotional: 0n,
  rested: 0n,
  cancelled: 0n,
  fee: 0n,
  kind: RESULT_MOVE_ISOLATED,
  status: 0,
  code: 0,
  ...fields,
});

/** A trader whose client is a stand-in that answers each call with what the test gives it. */
const traderWith = (client: Record<string, unknown>) => {
  const trader = new ProgramTrader(
    "http://rollup.example",
    owner,
    OrderKeyManager.fresh(new Uint8Array(32).fill(5)),
    PROGRAM_ID,
    {} as Connection,
    undefined,
    new OwnSeatCalls(PROGRAM_ID),
  );
  trader.close();
  Object.assign(trader, { closed: false, client });
  return trader;
};

const refusedWith = (code: number) =>
  new TransactionFailed("signature", { InstructionError: [0, { Custom: code }] });

/** A rollup connection that says every transaction executed with `err`. */
const connectionAnswering = (err: unknown) => ({
  getLatestBlockhash: async () => ({
    blockhash: Keypair.generate().publicKey.toBase58(),
    lastValidBlockHeight: 1,
  }),
  sendRawTransaction: async () => "signature",
  onSignature: (_signature: string, done: (result: { err: unknown }) => void) => {
    done({ err });
    return 1;
  },
  removeSignatureListener: async () => undefined,
});

describe("an isolated trader's margin calls, through the client's own calls for them", () => {
  it("switches the market's margin mode with the client's call", async () => {
    const asked: { marketId: number; isolated: boolean }[] = [];
    const trader = traderWith({
      setMarginMode: async (marketId: number, isolated: boolean) => {
        asked.push({ marketId, isolated });
        return result({ kind: RESULT_MARGIN_MODE, filled: isolated ? 1n : 0n });
      },
    });
    const isolated = new NextLayoutIsolated(trader, callsWith(undefined), 9);

    expect(await isolated.setMode(true)).toEqual({ switched: true });
    expect(await isolated.setMode(false)).toEqual({ switched: true });
    expect(asked).toEqual([
      { marketId: 9, isolated: true },
      { marketId: 9, isolated: false },
    ]);
  });

  it("moves margin with the client's call, and reads the bucket's cash from its result", async () => {
    const asked: { marketId: number; amount: bigint }[] = [];
    const trader = traderWith({
      moveIsolated: async (marketId: number, amount: bigint) => {
        asked.push({ marketId, amount });
        return result({ filled: BigInt.asUintN(64, -25n) });
      },
    });

    const moved = await new NextLayoutIsolated(trader, callsWith(undefined), 9).move(-40n);

    expect(moved).toEqual({ cash: -25n });
    expect(asked).toEqual([{ marketId: 9, amount: -40n }]);
  });

  it("names the program's refusal of a margin mode switch", async () => {
    const trader = traderWith({
      setMarginMode: async () => {
        throw refusedWith(6235);
      },
    });

    expect(await new NextLayoutIsolated(trader, callsWith(undefined), 9).setMode(true)).toEqual({
      refused: "MarginModeLocked (6235)",
    });
  });

  it("tells a move out above what the bucket allows from any other refusal", async () => {
    const codes = [6237, 6240];
    const trader = traderWith({
      moveIsolated: async () => {
        throw refusedWith(codes.shift()!);
      },
    });
    const isolated = new NextLayoutIsolated(trader, callsWith(undefined), 9);

    expect(await isolated.move(-40n)).toEqual({
      refused: "IsolatedBucketShort (6237)",
      bucketShort: true,
    });
    expect(await isolated.move(40n)).toEqual({
      refused: "IsolatedInflowClosed (6240)",
      bucketShort: false,
    });
  });
});

describe("a seat's calls that the owner signs", () => {
  it("tells a withdrawal the profit wait holds back from any other refusal, and one that landed", async () => {
    const answers: unknown[] = [
      { InstructionError: [0, { Custom: 6311 }] },
      { InstructionError: [0, { Custom: 6313 }] },
      null,
    ];
    const trader = traderWith({});
    const withdrawals = new NextLayoutWithdrawals(
      trader,
      callsWith(POOL_PAGE_NUMBERS),
      9,
      tokenRef,
      async () => undefined,
      { solana: {} as Connection, payer: Keypair.generate(), validator: wallet },
    );
    const withdraw = async () => {
      Object.assign(trader, { client: { connection: connectionAnswering(answers.shift()) } });
      return withdrawals.withdraw(5n);
    };

    expect(await withdraw()).toEqual({ refused: "ProfitWaiting (6311)", profitWaiting: true });
    expect(await withdraw()).toEqual({ refused: "PrincipalUnnamed (6313)", profitWaiting: false });
    expect(await withdraw()).toEqual({ landed: true });
  });

  it("tells a vault claim with nothing owed from any other refusal", async () => {
    const trader = traderWith({
      connection: connectionAnswering({ InstructionError: [0, { Custom: 6258 }] }),
    });
    const vault = new NextLayoutVault(trader, callsWith(POOL_PAGE_NUMBERS), 9);
    Object.assign(vault, { seat: 3 });

    expect(await vault.claim()).toEqual({
      refused: "VaultNothingPending (6258)",
      nothingPending: true,
    });

    Object.assign(trader, {
      client: { connection: connectionAnswering({ InstructionError: [0, { Custom: 6261 }] }) },
    });
    expect(await vault.closeEpoch()).toEqual({
      refused: "VaultCutoff (6261)",
      nothingPending: false,
    });
  });
});
