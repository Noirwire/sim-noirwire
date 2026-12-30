import { Keypair, type Connection, type TransactionInstruction } from "@solana/web3.js";
import { describe, expect, it, vi } from "vitest";

/** What the stand-in view bytes hold: the positions of the seat's slots, and the one in the pool. */
const viewBytes = vi.hoisted(() => ({
  positions: [] as { marketId: number; base: bigint }[],
  pooled: null as { marketId: number; base: bigint } | null,
}));

vi.mock("@noirwire/orderbook", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@noirwire/orderbook")>();
  return {
    ...actual,
    decodeView: () => ({ snapshot: { seat: { positions: viewBytes.positions } } }),
    viewOverflow: () => ({ overflowCount: 0, position: viewBytes.pooled }),
  };
});

import {
  EXIT_KIND,
  EXIT_VIEW_FLAG,
  EXIT_WHOLE,
  InstructionsV4,
  OrderKeyManager,
  RESULT_STATUS,
  TRIGGER_RESULT_KIND,
  type ExitLine,
  type ExitSpec,
  type OrderKeyCall,
  type OrderResult,
} from "@noirwire/orderbook";
import { ExitTraderCalls, type OrderWithExits } from "../src/rollup/program-next-layout.js";
import { ProgramTrader } from "../src/rollup/program.js";

const PROGRAM_ID = Keypair.generate().publicKey;
const owner = Keypair.generate();
/** The bytes of a receipt secret, as the program takes it. */
const SECRET_LEN = 16;

const call: OrderKeyCall = {
  orderKey: Keypair.generate().publicKey,
  owner: owner.publicKey,
  expiresAt: 100n,
  replacement: Keypair.generate().publicKey,
  clientOrderId: 7n,
  marketId: 9,
  riskMarkets: [0, 9],
};

const spec: ExitSpec = {
  kind: EXIT_KIND.stopLoss,
  flags: EXIT_WHOLE,
  trigger: 90_000n,
  secret: new Uint8Array(SECRET_LEN).fill(3),
};

const order: OrderWithExits = {
  side: 0,
  orderType: 2,
  price: 101_000n,
  size: 40n,
  reduceOnly: false,
  secret: new Uint8Array(SECRET_LEN).fill(1),
  expiry: 0n,
};

const same = (built: TransactionInstruction, expected: TransactionInstruction) => {
  expect(built.data).toEqual(expected.data);
  expect(built.keys.map((key) => key.pubkey.toBase58())).toEqual(
    expected.keys.map((key) => key.pubkey.toBase58()),
  );
};

