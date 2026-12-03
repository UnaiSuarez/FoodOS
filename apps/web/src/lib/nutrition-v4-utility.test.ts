// ¿Es útil la comparación v3.1/v4 con diarios variados? Diarios FICTICIOS construidos con las mismas funciones que
// usa la app al capturar un alimento y al registrar una comida, evaluados con el orquestador real de la comparación.
//
// La tabla de docs/nutrition-v4-utility/RESULTADOS.md la genera esta prueba:
//   npx vitest run src/lib/nutrition-v4-utility.test.ts          # falla si el resultado cambia
//   npx vitest run src/lib/nutrition-v4-utility.test.ts -u       # la regenera
//
// Sirve para evaluar el comportamiento de FoodOS. No calibra ni aprueba ningún umbral de producción.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FoodLogEntry, FoodOSState, InventoryItem, NutritionGoalsLedger, PhysicalProfile, Recipe } from "@foodos/types";
import { actions, defaultState, normalizeState, recordTodayNutritionGoal } from "./state";
import { buildDishLogEntry, buildExternalLogEntry, buildPlanLogEntry } from "./food-log-entries";
import {
  aiStatusFromValue, applyManualNutrientEdit, localCatalogStatusFromValue, resolveFoodStateConfidenceForGenericMatch,
  resolveFoodStateConfidenceForProduct, resolveOffTieredStatus,
} from "./nutrient-provenance";
import { buildDiaryIntegrityInput } from "./nutrition-v4-adapter";
import { evaluateDiaryNutrientCoverageReadOnly } from "./nutrition-v4-coverage-gateway";
import { buildNutritionComparison, INTEGRITY_POLICY, type NutritionComparison } from "./nutrition-v4-comparison";
import { calcDailyTargets, isGymDay } from "./nutrition";
import { addDaysToDateKey, dateFromKey } from "./utils";

const REF = "2026-11-20";
const DAYS = 28;
const NEEDED = Math.ceil(INTEGRITY_POLICY.minReliableNonProvisionalFraction * DAYS);

beforeAll(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(`${REF}T12:00:00`)); });
afterAll(() => { vi.useRealTimers(); });

const profile = (): PhysicalProfile => ({
  age: 32, sex: "male", heightCm: 178, weightKg: 80, bodyFatPct: null, activityLevel: "moderate", goal: "recomp",
  gymDays: [1, 3, 5], allergies: [], excludedFoods: [], adaptiveKcalOffsetKcal: -100, lastCalculationEngineVersion: "nutrition-v3.1",
} as unknown as PhysicalProfile);

// ─── Captura de alimentos (las mismas funciones de procedencia que usan las pantallas) ───

type Source = "manual_con_estado" | "manual_sin_estado" | "codigo_de_barras" | "catalogo_local" | "ia" | "antiguo";

function capture(id: string, name: string, kcal: number, source: Source): InventoryItem {
  const base: InventoryItem = {
    id, name, qty: 1_000_000, unit: "g", storage: "Despensa", expires: "2027-12-31", price: 1,
    kcal, protein: Math.round(kcal * 0.08), carbs: Math.round(kcal * 0.1), fat: Math.round(kcal * 0.03),
  };
  const status = (f: (v: number) => ReturnType<typeof localCatalogStatusFromValue>) => ({ kcal: f(base.kcal), protein: f(base.protein), carbs: f(base.carbs!), fat: f(base.fat!) });
  switch (source) {
    case "manual_con_estado":
    case "manual_sin_estado": {
      // Alta manual: cada macro tecleado pasa por la misma edición que el formulario.
      let acc = { nutrientStatus: undefined as InventoryItem["nutrientStatus"], foodStateConfidence: undefined as InventoryItem["foodStateConfidence"], manualFields: [] as never[] as ReturnType<typeof applyManualNutrientEdit>["manualFields"] };
      for (const key of ["kcal", "protein", "carbs", "fat"] as const) {
        acc = applyManualNutrientEdit({ key, value: base[key]!, name, nutrientStatus: acc.nutrientStatus, foodStateConfidence: acc.foodStateConfidence, referenceFields: [], manualFields: acc.manualFields });
      }
      return { ...base, dataSource: "manual", nutrientStatus: acc.nutrientStatus, foodStateConfidence: acc.foodStateConfidence };
    }
    case "codigo_de_barras":
      return { ...base, dataSource: "off", nutrientStatus: status((v) => resolveOffTieredStatus(v, undefined)), foodStateConfidence: resolveFoodStateConfidenceForProduct() };
    case "catalogo_local":
      return { ...base, dataSource: "local", nutrientStatus: status(localCatalogStatusFromValue), foodStateConfidence: resolveFoodStateConfidenceForGenericMatch(name, name) };
    case "ia":
      return { ...base, dataSource: "ai", nutrientStatus: status(aiStatusFromValue), foodStateConfidence: resolveFoodStateConfidenceForGenericMatch(name, name) };
    case "antiguo":
      return base;
  }
}

