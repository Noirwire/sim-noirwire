import { describe, expect, it } from "vitest";
import { withBotTracking } from "../src/bots/instrumented-venue.js";
import { StatsTracker } from "../src/data/stats.js";
import { dollars, makeVenue, openFunded } from "./helpers.js";

const SPOT = "NSOL-NUSD";

describe("bot vs. user fill classification", () => {
  it("classifies a bot taker's own fill as bot activity, not user, the moment it happens", async () => {
    const { venue } = makeVenue();
    await openFunded(venue, "bot:maker:test", { SOL: 5 });
    await openFunded(venue, "bot:taker:test", { nUSD: 1000 });

    const stats = new StatsTracker();
    const botVenue = withBotTracking(venue, stats);

    await botVenue.placeOrder("bot:maker:test", {
      market: SPOT,
      side: "sell",
      type: "limit",
      price: dollars(100),
      size: dollars(1),
    });
    // The fill happens inside this very call, synchronously, before it
    // returns - a registry populated only after the call resolves would
    // have missed it (the regression this test guards against).
    await botVenue.placeOrder("bot:taker:test", {
      market: SPOT,
      side: "buy",
      type: "ioc",
      price: dollars(100),
      size: dollars(1),
    });

    const snapshot = stats.snapshot(0);
    expect(snapshot.bot.fills).toBe(1);
    expect(snapshot.user.fills).toBe(0);
    expect(snapshot.bot.volume).toBe(dollars(100));
  });

  it("does not attribute a fill to bot activity just because the resting side was a bot", async () => {
    const { venue } = makeVenue();
    await openFunded(venue, "bot:maker:test", { SOL: 5 });
    await openFunded(venue, "a-real-user", { nUSD: 1000 });

    const stats = new StatsTracker();
    const botVenue = withBotTracking(venue, stats);

    await botVenue.placeOrder("bot:maker:test", {
      market: SPOT,
      side: "sell",
      type: "limit",
      price: dollars(100),
      size: dollars(1),
    });

    // The user trades directly against the raw venue, as the dev-trading
    // route does, and classifies its own fill as user activity.
    const unsubscribe = venue.onFill((fill) => stats.recordFill(fill, "user"));
    await venue.placeOrder("a-real-user", {
      market: SPOT,
      side: "buy",
      type: "ioc",
      price: dollars(100),
      size: dollars(1),
    });
    unsubscribe();

    const snapshot = stats.snapshot(0);
    expect(snapshot.user.fills).toBe(1);
    expect(snapshot.bot.fills).toBe(0);
  });
});

describe("bot orders the program cut at a limit", () => {
  it("are counted by limit, apart from the orders whose outcome was unknown", () => {
    const stats = new StatsTracker();

    stats.recordBotOrderCut("fillLimit");
    stats.recordBotOrderCut("fillLimit");
    stats.recordBotOrderCut("walkLimit");

    const snapshot = stats.snapshot(0);
    expect(snapshot.botOrdersCutAtLimit).toEqual({ fillLimit: 2, walkLimit: 1 });
    expect(snapshot.botOrdersOutcomeUnknown.total).toBe(0);
  });
});

describe("the exit traders' counters", () => {
  it("start at zero and add up what each trader counts", () => {
    const stats = new StatsTracker();
    expect(stats.snapshot(0).exits).toEqual({
      set: 0,
      replaced: 0,
      cancelled: 0,
      fired: 0,
      listed: 0,
      invariantFailures: 0,
    });

    stats.recordExits("set", 5);
    stats.recordExits("set", 3);
    stats.recordExits("invariantFailures", 1);

    expect(stats.snapshot(0).exits).toMatchObject({ set: 8, invariantFailures: 1, fired: 0 });
  });
});

describe("the isolated traders', withdrawers' and vault depositors' counters", () => {
  it("start at zero", () => {
    const snapshot = new StatsTracker().snapshot(0);
    expect(snapshot.isolated).toEqual({
      switched: 0,
      movedIn: 0,
      movedOut: 0,
      overdrawRefused: 0,
      traded: 0,
      reconciled: 0,
      invariantFailures: 0,
    });
    expect(snapshot.withdrawals).toEqual({
      deposited: 0,
      traded: 0,
      withdrawn: 0,
      profitWaitRefused: 0,
      profitWaitPassed: 0,
      invariantFailures: 0,
    });
    expect(snapshot.vault).toEqual({
      requested: 0,
      closed: 0,
      settled: 0,
      claimed: 0,
      invariantFailures: 0,
    });
  });

  it("add up what each bot counts, apart from each other", () => {
    const stats = new StatsTracker();

    stats.recordIsolated("movedIn", 2);
    stats.recordIsolated("invariantFailures", 1);
    stats.recordWithdrawals("withdrawn", 3);
    stats.recordWithdrawals("withdrawn", 1);
    stats.recordVault("claimed", 1);

    const snapshot = stats.snapshot(0);
    expect(snapshot.isolated).toMatchObject({ movedIn: 2, invariantFailures: 1, movedOut: 0 });
    expect(snapshot.withdrawals).toMatchObject({ withdrawn: 4, invariantFailures: 0 });
    expect(snapshot.vault).toMatchObject({ claimed: 1, invariantFailures: 0 });
    expect(snapshot.exits.invariantFailures).toBe(0);
  });
});
