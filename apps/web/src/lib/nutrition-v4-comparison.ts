// Comparación v3.1 (vigente) ↔ v4 (simulada) — orquestador PURO y de SOLO
// LECTURA: `entrada -> modelo`. No lee red ni almacenamiento, no muta el estado
// recibido y no genera propuestas persistidas. La tarjeta solo pinta lo que
// devuelve esta función.
//
// Tres cosas que el modelo mantiene SIEMPRE en campos distintos:
//   - `coordinator`: lo que calcula el motor de revisión v4, intacto;
//   - `integrityReport` / `integrityGate`: lo que permite concluir la calidad
//     de los datos (la puerta solo veta o anota);
//   - `presentation`: el texto derivado para la persona.

import type {
  AdaptiveReviewResult,
  AdjustmentDecision,
  DailyIntegrityResult,
  FoodOSState,
  IntakeCoverageResult,
  IntakeLoggingCoverageResult,
  MacroTotals,
  PhysicalProfile,
  SanitizedRemoteGoalRow,
  WeeklyStrategyResult,
  WeightTrendEstimateResult,
} from "@foodos/types";
import {
  calcDailyTargets,
  calcIntakeCoverage,
  calcSummary,
  filterEntriesFromCalibrationStart,
  getAdaptiveDiagnostics,
  isGymDay,
  resolveHistoricalGoal,
} from "./nutrition";
import { buildDiaryIntegrityInput } from "./nutrition-v4-adapter";
import { evaluateDiaryNutrientCoverageReadOnly } from "./nutrition-v4-coverage-gateway";
import {
  calculateIntakeCoverageReadOnly,
  calculateWeightTrendReadOnly,
  evaluateAdaptiveReviewReadOnly,
  evaluateExercisePerformanceReadOnly,
  planWeeklyStrategyReadOnly,
} from "./nutrition-v4-review-gateway";
import {
  INTAKE_WINDOW_DAYS,
  WEIGHT_WINDOW_DAYS,
  assessFoodLogCompleteness,
  buildExercisePerformanceInput,
  buildIntakeCoverageInput,
  buildReviewHistory,
  buildWeeklyStrategyInput,
  buildWeightTrendInput,
  datesIn,
  describeDiaryComposition,
  windowEndingOn,
  type DateWindow,
  type DiaryComposition,
  type FoodLogCompleteness,
  type FoodLogSourceEvidence,
} from "./nutrition-v4-comparison-inputs";
import { addDaysToDateKey, dateFromKey, isValidCalendarDateKey } from "./utils";

/** Parámetros EXPERIMENTALES de la puerta de integridad: sin calibrar y no aprobados para propuestas reales. */
export const INTEGRITY_POLICY = {
  version: "integration-policy-v1",
  calibration: "uncalibrated",
  dailyReliabilityThreshold: 0.8,
  provisionalKcalFractionThreshold: 0.25,
  /** Fracción mínima de la ventana que la cota inferior de días fiables y no provisionales debe alcanzar. */
  minReliableNonProvisionalFraction: 0.85,
} as const;

export type GoalsHistoryRead =
  | { status: "loading" }
  | { status: "ready"; goalsByDate: ReadonlyMap<string, SanitizedRemoteGoalRow> }
  | { status: "error"; error: string };

export interface ComparisonSnapshot {
  state: FoodOSState;
  referenceDateKey: string;
  /** false mientras la sesión con cuenta no haya terminado de hidratarse para ESA cuenta. */
  sessionHydrated: boolean;
  goalsHistory: GoalsHistoryRead;
  foodLogEvidence: FoodLogSourceEvidence;
}

export type NotReadyReason =
  | "session_not_hydrated"
  | "profile_missing"
  | "goals_history_loading"
  | "goals_history_error"
  | "food_log_completeness_unknown";

export type ComparisonReadiness =
  | { status: "ready" }
  | { status: "not_ready"; reasons: NotReadyReason[] }
  | { status: "input_unbuildable"; missing: string[] };

export interface HistoricalGoalDay {
  date: string;
  /** null = AUSENTE: no hay objetivo guardado para esa fecha (nunca se rellena con el de hoy). */
  targets: MacroTotals | null;
  source: "remote" | "local" | null;
}

export interface ProjectedDay {
  date: string;
  dayType: "gym" | "rest";
  kcal: number;
  protein: number;
  carbs: number;
  fat: number;
}

