import { ComputeBudgetInstruction, Keypair, type Connection } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { MAX_COMPUTE_UNITS, OrderKeyManager } from "@noirwire/orderbook";
import { SharedMakerCalls } from "../src/rollup/program-next-layout.js";
import { ProgramTrader } from "../src/rollup/program.js";

const PROGRAM_ID = Keypair.generate().publicKey;
const owner = Keypair.generate();

/** The compute request the trader's client attaches to every call it signs with an order key, if any. */
const computeRequestOf = (calls?: SharedMakerCalls) => {
  const trader = new ProgramTrader(
    "http://rollup.example",
    owner,
    OrderKeyManager.fresh(new Uint8Array(32).fill(5)),
    PROGRAM_ID,
    {} as Connection,
    undefined,
    calls,
  );
  const request = (trader as unknown as { client: { computeRequest?: never } }).client
    .computeRequest;
  trader.close();
  return request;
};

describe("the compute of the house seat's calls on the next layout", () => {
  it("asks for the most a transaction may have on every call, through the client's own option", () => {
    const request = computeRequestOf(new SharedMakerCalls(PROGRAM_ID));

    expect(request).toBeDefined();
    expect(ComputeBudgetInstruction.decodeSetComputeUnitLimit(request!).units).toBe(
      MAX_COMPUTE_UNITS,
    );
  });

  it("is the next layout's alone: a seat on the current layout asks for none", () => {
    expect(computeRequestOf()).toBeUndefined();
  });
});
