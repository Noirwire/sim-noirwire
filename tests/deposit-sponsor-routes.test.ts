import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { MAX_KEYS_PER_WALLET } from "../src/quests/deposit-checker.js";
import { depositSponsorDeskFor } from "../src/wiring/deposit-sponsor.js";
import { afterEach, describe, expect, it } from "vitest";
import { Activity } from "../src/activity/activity.js";
import { type Config, loadConfig } from "../src/config/config.js";
import { CandleAggregator } from "../src/data/candles.js";
import { FundLedger } from "../src/data/fund-ledger.js";
import { StatsTracker } from "../src/data/stats.js";
import { TapeStore } from "../src/data/tape-store.js";
import { ManualClock } from "../src/engine/clock.js";
import { MemoryVenue } from "../src/engine/memory-venue.js";
import type { AppContext } from "../src/http/context.js";
import { Hub } from "../src/http/hub.js";
import { buildServer } from "../src/http/server.js";
import { Keypair } from "@solana/web3.js";
import type { DepositSponsorLimits } from "../src/rollup/deposit-sponsor.js";
import {
  FakeSponsorChain,
  deskFor,
  fundInstructions,
  newRig,
  signedFund,
  signedReturn,
} from "./deposit-sponsor-helpers.js";

let app: FastifyInstance | null = null;

afterEach(async () => {
  await app?.close();
  app = null;
});

const serve = async (over: Partial<Config> = {}, context: Partial<AppContext> = {}) => {
  const config: Config = { ...loadConfig({} as NodeJS.ProcessEnv), NETWORK: "mainnet", ...over };
  const clock = new ManualClock(1_000_000);
  const ctx: AppContext = {
    config,
    venue: new MemoryVenue({ clock }),
    tape: new TapeStore(),
    candles: new CandleAggregator(),
    stats: new StatsTracker(),
    fundLedger: new FundLedger({ perIpLimit: 20, perIpWindowMs: 60_000, clock }),
    hub: new Hub(),
    activity: new Activity({
      lifecycle: { wake: async () => {}, sleep: async () => {} },
      idleAfterMs: 60_000,
      idleAfterLastSocketMs: 15_000,
      onError: () => {},
    }),
    ...context,
  };
  app = await buildServer(ctx);
  return app;
};

const post = (server: FastifyInstance, url: string, payload: unknown, remoteAddress = "10.0.0.1") =>
  server.inject({ method: "POST", url, payload: payload as object, remoteAddress });

const sponsored = async (
  over: Partial<Config> = {},
  limits: Partial<DepositSponsorLimits> = {},
) => {
  const rig = newRig();
  const chain = new FakeSponsorChain();
  const { desk } = deskFor(rig, chain, { limits });
  const server = await serve(over, { depositSponsor: desk });
  return { rig, chain, desk, server };
};

describe("GET /v1/deposit/terms", () => {
  it("names the sponsor, the fee, the minimum and the caps", async () => {
    const { rig, server } = await sponsored();

    const answer = await server.inject({ method: "GET", url: "/v1/deposit/terms" });

    expect(answer.statusCode).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({
      sponsor: rig.sponsor.publicKey.toBase58(),
      feeAtoms: "100000",
      rentFeeAtoms: "500000",
      minAtoms: "1000000",
      maxComputeUnits: 50_000,
      maxMicroLamportsPerCu: 50_000,
    });
  });

  it("advertises no more than 50000 compute units when the configured cap is higher, and the configured cap when it is lower", async () => {
    for (const [configured, advertised] of [
      [1_400_000, 50_000],
      [20_000, 20_000],
    ] as const) {
      const { desk, server } = await sponsored({}, { maxComputeUnits: configured });

      const answer = await server.inject({ method: "GET", url: "/v1/deposit/terms" });

      expect(JSON.parse(answer.body)).toEqual({
        ...desk.terms(),
        maxComputeUnits: advertised,
        maxMicroLamportsPerCu: 50_000,
      });
      await server.close();
    }
  });

  it("advertises no more than 50000 micro-lamports per unit however high the priority fee cap is", async () => {
    const { server } = await sponsored({}, { maxPriorityLamports: 1_000_000 });

    const answer = await server.inject({ method: "GET", url: "/v1/deposit/terms" });

    expect(JSON.parse(answer.body).maxMicroLamportsPerCu).toBe(50_000);
  });
});

describe("GET /v2/deposit/terms", () => {
  it("returns the desk's terms as configured", async () => {
    const { desk, server } = await sponsored({}, { maxComputeUnits: 1_400_000 });

    const answer = await server.inject({ method: "GET", url: "/v2/deposit/terms" });

    expect(answer.statusCode).toBe(200);
    expect(JSON.parse(answer.body)).toEqual(desk.terms());
  });

  it("advertises the priority fee cap as the highest price any transaction could pass at", async () => {
    const { server } = await sponsored({}, { maxPriorityLamports: 1_000_000 });

    const answer = await server.inject({ method: "GET", url: "/v2/deposit/terms" });

    expect(JSON.parse(answer.body).maxMicroLamportsPerCu).toBe(1_000_000 * 1_000_000);
  });
});

