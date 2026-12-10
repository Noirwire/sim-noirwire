import { Keypair, PublicKey } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { loadConfig, questSettings } from "../src/config/config.js";
import {
  DepositChecker,
  MAX_TRANSACTIONS_PER_KEY,
  MAX_TRANSACTIONS_PER_SWEEP,
} from "../src/quests/deposit-checker.js";
import { QuestState, keyRecordName } from "../src/quests/quest-state.js";
import type { DepositChain, SignatureQuery, SignatureRow } from "../src/rollup/deposit-chain.js";
import {
  type ChainTransaction,
  gaslessDepositBy,
  keyDepositAfter,
  shuttleOf,
  sponsoredFundBy,
} from "../src/rollup/deposit-reading.js";
import { USDC_MINT, usdcAccountOf } from "../src/rollup/deposit-sponsor.js";
import { tempFolder } from "./quest-helpers.js";
import {
  assemble,
  assertion,
  chainTransactionOf,
  createIdempotent,
  fundInstructions,
  newRig,
  transferChecked,
} from "./deposit-sponsor-helpers.js";

const MINT = USDC_MINT.toBase58();
const NINE_USDC = 9_000_000n;
const GASLESS_SPONSOR = Keypair.generate().publicKey.toBase58();
const EPHEMERAL_TOKEN_PROGRAM = "SPLxh1LVZzEkX99H6rqYizhytLWPZVV296zyYDPagv2";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const ASSOCIATED_TOKEN_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const SHUTTLE_ID = 4_000_000_001;
const FUND_SLOT = 100;
const LATER_SLOT = 200;

/** A FUND transaction as the chain reports it once it landed, in `FUND_SLOT`. */
const landed = (
  rig = newRig(),
  {
    amount = NINE_USDC,
    assertions = false,
    signers = [rig.sponsor, rig.owner],
    shape = "create" as "create" | "plain",
    slot = FUND_SLOT as number | undefined,
  } = {},
): ChainTransaction => {
  const instructions = fundInstructions(rig, { amount, shape });
  const withAssertions = assertions
    ? [assertion(usdcAccountOf(rig.owner.publicKey)), ...instructions]
    : instructions;
  return chainTransactionOf(assemble(withAssertions, rig.sponsor.publicKey, signers), slot);
};

/** A gasless deposit as the fee service builds it, signed by `signer` as owner. */
const gaslessDeposit = (
  signer: string,
  atoms: bigint,
  { sponsor = GASLESS_SPONSOR, shuttleOwner = signer, slot = LATER_SLOT } = {},
): ChainTransaction => {
  const data = Buffer.alloc(45);
  data[0] = 24;
  data.writeUInt32LE(SHUTTLE_ID, 1);
  data.writeBigUInt64LE(atoms, 5);
  const other = () => Keypair.generate().publicKey.toBase58();
  const account = usdcAccountOf(new PublicKey(signer)).toBase58();
  const shuttle = shuttleOf(new PublicKey(shuttleOwner), USDC_MINT, SHUTTLE_ID).toBase58();
  const accounts = [
    sponsor,
    other(),
    shuttle,
    other(),
    other(),
    signer,
    EPHEMERAL_TOKEN_PROGRAM,
    other(),
    other(),
    other(),
    other(),
    ASSOCIATED_TOKEN_PROGRAM,
    other(),
    account,
    MINT,
    TOKEN_PROGRAM,
    other(),
    account,
    other(),
  ];
  return {
    succeeded: true,
    feePayer: sponsor,
    slot,
    instructions: [{ programId: EPHEMERAL_TOKEN_PROGRAM, accounts, data }],
  };
};

