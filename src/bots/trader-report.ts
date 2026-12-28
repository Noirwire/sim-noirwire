import type { SeededRandom } from "./rng.js";

/** What every trader is given: its name, its random source, where it counts, and where it reports. */
export interface TraderOptions<Counter extends string> {
  name: string;
  random: SeededRandom;
  count(counter: Counter, by: number): void;
  /** One line worth a look: each invariant failure, and each call the program refused. */
  report(line: string): void;
}

export interface TraderReporter {
  /** Counts the failures, zero included, and reports each. */
  fail(failures: string[]): void;
  refused(what: string, why: string): void;
}

export const reporterOf = (
  options: Pick<TraderOptions<"invariantFailures">, "name" | "count" | "report">,
): TraderReporter => ({
  fail(failures) {
    options.count("invariantFailures", failures.length);
    for (const failure of failures) {
      options.report(`INVARIANT FAILED ${options.name}: ${failure}`);
    }
  },
  refused(what, why) {
    options.report(`${options.name}: the program refused to ${what}: ${why}`);
  },
});
