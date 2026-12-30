import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import {
  DepositSponsorDesk,
  type SponsorAnswer,
  usdcAccountOf,
} from "../src/rollup/deposit-sponsor.js";
import { FileSponsorLedger } from "../src/rollup/sponsor-ledger.js";
import {
  FEE_ATOMS,
  FakeSponsorChain,
  MAX_PRIORITY_LAMPORTS,
  MAX_UNITS,
  MIN_ATOMS,
  PRICE,
  RENT_FEE_ATOMS,
  VALIDATOR,
  assemble,
  deskFor,
  encoded,
  fundInstructions,
  keyAccountOf,
  newRig,
  returnInstructions,
  signedFund,
  signedReturn,
  transferChecked,
} from "./deposit-sponsor-helpers.js";

const BALANCE = 7_000_000n;
/** The priority fee of 30000 units at 20000 micro-lamports. */
const PRIORITY_FEE = 600n;
/** A fund has three signatures at 5000. */
const FUND_FEES = 15_000n + PRIORITY_FEE;
/** A return has two signatures at 5000. */
const RETURN_FEES = 10_000n + PRIORITY_FEE;
const RENT = 754_475n;
/** A fund with the account's rent, for a transaction that makes the account. */
const WITH_RENT = FUND_FEES + RENT;
/** The helper fund at the caps: the most priority fee on top of the base fees. */
const FEES_AT_CAPS = 15_000n + BigInt(MAX_PRIORITY_LAMPORTS);

const refusedWith = (answer: SponsorAnswer, status: 400 | 503, reason: string) => {
  expect(answer.ok).toBe(false);
  if (answer.ok) return;
  expect(answer.status).toBe(status);
  expect(answer.reason).toContain(reason);
};

const ownerOf = (rig: ReturnType<typeof newRig>) => rig.owner.publicKey.toBase58();
const tempLedgerPath = () => join(mkdtempSync(join(tmpdir(), "sponsor-")), "deposit-sponsor.json");

describe("the two shapes of a FUND transaction", () => {
  it("signs one where the sponsor pays for the account and is paid the rent fee, and one where the wallet pays for it", async () => {
    for (const shape of ["create", "plain"] as const) {
      const rig = newRig();
      const { desk } = deskFor(rig, undefined, { bound: false });

      const answer = await desk.sponsorDeposit(
        ownerOf(rig),
        signedFund(rig, fundInstructions(rig, { shape })),
      );

      expect(answer.ok, shape).toBe(true);
    }
  });

  it("promises rent only for the shape where the sponsor pays for the account", async () => {
    const rig = newRig();
    const { desk } = deskFor(rig, undefined, { limits: { hourlyLamports: 3n * FUND_FEES } });
    const plain = () => signedFund(rig, fundInstructions(rig, { shape: "plain" }));

    const plainAnswers = [];
    for (let i = 0; i < 4; i += 1)
      plainAnswers.push((await desk.sponsorDeposit(ownerOf(rig), plain())).ok);
    const create = await desk.sponsorDeposit(ownerOf(rig), signedFund(rig));

    expect(plainAnswers).toEqual([true, true, true, false]);
    refusedWith(create, 503, "spending limit for this hour");
  });

  it("promises the rent in full for the shape where the sponsor pays for the account", async () => {
    const rig = newRig();
    const { desk } = deskFor(rig, undefined, { limits: { hourlyLamports: WITH_RENT + FUND_FEES } });

    const first = await desk.sponsorDeposit(ownerOf(rig), signedFund(rig));
    const second = await desk.sponsorDeposit(ownerOf(rig), signedFund(rig));

    expect(first.ok).toBe(true);
    refusedWith(second, 503, "spending limit for this hour");
  });
});

