import { describe, expect, it } from "vitest";
import { type Market, marketBySymbol } from "../src/markets/catalogue.js";
import { REOPENING_QUIET_MS, sessionState, sessionWindow } from "../src/markets/sessions.js";

const at = (utc: string): number => Date.parse(`${utc}Z`);

const market = (symbol: string): Market => {
  const found = marketBySymbol(symbol);
  if (!found) throw new Error(`no market ${symbol}`);
  return found;
};

const NVDA = market("NVDA");
const SPY = market("SPYx");
const SOL = market("SOL");
const GOLD = market("XAU");

describe("the sessions of a US stock", () => {
  it("is open on a Wednesday at midday in New York", () => {
    expect(sessionState(NVDA, at("2026-12-23T17:00:00"))).toBe("open");
  });

  it("stays open through the night and the pre-market of a weekday", () => {
    expect(sessionState(NVDA, at("2026-12-23T03:00:00"))).toBe("open");
    expect(sessionState(NVDA, at("2026-12-23T08:00:00"))).toBe("open");
  });

  it("closes on a Saturday", () => {
    expect(sessionState(NVDA, at("2026-12-19T17:00:00"))).toBe("closed");
  });

  it("closes at 20:00 on Friday and opens at 20:00 on Sunday, to the minute", () => {
    expect(sessionState(NVDA, at("2026-12-19T00:59:00"))).toBe("open");
    expect(sessionState(NVDA, at("2026-12-19T01:00:00"))).toBe("closed");
    expect(sessionState(NVDA, at("2026-12-21T00:59:00"))).toBe("closed");
    expect(sessionState(NVDA, at("2026-12-21T01:00:00"))).toBe("reopening");
  });

  it("follows the clock change that lands in the weekend in March 2027", () => {
    expect(sessionState(NVDA, at("2027-03-14T23:59:00"))).toBe("closed");
    expect(sessionState(NVDA, at("2027-03-15T00:00:00"))).toBe("reopening");
  });

  it("follows the clock change that lands in the weekend in November 2027", () => {
    expect(sessionState(NVDA, at("2027-11-08T00:30:00"))).toBe("closed");
    expect(sessionState(NVDA, at("2027-11-08T01:00:00"))).toBe("reopening");
  });

  it("is closed all of Christmas Day 2026", () => {
    expect(sessionState(NVDA, at("2026-12-25T17:00:00"))).toBe("closed");
  });

  it("ends the trading on 2026-12-24 at 13:00 and does not open that evening", () => {
    expect(sessionState(NVDA, at("2026-12-24T17:59:00"))).toBe("open");
    expect(sessionState(NVDA, at("2026-12-24T18:00:00"))).toBe("closed");
    expect(sessionState(NVDA, at("2026-12-25T02:00:00"))).toBe("closed");
  });

  it("is closed on New Year's Day 2027 and its Thursday evening", () => {
    expect(sessionState(NVDA, at("2027-01-01T17:00:00"))).toBe("closed");
    expect(sessionState(NVDA, at("2027-01-01T02:00:00"))).toBe("closed");
  });

  it("is closed at midday on every exchange holiday of 2026 and 2027", () => {
    const holidays = [
      "2026-01-01",
      "2026-01-19",
      "2026-02-16",
      "2026-04-03",
      "2026-05-25",
      "2026-06-19",
      "2026-07-03",
      "2026-09-07",
      "2026-11-26",
      "2026-12-25",
      "2027-01-01",
      "2027-01-18",
      "2027-02-15",
      "2027-03-26",
      "2027-05-31",
      "2027-06-18",
      "2027-07-05",
      "2027-09-06",
      "2027-11-25",
      "2027-12-24",
    ];
    for (const day of holidays) {
      expect(sessionState(NVDA, at(`${day}T17:00:00`)), day).toBe("closed");
    }
  });

  it("ends the trading at 13:00 on the day after Thanksgiving in 2026 and 2027", () => {
    for (const day of ["2026-11-27", "2027-11-26"]) {
      expect(sessionState(NVDA, at(`${day}T17:59:00`)), day).toBe("open");
      expect(sessionState(NVDA, at(`${day}T18:00:00`)), day).toBe("closed");
    }
  });

  it("is reopening for the quiet period after an open and open after it", () => {
    const opened = at("2026-12-21T01:00:00");
    expect(sessionState(NVDA, opened + REOPENING_QUIET_MS - 1)).toBe("reopening");
    expect(sessionState(NVDA, opened + REOPENING_QUIET_MS)).toBe("open");
  });
});

describe("the sessions of gold and silver", () => {
  it("takes the daily break from 17:00 to 18:00 New York time", () => {
    expect(sessionState(GOLD, at("2026-12-23T21:59:00"))).toBe("open");
    expect(sessionState(GOLD, at("2026-12-23T22:00:00"))).toBe("closed");
    expect(sessionState(GOLD, at("2026-12-23T22:59:00"))).toBe("closed");
    expect(sessionState(GOLD, at("2026-12-23T23:00:00"))).toBe("reopening");
  });

  it("is closed from Friday 17:00 to Sunday 18:00", () => {
    expect(sessionState(GOLD, at("2026-12-18T21:59:00"))).toBe("open");
    expect(sessionState(GOLD, at("2026-12-18T22:00:00"))).toBe("closed");
    expect(sessionState(GOLD, at("2026-12-20T22:59:00"))).toBe("closed");
  });

  it("stops at 13:45 on 2026-12-24 and stays closed through Christmas Day", () => {
    expect(sessionState(GOLD, at("2026-12-24T18:44:00"))).toBe("open");
    expect(sessionState(GOLD, at("2026-12-24T18:45:00"))).toBe("closed");
    expect(sessionState(GOLD, at("2026-12-25T17:00:00"))).toBe("closed");
  });
});

