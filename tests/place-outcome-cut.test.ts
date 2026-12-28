import { RESULT_STATUS, type OrderResult, type Timing } from "@noirwire/orderbook";
import { describe, expect, it } from "vitest";
import { executed } from "../src/rollup/chain-types.js";
import { placedAs } from "../src/rollup/program.js";

const timing = { sentAt: 0, resultAt: 5 } as Timing;

const resultWith = (status: number, filled: bigint): OrderResult =>
  ({ status, filled, rested: 0n, orderSeq: 0n }) as OrderResult;

describe("an order result that cancelled its remainder at a limit", () => {
  it.each([
    ["the fill limit", RESULT_STATUS.remainderCancelledStepLimit, "fillLimit"],
    ["the walk limit", RESULT_STATUS.remainderCancelledWalkLimit, "walkLimit"],
  ] as const)("is a cancelled order cut at %s, and an executed one", (_name, status, cutAt) => {
    const outcome = placedAs(resultWith(status, 8n), timing);

    expect(outcome.status).toBe("cancelled");
    expect(outcome.cutAt).toBe(cutAt);
    expect(outcome.filled).toBe(8n);
    expect(executed(outcome)).toBe(true);
  });

  it.each([
    RESULT_STATUS.filled,
    RESULT_STATUS.remainderCancelled,
    RESULT_STATUS.remainderCancelledBookFull,
    RESULT_STATUS.remainderCancelledFillCheck,
  ])("is not marked as cut by the status %i", (status) => {
    expect(placedAs(resultWith(status, 1n), timing).cutAt).toBeUndefined();
  });
});
