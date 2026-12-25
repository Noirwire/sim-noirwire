import { describe, expect, it } from "vitest";
import { type LayoutFacts, layoutProblems } from "../src/markets/program-layout-check.js";

const ready: LayoutFacts = {
  layoutIsNext: true,
  coreOpen: true,
  newClaimsOpen: true,
  sharedBudgetOpen: true,
  seat: 12,
  houseSeat: 12,
  budget: "ok",
  missingMarkets: [],
};

describe("what the admin has to have done before the maker quotes", () => {
  it("is nothing when the exchange is ready", () => {
    expect(layoutProblems(ready)).toEqual([]);
    expect(layoutProblems({ ...ready, houseSeat: null })).toEqual([]);
  });

  it("names the layout switch alone while the exchange is not on the next layout", () => {
    const problems = layoutProblems({ ...ready, layoutIsNext: false, coreOpen: false });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("activate_layout");
  });

  it("names each closed gate", () => {
    const problems = layoutProblems({
      ...ready,
      coreOpen: false,
      newClaimsOpen: false,
      sharedBudgetOpen: false,
    });
    expect(problems).toHaveLength(3);
    expect(problems.join(" ")).toContain("bit 0");
    expect(problems.join(" ")).toContain("bit 1");
    expect(problems.join(" ")).toContain("bit 7");
  });

  it("names the markets the exchange lacks", () => {
    expect(layoutProblems({ ...ready, missingMarkets: [9, 10] })[0]).toContain("market 9, 10");
  });

  it("names the budget step when the seat has none, or has one given to someone else", () => {
    expect(layoutProblems({ ...ready, budget: "none", houseSeat: null })[0]).toContain(
      "enable_shared_budget_v4",
    );
    expect(layoutProblems({ ...ready, budget: "other-owner" })[0]).toContain("close_budget_v4");
  });

  it("says when another seat is the house seat", () => {
    const [problem] = layoutProblems({ ...ready, houseSeat: 3 });
    expect(problem).toContain("seat 3 as the house seat, not seat 12");
  });

  it("says when the maker has no seat, and asks nothing more about it", () => {
    const problems = layoutProblems({ ...ready, seat: null, budget: "none" });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("not open");
  });
});
