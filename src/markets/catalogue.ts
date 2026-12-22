export type AssetClass = "crypto" | "stock" | "index" | "metal";

/** When the oracle publishes a live price for a market; `sessions.ts` turns it into open and closed times. */
export type SessionKind = "always-open" | "us-equity" | "metals";

export interface Market {
  readonly id: number;
  readonly symbol: string;
  readonly name: string;
  readonly assetClass: AssetClass;
  /** The oracle's price account for the market, as base58. It lives inside the rollup only. */
  readonly feedAddress: string;
  /** The number of decimals the price account stores, positive: 8 for 10^-8. */
  readonly priceExponent: number;
  readonly session: SessionKind;
}

const market = (entry: Market): Market => Object.freeze(entry);

export const MARKET_CATALOGUE: readonly Market[] = Object.freeze([
  market({
    id: 0,
    symbol: "SOL",
    name: "Solana",
    assetClass: "crypto",
    feedAddress: "ENYwebBThHzmzwPLAQvCucUTsjyfBSZdD9ViXksS4jPu",
    priceExponent: 8,
    session: "always-open",
  }),
  market({
    id: 1,
    symbol: "BTC",
    name: "Bitcoin",
    assetClass: "crypto",
    feedAddress: "71wtTRDY8Gxgw56bXFt2oc6qeAbTxzStdNiC425Z51sr",
    priceExponent: 8,
    session: "always-open",
  }),
  market({
    id: 2,
    symbol: "ETH",
    name: "Ether",
    assetClass: "crypto",
    feedAddress: "5vaYr1hpv8yrSpu8w3K95x22byYxUJCCNCSYJtqVWPvG",
    priceExponent: 8,
    session: "always-open",
  }),
  market({
    id: 3,
    symbol: "HYPE",
    name: "Hyperliquid",
    assetClass: "crypto",
    feedAddress: "CxEkVoCUwSAprvAhdWRPH63JeioQVNDtyZYEMRXuLu6x",
    priceExponent: 8,
    session: "always-open",
  }),
  market({
    id: 4,
    symbol: "XRP",
    name: "XRP",
    assetClass: "crypto",
    feedAddress: "6ghNHfjf5YP1aKtpAfdHK1KrtKEm5Ww6SaDffDTxf5xX",
    priceExponent: 8,
    session: "always-open",
  }),
  market({
    id: 5,
    symbol: "DOGE",
    name: "Dogecoin",
    assetClass: "crypto",
    feedAddress: "Gi5NTTpv9bzBQTgjKyqczJPtSbH1ojebLFgRrP3JKZYZ",
    priceExponent: 8,
    session: "always-open",
  }),
  market({
    id: 6,
    symbol: "NVDA",
    name: "NVIDIA",
    assetClass: "stock",
    feedAddress: "3AD13yFytFWiLQbcGsnEXDeWZ9GZezSx6Y3NqZRoJMaC",
    priceExponent: 5,
    session: "us-equity",
  }),
  market({
    id: 7,
    symbol: "TSLA",
    name: "Tesla",
    assetClass: "stock",
    feedAddress: "8L7ccCxTBZaLsMMdhAod5fFnpdEWGSDPW4y1td7y3y8N",
    priceExponent: 5,
    session: "us-equity",
  }),
  market({
    id: 8,
    symbol: "AAPL",
    name: "Apple",
    assetClass: "stock",
    feedAddress: "B3P5AnSryJKeMk3FZcXsmpKVqoNmGYQE1rfE5KaoZNt1",
    priceExponent: 5,
    session: "us-equity",
  }),
  market({
    id: 9,
    symbol: "GME",
    name: "GameStop",
    assetClass: "stock",
    feedAddress: "BjxWySYsKPbDfsNxLRPocTEB55RRPbAuWqMqUJHVgqpE",
    priceExponent: 5,
    session: "us-equity",
  }),
  market({
    id: 10,
    symbol: "SPYx",
    name: "S&P 500 token",
    assetClass: "index",
    feedAddress: "CWMAJWFKWt3ftkmvFNdmEDsaQeSc2TTKtkVAUgMHNdTo",
    priceExponent: 8,
    session: "always-open",
  }),
  market({
    id: 11,
    symbol: "XAU",
    name: "Gold",
    assetClass: "metal",
    feedAddress: "9Eko45pM9kMQpz9N5d6Rcki8FMKUeyFb1tWhvixhBHBn",
    priceExponent: 3,
    session: "metals",
  }),
  market({
    id: 12,
    symbol: "XAG",
    name: "Silver",
    assetClass: "metal",
    feedAddress: "EB7efVhxL25Jthxf6jJyzFdbJnRvsvJ2CurdRxyGucmS",
    priceExponent: 5,
    session: "metals",
  }),
]);

export const marketById = (id: number): Market | undefined =>
  MARKET_CATALOGUE.find((entry) => entry.id === id);

export const marketBySymbol = (symbol: string): Market | undefined =>
  MARKET_CATALOGUE.find((entry) => entry.symbol === symbol);
