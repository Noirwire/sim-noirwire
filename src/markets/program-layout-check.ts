/** What the house maker needs to be true on the exchange before it quotes, as plain facts read from chain. */
export interface LayoutFacts {
  layoutIsNext: boolean;
  coreOpen: boolean;
  newClaimsOpen: boolean;
  sharedBudgetOpen: boolean;
  /** The house seat's index, or null when the maker's seat holds none. */
  seat: number | null;
  /** The seat the root record names as the house seat, or null for none. */
  houseSeat: number | null;
  /** "none": the seat has no budget. "other-owner": the budget was given to another owner. */
  budget: "none" | "other-owner" | "ok";
  /** Configured markets the exchange has not created as perpetual markets. */
  missingMarkets: number[];
}

/** Everything the admin still has to do, each as a plain sentence naming the step. Empty when the maker can run. */
export const layoutProblems = (facts: LayoutFacts): string[] => {
  if (!facts.layoutIsNext) {
    return [
      "The exchange is not on the next layout: the admin has to finish the layout switch (activate_layout) first.",
    ];
  }
  const problems: string[] = [];
  if (!facts.coreOpen)
    problems.push("The core switch (gate bit 0) is closed: the admin has to open it.");
  if (!facts.newClaimsOpen) {
    problems.push(
      "The new_claims gate (bit 1) is closed: the admin has to open it, as the maker's seat claims a slot for each market.",
    );
  }
  if (!facts.sharedBudgetOpen) {
    problems.push("The shared_budget gate (bit 7) is closed: the admin has to open it.");
  }
  if (facts.missingMarkets.length > 0) {
    problems.push(
      `The exchange has no perpetual market ${facts.missingMarkets.join(", ")}: the admin has to create them (create_market_v4).`,
    );
  }
  if (facts.seat === null) {
    problems.push(
      "The maker's seat is not open on the exchange: open it and fund it with the budget first.",
    );
    return problems;
  }
  if (facts.budget === "none") {
    problems.push(
      `Seat ${facts.seat} has no shared budget: the admin has to run enable_shared_budget_v4 for it with a show cap.`,
    );
  } else if (facts.budget === "other-owner") {
    problems.push(
      `Seat ${facts.seat} has a shared budget given to another owner: the admin has to close it (close_budget_v4) and enable it again.`,
    );
  }
  if (facts.houseSeat !== null && facts.houseSeat !== facts.seat) {
    problems.push(
      `The root record names seat ${facts.houseSeat} as the house seat, not seat ${facts.seat}: the admin has to close that seat's budget first.`,
    );
  }
  return problems;
};
