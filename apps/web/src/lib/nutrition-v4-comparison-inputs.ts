// Comparación v3.1 ↔ v4 (solo lectura) — adaptadores PUROS desde el estado real
// de la app a las entradas de los kernels. No importan el paquete de kernels, no
// leen red ni almacenamiento y no mutan lo que reciben.
// Contrato: docs/NUTRITION_V4_COMPARISON.md (fases B1/B2 del contrato de integración).

import type {
  AdaptiveReviewHistory,
  DayLabel,
  ExercisePerformanceInput,
  FoodLogEntry,
  FoodOSState,
  GoalMode,
  IntakeLoggingCoverageInput,
  PhysicalProfile,
  WeeklyStrategyGoalInput,
  WeeklyStrategyInput,
  WeightEntry,
  WeightTrendEstimateInput,
} from "@foodos/types";
import { calcSummary, isGymDay } from "./nutrition";
import { buildDiaryIntegrityInput } from "./nutrition-v4-adapter";
import { addDaysToDateKey, dateFromKey, ensureUuid } from "./utils";

/** Ventanas de la política de revisión (paridad con v3.1): ambas inclusivas y terminadas en la fecha de referencia. */
export const WEIGHT_WINDOW_DAYS = 29;
export const INTAKE_WINDOW_DAYS = 28;
/** Límite con el que `pullState` lee el diario (data-layer.ts). */
export const FOOD_LOG_PULL_LIMIT = 500;

export interface DateWindow {
  startDateKey: string;
  endDateKey: string;
}

export function windowEndingOn(referenceDateKey: string, days: number): DateWindow {
  return { startDateKey: addDaysToDateKey(referenceDateKey, -(days - 1)), endDateKey: referenceDateKey };
}

export function datesIn(window: DateWindow): string[] {
  const out: string[] = [];
  for (let d = window.startDateKey; d <= window.endDateKey; d = addDaysToDateKey(d, 1)) out.push(d);
  return out;
}

const inWindow = (date: string, w: DateWindow) => date >= w.startDateKey && date <= w.endDateKey;
const fromCalibration = (date: string, calibration: string | null) => calibration === null || date >= calibration;

// ─── Estrategia semanal ─────────────────────────────────────────────────

/** HIPÓTESIS DE COMPARACIÓN (D1c): equivalencia energética con el objetivo actual, no una prioridad elegida. */
export const COMPARISON_GOAL_MAPPING: Record<GoalMode, WeeklyStrategyGoalInput> = {
  fat_loss: { goalIntent: "priority_driven", priority: "fat_loss_max" },
  recomp: { goalIntent: "priority_driven", priority: "balanced" },
  muscle_gain: { goalIntent: "priority_driven", priority: "muscle_gain_lean" },
  maintain: { goalIntent: "maintain" },
};

export type StrategyInputOutcome = { ok: true; input: WeeklyStrategyInput } | { ok: false; missing: string[] };

const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;

/**
 * `adjustmentKcal` se pasa aparte para poder replanificar la propuesta
 * hipotética sin tocar el perfil. Prioridad de 5 niveles, autoinforme de
 * seguridad, confirmaciones de fuerza y preferencia de macros NO existen en la
 * app (o no tienen canal en v4): se omiten, nunca se inventan.
 */
export function buildWeeklyStrategyInput(
  profile: PhysicalProfile,
  referenceDateKey: string,
  adjustmentKcal: number = profile.adaptiveKcalOffsetKcal ?? 0,
): StrategyInputOutcome {
  const missing: string[] = [];
  if (!positive(profile.weightKg)) missing.push("peso");
  if (!positive(profile.heightCm)) missing.push("altura");
  if (!positive(profile.age)) missing.push("edad");
  if (profile.sex !== "male" && profile.sex !== "female") missing.push("sexo");
  const goal = Object.prototype.hasOwnProperty.call(COMPARISON_GOAL_MAPPING, profile.goal) ? COMPARISON_GOAL_MAPPING[profile.goal] : undefined;
  if (!goal) missing.push("objetivo");
  if (missing.length > 0 || !goal) return { ok: false, missing };

  const { tdee } = calcSummary(profile);
  if (!positive(tdee)) return { ok: false, missing: ["gasto diario estimado (TDEE)"] };

  const days = Array.from({ length: 7 }, (_, i) => {
    const dateKey = addDaysToDateKey(referenceDateKey, i);
    // HIPÓTESIS DE COMPARACIÓN (D2c): día de gym ⇒ "strength"; el resto ⇒ "rest". No es fuerza confirmada.
    const label: DayLabel = isGymDay(profile, dateFromKey(dateKey)) ? "strength" : "rest";
    return { dateKey, label };
  });

  return {
    ok: true,
    input: {
      weightKg: profile.weightKg,
      heightCm: profile.heightCm,
      age: profile.age,
      sex: profile.sex,
      bodyFatPct: profile.bodyFatPct ?? null,
      bodyFatSource: profile.bodyFatSource ?? null,
      tdeeKcal: tdee,
      currentAverageDailyEnergyAdjustmentKcal: adjustmentKcal,
      goal,
      days,
    },
  };
}

