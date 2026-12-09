import { PublicKey } from "@solana/web3.js";

/** Ten USDC, in atoms: six decimals. */
export const FIRST_DEPOSIT_MIN_ATOMS = 10_000_000n;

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
 * Whether the transaction is one gasless deposit of at least ten USDC from this wallet: it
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