// ─── Registro de comidas (los escritores reales del diario) ───

type Path =
  | "inventario_pesado" | "inventario_sin_pesar" | "codigo_de_barras_pesado" | "catalogo_pesado"
  | "receta_cocinada" | "receta_desde_plan" | "plato_rapido" | "plato_compuesto" | "ia_externa" | "migrada_antigua";

const PATH_LABEL: Record<Path, string> = {
  inventario_pesado: "Inventario manual con estado en el nombre, «he pesado»",
  inventario_sin_pesar: "El mismo alimento, cantidad sin pesar (camino por defecto)",
  codigo_de_barras_pesado: "Producto escaneado (Open Food Facts), «he pesado»",
  catalogo_pesado: "Catálogo local, «he pesado»",
  receta_cocinada: "Receta cocinada",
  receta_desde_plan: "Receta registrada desde el plan",
  plato_rapido: "Plato rápido del planificador",
  plato_compuesto: "Plato compuesto en el diario",
  ia_externa: "Comida externa estimada por IA",
  migrada_antigua: "Entrada anterior a las etiquetas (migrada)",
};

const INGREDIENT = { name: "Arroz cocido", kcal: 130 };
let seq = 0;
const nextId = () => `u-${++seq}`;

/** Añade al diario de `draft` una comida de `kcal` en `date` por el camino indicado. */
function register(draft: FoodOSState, path: Path, date: string, kcal: number): void {
  const grams = Math.round((kcal / INGREDIENT.kcal) * 100 * 100) / 100;
  const consume = (source: Source, name: string, weighed: boolean) => {
    const item = capture(nextId(), name, INGREDIENT.kcal, source);
    draft.inventory.push(item);
    draft.debugDate = date;
    const r = actions.consumeInventoryItem(draft, item.id, weighed ? { declaredGrams: grams } : { qty: grams }, "lunch");
    expect(r.kind).toBe("written");
  };
  const macros = { kcal, protein: Math.round(kcal * 0.06), carbs: Math.round(kcal * 0.12), fat: Math.round(kcal * 0.03) };
  const recipe: Recipe = {
    id: nextId(), title: "Receta ficticia", servings: 1, ...macros, cost: 1, image: "", time: 10, difficulty: "fácil", tags: [], steps: [],
    // Todos los ingredientes con la mejor procedencia posible: aun así el total no la hereda.
    ingredients: [{ name: INGREDIENT.name, quantity: grams, unit: "g", kcalPer100: INGREDIENT.kcal, nutrientStatus: { kcal: "known_nonzero" }, foodStateConfidence: "confirmed" }],
  };
  const common = { id: nextId(), date, time: "13:00", mealType: "lunch" as const };
  switch (path) {
    case "inventario_pesado": return consume("manual_con_estado", INGREDIENT.name, true);
    case "inventario_sin_pesar": return consume("manual_con_estado", INGREDIENT.name, false);
    case "codigo_de_barras_pesado": return consume("codigo_de_barras", "Arroz cocido marca ficticia", true);
    case "catalogo_pesado": return consume("catalogo_local", INGREDIENT.name, true);
    case "receta_cocinada": return actions.cookRecipe(draft, recipe, 1, { deductIngredients: false, date, mealType: "lunch" });
    case "receta_desde_plan": return void draft.foodLog.push(buildPlanLogEntry({ ...common, title: recipe.title, macros }));
    case "plato_rapido": return void draft.foodLog.push(buildPlanLogEntry({ ...common, title: "Plato rápido ficticio", macros }));
    case "plato_compuesto": return void draft.foodLog.push(buildDishLogEntry({ ...common, name: "Plato ficticio", macros, consumedIngredients: [{ name: INGREDIENT.name, qty: grams, unit: "g" }] }));
    case "ia_externa": return void draft.foodLog.push(buildExternalLogEntry({ ...common, name: "Menú fuera ficticio", macros, estimate: { nutrientStatus: { kcal: aiStatusFromValue(kcal), protein: "estimated", carbs: "estimated", fat: "estimated" } } }));
    case "migrada_antigua": {
      const migrated = normalizeState({ ...structuredClone(defaultState), debugDate: date, consumedMeals: [{ id: nextId(), name: "Comida antigua", ...macros }] } as unknown as FoodOSState);
      draft.foodLog.push(...migrated.foodLog.map((e) => ({ ...e, date })));
    }
  }
}

