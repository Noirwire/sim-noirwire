import type { RollupBalanceAccounts } from "@noirwire/orderbook";
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  type VersionedTransaction,
} from "@solana/web3.js";
import { MemorySponsorLedger } from "../src/rollup/sponsor-ledger.js";
import {
  DepositSponsorDesk,
  type DepositSponsorLimits,
  type MakingBudget,
  type RollupBalance,
  type SponsorChain,
  USDC_MINT,
  usdcAccountOf,
} from "../src/rollup/deposit-sponsor.js";
import type { ChainTransaction } from "../src/rollup/deposit-reading.js";

export const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const ASSOCIATED_TOKEN_PROGRAM = new PublicKey(
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
);
export const WALLET_ASSERTION_PROGRAM = new PublicKey(
  "L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95",
);
export const FEE_ATOMS = 100_000n;
export const RENT_FEE_ATOMS = 500_000n;
export const MIN_ATOMS = 1_000_000n;
export const MAX_UNITS = 50_000;
export const PRICE = 50_000;
export const MAX_PRIORITY_LAMPORTS = (MAX_UNITS * PRICE) / 1_000_000;
export const DEPOSIT_ATOMS = 25_000_000n;
const BLOCKHASH = Keypair.generate().publicKey.toBase58();
/** The validator of the exchange's rollup, which the desk delegates a depositing wallet's own balance to. */
export const VALIDATOR = Keypair.generate().publicKey;

export const createIdempotent = (
  payer: PublicKey,
  wallet: PublicKey,
  mint = USDC_MINT,
  /** Whether the wallet the account is for signs too: it does in a FUND, which proves its owner controls it. */
  walletSigns = false,
) =>
  new TransactionInstruction({
    programId: ASSOCIATED_TOKEN_PROGRAM,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: usdcAccountOf(wallet), isSigner: false, isWritable: true },
      { pubkey: wallet, isSigner: walletSigns, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]),
  });

export const transferChecked = (
  source: PublicKey,
  destination: PublicKey,
  authority: PublicKey,
  amount: bigint,
  { mint = USDC_MINT, decimals = 6, discriminator = 12 } = {},
) => {
  const data = Buffer.alloc(10);
  data[0] = discriminator;
  data.writeBigUInt64LE(amount, 1);
  data[9] = decimals;
  return new TransactionInstruction({
    programId: TOKEN_PROGRAM,
    keys: [
      { pubkey: source, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: destination, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: true, isWritable: false },
    ],
    data,
  });
};

export const assertion = (...accounts: PublicKey[]) =>
  new TransactionInstruction({
    programId: WALLET_ASSERTION_PROGRAM,
    keys: accounts.map((pubkey) => ({ pubkey, isSigner: false, isWritable: false })),
    data: Buffer.from([7, 7, 7]),
  });

export interface Rig {
  sponsor: Keypair;
  owner: Keypair;
  key: Keypair;
}

export const newRig = (): Rig => ({
  sponsor: Keypair.generate(),
  owner: Keypair.generate(),
  key: Keypair.generate(),
});

/** The instructions of a FUND transaction exactly as the contract has them. */
export const fundInstructions = (
  { sponsor, owner, key }: Rig,
  {
    amount = DEPOSIT_ATOMS,
    fee = FEE_ATOMS,
    units = 30_000,
    price = 20_000,
    shape = "create",
  }: {
    amount?: bigint;
    fee?: bigint;
    units?: number;
    price?: number;
    /**
     * Who pays for the key's USDC account if it has to be made: `create` has the sponsor pay, with
     * the rent fee on top of the fee; `plain` has the owner pay, with the fee alone.
     */
    shape?: "create" | "plain";
  } = {},
): TransactionInstruction[] => [
  ComputeBudgetProgram.setComputeUnitLimit({ units }),
  ComputeBudgetProgram.setComputeUnitPrice({ microLamports: price }),
  createIdempotent(
    shape === "create" ? sponsor.publicKey : owner.publicKey,
    key.publicKey,
    USDC_MINT,
    true,
  ),
  transferChecked(
    usdcAccountOf(owner.publicKey),
    usdcAccountOf(key.publicKey),
    owner.publicKey,
    amount,
  ),
  transferChecked(
    usdcAccountOf(owner.publicKey),
    usdcAccountOf(sponsor.publicKey),
    owner.publicKey,
    shape === "create" ? fee + RENT_FEE_ATOMS : fee,
  ),
];

/**
 * The instructions of a return: the key moves its whole balance to the owner. With the `create`
 * shape the owner's account is made first and the key pays the rent fee out of the balance.
 */
export const returnInstructions = (
  { sponsor, owner, key }: Rig,
  amount: bigint,
  shape: "create" | "plain" = "create",
): TransactionInstruction[] => [
  ComputeBudgetProgram.setComputeUnitLimit({ units: 30_000 }),
  ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 20_000 }),
  ...(shape === "create" ? [createIdempotent(sponsor.publicKey, owner.publicKey)] : []),
  transferChecked(
    usdcAccountOf(key.publicKey),
    usdcAccountOf(owner.publicKey),
    key.publicKey,
    shape === "create" ? amount - RENT_FEE_ATOMS : amount,
  ),
  ...(shape === "create"
    ? [
        transferChecked(
          usdcAccountOf(key.publicKey),
          usdcAccountOf(sponsor.publicKey),
          key.publicKey,
          RENT_FEE_ATOMS,
        ),
      ]
    : []),
];

export const assemble = (
  instructions: TransactionInstruction[],
  feePayer: PublicKey,
  signers: Keypair[],
): Transaction => {
  const transaction = new Transaction({
    feePayer,
    blockhash: BLOCKHASH,
    lastValidBlockHeight: 1_000,
  });
  transaction.add(...instructions);
  if (signers.length > 0) transaction.partialSign(...signers);
  return transaction;
};

