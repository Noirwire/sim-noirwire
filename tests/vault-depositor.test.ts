import { describe, expect, it } from "vitest";
import { SeededRandom } from "../src/bots/rng.js";
import {
  type VaultCalled,
  type VaultChain,
  type VaultCounter,
  VaultDepositor,
  type VaultReading,
} from "../src/bots/vault-depositor.js";

const NAME = "bot:vault:0";
const EPOCH_SECONDS = 60;
const SECONDS_PER_ROUND = 10;

const ran: VaultCalled = { ran: true };
const refusal = (name: string, nothingPending = false): VaultCalled => ({
  refused: name,
  nothingPending,
});

/**
 * The maker vault as the program keeps it for one holder: requests wait for the epoch's cutoff,
 * the close prices them at the vault seat's equity then, deposits into shares and withdrawals
 * into a claim, and a claim moves what is owed onto the holder's seat.
 */
class FakeVault implements VaultChain {
  now = 1_000;
  nextCutoff = 1_000 + EPOCH_SECONDS;
  epoch = 1;
  total = 1_000_000_000n;
  equity = 1_000_000_000n;
  /** The vault seat's equity now, which the close strikes the price at. */
  live = 1_000_000_000n;
  priced = 0n;
  paidOut = 0n;
  minDeposit = 1_000_000n;
  collateral = 2_000_000_000n;
  entry = { shares: 0n, pendingDeposit: 0n, pendingWithdraw: 0n, claim: 0n };
  open = true;
  admits = true;
  calls: string[] = [];
  /** Shares the close mints over the price, and atoms it pays over it. */
  mintsExtra = 0n;
  paysExtra = 0n;
  /** A claim pays what is owed and leaves it owed. */
  claimKeeps = false;

  async read(): Promise<VaultReading> {
    return {
      closed: this.open ? null : "the exchange keeps the vault closed",
      admits: this.admits,
      epoch: this.epoch,
      totalShares: this.total,
      equity: this.equity,
      priced: this.priced,
      paidOut: this.paidOut,
      minDeposit: this.minDeposit,
      nextCutoff: this.nextCutoff,
      nowSeconds: this.now,
      entry: { ...this.entry },
      collateral: this.collateral,
    };
  }

  async requestDeposit(amount: bigint): Promise<VaultCalled> {
    this.calls.push(`deposit ${amount}`);
    if (this.now >= this.nextCutoff) return refusal("VaultCutoff (6261)");
    if (!this.admits) return refusal("VaultNotAllowed (6254)");
    if (amount < this.minDeposit) return refusal("VaultBelowMin (6255)");
    if (this.collateral <= amount) return refusal("VaultSeatWouldEmpty (6264)");
    this.collateral -= amount;
    this.entry.pendingDeposit += amount;
    return ran;
  }

  async requestWithdraw(shares: bigint): Promise<VaultCalled> {
    this.calls.push(`withdraw ${shares}`);
    if (this.now >= this.nextCutoff) return refusal("VaultCutoff (6261)");
    if (shares > this.entry.shares) return refusal("VaultInsufficientShares (6259)");
    this.entry.shares -= shares;
    this.entry.pendingWithdraw += shares;
    return ran;
  }

  async closeEpoch(): Promise<VaultCalled> {
    this.calls.push("close");
    if (this.now < this.nextCutoff) return refusal("VaultCutoff (6261)");
    const { pendingDeposit, pendingWithdraw } = this.entry;
    const struck = this.live;
    const minted =
      pendingDeposit > 0n ? (pendingDeposit * this.total) / struck + this.mintsExtra : 0n;
    const pay =
      pendingWithdraw > 0n ? (pendingWithdraw * struck) / this.total + this.paysExtra : 0n;
    this.entry = {
      shares: this.entry.shares + minted,
      pendingDeposit: 0n,
      pendingWithdraw: 0n,
      claim: this.entry.claim + pay,
    };
    this.total = this.total + minted - pendingWithdraw;
    this.equity = struck + pendingDeposit - pay;
    this.live = this.equity;
    this.priced += pendingDeposit;
    this.paidOut += pay;
    this.epoch += 1;
    while (this.nextCutoff <= this.now) this.nextCutoff += EPOCH_SECONDS;
    return ran;
  }

  async claim(): Promise<VaultCalled> {
    this.calls.push("claim");
    if (this.entry.claim === 0n) return refusal("VaultNothingPending (6258)", true);
    this.collateral += this.entry.claim;
    if (!this.claimKeeps) this.entry.claim = 0n;
    return ran;
  }
}

