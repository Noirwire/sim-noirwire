import { type AccountInfo, PublicKey } from "@solana/web3.js";

const EPHEMERAL_TOKEN_PROGRAM = new PublicKey("SPLxh1LVZzEkX99H6rqYizhytLWPZVV296zyYDPagv2");
const DELEGATION_PROGRAM = new PublicKey("DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh");
/** Where a delegation record names the validator the account is delegated to. */
const DELEGATED_VALIDATOR_AT = 8;

/** The owner's balance of `mint` on Solana, which the rollup shows as its token account once delegated. */
export const ephemeralBalanceOf = (owner: PublicKey, mint: PublicKey): PublicKey =>
  PublicKey.findProgramAddressSync([owner.toBuffer(), mint.toBuffer()], EPHEMERAL_TOKEN_PROGRAM)[0];

export const delegationRecordOf = (account: PublicKey): PublicKey =>
  PublicKey.findProgramAddressSync(
    [Buffer.from("delegation"), account.toBuffer()],
    DELEGATION_PROGRAM,
  )[0];

/** The validator a delegation record names, or null while the account is not delegated. */
export const delegatedTo = (record: AccountInfo<Buffer> | null): PublicKey | null =>
  record && record.owner.equals(DELEGATION_PROGRAM) && record.lamports !== 0
    ? new PublicKey(record.data.subarray(DELEGATED_VALIDATOR_AT, DELEGATED_VALIDATOR_AT + 32))
    : null;