// ─── Estado y evaluación ───

const dates = Array.from({ length: DAYS }, (_, i) => addDaysToDateKey(REF, -(DAYS - 1 - i)));
const targetKcal = (date: string) => calcDailyTargets(profile(), isGymDay(profile(), dateFromKey(date)), "balanced").kcal;

interface Plan {
  /** Comidas de un día (índice 0 = el más antiguo): camino y fracción del objetivo. [] = sin registrar. */
  meals: (index: number) => Array<[Path, number]>;
  weights?: number;
  goalDays?: (index: number) => boolean;
}

function buildState(plan: Plan): FoodOSState {
  seq = 0;
  const draft: FoodOSState = { ...structuredClone(defaultState), profile: profile() };
  let goals: NutritionGoalsLedger = {};
  const weighIns = plan.weights ?? 29;
  // Peso con ligera subida: por encima de la banda de «recomposición», así que con evidencia suficiente hay propuesta.
  draft.weightLog = Array.from({ length: weighIns }, (_, i) => {
    const back = Math.round(((weighIns - 1 - i) * 28) / Math.max(1, weighIns - 1));
    return { date: addDaysToDateKey(REF, -back), kg: Math.round((80 - 0.03 * back) * 100) / 100 };
  });
  dates.forEach((date, i) => {
    if (plan.goalDays?.(i) ?? true) goals = { ...goals, ...recordTodayNutritionGoal({ ...draft, debugDate: date, nutritionGoalsHistory: {} }).nutritionGoalsHistory };
    for (const [path, fraction] of plan.meals(i)) register(draft, path, date, Math.round(targetKcal(date) * fraction));
  });
  draft.debugDate = REF;
  draft.nutritionGoalsHistory = goals;
  return draft;
}

const compare = (state: FoodOSState) => buildNutritionComparison({
  state, referenceDateKey: REF, sessionHydrated: true, goalsHistory: { status: "ready", goalsByDate: new Map() }, foodLogEvidence: { mode: "device" },
});

function integrity(entries: FoodLogEntry[], start: string, end: string) {
  const r = evaluateDiaryNutrientCoverageReadOnly(buildDiaryIntegrityInput(entries, { startDateKey: start, endDateKey: end }, {
    dailyReliabilityThreshold: INTEGRITY_POLICY.dailyReliabilityThreshold, provisionalKcalFractionThreshold: INTEGRITY_POLICY.provisionalKcalFractionThreshold,
  }));
  if (r.status !== "evaluated") throw new Error(r.reasons.join(","));
  return { reliable: r.perNutrient.find((n) => n.nutrient === "kcal")!.daysWithReliableData, provisional: r.provisionalDays, legacy: r.legacyUnlabeledDays, unlogged: r.unloggedDays };
}

type DayVerdict = "cuenta" | "sin_registro" | "kcal_sin_procedencia" | "kcal_no_fiables" | "cantidad_provisional";
const VERDICT_LABEL: Record<DayVerdict, string> = {
  cuenta: "Fiable y no provisional", sin_registro: "Sin registro",
  kcal_sin_procedencia: "Alguna comida sin procedencia de kcal (receta, plato, catálogo, antigua)",
  kcal_no_fiables: "Kcal estimadas o estado crudo/cocido sin confirmar",
  cantidad_provisional: "Fiable, pero cantidad sin confirmar (provisional)",
};