/** A deployment description as the order book's set-up writes it, with or without the rollup's validator. */
const deploymentJson = (validator: string | undefined) =>
  JSON.stringify({
    network: "mainnet",
    programId: Keypair.generate().publicKey.toBase58(),
    gate: Keypair.generate().publicKey.toBase58(),
    ...(validator ? { validator } : {}),
    depositUrl: "https://rollup.example.test",
    tokens: [],
    markets: [],
  });

const configWith = (over: Partial<Config>): Config => {
  const folder = mkdtempSync(join(tmpdir(), "sponsor-start-"));
  const keyFile = join(folder, "sponsor.json");
  writeFileSync(keyFile, JSON.stringify([...Keypair.generate().secretKey]));
  return {
    ...loadConfig({} as NodeJS.ProcessEnv),
    NETWORK: "mainnet",
    SOLANA_RPC_URL: "https://rpc.example.test",
    DATA_DIR: folder,
    DEPOSIT_SPONSOR_SECRET_KEY_FILE: keyFile,
    DEPLOYMENT_JSON: deploymentJson(Keypair.generate().publicKey.toBase58()),
    ...over,
  };
};

describe("a fund that raises the compute unit limit", () => {
  it("is cosigned at 300000 units under the default configuration", async () => {
    const wired = depositSponsorDeskFor(configWith({}))!.terms();
    const { rig, server } = await sponsored(
      {},
      {
        maxComputeUnits: wired.maxComputeUnits,
        maxPriorityLamports: wired.maxMicroLamportsPerCu / 1_000_000,
      },
    );

    const answer = await post(server, "/v1/deposit/sponsor", {
      owner: rig.owner.publicKey.toBase58(),
      transaction: signedFund(rig, fundInstructions(rig, { units: 300_000 })),
    });

    expect(answer.statusCode).toBe(200);
  });
});

describe("the sponsor routes while the sponsor is not set up", () => {
  it("answer 503 on all four, with the same words", async () => {
    const server = await serve();

    const answers = [
      await server.inject({ method: "GET", url: "/v1/deposit/terms" }),
      await server.inject({ method: "GET", url: "/v2/deposit/terms" }),
      await post(server, "/v1/deposit/sponsor", {}),
      await post(server, "/v1/deposit/sponsor-return", {}),
    ];

    for (const answer of answers) {
      expect(answer.statusCode).toBe(503);
      expect(JSON.parse(answer.body).error).toBe("sponsored deposits are not switched on here");
    }
  });

  it("are off by default in the configuration", () => {
    const config = loadConfig({} as NodeJS.ProcessEnv);
    expect(config.DEPOSIT_SPONSOR_SECRET_KEY_FILE).toBeUndefined();
    expect(config.DEPOSIT_SPONSOR_FEE_ATOMS).toBe(10_000);
    expect(config.DEPOSIT_SPONSOR_MIN_ATOMS).toBe(1_000_000);
    expect(config.DEPOSIT_SPONSOR_RENT_FEE_ATOMS).toBe(50_000);
    expect(config.DEPOSIT_SPONSOR_MAX_PRIORITY_LAMPORTS).toBe(1_000_000);
    expect(config.DEPOSIT_SPONSOR_HOURLY_LAMPORTS).toBe(100_000_000);
    expect(config.DEPOSIT_SPONSOR_MAX_KEYS_PER_OWNER).toBe(2);
    expect(config.DEPOSIT_SPONSOR_MAX_RETURNS).toBe(3);
  });
});