export interface V31Block {
  adjustmentKcal: number;
  today: { computed: ProjectedDay; stored: HistoricalGoalDay | null };
  projection: ProjectedDay[];
  weeklyKcal: number;
  /** null mientras el histórico remoto no esté disponible (loading/error). */
  history: HistoricalGoalDay[] | null;
  /** La decisión que la app v3.1 calcula hoy (getAdaptiveDiagnostics), sin recalcular ninguna regla. */
  decision: AdjustmentDecision;
  coverage: IntakeCoverageResult | null;
  pendingProposal: { deltaKcal: number; reason: string } | null;
}

export interface V4Day {
  date: string;
  label: string;
  kcal: number;
  protein: number;
  carbs: number;
  fat: number;
}

export interface V4Block {
  strategy: WeeklyStrategyResult;
  weeklyKcal: number | null;
  days: V4Day[] | null;
}

export interface ReviewSignals {
  weightTrend: WeightTrendEstimateResult;
  intakeCoverage: IntakeLoggingCoverageResult;
}

export interface IntegrityGate {
  status: "not_evaluated" | "passed" | "blocked" | "not_evaluable";
  policy: typeof INTEGRITY_POLICY;
  /** Cota INFERIOR max(0, días fiables en kcal − días provisionales); no es el recuento observado. */
  lowerBoundReliableNonProvisionalDays: number | null;
  windowDays: number;
  reasons: string[];
}

export interface HypotheticalProposal {
  deltaKcalPerDay: number;
  currentWeeklyKcal: number;
  proposedWeeklyKcal: number;
  /** Replanificación v4 con el ajuste hipotético; su aplicabilidad NO se verifica aquí. */
  v4Days: V4Day[] | null;
  /** Lo que daría v3.1 si se sumara el mismo delta a su ajuste vigente (incluye su suelo de 1200 kcal). */
  v31Days: ProjectedDay[];
}

export interface Difference {
  id:
    | "weekly_energy"
    | "daily_distribution"
    | "fat"
    | "protein"
    | "macro_preference"
    | "synthetic_entries"
    | "dated_targets"
    | "goal_sources"
    | "coverage"
    | "decision"
    | "floor";
  title: string;
  explanation: string;
}

export interface Presentation {
  tone: "info" | "warning" | "blocked";
  headline: string;
  details: string[];
}

export interface NutritionComparison {
  referenceDateKey: string;
  usesSimulatedDate: boolean;
  readiness: ComparisonReadiness;
  windows: { weight: DateWindow; intake: DateWindow } | null;
  v31: V31Block | null;
  v4: V4Block | null;
  signals: ReviewSignals | null;
  coordinator: AdaptiveReviewResult | null;
  integrityReport: DailyIntegrityResult | null;
  integrityGate: IntegrityGate | null;
  completeness: FoodLogCompleteness | null;
  composition: DiaryComposition | null;
  proposal: HypotheticalProposal | null;
  differences: Difference[];
  presentation: Presentation;
}

const empty = (snapshot: ComparisonSnapshot, readiness: ComparisonReadiness, headline: string, details: string[]): NutritionComparison => ({
  referenceDateKey: snapshot.referenceDateKey,
  usesSimulatedDate: Boolean(snapshot.state.debugDate),
  readiness,
  windows: null, v31: null, v4: null, signals: null, coordinator: null, integrityReport: null, integrityGate: null,
  completeness: null, composition: null, proposal: null, differences: [],
  presentation: { tone: "blocked", headline, details },
});

function projectV31(profile: PhysicalProfile, state: FoodOSState, from: string): ProjectedDay[] {
  return Array.from({ length: 7 }, (_, i) => {
    const date = addDaysToDateKey(from, i);
    const t = calcDailyTargets(profile, isGymDay(profile, dateFromKey(date)), state.macroPreference);
    return { date, dayType: t.dayType === "gym" ? "gym" : "rest", kcal: t.kcal, protein: t.protein, carbs: t.carbs, fat: t.fat };
  });
}

function v4Days(strategy: WeeklyStrategyResult): V4Day[] | null {
  if (strategy.status !== "ok") return null;
  return strategy.weeklyPlan.days.map((d) => ({
    date: d.dateKey,
    label: d.label,
    kcal: d.distributedKcalTarget,
    protein: d.allocation.protein.assignedG,
    carbs: d.allocation.carbs.assignedG,
    fat: d.allocation.fat.assignedG,
  }));
}