const depositorOn = (vault: FakeVault, seed = 7) => {
  const counts: Record<VaultCounter, number> = {
    requested: 0,
    closed: 0,
    settled: 0,
    claimed: 0,
    invariantFailures: 0,
  };
  const lines: string[] = [];
  const depositor = new VaultDepositor(vault, {
    name: NAME,
    owner: "Owner1111",
    random: new SeededRandom(seed),
    count: (counter, by) => (counts[counter] += by),
    report: (line) => lines.push(line),
  });
  return { depositor, counts, lines };
};

/** Rounds of the depositor, the clock moving on and the vault seat's equity drifting between them. */
const run = async (depositor: VaultDepositor, vault: FakeVault, rounds: number): Promise<void> => {
  const random = new SeededRandom(5);
  for (let round = 0; round < rounds; round += 1) {
    await depositor.tick();
    vault.now += SECONDS_PER_ROUND;
    vault.live += BigInt(random.nextInt(-1_000, 1_000)) * 1_000n;
  }
};

const failuresIn = (lines: string[]): string =>
  lines.filter((line) => line.startsWith(`INVARIANT FAILED ${NAME}:`)).join("\n");

describe("the vault depositor's cycle", () => {
  it("requests a deposit, closes the epoch at its cutoff, then withdraws its shares and claims", async () => {
    const vault = new FakeVault();
    const { depositor, lines } = depositorOn(vault);

    await run(depositor, vault, 16);

    expect(lines).toEqual([]);
    const kinds = vault.calls.map((call) => call.split(" ")[0]);
    expect(kinds.slice(0, 3)).toEqual(["deposit", "close", "withdraw"]);
    expect(kinds).toContain("claim");
    expect(vault.collateral).toBeGreaterThan(0n);
  });

  it("asks to claim again right after a claim, and is told nothing is pending", async () => {
    const vault = new FakeVault();
    const { depositor, counts } = depositorOn(vault);

    await run(depositor, vault, 16);

    const at = vault.calls.indexOf("claim");
    expect(vault.calls.slice(at, at + 2)).toEqual(["claim", "claim"]);
    expect(counts.claimed).toBe(1);
  });

  it("waits, saying so once, while the vault is closed", async () => {
    const vault = new FakeVault();
    vault.open = false;
    const { depositor, lines } = depositorOn(vault);

    await run(depositor, vault, 4);

    expect(vault.calls).toEqual([]);
    expect(lines).toEqual([`${NAME}: the exchange keeps the vault closed, so the depositor waits`]);
  });

  it("deposits nothing, saying so once, while the vault does not admit its owner", async () => {
    const vault = new FakeVault();
    vault.admits = false;
    const { depositor, lines } = depositorOn(vault);

    await run(depositor, vault, 4);

    expect(vault.calls.filter((call) => call.startsWith("deposit"))).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("Owner1111");
  });
});

describe("the vault depositor over many rounds", () => {
  it("deposits, withdraws and claims through many epochs, and finds no failure on a faithful vault", async () => {
    const vault = new FakeVault();
    const { depositor, counts, lines } = depositorOn(vault, 3);

    await run(depositor, vault, 400);

    expect(lines).toEqual([]);
    expect(counts.invariantFailures).toBe(0);
    for (const counter of ["requested", "closed", "settled", "claimed"] as const) {
      expect(counts[counter]).toBeGreaterThan(1);
    }
  });
});

describe("the vault depositor's invariants", () => {
  it("catches shares minted off the share price the close strikes", async () => {
    const vault = new FakeVault();
    vault.mintsExtra = 1n;
    const { depositor, counts, lines } = depositorOn(vault);

    await run(depositor, vault, 10);

    expect(counts.invariantFailures).toBeGreaterThan(0);
    expect(failuresIn(lines)).toContain("mints");
  });

  it("catches a withdrawal paid off the share price the close strikes", async () => {
    const vault = new FakeVault();
    vault.paysExtra = 1n;
    const { depositor, lines } = depositorOn(vault);

    await run(depositor, vault, 20);

    expect(failuresIn(lines)).toContain("pays");
  });

  it("catches a claim that can be claimed twice", async () => {
    const vault = new FakeVault();
    vault.claimKeeps = true;
    const { depositor, lines } = depositorOn(vault);

    await run(depositor, vault, 20);

    expect(failuresIn(lines)).toContain("claimed twice");
  });
});
