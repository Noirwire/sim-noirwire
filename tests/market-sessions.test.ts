import { describe, expect, it } from "vitest";
import { type Market, marketBySymbol } from "../src/markets/catalogue.js";
import { REOPENING_QUIET_MS, nextChange, sessionState } from "../src/markets/sessions.js";

const MINUTE_MS = 60_000;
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

  it("is reopening for the quiet period after an open and open after it", () => {
    const opened = at("2026-12-21T01:00:00");
    expect(sessionState(NVDA, opened + REOPENING_QUIET_MS - 1)).toBe("reopening");
    expect(sessionState(NVDA, opened + REOPENING_QUIET_MS)).toBe("open");
  });

  it("takes the quiet period as an argument", () => {
    const opened = at("2026-12-21T01:00:00");
    expect(sessionState(NVDA, opened + 20 * MINUTE_MS, 30 * MINUTE_MS)).toBe("reopening");
  });

  it("finds the next change across a weekend", () => {
    expect(nextChange(NVDA, at("2026-12-18T17:00:00"))).toBe(at("2026-12-19T01:00:00"));
    expect(nextChange(NVDA, at("2026-12-19T17:00:00"))).toBe(at("2026-12-21T01:00:00"));
  });

  it("finds the next change across a holiday", () => {
    expect(nextChange(NVDA, at("2026-12-24T19:00:00"))).toBe(at("2026-12-28T01:00:00"));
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
    expect(nextChange(GOLD, at("2026-12-19T12:00:00"))).toBe(at("2026-12-20T23:00:00"));
  });

  it("stops at 13:45 on 2026-12-24 and stays closed through Christmas Day", () => {
    expect(sessionState(GOLD, at("2026-12-24T18:44:00"))).toBe("open");
    expect(sessionState(GOLD, at("2026-12-24T18:45:00"))).toBe("closed");
    expect(sessionState(GOLD, at("2026-12-25T17:00:00"))).toBe("closed");
    expect(nextChange(GOLD, at("2026-12-24T19:00:00"))).toBe(at("2026-12-27T23:00:00"));
  });
});

describe("the markets that never close", () => {
  it("keeps crypto and the S&P token open on a Saturday and on Christmas Day", () => {
    for (const instant of [at("2026-12-19T17:00:00"), at("2026-12-25T17:00:00")]) {
      expect(sessionState(SOL, instant)).toBe("open");
      expect(sessionState(SPY, instant)).toBe("open");
    }
    expect(nextChange(SOL, at("2026-12-19T17:00:00"))).toBeNull();
  });
});
