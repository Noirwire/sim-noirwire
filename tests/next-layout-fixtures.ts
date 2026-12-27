import { Keypair, PublicKey } from "@solana/web3.js";
import { Instructions, InstructionsV4, associatedTokenAddress } from "@noirwire/orderbook";
import type { CustodyTokenRef } from "../src/rollup/program.js";

/** The keys, token and call builders that the tests of opening and funding a seat on either layout share. */
export const PROGRAM_ID = Keypair.generate().publicKey;
export const faucet = Keypair.generate();
export const owner = Keypair.generate();
export const TOKEN: CustodyTokenRef = {
  mint: Keypair.generate().publicKey.toBase58(),
  custodyNonce: "7",
};
export const custody = { mint: new PublicKey(TOKEN.mint), custodyNonce: 7n };
export const current = new Instructions(PROGRAM_ID);
export const next = new InstructionsV4(PROGRAM_ID);
export const ata = associatedTokenAddress(faucet.publicKey, custody.mint);
export const COLLATERAL = { collateral: true } as const;
