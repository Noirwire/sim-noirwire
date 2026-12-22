import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Activity } from "../src/activity/activity.js";
import { loadConfig } from "../src/config/config.js";
import { CandleAggregator } from "../src/data/candles.js";
import { FundLedger } from "../src/data/fund-ledger.js";
import { StatsTracker } from "../src/data/stats.js";
import { TapeStore } from "../src/data/tape-store.js";
import { ManualClock } from "../src/engine/clock.js";
import { MemoryVenue } from "../src/engine/memory-venue.js";
import { VenueNotReady } from "../src/engine/venue-not-ready.js";
import type { Venue } from "../src/engine/types.js";
import type { AppContext } from "../src/http/context.js";
import { Hub } from "../src/http/hub.js";
import { buildServer } from "../src/http/server.js";
import type { Readiness } from "../src/rollup/rollup-venue.js";

const READY: Readiness = {
  connected: true,
  pricesFresh: true,
  botsFunded: true,
};

interface Setup {
  wakes: () => number;
  setWakeHeld: (held: boolean) => void;
  releaseWake: () => void;
  readiness: Readiness;
  trading: { ready: boolean; reason?: string };
  tradingWhileAsleep: { ready: boolean; reason?: string };
  startUp: { ready: boolean; problem: string | null };
  venue: Venue;
}

let app: FastifyInstance | null = null;

/** ws 8 can pause a socket, which stops it answering pings; the installed ws types predate it. */
const stopReading = (socket: unknown): void => (socket as { pause(): void }).pause();

afterEach(async () => {
  await app?.close();
  app = null;
});

const serviceOn = async (
  rollupShaped: boolean,
  over: Partial<Pick<Setup, "venue">> = {},
): Promise<{ ctx: AppContext; setup: Setup; activity: Activity }> => {
  const config = loadConfig({ ALLOWED_ORIGINS: "http://localhost:9999" } as NodeJS.ProcessEnv);
  const clock = new ManualClock(1_000_000);
  let wakeCount = 0;
  let held = false;
  let release: () => void = () => {};
  const activity = new Activity({
    lifecycle: {
      wake: async () => {
        wakeCount += 1;
        if (held) await new Promise<void>((resolve) => (release = resolve));
      },
      sleep: async () => {},
    },
    idleAfterMs: 600_000,
    idleAfterLastSocketMs: 15_000,
    onError: () => {},
  });
  const setup: Setup = {
    wakes: () => wakeCount,
    setWakeHeld: (value) => (held = value),
    releaseWake: () => release(),
    readiness: { ...READY },
    trading: { ready: true },
    tradingWhileAsleep: { ready: true },
    startUp: { ready: true, problem: null },
    venue: over.venue ?? new MemoryVenue({ clock }),
  };
  const ctx: AppContext = {
    config,
    venue: setup.venue,
    tape: new TapeStore(),
    candles: new CandleAggregator(),
    stats: new StatsTracker(),
    fundLedger: new FundLedger({ perIpLimit: 20, perIpWindowMs: 60_000, clock }),
    hub: new Hub(),
    activity,
    trading: () => setup.trading,
    tradingWhileAsleep: () => setup.tradingWhileAsleep,
    ...(rollupShaped
      ? {
          readiness: () => setup.readiness,
          startUp: {
            get ready() {
              return setup.startUp.ready;
            },
            get problem() {
              return setup.startUp.problem;
            },
          },
        }
      : {}),
  };
  app = await buildServer(ctx);
  return { ctx, setup, activity };
};

