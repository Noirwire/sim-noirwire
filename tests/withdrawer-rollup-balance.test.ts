import {
  Keypair,
  type AccountInfo,
  type Connection,
  type PublicKey,
  Transaction,
} from "@solana/web3.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** The tokens the stand-in exchange lists, with their custody. */
const exchange = vi.hoisted(() => ({
  tokens: [] as { mint: unknown; custodyVisibility: "sealed" | "public" }[],
}));

vi.mock("@noirwire/orderbook", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@noirwire/orderbook")>();
  return { ...actual, decodeExchange: () => ({ paused: false, tokens: exchange.tokens }) };
});

import { OrderKeyManager, rollupBalanceTransaction } from "@noirwire/orderbook";
import { NextLayoutWithdrawals, OwnSeatCalls } from "../src/rollup/program-next-layout.js";
import { ProgramTrader } from "../src/rollup/program.js";

const PROGRAM_ID = Keypair.generate().publicKey;
const owner = Keypair.generate();
const faucet = Keypair.generate();
const validator = Keypair.generate().publicKey;
const mint = Keypair.generate().publicKey;
const accounts = { payer: faucet.publicKey, owner: owner.publicKey, mint, validator };

/** The owner's balance on Solana, its delegation record and the delegation program, as the SDK's own delegation names them. */
const delegation = rollupBalanceTransaction("delegate", accounts).instructions[0]!;
const BALANCE = delegation.keys[1]!.pubkey;
const RECORD = delegation.keys[4]!.pubkey;
const DELEGATION_PROGRAM = delegation.keys[6]!.pubkey;

const anAccount = (owner: PublicKey, data: Buffer): AccountInfo<Buffer> => ({
  owner,
  data,
  lamports: 1_000_000,
  executable: false,
  rentEpoch: 0,
});

/** A delegation record that names `to` as the validator the balance is delegated to. */
const delegatedTo = (to: PublicKey) =>
  anAccount(DELEGATION_PROGRAM, Buffer.concat([Buffer.alloc(8), to.toBuffer(), Buffer.alloc(48)]));

/** Solana as the test sets it: the accounts it holds and the addresses asked of it, and every transaction handed to it kept, never sent on. */
const solanaHolding = (held: Map<string, AccountInfo<Buffer>>) => {
  const asked: string[] = [];
  const handed: Buffer[] = [];
  const connection = {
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

/** The withdrawer's chain for the owner, its seat's rollup reads standing in, on `solana`. */
const withdrawalsOn = (solana: Connection) => {
  const trader = new ProgramTrader(
    "http://rollup.example",
    owner,
    OrderKeyManager.fresh(new Uint8Array(32).fill(5)),
    PROGRAM_ID,
    {} as Connection,
  );
  trader.close();
  Object.assign(trader, { account: async () => Buffer.alloc(8) });
  return new NextLayoutWithdrawals(
    trader,
    new OwnSeatCalls(PROGRAM_ID),
    9,
    { mint: mint.toBase58(), custodyNonce: "7" },
    async () => undefined,
    { solana, payer: faucet, validator },
  );
};

const keysOf = (keys: { pubkey: PublicKey }[]) => keys.map(({ pubkey }) => pubkey.toBase58());

beforeEach(() => {
  exchange.tokens = [{ mint, custodyVisibility: "public" }];
});

describe("making the owner's token account in the rollup for a withdrawal", () => {
  it("builds the SDK's transaction that makes it, the faucet paying and signing alone", async () => {
    const solana = solanaHolding(new Map());

    expect(await withdrawalsOn(solana.connection).makeWallet()).toEqual({ made: true });

    expect(solana.asked).toEqual([BALANCE.toBase58(), RECORD.toBase58()]);
    expect(solana.handed).toHaveLength(1);
    const built = Transaction.from(solana.handed[0]!);
    expect(built.feePayer?.toBase58()).toBe(faucet.publicKey.toBase58());
    expect(built.signatures.map(({ publicKey }) => publicKey.toBase58())).toEqual([
      faucet.publicKey.toBase58(),
    ]);
    expect(built.verifySignatures()).toBe(true);
    const expected = rollupBalanceTransaction("create", accounts).instructions;
    expect(
      built.instructions.map(({ programId, keys, data }) => [
        programId.toBase58(),
        keysOf(keys),
        data,
      ]),
    ).toEqual(
      expected.map(({ programId, keys, data }) => [programId.toBase58(), keysOf(keys), data]),
    );
  });

  it("delegates a balance that exists on Solana, the faucet the only signer", async () => {
    const solana = solanaHolding(
      new Map([[BALANCE.toBase58(), anAccount(Keypair.generate().publicKey, Buffer.alloc(0))]]),
    );

    expect(await withdrawalsOn(solana.connection).makeWallet()).toEqual({ made: true });

    expect(solana.handed).toHaveLength(1);
    const built = Transaction.from(solana.handed[0]!);
    expect(built.signatures.map(({ publicKey }) => publicKey.toBase58())).toEqual([
      faucet.publicKey.toBase58(),
    ]);
    expect(built.verifySignatures()).toBe(true);
    expect(built.instructions.map(({ data }) => data)).toEqual([delegation.data]);
  });

  it("sends nothing and waits for the rollup to show a balance already delegated to it", async () => {
    const solana = solanaHolding(
      new Map([
        [BALANCE.toBase58(), anAccount(Keypair.generate().publicKey, Buffer.alloc(0))],
        [RECORD.toBase58(), delegatedTo(validator)],
      ]),
    );

    expect(await withdrawalsOn(solana.connection).makeWallet()).toEqual({
      waits: expect.stringContaining("delegated to the rollup"),
    });
    expect(solana.handed).toEqual([]);
  });

  it("refuses, sending nothing, a balance delegated to another rollup", async () => {
    const solana = solanaHolding(
      new Map([
        [BALANCE.toBase58(), anAccount(Keypair.generate().publicKey, Buffer.alloc(0))],
        [RECORD.toBase58(), delegatedTo(Keypair.generate().publicKey)],
      ]),
    );

    await expect(withdrawalsOn(solana.connection).makeWallet()).rejects.toThrow(
      "not to this rollup",
    );
    expect(solana.handed).toEqual([]);
  });

  it("asks Solana nothing and waits for a first deposit while the exchange's custody is sealed", async () => {
    exchange.tokens = [{ mint, custodyVisibility: "sealed" }];
    const solana = solanaHolding(new Map());

    expect(await withdrawalsOn(solana.connection).makeWallet()).toEqual({
      waits: expect.stringContaining("first deposit"),
    });
    expect(solana.asked).toEqual([]);
    expect(solana.handed).toEqual([]);
  });
});
