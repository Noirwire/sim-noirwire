import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type Connection, Keypair, PublicKey } from "@solana/web3.js";
import { describe, expect, it, vi } from "vitest";
import { QuestState } from "../src/quests/quest-state.js";
import { loadConfig, questSettings } from "../src/config/config.js";
import { ManualClock } from "../src/engine/clock.js";
import { DAY_MS } from "../src/engine/day-window.js";
import { MAX_TRANSACTIONS_PER_SWEEP } from "../src/quests/deposit-checker.js";
import { questsCompleted } from "../src/quests/quest-rules.js";
import { QuestService } from "../src/quests/quest-service.js";
import {
  type DepositChain,
  type SignatureQuery,
  type SignatureRow,
  solanaDepositChain,
} from "../src/rollup/deposit-chain.js";
import {
  type ChainTransaction,
  gaslessDepositBy,
  shuttleOf,
} from "../src/rollup/deposit-reading.js";
import {
  QUEST_IDS,
  WEEK_START_MS,
  fakePush,
  newPerson,
  switchOn,
  tempFolder,
} from "./quest-helpers.js";

const DEPOSIT_QUEST_ID = "301";
const NINE_USDC = 9_000_000n;
const SPONSOR = Keypair.generate().publicKey.toBase58();
const MINT = Keypair.generate().publicKey.toBase58();
const EPHEMERAL_TOKEN_PROGRAM = "SPLxh1LVZzEkX99H6rqYizhytLWPZVV296zyYDPagv2";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const ASSOCIATED_TOKEN_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const SHUTTLE_ID = 4_000_000_001;

const tokenAccountOf = (owner: string, mint: string): string =>
  PublicKey.findProgramAddressSync(
    [
      new PublicKey(owner).toBuffer(),
      new PublicKey(TOKEN_PROGRAM).toBuffer(),
      new PublicKey(mint).toBuffer(),
    ],
    new PublicKey(ASSOCIATED_TOKEN_PROGRAM),
  )[0].toBase58();

/**
 * The gasless deposit the fee service builds: the relay fee transfer, then the ephemeral token
 * program's setup-and-delegate shuttle, in the account order the SDK writes it. `signer` signs as
 * owner and the shuttle is derived for `shuttleOwner`.
 */
const depositTransaction = (
  signer: string,
  shuttleOwner: string,
  atoms: bigint,
  {
    succeeded = true,
    feePayer = SPONSOR,
    withdrawal = false,
    mint = MINT,
    program = EPHEMERAL_TOKEN_PROGRAM,
  }: {
    succeeded?: boolean;
    feePayer?: string;
    withdrawal?: boolean;
    mint?: string;
    program?: string;
  } = {},
): ChainTransaction => {
  const data = Buffer.alloc(45);
  data[0] = withdrawal ? 26 : 24;
  data.writeUInt32LE(SHUTTLE_ID, 1);
  data.writeBigUInt64LE(atoms, 5);
  const other = () => Keypair.generate().publicKey.toBase58();
  const shuttle = shuttleOf(
    new PublicKey(shuttleOwner),
    new PublicKey(MINT),
    SHUTTLE_ID,
  ).toBase58();
  const ownerAccount = tokenAccountOf(signer, mint);
  const accounts = [
    feePayer,
    other(),
    shuttle,
    other(),
    other(),
    signer,
    EPHEMERAL_TOKEN_PROGRAM,
    other(),
    other(),
    other(),
    other(),
    ASSOCIATED_TOKEN_PROGRAM,
    other(),
    ownerAccount,
    mint,
    TOKEN_PROGRAM,
    other(),
    ownerAccount,
    other(),
  ];
  const fee = {
    programId: TOKEN_PROGRAM,
    accounts: [ownerAccount, other(), signer],
    data: Uint8Array.of(3, 64, 13, 3, 0, 0, 0, 0, 0),
  };
  return {
    succeeded,
    feePayer,
    instructions: [fee, { programId: program, accounts, data }],
  };
};