/** Veredicto de UN día, aplicando el mismo informe a una ventana de una fecha. */
function dayVerdict(entries: FoodLogEntry[], date: string): DayVerdict {
  const own = entries.filter((e) => e.date === date);
  if (own.length === 0) return "sin_registro";
  if (own.some((e) => (e.nutrientStatus?.kcal ?? "legacy_unlabeled") === "legacy_unlabeled" || e.nutrientStatus?.kcal === "unknown")) return "kcal_sin_procedencia";
  const r = integrity(own, date, date);
  if (r.reliable === 0) return "kcal_no_fiables";
  return r.provisional > 0 ? "cantidad_provisional" : "cuenta";
}

interface Outcome {
  comparison: NutritionComparison;
  reliable: number; provisional: number; legacy: number; unlogged: number; validDays: number;
  plausible: number; withGoal: number; logged: number;
  verdicts: Record<DayVerdict, number>;
}

function evaluate(state: FoodOSState): Outcome {
  const comparison = compare(state);
  const base = integrity(state.foodLog, dates[0], REF);
  const intake = comparison.signals!.intakeCoverage;
  if (intake.status !== "evaluated") throw new Error("intake");
  const verdicts: Record<DayVerdict, number> = { cuenta: 0, sin_registro: 0, kcal_sin_procedencia: 0, kcal_no_fiables: 0, cantidad_provisional: 0 };
  for (const d of dates) verdicts[dayVerdict(state.foodLog, d)]++;
  const validDays = comparison.integrityGate?.reliableNonProvisionalDays;
  if (validDays == null) throw new Error("Falta el recuento de integridad");
  expect(validDays).toBe(verdicts.cuenta);
  return {
    comparison, ...base, validDays,
    plausible: intake.plausibleDays, withGoal: intake.recordsWithTargetCount, logged: intake.loggedDays, verdicts,
  };
}

const engineText = (c: NutritionComparison) => {
  const r = c.coordinator!;
  if (r.status === "adjustment_proposal") return `propuesta hipotética ${r.deltaKcalPerDay} kcal/día`;
  return `${r.status}${"reasons" in r ? `: ${r.reasons.join(", ")}` : ""}`;
};
const mainCauses = (o: Outcome) => (Object.keys(VERDICT_LABEL) as DayVerdict[])
  .filter((v) => v !== "cuenta" && o.verdicts[v] > 0)
  .sort((a, b) => o.verdicts[b] - o.verdicts[a])
  .map((v) => `${VERDICT_LABEL[v].toLowerCase()} (${o.verdicts[v]} días)`)
  .join("; ");

const blockers = (o: Outcome): string => {
  const c = o.comparison;
  const gate = c.integrityGate!;
  const out: string[] = [];
  if (c.coordinator!.status !== "adjustment_proposal") {
    out.push(...c.presentation.details.filter((d) => !d.startsWith("Calidad del registro") && !gate.reasons.includes(d)));
  }
  if (gate.status !== "passed") out.push(`Calidad (puerta experimental): cuentan ${o.validDays} de ${DAYS} días. Pide ${NEEDED}. Causas por día: ${mainCauses(o)}.`);
  return out.length ? out.join(" ") : "Nada: llega a propuesta y la puerta experimental no la veta.";
};

// ─── Diarios representativos ───

const week = (i: number) => i % 7;
const three = (a: Path, b: Path, c: Path): Array<[Path, number]> => [[a, 0.3], [b, 0.4], [c, 0.3]];

