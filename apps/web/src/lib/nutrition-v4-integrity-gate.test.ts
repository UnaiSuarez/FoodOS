// Puerta experimental de integridad: cuenta los días que son fiables para kcal Y no provisionales en la MISMA
// fecha. Ventana completa de 28 días, peso y objetivos suficientes; datos ficticios.
import { describe, expect, it } from "vitest";
import type { FoodLogEntry } from "@foodos/types";
import { buildPlanLogEntry } from "./food-log-entries";
import { buildNutritionComparison, INTEGRITY_POLICY, type ComparisonSnapshot } from "./nutrition-v4-comparison";
import { REF, entry, ledger, profile, stateWith, weighed, weights } from "./nutrition-v4-comparison.fixtures";
import { calcDailyTargets, isGymDay } from "./nutrition";
import { addDaysToDateKey, dateFromKey } from "./utils";

const p = profile({ adaptiveKcalOffsetKcal: -100 });
const target = (date: string) => calcDailyTargets(p, isGymDay(p, dateFromKey(date)), "balanced").kcal;
let n = 0;

/** Día NO fiable y a la vez provisional: una comida pesada más un plato rápido (10 %) del planificador. */
function withQuickMeal(date: string): FoodLogEntry[] {
  const kcal = target(date);
  const quick = Math.round(kcal * 0.1);
  return [weighed(date, kcal - quick), buildPlanLogEntry({
    id: `00000000-0000-4000-a000-${String(++n).padStart(12, "0")}`, date, time: "21:00", title: "Plato rápido ficticio",
    macros: { kcal: quick, protein: 8, carbs: 20, fat: 5 }, mealType: "dinner",
  })];
}
/** Día fiable pero provisional: el mismo alimento sin declarar la cantidad. */
const unweighed = (date: string): FoodLogEntry[] => [entry({ ...weighed(date, target(date)), quantityConfidence: undefined })];
const valid = (date: string): FoodLogEntry[] => [weighed(date, target(date))];

function compare(invalidDays: number, invalid: (date: string) => FoodLogEntry[], over: Partial<ComparisonSnapshot> = {}) {
  const foodLog = Array.from({ length: 28 }, (_, i) => addDaysToDateKey(REF, -i)).flatMap((date, i) => (i < invalidDays ? invalid(date) : valid(date)));
  const state = stateWith({ profile: p, weightLog: weights(29, 0.03), nutritionGoalsHistory: ledger(p, 29), foodLog, debugDate: REF });
  return buildNutritionComparison({ state, referenceDateKey: REF, sessionHydrated: true, goalsHistory: { status: "ready", goalsByDate: new Map() }, foodLogEvidence: { mode: "device" }, ...over });
}

describe("puerta de integridad: recuento exacto sobre 28 días (parámetro experimental 0,85)", () => {
  it("el parámetro y el denominador no cambian", () => {
    expect(INTEGRITY_POLICY).toMatchObject({ minReliableNonProvisionalFraction: 0.85, calibration: "uncalibrated", dailyReliabilityThreshold: 0.8, provisionalKcalFractionThreshold: 0.25 });
    expect(compare(0, valid).integrityGate!.windowDays).toBe(28);
  });

  it("24 de 28 válidos, con 4 días a la vez no fiables y provisionales: cuenta 24 y pasa (antes contaba 20 y bloqueaba)", () => {
    const c = compare(4, withQuickMeal);
    expect(c.readiness).toEqual({ status: "ready" });
    expect(c.coordinator?.status).toBe("adjustment_proposal");
    expect(c.integrityReport).toMatchObject({ status: "evaluated", provisionalDays: 4 });
    expect(c.integrityGate!.status).toBe("passed");
    expect(c.integrityGate).toHaveProperty("reliableNonProvisionalDays", 24);
    expect(c.integrityGate!.reasons).toEqual([]);
    expect(c.presentation.headline).toContain("Propuesta HIPOTÉTICA");
  });

  it.each([["no fiables y provisionales", withQuickMeal], ["fiables pero provisionales", unweighed]])("23 de 28 válidos (5 días %s): bloquea", (_name, invalid) => {
    const c = compare(5, invalid);
    expect(c.coordinator?.status).toBe("adjustment_proposal");
    expect(c.integrityGate!.status).toBe("blocked");
    expect(c.integrityGate).toHaveProperty("reliableNonProvisionalDays", 23);
    expect(c.integrityGate!.reasons.join(" ")).toContain("23 de 28");
    expect(c.presentation.headline).toMatch(/habría propuesto .* no es verificable/);
  });

  it("completitud desconocida: sigue bloqueada aunque el recuento disponible llegue a 24", () => {
    const c = compare(4, withQuickMeal, {
      foodLogEvidence: { mode: "account", read: { status: "ready", remoteIds: ["99999999-0000-4000-8000-000000000000"], exact: true } },
    });
    expect(c.readiness).toEqual({ status: "not_ready", reasons: ["food_log_completeness_unknown"] });
    expect(c.integrityGate!.status).toBe("not_evaluable");
    expect(c.integrityGate).toHaveProperty("reliableNonProvisionalDays", 24);
    expect(c.coordinator).toBeNull();
    expect(c.proposal).toBeNull();
    expect(c.presentation.tone).toBe("blocked");
  });

  it("la cobertura del registro de comidas es otra medida: sigue completa aunque la integridad bloquee", () => {
    const c = compare(5, withQuickMeal);
    expect(c.signals!.intakeCoverage).toMatchObject({ status: "evaluated", loggedDays: 28, plausibleDays: 28, plausibleCoverageFraction: 1 });
    expect(c.integrityGate!.status).toBe("blocked");
  });
});
