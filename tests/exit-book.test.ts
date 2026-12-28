import { describe, expect, it } from "vitest";
import { EXIT_LIMIT, ExitBook, type HeldExit, type ListedExit } from "../src/bots/exit-book.js";

const MARK = 10_000n;

const held = (handle: bigint, kind: HeldExit["kind"], trigger: bigint): HeldExit => ({
  handle,
  kind,
  trigger,
});

/** An exit as a listing shows it: one an order carried, a share of what it opened, not spent. */
const listed = (exit: HeldExit, fields: Partial<ListedExit> = {}): ListedExit => ({
  ...exit,
  shareBps: 2_500,
  whole: false,
  parentDone: true,
  lots: 0,
  executed: 0,
  cum: 100,
  ...fields,
});

const takeProfit = held(1n, "takeProfit", 10_300n);
const stopLoss = held(2n, "stopLoss", 9_000n);
const nearTakeProfit = held(3n, "takeProfit", 10_020n);

/** A long of 100 lots carrying the three exits above. */
const longWithExits = (): ExitBook => {
  const book = new ExitBook();
  book.moved(100n);
  book.set([takeProfit, stopLoss, nearTakeProfit]);
  return book;
};

const allListed = [listed(takeProfit), listed(stopLoss), listed(nearTakeProfit)];

describe("the exits a trader expects", () => {
  it("passes a listing that shows exactly the exits it set, on the position it holds", () => {
    const book = longWithExits();

    const check = book.check({ exits: allListed, position: 100n }, MARK);

    expect(check).toEqual({ failures: [], fired: 0 });
    expect(book.expected.map((exit) => exit.handle)).toEqual([1n, 2n, 3n]);
  });

  it("follows its own edits: a replaced exit under its new handle, a cancelled one gone", () => {
    const book = longWithExits();
    const moved = held(9n, "takeProfit", 10_500n);
    book.replaced(takeProfit.handle, moved);
    book.cancelled(stopLoss.handle);

    const check = book.check(
      { exits: [listed(moved, { shareBps: 0, lots: 25 }), listed(nearTakeProfit)], position: 100n },
      MARK,
    );

    expect(check.failures).toEqual([]);
    expect(book.expected.map((exit) => exit.handle).sort()).toEqual([3n, 9n]);
  });

  it("expects nothing once every exit was taken back", () => {
    const book = longWithExits();
    book.cancelledAll();

    expect(book.check({ exits: [], position: 100n }, MARK)).toEqual({ failures: [], fired: 0 });
  });

  it("counts an exit that left as the position shrank by itself as fired", () => {
    const book = longWithExits();

    const check = book.check(
      { exits: [listed(takeProfit), listed(stopLoss)], position: 75n },
      10_030n,
    );

    expect(check).toEqual({ failures: [], fired: 1 });
  });

  it("counts the exits the mark crossed as fired when the position closed by itself, and none as missing", () => {
    const book = longWithExits();

    const check = book.check({ exits: [], position: 0n }, 10_350n);

    expect(check).toEqual({ failures: [], fired: 2 });
  });

  it("counts one fire when the position closed by itself and the mark has since moved back", () => {
    const book = longWithExits();

    expect(book.check({ exits: [], position: 0n }, MARK).fired).toBe(1);
  });

  it("does not count the trader's own fills as a fire", () => {
    const book = longWithExits();
    book.cancelledAll();
    book.moved(-100n);

    expect(book.check({ exits: [], position: 0n }, 10_350n)).toEqual({ failures: [], fired: 0 });
  });

  it("does not count a follow-up the trader sent as the position moving by itself", () => {
    const book = longWithExits();
    book.moved(40n);

    expect(book.check({ exits: allListed, position: 140n }, MARK)).toEqual({
      failures: [],
      fired: 0,
    });
  });

  it("takes what a listing shows as the truth when told to, with nothing checked", () => {
    const book = new ExitBook();
    book.adopt({ exits: [listed(stopLoss)], position: -20n });

    expect(book.expected).toEqual([stopLoss]);
    expect(book.position).toBe(-20n);
    expect(book.check({ exits: [listed(stopLoss)], position: -20n }, MARK).failures).toEqual([]);
  });
});

describe("an invariant failure in what the program lists", () => {
  it("names an exit that is gone though it did not fire as missing", () => {
    const book = longWithExits();

    const check = book.check(
      { exits: [listed(takeProfit), listed(stopLoss)], position: 100n },
      MARK,
    );

    expect(check.failures).toEqual([{ kind: "missing", handle: nearTakeProfit.handle }]);
    expect(check.fired).toBe(0);
  });

  it("names an exit the trader never set as extra", () => {
    const book = longWithExits();
    const stranger = listed(held(77n, "stopLoss", 9_500n));

    const check = book.check({ exits: [...allListed, stranger], position: 100n }, MARK);

    expect(check.failures).toEqual([{ kind: "extra", handle: 77n }]);
  });

  it("names an exit still listed beside no position as fired and still listed", () => {
    const book = longWithExits();

    const check = book.check({ exits: [listed(stopLoss)], position: 0n }, 10_350n);

    expect(check.failures).toEqual([{ kind: "firedStillListed", handle: stopLoss.handle }]);
  });

  it("names a share that has closed all it may and is still listed as fired and still listed", () => {
    const book = longWithExits();
    const spent = listed(takeProfit, { executed: 25 });

    const check = book.check(
      { exits: [spent, listed(stopLoss), listed(nearTakeProfit)], position: 75n },
      10_320n,
    );

    expect(check.failures).toEqual([{ kind: "firedStillListed", handle: takeProfit.handle }]);
  });

  it("names an exit set on its own that has closed its size and is still listed", () => {
    const book = longWithExits();
    const spent = listed(stopLoss, { shareBps: 0, lots: 30, executed: 30 });

    const check = book.check(
      { exits: [listed(takeProfit), spent, listed(nearTakeProfit)], position: 70n },
      8_900n,
    );

    expect(check.failures).toEqual([{ kind: "firedStillListed", handle: stopLoss.handle }]);
  });

  it("never takes an exit that closes the whole position for a spent one", () => {
    const book = longWithExits();
    const whole = listed(stopLoss, { shareBps: 0, whole: true, executed: 40 });

    const check = book.check(
      { exits: [listed(takeProfit), whole, listed(nearTakeProfit)], position: 100n },
      MARK,
    );

    expect(check.failures).toEqual([]);
  });

  it("names a listing of more exits than a position may carry", () => {
    const book = new ExitBook();
    book.moved(100n);
    const nine = Array.from({ length: EXIT_LIMIT + 1 }, (_, at) =>
      held(BigInt(at + 1), "stopLoss", 9_000n - BigInt(at)),
    );
    book.set(nine);

    const check = book.check({ exits: nine.map((exit) => listed(exit)), position: 100n }, MARK);

    expect(check.failures).toEqual([{ kind: "overLimit", listed: EXIT_LIMIT + 1 }]);
  });

  it("names each failure once, not again on every listing after it", () => {
    const book = longWithExits();
    const stranger = listed(held(77n, "stopLoss", 9_500n));
    book.check({ exits: [listed(stopLoss), stranger], position: 0n }, MARK);

    const again = book.check({ exits: [listed(stopLoss), stranger], position: 0n }, MARK);

    expect(again.failures).toEqual([]);
  });
});