const DIARIES: Array<{ key: string; name: string; describes: string; plan: Plan }> = [
  { key: "A1", name: "Bien documentado, pesado", describes: "3 comidas/día de inventario manual con estado en el nombre, todas con «he pesado».",
    plan: { meals: () => three("inventario_pesado", "inventario_pesado", "inventario_pesado") } },
  { key: "A2", name: "Bien documentado, sin pesar", describes: "Lo mismo, registrando la cantidad por el camino por defecto.",
    plan: { meals: () => three("inventario_sin_pesar", "inventario_sin_pesar", "inventario_sin_pesar") } },
  { key: "A3", name: "Bien documentado, productos escaneados", describes: "3 comidas/día de productos con código de barras, pesadas.",
    plan: { meals: () => three("codigo_de_barras_pesado", "codigo_de_barras_pesado", "codigo_de_barras_pesado") } },
  { key: "B", name: "Mixto", describes: "Base pesada; comida con receta 2 días/semana y estimación de IA 1; cena de plato rápido 1 día/semana.",
    plan: { meals: (i) => three("inventario_pesado", week(i) === 1 || week(i) === 4 ? "receta_cocinada" : week(i) === 5 ? "ia_externa" : "inventario_pesado", week(i) === 2 ? "plato_rapido" : "inventario_pesado") } },
  { key: "C", name: "Antiguo e incompleto", describes: "Dos semanas de entradas anteriores a las etiquetas, dos de catálogo local; 6 días sin registrar, 4 con una sola comida pequeña, 10 sin objetivo y 10 pesajes.",
    plan: {
      weights: 10, goalDays: (i) => i >= 10,
      meals: (i) => {
        if (i % 5 === 3) return [];
        const path: Path = i < 14 ? "migrada_antigua" : "catalogo_pesado";
        return i % 7 === 6 ? [[path, 0.15]] : three(path, path, path);
      },
    } },
];

const row = (cells: Array<string | number>) => `| ${cells.join(" | ")} |`;
const table = (head: string[], rows: Array<Array<string | number>>) => [row(head), row(head.map(() => "---")), ...rows.map(row)].join("\n");

// ─── Contrafácticos: qué recuperaría cada mejora. Se alteran las ENTRADAS en la prueba; la app no cambia. ───

// Por el nombre que les puso esta prueba: las entradas antiguas migradas comparten `source` pero no tienen ingredientes
// que heredar, y un plato rápido tampoco (QuickMeal no los guarda).
const isFromIngredients = (e: FoodLogEntry) => e.name === "Receta ficticia" || e.name === "Plato ficticio";
const isQuickMeal = (e: FoodLogEntry) => e.name === "Plato rápido ficticio";
const isAggregate = (e: FoodLogEntry) => isFromIngredients(e) || isQuickMeal(e);
type Fix = (e: FoodLogEntry) => FoodLogEntry;
const known = { kcal: "known_nonzero", protein: "known_nonzero", carbs: "known_nonzero", fat: "known_nonzero" } as const;
const inheritRecipe: Fix = (e) => (isFromIngredients(e) ? { ...e, nutrientStatus: known, foodStateConfidence: "confirmed" } : e);
const quickMealDeclares: Fix = (e) => (isQuickMeal(e) ? { ...e, nutrientStatus: known, foodStateConfidence: "confirmed" } : e);
const portionConfirmed: Fix = (e) => (isAggregate(e) ? { ...e, qty: 300, unit: "g", quantityConfidence: { level: "high", declaredGrams: 300 } } : e);
const inventoryWeighed: Fix = (e) => (e.source === "inventory" && e.qty ? { ...e, quantityConfidence: { level: "high", declaredGrams: e.qty } } : e);
const barcodeState: Fix = (e) => (e.source === "inventory" && e.nutrientStatus?.kcal === "known_nonzero" ? { ...e, foodStateConfidence: "confirmed" } : e);

const FIXES: Array<{ name: string; fixes: Fix[] }> = [
  { name: "Hoy", fixes: [] },
  { name: "(1) Declarar «he pesado» al consumir inventario (ya posible también en «Registrar comida»)", fixes: [inventoryWeighed] },
  { name: "(2a) El total de receta y plato compuesto hereda la procedencia de sus ingredientes", fixes: [inheritRecipe] },
  { name: "(2b) (2a) + confirmar la cantidad de la ración", fixes: [inheritRecipe, portionConfirmed] },
  { name: "(3) (2b) + el plato rápido declara su procedencia", fixes: [inheritRecipe, quickMealDeclares, portionConfirmed] },
  { name: "(4) Confirmar crudo/cocido en productos escaneados", fixes: [barcodeState] },
  { name: "Todas", fixes: [inventoryWeighed, inheritRecipe, quickMealDeclares, portionConfirmed, barcodeState] },
];
const applyFixes = (s: FoodOSState, fixes: Fix[]): FoodOSState => ({ ...s, foodLog: s.foodLog.map((e) => fixes.reduce((acc, f) => f(acc), e)) });

