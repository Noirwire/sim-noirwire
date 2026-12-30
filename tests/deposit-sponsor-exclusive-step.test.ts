import type { RollupBalanceAccounts } from "@noirwire/orderbook";
import { Keypair, VersionedTransaction } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import type { MakingBudget, SponsorAnswer } from "../src/rollup/deposit-sponsor.js";
import {
  FakeSponsorChain,
  type Rig,
  deskFor,
  fundInstructions,
  keyAccountOf,
  newRig,
  signedFund,
  signedReturn,
} from "./deposit-sponsor-helpers.js";

/** The configuration's default cap on one transaction's priority fee, under which the FUND's price stands for the making too. */
const PRIORITY_CAP = 1_000_000;
/**
 * Making a wallet's balance at the default FUND's price: one signature, the delegation's rent, the
 * balance's rent, the rent of the wallet's USDC account should it be gone, and 600000 units at
 * 20000 micro-lamports.
 */
const MAKING_WORST_CASE = 5_000n + 1_228_275n + 515_000n + 754_475n + 12_000n;
/** The default FUND's worst case: three signatures, 30000 units at 20000 micro-lamports, and the key's account rent. */
const FUND_WORST_CASE = 15_000n + 600n + 754_475n;
const RETURNED = 3_000_000n;

const messageOf = (transaction: VersionedTransaction): string =>
  Buffer.from(transaction.message.serialize()).toString("hex");

/** The fake Solana, where a posted transaction's blockhash can expire and the send of a balance runs `sending` first. */
class QueueChain extends FakeSponsorChain {
  private readonly expired = new Set<string>();
  sending: () => Promise<void> | void = () => undefined;

  /** From now on the posted transaction `text` fails its simulation as one whose blockhash expired. */
  expire(text: string): void {
    this.expired.add(messageOf(VersionedTransaction.deserialize(Buffer.from(text, "base64"))));
  }

  override async simulate(transaction: VersionedTransaction) {
    const simulated = await super.simulate(transaction);
    return this.expired.has(messageOf(transaction))
      ? { err: "BlockhashNotFound", logs: [] }
      : simulated;
  }

  override async makeRollupBalance(
    step: "create" | "delegate",
    accounts: RollupBalanceAccounts,
    payer: Keypair,
    budget: MakingBudget,
  ) {
    await this.sending();
    return super.makeRollupBalance(step, accounts, payer, budget);
  }
}

/** A send that waits until the test opens it. */
const gate = () => {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
};

/** Lets every request in flight run on until it waits for the gate or for the exclusive step. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const ownerOf = (rig: Rig) => rig.owner.publicKey.toBase58();
const sameSponsor = (rig: Rig): Rig => ({ ...newRig(), sponsor: rig.sponsor });
const lamportsOf = (promises: { lamports: string }[]) => promises.map(({ lamports }) => lamports);

const refusedWith = (answer: SponsorAnswer, status: 400 | 503, reason: string) => {
  expect(answer.ok).toBe(false);
  if (answer.ok) return;
  expect(answer.status).toBe(status);
  expect(answer.reason).toContain(reason);
};

/** A desk over `chain` for an unbound wallet whose own balance in the rollup is missing. */
const missingBalance = (rig: Rig, chain: QueueChain) => {
  const made = deskFor(rig, chain, {
    bound: false,
    limits: { maxPriorityLamports: PRIORITY_CAP },
  });
  chain.rollupBalances.set(ownerOf(rig), { exists: false, delegatedTo: null });
  return made;
};

describe("a FUND whose wallet balance has to be made first", () => {
  it("writes the making's reservation down before it sends it, and the key and the FUND's promise only once it is confirmed", async () => {
    const rig = newRig();
    const chain = new QueueChain();
    const { desk, ledger } = missingBalance(rig, chain);
    let atSend: unknown = null;
    chain.sending = () => {
      atSend = ledger.written;
    };

    const answer = await desk.sponsorDeposit(ownerOf(rig), signedFund(rig));

    expect(answer.ok).toBe(true);
    expect(atSend).toEqual({
      keys: {},
      promises: [{ atMs: expect.any(Number), lamports: String(MAKING_WORST_CASE) }],
    });
    expect(ledger.written.keys).toEqual({
      [keyAccountOf(rig)]: { owner: ownerOf(rig), returns: 0 },
    });
    expect(lamportsOf(ledger.written.promises)).toEqual([
      String(MAKING_WORST_CASE),
      String(FUND_WORST_CASE),
    ]);
  });

  it("keeps the making's reservation when the making fails, since a sent transaction may still land, and writes no key", async () => {
    const rig = newRig();
    const chain = new QueueChain();
    const { desk, ledger } = missingBalance(rig, chain);
    chain.makingFails = true;

    const answer = await desk.sponsorDeposit(ownerOf(rig), signedFund(rig));

    refusedWith(answer, 503, "balance in the rollup could not be made");
    expect(ledger.written.keys).toEqual({});
    expect(lamportsOf(ledger.written.promises)).toEqual([String(MAKING_WORST_CASE)]);
  });

  it("takes none of the wallet's keys when the making fails, so a later new key is still signed for", async () => {
    const rig = newRig();
    const chain = new QueueChain();
    const { desk, ledger } = missingBalance(rig, chain);
    chain.makingFails = true;
    const [first, second, third] = [Keypair.generate(), Keypair.generate(), Keypair.generate()];
    const fundWith = (key: Keypair) =>
      desk.sponsorDeposit(ownerOf(rig), signedFund({ ...rig, key }));

    refusedWith(await fundWith(first), 503, "could not be made");
    refusedWith(await fundWith(second), 503, "could not be made");
    chain.makingFails = false;

    expect((await fundWith(third)).ok).toBe(true);
    expect(ledger.recordOf(keyAccountOf({ ...rig, key: first }))).toBeUndefined();
    expect(ledger.recordOf(keyAccountOf({ ...rig, key: second }))).toBeUndefined();
    expect(ledger.keyCountOf(ownerOf(rig))).toBe(1);
  });

  it("sends nothing when the making's reservation cannot be written", async () => {
    const rig = newRig();
    const chain = new QueueChain();
    const { desk, ledger } = missingBalance(rig, chain);
    ledger.failing = true;

    const answer = await desk.sponsorDeposit(ownerOf(rig), signedFund(rig));

    refusedWith(answer, 503, "could not write the deposit down");
    expect(chain.made).toEqual([]);
  });
});