describe("POST /v1/deposit/sponsor", () => {
  it("answers the signed transaction", async () => {
    const { rig, server } = await sponsored();

    const answer = await post(server, "/v1/deposit/sponsor", {
      owner: rig.owner.publicKey.toBase58(),
      transaction: signedFund(rig),
    });

    expect(answer.statusCode).toBe(200);
    expect(Object.keys(JSON.parse(answer.body))).toEqual(["transaction"]);
  });

  it("answers 400 with the plain reason for a transaction that is not a deposit", async () => {
    const { rig, server } = await sponsored();
    const other = newRig();

    const answer = await post(server, "/v1/deposit/sponsor", {
      owner: rig.owner.publicKey.toBase58(),
      transaction: signedFund(other),
    });

    expect(answer.statusCode).toBe(400);
    expect(JSON.parse(answer.body).error).toContain("the sponsor must be the fee payer");
  });

  it("answers 400 for a body that is not an owner and a transaction", async () => {
    const { server } = await sponsored();

    for (const body of [
      {},
      { owner: "x", transaction: "AAAA" },
      { owner: "11111111111111111111111111111111" },
    ]) {
      const answer = await post(server, "/v1/deposit/sponsor", body);
      expect(answer.statusCode).toBe(400);
    }
  });

  it("answers 503 while the sponsor is short of SOL", async () => {
    const { rig, chain, server } = await sponsored();
    chain.lamports = 1n;

    const answer = await post(server, "/v1/deposit/sponsor", {
      owner: rig.owner.publicKey.toBase58(),
      transaction: signedFund(rig),
    });

    expect(answer.statusCode).toBe(503);
  });

  it("limits each network address, and tells it when to come back", async () => {
    const { rig, server } = await sponsored({ DEPOSIT_SPONSOR_IP_PER_MINUTE: 2 });
    const body = () => ({
      owner: Keypair.generate().publicKey.toBase58(),
      transaction: signedFund(rig),
    });

    const statuses = [];
    for (let i = 0; i < 3; i += 1) {
      statuses.push((await post(server, "/v1/deposit/sponsor", body())).statusCode);
    }
    const other = await post(server, "/v1/deposit/sponsor", body(), "10.0.0.2");
    const limited = await post(server, "/v1/deposit/sponsor", body());

    expect(statuses).toEqual([400, 400, 429]);
    expect(limited.headers["retry-after"]).toBeDefined();
    expect(other.statusCode).toBe(400);
  });

  it("limits each owner, from any address", async () => {
    const { rig, server } = await sponsored({ DEPOSIT_SPONSOR_OWNER_PER_MINUTE: 1 });
    const body = { owner: rig.owner.publicKey.toBase58(), transaction: signedFund(rig) };

    const first = await post(server, "/v1/deposit/sponsor", body, "10.0.0.5");
    const second = await post(server, "/v1/deposit/sponsor", body, "10.0.0.6");
    const someoneElse = await post(
      server,
      "/v1/deposit/sponsor",
      { ...body, owner: Keypair.generate().publicKey.toBase58() },
      "10.0.0.7",
    );

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(429);
    expect(someoneElse.statusCode).not.toBe(429);
  });
});

describe("starting the sponsor", () => {
  it("refuses more keys per wallet than the quest follows, and says so", () => {
    expect(() =>
      depositSponsorDeskFor(configWith({ DEPOSIT_SPONSOR_MAX_KEYS_PER_OWNER: 4 })),
    ).toThrow(/MAX_KEYS_PER_OWNER is 4.*at most 3 keys/);
  });

  it("starts with as many keys per wallet as the quest follows", () => {
    expect(
      depositSponsorDeskFor(
        configWith({ DEPOSIT_SPONSOR_MAX_KEYS_PER_OWNER: MAX_KEYS_PER_WALLET }),
      ),
    ).toBeDefined();
  });

  it("refuses a deployment that names no validator, and says so", () => {
    expect(() =>
      depositSponsorDeskFor(configWith({ DEPLOYMENT_JSON: deploymentJson(undefined) })),
    ).toThrow(/DEPOSIT_SPONSOR_SECRET_KEY_FILE needs the deployment's validator/);
  });
});

describe("POST /v1/deposit/sponsor-return", () => {
  it("answers the signed transaction for the key's whole balance", async () => {
    const { rig, chain, server } = await sponsored();
    chain.balance = 3_000_000n;

    const answer = await post(server, "/v1/deposit/sponsor-return", {
      key: rig.key.publicKey.toBase58(),
      transaction: signedReturn(rig, 3_000_000n),
    });

    expect(answer.statusCode).toBe(200);
    expect(Object.keys(JSON.parse(answer.body))).toEqual(["transaction"]);
  });

  it("answers 400 when it is not the whole balance", async () => {
    const { rig, chain, server } = await sponsored();
    chain.balance = 3_000_000n;

    const answer = await post(server, "/v1/deposit/sponsor-return", {
      key: rig.key.publicKey.toBase58(),
      owner: rig.owner.publicKey.toBase58(),
      transaction: signedReturn(rig, 2_999_999n),
    });

    expect(answer.statusCode).toBe(400);
    expect(JSON.parse(answer.body).error).toContain("whole balance");
  });

  it("is limited per address and per key, apart from the deposit route", async () => {
    const { rig, chain, server } = await sponsored({
      DEPOSIT_SPONSOR_IP_PER_MINUTE: 1,
      DEPOSIT_SPONSOR_OWNER_PER_MINUTE: 1,
    });
    chain.balance = 3_000_000n;
    const returnBody = {
      key: rig.key.publicKey.toBase58(),
      transaction: signedReturn(rig, 3_000_000n),
    };

    const deposit = await post(server, "/v1/deposit/sponsor", {
      owner: rig.owner.publicKey.toBase58(),
      transaction: signedFund(rig),
    });
    const first = await post(server, "/v1/deposit/sponsor-return", returnBody);
    const second = await post(server, "/v1/deposit/sponsor-return", returnBody);

    expect(deposit.statusCode).toBe(200);
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(429);
  });
});
