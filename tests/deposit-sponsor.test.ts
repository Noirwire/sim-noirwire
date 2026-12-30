import {
  type Connection,
  Keypair,
  Message,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import {
  type SponsorAnswer,
  solanaSponsorChain,
  usdcAccountOf,
} from "../src/rollup/deposit-sponsor.js";
import {
  ASSOCIATED_TOKEN_PROGRAM,
  DEPOSIT_ATOMS,
  FEE_ATOMS,
  MAX_PRIORITY_LAMPORTS,
  MAX_UNITS,
  MIN_ATOMS,
  PRICE,
  RENT_FEE_ATOMS,
  TOKEN_PROGRAM,
  assemble,
  assertion,
  deskFor,
  encoded,
  fundInstructions,
  newRig,
  returnInstructions,
  signedFund,
  signedReturn,
  transferChecked,
} from "./deposit-sponsor-helpers.js";
import { ComputeBudgetProgram } from "@solana/web3.js";

/** A wallet assertion that names `key` as a signer, so the key signs a transaction that makes no account for it. */
const keySigns = (key: Keypair) =>
  new TransactionInstruction({
    programId: assertion(key.publicKey).programId,
    keys: [{ pubkey: key.publicKey, isSigner: true, isWritable: false }],
    data: Buffer.from([1]),
  });

const USDT = new PublicKey("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB");

const refusedWith = (answer: SponsorAnswer, status: 400 | 503, reason: string) => {
  expect(answer.ok).toBe(false);
  if (answer.ok) return;
  expect(answer.status).toBe(status);
  expect(answer.reason).toContain(reason);
};

const fundAnswer = async (rig = newRig(), text?: string) => {
  const { desk, chain } = deskFor(rig);
  const answer = await desk.sponsorDeposit(rig.owner.publicKey.toBase58(), text ?? signedFund(rig));
  return { answer, chain, desk };
};

describe("a sponsored deposit that is exactly the contract's shape", () => {
  it("is signed by the sponsor, with the wallet's signature and the message untouched", async () => {
    const rig = newRig();
    const posted = signedFund(rig);
    const { answer, chain } = await fundAnswer(rig, posted);

    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    const before = Transaction.from(Buffer.from(posted, "base64"));
    const after = Transaction.from(Buffer.from(answer.transaction, "base64"));
    expect(after.serializeMessage().equals(before.serializeMessage())).toBe(true);
    expect(after.verifySignatures(true)).toBe(true);
    const slots = after.signatures.map(({ publicKey }) => publicKey.toBase58());
    expect(slots[0]).toBe(rig.sponsor.publicKey.toBase58());
    expect(slots.slice(1).sort()).toEqual(
      [rig.owner.publicKey.toBase58(), rig.key.publicKey.toBase58()].sort(),
    );
    expect(after.signatures[1].signature?.equals(before.signatures[1].signature as Buffer)).toBe(
      true,
    );
    expect(chain.simulated).toHaveLength(1);
  });

  it("is signed with Phantom-style assertions and a raised unit limit", async () => {
    const rig = newRig();
    const instructions = fundInstructions(rig, { units: MAX_UNITS });
    const owner = rig.owner.publicKey;
    const withAssertions = [
      assertion(usdcAccountOf(owner)),
      ...instructions,
      assertion(owner, usdcAccountOf(rig.key.publicKey)),
    ];
    const { answer } = await fundAnswer(rig, signedFund(rig, withAssertions));
    expect(answer.ok).toBe(true);
  });

  it("is signed with a Solflare-like budget of a raised limit and a high price", async () => {
    const rig = newRig();
    const { desk } = deskFor(rig, undefined, {
      limits: { maxComputeUnits: 100_000, maxPriorityLamports: 50_000 },
    });
    const answer = await desk.sponsorDeposit(
      rig.owner.publicKey.toBase58(),
      signedFund(rig, fundInstructions(rig, { units: 100_000, price: 500_000 })),
    );
    expect(answer.ok).toBe(true);
  });

  it("is signed with a high price at a small limit", async () => {
    const rig = newRig();
    const instructions = fundInstructions(rig, { units: 1_000, price: 2_500_000 });
    const { answer } = await fundAnswer(rig, signedFund(rig, instructions));
    expect(answer.ok).toBe(true);
  });

  it("is signed at exactly the minimum, the unit cap and the priority fee cap", async () => {
    const rig = newRig();
    const instructions = fundInstructions(rig, {
      amount: MIN_ATOMS,
      units: MAX_UNITS,
      price: PRICE,
    });
    const { answer } = await fundAnswer(rig, signedFund(rig, instructions));
    expect(answer.ok).toBe(true);
  });
});

describe("a sponsored deposit is refused when", () => {
  const owner = (rig: ReturnType<typeof newRig>) => rig.owner.publicKey;

  it("the fee payer is not the sponsor", async () => {
    const rig = newRig();
    const attacker = Keypair.generate();
    const instructions = fundInstructions({ ...rig, sponsor: attacker });
    const text = encoded(assemble(instructions, attacker.publicKey, [rig.owner]));
    const { answer } = await fundAnswer(rig, text);
    refusedWith(answer, 400, "the sponsor must be the fee payer");
  });

  it("there is an extra signer", async () => {
    const rig = newRig();
    const extra = Keypair.generate();
    const asker = new TransactionInstruction({
      programId: SystemProgram.programId,
      keys: [{ pubkey: extra.publicKey, isSigner: true, isWritable: false }],
      data: Buffer.alloc(0),
    });
    const text = encoded(
      assemble([...fundInstructions(rig), asker], rig.sponsor.publicKey, [rig.owner, extra]),
    );
    const { answer } = await fundAnswer(rig, text);
    refusedWith(answer, 400, "exactly the sponsor and the wallet");
  });

  it("an assertion tries to add a signer", async () => {
    const rig = newRig();
    const extra = Keypair.generate();
    const sneaky = new TransactionInstruction({
      programId: assertion(owner(rig)).programId,
      keys: [{ pubkey: extra.publicKey, isSigner: true, isWritable: false }],
      data: Buffer.from([1]),
    });
    const text = encoded(
      assemble([...fundInstructions(rig), sneaky], rig.sponsor.publicKey, [rig.owner, extra]),
    );
    const { answer } = await fundAnswer(rig, text);
    refusedWith(answer, 400, "exactly the sponsor and the wallet");
  });

  it("an assertion makes the wallet writable", async () => {
    const rig = newRig();
    const writable = new TransactionInstruction({
      programId: assertion(owner(rig)).programId,
      keys: [{ pubkey: owner(rig), isSigner: true, isWritable: true }],
      data: Buffer.from([1]),
    });
    const text = signedFund(rig, [...fundInstructions(rig), writable]);
    const { answer } = await fundAnswer(rig, text);
    refusedWith(answer, 400, "exactly the sponsor and the wallet");
  });

  it("the wallet has not signed", async () => {
    const rig = newRig();
    const text = encoded(assemble(fundInstructions(rig), rig.sponsor.publicKey, []));
    const { answer } = await fundAnswer(rig, text);
    refusedWith(answer, 400, "signature is missing or does not verify");
  });

  it("the wallet's signature is over another message", async () => {
    const rig = newRig();
    const honest = assemble(fundInstructions(rig), rig.sponsor.publicKey, [rig.owner]);
    const greedy = assemble(
      fundInstructions(rig, { amount: DEPOSIT_ATOMS + 1n }),
      rig.sponsor.publicKey,
      [],
    );
    greedy.signatures = honest.signatures;
    const text = greedy
      .serialize({ requireAllSignatures: false, verifySignatures: false })
      .toString("base64");
    const { answer } = await fundAnswer(rig, text);
    refusedWith(answer, 400, "signature is missing or does not verify");
  });

  it("the sponsor's slot already holds something", async () => {
    const rig = newRig();
    const transaction = assemble(fundInstructions(rig), rig.sponsor.publicKey, [rig.owner]);
    transaction.signatures[0].signature = Buffer.alloc(64, 9);
    const text = transaction
      .serialize({ requireAllSignatures: false, verifySignatures: false })
      .toString("base64");
    const { answer } = await fundAnswer(rig, text);
    refusedWith(answer, 400, "signature is missing or does not verify");
  });

  it("the transaction is signed for a different wallet than the request names", async () => {
    const rig = newRig();
    const { desk } = deskFor(rig);
    const answer = await desk.sponsorDeposit(
      Keypair.generate().publicKey.toBase58(),
      signedFund(rig),
    );
    refusedWith(answer, 400, "exactly the sponsor and the wallet");
  });

  it("there is an instruction that is not in the contract", async () => {
    const rig = newRig();
    const memo = new TransactionInstruction({
      programId: Keypair.generate().publicKey,
      keys: [],
      data: Buffer.from("hello"),
    });
    for (const shape of ["create", "plain"] as const) {
      const beyond = [...fundInstructions(rig, { shape }), memo];
      const { answer } = await fundAnswer(rig, signedFund(rig, beyond));
      refusedWith(answer, 400, "must hold 5 instructions");
    }
  });

  it("an instruction is missing", async () => {
    const rig = newRig();
    const [limit, price, , deposit] = fundInstructions(rig);
    const { answer } = await fundAnswer(
      rig,
      signedFund(rig, [limit, price, deposit, keySigns(rig.key)]),
    );
    refusedWith(answer, 400, "must hold 5 instructions");
  });

  it("the account creation is left out, so no key is named", async () => {
    const rig = newRig();
    for (const shape of ["create", "plain"] as const) {
      const [limit, price, , deposit, fee] = fundInstructions(rig, { shape });
      const { answer } = await fundAnswer(
        rig,
        signedFund(rig, [limit, price, deposit, fee, keySigns(rig.key)]),
      );
      refusedWith(answer, 400, "must hold 5 instructions");
    }
  });

  it("the account creation names a wallet that is not the owner of the account the USDC goes to", async () => {
    const rig = newRig();
    const victim = Keypair.generate();
    for (const shape of ["create", "plain"] as const) {
      const [limit, price, create, , fee] = fundInstructions(rig, { shape });
      const deposit = transferChecked(
        usdcAccountOf(rig.owner.publicKey),
        usdcAccountOf(victim.publicKey),
        rig.owner.publicKey,
        DEPOSIT_ATOMS,
      );
      const { answer } = await fundAnswer(
        rig,
        signedFund(rig, [limit, price, create, deposit, fee]),
      );
      refusedWith(answer, 400, "out of the signing wallet's own account");
    }
  });

  it("a transaction that makes the account does not pay the rent fee", async () => {
    const rig = newRig();
    const [limit, price, create, deposit] = fundInstructions(rig);
    const fee = transferChecked(
      usdcAccountOf(rig.owner.publicKey),
      usdcAccountOf(rig.sponsor.publicKey),
      rig.owner.publicKey,
      FEE_ATOMS,
    );
    const { answer } = await fundAnswer(rig, signedFund(rig, [limit, price, create, deposit, fee]));
    refusedWith(answer, 400, `exactly ${FEE_ATOMS + RENT_FEE_ATOMS} atoms`);
  });

  it("a transaction whose wallet pays for the account also pays the rent fee", async () => {
    const rig = newRig();
    const instructions = fundInstructions(rig, { shape: "plain", fee: FEE_ATOMS + RENT_FEE_ATOMS });
    const { answer } = await fundAnswer(rig, signedFund(rig, instructions));
    refusedWith(answer, 400, `exactly ${FEE_ATOMS} atoms`);
  });

  it("the wallet pays for the account and is both the wallet and the key, or names the sponsor as the key", async () => {
    const rig = newRig();
    for (const key of [rig.owner, rig.sponsor]) {
      const instructions = fundInstructions({ ...rig, key }, { shape: "plain" });
      const { answer } = await fundAnswer(rig, signedFund(rig, instructions, [rig.owner]));
      refusedWith(answer, 400, "exactly the sponsor and the wallet");
    }
  });

  it("the deposit key has not signed, whichever shape", async () => {
    for (const shape of ["create", "plain"] as const) {
      const rig = newRig();
      const instructions = fundInstructions(rig, { shape });
      const { answer } = await fundAnswer(rig, signedFund(rig, instructions, [rig.owner]));
      refusedWith(answer, 400, "key's signature is missing or does not verify");
    }
  });

  it("the deposit key's signature is over another message", async () => {
    const rig = newRig();
    const honest = assemble(fundInstructions(rig), rig.sponsor.publicKey, [rig.owner, rig.key]);
    const tampered = assemble(
      fundInstructions(rig, { amount: DEPOSIT_ATOMS + 1n }),
      rig.sponsor.publicKey,
      [rig.owner],
    );
    const keySlot = honest.signatures.findIndex((slot) => slot.publicKey.equals(rig.key.publicKey));
    tampered.signatures[keySlot].signature = honest.signatures[keySlot].signature;
    const text = tampered
      .serialize({ requireAllSignatures: false, verifySignatures: false })
      .toString("base64");
    const { answer } = await fundAnswer(rig, text);
    refusedWith(answer, 400, "key's signature is missing or does not verify");
  });

  it("the wallet names a key it does not control, whichever shape, so nobody else's key can be bound or borrowed", async () => {
    const attacker = newRig();
    const victimsKey = Keypair.generate();
    for (const shape of ["create", "plain"] as const) {
      const rig = { ...attacker, key: victimsKey };
      const instructions = fundInstructions(rig, { shape });
      const { answer, desk } = await fundAnswer(rig, signedFund(rig, instructions, [rig.owner]));
      refusedWith(answer, 400, "key's signature is missing or does not verify");
      expect(desk.terms().sponsor).toBe(rig.sponsor.publicKey.toBase58());
    }
  });

  it("the wallet pays for the account and the key is off the curve", async () => {
    const rig = newRig();
    const [offCurve] = PublicKey.findProgramAddressSync([Buffer.from("pda")], TOKEN_PROGRAM);
    const instructions = fundInstructions(
      { ...rig, key: { publicKey: offCurve } as Keypair },
      { shape: "plain" },
    );
    const { answer } = await fundAnswer(rig, signedFund(rig, instructions, [rig.owner]));
    refusedWith(answer, 400, "different ordinary wallet");
  });

  it("the sponsor pays for the account but the wallet is not made a read-only signer", async () => {
    const rig = newRig();
    const writable = new TransactionInstruction({
      programId: assertion(rig.owner.publicKey).programId,
      keys: [{ pubkey: rig.owner.publicKey, isSigner: true, isWritable: true }],
      data: Buffer.from([1]),
    });
    const { answer } = await fundAnswer(
      rig,
      signedFund(rig, [...fundInstructions(rig, { shape: "create" }), writable]),
    );
    refusedWith(answer, 400, "exactly the sponsor and the wallet");
  });

  it("the budget instructions are out of order", async () => {
    const rig = newRig();
    const [limit, price, ...rest] = fundInstructions(rig);
    const { answer } = await fundAnswer(rig, signedFund(rig, [price, limit, ...rest]));
    refusedWith(answer, 400, "must set the compute unit limit");
  });

  it("the two transfers are in the wrong order", async () => {
    const rig = newRig();
    const [limit, price, create, deposit, fee] = fundInstructions(rig);
    const { answer } = await fundAnswer(rig, signedFund(rig, [limit, price, create, fee, deposit]));
    refusedWith(answer, 400, "out of the signing wallet's own account");
  });

  it("the account is created without the idempotent form", async () => {
    const rig = newRig();
    const [limit, price, create, ...rest] = fundInstructions(rig);
    const plain = new TransactionInstruction({
      programId: create.programId,
      keys: create.keys,
      data: Buffer.alloc(0),
    });
    const { answer } = await fundAnswer(rig, signedFund(rig, [limit, price, plain, ...rest]));
    refusedWith(answer, 400, "create the receiving USDC account");
  });

  it("the account is created for the wrong mint", async () => {
    const rig = newRig();
    const [limit, price, create, ...rest] = fundInstructions(rig);
    const wrong = new TransactionInstruction({
      programId: create.programId,
      keys: create.keys.map((key, at) => (at === 3 ? { ...key, pubkey: USDT } : key)),
      data: create.data,
    });
    const { answer } = await fundAnswer(rig, signedFund(rig, [limit, price, wrong, ...rest]));
    refusedWith(answer, 400, "creation names the wrong accounts");
  });

  it("a transfer is for the wrong mint", async () => {
    const rig = newRig();
    const [limit, price, create, , fee] = fundInstructions(rig);
    const deposit = transferChecked(
      usdcAccountOf(owner(rig)),
      usdcAccountOf(rig.key.publicKey),
      owner(rig),
      DEPOSIT_ATOMS,
      { mint: USDT },
    );
    const { answer } = await fundAnswer(rig, signedFund(rig, [limit, price, create, deposit, fee]));
    refusedWith(answer, 400, "out of the signing wallet's own account");
  });

  it("a transfer goes to an account that is not the deposit key's", async () => {
    const rig = newRig();
    const [limit, price, create, , fee] = fundInstructions(rig);
    const deposit = transferChecked(
      usdcAccountOf(owner(rig)),
      usdcAccountOf(Keypair.generate().publicKey),
      owner(rig),
      DEPOSIT_ATOMS,
    );
    const { answer } = await fundAnswer(rig, signedFund(rig, [limit, price, create, deposit, fee]));
    refusedWith(answer, 400, "out of the signing wallet's own account");
  });

  it("a transfer is not a TransferChecked of six decimals", async () => {
    const rig = newRig();
    const [limit, price, create, , fee] = fundInstructions(rig);
    const from = usdcAccountOf(owner(rig));
    const to = usdcAccountOf(rig.key.publicKey);
    for (const odd of [
      transferChecked(from, to, owner(rig), DEPOSIT_ATOMS, { decimals: 9 }),
      transferChecked(from, to, owner(rig), DEPOSIT_ATOMS, { discriminator: 3 }),
    ]) {
      const { answer } = await fundAnswer(rig, signedFund(rig, [limit, price, create, odd, fee]));
      refusedWith(answer, 400, "USDC TransferChecked with 6 decimals");
    }
  });

  it("a transfer is of another token program", async () => {
    const rig = newRig();
    const [limit, price, create, deposit, fee] = fundInstructions(rig);
    const other = new TransactionInstruction({
      programId: ASSOCIATED_TOKEN_PROGRAM,
      keys: deposit.keys,
      data: deposit.data,
    });
    const { answer } = await fundAnswer(rig, signedFund(rig, [limit, price, create, other, fee]));
    refusedWith(answer, 400, "USDC TransferChecked with 6 decimals");
    expect(TOKEN_PROGRAM.toBase58()).toBe("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
  });

  it("the fee is not exactly the fee", async () => {
    for (const fee of [FEE_ATOMS - 1n, FEE_ATOMS + 1n, 0n]) {
      const rig = newRig();
      const { answer } = await fundAnswer(rig, signedFund(rig, fundInstructions(rig, { fee })));
      refusedWith(answer, 400, `exactly ${FEE_ATOMS + RENT_FEE_ATOMS} atoms`);
      const plain = fundInstructions(rig, { fee, shape: "plain" });
      const { answer: plainAnswer } = await fundAnswer(rig, signedFund(rig, plain));
      refusedWith(plainAnswer, 400, `exactly ${FEE_ATOMS} atoms`);
    }
  });

  it("the fee goes to anyone but the sponsor's USDC account", async () => {
    const rig = newRig();
    const [limit, price, create, deposit] = fundInstructions(rig);
    const fee = transferChecked(
      usdcAccountOf(owner(rig)),
      usdcAccountOf(rig.key.publicKey),
      owner(rig),
      FEE_ATOMS,
    );
    const { answer } = await fundAnswer(rig, signedFund(rig, [limit, price, create, deposit, fee]));
    refusedWith(answer, 400, "out of the signing wallet's own account");
  });

  it("the deposit is under the minimum", async () => {
    const rig = newRig();
    const instructions = fundInstructions(rig, { amount: MIN_ATOMS - 1n });
    const { answer } = await fundAnswer(rig, signedFund(rig, instructions));
    refusedWith(answer, 400, `at least ${MIN_ATOMS} atoms`);
  });

  it("the unit limit is above its cap or the priority fee is above its cap", async () => {
    const rig = newRig();
    const high = await fundAnswer(
      rig,
      signedFund(rig, fundInstructions(rig, { units: MAX_UNITS + 1 })),
    );
    refusedWith(high.answer, 400, "compute unit limit");
    const dear = await fundAnswer(
      rig,
      signedFund(rig, fundInstructions(rig, { units: MAX_UNITS, price: PRICE + 1 })),
    );
    refusedWith(
      dear.answer,
      400,
      `the priority fee (compute unit limit times price) must be at most ${MAX_PRIORITY_LAMPORTS} lamports`,
    );
  });

  it("the priority fee is one lamport over its cap once rounded up", async () => {
    const rig = newRig();
    const over = await fundAnswer(
      rig,
      signedFund(rig, fundInstructions(rig, { units: 3, price: 833_334_000 })),
    );
    refusedWith(over.answer, 400, "the priority fee");
  });

  it("the sponsor is made the authority of a transfer that drains its own account", async () => {
    const rig = newRig();
    const [limit, price, create, deposit] = fundInstructions(rig);
    const drain = transferChecked(
      usdcAccountOf(rig.sponsor.publicKey),
      usdcAccountOf(rig.key.publicKey),
      rig.sponsor.publicKey,
      5_000_000n,
    );
    const { answer } = await fundAnswer(
      rig,
      signedFund(rig, [limit, price, create, deposit, drain]),
    );
    refusedWith(answer, 400, "out of the signing wallet's own account");
  });

  it("a wallet assertion names the sponsor", async () => {
    const rig = newRig();
    const text = signedFund(rig, [...fundInstructions(rig), assertion(rig.sponsor.publicKey)]);
    const { answer } = await fundAnswer(rig, text);
    refusedWith(answer, 400, "may not name the sponsor");
  });

  it("the deposit key is the wallet itself", async () => {
    const rig = newRig();
    const { answer } = await fundAnswer(
      rig,
      signedFund(rig, fundInstructions({ ...rig, key: rig.owner }), [rig.owner]),
    );
    refusedWith(answer, 400, "exactly the sponsor and the wallet");
  });

  it("the deposit key is the sponsor", async () => {
    const rig = newRig();
    const { answer } = await fundAnswer(
      rig,
      signedFund(rig, fundInstructions({ ...rig, key: rig.sponsor }), [rig.owner]),
    );
    refusedWith(answer, 400, "exactly the sponsor and the wallet");
  });

  it("the deposit key is off the curve", async () => {
    const rig = newRig();
    const [offCurve] = PublicKey.findProgramAddressSync([Buffer.from("pda")], TOKEN_PROGRAM);
    const instructions = fundInstructions({ ...rig, key: { publicKey: offCurve } as Keypair });
    const { answer } = await fundAnswer(rig, signedFund(rig, instructions, [rig.owner]));
    refusedWith(answer, 400, "different ordinary wallet");
  });

  it("the transaction is a version 0 transaction", async () => {
    const rig = newRig();
    const message = new TransactionMessage({
      payerKey: rig.sponsor.publicKey,
      recentBlockhash: Keypair.generate().publicKey.toBase58(),
      instructions: fundInstructions(rig),
    }).compileToV0Message();
    const versioned = new VersionedTransaction(message);
    versioned.sign([rig.owner]);
    const { answer } = await fundAnswer(rig, Buffer.from(versioned.serialize()).toString("base64"));
    refusedWith(answer, 400, "version 0");
  });

  it("the bytes have anything after the transaction", async () => {
    const rig = newRig();
    const raw = Buffer.from(signedFund(rig), "base64");
    const { answer } = await fundAnswer(
      rig,
      Buffer.concat([raw, Buffer.from([0])]).toString("base64"),
    );
    expect(answer.ok).toBe(false);
    if (!answer.ok) expect(answer.status).toBe(400);
  });

  it("the text is not a transaction", async () => {
    const { answer } = await fundAnswer(newRig(), "AAAA");
    refusedWith(answer, 400, "cannot be read");
  });
});

describe("what the sponsor checks on Solana before it signs", () => {
  it("refuses a transaction whose simulation fails, with the reason", async () => {
    const rig = newRig();
    const { desk, chain } = deskFor(rig);
    chain.simulationError = { InstructionError: [3, { Custom: 1 }] };
    const answer = await desk.sponsorDeposit(rig.owner.publicKey.toBase58(), signedFund(rig));
    refusedWith(answer, 400, "InstructionError");
    refusedWith(answer, 400, "Program log: fake");
  });

  it("says a stale blockhash in plain words", async () => {
    const rig = newRig();
    const { desk, chain } = deskFor(rig);
    chain.simulationError = "BlockhashNotFound";
    const answer = await desk.sponsorDeposit(rig.owner.publicKey.toBase58(), signedFund(rig));
    refusedWith(answer, 400, "blockhash is too old");
  });

  it("answers 503 while the sponsor is short of SOL", async () => {
    const rig = newRig();
    const { desk, chain } = deskFor(rig);
    chain.lamports = 49_999_999n;
    const answer = await desk.sponsorDeposit(rig.owner.publicKey.toBase58(), signedFund(rig));
    refusedWith(answer, 503, "low on SOL");
    expect(chain.simulated).toHaveLength(0);
  });

  it("answers 503 while the sponsor has no USDC account", async () => {
    const rig = newRig();
    const { desk, chain } = deskFor(rig);
    chain.hasUsdcAccount = false;
    const answer = await desk.sponsorDeposit(rig.owner.publicKey.toBase58(), signedFund(rig));
    refusedWith(answer, 503, "no USDC account");
  });

  it("answers 503 when Solana does not answer", async () => {
    const rig = newRig();
    const { desk, chain } = deskFor(rig);
    chain.down = true;
    const answer = await desk.sponsorDeposit(rig.owner.publicKey.toBase58(), signedFund(rig));
    refusedWith(answer, 503, "Solana did not answer");
  });

  it("reads the sponsor's account once in a short while, not for every request", async () => {
    const rig = newRig();
    const { desk, chain } = deskFor(rig);
    let reads = 0;
    const lamportsOf = chain.lamportsOf.bind(chain);
    chain.lamportsOf = async () => {
      reads += 1;
      return lamportsOf();
    };
    for (let i = 0; i < 3; i += 1) {
      await desk.sponsorDeposit(rig.owner.publicKey.toBase58(), signedFund(rig));
    }
    expect(reads).toBe(1);
  });

  it("simulates without checking signatures, and sends nothing but the making of a wallet's balance", async () => {
    const calls: unknown[] = [];
    const connection = {
      simulateTransaction: async (_transaction: unknown, config: unknown) => {
        calls.push(config);
        return { value: { err: null, logs: [] } };
      },
    } as unknown as Connection;
    await solanaSponsorChain(connection).simulate({} as VersionedTransaction);
    expect(calls).toEqual([{ sigVerify: false, commitment: "confirmed" }]);
    expect(Object.keys(solanaSponsorChain(connection)).sort()).toEqual([
      "accountExists",
      "lamportsOf",
      "makeRollupBalance",
      "rollupBalanceOf",
      "simulate",
      "tokenBalance",
    ]);
  });
});

describe("the terms", () => {
  it("name the sponsor, the fee, the minimum and the caps", () => {
    const rig = newRig();
    expect(deskFor(rig).desk.terms()).toEqual({
      sponsor: rig.sponsor.publicKey.toBase58(),
      feeAtoms: "100000",
      rentFeeAtoms: "500000",
      minAtoms: "1000000",
      maxComputeUnits: MAX_UNITS,
      maxMicroLamportsPerCu: MAX_PRIORITY_LAMPORTS * 1_000_000,
    });
  });
});

describe("a return of the deposit key's USDC", () => {
  const BALANCE = 7_654_321n;

  it("is signed by the sponsor when the key moves its whole balance", async () => {
    const rig = newRig();
    const { desk, chain } = deskFor(rig);
    chain.balance = BALANCE;
    const answer = await desk.sponsorReturn(
      rig.key.publicKey.toBase58(),
      rig.owner.publicKey.toBase58(),
      signedReturn(rig, BALANCE),
    );
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    const signed = Transaction.from(Buffer.from(answer.transaction, "base64"));
    expect(signed.verifySignatures(true)).toBe(true);
  });

  it("is signed without the receiving wallet named, and with it carrying assertions", async () => {
    const rig = newRig();
    const { desk, chain } = deskFor(rig);
    chain.balance = BALANCE;
    const text = encoded(
      assemble(
        [assertion(rig.key.publicKey), ...returnInstructions(rig, BALANCE)],
        rig.sponsor.publicKey,
        [rig.key],
      ),
    );
    const answer = await desk.sponsorReturn(rig.key.publicKey.toBase58(), undefined, text);
    expect(answer.ok).toBe(true);
  });

  it("is refused for less than the whole balance", async () => {
    const rig = newRig();
    const { desk, chain } = deskFor(rig);
    chain.balance = BALANCE;
    const answer = await desk.sponsorReturn(
      rig.key.publicKey.toBase58(),
      undefined,
      signedReturn(rig, BALANCE - 1n),
    );
    refusedWith(answer, 400, `whole balance, which is ${BALANCE} atoms`);
  });

  it("is refused when the key holds nothing or has no account", async () => {
    const rig = newRig();
    const { desk, chain } = deskFor(rig);
    for (const balance of [0n, null]) {
      chain.balance = balance;
      const answer = await desk.sponsorReturn(
        rig.key.publicKey.toBase58(),
        undefined,
        signedReturn(rig, 1n, "plain"),
      );
      refusedWith(answer, 400, "holds no USDC");
    }
  });

  it("is refused when the receiving wallet is not the one named", async () => {
    const rig = newRig();
    const { desk, chain } = deskFor(rig);
    chain.balance = BALANCE;
    const answer = await desk.sponsorReturn(
      rig.key.publicKey.toBase58(),
      Keypair.generate().publicKey.toBase58(),
      signedReturn(rig, BALANCE),
    );
    refusedWith(answer, 400, "not the one named");
  });

  it("is refused when somebody else signed it, or nobody did", async () => {
    const rig = newRig();
    const { desk, chain } = deskFor(rig);
    chain.balance = BALANCE;
    const asKey = rig.key.publicKey.toBase58();
    const stranger = { ...rig, key: Keypair.generate() };
    const bySomeoneElse = encoded(
      assemble(returnInstructions(stranger, BALANCE), rig.sponsor.publicKey, [stranger.key]),
    );
    refusedWith(await desk.sponsorReturn(asKey, undefined, bySomeoneElse), 400, "second signer");
    const unsigned = encoded(assemble(returnInstructions(rig, BALANCE), rig.sponsor.publicKey, []));
    refusedWith(await desk.sponsorReturn(asKey, undefined, unsigned), 400, "signature is missing");
  });

  it("is refused when it carries a fee transfer or any other instruction", async () => {
    const rig = newRig();
    const { desk, chain } = deskFor(rig);
    chain.balance = BALANCE;
    const extra = transferChecked(
      usdcAccountOf(rig.key.publicKey),
      usdcAccountOf(rig.sponsor.publicKey),
      rig.key.publicKey,
      1n,
    );
    for (const shape of ["create", "plain"] as const) {
      const text = encoded(
        assemble([...returnInstructions(rig, BALANCE, shape), extra], rig.sponsor.publicKey, [
          rig.key,
        ]),
      );
      refusedWith(
        await desk.sponsorReturn(rig.key.publicKey.toBase58(), undefined, text),
        400,
        "must hold 3 instructions, or 5",
      );
    }
  });

  it("is refused when the sponsor is made the thing it must never be", async () => {
    const rig = newRig();
    const { desk, chain } = deskFor(rig);
    chain.balance = BALANCE;
    const [limit, price] = returnInstructions(rig, BALANCE, "plain");
    const drain = transferChecked(
      usdcAccountOf(rig.sponsor.publicKey),
      usdcAccountOf(rig.owner.publicKey),
      rig.key.publicKey,
      BALANCE,
    );
    const text = encoded(assemble([limit, price, drain], rig.sponsor.publicKey, [rig.key]));
    refusedWith(
      await desk.sponsorReturn(rig.key.publicKey.toBase58(), undefined, text),
      400,
      "out of the signing wallet's own account",
    );
  });

  it("shares the unit limit cap", async () => {
    const rig = newRig();
    const { desk, chain } = deskFor(rig);
    chain.balance = BALANCE;
    const [, price, ...rest] = returnInstructions(rig, BALANCE);
    const text = encoded(
      assemble(
        [ComputeBudgetProgram.setComputeUnitLimit({ units: MAX_UNITS + 1 }), price, ...rest],
        rig.sponsor.publicKey,
        [rig.key],
      ),
    );
    refusedWith(
      await desk.sponsorReturn(rig.key.publicKey.toBase58(), undefined, text),
      400,
      "compute unit limit",
    );
  });
});

describe("the sponsor's own transaction", () => {
  it("keeps the message the wallet signed and parses back as a legacy message", async () => {
    const rig = newRig();
    const { answer } = await fundAnswer(rig);
    if (!answer.ok) throw new Error("expected a signed transaction");
    const signed = VersionedTransaction.deserialize(Buffer.from(answer.transaction, "base64"));
    expect(signed.version).toBe("legacy");
    expect(signed.message).toBeInstanceOf(Message);
    expect(signed.message.staticAccountKeys[0].toBase58()).toBe(rig.sponsor.publicKey.toBase58());
  });
});
