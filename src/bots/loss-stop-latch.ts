import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { isMissing, writeAtomically } from "./maker-state.js";

const recordSchema = z.object({
  trippedAtMs: z.number(),
  equity: z.string(),
});

export const lossStopPath = (dataDir: string): string =>
  join(dataDir, "program-maker-loss-stop.json");

/**
 * The program maker's loss stop, kept in a file so that a restart stays stopped. Nothing in the
 * service removes it: an operator clears the stop by removing the file and restarting the service.
 */
export class LossStopLatch {
  constructor(readonly where: string) {}

  /** Whether a loss stop is on record. A file that cannot be read throws, and the maker stays pulled. */
  async tripped(): Promise<boolean> {
    let raw: string;
    try {
      raw = await readFile(this.where, "utf8");
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
    try {
      recordSchema.parse(JSON.parse(raw));
      return true;
    } catch (error) {
      throw new Error(`the loss stop file ${this.where} cannot be read`, { cause: error });
    }
  }

  trip(equity: bigint, nowMs: number): Promise<void> {
    return writeAtomically(
      this.where,
      JSON.stringify({ trippedAtMs: nowMs, equity: equity.toString() }),
    );
  }
}