describe("a return", () => {
  const bound = async (shape: "create" | "plain") => {
    const rig = newRig();
    const chain = new FakeSponsorChain();
    chain.balance = BALANCE;
    const { desk, ledger } = deskFor(rig, chain);
    const ask = (text: string, owner?: string) =>
      desk.sponsorReturn(rig.key.publicKey.toBase58(), owner, text);
    return { rig, chain, desk, ledger, ask, signed: () => signedReturn(rig, BALANCE, shape) };
  };

  it("is signed in the shape that makes nothing, for the whole balance", async () => {
    const { ask, signed } = await bound("plain");
    expect((await ask(signed())).ok).toBe(true);
  });

  it("is signed in the shape that makes the owner's account, paying the rent fee out of the balance", async () => {
    const { ask, signed, rig } = await bound("create");
    expect((await ask(signed(), ownerOf(rig))).ok).toBe(true);
  });

  it("is refused when the two transfers do not add up to the whole balance", async () => {
    const { rig, ask } = await bound("create");
    const [limit, price, create, toOwner, toSponsor] = returnInstructions(rig, BALANCE);
    const short = transferChecked(
      usdcAccountOf(rig.key.publicKey),
      usdcAccountOf(rig.owner.publicKey),
      rig.key.publicKey,
      BALANCE - RENT_FEE_ATOMS - 1n,
    );

    const text = encoded(
      assemble([limit, price, create, short, toSponsor], rig.sponsor.publicKey, [rig.key]),
    );

    refusedWith(await ask(text), 400, "whole balance");
    expect(toOwner).toBeDefined();
  });

  it("is refused when the payment for the account is not exactly the rent fee", async () => {
    const { rig, ask } = await bound("create");
    const [limit, price, create] = returnInstructions(rig, BALANCE);
    const key = rig.key.publicKey;
    for (const rent of [RENT_FEE_ATOMS - 1n, RENT_FEE_ATOMS + 1n]) {
      const text = encoded(
        assemble(
          [
            limit,
            price,
            create,
            transferChecked(
              usdcAccountOf(key),
              usdcAccountOf(rig.owner.publicKey),
              key,
              BALANCE - rent,
            ),
            transferChecked(usdcAccountOf(key), usdcAccountOf(rig.sponsor.publicKey), key, rent),
          ],
          rig.sponsor.publicKey,
          [rig.key],
        ),
      );
      refusedWith(await ask(text), 400, `exactly ${RENT_FEE_ATOMS} atoms`);
    }
  });

  it("is refused when the rent fee would leave nothing for the wallet", async () => {
    const { rig, chain, ask } = await bound("create");
    chain.balance = RENT_FEE_ATOMS;

    refusedWith(await ask(signedReturn(rig, RENT_FEE_ATOMS, "create")), 400, "leave something");
  });

  it("is refused to a plain destination that is not the wallet the key was made for", async () => {
    const { rig, ask } = await bound("plain");
    const elsewhere = { ...rig, owner: Keypair.generate() };

    refusedWith(
      await ask(signedReturn(elsewhere, BALANCE, "plain")),
      400,
      "only be returned to the wallet it was made for",
    );
  });

  it("is refused to a plain destination that is the sponsor's or the key's own account", async () => {
    const { rig, ask } = await bound("plain");
    const [limit, price] = returnInstructions(rig, BALANCE, "plain");
    for (const target of [rig.sponsor.publicKey, rig.key.publicKey]) {
      const text = encoded(
        assemble(
          [
            limit,
            price,
            transferChecked(
              usdcAccountOf(rig.key.publicKey),
              usdcAccountOf(target),
              rig.key.publicKey,
              BALANCE,
            ),
          ],
          rig.sponsor.publicKey,
          [rig.key],
        ),
      );
      refusedWith(await ask(text), 400, "another wallet's account");
    }
  });

  it("names the wallet it is for, whichever shape it takes", async () => {
    const { rig, ask, signed } = await bound("plain");

    refusedWith(
      await ask(signed(), Keypair.generate().publicKey.toBase58()),
      400,
      "not the one named",
    );
    expect(rig).toBeDefined();
  });

  it("counts against the same budget, and promises no rent in the shape that makes nothing", async () => {
    const rig = newRig();
    const chain = new FakeSponsorChain();
    chain.balance = BALANCE;
    const { desk } = deskFor(rig, chain, { limits: { hourlyLamports: RETURN_FEES } });
    const ask = (shape: "create" | "plain") =>
      desk.sponsorReturn(
        rig.key.publicKey.toBase58(),
        undefined,
        signedReturn(rig, BALANCE, shape),
      );

    refusedWith(await ask("create"), 503, "spending limit for this hour");
    expect((await ask("plain")).ok).toBe(true);
  });
});

