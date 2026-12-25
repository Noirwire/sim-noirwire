import { describe, expect, it } from "vitest";
import { SCALE } from "../src/engine/money.js";
import type { SharedOrderRequest } from "../src/markets/program-adapter.js";
import type { FakeProgram } from "./program-fake.js";
import { freshProgram, usd } from "./program-helpers.js";

const BTC = 1;
const ETH = 2;

const rest = async (
  program: FakeProgram,
  order: Partial<SharedOrderRequest> = {},
): Promise<string> => {
  program.markets.get(order.marketId ?? BTC)!.maxOrderNotional = 100_000n * SCALE;
  const result = await program.placeSharedPostOnly({
    marketId: BTC,
    side: "buy",
    price: usd(60_000),
    size: usd(0.1),
    ...order,
  });
  if (!result.accepted) throw new Error(`refused: ${result.reason}`);
  return result.orderId;
};

describe("the fake program's fill rule", () => {
  it("clips an opening fill so initial margin holds after it, and no further", async () => {
    const program = freshProgram();
    const id = await rest(program);
    expect(program.fill(id)).toBe(usd(0.05));
    expect(program.equity()).toBeGreaterThanOrEqual(program.initialMargin());
    expect(program.initialMargin()).toBe(600n * SCALE);
  });

  it("ends an order at its first fill, however little of it filled", async () => {
    const program = freshProgram();
    const id = await rest(program, { size: usd(0.01) });
    expect(program.fill(id, usd(0.004))).toBe(usd(0.004));
    expect(program.orders.has(id)).toBe(false);
  });

  it("removes an order whose fill is clipped to zero", async () => {
    const program = freshProgram();
    const first = await rest(program);
    const next = await rest(program, { size: usd(0.01) });
    program.fill(first);
    expect(program.fill(next)).toBe(0n);
    expect(program.orders.has(next)).toBe(false);
  });

  it("clips a fill that cuts a position too: only sizes after which margin holds go through", () => {
    const program = freshProgram();
    program.positions.set(BTC, { size: usd(0.1), entry: usd(60_000) });
    program.markets.get(BTC)!.price = usd(55_000);
    expect(program.equity()).toBeLessThan(program.initialMargin());
    const cut = (orderId: string, size: bigint) =>
      program.orders.set(orderId, {
        orderId,
        marketId: BTC,
        side: "sell",
        price: usd(55_010),
        size,
      });
    cut("part", usd(0.05));
    cut("whole", usd(0.1));
    expect(program.fill("part")).toBe(0n);
    expect(program.orders.has("part")).toBe(false);
    expect(program.positionOf(BTC)).toBe(usd(0.1));
    expect(program.fill("whole")).toBe(usd(0.1));
    expect(program.positionOf(BTC)).toBe(0n);
  });

  it("fills nothing while a market held has no fresh price, and removes the order", async () => {
    const program = freshProgram();
    program.positions.set(ETH, { size: usd(0.1), entry: usd(3_000) });
    const id = await rest(program, { size: usd(0.01) });
    program.markets.get(ETH)!.fresh = false;
    expect(program.fill(id)).toBe(0n);
    expect(program.orders.has(id)).toBe(false);
  });

  it("in a closed session fills only toward flat, and passes over an order that cannot cut, which stays", async () => {
    const program = freshProgram();
    program.positions.set(BTC, { size: usd(-0.02), entry: usd(60_000) });
    const cuts = await rest(program, { size: usd(0.05) });
    const adds = await rest(program, { side: "sell", price: usd(60_010), size: usd(0.01) });
    program.markets.get(BTC)!.session = "closed";
    expect(program.fill(cuts)).toBe(usd(0.02));
    expect(program.positionOf(BTC)).toBe(0n);
    expect(program.orders.has(cuts)).toBe(false);
    expect(program.fill(adds)).toBe(0n);
    expect(program.orders.has(adds)).toBe(true);
  });
});

describe("the fake program's placement rule", () => {
  const order = (overrides: Partial<SharedOrderRequest> = {}): SharedOrderRequest => ({
    marketId: BTC,
    side: "buy",
    price: usd(59_000),
    size: usd(0.001),
    ...overrides,
  });

  it("refuses every order in a session that is not open, even one that cuts the position", async () => {
    const program = freshProgram();
    program.positions.set(BTC, { size: usd(0.01), entry: usd(60_000) });
    const cutting = order({ side: "sell", price: usd(60_010) });
    program.markets.get(BTC)!.session = "closed";
    expect(await program.placeSharedPostOnly(cutting)).toMatchObject({ reason: "closed-session" });
    program.markets.get(BTC)!.session = "reopening";
    expect(await program.placeSharedPostOnly(cutting)).toMatchObject({ reason: "closed-session" });
  });

  it("looks only at the order's own market for a fresh price", async () => {
    const program = freshProgram();
    program.positions.set(ETH, { size: usd(0.1), entry: usd(3_000) });
    program.markets.get(ETH)!.fresh = false;
    expect(await program.placeSharedPostOnly(order())).toMatchObject({ accepted: true });
    program.markets.get(BTC)!.fresh = false;
    expect(await program.placeSharedPostOnly(order())).toMatchObject({ reason: "stale-price" });
  });

  it("holds the show cap exactly: an order at the cap rests, one atom more is refused", async () => {
    const program = freshProgram();
    program.markets.get(BTC)!.maxOrderNotional = 59n * SCALE;
    expect(await program.placeSharedPostOnly(order())).toMatchObject({ accepted: true });
    program.markets.get(BTC)!.maxOrderNotional = 59n * SCALE - 1n;
    expect(await program.placeSharedPostOnly(order())).toMatchObject({ reason: "show-cap" });
  });

  it("refuses an order off the tick, off the lot or under the least notional", async () => {
    const program = freshProgram();
    expect(await program.placeSharedPostOnly(order({ price: usd(59_000) + 1n }))).toMatchObject({
      reason: "bad-grid",
    });
    expect(await program.placeSharedPostOnly(order({ size: usd(0.001) + 1n }))).toMatchObject({
      reason: "bad-grid",
    });
    expect(await program.placeSharedPostOnly(order({ size: usd(0.0001) }))).toMatchObject({
      accepted: true,
    });
    program.markets.get(BTC)!.minOrderNotional = 10n * SCALE;
    expect(await program.placeSharedPostOnly(order({ size: usd(0.0001) }))).toMatchObject({
      reason: "bad-grid",
    });
  });

  it("counts the order limit per market", async () => {
    const program = freshProgram();
    program.markets.get(BTC)!.maxOpenOrders = 3;
    for (let at = 0; at < 3; at += 1) {
      expect(await program.placeSharedPostOnly(order())).toMatchObject({ accepted: true });
    }
    expect(await program.placeSharedPostOnly(order())).toMatchObject({ reason: "order-limit" });
    const elsewhere = order({ marketId: ETH, price: usd(2_990), size: usd(0.01) });
    expect(await program.placeSharedPostOnly(elsewhere)).toMatchObject({ accepted: true });
  });

  it("refuses an order whose one-lot fill would leave the account short of initial margin", async () => {
    const program = freshProgram();
    program.positions.set(BTC, { size: usd(0.05), entry: usd(60_000) });
    expect(program.equity()).toBe(program.initialMargin());
    expect(await program.placeSharedPostOnly(order({ price: usd(60_000) }))).toMatchObject({
      reason: "rejected",
      detail: "InsufficientMargin",
    });
    const cutting = order({ side: "sell", price: usd(60_010) });
    expect(await program.placeSharedPostOnly(cutting)).toMatchObject({ accepted: true });
  });
});
