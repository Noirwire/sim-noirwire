import { type Connection, PublicKey } from "@solana/web3.js";
import type { ChainTransaction } from "./deposit-reading.js";

export interface SignatureRow {
  signature: string;
  failed: boolean;
}

export interface SignatureQuery {
  /** Only signatures older than this one. */
  before?: string;
  /** Stops at this signature: only newer ones are returned. */
  until?: string;
  limit: number;
}

/** What the deposit check reads of Solana. */
export interface DepositChain {
  /** The confirmed signatures that name `wallet`, newest first. */
  signaturesOf(wallet: string, query: SignatureQuery): Promise<SignatureRow[]>;
  /** The confirmed transaction, or null when the endpoint does not have it. */
  transaction(signature: string): Promise<ChainTransaction | null>;
}

const UNSUPPORTED_TRANSACTION_VERSION = -32015;

/** The error an endpoint answers when a transaction's version is newer than the one this client reads. */
const isUnsupportedVersion = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  (error as { code?: unknown }).code === UNSUPPORTED_TRANSACTION_VERSION;

/** A gasless deposit is a legacy transaction, so one this client cannot read is not a deposit. */
const NOT_A_DEPOSIT = { succeeded: false, feePayer: "", instructions: [] };

export const solanaDepositChain = (connection: Connection): DepositChain => ({
  signaturesOf: async (wallet, { before, until, limit }) => {
    const rows = await connection.getSignaturesForAddress(
      new PublicKey(wallet),
      { ...(before ? { before } : {}), ...(until ? { until } : {}), limit },
      "confirmed",
    );
    return rows.map((row) => ({ signature: row.signature, failed: row.err !== null }));
  },
  transaction: async (signature) => {
    let found;
    try {
      found = await connection.getTransaction(signature, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      });
    } catch (error) {
      if (isUnsupportedVersion(error)) return NOT_A_DEPOSIT;
      throw error;
    }
    if (!found) return null;
    if (!found.meta || found.meta.err !== null) {
      return { succeeded: false, feePayer: "", instructions: [] };
    }
    const accounts = found.transaction.message.getAccountKeys({
      accountKeysFromLookups: found.meta.loadedAddresses,
    });
    const address = (at: number): string => accounts.get(at)?.toBase58() ?? "";
    return {
      succeeded: true,
      feePayer: address(0),
      slot: found.slot,
      signers: Array.from(
        { length: found.transaction.message.header.numRequiredSignatures },
        (_, at) => address(at),
      ),
      instructions: found.transaction.message.compiledInstructions.map((instruction) => ({
        programId: address(instruction.programIdIndex),
        accounts: instruction.accountKeyIndexes.map(address),
        data: instruction.data,
      })),
    };
  },
});
