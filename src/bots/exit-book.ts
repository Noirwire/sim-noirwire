/**
 * The take profits and stop losses a trader expects its position to carry, checked against what
 * the program lists. Plain values in the program's units: a price in quote atoms per lot, a size
 * in lots, and a handle as the program gives it.
 */
import { absBigInt } from "../engine/money.js";

/** The most exits one position may carry. */
export const EXIT_LIMIT = 8;

const BPS_PER_WHOLE = 10_000;

export type ExitKind = "takeProfit" | "stopLoss";

/** One exit to set: a share of what the order that carries it opens, a size set on its own, or the whole position. */
export interface ExitOrder {
  kind: ExitKind;
  whole: boolean;
  /** Carried by an order: the share of what it opens, in basis points. */
  shareBps?: number;
  /** Set on its own: the lots it closes. */
  lots?: number;
  trigger: bigint;
}

/** What became of one exit an order carried: its handle, none when it got no record, and the program's refusal if it gave one. */
export interface ExitSet {
  handle: bigint | null;
  refused?: string;
}

/** The handle an exit took when it was replaced, or the program's refusal. */
export type ExitReplaced = { handle: bigint } | { refused: string };

/** An exit as the trader set it. */
export interface HeldExit {
  handle: bigint;
  kind: ExitKind;
  trigger: bigint;
}

/** An exit as the program lists it. */
export interface ListedExit extends HeldExit {
  /** Of what the order that carried it opened; 0 for an exit set on its own. */
  shareBps: number;
  whole: boolean;
  /** The order that carried it is done, so what it opened is final. */
  parentDone: boolean;
  /** The size of an exit set on its own. */
  lots: number;
  executed: number;
  /** What the order that carried it has opened so far. */
  cum: number;
}

export interface ExitListing {
  exits: ListedExit[];
  /** The position the exits are on, in lots: negative for a short. */
  position: bigint;
}

export type InvariantFailure =
  | { kind: "missing" | "extra" | "firedStillListed"; handle: bigint }
  | { kind: "overLimit"; listed: number };

interface ExitCheck {
  failures: InvariantFailure[];
  /** How many of the exits the trader held fired since the last listing, as the position shows it. */
  fired: number;
}

const heldOf = ({ handle, kind, trigger }: HeldExit): HeldExit => ({ handle, kind, trigger });

/** Whether `now` is `before` made smaller without anything added or turned around: what a fire does. */
const shrankFrom = (before: bigint, now: bigint): boolean =>
  absBigInt(now) < absBigInt(before) && (now === 0n || now < 0n === before < 0n);

/** Whether the mark has reached the exit's trigger, on a long when `long`, else on a short. */
const crossed = (exit: HeldExit, mark: bigint, long: boolean): boolean =>
  (exit.kind === "takeProfit") === long ? mark >= exit.trigger : mark <= exit.trigger;

/** The lots an exit may close in all: its share of what the order that carried it opened, or the size it was set with. */
export const entitledLots = (exit: ListedExit): number =>
  exit.shareBps > 0 ? Math.floor((exit.cum * exit.shareBps) / BPS_PER_WHOLE) : exit.lots;

/** An exit that has closed all it may, and so should have been released: never one of the whole position. */
const spent = (exit: ListedExit): boolean => {
  if (exit.whole || (exit.shareBps > 0 && !exit.parentDone)) return false;
  const entitled = entitledLots(exit);
  return entitled > 0 && exit.executed >= entitled;
};

export class ExitBook {
  private held = new Map<bigint, HeldExit>();
  private expectedPosition = 0n;
  /** Handles a failure was already named for: each is named once while it stays listed. */
  private named = new Set<bigint>();

  get expected(): HeldExit[] {
    return [...this.held.values()];
  }

  /** The position the trader expects, absent any fire. */
  get position(): bigint {
    return this.expectedPosition;
  }

  /** The exits an order set on the position. */
  set(exits: HeldExit[]): void {
    for (const exit of exits) this.held.set(exit.handle, heldOf(exit));
  }

  /** One of the trader's own fills, `lots` signed: negative sold. */
  moved(lots: bigint): void {
    this.expectedPosition += lots;
  }

  replaced(handle: bigint, next: HeldExit): void {
    this.held.delete(handle);
    this.held.set(next.handle, heldOf(next));
  }

  cancelled(handle: bigint): void {
    this.held.delete(handle);
  }

  cancelledAll(): void {
    this.held.clear();
  }

  /** Takes `listing` as the truth with nothing checked: after a call whose outcome the program did not tell. */
  adopt(listing: ExitListing): void {
    this.held = new Map(listing.exits.map((exit) => [exit.handle, heldOf(exit)]));
    this.expectedPosition = listing.position;
    this.named = new Set([...this.named].filter((handle) => this.held.has(handle)));
  }

  /**
   * Checks `listing` against what the trader expects, then takes it as the truth. An exit that
   * left while the position shrank by itself fired; one that left otherwise is missing, unless the
   * position is closed, which releases every exit. With the position closed by itself, the exits
   * the mark has crossed fired, and at least one did.
   */
  check(listing: ExitListing, mark: bigint): ExitCheck {
    const failures: InvariantFailure[] = [];
    if (listing.exits.length > EXIT_LIMIT) {
      failures.push({ kind: "overLimit", listed: listing.exits.length });
    }
    const flat = listing.position === 0n;
    for (const exit of listing.exits) {
      if (this.named.has(exit.handle)) continue;
      const kind = !this.held.has(exit.handle)
        ? "extra"
        : flat || spent(exit)
          ? "firedStillListed"
          : null;
      if (kind) {
        failures.push({ kind, handle: exit.handle });
        this.named.add(exit.handle);
      }
    }
    const listedHandles = new Set(listing.exits.map((exit) => exit.handle));
    const gone = this.expected.filter((exit) => !listedHandles.has(exit.handle));
    const byItself = shrankFrom(this.expectedPosition, listing.position);
    let fired = 0;
    if (byItself && flat) {
      const long = this.expectedPosition > 0n;
      const reached = gone.filter((exit) => crossed(exit, mark, long)).length;
      fired = Math.min(gone.length, Math.max(1, reached));
    } else if (byItself) {
      fired = gone.length;
    } else if (!flat) {
      for (const exit of gone) failures.push({ kind: "missing", handle: exit.handle });
    }
    this.adopt(listing);
    return { failures, fired };
  }
}