// ─── Cantidad estimada frente a pesada: lo ÚNICO que cambia es la declaración ───

/** El diario A2 con el alimento capturado por `source`, registrado estimado o con «he pesado». */
function quantityDiary(source: Source, weighed: boolean): FoodOSState {
  const draft = buildState({ meals: () => [] });
  for (const date of dates) {
    for (const fraction of [0.3, 0.4, 0.3]) {
      const grams = Math.round((Math.round(targetKcal(date) * fraction) / INGREDIENT.kcal) * 100 * 100) / 100;
      const item = capture(nextId(), INGREDIENT.name, INGREDIENT.kcal, source);
      draft.inventory.push(item);
      draft.debugDate = date;
      expect(actions.consumeInventoryItem(draft, item.id, weighed ? { declaredGrams: grams } : { qty: grams }, "lunch").kind).toBe("written");
    }
  }
  draft.debugDate = REF;
  return draft;
}

const QUANTITY_CASES: Array<{ name: string; source: Source }> = [
  { name: "A2 · alimento manual con estado en el nombre", source: "manual_con_estado" },
  { name: "El mismo diario con alimento sin procedencia (anterior a las etiquetas)", source: "antiguo" },
  { name: "El mismo diario con producto escaneado (crudo/cocido sin confirmar)", source: "codigo_de_barras" },
];

/** Todo lo de una entrada salvo su identificador (aleatorio) y la confianza en la cantidad. */
const exceptQuantity = (e: FoodLogEntry) => ({ ...e, id: undefined, quantityConfidence: undefined });

describe("cantidad estimada frente a pesada sobre el diario A2 (datos ficticios)", () => {
  it("el diario construido para la comparación es A2, y pesado es A1: solo cambia la cantidad", () => {
    const a2 = buildState(DIARIES.find((d) => d.key === "A2")!.plan);
    const a1 = buildState(DIARIES.find((d) => d.key === "A1")!.plan);
    expect(a1.foodLog.map(exceptQuantity)).toEqual(a2.foodLog.map(exceptQuantity));
  });

  it.each(QUANTITY_CASES)("$name: alimentos, kcal, procedencia y estado idénticos", ({ source }) => {
    const estimated = quantityDiary(source, false);
    const weighed = quantityDiary(source, true);
    expect(weighed.foodLog).toHaveLength(DAYS * 3);
    expect(weighed.foodLog.map(exceptQuantity)).toEqual(estimated.foodLog.map(exceptQuantity));
    expect(estimated.foodLog.every((e) => e.quantityConfidence === undefined)).toBe(true);
    expect(weighed.foodLog.every((e) => e.quantityConfidence?.level === "high" && e.quantityConfidence.declaredGrams === e.qty)).toBe(true);
  });

  it("A2 pasa de 0 a 28 días que cuentan; sin procedencia o sin estado, pesar no basta", () => {
    const run = (source: Source, weighed: boolean) => evaluate(quantityDiary(source, weighed));
    expect(run("manual_con_estado", false)).toMatchObject({ reliable: 28, provisional: 28, validDays: 0 });
    expect(run("manual_con_estado", true)).toMatchObject({ reliable: 28, provisional: 0, validDays: 28 });
    for (const source of ["antiguo", "codigo_de_barras"] as const) {
      const o = run(source, true);
      expect(o, source).toMatchObject({ reliable: 0, validDays: 0 });
      expect(o.comparison.integrityGate!.status, source).toBe("blocked");
    }
  });
});

