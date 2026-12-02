// Datos FICTICIOS para las pruebas y capturas de la comparación v3.1/v4. Ninguna
// persona ni cuenta real. Solo lo importan archivos de prueba.
import type { FoodLogEntry, FoodOSState, NutritionGoalsLedger, PhysicalProfile, SanitizedRemoteGoalRow, WeightEntry } from "@foodos/types";
import { calcDailyTargets, isGymDay } from "./nutrition";
import { defaultState, normalizeState } from "./state";
import { addDaysToDateKey, dateFromKey } from "./utils";

export const REF = "2026-11-20";

export function profile(over: Partial<PhysicalProfile> = {}): PhysicalProfile {
  return {
    age: 32, sex: "male", heightCm: 178, weightKg: 80, bodyFatPct: null, activityLevel: "moderate", goal: "recomp",
    gymDays: [1, 3, 5], allergies: [], excludedFoods: [], adaptiveKcalOffsetKcal: 0,
    lastCalculationEngineVersion: "nutrition-v3.1", ...over,
  } as PhysicalProfile;
}

const targetsFor = (p: PhysicalProfile, date: string) => calcDailyTargets(p, isGymDay(p, dateFromKey(date)), "balanced");

export function ledger(p: PhysicalProfile, days: number, ref = REF): NutritionGoalsLedger {
  const out: NutritionGoalsLedger = {};
  for (let i = 0; i < days; i++) {
    const date = addDaysToDateKey(ref, -i);
    const t = targetsFor(p, date);
    out[date] = { kcal: t.kcal, protein: t.protein, carbs: t.carbs, fat: t.fat, mode: p.goal, calculationVersion: "nutrition-v3.1", recordedAt: null };
  }
  return out;
}

export function remoteGoals(l: NutritionGoalsLedger): Map<string, SanitizedRemoteGoalRow> {
  return new Map(Object.entries(l).map(([d, g]) => [d, { kcal: g.kcal, protein: g.protein, carbs: g.carbs, fat: g.fat, mode: g.mode, calculationVersion: g.calculationVersion }]));
}

/** Pesajes diarios con una pendiente fija (kg/día): 0 = peso estancado. */
export function weights(days: number, slopePerDay = 0, ref = REF): WeightEntry[] {
  return Array.from({ length: days }, (_, i) => {
    const back = days - 1 - i;
    return { date: addDaysToDateKey(ref, -back), kg: Math.round((80 - slopePerDay * back) * 100) / 100 };
  });
}

let seq = 0;
export function entry(over: Partial<FoodLogEntry> = {}): FoodLogEntry {
  seq++;
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`, date: REF, time: "13:00", name: "comida ficticia",
    qty: null, unit: null, kcal: 700, protein: 40, carbs: 80, fat: 20, source: "manual", mealType: "lunch", ...over,
  };
}

/** Entrada con la mejor procedencia que la app puede producir hoy: pesada en gramos y con estado confirmado. */
export function weighed(date: string, kcal: number): FoodLogEntry {
  return entry({
    date, kcal, qty: 300, unit: "g", source: "inventory",
    nutrientStatus: { kcal: "known_nonzero", protein: "known_nonzero", carbs: "known_nonzero", fat: "known_nonzero" },
    foodStateConfidence: "confirmed", quantityConfidence: { level: "high", declaredGrams: 300 },
  });
}

/** Un registro por día durante `days` días, cumpliendo el objetivo de cada fecha. */
export function diary(p: PhysicalProfile, days: number, make: (date: string, kcal: number) => FoodLogEntry = weighed, ref = REF): FoodLogEntry[] {
  return Array.from({ length: days }, (_, i) => {
    const date = addDaysToDateKey(ref, -i);
    return make(date, targetsFor(p, date).kcal);
  });
}

export function stateWith(over: Partial<FoodOSState>): FoodOSState {
  return { ...normalizeState(defaultState), ...over };
}

/** CASO A — datos suficientes: ajuste vigente de -100, 29 pesajes al alza, 28 días pesados y con objetivo. */
export function sufficientState(): FoodOSState {
  const p = profile({ adaptiveKcalOffsetKcal: -100 });
  return stateWith({ profile: p, weightLog: weights(29, 0.03), foodLog: diary(p, 28), nutritionGoalsHistory: ledger(p, 29), debugDate: REF });
}

/** CASO B — falta evidencia: pocos pesajes, diario a medias, mezcla de procedencias y objetivos ausentes. */
export function missingEvidenceState(): FoodOSState {
  const p = profile();
  const mixed: FoodLogEntry[] = [
      ...diary(p, 6),
      entry({ date: addDaysToDateKey(REF, -7), name: "Estimación IA", nutrientStatus: { kcal: "estimated" } }),
      entry({ date: addDaysToDateKey(REF, -8), name: "Sin dato de kcal", nutrientStatus: { kcal: "unknown" } }),
      entry({ date: addDaysToDateKey(REF, -9), name: "Receta cocinada", source: "recipe" }),
      entry({ date: addDaysToDateKey(REF, -10), name: "Plato rápido", source: "recipe", kcal: 620 }),
      entry({ date: addDaysToDateKey(REF, -11), name: "Plato compuesto", consumedIngredients: [{ name: "arroz", qty: 80, unit: "g" }] as never }),
      entry({ date: addDaysToDateKey(REF, -12), name: "Comida demo", synthetic: true }),
      entry({ date: addDaysToDateKey(REF, -13), name: "Anterior a las etiquetas" }),
  ];
  return stateWith({
    profile: p,
    debugDate: REF,
    weightLog: weights(2, 0),
    nutritionGoalsHistory: ledger(p, 4),
    foodLog: mixed,
  });
}
