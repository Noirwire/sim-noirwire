import type { Market, SessionKind } from "./catalogue.js";

export type SessionState = "open" | "closed" | "reopening";

/** After an open the price is not trusted for this long: the first prints of a session are thin. */
export const REOPENING_QUIET_MS = 5 * 60_000;

/**
 * Days in the table are New York calendar dates, as `YYYY-MM-DD`. Full closures stop everything for the
 * whole day. Early closes end the day's trading at the close time of each session kind below.
 *
 * Only 2026-12-24, 2026-12-25 and 2027-01-01 come from the oracle's own published schedule. The rest is
 * the US exchange calendar worked out for each date: a holiday missing here reads as open, so check it
 * against the oracle's schedule before relying on it.
 */
const FULL_CLOSURES: readonly string[] = [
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

const EARLY_CLOSES: readonly string[] = ["2026-11-27", "2026-12-24", "2027-11-26"];

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const NEW_YORK = "America/New_York";

const minuteOfDay = (hour: number, minute = 0): number => hour * 60 + minute;
const MIDNIGHT = 0;
const END_OF_DAY = minuteOfDay(24);

type Segment = readonly [startMinute: number, endMinute: number];

/**
 * The hours of one session kind in New York time, in three parts of a day: `morning` runs from midnight
 * on from the evening before, `day` follows it, `evening` runs to midnight and carries on into the next
 * day's morning. A part that is null does not exist for that kind.
 */
interface Template {
  morning: Segment;
  day: Segment | null;
  evening: Segment;
  earlyCloseMinute: number;
}

/**
 * The oracle's publishing hours for US stocks: overnight 20:00 to 04:00 Sunday to Thursday evenings,
 * pre-market 04:00 to 09:30, regular 09:30 to 16:00 and post-market 16:00 to 20:00 on weekdays. That is
 * one run from Sunday 20:00 to Friday 20:00 with nothing open from Friday 20:00 to Sunday 20:00. On an
 * early close day the oracle publishes to 13:00, and the post-market after it is treated as closed.
 */
const US_EQUITY: Template = {
  morning: [MIDNIGHT, minuteOfDay(4)],
  day: [minuteOfDay(4), minuteOfDay(20)],
  evening: [minuteOfDay(20), END_OF_DAY],
  earlyCloseMinute: minuteOfDay(13),
};

/**
 * The oracle's publishing hours for gold and silver: 00:00 to 17:00 and 18:00 to 24:00 Monday to
 * Thursday, 00:00 to 17:00 Friday, 18:00 to 24:00 Sunday, so a one hour break each day and a weekend
 * closure from Friday 17:00 to Sunday 18:00. On an early close day they stop at 13:45.
 */
const METALS: Template = {
  morning: [MIDNIGHT, minuteOfDay(17)],
  day: null,
  evening: [minuteOfDay(18), END_OF_DAY],
  earlyCloseMinute: minuteOfDay(13, 45),
};

const TEMPLATES: Record<Exclude<SessionKind, "always-open">, Template> = {
  "us-equity": US_EQUITY,
  metals: METALS,
};

const SUNDAY = 0;
const THURSDAY = 4;
const FRIDAY = 5;

interface CivilDate {
  year: number;
  month: number;
  day: number;
}

const civilKey = ({ year, month, day }: CivilDate): string =>
  `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

const civilStartUtc = ({ year, month, day }: CivilDate): number => Date.UTC(year, month - 1, day);

const addDays = (date: CivilDate, days: number): CivilDate => {
  const moved = new Date(civilStartUtc(date) + days * DAY_MS);
  return { year: moved.getUTCFullYear(), month: moved.getUTCMonth() + 1, day: moved.getUTCDate() };
};

const weekdayOf = (date: CivilDate): number => new Date(civilStartUtc(date)).getUTCDay();

const newYorkClock = new Intl.DateTimeFormat("en-US", {
  timeZone: NEW_YORK,
  hourCycle: "h23",
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "numeric",
  second: "numeric",
});

/** The New York wall clock at `utcMs`, read as if it were UTC. */
const newYorkWallAsUtc = (utcMs: number): number => {
  const part = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(newYorkClock.formatToParts(utcMs).find((entry) => entry.type === type)?.value);
  return Date.UTC(
    part("year"),
    part("month") - 1,
    part("day"),
    part("hour"),
    part("minute"),
    part("second"),
  );
};

const newYorkDateOf = (utcMs: number): CivilDate => {
  const wall = new Date(newYorkWallAsUtc(utcMs));
  return { year: wall.getUTCFullYear(), month: wall.getUTCMonth() + 1, day: wall.getUTCDate() };
};

/** The instant at which the New York clock shows `minute` minutes past midnight on `date`. */
const instantOf = (date: CivilDate, minute: number): number => {
  const wall = civilStartUtc(date) + minute * MINUTE_MS;
  const first = wall - (newYorkWallAsUtc(wall) - wall);
  return wall - (newYorkWallAsUtc(first) - first);
};

const isFullClosure = (date: CivilDate): boolean => FULL_CLOSURES.includes(civilKey(date));
const isEarlyClose = (date: CivilDate): boolean => EARLY_CLOSES.includes(civilKey(date));

/** Whether trading runs on from this evening into the next morning. */
const eveningOpen = (date: CivilDate): boolean => {
  const weekday = weekdayOf(date);
  return (
    weekday <= THURSDAY &&
    !isFullClosure(date) &&
    !isEarlyClose(date) &&
    !isFullClosure(addDays(date, 1))
  );
};

const openSegments = (template: Template, date: CivilDate): Segment[] => {
  if (isFullClosure(date)) return [];
  const weekday = weekdayOf(date);
  const tradingDay = weekday > SUNDAY && weekday <= FRIDAY;
  const parts: Segment[] = [];
  if (tradingDay && eveningOpen(addDays(date, -1))) parts.push(template.morning);
  if (tradingDay && template.day) parts.push(template.day);
  if (eveningOpen(date)) parts.push(template.evening);
  if (!isEarlyClose(date)) return parts;
  return parts
    .map(([start, end]): Segment => [start, Math.min(end, template.earlyCloseMinute)])
    .filter(([start, end]) => start < end);
};

const DAYS_AROUND = 8;

interface Run {
  start: number;
  end: number;
}

/** The stretches of open time within eight days either side of `nowMs`, with the ones that touch joined. */
const openRunsAround = (template: Template, nowMs: number): Run[] => {
  const today = newYorkDateOf(nowMs);
  const runs: Run[] = [];
  for (let offset = -DAYS_AROUND; offset <= DAYS_AROUND; offset++) {
    const date = addDays(today, offset);
    for (const [startMinute, endMinute] of openSegments(template, date)) {
      const start = instantOf(date, startMinute);
      const end = instantOf(date, endMinute);
      const last = runs.at(-1);
      if (last && last.end === start) last.end = end;
      else runs.push({ start, end });
    }
  }
  return runs;
};

const templateOf = (market: Market): Template | null =>
  market.session === "always-open" ? null : TEMPLATES[market.session];

const runContaining = (runs: readonly Run[], nowMs: number): Run | undefined =>
  runs.find(({ start, end }) => nowMs >= start && nowMs < end);

export const sessionState = (market: Market, nowMs: number): SessionState => {
  const template = templateOf(market);
  if (!template) return "open";
  const run = runContaining(openRunsAround(template, nowMs), nowMs);
  if (!run) return "closed";
  return nowMs < run.start + REOPENING_QUIET_MS ? "reopening" : "open";
};

/**
 * Whether the market is shut at an instant, for quoting: anything but "open" counts, so the quiet
 * minutes after an open are shut too. Undefined for a market that never closes.
 */
export const closedWhen = (market: Market): ((nowMs: number) => boolean) | undefined =>
  market.session === "always-open" ? undefined : (nowMs) => sessionState(market, nowMs) !== "open";

export interface SessionWindow {
  open: boolean;
  /** When `open` next flips, or null for a market that never closes and for one whose next change is out of reach. */
  nextChangeAtMs: number | null;
  /** The change after `nextChangeAtMs`: null when that one is null or the one after it is out of reach. */
  followingChangeAtMs: number | null;
}

/**
 * Whether the market is inside its trading session at an instant and when that next changes, and the
 * change after that. The quiet minutes after an open count as open: the session has begun, only its
 * price is thin.
 */
export const sessionWindow = (market: Market, nowMs: number): SessionWindow => {
  const template = templateOf(market);
  if (!template) return { open: true, nextChangeAtMs: null, followingChangeAtMs: null };
  const runs = openRunsAround(template, nowMs);
  const current = runContaining(runs, nowMs);
  if (current) {
    const reopening = runs.find(({ start }) => start >= current.end);
    return {
      open: true,
      nextChangeAtMs: current.end,
      followingChangeAtMs: reopening?.start ?? null,
    };
  }
  const coming = runs.find(({ start }) => start > nowMs);
  return {
    open: false,
    nextChangeAtMs: coming?.start ?? null,
    followingChangeAtMs: coming?.end ?? null,
  };
};
