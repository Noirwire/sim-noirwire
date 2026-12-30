import {
  type RollupBalanceAccounts,
  type RollupBalanceStep,
  rollupBalanceStep,
  rollupBalanceTransaction,
  sendAndConfirm,
} from "@noirwire/orderbook";
import {
  type AccountMeta,
  type Connection,
  type Keypair,
  Message,
  PublicKey,
  SystemProgram,
  Transaction,
  type TransactionInstruction,
  VersionedTransaction,
  ComputeBudgetProgram,
} from "@solana/web3.js";
import { base58Of } from "./base58.js";
import { delegatedTo, delegationRecordOf, ephemeralBalanceOf } from "./ephemeral-balance.js";
import { type Change, PROMISE_WINDOW_MS, type SponsorLedger } from "./sponsor-ledger.js";

/** USDC on Solana mainnet, the only token a deposit is sponsored for. */
export const USDC_MINT = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const USDC_DECIMALS = 6;
const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ASSOCIATED_TOKEN_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
/** The program a wallet appends its own assertions with. They check account state and move no funds. */
const WALLET_ASSERTION_PROGRAM = new PublicKey("L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95");

const SET_COMPUTE_UNIT_LIMIT = 2;
const SET_COMPUTE_UNIT_PRICE = 3;
const CREATE_IDEMPOTENT = 1;
const TRANSFER_CHECKED = 12;
const SIGNATURE_BYTES = 64;
/** How long what was read of the sponsor's account (SOL, USDC account) is trusted. */
const HEALTH_CACHE_MS = 15_000;
const BASE_FEE_LAMPORTS = 5_000n;
/** The rent of a token account, which the create instruction may make at the sponsor's expense. */
const ACCOUNT_RENT_LAMPORTS = 754_475n;
/** A signature the sponsor gave out can land until its blockhash expires, about 150 slots. */
const RESERVATION_MS = 120_000;
const BUDGET_WINDOW_MS = PROMISE_WINDOW_MS;
const LOW_ON_SOL = "deposits cannot be sponsored right now: the sponsor is low on SOL";
const TOKEN_ACCOUNT_AMOUNT_AT = 64;
/** The rent of the delegation record (96 bytes) and metadata (125 bytes) a delegation makes, which only an undelegation gives back. */
const DELEGATION_RENT_LAMPORTS = 1_228_275n;
/** The rent of a wallet's own balance in the rollup (72 bytes). */
const BALANCE_RENT_LAMPORTS = 515_000n;

type MakingStep = Exclude<RollupBalanceStep, "wait">;

/**
 * The worst making a wallet's balance show in the rollup can cost the sponsor before its priority
 * fee, by step: the base fee of its one signature and the delegation's rent, and on `create` the
 * balance's rent and that of the wallet's USDC account, which the transaction also makes should it
 * be gone.
 */
const MAKING_LAMPORTS: Record<MakingStep, bigint> = {
  delegate: BASE_FEE_LAMPORTS + DELEGATION_RENT_LAMPORTS,
  create:
    BASE_FEE_LAMPORTS + DELEGATION_RENT_LAMPORTS + BALANCE_RENT_LAMPORTS + ACCOUNT_RENT_LAMPORTS,
};
/** Solana's compute allowance for each instruction of a transaction that sets no limit. */
const UNITS_PER_INSTRUCTION = 200_000;

/** The compute unit limit and price of the transaction that makes a wallet's balance show in the rollup. */
export interface MakingBudget {
  units: number;
  microLamports: bigint;
}

/** The priority fee a compute unit limit and price come to, in lamports, rounded up. */
const priorityLamportsOf = (units: bigint, microLamports: bigint): bigint =>
  (units * microLamports + 999_999n) / 1_000_000n;