export const encoded = (transaction: Transaction): string =>
  transaction
    .serialize({ requireAllSignatures: false, verifySignatures: false })
    .toString("base64");

/** A FUND transaction as the wallet hands it over: the wallet has signed, the sponsor has not. */
export const signedFund = (
  rig: Rig,
  instructions = fundInstructions(rig),
  signers: Keypair[] = [rig.owner, rig.key],
): string => encoded(assemble(instructions, rig.sponsor.publicKey, signers));

export const signedReturn = (
  rig: Rig,
  amount: bigint,
  shape: "create" | "plain" = "create",
): string =>
  encoded(assemble(returnInstructions(rig, amount, shape), rig.sponsor.publicKey, [rig.key]));

export class FakeSponsorChain implements SponsorChain {
  simulated: VersionedTransaction[] = [];
  simulationError: unknown = null;
  lamports = 1_000_000_000n;
  hasUsdcAccount = true;
  /** The sponsor's own USDC account, which `hasUsdcAccount` speaks for. */
  sponsorAccount: PublicKey | null = null;
  /** Other token accounts that exist; any not listed here does not. */
  existing = new Set<string>();
  balance: bigint | null = 0n;
  down = false;
  /** The validator every wallet's own balance is delegated to, unless `rollupBalances` says otherwise. */
  validator: PublicKey | null = null;
  /** A wallet's own balance in the rollup, by the wallet's address, where it is not delegated to `validator`. */
  rollupBalances = new Map<string, RollupBalance>();
  /** The wallets whose own balance was read. */
  balancesRead: string[] = [];
  /** The balances the sponsor made: the step, what it was made for, who paid and signed, and its compute budget. */
  made: {
    step: "create" | "delegate";
    accounts: RollupBalanceAccounts;
    payer: PublicKey;
    budget: MakingBudget;
  }[] = [];
  makingFails = false;

  async simulate(transaction: VersionedTransaction) {
    if (this.down) throw new Error("the endpoint is down");
    this.simulated.push(transaction);
    return { err: this.simulationError, logs: ["Program log: fake"] };
  }
  async lamportsOf() {
    if (this.down) throw new Error("the endpoint is down");
    return this.lamports;
  }
  async accountExists(account: PublicKey) {
    if (this.sponsorAccount?.equals(account)) return this.hasUsdcAccount;
    return this.existing.has(account.toBase58());
  }
  async tokenBalance() {
    return this.balance;
  }
  async rollupBalanceOf(owner: PublicKey): Promise<RollupBalance> {
    if (this.down) throw new Error("the endpoint is down");
    this.balancesRead.push(owner.toBase58());
    return (
      this.rollupBalances.get(owner.toBase58()) ?? { exists: true, delegatedTo: this.validator }
    );
  }
  async makeRollupBalance(
    step: "create" | "delegate",
    accounts: RollupBalanceAccounts,
    payer: Keypair,
    budget: MakingBudget,
  ) {
    if (this.makingFails) throw new Error("the transaction was not confirmed in time");
    this.made.push({ step, accounts, payer: payer.publicKey, budget });
  }
}

export interface DeskExtras {
  /** Whether the rig's key is already written down as made for the rig's owner. On by default. */
  bound?: boolean;
  nowMs?: () => number;
  limits?: Partial<DepositSponsorLimits>;
}

/** How the sponsor's record names the rig's deposit key: by its USDC account. */
export const keyAccountOf = (rig: Rig): string => usdcAccountOf(rig.key.publicKey).toBase58();

/** The limits a test desk runs with, unless the test sets its own. */
export const LIMITS: DepositSponsorLimits = {
  feeAtoms: FEE_ATOMS,
  rentFeeAtoms: RENT_FEE_ATOMS,
  minAtoms: MIN_ATOMS,
  maxComputeUnits: MAX_UNITS,
  maxPriorityLamports: MAX_PRIORITY_LAMPORTS,
  minSponsorLamports: 50_000_000n,
  hourlyLamports: 20_000_000n,
  maxReturns: 3,
  maxKeysPerOwner: 2,
};

export const deskFor = (
  rig: Rig,
  chain = new FakeSponsorChain(),
  { bound = true, nowMs, limits = {} }: DeskExtras = {},
) => {
  const ledger = new MemorySponsorLedger();
  chain.sponsorAccount = usdcAccountOf(rig.sponsor.publicKey);
  chain.validator = VALIDATOR;
  if (bound) ledger.seed(keyAccountOf(rig), rig.owner.publicKey.toBase58());
  return {
    chain,
    ledger,
    desk: new DepositSponsorDesk({
      key: rig.sponsor,
      validator: VALIDATOR,
      limits: { ...LIMITS, ...limits },
      chain,
      ledger,
      ...(nowMs ? { nowMs } : {}),
    }),
  };
};

/** A confirmed transaction as the quest reads it, from the compiled message of a built one. */
export const chainTransactionOf = (transaction: Transaction, slot?: number): ChainTransaction => {
  const message = transaction.compileMessage();
  return {
    ...(slot === undefined ? {} : { slot }),
    signers: message.accountKeys
      .slice(0, message.header.numRequiredSignatures)
      .map((key) => key.toBase58()),
    succeeded: true,
    feePayer: message.accountKeys[0].toBase58(),
    instructions: message.instructions.map((instruction, at) => ({
      programId: message.accountKeys[instruction.programIdIndex].toBase58(),
      accounts: instruction.accounts.map((index) => message.accountKeys[index].toBase58()),
      data: Buffer.from(transaction.instructions[at].data),
    })),
  };
};
