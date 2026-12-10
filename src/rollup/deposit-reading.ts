import { PublicKey } from "@solana/web3.js";

/** Nine USDC, in atoms: six decimals. */
export const FIRST_DEPOSIT_MIN_ATOMS = 9_000_000n;

const EPHEMERAL_TOKEN_PROGRAM = "SPLxh1LVZzEkX99H6rqYizhytLWPZVV296zyYDPagv2";
const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ASSOCIATED_TOKEN_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

/** The ephemeral token program's setup-and-delegate shuttle with a validator: what a gasless deposit carries. A gasless withdrawal carries number 26 instead. */
const SHUTTLE_SETUP_NUMBER = 24;
const SHUTTLE_SETUP_BYTES = 45;
const SHUTTLE_ID_AT = 1;
const AMOUNT_AT = 5;

/** Where the setup instruction names each account: the shuttle, the owner who signs, the mint and the owner's token account (as destination and as source). */
const SHUTTLE_AT = 2;
const OWNER_AT = 5;
const DESTINATION_TOKEN_ACCOUNT_AT = 13;
const MINT_AT = 14;
const SOURCE_TOKEN_ACCOUNT_AT = 17;
const SETUP_ACCOUNTS = 19;

/** One instruction of a confirmed transaction, its accounts as base58 addresses. */
export interface ChainInstruction {
  programId: string;
  accounts: string[];
  data: Uint8Array;
}

export interface ChainTransaction {
  succeeded: boolean;
  /** The first account of the transaction: who paid its fee. */
  feePayer: string;
  instructions: ChainInstruction[];
  /** The slot the transaction landed in. */
  slot?: number;
  /** The accounts that signed it. */
  signers?: string[];
}

/** The shuttle account a gasless transfer of `owner`'s `mint` with the shuttle number `shuttleId` is made through. */
export const shuttleOf = (owner: PublicKey, mint: PublicKey, shuttleId: number): PublicKey => {
  const number = Buffer.alloc(4);
  number.writeUInt32LE(shuttleId, 0);
  return PublicKey.findProgramAddressSync(
    [owner.toBuffer(), mint.toBuffer(), number],
    new PublicKey(EPHEMERAL_TOKEN_PROGRAM),
  )[0];
};