describe("what counts as a first deposit", () => {
  const wallet = newPerson().wallet.key;
  const counts = (transaction: ChainTransaction): boolean =>
    gaslessDepositBy(SPONSOR, MINT, wallet, transaction);

  it("takes a gasless deposit of nine USDC or more out of the wallet", () => {
    expect(counts(depositTransaction(wallet, wallet, 9_000_000n))).toBe(true);
    expect(counts(depositTransaction(wallet, wallet, 8_999_999n))).toBe(false);
    expect(counts(depositTransaction(wallet, wallet, NINE_USDC))).toBe(true);
    expect(counts(depositTransaction(wallet, wallet, 250_000_000n))).toBe(true);
  });

  it("refuses a deposit under nine USDC", () => {
    expect(counts(depositTransaction(wallet, wallet, NINE_USDC - 1n))).toBe(false);
  });

  it("refuses a gasless withdrawal", () => {
    expect(counts(depositTransaction(wallet, wallet, NINE_USDC, { withdrawal: true }))).toBe(false);
  });

  it("refuses a fee paid by someone other than the sponsor", () => {
    const other = Keypair.generate().publicKey.toBase58();
    expect(counts(depositTransaction(wallet, wallet, NINE_USDC, { feePayer: other }))).toBe(false);
  });

  it("refuses a shuttle derived for another owner", () => {
    const stranger = newPerson().wallet.key;
    expect(counts(depositTransaction(wallet, stranger, NINE_USDC))).toBe(false);
  });

  it("refuses another wallet's deposit", () => {
    const stranger = newPerson().wallet.key;
    expect(counts(depositTransaction(stranger, stranger, NINE_USDC))).toBe(false);
  });

  it("refuses another mint", () => {
    const other = Keypair.generate().publicKey.toBase58();
    expect(counts(depositTransaction(wallet, wallet, NINE_USDC, { mint: other }))).toBe(false);
  });

  it("refuses a transaction that failed", () => {
    expect(counts(depositTransaction(wallet, wallet, NINE_USDC, { succeeded: false }))).toBe(false);
  });

  it("refuses the same instruction of another program", () => {
    const other = Keypair.generate().publicKey.toBase58();
    expect(counts(depositTransaction(wallet, wallet, NINE_USDC, { program: other }))).toBe(false);
  });
});

describe("the first deposit rule", () => {
  const standing = {
    credits: [],
    awards: [],
    week: 3,
    seatOpened: false,
    deviceActive: true,
    depositConfirmed: true,
  };

  it("is done with an active device and a confirmed deposit", () => {
    expect(questsCompleted(standing)).toEqual([{ quest: "firstDeposit", week: 3 }]);
  });

  it("is not done without an active device", () => {
    expect(questsCompleted({ ...standing, deviceActive: false })).toEqual([]);
  });

  it("is not done without a confirmed deposit", () => {
    expect(questsCompleted({ ...standing, depositConfirmed: false })).toEqual([]);
  });

  it("is done once, whatever week it is asked again", () => {
    const awards = [{ wallet: "w", quest: "firstDeposit" as const, week: 3 }];
    expect(questsCompleted({ ...standing, awards, week: 3 })).toEqual([]);
    expect(questsCompleted({ ...standing, awards, week: 4 })).toEqual([]);
  });
});

interface FakeRow extends SignatureRow {
  transaction: ChainTransaction;
}

class FakeChain implements DepositChain {
  readonly rows = new Map<string, FakeRow[]>();
  readonly fetched: string[] = [];
  down = false;
  private next = 1;

  add(wallet: string, transaction: ChainTransaction): string {
    const signature = `sig-${this.next++}`;
    const row = { signature, failed: !transaction.succeeded, transaction };
    this.rows.set(wallet, [row, ...(this.rows.get(wallet) ?? [])]);
    return signature;
  }

  async signaturesOf(wallet: string, query: SignatureQuery): Promise<SignatureRow[]> {
    if (this.down) throw new Error("the endpoint is down");
    const all = this.rows.get(wallet) ?? [];
    const start = query.before ? all.findIndex((r) => r.signature === query.before) + 1 : 0;
    const stop = query.until ? all.findIndex((r) => r.signature === query.until) : all.length;
    return all
      .slice(start, stop === -1 ? all.length : stop)
      .slice(0, query.limit)
      .map(({ signature, failed }) => ({ signature, failed }));
  }