describe("utilidad de la comparación con diarios variados (datos ficticios)", () => {
  it("resultados esperables de cada diario", () => {
    const r = Object.fromEntries(DIARIES.map((d) => [d.key, evaluate(buildState(d.plan))]));
    expect(r.A1.comparison.coordinator!.status).toBe("adjustment_proposal");
    expect(r.A1.comparison.integrityGate!.status).toBe("passed");
    expect(r.A2.comparison.coordinator!.status).toBe("adjustment_proposal"); // el motor no mira la procedencia
    expect(r.A2).toMatchObject({ reliable: DAYS, provisional: DAYS, validDays: 0 });
    expect(r.A3).toMatchObject({ reliable: 0, validDays: 0 });
    expect(r.B.comparison.integrityGate!.status).toBe("blocked");
    expect(r.B.verdicts.kcal_sin_procedencia).toBe(12); // 3 días por semana con receta o plato rápido
    expect(r.C.comparison.coordinator!.status).toBe("insufficient_evidence");
    expect(r.C.comparison.proposal).toBeNull();
  });

  it("la puerta experimental deja pasar 24 días válidos aunque los otros cuatro sean no fiables y provisionales", () => {
    const o = evaluate(buildState({ meals: (i) => (i < 4 ? [["inventario_pesado", 0.9], ["plato_rapido", 0.1]] : [["inventario_pesado", 1]]) }));
    expect(o).toMatchObject({ reliable: 24, provisional: 4, validDays: 24 });
    expect(o.comparison.integrityGate!.status).toBe("passed");
  });

  it("una sola comida de receta o plato rápido excluye el día entero, pese a su tamaño", () => {
    for (const path of ["receta_cocinada", "receta_desde_plan", "plato_rapido", "plato_compuesto"] as const) {
      const s = buildState({ meals: (i) => (i === DAYS - 1 ? [["inventario_pesado", 0.95], [path, 0.05]] : []) });
      expect(dayVerdict(s.foodLog, REF), path).toBe("kcal_sin_procedencia");
      expect(integrity(s.foodLog, REF, REF)).toMatchObject({ reliable: 0, provisional: 1 });
    }
  });

  it("ninguna evaluación muta el estado ni produce algo aplicable", () => {
    for (const d of DIARIES) {
      const state = buildState(d.plan);
      const before = JSON.stringify(state);
      const c = compare(state);
      expect(JSON.stringify(state)).toBe(before);
      expect(state.pendingAdjustmentProposal ?? null).toBeNull();
      expect(c.proposal === null || c.coordinator!.status === "adjustment_proposal").toBe(true);
    }
  });

  it("genera la tabla reproducible", async () => {
    const outcomes = DIARIES.map((d) => ({ ...d, o: evaluate(buildState(d.plan)) }));

    const paths = (Object.keys(PATH_LABEL) as Path[]).map((path) => {
      const alone = buildState({ meals: (i) => (i === DAYS - 1 ? [[path, 1]] : []) }).foodLog[0];
      const mixed = buildState({ meals: (i) => (i === DAYS - 1 ? [["inventario_pesado", 0.9], [path, 0.1]] : []) });
      const half = buildState({ meals: (i) => (i === DAYS - 1 ? [["inventario_pesado", 0.6], [path, 0.4]] : []) });
      const quantity = buildDiaryIntegrityInput([alone], { startDateKey: REF, endDateKey: REF }, { dailyReliabilityThreshold: 0, provisionalKcalFractionThreshold: 0 }).entries[0];
      return [PATH_LABEL[path], alone.nutrientStatus?.kcal ?? "(ausente)", alone.foodStateConfidence ?? "(ausente)", quantity.quantityConfidence,
        VERDICT_LABEL[dayVerdict(buildState({ meals: (i) => (i === DAYS - 1 ? [[path, 1]] : []) }).foodLog, REF)],
        VERDICT_LABEL[dayVerdict(mixed.foodLog, REF)], VERDICT_LABEL[dayVerdict(half.foodLog, REF)]];
    });

    const recipeDays = [0, 1, 2, 4, 5, 8, 12].map((k) => {
      const o = evaluate(buildState({ meals: (i) => (i < k ? [["inventario_pesado", 0.9], ["plato_rapido", 0.1]] : three("inventario_pesado", "inventario_pesado", "inventario_pesado")) }));
      return [k, o.validDays, o.comparison.integrityGate!.status, engineText(o.comparison)];
    });

    const counterfactual = FIXES.map(({ name, fixes }) => [name, ...["A2", "A3", "B", "C"].map((key) => {
      const o = evaluate(applyFixes(buildState(DIARIES.find((d) => d.key === key)!.plan), fixes));
      return `${o.validDays} de ${DAYS} (${o.comparison.integrityGate!.status === "passed" ? "pasa" : "veta"})`;
    })]);

    const quantities = QUANTITY_CASES.flatMap(({ name, source }) => [false, true].map((weighed) => {
      const o = evaluate(quantityDiary(source, weighed));
      return [name, weighed ? "Pesada y declarada" : "Estimada", o.reliable, o.provisional, o.validDays, o.comparison.integrityGate!.status];
    }));

    const markdown = [
      "# Utilidad de la comparación v3.1/v4 con diarios variados — resultados",
      "",
      "Generado por `apps/web/src/lib/nutrition-v4-utility.test.ts`. **No editar a mano.** Datos ficticios; ventana de 28 días.",
      "",
      `La puerta de integridad (${INTEGRITY_POLICY.minReliableNonProvisionalFraction}: ${NEEDED} de ${DAYS} días) es **experimental, sin calibrar**. Nada de esto aprueba un umbral de producción.`,
      "",
      "## Diarios",
      "",
      ...DIARIES.map((d) => `- **${d.key} · ${d.name}:** ${d.describes}`),
      "",
      "## Días fiables y provisionales",
      "",
      "«Fiables» y «provisionales» son recuentos del informe. «Cuentan» es el recuento exacto de días con kcal fiables y no provisionales que usa la puerta experimental.",
      "",
      table(["Diario", "Con registro", "Plausibles", "Con objetivo", "Fiables (kcal)", "Provisionales", "Solo sin etiquetar", "Sin registro", "Cuentan"],
        outcomes.map(({ key, o }) => [key, o.logged, o.plausible, o.withGoal, o.reliable, o.provisional, o.legacy, o.unlogged, o.validDays])),
      "",
      "## Cantidad estimada frente a pesada",
      "",
      "Cada pareja usa los mismos alimentos, kcal, procedencia y estado crudo/cocido; solo cambia si la cantidad se declara con «he pesado». Declararla afirma algo sobre la cantidad, nada más.",
      "",
      table(["Diario (28 días)", "Cantidad", "Fiables (kcal)", "Provisionales", "Fiables y no provisionales", "Puerta"], quantities),
      "",
      "## Por qué no cuenta cada día",
      "",
      table(["Causa", ...outcomes.map((x) => x.key)], (Object.keys(VERDICT_LABEL) as DayVerdict[]).map((v) => [VERDICT_LABEL[v], ...outcomes.map((x) => x.o.verdicts[v])])),
      "",
      "## Qué decide el motor y qué impide la propuesta",
      "",
      table(["Diario", "Motor v4", "V3.1 propondría", "Puerta", "Qué impide una propuesta utilizable"],
        outcomes.map(({ key, o }) => [key, engineText(o.comparison), o.comparison.v31!.decision.shouldPropose ? `${o.comparison.v31!.decision.deltaKcal} kcal/día` : "no", o.comparison.integrityGate!.status, blockers(o)])),
      "",
      "## Cada camino de registro",
      "",
      table(["Camino", "Estado de kcal", "Crudo/cocido", "Cantidad", "Día solo con él", "Día pesado + 10 % por este camino", "Día pesado + 40 % por este camino"], paths),
      "",
      "## Cuántos días con un plato rápido (10 % de las kcal) aguanta un diario perfecto",
      "",
      table(["Días con plato rápido", "Cuentan", "Puerta", "Motor v4"], recipeDays),
      "",
      "## Contrafácticos: días que contarían con cada mejora",
      "",
      "Cada celda muestra cuántos días cuentan y el resultado de la puerta experimental. Las mejoras de captura se simulan sobre estos diarios y suponen que el dato añadido es cierto.",
      "",
      table(["Mejora supuesta", "A2", "A3", "B", "C"], counterfactual),
      "",
    ].join("\n");

    await expect(markdown).toMatchFileSnapshot("../../../../docs/nutrition-v4-utility/RESULTADOS.md");
  });
});