describe("the markets that never close", () => {
  it("keeps crypto and the S&P token open on a Saturday and on Christmas Day", () => {
    for (const instant of [at("2026-12-19T17:00:00"), at("2026-12-25T17:00:00")]) {
      expect(sessionState(SOL, instant)).toBe("open");
      expect(sessionState(SPY, instant)).toBe("open");
    }
  });
});

describe("the session window and the change after the next one", () => {
  const SILVER = market("XAG");

  it("tells a stock open on a Wednesday when it closes early and when it next reopens", () => {
    expect(sessionWindow(NVDA, at("2026-12-23T17:00:00"))).toEqual({
      open: true,
      nextChangeAtMs: at("2026-12-24T18:00:00"),
      followingChangeAtMs: at("2026-12-28T01:00:00"),
    });
  });

  it("tells a stock shut over a weekend when it opens and when it closes after", () => {
    expect(sessionWindow(NVDA, at("2026-12-19T17:00:00"))).toEqual({
      open: false,
      nextChangeAtMs: at("2026-12-21T01:00:00"),
      followingChangeAtMs: at("2026-12-24T18:00:00"),
    });
  });

  it("shows the one hour weekday break of gold and silver", () => {
    for (const metal of [GOLD, SILVER]) {
      expect(sessionWindow(metal, at("2026-12-23T12:00:00"))).toEqual({
        open: true,
        nextChangeAtMs: at("2026-12-23T22:00:00"),
        followingChangeAtMs: at("2026-12-23T23:00:00"),
      });
    }
  });

  it("shows the weekend closure of gold from a Friday", () => {
    expect(sessionWindow(GOLD, at("2026-12-18T14:00:00"))).toEqual({
      open: true,
      nextChangeAtMs: at("2026-12-18T22:00:00"),
      followingChangeAtMs: at("2026-12-20T23:00:00"),
    });
  });

  it("skips a holiday: Thanksgiving shortens the week and the reopening is the Friday morning", () => {
    expect(sessionWindow(NVDA, at("2026-11-25T15:00:00"))).toEqual({
      open: true,
      nextChangeAtMs: at("2026-11-26T01:00:00"),
      followingChangeAtMs: at("2026-11-27T09:00:00"),
    });
  });

  it("closes at 13:00 on an early close day and the next close is the end of the following run", () => {
    expect(sessionWindow(NVDA, at("2026-12-24T19:00:00"))).toEqual({
      open: false,
      nextChangeAtMs: at("2026-12-28T01:00:00"),
      followingChangeAtMs: at("2027-01-01T01:00:00"),
    });
  });

  it("opens on Sunday evening in New York across both daylight saving changes", () => {
    expect(sessionWindow(NVDA, at("2026-10-31T17:00:00"))).toMatchObject({
      nextChangeAtMs: at("2026-11-02T01:00:00"),
      followingChangeAtMs: at("2026-11-07T01:00:00"),
    });
    expect(sessionWindow(NVDA, at("2027-03-13T17:00:00"))).toMatchObject({
      nextChangeAtMs: at("2027-03-15T00:00:00"),
      followingChangeAtMs: at("2027-03-20T00:00:00"),
    });
    expect(sessionWindow(GOLD, at("2026-11-01T12:00:00"))).toMatchObject({
      open: false,
      nextChangeAtMs: at("2026-11-01T23:00:00"),
    });
    expect(sessionWindow(GOLD, at("2027-03-14T12:00:00"))).toMatchObject({
      open: false,
      nextChangeAtMs: at("2027-03-14T22:00:00"),
    });
  });

  it("is null for both changes on a market with no session template", () => {
    expect(sessionWindow(SOL, at("2026-12-19T17:00:00"))).toEqual({
      open: true,
      nextChangeAtMs: null,
      followingChangeAtMs: null,
    });
    expect(sessionWindow(SPY, at("2026-12-25T17:00:00"))).toEqual({
      open: true,
      nextChangeAtMs: null,
      followingChangeAtMs: null,
    });
  });

  it("keeps the two changes in order and consistent with the window at the next change", () => {
    const sweeps = [
      at("2026-10-28T00:00:00"),
      at("2026-11-24T00:00:00"),
      at("2026-12-21T00:00:00"),
      at("2027-03-11T00:00:00"),
    ];
    const step = 4 * 60 * 60_000 + 7 * 60_000;
    for (const market of [NVDA, GOLD, SILVER]) {
      for (const from of sweeps) {
        for (let now = from; now < from + 8 * 24 * 60 * 60_000; now += step) {
          const window = sessionWindow(market, now);
          if (window.nextChangeAtMs === null) throw new Error("next change out of reach");
          expect(window.nextChangeAtMs).toBeGreaterThan(now);
          if (window.followingChangeAtMs === null) throw new Error("following change out of reach");
          expect(window.followingChangeAtMs).toBeGreaterThan(window.nextChangeAtMs);
          const atNext = sessionWindow(market, window.nextChangeAtMs);
          expect(atNext.open).toBe(!window.open);
          expect(atNext.nextChangeAtMs).toBe(window.followingChangeAtMs);
        }
      }
    }
  });
});