// ─── Peso e ingesta ─────────────────────────────────────────────────────

/** Sin deduplicar a propósito: una fecha repetida debe llegar al kernel como entrada inválida. */
export function buildWeightTrendInput(weightLog: readonly WeightEntry[], referenceDateKey: string, calibration: string | null): WeightTrendEstimateInput {
  const window = windowEndingOn(referenceDateKey, WEIGHT_WINDOW_DAYS);
  return {
    ...window,
    measurements: weightLog
      .filter((e) => inWindow(e.date, window) && fromCalibration(e.date, calibration))
      .map((e) => ({ dateKey: e.date, kg: e.kg })),
  };
}

/** Total de kcal por día: sin filas sintéticas (por entrada, nunca por día). La calibración filtra registros sin acortar la ventana. */
export function buildIntakeCoverageInput(
  foodLog: readonly FoodLogEntry[],
  referenceDateKey: string,
  calibration: string | null,
  targetKcalFor: (dateKey: string) => number | null,
): IntakeLoggingCoverageInput {
  const window = windowEndingOn(referenceDateKey, INTAKE_WINDOW_DAYS);
  const totals = new Map<string, number>();
  for (const e of foodLog) {
    if (e.synthetic === true || !inWindow(e.date, window) || !fromCalibration(e.date, calibration)) continue;
    totals.set(e.date, (totals.get(e.date) ?? 0) + e.kcal);
  }
  return {
    ...window,
    records: [...totals.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([dateKey, loggedKcal]) => {
        const target = targetKcalFor(dateKey);
        return { dateKey, loggedKcal, targetKcalForDay: positive(target) ? target : null };
      }),
  };
}

// ─── Historial de revisión y ejercicio ──────────────────────────────────

export function buildReviewHistory(state: FoodOSState): AdaptiveReviewHistory {
  const pending = state.pendingAdjustmentProposal;
  if (pending && pending.status === "pending") return { pendingProposalId: pending.id, lastResolvedOnDateKey: null };
  return { pendingProposalId: null, lastResolvedOnDateKey: state.lastAdjustmentDecisionAt ?? null };
}

/** Contexto NO decisional. Solo músculos primarios; las sesiones antiguas sin series llegan con la lista vacía. */
export function buildExercisePerformanceInput(state: FoodOSState, referenceDateKey: string): ExercisePerformanceInput {
  const window = windowEndingOn(referenceDateKey, INTAKE_WINDOW_DAYS);
  return {
    ...window,
    sessions: (state.workoutLog ?? [])
      .filter((s) => inWindow(s.date, window))
      .map((s) => ({
        sessionId: s.id,
        dateKey: s.date,
        durationMin: positive(s.durationMin) ? s.durationMin : null,
        exercises: (s.completedExercises ?? []).map((ex) => ({
          exerciseId: ex.exerciseId,
          primaryMuscles: ex.muscles ?? [],
          secondaryMuscles: [],
          sets: (ex.sets ?? []).map((set) => ({
            reps: set.reps,
            externalLoadKg: set.weight ?? null,
            done: set.done,
            type: set.type ?? "normal",
            rir: set.rir ?? null,
          })),
        })),
      })),
  };
}

// ─── Completitud de la lectura del diario ───────────────────────────────

/** Resultado de leer del servidor TODOS los identificadores del diario dentro de la ventana. */
export type FoodLogWindowRead =
  | { status: "loading" }
  | { status: "error"; error: string }
  | { status: "ready"; remoteIds: readonly string[]; exact: boolean };

export type FoodLogSourceEvidence = { mode: "device" } | { mode: "account"; read: FoodLogWindowRead };

export type FoodLogCompleteness =
  | { status: "complete"; basis: "device_only" | "verified_against_server_read"; detail: string }
  | {
      status: "completeness_unknown";
      cause: "read_pending" | "read_failed" | "read_partial" | "server_rows_missing" | "pull_limit_may_cut_first_day";
      detail: string;
    };

const unknown = (cause: Extract<FoodLogCompleteness, { status: "completeness_unknown" }>["cause"], detail: string): FoodLogCompleteness =>
  ({ status: "completeness_unknown", cause, detail });

/**
 * - En cualquier modo: si hay 500 filas o más y ninguna es ESTRICTAMENTE
 *   anterior al inicio de la ventana, el corte de la lectura puede haber partido
 *   el primer día: completitud desconocida. Tampoco la levanta una coincidencia
 *   con el servidor, porque una sincronización completa posterior a una lectura
 *   cortada elimina del servidor las filas que no se cargaron (syncTable).
 * - Con cuenta, además: el total del estado local mezcla filas remotas y locales
 *   y NO acredita nada. Hace falta una lectura exacta de la ventana en el
 *   servidor cuyos identificadores estén TODOS en el diario cargado.
 */
