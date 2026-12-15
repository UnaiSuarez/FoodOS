// Nutrition V4 (modo QA) — los objetivos de las cuentas habilitadas desde el servidor y la propuesta que se les
// puede ofrecer. PURO: no lee red ni almacenamiento. Las cuentas sin V4 siguen exactamente en V3.1.
// Ver docs/NUTRITION_V4_QA.md.
import type { DailyTargets, FoodOSState, MacroPreference, PhysicalProfile, WeeklyStrategyResult } from "@foodos/types";
import { sanitizeFoodLogProvenance } from "./food-log-provenance";
import { calcDailyTargets, isGymDay, migrateLegacyTrainingActivity, NUTRITION_ENGINE_VERSION } from "./nutrition";
import { buildNutritionComparison, type ComparisonSnapshot } from "./nutrition-v4-comparison";
import { buildWeeklyStrategyInput } from "./nutrition-v4-comparison-inputs";
import { NUTRITION_V4_VERSION } from "./nutrition-v4-flag";
import { planWeeklyStrategyReadOnly } from "./nutrition-v4-review-gateway";
import { addDaysToDateKey, dateFromKey } from "./utils";

export interface V4DayTargets { kcal: number; protein: number; carbs: number; fat: number }
/** Claves: día ISO de la semana, «1» = lunes … «7» = domingo (el mismo formato que guarda el servidor). */
export type V4Week = Record<string, V4DayTargets>;

export interface V4WeekPlan {
  status: WeeklyStrategyResult["status"] | "input_unbuildable";
  days: V4Week | null;
  weeklyKcal: number | null;
}

const isoDay = (dateKey: string) => ((dateFromKey(dateKey).getDay() + 6) % 7) + 1;

/**
 * Estrategia V4 de la semana natural (lunes a domingo) de `dateKey`. Se ancla al lunes para que el objetivo de
 * un día no dependa de cuándo se calcula.
 */
export function v4WeekPlan(profile: PhysicalProfile, adjustmentKcal: number, dateKey: string): V4WeekPlan {
  const built = buildWeeklyStrategyInput(profile, addDaysToDateKey(dateKey, 1 - isoDay(dateKey)), adjustmentKcal);
  if (!built.ok) return { status: "input_unbuildable", days: null, weeklyKcal: null };
  const strategy = planWeeklyStrategyReadOnly(built.input);
  if (strategy.status !== "ok") return { status: strategy.status, days: null, weeklyKcal: null };
  const days: V4Week = {};
  for (const d of strategy.weeklyPlan.days) {
    days[String(isoDay(d.dateKey))] = {
      kcal: d.distributedKcalTarget,
      protein: d.allocation.protein.assignedG,
      carbs: d.allocation.carbs.assignedG,
      fat: d.allocation.fat.assignedG,
    };
  }
  return { status: "ok", days, weeklyKcal: strategy.weeklyPlan.energy.roundedWeeklyKcalTarget };
}

export type PlannedTargets = DailyTargets & { calculationVersion: string };

/**
 * Objetivo de una fecha: V4 para una cuenta habilitada con plan ejecutable; en cualquier otro caso, V3.1. Si V4
 * no puede generar un plan seguro se muestran las cifras V3.1 con SU versión (el servidor no deja que pisen un
 * objetivo V4 ya guardado).
 */
export function plannedTargets(
  state: Pick<FoodOSState, "nutritionV4">,
  profile: PhysicalProfile,
  dateKey: string,
  macroPreference: MacroPreference | undefined,
): PlannedTargets {
  const gymDay = isGymDay(profile, dateFromKey(dateKey));
  if (state.nutritionV4) {
    const day = v4WeekPlan(profile, state.nutritionV4.adjustmentKcal, dateKey).days?.[String(isoDay(dateKey))];
    if (day) return { ...day, dayType: gymDay ? "gym" : "rest", calculationVersion: NUTRITION_V4_VERSION };
  }
  return { ...calcDailyTargets(profile, gymDay, macroPreference), calculationVersion: NUTRITION_ENGINE_VERSION };
}

/** Columnas del perfil que el servidor usa como base del cálculo (fn_nutrition_v4_basis). */
export interface V4ServerBasis {
  age: number | null; sex: string | null; heightCm: number | null; weightKg: number | null;
  bodyFatPct: number | null; bodyFatSource: string | null; activityLevel: string | null;
  activityModelVersion: string | null; goal: string | null; gymDays: number[] | null;
  trainingActivity: Record<string, unknown> | null;
}