describe("what an exit trader signs with on the next layout", () => {
  const calls = new ExitTraderCalls(PROGRAM_ID);
  calls.pages([0, 1], undefined, [9], [0, 9]);
  const valued = { ...call, riskPages: [0, 1], poolPages: undefined, withExt: true };
  const next = new InstructionsV4(PROGRAM_ID);

  it("sends an order with the exits it carries, valued against the pages the root record lists", () => {
    same(
      calls.placeOrder(call, { ...order, exits: [spec] }),
      next.placeOrder(valued, order, [spec]),
    );
  });

  it("sends an order that carries none as the next layout's plain order", () => {
    same(calls.placeOrder(call, order), next.placeOrder(valued, order));
  });

  it("cancels one exit by its handle", () => {
    same(calls.cancelTrigger(call, 4_294_967_298), next.cancelTrigger(valued, 4_294_967_298n));
  });

  it("names a spot market's own risk page alone on an order there", () => {
    const spot = new ExitTraderCalls(PROGRAM_ID);
    spot.pages([0], undefined, [], [0, 1]);
    same(
      spot.placeOrder(call, order),
      next.placeOrder({ ...call, riskPages: [1], poolPages: undefined, withExt: false }, order),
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
  kind: TRIGGER_RESULT_KIND.setTrigger,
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
    new ExitTraderCalls(PROGRAM_ID),
  );
  trader.close();
  Object.assign(trader, { closed: false, client });
  return trader;
};

const exitOrder = {
  side: "buy" as const,
  type: "ioc" as const,
  price: 101_000n,
  size: 40n,
  reduceOnly: false,
  secret: new Uint8Array(32),
};

describe("an exit trader's order that carries exits", () => {
  it("hands the exits to the builder inside the order and reads what became of each, in the order given", async () => {
    const sent: OrderWithExits[] = [];
    const placed = result({ kind: 1, status: RESULT_STATUS.filled, filled: 40n });
    const trader = traderWith({
      placeOrder: async (_marketId: number, input: OrderWithExits) => {
        sent.push(input);
        return {
          outcome: "placed",
          clientOrderId: 7n,
          result: placed,
          secret: input.secret,
          sentAt: 0,
          resultAt: 1,
          view: {
            results: [
              result({ status: RESULT_STATUS.refused, code: 208 }),
              result({ orderSeq: 0n }),
              result({ orderSeq: 4_294_967_298n }),
              result({ clientOrderId: 6n, orderSeq: 55n }),
              placed,
            ],
          },
        };
      },
    });

    const outcome = await trader.place(9, {
      ...exitOrder,
      exits: [
        { kind: "takeProfit", whole: false, shareBps: 2_500, trigger: 103_000n },
        { kind: "takeProfit", whole: false, shareBps: 1_000, trigger: 104_000n },
        { kind: "stopLoss", whole: true, trigger: 99_000n },
      ],
    });

    expect(
      sent[0]!.exits!.map(({ kind, flags, shareBps, trigger }) => ({
        kind,
        flags,
        shareBps,
        trigger,
      })),
    ).toEqual([
      { kind: EXIT_KIND.takeProfit, flags: 0, shareBps: 2_500, trigger: 103_000n },
      { kind: EXIT_KIND.takeProfit, flags: 0, shareBps: 1_000, trigger: 104_000n },
      { kind: EXIT_KIND.stopLoss, flags: EXIT_WHOLE, shareBps: undefined, trigger: 99_000n },
    ]);
    expect(outcome.status).toBe("filled");
    expect(outcome.exits).toEqual([
      { handle: 4_294_967_298n },
      { handle: null },
      { handle: null, refused: "HeapBestEffortFull (208)" },
    ]);
  });

  it("leaves the exits out when the view no longer holds all their results", async () => {
    const placed = result({ kind: 1, status: RESULT_STATUS.filled, filled: 40n });
    const trader = traderWith({
      placeOrder: async () => ({
        outcome: "placed",
        clientOrderId: 7n,
        result: placed,
        secret: new Uint8Array(32),
        sentAt: 0,
        resultAt: 1,
        view: { results: [result({ orderSeq: 12n })] },
      }),
    });

    const outcome = await trader.place(9, {
      ...exitOrder,
      exits: [
        { kind: "stopLoss", whole: true, trigger: 99_000n },
        { kind: "takeProfit", whole: true, trigger: 103_000n },
      ],
    });

    expect(outcome.exits).toBeUndefined();
  });

  it("sends an order without exits as before", async () => {
    const sent: OrderWithExits[] = [];
    const trader = traderWith({
      placeOrder: async (_marketId: number, input: OrderWithExits) => {
        sent.push(input);
        return { outcome: "expired", clientOrderId: 7n, secret: input.secret, sentAt: 0, view: {} };
      },
    });

    const outcome = await trader.place(9, exitOrder);

    expect("exits" in sent[0]!).toBe(false);
    expect(outcome.status).toBe("expired");
    expect(outcome.exits).toBeUndefined();
  });
});

describe("an exit trader's calls on its exits", () => {
  const line = (fields: Partial<ExitLine>): ExitLine => ({
    kind: EXIT_KIND.takeProfit,
    state: 1,
    flags: EXIT_VIEW_FLAG.parentDone,
    shareBps: 2_500,
    trigger: 103_000n,
    worst: 0n,
    expiry: 0n,
    parentSeq: 0n,
    lots: 0,
    executed: 0,
    cum: 40,
    armed: 0,
    handle: 3n,
    ...fields,
  });

  const listingTrader = (view: { data: Uint8Array } | null) =>
    traderWith({
      listExits: async () => ({
        ...result({}),
        exits: [
          line({}),
          line({ kind: EXIT_KIND.stopLoss, flags: EXIT_VIEW_FLAG.whole, shareBps: 0, handle: 4n }),
        ],
      }),
      reader: { getAccountInfo: async () => view },
      addresses: { view: () => owner.publicKey },
      owner: owner.publicKey,
    });

  it("lists each exit in plain terms, with the position the listing wrote", async () => {
    viewBytes.positions = [
      { marketId: 2, base: 5n },
      { marketId: 9, base: -40n },
    ];

    const listing = await listingTrader({ data: new Uint8Array(8) }).listExits(9);

    expect(listing.position).toBe(-40n);
    expect(listing.exits).toEqual([
      {
        handle: 3n,
        kind: "takeProfit",
        trigger: 103_000n,
        shareBps: 2_500,
        whole: false,
        parentDone: true,
        lots: 0,
        executed: 0,
        cum: 40,
      },
      {
        handle: 4n,
        kind: "stopLoss",
        trigger: 103_000n,
        shareBps: 0,
        whole: true,
        parentDone: false,
        lots: 0,
        executed: 0,
        cum: 40,
      },
    ]);
  });

  it("reads a position held in the pool, and none on a market the seat does not hold", async () => {
    viewBytes.positions = [];
    viewBytes.pooled = { marketId: 9, base: 12n };
    const trader = listingTrader({ data: new Uint8Array(8) });

    expect((await trader.listExits(9)).position).toBe(12n);
    expect((await trader.listExits(3)).position).toBe(0n);
    viewBytes.pooled = null;
  });

  it("fails a listing whose view it cannot read", async () => {
    await expect(listingTrader(null).listExits(9)).rejects.toThrow(
      "the seat's view is not readable",
    );
  });

  it("gives the new handle of a replaced exit, or the refusal by name", async () => {
    const answers = [
      result({ orderSeq: 21n }),
      result({ status: RESULT_STATUS.refused, code: 205 }),
    ];
    const trader = traderWith({ replaceExit: async () => answers.shift() });
    const exit = { kind: "stopLoss" as const, whole: false, lots: 10, trigger: 98_000n };

    expect(await trader.replaceExit(9, 3n, exit)).toEqual({ handle: 21n });
    expect(await trader.replaceExit(9, 3n, exit)).toEqual({ refused: "ExitNotFound (205)" });
  });

  it("cancels one exit by its handle, and says when the program had none", async () => {
    const kinds: number[] = [];
    const answers = [
      result({ cancelled: 1n }),
      result({ status: RESULT_STATUS.refused, code: 205 }),
    ];
    const trader = traderWith({
      cancelTrigger: async (_marketId: number, handle: number) => {
        kinds.push(handle);
        return answers.shift();
      },
    });

    expect(await trader.cancelExit(9, 4_294_967_298n)).toBe(true);
    expect(await trader.cancelExit(9, 4_294_967_298n)).toBe(false);
    expect(kinds).toEqual([4_294_967_298, 4_294_967_298]);
  });

  it("counts the exits taken back at once", async () => {
    const trader = traderWith({ cancelExits: async () => result({ cancelled: 3n }) });

    expect(await trader.cancelExits(9)).toBe(3);
  });
});