  async transaction(signature: string): Promise<ChainTransaction | null> {
    if (this.down) throw new Error("the endpoint is down");
    this.fetched.push(signature);
    for (const rows of this.rows.values()) {
      const row = rows.find((r) => r.signature === signature);
      if (row) return row.transaction;
    }
    return null;
  }
}

const depositRig = (folder = tempFolder()) => {
  const clock = new ManualClock(WEEK_START_MS + DAY_MS);
  const push = fakePush();
  const chain = new FakeChain();
  const errors: string[] = [];
  const open = (): QuestService =>
    new QuestService({
      folder,
      clock,
      markets: [],
      questIds: { ...QUEST_IDS, firstDeposit: DEPOSIT_QUEST_ID },
      deposits: {
        chain,
        qualifies: (wallet, transaction) => gaslessDepositBy(SPONSOR, MINT, wallet, transaction),
      },
      seatOpened: null,
      push: { url: "https://quests.test/push", apiKey: "test-key", fetch: push.fetch },
      onError: (what) => errors.push(what),
    });
  return { clock, push, chain, errors, open };
};

describe("the first deposit quest", () => {
  it("is not done without a device, and is done on opting in for a deposit made earlier", async () => {
    const r = depositRig();
    const service = r.open();
    const person = newPerson();
    const wallet = person.wallet.key;
    r.chain.add(wallet, depositTransaction(wallet, wallet, NINE_USDC));

    await service.sweepDeposits();
    await service.idle();
    expect(r.push.pushesOf(DEPOSIT_QUEST_ID)).toHaveLength(0);

    await switchOn(service, r.clock, person);
    await service.idle();
    expect(r.push.pushesOf(DEPOSIT_QUEST_ID).map((call) => call.user)).toEqual([wallet]);
  });

  it("is done when the deposit is made after opting in, found by the sweep", async () => {
    const r = depositRig();
    const service = r.open();
    const person = newPerson();
    const wallet = person.wallet.key;
    await switchOn(service, r.clock, person);
    await service.idle();
    expect(r.push.calls).toHaveLength(0);

    r.chain.add(wallet, depositTransaction(wallet, wallet, NINE_USDC));
    await service.sweepDeposits();
    await service.idle();
    expect(r.push.pushesOf(DEPOSIT_QUEST_ID)).toHaveLength(1);
  });

  it("is never done twice, in the same run or after a restart", async () => {
    const folder = tempFolder();
    const r = depositRig(folder);
    const service = r.open();
    const person = newPerson();
    const wallet = person.wallet.key;
    r.chain.add(wallet, depositTransaction(wallet, wallet, NINE_USDC));
    await switchOn(service, r.clock, person);
    await service.idle();
    r.chain.add(wallet, depositTransaction(wallet, wallet, NINE_USDC));
    await service.sweepDeposits();
    await service.idle();
    r.clock.advance(8 * DAY_MS);
    const restarted = r.open();
    restarted.recheck();
    await restarted.sweepDeposits();
    await restarted.idle();
    expect(r.push.pushesOf(DEPOSIT_QUEST_ID)).toHaveLength(1);
  });

  it("is not done for a deposit under nine USDC, a withdrawal, another shuttle owner's or a failed one", async () => {
    const r = depositRig();
    const service = r.open();
    const person = newPerson();
    const wallet = person.wallet.key;
    const stranger = newPerson().wallet.key;
    r.chain.add(wallet, depositTransaction(wallet, wallet, NINE_USDC - 1n));
    r.chain.add(wallet, depositTransaction(wallet, stranger, NINE_USDC));
    r.chain.add(wallet, depositTransaction(wallet, wallet, NINE_USDC, { succeeded: false }));
    r.chain.add(wallet, depositTransaction(wallet, wallet, NINE_USDC, { withdrawal: true }));
    await switchOn(service, r.clock, person);
    await service.sweepDeposits();
    await service.idle();
    expect(r.push.calls).toHaveLength(0);
  });

  it("does not fetch a failed transaction, and fetches each signature once", async () => {
    const r = depositRig();
    const service = r.open();
    const person = newPerson();
    const wallet = person.wallet.key;
    r.chain.add(wallet, depositTransaction(wallet, wallet, NINE_USDC, { succeeded: false }));
    r.chain.add(wallet, depositTransaction(wallet, wallet, NINE_USDC - 1n));
    await switchOn(service, r.clock, person);
    await service.idle();
    expect(r.chain.fetched).toEqual(["sig-2"]);

    await service.sweepDeposits();
    expect(r.chain.fetched).toEqual(["sig-2"]);

    const found = r.chain.add(wallet, depositTransaction(wallet, wallet, NINE_USDC));
    await service.sweepDeposits();
    await service.idle();
    expect(r.chain.fetched).toEqual(["sig-2", found]);
    expect(r.push.pushesOf(DEPOSIT_QUEST_ID)).toHaveLength(1);
  });

  it("keeps its cursor across a restart", async () => {
    const folder = tempFolder();
    const r = depositRig(folder);
    const person = newPerson();
    const wallet = person.wallet.key;
    r.chain.add(wallet, depositTransaction(wallet, wallet, NINE_USDC - 1n));
    const first = r.open();
    await switchOn(first, r.clock, person);
    await first.idle();
    const restarted = r.open();
    await restarted.sweepDeposits();
    expect(r.chain.fetched).toEqual(["sig-1"]);
  });

  it("awards nothing on an endpoint error and finds the deposit on the next sweep", async () => {
    const r = depositRig();
    const service = r.open();
    const person = newPerson();
    const wallet = person.wallet.key;
    r.chain.add(wallet, depositTransaction(wallet, wallet, NINE_USDC));
    r.chain.down = true;
    await switchOn(service, r.clock, person);
    await service.sweepDeposits();
    await service.idle();
    expect(r.push.calls).toHaveLength(0);
    expect(r.errors.length).toBeGreaterThan(0);

    r.chain.down = false;
    await service.sweepDeposits();
    await service.idle();
    expect(r.push.pushesOf(DEPOSIT_QUEST_ID)).toHaveLength(1);
  });

  it("reads a bounded number of transactions in one sweep and carries on in the next", async () => {
    const r = depositRig();
    const service = r.open();
    const person = newPerson();
    const wallet = person.wallet.key;
    r.chain.add(wallet, depositTransaction(wallet, wallet, NINE_USDC));
    for (let at = 0; at < 2.5 * MAX_TRANSACTIONS_PER_SWEEP; at += 1) {
      r.chain.add(wallet, depositTransaction(wallet, wallet, 1n));
    }
    await switchOn(service, r.clock, person);
    await service.idle();
    expect(r.chain.fetched).toHaveLength(MAX_TRANSACTIONS_PER_SWEEP);

    await service.sweepDeposits();
    await service.idle();
    expect(r.chain.fetched).toHaveLength(2 * MAX_TRANSACTIONS_PER_SWEEP);
    expect(r.push.calls).toHaveLength(0);

    await service.sweepDeposits();
    await service.idle();
    expect(new Set(r.chain.fetched).size).toBe(r.chain.fetched.length);
    expect(r.push.pushesOf(DEPOSIT_QUEST_ID)).toHaveLength(1);
  });

  it("never skips a signature however many are newer than the cursor, also across a restart", async () => {
    const folder = tempFolder();
    const r = depositRig(folder);
    const person = newPerson();
    const wallet = person.wallet.key;
    r.chain.add(wallet, depositTransaction(wallet, wallet, NINE_USDC));
    const failed = depositTransaction(wallet, wallet, NINE_USDC, { succeeded: false });
    for (let at = 0; at < 1_150; at += 1) r.chain.add(wallet, failed);
    const first = r.open();
    await switchOn(first, r.clock, person);
    await first.idle();
    expect(r.push.calls).toHaveLength(0);
    expect(r.errors).toEqual([]);

    const restarted = r.open();
    await restarted.sweepDeposits();
    await restarted.idle();
    expect(r.push.pushesOf(DEPOSIT_QUEST_ID)).toHaveLength(1);
  });

  it("moves its cursor up only once a look has reached it", async () => {
    const r = depositRig();
    const service = r.open();
    const person = newPerson();
    const wallet = person.wallet.key;
    for (let at = 0; at < 150; at += 1) {
      r.chain.add(wallet, depositTransaction(wallet, wallet, 1n));
    }
    await switchOn(service, r.clock, person);
    await service.idle();
    await service.sweepDeposits();
    await service.idle();
    expect(r.chain.fetched).toHaveLength(150);

    r.chain.add(wallet, depositTransaction(wallet, wallet, 1n));
    await service.sweepDeposits();
    await service.idle();
    expect(r.chain.fetched).toHaveLength(151);
  });

  it("pushes once when a crash came after the award was saved and before the push was sent", async () => {
    const r = depositRig();
    const service = r.open();
    const person = newPerson();
    const wallet = person.wallet.key;
    r.chain.add(wallet, depositTransaction(wallet, wallet, NINE_USDC));
    r.push.answerWith(503);
    await switchOn(service, r.clock, person);
    await service.idle();
    r.push.calls.length = 0;
    r.push.answerWith(200);

    const restarted = r.open();
    restarted.recheck();
    r.clock.advance(DAY_MS);
    await restarted.pushDue();
    await restarted.sweepDeposits();
    await restarted.idle();
    expect(r.push.pushesOf(DEPOSIT_QUEST_ID)).toHaveLength(1);
  });

  it("does not push again after a restart once the award was saved and the push was sent", async () => {
    const folder = tempFolder();
    const r = depositRig(folder);
    const service = r.open();
    const person = newPerson();
    const wallet = person.wallet.key;
    r.chain.add(wallet, depositTransaction(wallet, wallet, NINE_USDC));
    await switchOn(service, r.clock, person);
    await service.idle();
    expect(r.push.pushesOf(DEPOSIT_QUEST_ID)).toHaveLength(1);
    rmSync(join(folder, "outbox.json"));

    const restarted = r.open();
    restarted.recheck();
    await restarted.pushDue();
    await restarted.sweepDeposits();
    await restarted.idle();
    expect(r.push.pushesOf(DEPOSIT_QUEST_ID)).toHaveLength(1);
  });

  it("pushes once when a crash came after the outbox entry was saved and before the award was", async () => {
    const folder = tempFolder();
    const r = depositRig(folder);
    const service = r.open();
    const person = newPerson();
    const wallet = person.wallet.key;
    r.chain.add(wallet, depositTransaction(wallet, wallet, NINE_USDC));
    r.push.answerWith(503);
    await switchOn(service, r.clock, person);
    await service.idle();
    rmSync(join(folder, "awards.json"));
    r.push.calls.length = 0;
    r.push.answerWith(200);

    const restarted = r.open();
    restarted.recheck();
    await restarted.idle();
    r.clock.advance(DAY_MS);
    await restarted.pushDue();
    await restarted.sweepDeposits();
    await restarted.idle();
    expect(r.push.pushesOf(DEPOSIT_QUEST_ID)).toHaveLength(1);
    expect(r.push.pushesOf(DEPOSIT_QUEST_ID).map((call) => call.user)).toEqual([wallet]);
  });

  it("sends nothing while an award is being saved, however often a push is asked for", async () => {
    const folder = tempFolder();
    const r = depositRig(folder);
    const person = newPerson();
    const wallet = person.wallet.key;
    r.chain.add(wallet, depositTransaction(wallet, wallet, NINE_USDC));
    const awardSavedAtSend: boolean[] = [];
    const sending = r.push.fetch;
    r.push.fetch = ((url: unknown, init?: RequestInit) => {
      const saved = existsSync(join(folder, "awards.json"))
        ? readFileSync(join(folder, "awards.json"), "utf8").includes('"firstDeposit"')
        : false;
      awardSavedAtSend.push(saved);
      return (sending as (u: unknown, i?: RequestInit) => Promise<Response>)(url, init);
    }) as typeof fetch;

    let releaseSave: () => void = () => {};
    const saveHeld = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    const realSave = QuestState.prototype.saveAwards;
    const slowSave = vi
      .spyOn(QuestState.prototype, "saveAwards")
      .mockImplementation(async function (this: QuestState) {
        await saveHeld;
        return realSave.call(this);
      });
    try {
      const service = r.open();
      await switchOn(service, r.clock, person);
      while (!existsSync(join(folder, "outbox.json"))) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      for (let turn = 0; turn < 20; turn += 1) {
        await new Promise((resolve) => setImmediate(resolve));
        await service.pushDue();
      }
      expect(awardSavedAtSend).toEqual([]);
      expect(existsSync(join(folder, "awards.json"))).toBe(false);

      releaseSave();
      await service.idle();
      expect(awardSavedAtSend).toEqual([true]);
    } finally {
      slowSave.mockRestore();
    }
  });

  it("sends nothing while the award write keeps failing, and sends once it has landed", async () => {
    const folder = tempFolder();
    const r = depositRig(folder);
    const person = newPerson();
    const wallet = person.wallet.key;
    r.chain.add(wallet, depositTransaction(wallet, wallet, NINE_USDC));
    const awardSavedAtSend: boolean[] = [];
    const sending = r.push.fetch;
    r.push.fetch = ((url: unknown, init?: RequestInit) => {
      const saved = existsSync(join(folder, "awards.json"))
        ? readFileSync(join(folder, "awards.json"), "utf8").includes('"firstDeposit"')
        : false;
      awardSavedAtSend.push(saved);
      return (sending as (u: unknown, i?: RequestInit) => Promise<Response>)(url, init);
    }) as typeof fetch;

    const realSave = QuestState.prototype.saveAwards;
    let failures = 1;
    const failingSave = vi
      .spyOn(QuestState.prototype, "saveAwards")
      .mockImplementation(async function (this: QuestState) {
        if (failures > 0) {
          failures -= 1;
          throw new Error("the disk is full");
        }
        return realSave.call(this);
      });
    try {
      const service = r.open();
      await switchOn(service, r.clock, person);
      while (failingSave.mock.calls.length === 0) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      for (let turn = 0; turn < 20; turn += 1) {
        await new Promise((resolve) => setImmediate(resolve));
        await service.pushDue();
      }
      expect(awardSavedAtSend).toEqual([]);
      expect(r.errors).toContain("saving the quest awards");

      await service.idle();
      expect(awardSavedAtSend).toEqual([true]);
      expect(r.push.pushesOf(DEPOSIT_QUEST_ID)).toHaveLength(1);
    } finally {
      failingSave.mockRestore();
    }
  });

  it("finishes an award write a stop cut short when the same service starts again", async () => {
    const folder = tempFolder();
    const r = depositRig(folder);
    const person = newPerson();
    const wallet = person.wallet.key;
    r.chain.add(wallet, depositTransaction(wallet, wallet, NINE_USDC));
    const awardSavedAtSend: boolean[] = [];
    const sending = r.push.fetch;
    r.push.fetch = ((url: unknown, init?: RequestInit) => {
      const saved = existsSync(join(folder, "awards.json"))
        ? readFileSync(join(folder, "awards.json"), "utf8").includes('"firstDeposit"')
        : false;
      awardSavedAtSend.push(saved);
      return (sending as (u: unknown, i?: RequestInit) => Promise<Response>)(url, init);
    }) as typeof fetch;

    const realSave = QuestState.prototype.saveAwards;
    let diskWorks = false;
    const save = vi.spyOn(QuestState.prototype, "saveAwards").mockImplementation(async function (
      this: QuestState,
    ) {
      if (!diskWorks) throw new Error("the disk is full");
      return realSave.call(this);
    });
    const service = r.open();
    try {
      service.start();
      await switchOn(service, r.clock, person);
      while (save.mock.calls.length === 0) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      await service.stop();
      expect(awardSavedAtSend).toEqual([]);

      diskWorks = true;
      service.start();
      await service.idle();
      expect(awardSavedAtSend).toEqual([true]);
      expect(r.push.pushesOf(DEPOSIT_QUEST_ID)).toHaveLength(1);
    } finally {
      await service.stop();
      save.mockRestore();
    }
  });

  it("has the outbox entry and the award on disk before it sends", async () => {
    const folder = tempFolder();
    const r = depositRig(folder);
    const service = r.open();
    const person = newPerson();
    const wallet = person.wallet.key;
    r.chain.add(wallet, depositTransaction(wallet, wallet, NINE_USDC));
    r.push.answerWith(503);
    await switchOn(service, r.clock, person);
    await service.idle();
    const awards = JSON.parse(readFileSync(join(folder, "awards.json"), "utf8")) as {
      awards: { wallet: string; quest: string }[];
    };
    const outbox = JSON.parse(readFileSync(join(folder, "outbox.json"), "utf8")) as {
      entries: { wallet: string; questId: string }[];
    };
    expect(awards.awards).toContainEqual(
      expect.objectContaining({ wallet, quest: "firstDeposit" }),
    );
    expect(outbox.entries).toContainEqual(
      expect.objectContaining({ wallet, questId: DEPOSIT_QUEST_ID }),
    );
  });

  it("is off without its quest id, and the other quests are untouched", async () => {
    const r = depositRig();
    const { firstDeposit: _off, ...threeIds } = { ...QUEST_IDS, firstDeposit: DEPOSIT_QUEST_ID };
    const service = new QuestService({
      folder: tempFolder(),
      clock: r.clock,
      markets: [],
      questIds: threeIds,
      deposits: {
        chain: r.chain,
        qualifies: (wallet, transaction) => gaslessDepositBy(SPONSOR, MINT, wallet, transaction),
      },
      seatOpened: null,
      push: { url: "https://quests.test/push", apiKey: "test-key", fetch: r.push.fetch },
      onError: () => {},
    });
    const person = newPerson();
    r.chain.add(
      person.wallet.key,
      depositTransaction(person.wallet.key, person.wallet.key, NINE_USDC),
    );
    await switchOn(service, r.clock, person);
    await service.sweepDeposits();
    await service.idle();
    expect(r.chain.fetched).toHaveLength(0);
    expect(r.push.calls).toHaveLength(0);
  });
});