describe("what wakes the service", () => {
  it("wakes on a request to each public route, and not before", async () => {
    const { setup, activity } = await serviceOn(false);
    expect(activity.phase).toBe("asleep");

    await app?.inject({ method: "GET", url: "/v1/markets" });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(setup.wakes()).toBe(1);
    expect(activity.phase).toBe("awake");
  });

  it.each(["/v1/tape?market=NSOL-PERP", "/v1/candles?market=NSOL-PERP&interval=1m", "/v1/stats"])(
    "wakes on %s",
    async (url) => {
      const { activity } = await serviceOn(false);

      await app?.inject({ method: "GET", url });

      expect(activity.awake).toBe(true);
    },
  );

  it("does not wake on the health probe, however often it is polled", async () => {
    const { setup, activity } = await serviceOn(false);

    for (let probe = 0; probe < 20; probe += 1) {
      await app?.inject({ method: "GET", url: "/v1/health" });
    }

    expect(setup.wakes()).toBe(0);
    expect(activity.awake).toBe(false);
  });

  it("does not wake on a path that is not part of the API", async () => {
    const { setup, activity } = await serviceOn(false);

    const response = await app?.inject({ method: "GET", url: "/wp-login.php" });

    expect(response?.statusCode).toBe(404);
    expect(setup.wakes()).toBe(0);
    expect(activity.awake).toBe(false);
  });

  it("wakes on a stream socket and keeps the service awake while the socket is open", async () => {
    const { activity } = await serviceOn(false);
    await app?.ready();

    const socket = await app?.injectWS("/v1/stream?market=NSOL-PERP");
    expect(activity.awake).toBe(true);

    socket?.terminate();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(activity.awake).toBe(true);
  });

  it("drops a socket whose browser stopped answering pings, so it cannot keep the service awake", async () => {
    await serviceOn(false);
    await app?.ready();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const socket = await app?.injectWS("/v1/stream?market=NSOL-PERP");
      const server = app?.websocketServer;
      expect(server?.clients.size).toBe(1);

      await vi.advanceTimersByTimeAsync(30_000);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(server?.clients.size).toBe(1);

      stopReading(socket);
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.advanceTimersByTimeAsync(30_000);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(server?.clients.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("/v1/markets while the service wakes", () => {
  it("shows every market as warming up until the wake is done, and answers meanwhile", async () => {
    const { setup, activity } = await serviceOn(false);
    setup.setWakeHeld(true);

    const waking = await app?.inject({ method: "GET", url: "/v1/markets" });
    const duringWake = JSON.parse(waking?.body ?? "{}") as { markets: { warmingUp: boolean }[] };
    expect(waking?.statusCode).toBe(200);
    expect(activity.waking).toBe(true);
    expect(duringWake.markets.length).toBeGreaterThan(0);
    expect(duringWake.markets.every((market) => market.warmingUp)).toBe(true);

    setup.releaseWake();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const awake = await app?.inject({ method: "GET", url: "/v1/markets" });
    const afterWake = JSON.parse(awake?.body ?? "{}") as { markets: { warmingUp: boolean }[] };
    expect(afterWake.markets.some((market) => market.warmingUp)).toBe(false);
  });

  it("answers 503 with the reason while the venue has not connected", async () => {
    const refusing: Venue = {
      markets: async () => {
        throw new VenueNotReady("the service is still starting, try again");
      },
    } as unknown as Venue;
    await serviceOn(true, { venue: refusing });

    const response = await app?.inject({ method: "GET", url: "/v1/markets" });

    expect(response?.statusCode).toBe(503);
    expect(JSON.parse(response?.body ?? "{}")).toEqual({
      error: "the service is still starting, try again",
    });
  });
});

describe("/v1/health", () => {
  it("says whether the service is awake", async () => {
    await serviceOn(false);

    const asleep = JSON.parse((await app?.inject({ url: "/v1/health" }))?.body ?? "{}");
    await app?.inject({ url: "/v1/markets" });
    const awake = JSON.parse((await app?.inject({ url: "/v1/health" }))?.body ?? "{}");

    expect(asleep).toMatchObject({ ok: true, awake: false });
    expect(awake).toMatchObject({ ok: true, awake: true });
  });

  it("counts stale prices as healthy while asleep, since an asleep service publishes nothing", async () => {
    const { setup } = await serviceOn(true);
    setup.readiness = { ...READY, connected: false, pricesFresh: false };

    const response = await app?.inject({ url: "/v1/health" });

    expect(response?.statusCode).toBe(200);
    expect(JSON.parse(response?.body ?? "{}")).toMatchObject({ ok: true, awake: false });
  });

  it("counts stale prices as unhealthy once the service is awake", async () => {
    const { setup, activity } = await serviceOn(true);
    activity.touch();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(activity.phase).toBe("awake");

    setup.readiness = { ...READY, pricesFresh: false };
    expect((await app?.inject({ url: "/v1/health" }))?.statusCode).toBe(503);

    setup.readiness = { ...READY, connected: false };
    expect((await app?.inject({ url: "/v1/health" }))?.statusCode).toBe(503);

    setup.readiness = { ...READY };
    expect((await app?.inject({ url: "/v1/health" }))?.statusCode).toBe(200);
  });

  it("answers the liveness route 200 without waking, whatever the prices, the connection and the start-up say", async () => {
    const { setup, activity } = await serviceOn(true);
    activity.touch();
    await new Promise((resolve) => setTimeout(resolve, 0));
    setup.readiness = { ...READY, connected: false, pricesFresh: false, botsFunded: false };
    expect((await app?.inject({ url: "/v1/health" }))?.statusCode).toBe(503);

    const live = await app?.inject({ url: "/v1/health/live" });

    expect(live?.statusCode).toBe(200);
    expect(JSON.parse(live?.body ?? "{}")).toEqual({ ok: true });
  });

  it("does not wake the service on the liveness route", async () => {
    await serviceOn(false);
    await app?.inject({ url: "/v1/health/live" });
    const health = JSON.parse((await app?.inject({ url: "/v1/health" }))?.body ?? "{}");
    expect(health).toMatchObject({ awake: false });
  });

  it("reports trading readiness apart from liveness, and never lets it change the status code", async () => {
    const { setup, activity } = await serviceOn(true);
    activity.touch();
    await new Promise((resolve) => setTimeout(resolve, 0));
    setup.trading = { ready: false, reason: "NSOL-PERP hedge is blind" };

    const response = await app?.inject({ url: "/v1/health" });

    expect(response?.statusCode).toBe(200);
    expect(JSON.parse(response?.body ?? "{}")).toMatchObject({
      ok: true,
      trading: { ready: false, reason: "NSOL-PERP hedge is blind" },
    });

    setup.trading = { ready: true };
    const recovered = JSON.parse((await app?.inject({ url: "/v1/health" }))?.body ?? "{}");
    expect(recovered.trading).toEqual({ ready: true });
  });

  it("answers the trading probe 503 with the reason while awake and not ready, 200 otherwise", async () => {
    const { setup, activity } = await serviceOn(true);
    const asleep = await app?.inject({ url: "/v1/health/trading" });
    expect(asleep?.statusCode).toBe(200);
    expect(JSON.parse(asleep?.body ?? "{}")).toEqual({ awake: false, ready: true });

    activity.touch();
    await new Promise((resolve) => setTimeout(resolve, 0));
    setup.trading = { ready: false, reason: "NSOL-PERP maker is stopped" };
    const notReady = await app?.inject({ url: "/v1/health/trading" });
    expect(notReady?.statusCode).toBe(503);
    expect(JSON.parse(notReady?.body ?? "{}")).toEqual({
      awake: true,
      ready: false,
      reason: "NSOL-PERP maker is stopped",
    });

    setup.trading = { ready: true };
    const ready = await app?.inject({ url: "/v1/health/trading" });
    expect(ready?.statusCode).toBe(200);
    expect(JSON.parse(ready?.body ?? "{}")).toEqual({ awake: true, ready: true });
  });

  it("answers the trading probe 503 while asleep with an unmanaged hedge position, and does not wake", async () => {
    const { setup, activity } = await serviceOn(true);
    setup.trading = { ready: false, reason: "not read yet" };
    setup.tradingWhileAsleep = {
      ready: false,
      reason: "NSOL-PERP maker is stopped with an open hedge position",
    };

    const held = await app?.inject({ url: "/v1/health/trading" });
    expect(held?.statusCode).toBe(503);
    expect(JSON.parse(held?.body ?? "{}")).toEqual({
      awake: false,
      ready: false,
      reason: "NSOL-PERP maker is stopped with an open hedge position",
    });
    expect(activity.awake).toBe(false);

    setup.tradingWhileAsleep = { ready: true };
    const plain = await app?.inject({ url: "/v1/health/trading" });
    expect(plain?.statusCode).toBe(200);
    expect(JSON.parse(plain?.body ?? "{}")).toEqual({ awake: false, ready: true });
  });

  it("answers 503 with the reason while the start-up work is refused, asleep or not", async () => {
    const { setup } = await serviceOn(true);
    setup.startUp = { ready: false, problem: "failed to get info about account: 403 Forbidden" };
    setup.readiness = {
      connected: false,
      pricesFresh: false,
      botsFunded: false,
    };

    const response = await app?.inject({ url: "/v1/health" });

    expect(response?.statusCode).toBe(503);
    expect(JSON.parse(response?.body ?? "{}")).toMatchObject({
      ok: false,
      awake: false,
      reason: "failed to get info about account: 403 Forbidden",
    });
  });

  it("answers 503 saying it is starting before the start-up work has failed once", async () => {
    const { setup } = await serviceOn(true);
    setup.startUp = { ready: false, problem: null };

    const response = await app?.inject({ url: "/v1/health" });

    expect(response?.statusCode).toBe(503);
    expect(JSON.parse(response?.body ?? "{}")).toMatchObject({ ok: false, reason: "starting up" });
  });
});