describe("the FUND transaction the quest follows to a deposit key", () => {
  const sponsorOf = (rig: ReturnType<typeof newRig>) => rig.sponsor.publicKey.toBase58();
  const walletOf = (rig: ReturnType<typeof newRig>) => rig.owner.publicKey.toBase58();
  const keyOf = (rig: ReturnType<typeof newRig>) => rig.key.publicKey.toBase58();

  it("names the key, and the slot, of a landed FUND of nine USDC or more, paid by either party, with or without assertions", () => {
    const rig = newRig();
    const expected = { key: keyOf(rig), slot: FUND_SLOT };
    const found = (transaction: ChainTransaction) =>
      sponsoredFundBy(sponsorOf(rig), MINT, walletOf(rig), transaction);

    expect(found(landed(rig))).toEqual(expected);
    expect(found(landed(rig, { amount: 250_000_000n }))).toEqual(expected);
    expect(found(landed(rig, { assertions: true }))).toEqual(expected);
    expect(found(landed(rig, { shape: "plain" }))).toEqual(expected);
    expect(found(landed(rig, { shape: "plain", assertions: true }))).toEqual(expected);
  });

  it("names nothing for a transaction that does not say which slot it landed in", () => {
    const rig = newRig();

    const { slot: _slot, ...unplaced } = landed(rig);

    expect(sponsoredFundBy(sponsorOf(rig), MINT, walletOf(rig), unplaced)).toBeNull();
  });

  it("names no key the transaction was not signed by, so a wallet cannot borrow another wallet's key", () => {
    const rig = newRig();
    const [limit, price, , deposit, fee] = fundInstructions(rig);
    const unsigned = createIdempotent(rig.sponsor.publicKey, rig.key.publicKey, USDC_MINT, false);
    const unsignedByKey = chainTransactionOf(
      assemble([limit, price, unsigned, deposit, fee], rig.sponsor.publicKey, [
        rig.sponsor,
        rig.owner,
      ]),
      FUND_SLOT,
    );

    expect(sponsoredFundBy(sponsorOf(rig), MINT, walletOf(rig), unsignedByKey)).toBeNull();
    expect(sponsoredFundBy(sponsorOf(rig), MINT, walletOf(rig), landed(rig))).not.toBeNull();
  });

  it("names no key for a transfer into a token account the transaction names no wallet for", () => {
    const rig = newRig();
    const victim = Keypair.generate();
    const [limit, price, , , fee] = fundInstructions(rig);
    const intoVictim = chainTransactionOf(
      assemble(
        [
          limit,
          price,
          transferChecked(
            usdcAccountOf(rig.owner.publicKey),
            usdcAccountOf(victim.publicKey),
            rig.owner.publicKey,
            NINE_USDC,
          ),
          fee,
        ],
        rig.sponsor.publicKey,
        [rig.sponsor, rig.owner],
      ),
      FUND_SLOT,
    );

    expect(sponsoredFundBy(sponsorOf(rig), MINT, walletOf(rig), intoVictim)).toBeNull();
  });

  it("names no key when the account creation names another wallet than the one the USDC goes to", () => {
    const rig = newRig();
    const victim = Keypair.generate();
    const [limit, price, create, , fee] = fundInstructions(rig);
    const mismatched = chainTransactionOf(
      assemble(
        [
          limit,
          price,
          create,
          transferChecked(
            usdcAccountOf(rig.owner.publicKey),
            usdcAccountOf(victim.publicKey),
            rig.owner.publicKey,
            NINE_USDC,
          ),
          fee,
        ],
        rig.sponsor.publicKey,
        [rig.sponsor, rig.owner],
      ),
      FUND_SLOT,
    );

    expect(sponsoredFundBy(sponsorOf(rig), MINT, walletOf(rig), mismatched)).toBeNull();
  });

  it("refuses a deposit under nine USDC", () => {
    const rig = newRig();

    expect(
      sponsoredFundBy(sponsorOf(rig), MINT, walletOf(rig), landed(rig, { amount: 9_000_000n })),
    ).not.toBeNull();
    expect(
      sponsoredFundBy(sponsorOf(rig), MINT, walletOf(rig), landed(rig, { amount: 8_999_999n })),
    ).toBeNull();

    expect(
      sponsoredFundBy(sponsorOf(rig), MINT, walletOf(rig), landed(rig, { amount: NINE_USDC - 1n })),
    ).toBeNull();
  });

  it("refuses another sponsor's fee, a failed transaction, another wallet and another mint", () => {
    const rig = newRig();
    const stranger = Keypair.generate().publicKey.toBase58();

    expect(sponsoredFundBy(stranger, MINT, walletOf(rig), landed(rig))).toBeNull();
    expect(
      sponsoredFundBy(sponsorOf(rig), MINT, walletOf(rig), { ...landed(rig), succeeded: false }),
    ).toBeNull();
    expect(sponsoredFundBy(sponsorOf(rig), MINT, stranger, landed(rig))).toBeNull();
    expect(sponsoredFundBy(sponsorOf(rig), stranger, walletOf(rig), landed(rig))).toBeNull();
  });

  it("refuses a transfer someone else authorised", () => {
    const rig = newRig();
    const stranger = Keypair.generate();
    const [limit, price, create] = fundInstructions(rig);
    const authorisedByStranger = chainTransactionOf(
      assemble(
        [
          limit,
          price,
          create,
          transferChecked(
            usdcAccountOf(rig.owner.publicKey),
            usdcAccountOf(rig.key.publicKey),
            stranger.publicKey,
            NINE_USDC,
          ),
        ],
        rig.sponsor.publicKey,
        [rig.sponsor, stranger],
      ),
      FUND_SLOT,
    );

    expect(sponsoredFundBy(sponsorOf(rig), MINT, walletOf(rig), authorisedByStranger)).toBeNull();
  });
});

