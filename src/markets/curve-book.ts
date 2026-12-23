import type { Clock } from "../engine/clock.js";
import type { MarketId } from "../engine/types.js";
import {
  CURVE_MAX_AGE_MS,
  type CurveInput,
  type CurveLevel,
  type PriceCurve,
  buildCurve,
} from "./price-curve.js";

/** What the maker reports about one market after a tick. */
export type CurveState = Pick<CurveInput, "referencePrice" | "resting" | "headroom" | "reason"> & {
  /** The market's tick; a reference that moves by less than one is not worth a new curve. Defaults to 1. */
  tickSize?: bigint;
};

/** The soonest a curve is published again only because the reference price moved. */
export const CURVE_REFERENCE_REPUBLISH_MS = 1_000;

interface Held {
  curve: PriceCurve;
  /** When the maker last reported the same levels again. */
  confirmedAtMs: number;
  /** When this curve was published. */
  publishedAtMs: number;
}

const sameLevels = (a: CurveLevel[], b: CurveLevel[]): boolean =>
  a.length === b.length &&
  a.every((level, at) => level.price === b[at].price && level.size === b[at].size);

const referenceMoved = (before: bigint | null, after: bigint | null, tick: bigint): boolean => {
  if (before === null || after === null) return before !== after;
  const gap = after > before ? after - before : before - after;
  return gap >= tick;
};

/**
 * The latest curve of each market. A report that changes the levels or the reason makes a new
 * curve with the next sequence number and is announced. So does one whose reference price is at
 * least a tick away from the published one, but at most once a second; the levels are then the
 * same orders and only the reference is current. Any other report only confirms the curve is
 * still true, which is what keeps it from going stale.
 */
export class CurveBook {
  private readonly held = new Map<MarketId, Held>();

  constructor(
    private readonly clock: Clock,
    private readonly onPublish: (curve: PriceCurve) => void,
  ) {}

  report(market: MarketId, state: CurveState): void {
    const now = this.clock.nowMs();
    const before = this.held.get(market);
    const { tickSize, ...input } = state;
    const next = buildCurve({
      market,
      sequence: (before?.curve.sequence ?? 0) + 1,
      asOfMs: now,
      ...input,
    });
    if (
      before &&
      before.curve.reason === next.reason &&
      sameLevels(before.curve.bids, next.bids) &&
      sameLevels(before.curve.asks, next.asks)
    ) {
      before.confirmedAtMs = now;
      const moved = referenceMoved(
        before.curve.referencePrice,
        next.referencePrice,
        tickSize ?? 1n,
      );
      if (!moved || now - before.publishedAtMs < CURVE_REFERENCE_REPUBLISH_MS) return;
    }
    this.held.set(market, { curve: next, confirmedAtMs: now, publishedAtMs: now });
    this.onPublish(next);
  }

  /** The latest curve and whether it is too old to be current, or null before the first report. */
  current(market: MarketId): { curve: PriceCurve; stale: boolean } | null {
    const held = this.held.get(market);
    if (!held) return null;
    return { curve: held.curve, stale: this.clock.nowMs() - held.confirmedAtMs > CURVE_MAX_AGE_MS };
  }
}