describe("the first deposit quest id", () => {
  const base: Record<string, string> = {
    MAGICBLOCK_QUESTS_API_KEY: "key",
    QUEST_GET_STARTED_ID: "1",
    QUEST_THREE_DAYS_ID: "2",
    QUEST_STREAK_ID: "3",
  };
  const settingsFor = (env: Record<string, string>) =>
    questSettings(loadConfig(env as NodeJS.ProcessEnv));

  it("leaves the other three quests working when it is unset", () => {
    expect(settingsFor(base)?.questIds).toEqual({ getStarted: "1", threeDays: "2", streak: "3" });
  });

  it("enables the fourth quest when it is set with the sponsor's public key", () => {
    const settings = settingsFor({
      ...base,
      QUEST_FIRST_DEPOSIT_ID: "4",
      QUEST_DEPOSIT_SPONSOR: SPONSOR,
    });
    expect(settings?.questIds).toEqual({
      getStarted: "1",
      threeDays: "2",
      streak: "3",
      firstDeposit: "4",
    });
    expect(settings?.depositSponsor).toBe(SPONSOR);
  });

  it("keeps the fourth quest off when the sponsor is not set, and the others working", () => {
    const settings = settingsFor({ ...base, QUEST_FIRST_DEPOSIT_ID: "4" });
    expect(settings?.questIds).toEqual({ getStarted: "1", threeDays: "2", streak: "3" });
    expect(settings?.depositSponsor).toBeUndefined();
  });

  it("must have a sponsor that is a public key", () => {
    expect(() => settingsFor({ ...base, QUEST_DEPOSIT_SPONSOR: "not a key" })).toThrow();
  });

  it("does not start any quest on its own", () => {
    const { QUEST_STREAK_ID: _missing, ...rest } = base;
    expect(settingsFor({ ...rest, QUEST_FIRST_DEPOSIT_ID: "4" })).toBeNull();
  });

  it("must be a quest number", () => {
    expect(() => settingsFor({ ...base, QUEST_FIRST_DEPOSIT_ID: "four" })).toThrow();
  });
});

describe("reading a transaction from Solana", () => {
  const failingWith = (error: unknown) =>
    solanaDepositChain({
      getTransaction: async () => {
        throw error;
      },
    } as unknown as Connection);

  it("takes a transaction version the client cannot read for one that is not a deposit", async () => {
    const unsupported = Object.assign(
      new Error("Transaction version (1) is not supported by the requesting client"),
      { code: -32015 },
    );
    const read = await failingWith(unsupported).transaction("sig");
    expect(read?.succeeded).toBe(false);
  });

  it("lets every other error through", async () => {
    await expect(failingWith(new Error("fetch failed")).transaction("sig")).rejects.toThrow(
      "fetch failed",
    );
    await expect(
      failingWith(Object.assign(new Error("rate limited"), { code: 429 })).transaction("sig"),
    ).rejects.toThrow("rate limited");
  });
});