function historicalGoals(window: DateWindow, referenceDateKey: string, state: FoodOSState, remote: ReadonlyMap<string, SanitizedRemoteGoalRow>): HistoricalGoalDay[] {
  const map = new Map(remote);
  return datesIn(window).map((date) => {
    const r = resolveHistoricalGoal(date, referenceDateKey, map, state.nutritionGoalsHistory ?? {});
    return { date, targets: r.targets, source: r.source };
  });
}

function evaluateGate(
  report: DailyIntegrityResult,
  completeness: FoodLogCompleteness,
): IntegrityGate {
  const base = { policy: INTEGRITY_POLICY, windowDays: INTAKE_WINDOW_DAYS };
  if (report.status !== "evaluated") {
    return { ...base, status: "not_evaluable", lowerBoundReliableNonProvisionalDays: null, reasons: [`El informe de integridad rechazó la entrada: ${report.reasons.join(", ")}.`] };
  }
  const kcal = report.perNutrient.find((n) => n.nutrient === "kcal");
  const lowerBound = Math.max(0, (kcal?.daysWithReliableData ?? 0) - report.provisionalDays);
  if (completeness.status !== "complete") {
    return { ...base, status: "not_evaluable", lowerBoundReliableNonProvisionalDays: lowerBound, reasons: ["No se puede acreditar que el diario de la ventana esté completo."] };
  }
  const needed = Math.ceil(INTEGRITY_POLICY.minReliableNonProvisionalFraction * report.windowDays);
  const passed = lowerBound / report.windowDays >= INTEGRITY_POLICY.minReliableNonProvisionalFraction;
  return {
    ...base,
    windowDays: report.windowDays,
    status: passed ? "passed" : "blocked",
    lowerBoundReliableNonProvisionalDays: lowerBound,
    reasons: passed ? [] : [`Como mínimo ${lowerBound} de ${report.windowDays} días tienen kcal fiables y no provisionales; el parámetro experimental pide ${needed}.`],
  };
}

const signed = (n: number) => (n > 0 ? `+${n}` : String(n));
const range = (values: number[]) => {
  const min = Math.min(...values);
  const max = Math.max(...values);
  return min === max ? `${signed(min)}` : `${signed(min)} y ${signed(max)}`;
};

