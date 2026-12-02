import type {
  Assessment,
  Confidence,
  Evidence,
  Id,
  Trade,
} from "../domain/types.ts";

export type RecommendationDirection =
  | "strong_accept"
  | "lean_accept"
  | "fair_preference_dependent"
  | "lean_decline"
  | "strong_decline";

export interface TradeRecommendation {
  tradeId: Id;
  direction: RecommendationDirection;
  confidence: Confidence;
  summary: string;
  asOf: string;
  supportingAssessmentIds: readonly Id[];
  evidenceIds: readonly Id[];
  materialAssumptions: readonly string[];
  whatCouldChangeTheConclusion: readonly string[];
}

/**
 * V0 analysis boundary. Implementations must consume current inputs rather
 * than treating a prior recommendation or generated text as evidence.
 */
export interface TradeEvaluator {
  evaluate(input: TradeEvaluationInput): Promise<TradeRecommendation>;
}

export interface TradeEvaluationInput {
  trade: Trade;
  assessments: readonly Assessment[];
  evidence: readonly Evidence[];
  evaluationTime: string;
}