describe("a return is bound to the wallet its key was made for", () => {
  it("writes the key down, by its USDC account, before a FUND transaction is handed back", async () => {
    const rig = newRig();
    const { desk, ledger } = deskFor(rig, undefined, { bound: false });

    expect(ledger.recordOf(keyAccountOf(rig))).toBeUndefined();
    const answer = await desk.sponsorDeposit(ownerOf(rig), signedFund(rig));

    expect(answer.ok).toBe(true);
    expect(ledger.recordOf(keyAccountOf(rig))).toEqual({ owner: ownerOf(rig), returns: 0 });
  });

  it("signs a return for the wallet its key was made for, after the FUND that made it", async () => {
    for (const shape of ["create", "plain"] as const) {
      const rig = newRig();
      const { desk, chain } = deskFor(rig, undefined, { bound: false });
      chain.balance = BALANCE;
      await desk.sponsorDeposit(ownerOf(rig), signedFund(rig, fundInstructions(rig, { shape })));

      const answer = await desk.sponsorReturn(
        rig.key.publicKey.toBase58(),
        undefined,
        signedReturn(rig, BALANCE, shape),
      );

      expect(answer.ok, shape).toBe(true);
    }
  });

  it("refuses a return for a key it never made for a deposit", async () => {
    const rig = newRig();
    const { desk, chain } = deskFor(rig, undefined, { bound: false });
    chain.balance = BALANCE;

    const answer = await desk.sponsorReturn(
      rig.key.publicKey.toBase58(),
      undefined,
      signedReturn(rig, BALANCE),
    );

    refusedWith(answer, 400, "did not make this key");
    expect(chain.simulated).toHaveLength(0);
  });

  it("refuses a return to any wallet but the one the key was made for", async () => {
    const rig = newRig();
    const { desk, chain } = deskFor(rig);
    chain.balance = BALANCE;
    const elsewhere = { ...rig, owner: Keypair.generate() };

    const answer = await desk.sponsorReturn(
      rig.key.publicKey.toBase58(),
      undefined,
      signedReturn(elsewhere, BALANCE),
    );

    refusedWith(answer, 400, "only be returned to the wallet it was made for");
  });

  it("signs a limited number of returns for one key", async () => {
    const rig = newRig();
    const { desk, chain, ledger } = deskFor(rig, undefined, { limits: { maxReturns: 2 } });
    chain.balance = BALANCE;
    const ask = () =>
      desk.sponsorReturn(rig.key.publicKey.toBase58(), undefined, signedReturn(rig, BALANCE));

    expect((await ask()).ok).toBe(true);
    expect((await ask()).ok).toBe(true);
    refusedWith(await ask(), 400, "as many returns");
    expect(ledger.recordOf(keyAccountOf(rig))?.returns).toBe(2);
  });

  it("refuses a FUND transaction for a key made for another wallet", async () => {
    const rig = newRig();
    const { desk } = deskFor(rig);
    const thief = newRig();
    const text = encoded(
      assemble(
        fundInstructions({ ...thief, sponsor: rig.sponsor, key: rig.key }),
        rig.sponsor.publicKey,
        [thief.owner, rig.key],
      ),
    );

    refusedWith(await desk.sponsorDeposit(ownerOf(thief), text), 400, "made for another wallet");
  });

  it("does not bind a key to a wallet that cannot sign for the key", async () => {
    const rig = newRig();
    const { desk, ledger } = deskFor(rig, undefined, { bound: false });
    const attacker = { ...rig, owner: Keypair.generate() };

    const answer = await desk.sponsorDeposit(
      ownerOf(attacker),
      signedFund(attacker, fundInstructions(attacker), [attacker.owner]),
    );

    refusedWith(answer, 400, "key's signature is missing or does not verify");
    expect(ledger.recordOf(keyAccountOf(rig))).toBeUndefined();
  });

  it("still asks for the key's whole balance", async () => {
    const rig = newRig();
    const { desk, chain } = deskFor(rig);
    chain.balance = BALANCE;

    const answer = await desk.sponsorReturn(
      rig.key.publicKey.toBase58(),
      undefined,
      signedReturn(rig, BALANCE - 1n, "plain"),
    );

    refusedWith(answer, 400, "whole balance");
  });
});

