import type { MarketId, TraderKey } from "../engine/types.js";

const BOT_PREFIX = "bot:";

export const makerTraderKey = (market: MarketId): TraderKey => `${BOT_PREFIX}maker:${market}`;

/** The one seat the perpetual makers trade from when they share a margin budget. */
export const houseSeatTraderKey: TraderKey = `${BOT_PREFIX}maker`;

export const takerTraderKey = (index: number): TraderKey => `${BOT_PREFIX}taker:${index}`;

export const liquidatorTraderKey: TraderKey = `${BOT_PREFIX}liquidator`;

export const exitTraderKey = (index: number): TraderKey => `${BOT_PREFIX}exits:${index}`;

export const isolatedTraderKey = (index: number): TraderKey => `${BOT_PREFIX}isolated:${index}`;

export const withdrawerKey = (index: number): TraderKey => `${BOT_PREFIX}withdrawer:${index}`;

export const vaultDepositorKey = (index: number): TraderKey => `${BOT_PREFIX}vault:${index}`;

export const isBotTrader = (trader: TraderKey): boolean => trader.startsWith(BOT_PREFIX);
