// E17-02: validación de un archivo de importación ANTES de aplicarlo al estado.
// Antes solo se comprobaba que `inventory` fuera un array y después se hacía `Object.assign(draft, imported)`:
// un archivo con cualquier otro campo de tipo equivocado (p. ej. `mealPlan: 5`) se aplicaba entero y, además,
// se sincronizaba a la nube. Ahora solo pasan los campos que EXISTEN en el estado por defecto y cumplen los campos
// MÍNIMOS que necesitan las vistas (por ejemplo, un alimento sin nombre o un perfil numérico romperían pantallas).
// Es una validación estructural mínima: no comprueba cada propiedad opcional de cada registro.

import type { StorageName } from "@foodos/types";

type Json = unknown;
type Obj = Record<string, unknown>;

/** Ubicaciones admitidas del inventario (StorageName). Record<StorageName, true> obliga a actualizar esta lista si el tipo cambia. */
const STORAGE_SET: Record<StorageName, true> = { Nevera: true, Congelador: true, Despensa: true };
export const VALID_STORAGES = Object.keys(STORAGE_SET) as StorageName[];
const isStorage = (v: Json): v is StorageName => typeof v === "string" && (VALID_STORAGES as string[]).includes(v);

const isObj = (v: Json): v is Obj =>
  typeof v === "object" && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const isNum = (v: Json): v is number => typeof v === "number" && Number.isFinite(v);
const isStr = (v: Json): v is string => typeof v === "string";
const isName = (v: Json): v is string => typeof v === "string" && v.trim().length > 0;

/** Campos mínimos por registro, según los tipos de `@foodos/types` y lo que las vistas leen sin comprobar. */
const RECORD_RULES: Record<string, (r: Obj) => boolean> = {
  inventory: (r) => isStr(r.id) && isName(r.name) && isNum(r.qty) && isStr(r.unit) && isStorage(r.storage), // la búsqueda del inventario usa storage.toLowerCase()
  cart: (r) => isStr(r.id) && isName(r.name) && isNum(r.qty),
  foodLog: (r) => isStr(r.id) && isName(r.name) && isStr(r.date) && isNum(r.kcal),
  expenses: (r) => isStr(r.id) && isNum(r.amount),
  incomeSources: (r) => isStr(r.id) && isName(r.name) && isNum(r.amount),
  recurringExpenses: (r) => isStr(r.id) && isName(r.name) && isNum(r.amount),
  weightLog: (r) => isStr(r.date) && isNum(r.kg),
  customRecipes: (r) => isStr(r.id) && isName(r.title) && Array.isArray(r.ingredients),
  plannerQuickMeals: (r) => isStr(r.id) && isName(r.name) && isNum(r.kcal),
  routines: (r) => isStr(r.id) && isName(r.name),
  workoutLog: () => true, // basta con que sea un objeto
};

/** Campos con forma propia (el valor por defecto es null o un objeto sin forma suficiente para deducirla). */
const FIELD_RULES: Record<string, (v: Json) => boolean> = {
  profile: (v) => v === null || (isObj(v) && isNum(v.age) && isNum(v.heightCm) && isNum(v.weightKg) && isStr(v.sex) && isStr(v.goal) && isStr(v.activityLevel)),
  nutrition: (v) => isObj(v) && isNum(v.kcal) && isNum(v.protein) && isNum(v.carbs) && isNum(v.fat),
  savingsGoal: (v) => v === null || (isObj(v) && isName(v.name) && isNum(v.targetAmount)),
  pendingAdjustmentProposal: (v) => v === null || isObj(v),
  lastAdjustmentDecisionAt: (v) => v === null || isStr(v),
  debugDate: (v) => v === null || isStr(v),
  waterLog: (v) => isObj(v) && Object.values(v).every(isNum),
  stepsLog: (v) => isObj(v) && Object.values(v).every(isNum),
  mealPlan: (v) => isObj(v) && Object.values(v).every((day) => isObj(day) && Object.values(day).every(isStr)),
};

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function hasForbiddenKey(value: Json, depth = 0): boolean {
  if (depth > 20 || typeof value !== "object" || value === null) return false;
  for (const key of Object.keys(value as object)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (hasForbiddenKey((value as Obj)[key], depth + 1)) return true;
  }
  return false;
}

function compatible(key: string, value: Json, reference: Json): boolean {
  const field = FIELD_RULES[key];
  if (field) return field(value);
  if (Array.isArray(reference)) {
    if (!Array.isArray(value)) return false;
    const rule = RECORD_RULES[key];
    return !rule || value.every((r) => isObj(r) && rule(r));
  }
  if (reference === null) return value === null || isObj(value) || isStr(value) || isNum(value);
  if (isObj(reference)) return isObj(value);
  return typeof value === typeof reference && (typeof value !== "number" || Number.isFinite(value));
}

export type ImportValidation =
  | { ok: true; clean: Obj; applied: string[]; ignored: string[] }
  | { ok: false; reason: string };

/** `reference` = estado por defecto (define qué campos existen y su forma). */
export function validateImportedState(imported: Json, reference: Obj): ImportValidation {
  if (!isObj(imported)) return { ok: false, reason: "El archivo no contiene un objeto de estado." };
  if (hasForbiddenKey(imported)) return { ok: false, reason: "El archivo contiene claves no permitidas." };
  if (!Array.isArray(imported.inventory)) return { ok: false, reason: "Falta la lista de inventario: no parece un export de FoodOS." };
  // Un inventario con algún registro inválido invalida el archivo entero: el estado actual queda intacto.
  if (!compatible("inventory", imported.inventory, reference.inventory)) {
    const badStorage = imported.inventory.some((r) => isObj(r) && !isStorage(r.storage));
    return {
      ok: false,
      reason: badStorage
        ? `Hay alimentos sin ubicación válida: cada uno debe estar en ${VALID_STORAGES.join(", ")}.`
        : "El inventario del archivo tiene registros inválidos (cada alimento necesita id, nombre, cantidad, unidad y ubicación).",
    };
  }

  const clean: Obj = {};
  const applied: string[] = [];
  const ignored: string[] = [];
  for (const key of Object.keys(imported)) {
    if (!(key in reference)) { ignored.push(key); continue; } // campo desconocido: no se copia
    if (compatible(key, imported[key], reference[key])) { clean[key] = imported[key]; applied.push(key); }
    else ignored.push(key);
  }
  return { ok: true, clean, applied, ignored };
}
