import { z } from "zod";
import type { Config } from "../config/config.js";
import type { MarketId } from "../engine/types.js";
import { enabledMarkets } from "../markets/enabled-markets.js";

/** The id of one of the markets this process runs. */
export const marketId = (config: Pick<Config, "ENABLED_MARKETS">) =>
  z.enum(enabledMarkets(config).map((market) => market.id) as [MarketId, ...MarketId[]]);

export const base58Address = z
  .string()
  .min(32)
  .max(44)
  .regex(/^[1-9A-HJ-NP-Za-km-z]+$/, "must look like a base58 address");