function explainDifferences(params: {
  state: FoodOSState;
  v31: V31Block;
  v4: V4Block;
  signals: ReviewSignals;
  coordinator: AdaptiveReviewResult | null;
  composition: DiaryComposition;
  history: HistoricalGoalDay[] | null;
}): Difference[] {
  const { state, v31, v4, signals, coordinator, composition, history } = params;
  const out: Difference[] = [];
  const days = v4.days;

  if (days && v4.weeklyKcal !== null) {
    const weekly = v4.weeklyKcal - v31.weeklyKcal;
    if (weekly !== 0) {
      out.push({ id: "weekly_energy", title: "Total semanal", explanation: `v4 suma ${v4.weeklyKcal} kcal y v3.1 ${v31.weeklyKcal} (${signed(weekly)}). v3.1 redondea cada día por separado; v4 redondea el total semanal y luego lo reparte.` });
    }
    const perDay = days.map((d, i) => d.kcal - v31.projection[i].kcal);
    if (perDay.some((d) => Math.abs(d) > 1)) {
      out.push({ id: "daily_distribution", title: "Reparto diario", explanation: `Día a día v4 se separa de v3.1 entre ${range(perDay)} kcal: v3.1 calcula cada día con el factor de su tipo y suma el ajuste plano; v4 reparte el total semanal en proporción a los pesos de cada tipo de día.` });
    }
    const fat = days.map((d, i) => d.fat - v31.projection[i].fat);
    if (fat.some((d) => Math.abs(d) > 1)) {
      out.push({ id: "fat", title: "Grasa", explanation: `La grasa cambia entre ${range(fat)} g/día: v4 la fija plana toda la semana y deja el ciclado a los hidratos; v3.1 la calcula como porcentaje de las kcal de cada día.` });
    }
    const protein = days.map((d, i) => d.protein - v31.projection[i].protein);
    if (protein.some((d) => Math.abs(d) > 1)) {
      out.push({ id: "protein", title: "Proteína", explanation: `La proteína cambia entre ${range(protein)} g/día: cada motor elige su base y su tabla.` });
    }
  }

  if (state.macroPreference && state.macroPreference !== "balanced") {
    out.push({ id: "macro_preference", title: "Preferencia de macros", explanation: "Tu preferencia de reparto grasa/hidratos la aplica v3.1; v4 no tiene ningún canal para ella y la ignora." });
  }

  if (composition.byKind.synthetic > 0) {
    out.push({ id: "synthetic_entries", title: "Entradas sintéticas", explanation: `Entradas ficticias (demo o sembradas) en la ventana: ${composition.byKind.synthetic}. v3.1 las suma como si fueran comidas; v4 las descarta una a una sin acortar la ventana.` });
  }

  if (signals.intakeCoverage.status === "evaluated" && signals.intakeCoverage.recordsWithTargetCount < signals.intakeCoverage.loggedDays) {
    const missing = signals.intakeCoverage.loggedDays - signals.intakeCoverage.recordsWithTargetCount;
    out.push({ id: "dated_targets", title: "Objetivo de cada fecha", explanation: `${missing} días con comidas no tienen objetivo guardado. v4 exige el objetivo de esa fecha para decidir; la decisión v3.1 que muestra la app no lo exige.` });
  }

  const localOnly = history?.filter((d) => d.source === "local").length ?? 0;
  const remoteDays = history?.filter((d) => d.source === "remote").length ?? 0;
  if (localOnly > 0 && remoteDays > 0) {
    out.push({ id: "goal_sources", title: "Origen de los objetivos", explanation: `${localOnly} fechas solo tienen objetivo en el registro de este dispositivo. La comparación v4 combina servidor y dispositivo.` });
  }

  if (signals.intakeCoverage.status === "evaluated") {
    const v31Fraction = v31.coverage?.coverageFraction ?? 0;
    const v4Fraction = signals.intakeCoverage.plausibleCoverageFraction;
    if (Math.abs(v31Fraction - v4Fraction) >= 0.01) {
      out.push({ id: "coverage", title: "Cobertura del registro de comidas", explanation: `v3.1 cuenta ${Math.round(v31Fraction * 100)} % de días con registro suficiente y v4 ${Math.round(v4Fraction * 100)} %. v4 excluye lo sintético y aplica a cada día el suelo relativo a su propio objetivo.` });
    }
  }

  if (coordinator) {
    const v31Delta = v31.decision.shouldPropose ? v31.decision.deltaKcal : 0;
    const v4Delta = coordinator.status === "adjustment_proposal" ? coordinator.deltaKcalPerDay : 0;
    if (v31.decision.shouldPropose !== (coordinator.status === "adjustment_proposal") || v31Delta !== v4Delta) {
      out.push({
        id: "decision",
        title: "Resultado de la revisión",
        explanation: `v3.1 ${v31.decision.shouldPropose ? `propondría ${signed(v31Delta)} kcal/día` : `no propone (${v31.decision.reason})`}; v4 ${coordinator.status === "adjustment_proposal" ? `llega a una propuesta de ${signed(v4Delta)} kcal/día` : "no llega a ninguna propuesta"}.`,
      });
    }
  }

  if (v4.strategy.status === "specialist_review_required" || v4.strategy.status === "unsupported_plan") {
    const floored = v31.projection.filter((d) => d.kcal === 1200).length;
    out.push({ id: "floor", title: "Mínimos de seguridad", explanation: `v4 no genera un plan ejecutable (revisión especializada; mínimo detectado ${v4.strategy.audit.minKcalDetected} kcal). v3.1 mantiene un suelo de 1200 kcal${floored > 0 ? ` (${floored} de 7 días en él)` : ""}.` });
  }

  return out;
}

const WEIGHT_REASONS: Record<string, string> = {
  weight_trend_unavailable: "No se pudo calcular la tendencia de peso (por ejemplo, dos pesajes en la misma fecha).",
  weight_trend_insufficient_data: "Faltan pesajes: no hay historial suficiente para calcular una tendencia.",
  weight_trend_quality_not_high: "La calidad de la serie de peso todavía no es alta.",
  weight_measurements_below_minimum: "Hay menos de 21 pesajes en la ventana de 29 días.",
  intake_coverage_unavailable: "No se pudo calcular la cobertura del registro de comidas.",
  intake_records_missing_daily_targets: "Hay días con comidas registradas sin objetivo guardado para su fecha.",
  intake_plausible_coverage_below_minimum: "La cobertura del registro de comidas no llega al 85 % de los 28 días.",
};