describe("the sponsor's record is written before it counts", () => {
  it("changes nothing, and answers 503, when the write fails", async () => {
    const rig = newRig();
    const { desk, ledger } = deskFor(rig, undefined, { bound: false });
    ledger.failing = true;

    const answer = await desk.sponsorDeposit(ownerOf(rig), signedFund(rig));

    refusedWith(answer, 503, "could not write the deposit down");
    expect(ledger.recordOf(keyAccountOf(rig))).toBeUndefined();
    expect(ledger.promisesSince(0)).toEqual([]);
  });

  it("does not leave a binding a retry could use, nor a promise that eats the budget", async () => {
    const rig = newRig();
    const { desk, ledger } = deskFor(rig, undefined, {
      bound: false,
      limits: { hourlyLamports: WITH_RENT },
    });
    ledger.failing = true;
    await desk.sponsorDeposit(ownerOf(rig), signedFund(rig));
    ledger.failing = false;

    const retry = await desk.sponsorDeposit(ownerOf(rig), signedFund(rig));

    expect(retry.ok).toBe(true);
  });

  it("does not count a return the write of which failed", async () => {
    const rig = newRig();
    const { desk, ledger, chain } = deskFor(rig);
    chain.balance = BALANCE;
    ledger.failing = true;

    const answer = await desk.sponsorReturn(
      rig.key.publicKey.toBase58(),
      undefined,
      signedReturn(rig, BALANCE),
    );

    refusedWith(answer, 503, "could not write the deposit down");
    expect(ledger.recordOf(keyAccountOf(rig))?.returns).toBe(0);
  });
});

describe("what the sponsor promised survives a restart", () => {
  const deskOver = (
    rig: ReturnType<typeof newRig>,
    path: string,
    nowMs: number,
    hourly: bigint,
  ) => {
    const chain = new FakeSponsorChain();
    chain.sponsorAccount = usdcAccountOf(rig.sponsor.publicKey);
    chain.validator = VALIDATOR;
    const ledger = new FileSponsorLedger(path, nowMs);
    return {
      ledger,
      desk: new DepositSponsorDesk({
        key: rig.sponsor,
        validator: VALIDATOR,
        limits: {
          feeAtoms: FEE_ATOMS,
          rentFeeAtoms: RENT_FEE_ATOMS,
          minAtoms: MIN_ATOMS,
          maxComputeUnits: MAX_UNITS,
          maxPriorityLamports: MAX_PRIORITY_LAMPORTS,
          minSponsorLamports: 50_000_000n,
          hourlyLamports: hourly,
          maxReturns: 3,
          maxKeysPerOwner: 2,
        },
        chain,
        ledger,
        nowMs: () => nowMs,
      }),
    };
  };

  it("counts a promise made before the restart against the hourly budget", async () => {
    const rig = newRig();
    const path = tempLedgerPath();
    const first = deskOver(rig, path, 1_000_000, WITH_RENT);
    expect((await first.desk.sponsorDeposit(ownerOf(rig), signedFund(rig))).ok).toBe(true);

    const restarted = deskOver(rig, path, 1_030_000, WITH_RENT);

    refusedWith(
      await restarted.desk.sponsorDeposit(ownerOf(rig), signedFund(rig)),
      503,
      "spending limit for this hour",
    );
  });

  it("counts a promise made before the restart against the SOL floor until its blockhash expires", async () => {
    const rig = newRig();
    const path = tempLedgerPath();
    const first = deskOver(rig, path, 1_000_000, 100_000_000n);
    expect((await first.desk.sponsorDeposit(ownerOf(rig), signedFund(rig))).ok).toBe(true);
    const lowChain = (nowMs: number) => {
      const over = deskOver(rig, path, nowMs, 100_000_000n);
      return over;
    };

    const soon = lowChain(1_060_000);
    expect(soon.ledger.promisesSince(1_060_000 - 120_000)).toHaveLength(1);
    const later = lowChain(1_130_000);
    expect(later.ledger.promisesSince(1_130_000 - 120_000)).toHaveLength(0);
    expect(later.ledger.promisesSince(1_130_000 - 3_600_000)).toHaveLength(1);
  });

  it("remembers the key and the returns, and drops promises older than the hour", async () => {
    const path = tempLedgerPath();
    const ledger = new FileSponsorLedger(path, 1_000);
    await ledger.commit({
      promise: { atMs: 1_000, lamports: 7n },
      bind: { key: "key-a", owner: "owner-a" },
    });
    await ledger.commit({ promise: { atMs: 2_000, lamports: 5n }, returned: "key-a" });

    const same = new FileSponsorLedger(path, 3_000);
    expect(same.recordOf("key-a")).toEqual({ owner: "owner-a", returns: 1 });
    expect(same.promisesSince(0).map((p) => p.lamports)).toEqual([7n, 5n]);
    const later = new FileSponsorLedger(path, 2_000 + 3_600_000);
    expect(later.promisesSince(0).map((p) => p.lamports)).toEqual([5n].slice(1));
  });
});

