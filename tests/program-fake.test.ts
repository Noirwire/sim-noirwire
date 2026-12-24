import { describe, expect, it } from "vitest";
import { SCALE } from "../src/engine/money.js";
import type { SharedOrderRequest } from "../src/markets/program-adapter.js";
import type { FakeProgram } from "./program-fake.js";
import { freshProgram, usd } from "./program-helpers.js";

const BTC = 1;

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
    program.markets.get(BTC)!.maxOrderNotional = 100_000n * SCALE;
    const id = await rest(program);
    const filled = program.fill(id);
    expect(filled).toBe(usd(0.05));
    expect(program.equity()).toBeGreaterThanOrEqual(program.initialMargin());
    expect(program.initialMargin()).toBe(600n * SCALE);
    expect(program.orders.get(id)?.size).toBe(usd(0.05));
  });

  it("removes an order whose fill is clipped to zero", async () => {
    const program = freshProgram();
    program.markets.get(BTC)!.maxOrderNotional = 100_000n * SCALE;
    program.fill(await rest(program));
    const next = await rest(program, { size: usd(0.01) });
    expect(program.fill(next)).toBe(0n);
    expect(program.orders.has(next)).toBe(false);
  });

  it("never clips a fill that only cuts a position, even with margin already broken", async () => {
    const program = freshProgram();
    program.positions.set(BTC, { size: usd(0.1), entry: usd(60_000) });
    program.markets.get(BTC)!.price = usd(55_000);
    expect(program.equity()).toBeLessThan(program.initialMargin());
    const id = await rest(program, { side: "sell", price: usd(55_010), size: usd(0.1) });
    expect(program.fill(id)).toBe(usd(0.1));
    expect(program.positionOf(BTC)).toBe(0n);
  });

  it("fills nothing while the market or any market held has no fresh price", async () => {
    const program = freshProgram();
    program.positions.set(2, { size: usd(0.1), entry: usd(3_000) });
    const id = await rest(program, { size: usd(0.01) });
    program.markets.get(2)!.fresh = false;
    expect(program.fill(id)).toBe(0n);
  });

  it("lets only the part that cuts a position through in a closed session", async () => {
    const program = freshProgram();
    program.positions.set(BTC, { size: usd(-0.02), entry: usd(60_000) });
    const id = await rest(program, { size: usd(0.05) });
    program.markets.get(BTC)!.session = "closed";
    expect(program.fill(id)).toBe(usd(0.02));
    expect(program.positionOf(BTC)).toBe(0n);
  });
});

describe("the fake program's placement rule", () => {
  it("refuses a stale price, an opening order in a closed session, a show cap breach, an off-grid order and a 57th order", async () => {
    const program = freshProgram();
    const place = async (order: Partial<SharedOrderRequest>) =>
      program.placeSharedPostOnly({
        marketId: BTC,
        side: "buy",
        price: usd(59_000),
        size: usd(0.001),
        ...order,
      });
    program.markets.get(BTC)!.fresh = false;
    expect(await place({})).toMatchObject({ reason: "stale-price" });
    program.markets.get(BTC)!.fresh = true;
    program.markets.get(BTC)!.session = "closed";
    expect(await place({})).toMatchObject({ reason: "closed-session" });
    program.markets.get(BTC)!.session = "open";
    expect(await place({ size: usd(1) })).toMatchObject({ reason: "show-cap" });
    expect(await place({ price: usd(59_000) + 1n })).toMatchObject({ reason: "bad-grid" });
    for (let at = 0; at < 56; at += 1) expect(await place({})).toMatchObject({ accepted: true });
    expect(await place({})).toMatchObject({ reason: "order-limit" });
  });
});