const DEFERRAL_REASONS: Record<string, string> = {
  strategy_unresolved_input: "Faltan datos para la estrategia v4.",
  strategy_invalid_input: "La estrategia v4 rechazó los datos del perfil.",
  strategy_infeasible: "La estrategia v4 no puede repartir ese total semanal.",
  baseline_target_mismatch: "El objetivo vigente no coincide con la estrategia.",
  proposal_pending_decision: "Hay una propuesta v3.1 pendiente de decidir.",
  review_interval_active: "Todavía no han pasado 14 días desde la última decisión.",
};

const STOP_REASONS: Record<string, string> = {
  strategy_specialist_review_required: "El plan resultante requiere revisión especializada.",
  strategy_unsupported_plan: "El plan resultante no está admitido.",
};

/** Texto en español de cada estado del coordinador; el estado y sus razones se muestran además tal cual. */
export function explainCoordinator(result: AdaptiveReviewResult): string[] {
  switch (result.status) {
    case "insufficient_evidence": return result.reasons.map((r) => WEIGHT_REASONS[r] ?? r);
    case "deferred": return [
      ...result.reasons.map((r) => DEFERRAL_REASONS[r] ?? r),
      ...(result.reviewIntervalDaysRemaining !== null ? [`Quedan ${result.reviewIntervalDaysRemaining} días de espera.`] : []),
    ];
    case "stop_and_recommend_review": return result.reasons.map((r) => STOP_REASONS[r] ?? r);
    case "invalid_input": return [`El motor rechazó la entrada: ${result.reasons.join(", ")}.`];
    case "keep_targets": return [`El ritmo observado (${signed(result.classifiedRatePctPerWeek)} %/semana) está dentro de la banda ${result.desiredBandPctPerWeek.minPct} a ${result.desiredBandPctPerWeek.maxPct}.`];
    case "adjustment_proposal": return [`El ritmo observado (${signed(result.classifiedRatePctPerWeek)} %/semana) queda ${result.rateBandPosition === "below_band" ? "por debajo" : "por encima"} de la banda ${result.desiredBandPctPerWeek.minPct} a ${result.desiredBandPctPerWeek.maxPct}.`];
  }
}

const NOT_READY_TEXT: Record<NotReadyReason, string> = {
  session_not_hydrated: "La sesión todavía no ha terminado de cargar los datos de esta cuenta.",
  profile_missing: "No hay perfil nutricional.",
  goals_history_loading: "Se está leyendo el histórico de objetivos.",
  goals_history_error: "No se pudo leer el histórico de objetivos.",
  food_log_completeness_unknown: "No se puede acreditar que el diario de la ventana esté completo.",
};

function present(readiness: ComparisonReadiness, coordinator: AdaptiveReviewResult | null, gate: IntegrityGate | null): Presentation {
  if (readiness.status === "input_unbuildable") {
    return { tone: "blocked", headline: "No se puede construir la simulación v4.", details: [`Faltan o no son válidos: ${readiness.missing.join(", ")}.`] };
  }
  if (readiness.status === "not_ready" || !coordinator) {
    const reasons = readiness.status === "not_ready" ? readiness.reasons : [];
    return { tone: "blocked", headline: "La revisión v4 no se ejecuta: falta evidencia.", details: reasons.map((r) => NOT_READY_TEXT[r]) };
  }
  const blocked = gate?.status === "blocked";
  const qualityNote = blocked ? ["Calidad del registro: el resultado es provisional.", ...gate.reasons] : [];
  switch (coordinator.status) {
    case "adjustment_proposal":
      return blocked
        ? { tone: "warning", headline: `V4 habría propuesto ${signed(coordinator.deltaKcalPerDay)} kcal/día, pero la calidad del registro no es verificable.`, details: [...explainCoordinator(coordinator), ...gate.reasons] }
        : { tone: "info", headline: `Propuesta HIPOTÉTICA de v4: ${signed(coordinator.deltaKcalPerDay)} kcal/día. No se aplica nada.`, details: explainCoordinator(coordinator) };
    case "keep_targets":
      return { tone: blocked ? "warning" : "info", headline: blocked ? "V4 mantendría los objetivos, de forma provisional." : "V4 mantendría los objetivos.", details: [...explainCoordinator(coordinator), ...qualityNote] };
    case "insufficient_evidence":
      return { tone: "blocked", headline: "V4 no decide: falta evidencia.", details: [...explainCoordinator(coordinator), ...qualityNote] };
    case "deferred":
      return { tone: "info", headline: "V4 aplaza la revisión.", details: [...explainCoordinator(coordinator), ...qualityNote] };
    case "stop_and_recommend_review":
      return { tone: "warning", headline: "V4 se detiene y recomienda revisión profesional.", details: explainCoordinator(coordinator) };
    case "invalid_input":
      return { tone: "blocked", headline: "V4 no puede evaluar estos datos.", details: explainCoordinator(coordinator) };
  }
}