export function assessFoodLogCompleteness(
  foodLog: readonly FoodLogEntry[],
  window: DateWindow,
  evidence: FoodLogSourceEvidence,
): FoodLogCompleteness {
  const reachesLimit = foodLog.length >= FOOD_LOG_PULL_LIMIT && !foodLog.some((e) => e.date < window.startDateKey);

  const limitDetail = `Hay ${foodLog.length} filas y ninguna es anterior al ${window.startDateKey}: un corte en ${FOOD_LOG_PULL_LIMIT} filas puede haber partido ese primer día.`;

  if (evidence.mode === "device") {
    if (reachesLimit) return unknown("pull_limit_may_cut_first_day", limitDetail);
    return { status: "complete", basis: "device_only", detail: "Completo solo respecto a lo guardado en este dispositivo; no hay servidor contra el que comprobarlo." };
  }

  const read = evidence.read;
  if (read.status === "loading") return unknown("read_pending", "Todavía se está leyendo el diario de la ventana en el servidor.");
  if (read.status === "error") return unknown("read_failed", `No se pudo leer el diario de la ventana en el servidor: ${read.error}`);
  if (!read.exact) return unknown("read_partial", "La lectura del servidor no devolvió todas las filas de la ventana.");

  const local = new Set(foodLog.map((e) => ensureUuid(e.id).toLowerCase()));
  const missing = read.remoteIds.filter((id) => !local.has(id.toLowerCase())).length;
  if (missing > 0) {
    const cut = reachesLimit ? ` El diario cargado llega al límite de ${FOOD_LOG_PULL_LIMIT} filas: el corte puede haber partido el primer día.` : "";
    return unknown("server_rows_missing", `${missing} de ${read.remoteIds.length} filas del servidor en la ventana no están en el diario cargado.${cut}`);
  }
  if (reachesLimit) return unknown("pull_limit_may_cut_first_day", `${limitDetail} Que el servidor coincida ahora no lo descarta.`);
  return { status: "complete", basis: "verified_against_server_read", detail: `Las ${read.remoteIds.length} filas que el servidor tiene en la ventana están en el diario cargado.` };
}

// ─── Composición del diario ─────────────────────────────────────────────

export type DiaryEntryKind =
  | "synthetic"
  | "recipe_or_planner"
  | "composed_dish"
  | "estimated"
  | "unknown_value"
  | "labeled"
  | "derived"
  | "unlabeled";

/** Usa la misma lectura de procedencia que alimenta el informe de integridad (nutrition-v4-adapter). */
export function classifyDiaryEntry(entry: FoodLogEntry): DiaryEntryKind {
  if (entry.synthetic === true) return "synthetic";
  if (entry.source === "recipe") return "recipe_or_planner";
  if (entry.source === "manual" && (entry.consumedIngredients?.length ?? 0) > 0) return "composed_dish";
  const [read] = buildDiaryIntegrityInput([entry], { startDateKey: entry.date, endDateKey: entry.date }, {
    dailyReliabilityThreshold: 0, provisionalKcalFractionThreshold: 0,
  }).entries;
  const status = read?.nutrients.kcal?.status;
  if (status === "estimated") return "estimated";
  if (status === "unknown") return "unknown_value";
  if (status === "known_zero" || status === "known_nonzero") return "labeled";
  if (status === "recipe_derived" || status === "imputed") return "derived";
  return "unlabeled";
}

export interface DiaryComposition {
  windowDays: number;
  daysWithRealEntries: number;
  daysOnlySynthetic: number;
  daysWithoutEntries: number;
  entries: number;
  byKind: Record<DiaryEntryKind, number>;
}

export function describeDiaryComposition(foodLog: readonly FoodLogEntry[], window: DateWindow): DiaryComposition {
  const byKind: Record<DiaryEntryKind, number> = {
    synthetic: 0, recipe_or_planner: 0, composed_dish: 0, estimated: 0, unknown_value: 0, labeled: 0, derived: 0, unlabeled: 0,
  };
  const real = new Set<string>();
  const synthetic = new Set<string>();
  let entries = 0;
  for (const e of foodLog) {
    if (!inWindow(e.date, window)) continue;
    entries++;
    const kind = classifyDiaryEntry(e);
    byKind[kind]++;
    (kind === "synthetic" ? synthetic : real).add(e.date);
  }
  const windowDays = datesIn(window).length;
  const onlySynthetic = [...synthetic].filter((d) => !real.has(d)).length;
  return {
    windowDays,
    daysWithRealEntries: real.size,
    daysOnlySynthetic: onlySynthetic,
    daysWithoutEntries: windowDays - real.size - onlySynthetic,
    entries,
    byKind,
  };
}