/** El perfil con el que se calcula una propuesta es el del SERVIDOR: es el que respalda el token de base. */
export function profileFromBasis(basis: V4ServerBasis, local: PhysicalProfile): PhysicalProfile {
  return {
    ...local,
    age: Number(basis.age),
    sex: basis.sex as PhysicalProfile["sex"],
    heightCm: Number(basis.heightCm),
    weightKg: Number(basis.weightKg),
    bodyFatPct: basis.bodyFatPct != null ? Number(basis.bodyFatPct) : null,
    bodyFatSource: (basis.bodyFatSource as PhysicalProfile["bodyFatSource"]) ?? null,
    activityLevel: basis.activityLevel as PhysicalProfile["activityLevel"],
    activityModelVersion: (basis.activityModelVersion as PhysicalProfile["activityModelVersion"]) ?? "legacy_total_pal",
    goal: basis.goal as PhysicalProfile["goal"],
    gymDays: basis.gymDays ?? [],
    trainingActivity: basis.trainingActivity ? migrateLegacyTrainingActivity(basis.trainingActivity) : undefined,
  };
}

export interface V4EvidenceRows {
  food: Array<{ id: string; d: string; kcal: number; protein: number; carbs: number; fat: number; source: string; prov: unknown }>;
  weights: Array<{ d: string; kg: number }>;
}

/**
 * Diario y pesajes de la ventana [referencia − 28 días, referencia] tal como los tiene este dispositivo. El
 * servidor calcula la huella de estas filas y la de las suyas (fn_nutrition_v4_evidence_digest): si no coinciden
 * no hay propuesta, y al aceptar vuelve a comprobarla. Es un superconjunto de lo que usa el cálculo (ventanas de
 * 28 y 29 días).
 */
export function v4EvidenceRows(state: Pick<FoodOSState, "foodLog" | "weightLog">, referenceDateKey: string): V4EvidenceRows {
  const from = addDaysToDateKey(referenceDateKey, -28);
  const inWindow = (date: string) => date >= from && date <= referenceDateKey;
  return {
    food: state.foodLog.filter((e) => inWindow(e.date)).map((e) => ({
      id: e.id, d: e.date, kcal: e.kcal, protein: e.protein, carbs: e.carbs, fat: e.fat, source: e.source,
      prov: sanitizeFoodLogProvenance(e),
    })),
    weights: (state.weightLog ?? []).filter((w) => inWindow(w.date)).map((w) => ({ d: w.date, kg: w.kg })),
  };
}

export type V4ProposalDraft =
  | {
      offerable: true;
      deltaKcal: number;
      currentWeeklyKcal: number;
      proposedWeeklyKcal: number;
      days: V4Week;
      evidence: Record<string, unknown>;
    }
  | { offerable: false; headline: string; reasons: string[] };

/**
 * Reutiliza la comparación de solo lectura. Solo hay algo que ofrecer si el motor propone un ajuste, la
 * entrada está acreditada, la puerta EXPERIMENTAL de integridad (85 %) pasa y el plan resultante es ejecutable.
 */
export function draftV4Proposal(
  snapshot: ComparisonSnapshot,
  server: { adjustmentKcal: number; lastDecisionOn: string | null; basis: V4ServerBasis },
): V4ProposalDraft {
  const local = snapshot.state.profile;
  if (!local) return { offerable: false, headline: "Completa el perfil nutricional.", reasons: [] };
  const profile = { ...profileFromBasis(server.basis, local), adaptiveKcalOffsetKcal: server.adjustmentKcal };
  const comparison = buildNutritionComparison({
    ...snapshot,
    state: { ...snapshot.state, profile, pendingAdjustmentProposal: null, lastAdjustmentDecisionAt: server.lastDecisionOn },
  });
  const refuse = (headline: string, reasons: string[]): V4ProposalDraft => ({ offerable: false, headline, reasons });
  const { coordinator, integrityGate, readiness, presentation } = comparison;
  if (readiness.status !== "ready" || coordinator?.status !== "adjustment_proposal") {
    return refuse(presentation.headline, presentation.details);
  }
  if (integrityGate?.status !== "passed") {
    return refuse("V4 no ofrece el ajuste: la calidad del registro no es verificable.", integrityGate?.reasons ?? []);
  }
  const current = v4WeekPlan(profile, server.adjustmentKcal, snapshot.referenceDateKey);
  const next = v4WeekPlan(profile, server.adjustmentKcal + coordinator.deltaKcalPerDay, snapshot.referenceDateKey);
  if (!current.days || !next.days || current.weeklyKcal === null || next.weeklyKcal === null) {
    return refuse("V4 no ofrece el ajuste: el plan resultante no supera los límites de seguridad.", [`Estado del plan: ${next.status}.`]);
  }
  return {
    offerable: true,
    deltaKcal: coordinator.deltaKcalPerDay,
    currentWeeklyKcal: current.weeklyKcal,
    proposedWeeklyKcal: next.weeklyKcal,
    days: next.days,
    evidence: {
      reasons: presentation.details,
      referenceDateKey: snapshot.referenceDateKey,
      integrityPolicy: integrityGate.policy,
      reliableNonProvisionalDays: integrityGate.reliableNonProvisionalDays,
      windowDays: integrityGate.windowDays,
    },
  };
}
