import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Keypair, PublicKey } from "@solana/web3.js";
import { type Config, isMainnet } from "../config/config.js";
import { servesAccountDesk } from "../config/role.js";
import { MAX_KEYS_PER_WALLET } from "../quests/deposit-checker.js";
import { connectionTo } from "../rollup/connections.js";
import { DepositSponsorDesk, solanaSponsorChain } from "../rollup/deposit-sponsor.js";
import { loadDeployment, secretKey } from "../rollup/settings.js";
import { FileSponsorLedger } from "../rollup/sponsor-ledger.js";

const KEY_SETTING = "DEPOSIT_SPONSOR_SECRET_KEY_FILE";
const LEDGER_FILE = "deposit-sponsor.json";
/** Solana's per-transaction maximum of compute units: a wallet may set any limit up to it. */
const SOLANA_MAX_COMPUTE_UNITS = 1_400_000;

/** The deposit sponsor's keypair, or null when no key file is set. Throws, naming the setting only, when the file is unusable. */
export const depositSponsorKey = (config: Config): Keypair | null => {
  const path = config.DEPOSIT_SPONSOR_SECRET_KEY_FILE;
  if (!path) return null;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new Error(`${KEY_SETTING} must be a readable keypair file`);
  }
  return secretKey(KEY_SETTING, text);
};

/**
 * The deposit sponsor's desk, or undefined while it is off (no key file) or this process does not
 * serve the account desk. The USDC it handles is Solana mainnet's, so it refuses to start on any
 * other network, and it reads, simulates and sends through SOLANA_RPC_URL. It delegates each
 * depositing wallet's own balance to the deployment's validator, so it refuses to start without one.
 */
export const depositSponsorDeskFor = (config: Config): DepositSponsorDesk | undefined => {
  if (!servesAccountDesk(config.SIM_ROLE)) return undefined;
  const key = depositSponsorKey(config);
  if (!key) return undefined;
  if (!isMainnet(config)) {
    throw new Error(`${KEY_SETTING} is set, but sponsored deposits are for NETWORK=mainnet only`);
  }
  if (!config.SOLANA_RPC_URL) throw new Error(`${KEY_SETTING} needs SOLANA_RPC_URL`);
  if (config.DEPOSIT_SPONSOR_MAX_KEYS_PER_OWNER > MAX_KEYS_PER_WALLET) {
    throw new Error(
      `DEPOSIT_SPONSOR_MAX_KEYS_PER_OWNER is ${config.DEPOSIT_SPONSOR_MAX_KEYS_PER_OWNER}, but the first deposit quest follows at most ${MAX_KEYS_PER_WALLET} keys of a wallet. Lower it to ${MAX_KEYS_PER_WALLET} or less.`,
    );
  }
  const { validator } = loadDeployment(config);
  if (!validator) {
    throw new Error(
      `${KEY_SETTING} needs the deployment's validator, to delegate each depositing wallet's own balance to the exchange's rollup`,
    );
  }
  return new DepositSponsorDesk({
    key,
    validator: new PublicKey(validator),
    limits: {
      feeAtoms: BigInt(config.DEPOSIT_SPONSOR_FEE_ATOMS),
      rentFeeAtoms: BigInt(config.DEPOSIT_SPONSOR_RENT_FEE_ATOMS),
      minAtoms: BigInt(config.DEPOSIT_SPONSOR_MIN_ATOMS),
      maxComputeUnits: SOLANA_MAX_COMPUTE_UNITS,
      maxPriorityLamports: config.DEPOSIT_SPONSOR_MAX_PRIORITY_LAMPORTS,
      minSponsorLamports: BigInt(config.DEPOSIT_SPONSOR_MIN_SOL_LAMPORTS),
      hourlyLamports: BigInt(config.DEPOSIT_SPONSOR_HOURLY_LAMPORTS),
      maxReturns: config.DEPOSIT_SPONSOR_MAX_RETURNS,
      maxKeysPerOwner: config.DEPOSIT_SPONSOR_MAX_KEYS_PER_OWNER,
    },
    ledger: new FileSponsorLedger(join(config.DATA_DIR, LEDGER_FILE)),
    chain: solanaSponsorChain(connectionTo(config.SOLANA_RPC_URL)),
  });
};