describe("a request whose blockhash expires before the sponsor signs it", () => {
  it("refuses a return that expired while it waited for the exclusive step, without counting it, and signs the fresh one at the last return allowed", async () => {
    const funder = newRig();
    const chain = new QueueChain();
    const { desk, ledger } = deskFor(funder, chain, { limits: { maxReturns: 1 } });
    const returner = sameSponsor(funder);
    ledger.seed(keyAccountOf(returner), ownerOf(returner));
    chain.balance = RETURNED;
    chain.rollupBalances.set(ownerOf(funder), { exists: false, delegatedTo: null });
    const send = gate();
    chain.sending = () => send.opened;
    const returnFrom = (text: string) =>
      desk.sponsorReturn(returner.key.publicKey.toBase58(), ownerOf(returner), text);

    const funding = desk.sponsorDeposit(ownerOf(funder), signedFund(funder));
    await settle();
    const queued = signedReturn(returner, RETURNED);
    const returning = returnFrom(queued);
    await settle();
    chain.expire(queued);
    send.open();

    expect((await funding).ok).toBe(true);
    refusedWith(await returning, 400, "blockhash is too old");
    expect(ledger.recordOf(keyAccountOf(returner))?.returns).toBe(0);

    expect((await returnFrom(signedReturn(returner, RETURNED, "plain"))).ok).toBe(true);
    expect(ledger.recordOf(keyAccountOf(returner))?.returns).toBe(1);
  });

  it("sends no balance for a FUND that expired while it waited, and writes nothing down for it", async () => {
    const first = newRig();
    const chain = new QueueChain();
    const { desk, ledger } = missingBalance(first, chain);
    const second = sameSponsor(first);
    chain.rollupBalances.set(ownerOf(second), { exists: false, delegatedTo: null });
    const send = gate();
    chain.sending = () => send.opened;

    const firstAnswer = desk.sponsorDeposit(ownerOf(first), signedFund(first));
    await settle();
    const queued = signedFund(second);
    const secondAnswer = desk.sponsorDeposit(ownerOf(second), queued);
    await settle();
    chain.expire(queued);
    send.open();

    expect((await firstAnswer).ok).toBe(true);
    refusedWith(await secondAnswer, 400, "blockhash is too old");
    expect(chain.made.map(({ accounts }) => accounts.owner.toBase58())).toEqual([ownerOf(first)]);
    expect(ledger.recordOf(keyAccountOf(second))).toBeUndefined();
    expect(lamportsOf(ledger.written.promises)).toEqual([
      String(MAKING_WORST_CASE),
      String(FUND_WORST_CASE),
    ]);
  });

  it("refuses a FUND that expired while its balance was made, keeping the making's reservation and writing no key, and signs the rebuilt one without making it again", async () => {
    const rig = newRig();
    const chain = new QueueChain();
    const { desk, ledger } = missingBalance(rig, chain);
    const posted = signedFund(rig);
    chain.sending = () => {
      chain.expire(posted);
      chain.rollupBalances.delete(ownerOf(rig));
    };

    refusedWith(await desk.sponsorDeposit(ownerOf(rig), posted), 400, "blockhash is too old");
    expect(ledger.written.keys).toEqual({});
    expect(lamportsOf(ledger.written.promises)).toEqual([String(MAKING_WORST_CASE)]);

    const rebuilt = signedFund(rig, fundInstructions(rig, { price: 20_001 }));
    expect((await desk.sponsorDeposit(ownerOf(rig), rebuilt)).ok).toBe(true);
    expect(chain.made).toHaveLength(1);
    expect(ledger.recordOf(keyAccountOf(rig))).toEqual({ owner: ownerOf(rig), returns: 0 });
  });
});
