import { symbolArcjetInternal } from "../symbol.ts";
import type { Decision } from "../types.ts";

// Route SDK availability errors through the adapter's own policy and diagnostics.
export function classifyDecisionForAdapter(decision: Decision): Decision {
  if (decision.conclusion !== "DENY" || !(symbolArcjetInternal in decision)) {
    return decision;
  }
  const internal = decision[symbolArcjetInternal];
  if (
    typeof internal !== "object" ||
    internal === null ||
    !("overridableUnavailable" in internal) ||
    internal.overridableUnavailable !== true
  ) {
    return decision;
  }
  return { ...decision, conclusion: "ALLOW", reason: undefined, hasFailedOpen: () => true };
}
