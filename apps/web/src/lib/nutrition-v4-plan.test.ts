// Nutrition V4 (QA): plan diario, borrador de propuesta y vuelta a V3.1. Datos ficticios.
import { describe, expect, it } from "vitest";
import type { FoodLogEntry } from "@foodos/types";
import { calcDailyTargets, isGymDay, NUTRITION_ENGINE_VERSION } from "./nutrition";
import type { ComparisonSnapshot } from "./nutrition-v4-comparison";
import { missingEvidenceState, profile, REF, remoteGoals, sufficientState } from "./nutrition-v4-comparison.fixtures";
import { NUTRITION_V4_VERSION } from "./nutrition-v4-flag";
import { draftV4Proposal, plannedTargets, v4EvidenceRows, v4WeekPlan, type V4ServerBasis } from "./nutrition-v4-plan";
import { addDaysToDateKey, dateFromKey } from "./utils";

const basis = (p = profile()): V4ServerBasis => ({
  age: p.age, sex: p.sex, heightCm: p.heightCm, weightKg: p.weightKg, bodyFatPct: null, bodyFatSource: null,
  activityLevel: p.activityLevel, activityModelVersion: null, goal: p.goal, gymDays: p.gymDays, trainingActivity: null,
});
const snapshot = (state = sufficientState()): ComparisonSnapshot => ({
  state,
  referenceDateKey: REF,
  sessionHydrated: true,
  goalsHistory: { status: "ready", goalsByDate: remoteGoals(state.nutritionGoalsHistory) },
  foodLogEvidence: { mode: "account", read: { status: "ready", exact: true, remoteIds: state.foodLog.map((e) => e.id) } },
});
const server = { adjustmentKcal: 0, lastDecisionOn: null, basis: basis() };
const weekOf = (date: string) => Array.from({ length: 7 }, (_, i) => addDaysToDateKey(date, i));

describe("v4EvidenceRows", () => {
  it("envía solo el diario y los pesajes de la ventana, con la procedencia saneada y el origen tal como se guarda", () => {
    const state = sufficientState();
    const from = addDaysToDateKey(REF, -28);
    const rows = v4EvidenceRows(state, REF);
    expect(rows.food.length).toBeGreaterThan(0);
    expect(rows.food.every((r) => r.d >= from && r.d <= REF)).toBe(true);
    expect(rows.weights.every((w) => w.d >= from && w.d <= REF)).toBe(true);
    expect(rows.food.length).toBe(state.foodLog.filter((e) => e.date >= from && e.date <= REF).length);

    const old = { ...state.foodLog[0], id: "fuera", date: addDaysToDateKey(REF, -29) };
    const future = { ...state.foodLog[0], id: "futuro", date: addDaysToDateKey(REF, 1) };
    const withOutside = v4EvidenceRows({ ...state, foodLog: [...state.foodLog, old, future] }, REF);
    expect(withOutside.food.map((r) => r.id)).not.toContain("fuera");
    expect(withOutside.food.map((r) => r.id)).not.toContain("futuro");
    // Una comida editada cambia lo que se envía.
    const edited = v4EvidenceRows({ ...state, foodLog: state.foodLog.map((e, i) => (i === 0 ? { ...e, kcal: e.kcal + 50 } : e)) }, REF);
    expect(JSON.stringify(edited)).not.toBe(JSON.stringify(rows));
  });
});

describe("v4EvidenceRows: procedencia", () => {
  it("una procedencia válida se envía idéntica a como está guardada (la huella del servidor la compara tal cual)", () => {
    const stored = {
      nutrientStatus: { kcal: "known_nonzero", protein: "known_nonzero", carbs: "known_nonzero", fat: "known_nonzero" },
      foodStateConfidence: "confirmed",
      quantityConfidence: { level: "high", declaredGrams: 300 },
    };
    const entry = { ...sufficientState().foodLog[0], date: REF, ...stored } as unknown as FoodLogEntry;
    const [row] = v4EvidenceRows({ foodLog: [entry], weightLog: [] }, REF).food;
    expect(row.prov).toEqual(stored);
  });
});

