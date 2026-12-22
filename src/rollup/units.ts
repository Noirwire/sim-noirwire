import { SCALE, SCALE_DECIMALS } from "../engine/money.js";

/**
 * Converts between this service's numbers (a price per whole base unit and a
 * size in base units, both scaled by 1e6) and the program's (a price in
 * quote atoms per lot and a size in lots). Invariant: the quote token has six
 * decimals on both sides, so a quote amount is the same number on both.
 *
 * A lot finer than six decimals of a unit (more than 1e6 lots to the unit) has no exact size in
 * this service's scale: `toSimSize` rounds it down to the nearest scaled size, and `toChainSize`
 * accepts only a scaled size that is a whole number of lots.
 */
export interface MarketUnits {
  lotsPerUnit: bigint;
}

export const marketUnits = (baseLot: bigint, baseDecimals: number): MarketUnits => {
  const atomsPerUnit = 10n ** BigInt(baseDecimals);
  if (baseLot <= 0n || atomsPerUnit % baseLot !== 0n) {
    throw new Error(`a lot of ${baseLot} base atoms does not divide one base unit`);
  }
  return { lotsPerUnit: atomsPerUnit / baseLot };
};

export const toSimPrice = (units: MarketUnits, chainPrice: bigint): bigint =>
  chainPrice * units.lotsPerUnit;

/** Rounded down to a whole scaled size where the lot is finer than six decimals; exact otherwise. */
export const toSimSize = (units: MarketUnits, lots: bigint): bigint =>
  (lots * SCALE) / units.lotsPerUnit;

/** Null when the price is not a whole number of quote atoms per lot. */
export const toChainPrice = (units: MarketUnits, simPrice: bigint): bigint | null =>
  simPrice % units.lotsPerUnit === 0n ? simPrice / units.lotsPerUnit : null;

/** Null when the size is not a whole number of lots. */
export const toChainSize = (units: MarketUnits, simSize: bigint): bigint | null => {
  const scaledLots = simSize * units.lotsPerUnit;
  return scaledLots % SCALE === 0n ? scaledLots / SCALE : null;
};

export const toSimAmount = (atoms: bigint, decimals: number): bigint =>
  decimals >= SCALE_DECIMALS
    ? atoms / 10n ** BigInt(decimals - SCALE_DECIMALS)
    : atoms * 10n ** BigInt(SCALE_DECIMALS - decimals);

export const toChainAmount = (simAmount: bigint, decimals: number): bigint =>
  decimals >= SCALE_DECIMALS
    ? simAmount * 10n ** BigInt(decimals - SCALE_DECIMALS)
    : simAmount / 10n ** BigInt(SCALE_DECIMALS - decimals);
