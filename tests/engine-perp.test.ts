import { describe, expect, it } from "vitest";
import { HOUSE_FEES, HOUSE_INSURANCE } from "../src/engine/memory-venue.js";
import { dollars, makeVenue, openFunded, publish } from "./helpers.js";

const PERP = "NSOL-PERP";

describe("MemoryVenue perpetuals", () => {
  it("refuses an order that would exceed initial margin", async () => {
    const { venue, clock } = makeVenue();
    await openFunded(venue, "trader", { nUSD: 100 });
    await publish(venue, clock, PERP, 100);

    // 10% initial margin means ~10x leverage; 50 SOL @ $100 needs $500 margin
    // against a $100 account.
    const result = await venue.placeOrder("trader", {
      market: PERP,
      side: "buy",
      type: "limit",
      price: dollars(100),
      size: dollars(50),
    });

    expect(result.status).toBe("rejected");
    expect(result.reason).toBe("insufficient margin");
  });

  it("accepts an order within initial margin and opens a position", async () => {
    const { venue, clock } = makeVenue();
    await openFunded(venue, "long", { nUSD: 1000 });
    await openFunded(venue, "short", { nUSD: 1000 });
    await publish(venue, clock, PERP, 100);

    await venue.placeOrder("short", {
      market: PERP,
      side: "sell",
      type: "limit",
      price: dollars(100),
      size: dollars(1),
    });
    const result = await venue.placeOrder("long", {
      market: PERP,
      side: "buy",
      type: "ioc",
      price: dollars(100),
      size: dollars(1),
    });

    expect(result.status).toBe("filled");
    const state = await venue.traderState("long");
    expect(state.positions[PERP]!.size).toBe(dollars(1));
    expect(state.positions[PERP]!.entryPrice).toBe(dollars(100));
  });

  it("reduce-only: clamps to the existing opposite position instead of opening new exposure", async () => {
    const { venue, clock } = makeVenue();
    await openFunded(venue, "long", { nUSD: 1000 });
    await openFunded(venue, "short", { nUSD: 1000 });
    await publish(venue, clock, PERP, 100);

    await venue.placeOrder("short", {
      market: PERP,
      side: "sell",
      type: "limit",
      price: dollars(100),
      size: dollars(5),
    });
    await venue.placeOrder("long", {
      market: PERP,
      side: "buy",
      type: "ioc",
      price: dollars(100),
      size: dollars(1),
    });

    await venue.placeOrder("short", {
      market: PERP,
      side: "buy",
      type: "limit",
      price: dollars(100),
      size: dollars(5),
    });
    const closeResult = await venue.placeOrder("long", {
      market: PERP,
      side: "sell",
      type: "ioc",
      price: dollars(100),
      size: dollars(3),
      reduceOnly: true,
    });

    expect(closeResult.filledSize).toBe(dollars(1));
    const state = await venue.traderState("long");
    expect(state.positions[PERP]).toBeUndefined();
  });

  it("reduce-only: refuses when there is no opposite position to reduce", async () => {
    const { venue, clock } = makeVenue();
    await openFunded(venue, "trader", { nUSD: 1000 });
    await publish(venue, clock, PERP, 100);

    const result = await venue.placeOrder("trader", {
      market: PERP,
      side: "buy",
      type: "limit",
      price: dollars(100),
      size: dollars(1),
      reduceOnly: true,
    });

    expect(result.status).toBe("rejected");
    expect(result.reason).toBe("reduce-only: no position to reduce");
  });

  it("a stale price blocks an exposure-increasing order", async () => {
    const { venue, clock } = makeVenue();
    await openFunded(venue, "trader", { nUSD: 1000 });
    await publish(venue, clock, PERP, 100);
    clock.advance(31_000); // past the market's 30s staleness limit

    const result = await venue.placeOrder("trader", {
      market: PERP,
      side: "buy",
      type: "limit",
      price: dollars(100),
      size: dollars(1),
    });

    expect(result.status).toBe("rejected");
    expect(result.reason).toBe("stale price");
  });

  it("a stale price does not block a pure reduction", async () => {
    const { venue, clock } = makeVenue();
    await openFunded(venue, "long", { nUSD: 1000 });
    await openFunded(venue, "short", { nUSD: 1000 });
    await publish(venue, clock, PERP, 100);
    await venue.placeOrder("short", {
      market: PERP,
      side: "sell",
      type: "limit",
      price: dollars(100),
      size: dollars(1),
    });
    await venue.placeOrder("long", {
      market: PERP,
      side: "buy",
      type: "ioc",
      price: dollars(100),
      size: dollars(1),
    });

    clock.advance(31_000);
    await venue.placeOrder("short", {
      market: PERP,
      side: "buy",
      type: "limit",
      price: dollars(100),
      size: dollars(1),
    });
    const result = await venue.placeOrder("long", {
      market: PERP,
      side: "sell",
      type: "ioc",
      price: dollars(100),
      size: dollars(1),
      reduceOnly: true,
    });

    expect(result.status).toBe("filled");
  });

  it("funding payments between two offsetting positions are exact opposites", async () => {
    const { venue, clock } = makeVenue({ maxFundingRateBpsPerUpdate: 10_000 });
    await openFunded(venue, "long", { nUSD: 1000 });
    await openFunded(venue, "short", { nUSD: 1000 });
    await openFunded(venue, "mm-bid", { nUSD: 1000 });
    await openFunded(venue, "mm-ask", { nUSD: 1000 });
    await publish(venue, clock, PERP, 100);

    await venue.placeOrder("short", {
      market: PERP,
      side: "sell",
      type: "limit",
      price: dollars(100),
      size: dollars(1),
    });
    await venue.placeOrder("long", {
      market: PERP,
      side: "buy",
      type: "ioc",
      price: dollars(100),
      size: dollars(1),
    });

    // A resting book away from the mark price so updateFunding sees a premium.
    await venue.placeOrder("mm-bid", {
      market: PERP,
      side: "buy",
      type: "postOnly",
      price: dollars(104),
      size: dollars(1),
    });
    await venue.placeOrder("mm-ask", {
      market: PERP,
      side: "sell",
      type: "postOnly",
      price: dollars(106),
      size: dollars(1),
    });

    await venue.updateFunding(PERP);

    const longBefore = (await venue.traderState("long")).balances.nUSD!.balance;
    const shortBefore = (await venue.traderState("short")).balances.nUSD!.balance;
    const feesBefore = (await venue.traderState(HOUSE_FEES)).balances.nUSD!.balance;

    // Touch both positions with a reduce-only trade at the entry price (above the venue's minimum
    // order value, so it fills) to settle funding. The premium book comes off first, so the touches
    // fill against each other's quotes at the entry price and realise no profit or loss.
    await venue.cancelAll("mm-bid", PERP);
    await venue.cancelAll("mm-ask", PERP);
    await venue.placeOrder("mm-bid", {
      market: PERP,
      side: "buy",
      type: "postOnly",
      price: dollars(100),
      size: dollars(0.02),
    });
    await venue.placeOrder("long", {
      market: PERP,
      side: "sell",
      type: "ioc",
      price: dollars(100),
      size: dollars(0.02),
      reduceOnly: true,
    });
    await venue.placeOrder("mm-ask", {
      market: PERP,
      side: "sell",
      type: "postOnly",
      price: dollars(100),
      size: dollars(0.02),
    });
    await venue.placeOrder("short", {
      market: PERP,
      side: "buy",
      type: "ioc",
      price: dollars(100),
      size: dollars(0.02),
      reduceOnly: true,
    });

    const longAfter = (await venue.traderState("long")).balances.nUSD!.balance;
    const shortAfter = (await venue.traderState("short")).balances.nUSD!.balance;

    // The touching trades fill at the entry price, so they realise no profit or loss; what moves
    // each balance is the funding settlement and the taker fee, and nothing leaves the sum of
    // the two traders, the insurance fund and the fee account (zero-sum).
    const insuranceBefore = dollars(10_000_000);
    const insuranceAfter = (await venue.traderState(HOUSE_INSURANCE)).balances.nUSD!.balance;
    const feesAfter = (await venue.traderState(HOUSE_FEES)).balances.nUSD!.balance;
    const longDelta = longAfter - longBefore;
    const shortDelta = shortAfter - shortBefore;
    const insuranceDelta = insuranceAfter - insuranceBefore;
    expect(longDelta + shortDelta + insuranceDelta + (feesAfter - feesBefore)).toBe(0n);
    // The positions opened, the funding moved real money, and the two payments cancel exactly.
    expect((await venue.traderState("long")).positions[PERP]?.size).toBe(dollars(0.98));
    expect((await venue.traderState("short")).positions[PERP]?.size).toBe(-dollars(0.98));
    expect(longDelta).not.toBe(0n);
    expect(shortDelta).not.toBe(0n);
    expect(feesAfter - feesBefore).toBeGreaterThan(0n);
    expect(insuranceDelta).toBe(0n);
  });

  const closeBothAfterPremium = async (
    applyFunding: boolean,
  ): Promise<{ long: bigint; short: bigint; insurance: bigint }> => {
    const { venue, clock } = makeVenue({ maxFundingRateBpsPerUpdate: 10_000 });
    await openFunded(venue, "long", { nUSD: 1000 });
    await openFunded(venue, "short", { nUSD: 1000 });
    await openFunded(venue, "mm-bid", { nUSD: 1000 });
    await openFunded(venue, "mm-ask", { nUSD: 1000 });
    await publish(venue, clock, PERP, 100);

    await venue.placeOrder("short", {
      market: PERP,
      side: "sell",
      type: "limit",
      price: dollars(100),
      size: dollars(1),
    });
    await venue.placeOrder("long", {
      market: PERP,
      side: "buy",
      type: "ioc",
      price: dollars(100),
      size: dollars(1),
    });
    await venue.placeOrder("mm-bid", {
      market: PERP,
      side: "buy",
      type: "postOnly",
      price: dollars(104),
      size: dollars(1),
    });
    await venue.placeOrder("mm-ask", {
      market: PERP,
      side: "sell",
      type: "postOnly",
      price: dollars(106),
      size: dollars(1),
    });
    if (applyFunding) await venue.updateFunding(PERP);

    await venue.placeOrder("long", {
      market: PERP,
      side: "sell",
      type: "ioc",
      price: dollars(100),
      size: dollars(1),
      reduceOnly: true,
    });
    await venue.placeOrder("short", {
      market: PERP,
      side: "buy",
      type: "ioc",
      price: dollars(110),
      size: dollars(1),
      reduceOnly: true,
    });

    return {
      long: (await venue.traderState("long")).balances.nUSD!.balance,
      short: (await venue.traderState("short")).balances.nUSD!.balance,
      insurance: (await venue.traderState(HOUSE_INSURANCE)).balances.nUSD!.balance,
    };
  };

  it("when the book trades above the mark the long pays funding and the short receives it", async () => {
    const without = await closeBothAfterPremium(false);
    const withFunding = await closeBothAfterPremium(true);

    const longChange = withFunding.long - without.long;
    const shortChange = withFunding.short - without.short;
    const insuranceChange = withFunding.insurance - without.insurance;

    expect(longChange).toBeLessThan(0n);
    expect(shortChange).toBeGreaterThan(0n);
    expect(longChange + shortChange + insuranceChange).toBe(0n);
    expect(longChange + shortChange).toBe(0n);
  });

  it("liquidation moves the position to the liquidator and the penalty favours them", async () => {
    const { venue, clock } = makeVenue();
    await openFunded(venue, "long", { nUSD: 15 });
    await openFunded(venue, "short", { nUSD: 1000 });
    await openFunded(venue, "liquidator", { nUSD: 1000 });
    await publish(venue, clock, PERP, 100);

    await venue.placeOrder("short", {
      market: PERP,
      side: "sell",
      type: "limit",
      price: dollars(100),
      size: dollars(1),
    });
    await venue.placeOrder("long", {
      market: PERP,
      side: "buy",
      type: "ioc",
      price: dollars(100),
      size: dollars(1),
    });

    // Price drops hard: long's equity falls well under the 5% maintenance
    // requirement on a 1 SOL position.
    await publish(venue, clock, PERP, 70);

    const liquidated = await venue.liquidate("liquidator", "long", PERP);
    expect(liquidated).toBe(true);

    const longState = await venue.traderState("long");
    expect(longState.positions[PERP]).toBeUndefined();
    expect(longState.balances.nUSD!.balance).toBeGreaterThanOrEqual(0n);

    const liquidatorState = await venue.traderState("liquidator");
    expect(liquidatorState.positions[PERP]!.size).toBe(dollars(1));
    // Entry price is below mark (70) by the penalty: a better deal than fair
    // mark, which is the liquidator's reward.
    expect(liquidatorState.positions[PERP]!.entryPrice).toBeLessThan(dollars(70));
  });

  it("liquidation covers negative equity from the insurance account", async () => {
    const { venue, clock } = makeVenue();
    await openFunded(venue, "long", { nUSD: 15 });
    await openFunded(venue, "short", { nUSD: 1000 });
    await openFunded(venue, "liquidator", { nUSD: 1000 });
    await publish(venue, clock, PERP, 100);

    await venue.placeOrder("short", {
      market: PERP,
      side: "sell",
      type: "limit",
      price: dollars(100),
      size: dollars(1),
    });
    await venue.placeOrder("long", {
      market: PERP,
      side: "buy",
      type: "ioc",
      price: dollars(100),
      size: dollars(1),
    });

    const longBeforeLiquidation = (await venue.traderState("long")).balances.nUSD!.balance;
    const insuranceBefore = (await venue.traderState(HOUSE_INSURANCE)).balances.nUSD!.balance;

    await publish(venue, clock, PERP, 50);
    const liquidated = await venue.liquidate("liquidator", "long", PERP);
    expect(liquidated).toBe(true);

    const longState = await venue.traderState("long");
    const insuranceAfter = (await venue.traderState(HOUSE_INSURANCE)).balances.nUSD!.balance;

    // The target's whole remaining balance (it was already deeply
    // undercollateralized) ends up with the venue's insurance account: it
    // first captures the realized loss, then tops the target back up to
    // exactly zero rather than leaving it negative.
    expect(longState.balances.nUSD!.balance).toBe(0n);
    expect(insuranceAfter - insuranceBefore).toBe(longBeforeLiquidation);
  });

  it("liquidate refuses on a stale price", async () => {
    const { venue, clock } = makeVenue();
    await openFunded(venue, "long", { nUSD: 102 });
    await openFunded(venue, "short", { nUSD: 1000 });
    await openFunded(venue, "liquidator", { nUSD: 1000 });
    await publish(venue, clock, PERP, 100);
    await venue.placeOrder("short", {
      market: PERP,
      side: "sell",
      type: "limit",
      price: dollars(100),
      size: dollars(1),
    });
    await venue.placeOrder("long", {
      market: PERP,
      side: "buy",
      type: "ioc",
      price: dollars(100),
      size: dollars(1),
    });
    await publish(venue, clock, PERP, 50);
    clock.advance(31_000);

    const liquidated = await venue.liquidate("liquidator", "long", PERP);
    expect(liquidated).toBe(false);
  });

  it("refuses liquidation of a healthy account", async () => {
    const { venue, clock } = makeVenue();
    await openFunded(venue, "long", { nUSD: 1000 });
    await openFunded(venue, "short", { nUSD: 1000 });
    await openFunded(venue, "liquidator", { nUSD: 1000 });
    await publish(venue, clock, PERP, 100);
    await venue.placeOrder("short", {
      market: PERP,
      side: "sell",
      type: "limit",
      price: dollars(100),
      size: dollars(1),
    });
    await venue.placeOrder("long", {
      market: PERP,
      side: "buy",
      type: "ioc",
      price: dollars(100),
      size: dollars(1),
    });

    const liquidated = await venue.liquidate("liquidator", "long", PERP);
    expect(liquidated).toBe(false);
  });

  describe("reduce-only orders, as the program takes them", () => {
    const longOneSol = async () => {
      const { venue, clock } = makeVenue();
      await openFunded(venue, "long", { nUSD: 1000 });
      await openFunded(venue, "short", { nUSD: 1000 });
      await publish(venue, clock, PERP, 100);
      await venue.placeOrder("short", {
        market: PERP,
        side: "sell",
        type: "limit",
        price: dollars(100),
        size: dollars(1),
      });
      await venue.placeOrder("long", {
        market: PERP,
        side: "buy",
        type: "ioc",
        price: dollars(100),
        size: dollars(1),
      });
      return venue;
    };

    it("refuses a reduce-only order that is also post-only, naming the flags", async () => {
      const venue = await longOneSol();

      const result = await venue.placeOrder("long", {
        market: PERP,
        side: "sell",
        type: "postOnly",
        price: dollars(101),
        size: dollars(1),
        reduceOnly: true,
      });

      expect(result.status).toBe("rejected");
      expect(result.reason).toContain("invalid order flags");
      expect((await venue.traderState("long")).openOrders).toHaveLength(0);
    });

    it("takes the same post-only order once it is not reduce-only", async () => {
      const venue = await longOneSol();

      const result = await venue.placeOrder("long", {
        market: PERP,
        side: "sell",
        type: "postOnly",
        price: dollars(101),
        size: dollars(1),
      });

      expect(result.status).toBe("open");
    });

    it("never rests the unfilled remainder of a reduce-only limit order", async () => {
      const venue = await longOneSol();

      const result = await venue.placeOrder("long", {
        market: PERP,
        side: "sell",
        type: "limit",
        price: dollars(101),
        size: dollars(1),
        reduceOnly: true,
      });

      expect(result.status).toBe("cancelled");
      expect(result.filledSize).toBe(0n);
      expect((await venue.traderState("long")).openOrders).toHaveLength(0);
    });
  });
});