interface Row extends SignatureRow {
  transaction: ChainTransaction;
}

class FakeChain implements DepositChain {
  readonly rows = new Map<string, Row[]>();
  readonly fetched: string[] = [];
  private readonly bySignature = new Map<string, ChainTransaction>();
  private next = 1;

  add(address: string, transaction: ChainTransaction): void {
    const signature = `sig-${this.next++}`;
    const row = { signature, failed: !transaction.succeeded, transaction };
    this.rows.set(address, [row, ...(this.rows.get(address) ?? [])]);
    this.bySignature.set(signature, transaction);
  }

  async signaturesOf(address: string, query: SignatureQuery): Promise<SignatureRow[]> {
    const all = this.rows.get(address) ?? [];
    const start = query.before ? all.findIndex((r) => r.signature === query.before) + 1 : 0;
    const stop = query.until ? all.findIndex((r) => r.signature === query.until) : all.length;
    return all
      .slice(start, stop === -1 ? all.length : stop)
      .slice(0, query.limit)
      .map(({ signature, failed }) => ({ signature, failed }));
  }

  async transaction(signature: string): Promise<ChainTransaction | null> {
    this.fetched.push(signature);
    return this.bySignature.get(signature) ?? null;
  }
}

const checkerRig = () => {
  const rig = newRig();
  const chain = new FakeChain();
  const state = new QuestState(tempFolder());
  const own = rig.sponsor.publicKey.toBase58();
  const checker = new DepositChecker({
    chain,
    state,
    onError: () => {},
    qualifies: (wallet, transaction) =>
      gaslessDepositBy(GASLESS_SPONSOR, MINT, wallet, transaction),
    lead: (wallet, transaction) => sponsoredFundBy(own, MINT, wallet, transaction),
    keyQualifies: (key, transaction, afterSlot) =>
      keyDepositAfter(GASLESS_SPONSOR, MINT, key, transaction, afterSlot),
  });
  const wallet = rig.owner.publicKey.toBase58();
  const key = rig.key.publicKey.toBase58();
  return { rig, chain, state, checker, wallet, key, own };
};

