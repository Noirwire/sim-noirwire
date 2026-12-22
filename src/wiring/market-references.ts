import type { PublicKey } from "@solana/web3.js";
import type { Clock } from "../engine/clock.js";
import type { MarketConfig } from "../engine/markets.js";
import { marketByPerpetualId } from "../markets/catalogue.js";
import {
  MagicblockPrice,
  MagicblockReference,
  type PriceAccountLink,
  marketFeed,
} from "../prices/magicblock-price.js";
import { MarketReferences, type ReferenceReader } from "../prices/reference-price.js";

/** The market whose price the reference sources give. */
export const REFERENCE_BASE_TOKEN = "SOL";

export interface MarketReferenceOptions {
  /** The link to one price account on the rollup. Without it only SOL can be covered. */
  link?: (address: PublicKey) => PriceAccountLink;
  /** The oldest MagicBlock price a market quotes from. */
  maxAgeMs: number;
  clock: Clock;
}

export interface WiredReferences {
  references: MarketReferences;
  /** The price followers to start with the bots' loops: one for each market other than SOL. */
  feeds: MagicblockPrice[];
}

/**
 * Each market's reference reader. SOL keeps `sol`, the reader the settings chose. Any other
 * perpetual is read from its own MagicBlock price account, named by the catalogue, with no
 * exchange median to fall back on: a feed that is down or old leaves it with no price and its
 * maker stands down. A perpetual the catalogue does not list, or one with no rollup to read from,
 * cannot be covered and stops the start.
 */
export const wireMarketReferences = (
  markets: readonly MarketConfig[],
  sol: ReferenceReader,
  options: MarketReferenceOptions,
): WiredReferences => {
  const readers = new Map<string, ReferenceReader>();
  const feeds: MagicblockPrice[] = [];
  for (const market of markets) {
    if (market.base === REFERENCE_BASE_TOKEN) {
      readers.set(market.id, sol);
      continue;
    }
    if (market.kind !== "perp") continue;
    const listed = marketByPerpetualId(market.id);
    if (!listed) {
      throw new Error(
        `HOUSE_MAKER_RISK_RULES cannot cover ${market.id}: no price feed is listed for it.`,
      );
    }
    const { link } = options;
    if (!link) {
      throw new Error(
        `HOUSE_MAKER_RISK_RULES cannot cover ${market.id}: its reference price is the rollup's ` +
          "own oracle, which needs ROLLUP_RPC_URL and ROLLUP_WS_URL.",
      );
    }
    const { address, expectation } = marketFeed(listed);
    const feed = new MagicblockPrice(address, () => link(address), options.clock, expectation);
    feeds.push(feed);
    readers.set(
      market.id,
      new MagicblockReference(feed, options.clock, { maxAgeMs: options.maxAgeMs }),
    );
  }
  return { references: new MarketReferences(readers), feeds };
};
