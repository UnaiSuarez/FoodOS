// Nutrition Engine v4 — segundo (y último) punto de la aplicación autorizado a
// importar el paquete de kernels puros; el primero es el gateway de cobertura
// (nutrition-v4-coverage-gateway.ts). La lista de ambos la fija el helper de
// frontera del propio paquete (packages/engine/src/test-support/web-boundary.ts)
// y la prueba web-gateway-boundary.test.ts.
//
// Superficie exacta: cinco funciones `input -> resultado`. No escriben nada, no
// leen estado ni red, no generan ni aceptan propuestas. Solo las consume el
// orquestador de la comparación de solo lectura (nutrition-v4-comparison.ts).
import {
  calculateIntakeLoggingCoverage,
  calculateWeightTrend,
  evaluateAdaptiveReview,
  evaluateExercisePerformance,
  planWeeklyStrategy,
} from "@foodos/engine";
import type {
  AdaptiveReviewInput,
  AdaptiveReviewResult,
  ExercisePerformanceInput,
  ExercisePerformanceResult,
  IntakeLoggingCoverageInput,
  IntakeLoggingCoverageResult,
  WeeklyStrategyInput,
  WeeklyStrategyResult,
  WeightTrendEstimateInput,
  WeightTrendEstimateResult,
} from "@foodos/types";

export function calculateWeightTrendReadOnly(input: WeightTrendEstimateInput): WeightTrendEstimateResult {
  return calculateWeightTrend(input);
}

export function calculateIntakeCoverageReadOnly(input: IntakeLoggingCoverageInput): IntakeLoggingCoverageResult {
  return calculateIntakeLoggingCoverage(input);
}

export function planWeeklyStrategyReadOnly(input: WeeklyStrategyInput): WeeklyStrategyResult {
  return planWeeklyStrategy(input);
}

export function evaluateExercisePerformanceReadOnly(input: ExercisePerformanceInput): ExercisePerformanceResult {
  return evaluateExercisePerformance(input);
}

export function evaluateAdaptiveReviewReadOnly(input: AdaptiveReviewInput): AdaptiveReviewResult {
  return evaluateAdaptiveReview(input);
}