export function buildNutritionComparison(snapshot: ComparisonSnapshot): NutritionComparison {
  const { state, referenceDateKey, goalsHistory, foodLogEvidence } = snapshot;

  if (!snapshot.sessionHydrated) {
    return empty(snapshot, { status: "not_ready", reasons: ["session_not_hydrated"] }, "Esperando a los datos de la cuenta.", [NOT_READY_TEXT.session_not_hydrated]);
  }
  if (!isValidCalendarDateKey(referenceDateKey)) {
    return empty(snapshot, { status: "input_unbuildable", missing: ["fecha de referencia"] }, "La fecha de referencia no es válida.", []);
  }
  const profile = state.profile;
  if (!profile) {
    return empty(snapshot, { status: "not_ready", reasons: ["profile_missing"] }, "Completa el perfil nutricional para comparar.", [NOT_READY_TEXT.profile_missing]);
  }
  const built = buildWeeklyStrategyInput(profile, referenceDateKey);
  if (!built.ok) {
    const readiness: ComparisonReadiness = { status: "input_unbuildable", missing: built.missing };
    return empty(snapshot, readiness, "No se puede construir la simulación v4.", [`Faltan o no son válidos: ${built.missing.join(", ")}.`]);
  }

  const windows = { weight: windowEndingOn(referenceDateKey, WEIGHT_WINDOW_DAYS), intake: windowEndingOn(referenceDateKey, INTAKE_WINDOW_DAYS) };
  const calibration = profile.adaptiveCalibrationStartedAt ?? null;
  const remoteGoals: ReadonlyMap<string, SanitizedRemoteGoalRow> = goalsHistory.status === "ready" ? goalsHistory.goalsByDate : new Map();
  const history = goalsHistory.status === "ready" ? historicalGoals(windows.weight, referenceDateKey, state, remoteGoals) : null;
  const historyByDate = new Map((history ?? []).map((d) => [d.date, d]));

  // ── v3.1 vigente ──
  const projection = projectV31(profile, state, referenceDateKey);
  const dailyKcal = new Map<string, number>();
  for (const e of state.foodLog) dailyKcal.set(e.date, (dailyKcal.get(e.date) ?? 0) + e.kcal);
  const v31DailyKcal = filterEntriesFromCalibrationStart(Array.from(dailyKcal, ([date, kcal]) => ({ date, kcal })), calibration);
  const v31Diagnostics = getAdaptiveDiagnostics({
    goal: profile.goal,
    weightLog: filterEntriesFromCalibrationStart(state.weightLog, calibration),
    dailyKcal: v31DailyKcal,
    referenceDate: referenceDateKey,
    initialTdeeKcal: calcSummary(profile).tdee,
    currentTargetKcal: projection[0].kcal,
    lastAdjustmentDecisionAt: state.lastAdjustmentDecisionAt ?? null,
    calibrationStartedAt: calibration,
  });
  const pending = state.pendingAdjustmentProposal;
  const v31: V31Block = {
    adjustmentKcal: profile.adaptiveKcalOffsetKcal ?? 0,
    today: { computed: projection[0], stored: historyByDate.get(referenceDateKey)?.targets ? historyByDate.get(referenceDateKey)! : null },
    projection,
    weeklyKcal: projection.reduce((s, d) => s + d.kcal, 0),
    history,
    decision: v31Diagnostics.decision,
    coverage: calcIntakeCoverage(v31DailyKcal, referenceDateKey, INTAKE_WINDOW_DAYS),
    pendingProposal: pending && pending.status === "pending" ? { deltaKcal: pending.deltaKcal, reason: pending.reason } : null,
  };

  // ── v4 simulada ──
  const strategy = planWeeklyStrategyReadOnly(built.input);
  const v4: V4Block = {
    strategy,
    weeklyKcal: strategy.status === "ok" ? strategy.weeklyPlan.energy.roundedWeeklyKcalTarget : null,
    days: v4Days(strategy),
  };

  const signals: ReviewSignals = {
    weightTrend: calculateWeightTrendReadOnly(buildWeightTrendInput(state.weightLog, referenceDateKey, calibration)),
    intakeCoverage: calculateIntakeCoverageReadOnly(
      buildIntakeCoverageInput(state.foodLog, referenceDateKey, calibration, (d) => historyByDate.get(d)?.targets?.kcal ?? null),
    ),
  };

  // ── Calidad de los datos ──
  const completeness = assessFoodLogCompleteness(state.foodLog, windows.intake, foodLogEvidence);
  const composition = describeDiaryComposition(state.foodLog, windows.intake);
  const integrityReport = evaluateDiaryNutrientCoverageReadOnly(buildDiaryIntegrityInput(
    state.foodLog.filter((e) => calibration === null || e.date >= calibration),
    windows.intake,
    { dailyReliabilityThreshold: INTEGRITY_POLICY.dailyReliabilityThreshold, provisionalKcalFractionThreshold: INTEGRITY_POLICY.provisionalKcalFractionThreshold },
  ));
  const integrityGate = evaluateGate(integrityReport, completeness);

  const notReady: NotReadyReason[] = [];
  if (goalsHistory.status === "loading") notReady.push("goals_history_loading");
  if (goalsHistory.status === "error") notReady.push("goals_history_error");
  if (completeness.status !== "complete") notReady.push("food_log_completeness_unknown");
  const readiness: ComparisonReadiness = notReady.length > 0 ? { status: "not_ready", reasons: notReady } : { status: "ready" };

  // ── Revisión v4: solo con una entrada acreditada ──
  let coordinator: AdaptiveReviewResult | null = null;
  const baselineWeekly = v4.weeklyKcal ?? v31.weeklyKcal;
  if (readiness.status === "ready") {
    coordinator = evaluateAdaptiveReviewReadOnly({
      referenceDateKey,
      baseline: {
        weeklyKcalTargetInForce: baselineWeekly,
        // Tokens sintéticos: solo trazabilidad. No prueban que nada siga vigente.
        targetVersionId: `comparison:target:${baselineWeekly}`,
        strategyVersionId: "comparison:strategy",
        calibrationBaselineDateKey: calibration,
      },
      strategy,
      weightTrend: signals.weightTrend,
      intakeCoverage: signals.intakeCoverage,
      exercisePerformance: evaluateExercisePerformanceReadOnly(buildExercisePerformanceInput(state, referenceDateKey)),
      reviewHistory: buildReviewHistory(state),
    });
  }

  let proposal: HypotheticalProposal | null = null;
  if (coordinator?.status === "adjustment_proposal") {
    const nextAdjustment = v31.adjustmentKcal + coordinator.deltaKcalPerDay;
    const replanInput = buildWeeklyStrategyInput(profile, referenceDateKey, nextAdjustment);
    proposal = {
      deltaKcalPerDay: coordinator.deltaKcalPerDay,
      currentWeeklyKcal: coordinator.currentWeeklyKcalTarget,
      proposedWeeklyKcal: coordinator.proposedWeeklyKcalTarget,
      v4Days: replanInput.ok ? v4Days(planWeeklyStrategyReadOnly(replanInput.input)) : null,
      v31Days: projectV31({ ...profile, adaptiveKcalOffsetKcal: nextAdjustment }, state, referenceDateKey),
    };
  }

  return {
    referenceDateKey,
    usesSimulatedDate: Boolean(state.debugDate),
    readiness,
    windows,
    v31,
    v4,
    signals,
    coordinator,
    integrityReport,
    integrityGate,
    completeness,
    composition,
    proposal,
    differences: explainDifferences({ state, v31, v4, signals, coordinator, composition, history }),
    presentation: present(readiness, coordinator, integrityGate),
  };
}