/** The ATA of `wallet` for USDC. */
export const usdcAccountOf = (wallet: PublicKey): PublicKey =>
  PublicKey.findProgramAddressSync(
    [wallet.toBuffer(), TOKEN_PROGRAM.toBuffer(), USDC_MINT.toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM,
  )[0];

/**
 * A wallet's own USDC balance in the rollup, as Solana holds it. The exchange pays a seat out only
 * into this balance, and only while it is delegated to the exchange's rollup.
 */
export interface RollupBalance {
  exists: boolean;
  /** The validator it is delegated to, or null while it is delegated to none. */
  delegatedTo: PublicKey | null;
}

export interface DepositSponsorLimits {
  /** The fee the wallet pays the sponsor, in USDC atoms. */
  feeAtoms: bigint;
  /** Paid to the sponsor on top of the fee by a transaction that makes a USDC account, which covers the rent. */
  rentFeeAtoms: bigint;
  /** The least a deposit moves to the deposit key, in USDC atoms. */
  minAtoms: bigint;
  maxComputeUnits: number;
  /** The most priority fee (compute unit limit times price) one transaction may carry, in lamports. */
  maxPriorityLamports: number;
  /** The sponsor refuses while its SOL is below this. */
  minSponsorLamports: bigint;
  /** The most the sponsor promises to spend, worst case, on the signatures it gives out in an hour. */
  hourlyLamports: bigint;
  /** How many returns the sponsor signs for one deposit key. */
  maxReturns: number;
  /** How many different deposit keys the sponsor makes for one wallet. */
  maxKeysPerOwner: number;
}

/** What the sponsor reads of, and asks of, Solana. */
export interface SponsorChain {
  /** The result of simulating the transaction without checking signatures. */
  simulate(transaction: VersionedTransaction): Promise<{ err: unknown; logs: string[] | null }>;
  lamportsOf(account: PublicKey): Promise<bigint>;
  accountExists(account: PublicKey): Promise<boolean>;
  /** The USDC atoms a token account holds, or null when it does not exist. */
  tokenBalance(account: PublicKey): Promise<bigint | null>;
  rollupBalanceOf(wallet: PublicKey): Promise<RollupBalance>;
  /**
   * Sends the client's transaction that makes the wallet's balance show in the rollup at
   * `budget`'s compute unit limit and price, `payer` paying and signing alone, and waits until it
   * is confirmed. The one transaction the sponsor sends itself.
   */
  makeRollupBalance(
    step: MakingStep,
    accounts: RollupBalanceAccounts,
    payer: Keypair,
    budget: MakingBudget,
  ): Promise<void>;
}

export const solanaSponsorChain = (connection: Connection): SponsorChain => ({
  simulate: async (transaction) => {
    const { value } = await connection.simulateTransaction(transaction, {
      sigVerify: false,
      commitment: "confirmed",
    });
    return { err: value.err, logs: value.logs };
  },
  lamportsOf: async (account) => BigInt(await connection.getBalance(account, "confirmed")),
  accountExists: async (account) =>
    (await connection.getAccountInfo(account, "confirmed")) !== null,
  tokenBalance: async (account) => {
    const info = await connection.getAccountInfo(account, "confirmed");
    if (info === null || !info.owner.equals(TOKEN_PROGRAM)) return null;
    return Buffer.from(info.data).readBigUInt64LE(TOKEN_ACCOUNT_AMOUNT_AT);
  },
  rollupBalanceOf: async (wallet) => {
    const balance = ephemeralBalanceOf(wallet, USDC_MINT);
    const [onSolana, record] = await connection.getMultipleAccountsInfo(
      [balance, delegationRecordOf(balance)],
      "confirmed",
    );
    return { exists: Boolean(onSolana), delegatedTo: delegatedTo(record ?? null) };
  },
  makeRollupBalance: async (step, accounts, payer, { units, microLamports }) => {
    await sendAndConfirm(
      connection,
      [
        ComputeBudgetProgram.setComputeUnitLimit({ units }),
        ComputeBudgetProgram.setComputeUnitPrice({ microLamports }),
        ...rollupBalanceTransaction(step, accounts).instructions,
      ],
      payer,
    );
  },
});

export type SponsorAnswer =
  { ok: true; transaction: string } | { ok: false; status: 400 | 503; reason: string };

export interface DepositSponsorTerms {
  sponsor: string;
  feeAtoms: string;
  /** What a transaction that makes the USDC account pays the sponsor on top: the account's rent. */
  rentFeeAtoms: string;
  minAtoms: string;
  maxComputeUnits: number;
  /** The highest price a transaction could pass at (a limit of one unit); the priority fee cap is what binds. */
  maxMicroLamportsPerCu: number;
}

type Kind = "fund" | "return";

interface Layout {
  /** The USDC account the first transfer fills: the deposit key's on a fund, the receiving wallet's on a return. */
  destination: PublicKey;
  /** Whether the sponsor pays the rent of that account, which the signer pays the sponsor for in the same transaction. */
  sponsorPays: boolean;
  /** What the token transfers move, in the order they appear. */
  amounts: bigint[];
  /** The priority fee the transaction sets (compute unit limit times price, rounded up), in lamports, within its cap. */
  priorityLamports: bigint;
  /** The compute unit price the transaction sets, in micro-lamports. */
  microLamports: bigint;
  /** How many signatures the transaction requires, each of which costs the sponsor the base fee. */
  signatures: number;
}

const refuse = (reason: string): { reason: string } => ({ reason });
const isRefusal = (value: object): value is { reason: string } => "reason" in value;

const meta = (
  actual: AccountMeta | undefined,
  expected: PublicKey,
  isSigner: boolean,
  isWritable: boolean,
): boolean =>
  actual !== undefined &&
  actual.pubkey.equals(expected) &&
  actual.isSigner === isSigner &&
  actual.isWritable === isWritable;

const dataOf = (instruction: TransactionInstruction): Buffer => Buffer.from(instruction.data);

const budgetInstruction = (
  instruction: TransactionInstruction,
  discriminator: number,
  length: number,
): Buffer | null => {
  const data = dataOf(instruction);
  return instruction.programId.equals(ComputeBudgetProgram.programId) &&
    instruction.keys.length === 0 &&
    data.length === length &&
    data[0] === discriminator
    ? data
    : null;
};

/** The priority fee in lamports (the compute unit limit times the price, rounded up) and the price, or a reason the two budget instructions are refused. */
const checkBudget = (
  limitInstruction: TransactionInstruction,
  priceInstruction: TransactionInstruction,
  limits: DepositSponsorLimits,
): { priorityLamports: bigint; microLamports: bigint } | { reason: string } => {
  const limit = budgetInstruction(limitInstruction, SET_COMPUTE_UNIT_LIMIT, 5);
  if (!limit) return refuse("the first instruction must set the compute unit limit");
  const units = limit.readUInt32LE(1);
  if (units === 0 || units > limits.maxComputeUnits) {
    return refuse(`the compute unit limit must be between 1 and ${limits.maxComputeUnits}`);
  }
  const price = budgetInstruction(priceInstruction, SET_COMPUTE_UNIT_PRICE, 9);
  if (!price) return refuse("the second instruction must set the compute unit price");
  const microLamports = price.readBigUInt64LE(1);
  const priorityLamports = priorityLamportsOf(BigInt(units), microLamports);
  if (priorityLamports > BigInt(limits.maxPriorityLamports)) {
    return refuse(
      `the priority fee (compute unit limit times price) must be at most ${limits.maxPriorityLamports} lamports`,
    );
  }
  return { priorityLamports, microLamports };
};

/** The wallet the ATA create makes an account for, paid by `payer`, or a reason it is refused. */
const checkCreate = (
  instruction: TransactionInstruction,
  payer: PublicKey,
  /** Whether the wallet the account is for must sign too, which proves that whoever asks controls it. */
  walletSigns: boolean,
): PublicKey | { reason: string } => {
  const data = dataOf(instruction);
  const keys = instruction.keys;
  if (
    !instruction.programId.equals(ASSOCIATED_TOKEN_PROGRAM) ||
    data.length !== 1 ||
    data[0] !== CREATE_IDEMPOTENT ||
    keys.length !== 6
  ) {
    return refuse("the third instruction must create the receiving USDC account (idempotent)");
  }
  const wallet = keys[2].pubkey;
  if (
    !meta(keys[0], payer, true, true) ||
    !meta(keys[1], usdcAccountOf(wallet), false, true) ||
    !meta(keys[2], wallet, walletSigns, false) ||
    !meta(keys[3], USDC_MINT, false, false) ||
    !meta(keys[4], SystemProgram.programId, false, false) ||
    !meta(keys[5], TOKEN_PROGRAM, false, false)
  ) {
    return refuse("the USDC account creation names the wrong accounts");
  }
  return wallet;
};

/** The atoms a USDC TransferChecked moves from `from`'s account to `destination`, or a reason it is refused. */
const checkTransfer = (
  instruction: TransactionInstruction,
  from: PublicKey,
  destination: PublicKey,
  /** Whether the signer is a writable account of the transaction, which it is when it pays for the account creation. */
  signerWritable: boolean,
): bigint | { reason: string } => {
  const data = dataOf(instruction);
  const keys = instruction.keys;
  if (
    !instruction.programId.equals(TOKEN_PROGRAM) ||
    data.length !== 10 ||
    data[0] !== TRANSFER_CHECKED ||
    data[9] !== USDC_DECIMALS ||
    keys.length !== 4
  ) {
    return refuse("a transfer must be a USDC TransferChecked with 6 decimals");
  }
  if (
    !meta(keys[0], usdcAccountOf(from), false, true) ||
    !meta(keys[1], USDC_MINT, false, false) ||
    !meta(keys[2], destination, false, true) ||
    !meta(keys[3], from, true, signerWritable)
  ) {
    return refuse("a transfer must move USDC out of the signing wallet's own account");
  }
  return data.readBigUInt64LE(1);
};

/**
 * Whether `message` is exactly the contract's shape for `kind`, signed for by `signer`, and what it
 * moves. A fund transaction (the signer is the owner): compute limit, compute price, the creation
 * of the key's USDC account (idempotent, which names the key), the deposit moved owner -> key and
 * the fee moved owner -> sponsor. The creation is paid either by the owner, who then pays any rent
 * herself, or by the sponsor, with the rent fee added to the fee. A return (the
 * signer is the key): the same two openers, then either the whole balance moved key -> owner, or,
 * with the owner's account created first, the balance less the rent fee moved key -> owner and the
 * rent fee moved key -> sponsor. The sponsor never pays rent it is not paid for in the same
 * transaction. Wallet assertions may sit anywhere and may not name the sponsor.
 */
const layoutOf = (
  message: Message,
  sponsor: PublicKey,
  signer: PublicKey,
  kind: Kind,
  limits: DepositSponsorLimits,
): Layout | { reason: string } => {
  const { header } = message;
  const wrongSigners = refuse(
    "the transaction must be signed by exactly the sponsor and the wallet, and on a deposit also the deposit key",
  );
  const signatures = kind === "fund" ? 3 : 2;
  if (header.numRequiredSignatures !== signatures) return wrongSigners;
  if (!message.accountKeys[0].equals(sponsor)) return refuse("the sponsor must be the fee payer");
  if (kind === "return" && !message.accountKeys[1].equals(signer)) {
    return refuse("the second signer must be the wallet that is depositing");
  }
  const instructions = Transaction.populate(message).instructions;
  const own: TransactionInstruction[] = [];
  for (const instruction of instructions) {
    if (instruction.programId.equals(WALLET_ASSERTION_PROGRAM)) {
      if (instruction.keys.some((key) => key.pubkey.equals(sponsor))) {
        return refuse("a wallet assertion may not name the sponsor");
      }
    } else {
      own.push(instruction);
    }
  }
  const withCreate = 5;
  const withoutCreate = kind === "fund" ? undefined : 3;
  if (own.length !== withCreate && own.length !== withoutCreate) {
    return refuse(
      withoutCreate === undefined
        ? `the transaction must hold ${withCreate} instructions, besides wallet assertions`
        : `the transaction must hold ${withoutCreate} instructions, or ${withCreate} with the creation of the USDC account, besides wallet assertions`,
    );
  }
  const hasCreate = own.length === withCreate;
  const [limit, price] = own;
  const create = hasCreate ? own[2] : undefined;
  const transfers = own.slice(hasCreate ? 3 : 2);
  const budget = checkBudget(limit, price, limits);
  if (isRefusal(budget)) return budget;
  const sponsorAccount = usdcAccountOf(sponsor);
  /** On a fund the wallet may pay for the account itself, which then makes the wallet a writable signer. */
  const walletPays = kind === "fund" && create?.keys[0]?.pubkey.equals(signer) === true;
  const sponsorPays = hasCreate && !walletPays;
  /** The wallet and, on a fund, the key are read-only signers, except a wallet that pays for the account. */
  const readonlySigners = kind === "fund" ? (walletPays ? 1 : 2) : 1;
  if (header.numReadonlySignedAccounts !== readonlySigners) return wrongSigners;
  let destination: PublicKey;
  if (create) {
    const counterparty = checkCreate(create, walletPays ? signer : sponsor, kind === "fund");
    if (isRefusal(counterparty)) return counterparty;
    if (
      counterparty.equals(signer) ||
      counterparty.equals(sponsor) ||
      !PublicKey.isOnCurve(counterparty.toBytes())
    ) {
      return refuse("the other wallet must be a different ordinary wallet, not the sponsor");
    }
    if (kind === "fund") {
      const [second, third] = [message.accountKeys[1], message.accountKeys[2]];
      const signersAreRight =
        (second.equals(signer) && third.equals(counterparty)) ||
        (second.equals(counterparty) && third.equals(signer));
      if (!signersAreRight) return wrongSigners;
    }
    destination = usdcAccountOf(counterparty);
  } else {
    const named = transfers[0].keys[2]?.pubkey;
    if (!named) return refuse("a transfer must be a USDC TransferChecked with 6 decimals");
    if (named.equals(usdcAccountOf(signer)) || named.equals(sponsorAccount)) {
      return refuse(
        "the USDC must go to another wallet's account, not the signer's or the sponsor's",
      );
    }
    destination = named;
  }
  const first = checkTransfer(transfers[0], signer, destination, walletPays);
  if (typeof first !== "bigint") return first;
  const amounts = [first];
  if (kind === "fund") {
    const expectedFee = limits.feeAtoms + (sponsorPays ? limits.rentFeeAtoms : 0n);
    const fee = checkTransfer(transfers[1], signer, sponsorAccount, walletPays);
    if (typeof fee !== "bigint") return fee;
    if (fee !== expectedFee) {
      return refuse(`the fee transfer must be exactly ${expectedFee} atoms to the sponsor`);
    }
    if (first < limits.minAtoms) {
      return refuse(`the deposit must be at least ${limits.minAtoms} atoms`);
    }
    amounts.push(fee);
  } else if (sponsorPays) {
    const rent = checkTransfer(transfers[1], signer, sponsorAccount, false);
    if (typeof rent !== "bigint") return rent;
    if (rent !== limits.rentFeeAtoms) {
      return refuse(
        `the transfer that pays for the account must be exactly ${limits.rentFeeAtoms} atoms to the sponsor`,
      );
    }
    if (first === 0n)
      return refuse("a return that pays for the account must leave something for the wallet");
    amounts.push(rent);
  }
  for (const instruction of instructions) {
    for (const [at, key] of instruction.keys.entries()) {
      if (key.pubkey.equals(sponsor) && !(instruction === create && at === 0)) {
        return refuse("the sponsor may only pay the fee and the receiving account's creation");
      }
    }
  }
  return {
    destination,
    sponsorPays,
    amounts,
    ...budget,
    signatures,
  };
};

/** A reason Solana's simulation gave for failing, in plain words. */
const simulationReason = (err: unknown, logs: string[] | null): string => {
  if (err === "BlockhashNotFound") {
    return "the transaction's blockhash is too old: build it again and sign it again";
  }
  const lastLog = logs?.at(-1)?.slice(0, 200);
  return `Solana would refuse this transaction (${JSON.stringify(err)})${lastLog ? `: ${lastLog}` : ""}`;
};

interface Parsed {
  transaction: VersionedTransaction;
  message: Message;
}

const parsed = (text: string): Parsed | { reason: string } => {
  const raw = Buffer.from(text, "base64");
  if (raw.toString("base64") !== text) return refuse("the transaction is not base64");
  let transaction: VersionedTransaction;
  try {
    transaction = VersionedTransaction.deserialize(raw);
  } catch {
    return refuse("the transaction cannot be read as a Solana transaction");
  }
  if (transaction.version !== "legacy") {
    return refuse("a version 0 transaction is not accepted: send a legacy transaction");
  }
  if (!Buffer.from(transaction.serialize()).equals(raw)) {
    return refuse("the transaction is not in its canonical encoding");
  }
  return { transaction, message: transaction.message as Message };
};

const isZero = (bytes: Uint8Array): boolean => bytes.every((byte) => byte === 0);

/** Whether every signer but the sponsor (the wallet, and on a deposit the key) holds a signature that verifies over the message, and the sponsor's slot is still empty. */
const signedOnlyBySigner = (found: Parsed): boolean => {
  const { transaction, message } = found;
  const [sponsorSlot, ...others] = transaction.signatures;
  if (
    transaction.signatures.length !== message.header.numRequiredSignatures ||
    sponsorSlot.length !== SIGNATURE_BYTES ||
    !isZero(sponsorSlot) ||
    others.some((slot) => slot.length !== SIGNATURE_BYTES || isZero(slot))
  ) {
    return false;
  }
  return Transaction.populate(message, transaction.signatures.map(base58Of)).verifySignatures(
    false,
  );
};

/** The transaction the sponsor sends to make a wallet's balance show in the rollup, and the worst it can cost. */
interface Making {
  step: MakingStep;
  accounts: RollupBalanceAccounts;
  budget: MakingBudget;
  lamports: bigint;
}

interface DepositSponsorOptions {
  key: Keypair;
  /** The validator of the exchange's rollup, which a depositing wallet's own balance must be delegated to. */
  validator: PublicKey;
  limits: DepositSponsorLimits;
  chain: SponsorChain;
  ledger: SponsorLedger;
  nowMs?: () => number;
}

/**
 * Co-signs, as fee payer, a deposit transaction a wallet (or, on a return, a deposit key) has
 * already signed, and hands it back: it never sends one. It refuses anything that is not exactly
 * the shape `layoutOf` describes, checks the signer's signature, simulates on mainnet, and signs
 * last.
 *
 * The exchange pays a seat out only into its wallet's own balance in the rollup, which anyone may
 * create and delegate to a validator nobody runs, and which then can never be paid. So before it
 * signs a deposit the sponsor reads that balance: it refuses the deposit when the balance is
 * delegated to another validator, and when the balance is missing or delegated to none it sends
 * the client's transaction that makes it and delegates it to the exchange's rollup, paying and
 * signing alone at the deposit's own compute unit price, and waits until it is confirmed. That
 * transaction is the only one it sends, and the only use of its key besides co-signing. Its worst
 * case, priority fee included, must fit the limits together with the deposit's, and is written
 * down before it is sent; the deposit's key and promise are written down only once it is
 * confirmed. A request is simulated again once it holds the exclusive step and again after that
 * transaction, so one whose blockhash expired meanwhile is refused rather than signed.
 */
export class DepositSponsorDesk {
  private readonly sponsor: PublicKey;
  private readonly nowMs: () => number;
  private health: { atMs: number; lamports: bigint; hasUsdcAccount: boolean } | null = null;

  constructor(private readonly options: DepositSponsorOptions) {
    this.sponsor = options.key.publicKey;
    this.nowMs = options.nowMs ?? Date.now;
  }

  terms(): DepositSponsorTerms {
    const { limits } = this.options;
    return {
      sponsor: this.sponsor.toBase58(),
      feeAtoms: limits.feeAtoms.toString(),
      rentFeeAtoms: limits.rentFeeAtoms.toString(),
      minAtoms: limits.minAtoms.toString(),
      maxComputeUnits: limits.maxComputeUnits,
      maxMicroLamportsPerCu: limits.maxPriorityLamports * 1_000_000,
    };
  }

  /** Co-signs the wallet's FUND transaction. */
  sponsorDeposit(owner: string, transaction: string): Promise<SponsorAnswer> {
    return this.answer("fund", owner, transaction);
  }

  /**
   * Co-signs the deposit key's return of its whole USDC balance to a wallet. `owner` is optional:
   * the receiving wallet is read from the transaction, and refused if it names another.
   */
  sponsorReturn(
    key: string,
    owner: string | undefined,
    transaction: string,
  ): Promise<SponsorAnswer> {
    return this.answer("return", key, transaction, owner);
  }

  private async answer(
    kind: Kind,
    signerText: string,
    text: string,
    claimedReceiver?: string,
  ): Promise<SponsorAnswer> {
    const signer = publicKeyOf(signerText);
    if (!signer) return bad("the wallet address is not a valid address");
    const found = parsed(text);
    if ("reason" in found) return bad(found.reason);
    const layout = layoutOf(found.message, this.sponsor, signer, kind, this.options.limits);
    if (isRefusal(layout)) return bad(layout.reason);
    if (claimedReceiver !== undefined) {
      const claimed = publicKeyOf(claimedReceiver);
      if (!claimed || !usdcAccountOf(claimed).equals(layout.destination)) {
        return bad("the receiving wallet is not the one named in the request");
      }
    }
    if (!signedOnlyBySigner(found))
      return bad("the wallet's or the deposit key's signature is missing or does not verify");
    const keyAccount = kind === "fund" ? layout.destination : usdcAccountOf(signer);
    const binding = this.bindingProblem(kind, signer, layout.destination, keyAccount);
    if (binding) return bad(binding);

    try {
      if (kind === "return") {
        const held = await this.options.chain.tokenBalance(keyAccount);
        if (held === null || held === 0n) return bad("the deposit key holds no USDC to return");
        if (layout.amounts.reduce((total, amount) => total + amount, 0n) !== held) {
          return bad(`a return must move the key's whole balance, which is ${held} atoms`);
        }
      }
      const problem = await this.sponsorProblem();
      if (problem) return unavailable(problem);
    } catch {
      return unavailable("Solana did not answer, try again");
    }
    const refused = await this.simulationRefusal(found);
    if (refused) return refused;

    return this.exclusive(async () => {
      const recheck = this.bindingProblem(kind, signer, layout.destination, keyAccount);
      if (recheck) return bad(recheck);
      const expiredWhileQueued = await this.simulationRefusal(found);
      if (expiredWhileQueued) return expiredWhileQueued;
      let step: RollupBalanceStep | { reason: string } = "wait";
      if (kind === "fund") {
        try {
          step = await this.rollupBalanceStepOf(signer);
        } catch {
          return unavailable("Solana did not answer, try again");
        }
        if (typeof step === "object") return bad(step.reason);
      }
      const making = step === "wait" ? null : this.makingOf(step, signer, layout.microLamports);
      const worstCase = this.worstCase(layout);
      const unaffordable = this.affordabilityProblem(worstCase + (making?.lamports ?? 0n));
      if (unaffordable) return unavailable(unaffordable);
      if (making) {
        const unmade = await this.makeRollupBalance(making);
        if (unmade) return unmade;
        const expiredWhileMaking = await this.simulationRefusal(found);
        if (expiredWhileMaking) return expiredWhileMaking;
      }
      const unwritten = await this.write({
        promise: { atMs: this.nowMs(), lamports: worstCase },
        ...(kind === "fund"
          ? { bind: { key: keyAccount.toBase58(), owner: signer.toBase58() } }
          : { returned: keyAccount.toBase58() }),
      });
      if (unwritten) return unwritten;

      found.transaction.sign([this.options.key]);
      const signed = Buffer.from(found.transaction.serialize());
      const complete = Transaction.populate(
        found.message,
        found.transaction.signatures.map(base58Of),
      ).verifySignatures(true);
      if (!complete) throw new Error("the sponsor's own signature did not verify");
      return { ok: true, transaction: signed.toString("base64") } as SponsorAnswer;
    });
  }

  /** Solana's refusal of the transaction as it stands now, or null; a blockhash that has expired asks for a fresh signature. */
  private async simulationRefusal(found: Parsed): Promise<SponsorAnswer | null> {
    try {
      const { err, logs } = await this.options.chain.simulate(found.transaction);
      return err === null ? null : bad(simulationReason(err, logs));
    } catch {
      return unavailable("Solana did not answer, try again");
    }
  }

  /**
   * Sends the transaction that makes the wallet's balance, its worst case written down first and
   * kept should the send fail, since a sent transaction may still land. Null once it is confirmed.
   */
  private async makeRollupBalance(making: Making): Promise<SponsorAnswer | null> {
    const unwritten = await this.write({
      promise: { atMs: this.nowMs(), lamports: making.lamports },
    });
    if (unwritten) return unwritten;
    try {
      await this.options.chain.makeRollupBalance(
        making.step,
        making.accounts,
        this.options.key,
        making.budget,
      );
      return null;
    } catch {
      return unavailable(
        "the wallet's own balance in the rollup could not be made, so the deposit was not signed: try again",
      );
    }
  }

  private async write(change: Change): Promise<SponsorAnswer | null> {
    try {
      await this.options.ledger.commit(change);
      return null;
    } catch {
      return unavailable("the sponsor could not write the deposit down, try again");
    }
  }

  private lock: Promise<unknown> = Promise.resolve();

  /** Runs `work` alone: checking what the sponsor can promise and writing the promise down are one step. */
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.lock.then(work, work);
    this.lock = run.catch(() => {});
    return run;
  }

  /**
   * Why this fund or return is not for this sponsor to sign, or null. A deposit key (named by its
   * USDC account) belongs to the one wallet it was first made for, and a wallet has a few keys at
   * most. A return is for a key the sponsor made for a wallet, to that wallet's account only, and a
   * few times at most.
   */
  private bindingProblem(
    kind: Kind,
    signer: PublicKey,
    destination: PublicKey,
    keyAccount: PublicKey,
  ): string | null {
    const { ledger, limits } = this.options;
    const record = ledger.recordOf(keyAccount.toBase58());
    if (kind === "fund") {
      if (record) {
        return record.owner !== signer.toBase58()
          ? "this deposit key was made for another wallet"
          : null;
      }
      return ledger.keyCountOf(signer.toBase58()) >= limits.maxKeysPerOwner
        ? "this wallet already has as many deposit keys as the sponsor allows"
        : null;
    }
    if (!record) return "the sponsor did not make this key for a deposit, so it cannot return it";
    const owner = publicKeyOf(record.owner);
    if (!owner || !usdcAccountOf(owner).equals(destination)) {
      return "the key can only be returned to the wallet it was made for";
    }
    if (record.returns >= limits.maxReturns) {
      return "the sponsor has already signed as many returns for this key as it allows";
    }
    return null;
  }

  /**
   * What the wallet's own balance in the rollup needs before a deposit into its seat is signed:
   * nothing while it is delegated to the exchange's rollup, else to be made or delegated. A
   * balance delegated to another validator is a refusal, since the seat could then never be paid.
   */
  private async rollupBalanceStepOf(
    wallet: PublicKey,
  ): Promise<RollupBalanceStep | { reason: string }> {
    const { validator } = this.options;
    const { exists, delegatedTo } = await this.options.chain.rollupBalanceOf(wallet);
    if (delegatedTo && !delegatedTo.equals(validator)) {
      return refuse(
        `the wallet's own USDC balance in the rollup is delegated to ${delegatedTo.toBase58()}, not to the exchange's validator ${validator.toBase58()}, so the exchange could never pay this wallet's seat out: no deposit is sponsored for it`,
      );
    }
    return rollupBalanceStep(exists, delegatedTo, validator);
  }

  /**
   * The sponsor's own transaction that makes `owner`'s balance show in the rollup, and its worst
   * case. It is given the compute units Solana would give it without a limit, and the FUND's
   * price, lowered just enough that its priority fee stays within the same cap as the FUND's.
   */
  private makingOf(step: MakingStep, owner: PublicKey, fundPrice: bigint): Making {
    const accounts: RollupBalanceAccounts = {
      payer: this.sponsor,
      owner,
      mint: USDC_MINT,
      validator: this.options.validator,
    };
    const units =
      rollupBalanceTransaction(step, accounts).instructions.length * UNITS_PER_INSTRUCTION;
    const highest = (BigInt(this.options.limits.maxPriorityLamports) * 1_000_000n) / BigInt(units);
    const microLamports = fundPrice < highest ? fundPrice : highest;
    return {
      step,
      accounts,
      budget: { units, microLamports },
      lamports: MAKING_LAMPORTS[step] + priorityLamportsOf(BigInt(units), microLamports),
    };
  }

  /** Why the sponsor cannot pay right now, or null. The read is cached briefly; a failed read is not cached. */
  private async sponsorProblem(): Promise<string | null> {
    const now = this.nowMs();
    if (!this.health || now - this.health.atMs >= HEALTH_CACHE_MS) {
      const { chain } = this.options;
      const [lamports, hasUsdcAccount] = await Promise.all([
        chain.lamportsOf(this.sponsor),
        chain.accountExists(usdcAccountOf(this.sponsor)),
      ]);
      this.health = { atMs: now, lamports, hasUsdcAccount };
    }
    if (!this.health.hasUsdcAccount) {
      return "deposits cannot be sponsored right now: the sponsor has no USDC account yet";
    }
    return this.shortOfSol(0n) ? LOW_ON_SOL : null;
  }

  /** Whether the sponsor's SOL, less what it has promised to spend and `extra`, is under the floor. */
  private shortOfSol(extra: bigint): boolean {
    if (!this.health) return true;
    const outstanding = this.options.ledger
      .promisesSince(this.nowMs() - RESERVATION_MS)
      .reduce((total, promise) => total + promise.lamports, 0n);
    return this.health.lamports - outstanding - extra < this.options.limits.minSponsorLamports;
  }

  /**
   * The worst the signature about to be given out can cost the sponsor: the base fee of every
   * signature the transaction requires, the priority fee at the transaction's own limit and
   * price, and the rent of the account the transaction makes, which it is paid for in the same
   * transaction.
   */
  private worstCase(layout: Layout): bigint {
    return (
      BASE_FEE_LAMPORTS * BigInt(layout.signatures) +
      layout.priorityLamports +
      (layout.sponsorPays ? ACCOUNT_RENT_LAMPORTS : 0n)
    );
  }

  /**
   * Why the sponsor cannot promise `lamports` more, or null. A promise is held against the floor
   * until the transaction's blockhash has expired, and against the hourly budget for an hour.
   */
  private affordabilityProblem(lamports: bigint): string | null {
    const hour = this.options.ledger
      .promisesSince(this.nowMs() - BUDGET_WINDOW_MS)
      .reduce((total, promise) => total + promise.lamports, 0n);
    if (hour + lamports > this.options.limits.hourlyLamports) {
      return "deposits cannot be sponsored right now: the sponsor's spending limit for this hour is used up";
    }
    return this.shortOfSol(lamports) ? LOW_ON_SOL : null;
  }
}

const publicKeyOf = (text: string): PublicKey | null => {
  try {
    return new PublicKey(text);
  } catch {
    return null;
  }
};

const bad = (reason: string): SponsorAnswer => ({ ok: false, status: 400, reason });
const unavailable = (reason: string): SponsorAnswer => ({ ok: false, status: 503, reason });