describe("what the sponsor promises to spend", () => {
  it("holds each signature's worst case against the SOL floor until its blockhash has expired", async () => {
    const rig = newRig();
    let now = 0;
    const chain = new FakeSponsorChain();
    chain.lamports = 50_000_000n + 2n * WITH_RENT - 1n;
    const { desk } = deskFor(rig, chain, { nowMs: () => now });

    const first = await desk.sponsorDeposit(ownerOf(rig), signedFund(rig));
    const second = await desk.sponsorDeposit(ownerOf(rig), signedFund(rig));
    now = 119_000;
    const third = await desk.sponsorDeposit(ownerOf(rig), signedFund(rig));
    now = 121_000;
    const fourth = await desk.sponsorDeposit(ownerOf(rig), signedFund(rig));

    expect(first.ok).toBe(true);
    refusedWith(second, 503, "low on SOL");
    refusedWith(third, 503, "low on SOL");
    expect(fourth.ok).toBe(true);
  });

  it("does not sign for a balance the unsent signatures have already spoken for", async () => {
    const rig = newRig();
    const chain = new FakeSponsorChain();
    chain.lamports = 50_000_000n + WITH_RENT;
    const { desk } = deskFor(rig, chain);

    const answers = [];
    for (let i = 0; i < 4; i += 1) {
      answers.push((await desk.sponsorDeposit(ownerOf(rig), signedFund(rig))).ok);
    }

    expect(answers).toEqual([true, false, false, false]);
  });

  it("limits the worst case it gives out in an hour, with the priority fee at the transaction's own price", async () => {
    const rig = newRig();
    let now = 0;
    const { desk } = deskFor(rig, undefined, {
      nowMs: () => now,
      limits: { hourlyLamports: FEES_AT_CAPS },
    });
    const atCaps = () =>
      signedFund(rig, fundInstructions(rig, { units: MAX_UNITS, price: PRICE, shape: "plain" }));

    const first = await desk.sponsorDeposit(ownerOf(rig), atCaps());
    const second = await desk.sponsorDeposit(ownerOf(rig), atCaps());
    now = 3_599_000;
    const stillSecond = await desk.sponsorDeposit(ownerOf(rig), atCaps());
    now = 3_601_000;
    const third = await desk.sponsorDeposit(ownerOf(rig), atCaps());

    expect(first.ok).toBe(true);
    refusedWith(second, 503, "spending limit for this hour");
    refusedWith(stillSecond, 503, "spending limit for this hour");
    expect(third.ok).toBe(true);
  });

  it("promises the base fee of all three signatures of a fund, and no less", async () => {
    const rig = newRig();
    const fund = (hourlyLamports: bigint) =>
      deskFor(rig, undefined, { limits: { hourlyLamports } }).desk.sponsorDeposit(
        ownerOf(rig),
        signedFund(rig, fundInstructions(rig, { shape: "plain" })),
      );

    expect((await fund(FUND_FEES)).ok).toBe(true);
    refusedWith(await fund(FUND_FEES - 1n), 503, "spending limit for this hour");
  });

  it("promises the base fee of both signatures of a return, and no less", async () => {
    const rig = newRig();
    const chain = new FakeSponsorChain();
    chain.balance = BALANCE;
    const sign = (hourlyLamports: bigint) =>
      deskFor(rig, chain, { limits: { hourlyLamports } }).desk.sponsorReturn(
        rig.key.publicKey.toBase58(),
        undefined,
        signedReturn(rig, BALANCE, "plain"),
      );

    expect((await sign(RETURN_FEES)).ok).toBe(true);
    refusedWith(await sign(RETURN_FEES - 1n), 503, "spending limit for this hour");
  });

  it("promises nothing for a transaction it refuses", async () => {
    const rig = newRig();
    const chain = new FakeSponsorChain();
    const { desk } = deskFor(rig, chain, { limits: { hourlyLamports: WITH_RENT } });
    chain.simulationError = "AccountNotFound";

    refusedWith(
      await desk.sponsorDeposit(ownerOf(rig), signedFund(rig)),
      400,
      "Solana would refuse",
    );
    chain.simulationError = null;

    expect((await desk.sponsorDeposit(ownerOf(rig), signedFund(rig))).ok).toBe(true);
  });

  it("does not let two requests at once promise the same budget", async () => {
    const rig = newRig();
    const { desk } = deskFor(rig, undefined, { limits: { hourlyLamports: WITH_RENT } });

    const answers = await Promise.all([
      desk.sponsorDeposit(ownerOf(rig), signedFund(rig)),
      desk.sponsorDeposit(ownerOf(rig), signedFund(rig)),
    ]);

    expect(answers.filter((answer) => answer.ok)).toHaveLength(1);
  });
});

