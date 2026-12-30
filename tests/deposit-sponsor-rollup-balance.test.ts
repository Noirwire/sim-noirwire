import { rollupBalanceTransaction } from "@noirwire/orderbook";
import {
  type AccountInfo,
  type Connection,
  Keypair,
  PublicKey,
  Transaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import {
  DepositSponsorDesk,
  type SponsorAnswer,
  USDC_MINT,
  solanaSponsorChain,
  usdcAccountOf,
} from "../src/rollup/deposit-sponsor.js";
import { MemorySponsorLedger } from "../src/rollup/sponsor-ledger.js";
import {
  LIMITS,
  VALIDATOR,
  deskFor,
  newRig,
  signedFund,
  signedReturn,
} from "./deposit-sponsor-helpers.js";

/** The default FUND's worst case: three signatures at 5000, 30000 units at 20000 micro-lamports, and the key's account rent. */
const FUND_WORST_CASE = 15_000n + 600n + 754_475n;
/** The rent of the delegation record (96 bytes) and metadata (125 bytes), at 2575 lamports a byte with 128 bytes on top. */
const DELEGATION_RENT = 576_800n + 651_475n;
/** Delegating a balance that exists: one signature and the delegation's rent. */
const DELEGATE_WORST_CASE = 5_000n + DELEGATION_RENT;
/** Making a balance: the delegation, the balance's rent (72 bytes), and the wallet's USDC account should it be gone. */
const CREATE_WORST_CASE = DELEGATE_WORST_CASE + 515_000n + 754_475n;

const ownerOf = (rig: ReturnType<typeof newRig>) => rig.owner.publicKey.toBase58();

const refusedWith = (answer: SponsorAnswer, status: 400 | 503, reason: string) => {
  expect(answer.ok).toBe(false);
  if (answer.ok) return;
  expect(answer.status).toBe(status);
  expect(answer.reason).toContain(reason);
};

const shapeOf = (instructions: TransactionInstruction[]) =>
  instructions.map(({ programId, keys, data }) => ({
    programId: programId.toBase58(),
    keys: keys.map(({ pubkey, isSigner, isWritable }) => [pubkey.toBase58(), isSigner, isWritable]),
    data: Buffer.from(data).toString("hex"),
  }));

const anAccount = (owner: PublicKey, data: Buffer, lamports = 1_000_000): AccountInfo<Buffer> => ({
  owner,
  data,
  lamports,
  executable: false,
  rentEpoch: 0,
});

/** Solana as the test sets it: the accounts it holds, and every transaction handed to it kept and confirmed, never sent on. */
const solanaHolding = (held: Map<string, AccountInfo<Buffer>>) => {
  const asked: string[] = [];
  const handed: Buffer[] = [];
  const connection = {
    simulateTransaction: async () => ({ value: { err: null, logs: [] } }),
    getBalance: async () => 1_000_000_000,
    getAccountInfo: async (address: PublicKey) => held.get(address.toBase58()) ?? null,
    getMultipleAccountsInfo: async (addresses: PublicKey[]) => {
      asked.push(...addresses.map((address) => address.toBase58()));
      return addresses.map((address) => held.get(address.toBase58()) ?? null);
    },
    getLatestBlockhash: async () => ({
      blockhash: Keypair.generate().publicKey.toBase58(),
      lastValidBlockHeight: 1,
    }),
    sendRawTransaction: async (raw: Buffer) => {
      handed.push(raw);
      return "signature";
    },
    getSignatureStatus: async () => ({ value: { confirmationStatus: "confirmed", err: null } }),
  } as unknown as Connection;
  return { connection, asked, handed };
};

describe("a sponsored deposit makes sure the exchange can pay the wallet's seat out", () => {
  it("makes the wallet's own balance and delegates it to the exchange's rollup before it signs, the sponsor paying and the only signer", async () => {
    const rig = newRig();
    const sponsor = rig.sponsor.publicKey;
    const solana = solanaHolding(
      new Map([[usdcAccountOf(sponsor).toBase58(), anAccount(PublicKey.default, Buffer.alloc(0))]]),
    );
    const desk = new DepositSponsorDesk({
      key: rig.sponsor,
      validator: VALIDATOR,
      limits: LIMITS,
      chain: solanaSponsorChain(solana.connection),
      ledger: new MemorySponsorLedger(),
    });

    const answer = await desk.sponsorDeposit(ownerOf(rig), signedFund(rig));

    expect(answer.ok).toBe(true);
    expect(solana.handed).toHaveLength(1);
    const made = Transaction.from(solana.handed[0]!);
    expect(made.feePayer?.toBase58()).toBe(sponsor.toBase58());
    expect(made.signatures.map(({ publicKey }) => publicKey.toBase58())).toEqual([
      sponsor.toBase58(),
    ]);
    expect(made.verifySignatures()).toBe(true);
    expect(shapeOf(made.instructions)).toEqual(
      shapeOf(
        rollupBalanceTransaction("create", {
          payer: sponsor,
          owner: rig.owner.publicKey,
          mint: USDC_MINT,
          validator: VALIDATOR,
        }).instructions,
      ),
    );
    const ownerSigns = made.instructions.some(({ keys }) =>
      keys.some(({ pubkey, isSigner }) => isSigner && pubkey.equals(rig.owner.publicKey)),
    );
    expect(ownerSigns).toBe(false);
  });

  it("sends nothing for a wallet whose balance is delegated to the exchange's rollup already", async () => {
    const rig = newRig();
    const { desk, chain } = deskFor(rig);

    const answer = await desk.sponsorDeposit(ownerOf(rig), signedFund(rig));

    expect(answer.ok).toBe(true);
    expect(chain.balancesRead).toEqual([ownerOf(rig)]);
    expect(chain.made).toEqual([]);
  });

  it("refuses a wallet whose balance is delegated to another validator, before it promises, binds, sends or signs anything, and says why", async () => {
    const rig = newRig();
    const elsewhere = Keypair.generate().publicKey;
    const { desk, chain, ledger } = deskFor(rig, undefined, { bound: false });
    chain.rollupBalances.set(ownerOf(rig), { exists: true, delegatedTo: elsewhere });

    const answer = await desk.sponsorDeposit(ownerOf(rig), signedFund(rig));

    refusedWith(answer, 400, elsewhere.toBase58());
    refusedWith(answer, 400, "could never pay this wallet's seat out");
    expect(chain.made).toEqual([]);
    expect(ledger.written).toEqual({ keys: {}, promises: [] });
  });

  it("only delegates a balance that exists on Solana but is delegated to no rollup", async () => {
    const rig = newRig();
    const { desk, chain, ledger } = deskFor(rig);
    chain.rollupBalances.set(ownerOf(rig), { exists: true, delegatedTo: null });

    const answer = await desk.sponsorDeposit(ownerOf(rig), signedFund(rig));

    expect(answer.ok).toBe(true);
    expect(chain.made).toEqual([
      {
        step: "delegate",
        accounts: {
          payer: rig.sponsor.publicKey,
          owner: rig.owner.publicKey,
          mint: USDC_MINT,
          validator: VALIDATOR,
        },
        payer: rig.sponsor.publicKey,
      },
    ]);
    expect(ledger.written.promises.map(({ lamports }) => lamports)).toEqual([
      String(FUND_WORST_CASE + DELEGATE_WORST_CASE),
    ]);
  });

  it("does not sign the deposit when the balance could not be made, and says so", async () => {
    const rig = newRig();
    const { desk, chain } = deskFor(rig);
    chain.rollupBalances.set(ownerOf(rig), { exists: false, delegatedTo: null });
    chain.makingFails = true;

    const answer = await desk.sponsorDeposit(ownerOf(rig), signedFund(rig));

    refusedWith(answer, 503, "balance in the rollup could not be made");
  });

  it("promises the making's worst case with the deposit's, against the same hourly budget", async () => {
    const rig = newRig();
    const withMaking = FUND_WORST_CASE + CREATE_WORST_CASE;
    const fundFor = async (hourlyLamports: bigint) => {
      const { desk, chain, ledger } = deskFor(rig, undefined, { limits: { hourlyLamports } });
      chain.rollupBalances.set(ownerOf(rig), { exists: false, delegatedTo: null });
      const answer = await desk.sponsorDeposit(ownerOf(rig), signedFund(rig));
      return { answer, chain, ledger };
    };

    const short = await fundFor(withMaking - 1n);
    refusedWith(short.answer, 503, "spending limit");
    expect(short.chain.made).toEqual([]);

    const enough = await fundFor(withMaking);
    expect(enough.answer.ok).toBe(true);
    expect(enough.chain.made.map(({ step }) => step)).toEqual(["create"]);
    expect(enough.ledger.written.promises.map(({ lamports }) => lamports)).toEqual([
      String(withMaking),
    ]);
  });

  it("still signs a return for a wallet whose balance is delegated elsewhere: the USDC goes back to the wallet on Solana, not into a seat", async () => {
    const rig = newRig();
    const { desk, chain } = deskFor(rig);
    chain.balance = 3_000_000n;
    chain.rollupBalances.set(ownerOf(rig), {
      exists: true,
      delegatedTo: Keypair.generate().publicKey,
    });

    const answer = await desk.sponsorReturn(
      rig.key.publicKey.toBase58(),
      ownerOf(rig),
      signedReturn(rig, 3_000_000n),
    );

    expect(answer.ok).toBe(true);
    expect(chain.made).toEqual([]);
  });
});

describe("reading a wallet's own balance on Solana", () => {
  it("reads the balance and its delegation record where the SDK's own delegation names them, and the validator the record names", async () => {
    const owner = Keypair.generate().publicKey;
    const delegation = rollupBalanceTransaction("delegate", {
      payer: Keypair.generate().publicKey,
      owner,
      mint: USDC_MINT,
      validator: VALIDATOR,
    }).instructions[0]!;
    const balance = delegation.keys[1]!.pubkey.toBase58();
    const record = delegation.keys[4]!.pubkey.toBase58();
    const delegationProgram = delegation.keys[6]!.pubkey;
    const naming = (validator: PublicKey) =>
      Buffer.concat([Buffer.alloc(8), validator.toBuffer(), Buffer.alloc(48)]);
    const held = new Map<string, AccountInfo<Buffer>>();
    const solana = solanaHolding(held);
    const read = async () => {
      const found = await solanaSponsorChain(solana.connection).rollupBalanceOf(owner);
      return { exists: found.exists, delegatedTo: found.delegatedTo?.toBase58() ?? null };
    };

    expect(await read()).toEqual({ exists: false, delegatedTo: null });
    expect(solana.asked).toEqual([balance, record]);

    held.set(balance, anAccount(Keypair.generate().publicKey, Buffer.alloc(72)));
    expect(await read()).toEqual({ exists: true, delegatedTo: null });

    const elsewhere = Keypair.generate().publicKey;
    held.set(record, anAccount(delegationProgram, naming(elsewhere)));
    expect(await read()).toEqual({ exists: true, delegatedTo: elsewhere.toBase58() });

    held.set(record, anAccount(delegationProgram, naming(elsewhere), 0));
    expect(await read()).toEqual({ exists: true, delegatedTo: null });

    held.set(record, anAccount(Keypair.generate().publicKey, naming(elsewhere)));
    expect(await read()).toEqual({ exists: true, delegatedTo: null });
  });
});