describe("plannedTargets", () => {
  it("sin V4 devuelve exactamente V3.1", () => {
    const p = profile({ adaptiveKcalOffsetKcal: -100 });
    for (const date of weekOf(REF)) {
      expect(plannedTargets({ nutritionV4: null }, p, date, "balanced")).toEqual({
        ...calcDailyTargets(p, isGymDay(p, dateFromKey(date)), "balanced"), calculationVersion: NUTRITION_ENGINE_VERSION,
      });
    }
  });

  it("con V4 usa su ajuste (no el offset V3.1) y el objetivo de un día no depende de cuándo se calcula", () => {
    const account = { revision: 1, adjustmentKcal: 0, lastDecisionOn: null };
    const p = profile({ adaptiveKcalOffsetKcal: -150 });
    const week = v4WeekPlan(p, 0, REF);
    expect(week.status).toBe("ok");
    expect(Object.values(week.days!).reduce((s, d) => s + d.kcal, 0)).toBe(week.weeklyKcal);
    for (let i = 0; i < 14; i++) {
      const date = addDaysToDateKey(REF, i);
      const t = plannedTargets({ nutritionV4: account }, p, date, "higher_fat");
      expect(t.calculationVersion).toBe(NUTRITION_V4_VERSION);
      expect(t.kcal).toBe(v4WeekPlan(p, 0, date).days![String(((dateFromKey(date).getDay() + 6) % 7) + 1)].kcal);
    }
    expect(v4WeekPlan(p, 100, REF).weeklyKcal).toBe(week.weeklyKcal! + 700);
  });

  it("si V4 no puede generar un plan seguro no inventa cifras V4", () => {
    const p = profile({ weightKg: 45, heightCm: 150, age: 70, sex: "female", goal: "fat_loss", activityLevel: "sedentary", gymDays: [] });
    const account = { revision: 1, adjustmentKcal: -600, lastDecisionOn: null };
    expect(v4WeekPlan(p, account.adjustmentKcal, REF).days).toBeNull();
    expect(plannedTargets({ nutritionV4: account }, p, REF, "balanced").calculationVersion).toBe(NUTRITION_ENGINE_VERSION);
  });
});

describe("draftV4Proposal", () => {
  it("ofrece una propuesta coherente con lo que se verá tras aceptarla", () => {
    const draft = draftV4Proposal(snapshot(), server);
    expect(draft).toMatchObject({ offerable: true });
    if (!draft.offerable) return;
    expect(Math.abs(draft.deltaKcal)).toBe(100);
    expect(draft.proposedWeeklyKcal - draft.currentWeeklyKcal).toBe(7 * draft.deltaKcal);
    expect(Object.values(draft.days).reduce((s, d) => s + d.kcal, 0)).toBe(draft.proposedWeeklyKcal);
    expect(draft.days).toEqual(v4WeekPlan(profile(), draft.deltaKcal, REF).days);
  });

  it("con evidencia insuficiente explica el motivo y no ofrece nada", () => {
    const draft = draftV4Proposal(snapshot(missingEvidenceState()), server);
    expect(draft.offerable).toBe(false);
    if (draft.offerable) return;
    expect(draft.headline).toContain("falta evidencia");
    expect(draft.reasons.length).toBeGreaterThan(0);
  });

  it("la puerta experimental del 85 % veta aunque el motor propondría", () => {
    const state = sufficientState();
    // 5 de 28 días pasan a ser estimaciones: cobertura completa, registro poco fiable.
    state.foodLog = state.foodLog.map((e, i) => (i < 5 ? { ...e, nutrientStatus: { kcal: "estimated" }, foodStateConfidence: undefined, quantityConfidence: undefined } : e));
    const draft = draftV4Proposal(snapshot(state), server);
    expect(draft).toMatchObject({ offerable: false, headline: "V4 no ofrece el ajuste: la calidad del registro no es verificable." });
  });

  it("respeta el intervalo tras la última decisión", () => {
    const draft = draftV4Proposal(snapshot(), { ...server, lastDecisionOn: addDaysToDateKey(REF, -3) });
    expect(draft.offerable).toBe(false);
  });
});