describe("the first deposit quest through this service's own deposit sponsor", () => {
  it("is not earned by the FUND transaction alone, and remembers the key and the slot", async () => {
    const { rig, chain, state, checker, wallet, key } = checkerRig();
    const fund = landed(rig);
    chain.add(wallet, fund);
    chain.add(key, fund);

    expect(await checker.check([wallet])).toEqual([]);
    expect(state.deposit(wallet)?.leads).toEqual([{ key, slot: FUND_SLOT }]);
    expect(state.depositedWallets()).toEqual([]);
  });

  it("is earned once the key has made a gasless deposit of nine USDC or more after the FUND", async () => {
    const { rig, chain, state, checker, wallet, key } = checkerRig();
    chain.add(wallet, landed(rig));
    expect(await checker.check([wallet])).toEqual([]);

    chain.add(key, gaslessDeposit(key, NINE_USDC));

    expect(await checker.check([wallet])).toEqual([wallet]);
    expect(state.depositedWallets()).toEqual([wallet]);
  });

  it("is earned when the key's deposit came before the wallet was first looked at", async () => {
    const { rig, chain, checker, wallet, key } = checkerRig();
    chain.add(key, gaslessDeposit(key, NINE_USDC));
    chain.add(wallet, landed(rig));

    expect(await checker.check([wallet])).toEqual([wallet]);
  });

  it("is earned through a FUND transaction the wallet paid the account for", async () => {
    const { rig, chain, checker, wallet, key } = checkerRig();
    chain.add(wallet, landed(rig, { shape: "plain" }));
    expect(await checker.check([wallet])).toEqual([]);

    chain.add(key, gaslessDeposit(key, NINE_USDC));

    expect(await checker.check([wallet])).toEqual([wallet]);
  });

  it("is not earned by a deposit the key made before the FUND, or in the same slot", async () => {
    const { rig, chain, checker, wallet, key } = checkerRig();
    chain.add(wallet, landed(rig));
    chain.add(key, gaslessDeposit(key, NINE_USDC, { slot: FUND_SLOT - 1 }));
    chain.add(key, gaslessDeposit(key, NINE_USDC, { slot: FUND_SLOT }));

    expect(await checker.check([wallet])).toEqual([]);
  });

  it("is earned by a deposit in the slot after the FUND", async () => {
    const { rig, chain, checker, wallet, key } = checkerRig();
    chain.add(wallet, landed(rig));
    chain.add(key, gaslessDeposit(key, NINE_USDC, { slot: FUND_SLOT + 1 }));

    expect(await checker.check([wallet])).toEqual([wallet]);
  });

  it("reads a key's earlier traffic again when an older FUND of it turns up", async () => {
    const { rig, chain, checker, wallet, key } = checkerRig();
    const older = landed(rig, { slot: 50 });
    chain.add(wallet, older);
    chain.add(wallet, landed(rig, { slot: FUND_SLOT }));
    chain.add(key, gaslessDeposit(key, NINE_USDC, { slot: 70 }));
    chain.add(key, gaslessDeposit(key, 1n, { slot: 150 }));

    for (let sweep = 0; sweep < 3; sweep += 1) await checker.check([wallet]);

    expect(await checker.check([wallet])).toEqual([wallet]);
  });

  it("is not earned by a key deposit under nine USDC, of another owner's shuttle, by another sponsor, or failed", async () => {
    const { rig, chain, state, checker, wallet, key } = checkerRig();
    chain.add(wallet, landed(rig));
    chain.add(key, gaslessDeposit(key, NINE_USDC - 1n));
    chain.add(key, gaslessDeposit(key, NINE_USDC, { shuttleOwner: wallet }));
    chain.add(
      key,
      gaslessDeposit(key, NINE_USDC, { sponsor: Keypair.generate().publicKey.toBase58() }),
    );
    chain.add(key, { ...gaslessDeposit(key, NINE_USDC), succeeded: false });

    expect(await checker.check([wallet])).toEqual([]);
    expect(state.deposit(keyRecordName(key))?.deposited).toBe(false);
  });

  it("does not credit a wallet with the gasless deposit of a key it only sent USDC to", async () => {
    const { rig, chain, state, checker, wallet } = checkerRig();
    const victim = Keypair.generate().publicKey.toBase58();
    const [limit, price, , , fee] = fundInstructions(rig);
    chain.add(
      wallet,
      chainTransactionOf(
        assemble(
          [
            limit,
            price,
            transferChecked(
              usdcAccountOf(rig.owner.publicKey),
              usdcAccountOf(new PublicKey(victim)),
              rig.owner.publicKey,
              NINE_USDC,
            ),
            fee,
          ],
          rig.sponsor.publicKey,
          [rig.sponsor, rig.owner],
        ),
        FUND_SLOT,
      ),
    );
    chain.add(victim, gaslessDeposit(victim, NINE_USDC));

    expect(await checker.check([wallet])).toEqual([]);
    expect(state.deposit(wallet)?.leads).toBeUndefined();
  });

  it("still counts a plain gasless deposit by the wallet itself", async () => {
    const { chain, checker, wallet } = checkerRig();
    chain.add(wallet, gaslessDeposit(wallet, NINE_USDC));

    expect(await checker.check([wallet])).toEqual([wallet]);
  });

  it("does not let a busy key stall the sweep, and finds the deposit over later sweeps", async () => {
    const { rig, chain, checker, wallet, key } = checkerRig();
    chain.add(key, gaslessDeposit(key, NINE_USDC));
    for (let i = 0; i < 2 * MAX_TRANSACTIONS_PER_KEY; i += 1) {
      chain.add(key, gaslessDeposit(key, 1n));
    }
    chain.add(wallet, landed(rig));
    const other = newRig();
    const otherWallet = other.owner.publicKey.toBase58();
    chain.add(otherWallet, gaslessDeposit(otherWallet, NINE_USDC));

    const first = await checker.check([wallet, otherWallet]);
    expect(first).toEqual([otherWallet]);
    expect(chain.fetched.length).toBeLessThanOrEqual(1 + MAX_TRANSACTIONS_PER_KEY + 1);

    let found: string[] = [];
    for (let sweep = 0; sweep < 8 && found.length === 0; sweep += 1) {
      found = await checker.check([wallet]);
    }
    expect(found).toEqual([wallet]);
  });

  it("does not let a wallet with a long history use the whole sweep and leave a known key unread", async () => {
    const { rig, chain, checker, wallet, key } = checkerRig();
    chain.add(wallet, landed(rig));
    expect(await checker.check([wallet])).toEqual([]);
    chain.add(key, gaslessDeposit(key, NINE_USDC));
    const busy = newRig().owner.publicKey.toBase58();
    const junk = gaslessDeposit(busy, 1n);
    for (let i = 0; i < 150; i += 1) chain.add(busy, junk);

    expect(await checker.check([busy, wallet])).toEqual([wallet]);
  });

  it("does not let one key use the whole reserve and leave the next key of the wallet unread", async () => {
    const { rig, chain, checker, wallet, key } = checkerRig();
    const second = Keypair.generate();
    chain.add(wallet, landed({ ...rig, key: second }));
    chain.add(wallet, landed(rig));
    const keyJunk = gaslessDeposit(key, 1n);
    for (let i = 0; i < 40; i += 1) chain.add(key, keyJunk);
    const secondKey = second.publicKey.toBase58();
    chain.add(secondKey, gaslessDeposit(secondKey, NINE_USDC));
    const busy = newRig().owner.publicKey.toBase58();
    const busyJunk = gaslessDeposit(busy, 1n);
    for (let i = 0; i < 400; i += 1) chain.add(busy, busyJunk);
    await checker.check([wallet, busy]);

    expect(await checker.check([wallet, busy])).toEqual([wallet]);
  });

  it("reaches every known key in turn, however many there are", async () => {
    const { rig, chain, checker } = checkerRig();
    const wallets: string[] = [];
    for (let i = 0; i < 19; i += 1) {
      const each = { ...newRig(), sponsor: rig.sponsor };
      const walletAddress = each.owner.publicKey.toBase58();
      const key = each.key.publicKey.toBase58();
      wallets.push(walletAddress);
      chain.add(walletAddress, landed(each));
      const junk = gaslessDeposit(key, 1n);
      for (let n = 0; n < 200; n += 1) chain.add(key, junk);
      if (i === 18) chain.add(key, gaslessDeposit(key, NINE_USDC));
    }
    const busy = newRig().owner.publicKey.toBase58();
    const busyJunk = gaslessDeposit(busy, 1n);
    for (let i = 0; i < 1_000; i += 1) chain.add(busy, busyJunk);
    const everyone = [...wallets, busy];

    let found: string[] = [];
    for (let sweep = 0; sweep < 10 && found.length === 0; sweep += 1) {
      found = await checker.check(everyone);
    }

    expect(found).toEqual([wallets[18]]);
  });

  it("gives the wallets the whole sweep while no key is waiting", async () => {
    const { chain, checker } = checkerRig();
    const busy = newRig().owner.publicKey.toBase58();
    const junk = gaslessDeposit(busy, 1n);
    for (let i = 0; i < 150; i += 1) chain.add(busy, junk);

    await checker.check([busy]);

    expect(chain.fetched.length).toBe(MAX_TRANSACTIONS_PER_SWEEP);
  });

  it("follows no more than three keys of one wallet", async () => {
    const { rig, chain, state, checker, wallet } = checkerRig();
    for (let i = 0; i < 4; i += 1) {
      chain.add(wallet, landed({ ...rig, key: Keypair.generate() }));
    }

    await checker.check([wallet]);

    expect(state.deposit(wallet)?.leads).toHaveLength(3);
  });
});

