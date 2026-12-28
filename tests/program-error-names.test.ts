import {
  ACCESS_ERROR,
  LAYOUT_ERROR,
  OWNER_TRANSACTION_ERROR,
  SEAT_ERROR,
  TRIGGER_TRANSACTION_ERROR,
} from "@noirwire/orderbook";
import { describe, expect, it } from "vitest";
import { programErrorName } from "../src/rollup/program-errors.js";

const UNNAMED = "unnamed program error";

const SDK_ERROR_CODES: Record<string, Record<string, number>> = {
  ACCESS_ERROR,
  LAYOUT_ERROR,
  OWNER_TRANSACTION_ERROR,
  SEAT_ERROR,
  TRIGGER_TRANSACTION_ERROR,
};

describe("the program errors this release of the order book client lists", () => {
  for (const [list, codes] of Object.entries(SDK_ERROR_CODES)) {
    for (const [name, code] of Object.entries(codes)) {
      it(`names ${list}.${name} (${code})`, () => {
        expect(programErrorName(code)).not.toBe(UNNAMED);
      });
    }
  }
});