describe("how many deposit keys one wallet may have", () => {
  const fund = (
    desk: ReturnType<typeof deskFor>["desk"],
    rig: ReturnType<typeof newRig>,
    key: Keypair,
  ) => desk.sponsorDeposit(ownerOf(rig), signedFund({ ...rig, key }));

  it("refuses a FUND for a new key beyond the limit, and says why", async () => {
    const rig = newRig();
    const { desk } = deskFor(rig, undefined, { bound: false });

    expect((await fund(desk, rig, Keypair.generate())).ok).toBe(true);
    expect((await fund(desk, rig, Keypair.generate())).ok).toBe(true);
    refusedWith(
      await fund(desk, rig, Keypair.generate()),
      400,
      "as many deposit keys as the sponsor allows",
    );
  });

  it("still signs for a key the wallet already has, and for other wallets", async () => {
    const rig = newRig();
    const { desk } = deskFor(rig, undefined, { bound: false });
    const [one, two] = [Keypair.generate(), Keypair.generate()];
    await fund(desk, rig, one);
    await fund(desk, rig, two);

    expect((await fund(desk, rig, one)).ok).toBe(true);
    const other = { ...newRig(), sponsor: rig.sponsor };
    expect((await fund(desk, other, Keypair.generate())).ok).toBe(true);
  });

  it("follows the configured limit", async () => {
    const rig = newRig();
    const { desk } = deskFor(rig, undefined, { bound: false, limits: { maxKeysPerOwner: 1 } });

    expect((await fund(desk, rig, Keypair.generate())).ok).toBe(true);
    refusedWith(await fund(desk, rig, Keypair.generate()), 400, "as many deposit keys");
  });
});