describe("the quest settings", () => {
  const base: Record<string, string> = {
    MAGICBLOCK_QUESTS_API_KEY: "key",
    QUEST_GET_STARTED_ID: "1",
    QUEST_THREE_DAYS_ID: "2",
    QUEST_STREAK_ID: "3",
    QUEST_FIRST_DEPOSIT_ID: "4",
  };
  const settingsFor = (env: Record<string, string>) =>
    questSettings(loadConfig(env as NodeJS.ProcessEnv));

  it("keep the first deposit quest off with the key file alone: the gasless sponsor is needed too", () => {
    const settings = settingsFor({ ...base, DEPOSIT_SPONSOR_SECRET_KEY_FILE: "/run/sponsor.json" });

    expect(settings?.questIds.firstDeposit).toBeUndefined();
  });

  it("turn it on with the gasless sponsor, whether or not the key file is set", () => {
    const sponsor = Keypair.generate().publicKey.toBase58();

    expect(settingsFor({ ...base, QUEST_DEPOSIT_SPONSOR: sponsor })?.questIds.firstDeposit).toBe(
      "4",
    );
    expect(
      settingsFor({
        ...base,
        QUEST_DEPOSIT_SPONSOR: sponsor,
        DEPOSIT_SPONSOR_SECRET_KEY_FILE: "/run/sponsor.json",
      })?.depositSponsor,
    ).toBe(sponsor);
  });
});
