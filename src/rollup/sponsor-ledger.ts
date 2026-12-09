import { z } from "zod";
import { JsonFile } from "../quests/json-file.js";

/** How long a promise counts against the sponsor's hourly budget. */
export const PROMISE_WINDOW_MS = 3_600_000;

const recordSchema = z.object({ owner: z.string(), returns: z.number().int().min(0) });
const promiseSchema = z.object({
  atMs: z.number(),
  lamports: z.string().regex(/^\d+$/),
});
const fileSchema = z.object({
  keys: z.record(z.string(), recordSchema),
  promises: z.array(promiseSchema).default([]),
});

type Stored = z.infer<typeof fileSchema>;

/** What the sponsor remembers of a deposit key, which is named by its USDC token account. */
export interface KeyRecord {
  /** The wallet the key was made for. */
  owner: string;
  /** How many returns the sponsor has signed for this key. */
  returns: number;
}

/** What the sponsor promised to spend, worst case, on a signature it gave out. */
export interface Promised {
  atMs: number;
  lamports: bigint;
}

/** One step of the sponsor's memory: a promise, and with it a key made for a wallet or a return counted. */
export interface Change {
  promise: Promised;
  bind?: { key: string; owner: string };
  returned?: string;
}

/**
 * Which wallet each deposit key was made for, how many returns each has had, and the spending
 * promised in the last hour. A change reaches memory only after it has been written durably, so a
 * failed write leaves everything as it was and nothing is promised or bound.
 */
export class SponsorLedger {
  protected keys: Map<string, KeyRecord>;
  private promises: Promised[];

  constructor(
    private readonly save: (stored: Stored) => Promise<void>,
    initial: Stored = { keys: {}, promises: [] },
    nowMs = Date.now(),
  ) {
    this.keys = new Map(Object.entries(initial.keys));
    this.promises = initial.promises
      .map(({ atMs, lamports }) => ({ atMs, lamports: BigInt(lamports) }))
      .filter((promise) => nowMs - promise.atMs < PROMISE_WINDOW_MS);
  }

  recordOf(key: string): KeyRecord | undefined {
    return this.keys.get(key);
  }

  /** How many keys are written down for this wallet. */
  keyCountOf(owner: string): number {
    return [...this.keys.values()].filter((record) => record.owner === owner).length;
  }

  /** The promises made after `sinceMs`. */
  promisesSince(sinceMs: number): Promised[] {
    return this.promises.filter((promise) => promise.atMs > sinceMs);
  }

  /** Writes the change down, and only then makes it count. Rejects, changing nothing, when the write fails. */
  async commit(change: Change): Promise<void> {
    const keys = new Map(this.keys);
    if (change.bind) {
      const { key, owner } = change.bind;
      keys.set(key, { owner, returns: keys.get(key)?.returns ?? 0 });
    }
    if (change.returned) {
      const known = keys.get(change.returned);
      if (!known) throw new Error("a return was counted for an unknown key");
      keys.set(change.returned, { ...known, returns: known.returns + 1 });
    }
    const promises = [
      ...this.promises.filter((p) => change.promise.atMs - p.atMs < PROMISE_WINDOW_MS),
      change.promise,
    ];
    await this.save({
      keys: Object.fromEntries(keys),
      promises: promises.map((p) => ({ atMs: p.atMs, lamports: p.lamports.toString() })),
    });
    this.keys = keys;
    this.promises = promises;
  }
}

/** The ledger kept in one file under DATA_DIR. Throws when the file exists and cannot be read. */
export class FileSponsorLedger extends SponsorLedger {
  constructor(path: string, nowMs = Date.now()) {
    const file = new JsonFile(path, fileSchema, () => ({ keys: {}, promises: [] }), {
      noun: "deposit sponsor record",
      loss: "sponsored deposits will not start without it, because it would forget which wallet each key belongs to and what the sponsor has promised to spend.",
    });
    super((stored) => file.save(stored), file.load(), nowMs);
  }
}

/** A ledger that forgets everything on restart, and can be made to fail its writes. For tests. */
export class MemorySponsorLedger extends SponsorLedger {
  private readonly control: { failing: boolean; written: Stored };

  constructor() {
    const control = { failing: false, written: { keys: {}, promises: [] } as Stored };
    super(async (stored) => {
      if (control.failing) throw new Error("the ledger cannot be written");
      control.written = stored;
    });
    this.control = control;
  }

  set failing(value: boolean) {
    this.control.failing = value;
  }

  /** What the last successful write held, as a file would. */
  get written(): Stored {
    return this.control.written;
  }

  /** Has `key` already made for `owner`. */
  seed(key: string, owner: string): void {
    this.keys.set(key, { owner, returns: 0 });
  }
}