const tokenAccountOf = (owner: PublicKey, mint: PublicKey): PublicKey =>
  PublicKey.findProgramAddressSync(
    [owner.toBuffer(), TOKEN_PROGRAM.toBuffer(), mint.toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM,
  )[0];

/**
 * Whether the transaction is one gasless deposit of at least nine USDC from this wallet: it
 * succeeded, the fee service's sponsor paid its fee, and it holds the ephemeral token program's
 * deposit setup (not the withdrawal's) in which the wallet signs as owner, the shuttle is the
 * one derived for that owner, the mint and the shuttle number in the instruction, and the tokens
 * come out of the wallet's own token account of the mint.
 */
export const gaslessDepositBy = (
  sponsor: string,
  mint: string,
  wallet: string,
  transaction: ChainTransaction,
): boolean => {
  if (!transaction.succeeded || transaction.feePayer !== sponsor) return false;
  const owner = new PublicKey(wallet);
  const mintKey = new PublicKey(mint);
  const ownerTokenAccount = tokenAccountOf(owner, mintKey).toBase58();
  return transaction.instructions.some(({ programId, accounts, data }) => {
    if (programId !== EPHEMERAL_TOKEN_PROGRAM) return false;
    if (data.length !== SHUTTLE_SETUP_BYTES || data[0] !== SHUTTLE_SETUP_NUMBER) return false;
    if (accounts.length !== SETUP_ACCOUNTS) return false;
    const bytes = Buffer.from(data);
    const shuttle = shuttleOf(owner, mintKey, bytes.readUInt32LE(SHUTTLE_ID_AT)).toBase58();
    return (
      accounts[OWNER_AT] === wallet &&
      accounts[SHUTTLE_AT] === shuttle &&
      accounts[MINT_AT] === mint &&
      accounts[SOURCE_TOKEN_ACCOUNT_AT] === ownerTokenAccount &&
      accounts[DESTINATION_TOKEN_ACCOUNT_AT] === ownerTokenAccount &&
      bytes.readBigUInt64LE(AMOUNT_AT) >= FIRST_DEPOSIT_MIN_ATOMS
    );
  });
};

const TOKEN_TRANSFER_CHECKED = 12;
const TOKEN_TRANSFER_CHECKED_BYTES = 10;
const TOKEN_TRANSFER_CHECKED_ACCOUNTS = 4;
const USDC_DECIMALS = 6;
const TRANSFER_SOURCE_AT = 0;
const TRANSFER_MINT_AT = 1;
const TRANSFER_DESTINATION_AT = 2;
const TRANSFER_AUTHORITY_AT = 3;

/**
 * Whether the transaction is a gasless deposit of the key that landed in a later slot than
 * `afterSlot`, the slot of the FUND transaction that sent the key its USDC. A deposit the key made
 * before that, or in the same slot, is not what the FUND transaction paid for; a transaction that
 * does not say its slot cannot be placed and does not count.
 */
export const keyDepositAfter = (
  gaslessSponsor: string,
  mint: string,
  key: string,
  transaction: ChainTransaction,
  afterSlot: number,
): boolean =>
  transaction.slot !== undefined &&
  transaction.slot > afterSlot &&
  gaslessDepositBy(gaslessSponsor, mint, key, transaction);

const CREATE_IDEMPOTENT = 1;
const CREATE_ACCOUNTS = 6;
const CREATE_PAYER_AT = 0;
const CREATE_ACCOUNT_AT = 1;
const CREATE_WALLET_AT = 2;
const CREATE_MINT_AT = 3;

/**
 * The deposit key of a sponsored FUND transaction of this wallet, or null: it succeeded, this
 * service's own deposit sponsor paid its fee, and it holds a USDC TransferChecked (six decimals)
 * of at least nine USDC out of the wallet's own token account, authorised by the wallet, into the
 * token account of a key. The key is only ever the wallet the transaction's own account creation
 * names (paid by the sponsor or by the wallet), who signed the transaction too, whose token account is exactly the destination:
 * a token account the transaction does not name a wallet for is nobody's key. A FUND transaction
 * only moves the USDC to the key, so on its own it is not yet a deposit. The slot it landed in is
 * returned too, because the key's deposit must come after it.
 */
export const sponsoredFundBy = (
  sponsor: string,
  mint: string,
  wallet: string,
  transaction: ChainTransaction,
): { key: string; slot: number } | null => {
  if (!transaction.succeeded || transaction.feePayer !== sponsor) return null;
  const { slot } = transaction;
  if (slot === undefined) return null;
  const mintKey = new PublicKey(mint);
  const walletTokenAccount = tokenAccountOf(new PublicKey(wallet), mintKey).toBase58();
  /** The key whose token account `destination` is, named by the account creation. */
  const keyOf = (destination: string): string | null => {
    const key = transaction.instructions.find(
      ({ programId, accounts, data }) =>
        programId === ASSOCIATED_TOKEN_PROGRAM.toBase58() &&
        data.length === 1 &&
        data[0] === CREATE_IDEMPOTENT &&
        accounts.length === CREATE_ACCOUNTS &&
        (accounts[CREATE_PAYER_AT] === sponsor || accounts[CREATE_PAYER_AT] === wallet) &&
        accounts[CREATE_MINT_AT] === mint &&
        accounts[CREATE_ACCOUNT_AT] === destination,
    )?.accounts[CREATE_WALLET_AT];
    if (!key || key === wallet || key === sponsor) return null;
    if (!transaction.signers?.includes(key)) return null;
    return tokenAccountOf(new PublicKey(key), mintKey).toBase58() === destination ? key : null;
  };
  for (const { programId, accounts, data } of transaction.instructions) {
    if (programId !== TOKEN_PROGRAM.toBase58()) continue;
    if (data.length !== TOKEN_TRANSFER_CHECKED_BYTES || data[0] !== TOKEN_TRANSFER_CHECKED) {
      continue;
    }
    if (data[TOKEN_TRANSFER_CHECKED_BYTES - 1] !== USDC_DECIMALS) continue;
    if (accounts.length !== TOKEN_TRANSFER_CHECKED_ACCOUNTS) continue;
    if (
      accounts[TRANSFER_SOURCE_AT] !== walletTokenAccount ||
      accounts[TRANSFER_MINT_AT] !== mint ||
      accounts[TRANSFER_AUTHORITY_AT] !== wallet ||
      Buffer.from(data).readBigUInt64LE(1) < FIRST_DEPOSIT_MIN_ATOMS
    ) {
      continue;
    }
    const key = keyOf(accounts[TRANSFER_DESTINATION_AT]);
    if (key !== null) return { key, slot };
  }
  return null;
};
