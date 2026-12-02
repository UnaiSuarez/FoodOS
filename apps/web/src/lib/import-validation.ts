// E17-02: validación de un archivo de importación ANTES de aplicarlo al estado.
// Antes solo se comprobaba que `inventory` fuera un array y después se hacía `Object.assign(draft, imported)`:
// un archivo con cualquier otro campo de tipo equivocado (p. ej. `mealPlan: 5`) se aplicaba entero y, además,
// se sincronizaba a la nube. Ahora solo pasan los campos que EXISTEN en el estado por defecto y cumplen los campos
// MÍNIMOS que necesitan las vistas (por ejemplo, un alimento sin nombre o un perfil numérico romperían pantallas).
// Es una validación estructural mínima: no comprueba cada propiedad opcional de cada registro.

import type { StorageName } from "@foodos/types";
import { ensureUuid } from "./utils";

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

// ── Inventario: campos que `pushState` envía a `inventory_items` (data-layer.ts) y que Supabase puede rechazar ──
// Rangos de las columnas (esquema del remoto): quantity numeric(10,2) con CHECK >= 0; expiry_date date; price_estimate
// numeric(8,2); kcal_per_100 numeric(7,2); protein/carbs/fat/fiber/salt/sugars numeric(6,2); unit_size numeric(8,2);
// unit_size_unit solo 'g' | 'ml'. Si se importara un valor fuera de rango, la app diría «importado» y la sincronización
// posterior fallaría. Los campos opcionales ausentes o nulos se toleran (exportaciones antiguas) y NO se inventa ningún valor.
const absent = (v: Json) => v === undefined || v === null;
/** Número finito, no negativo y que cabe en numeric(precisión, 2) tras redondear a 2 decimales (máximo = parte entera máxima + 0,99). */
const fitsNumeric2 = (v: Json, maxInt: number): v is number => isNum(v) && v >= 0 && Math.round(v * 100) <= maxInt * 100 + 99;
const optNumeric2 = (v: Json, maxInt: number) => absent(v) || fitsNumeric2(v, maxInt);

/** Fecha de calendario real AAAA-MM-DD (rechaza 2026-02-30, 2026-13-01, «mañana»…). */
export function isCalendarDate(v: Json): v is string {
  if (typeof v !== "string") return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 1 || mo < 1 || mo > 12 || d < 1) return false;
  const days = [31, (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
  return d <= days;
}

const MACRO_KEYS_6 = ["protein", "carbs", "fat", "fiber", "salt", "sugars"] as const;

/** Motivo (en español, para el aviso) por el que un registro de inventario no es válido; `null` si lo es. */
export function inventoryRecordProblem(r: Json): string | null {
  if (!isObj(r)) return "hay un registro que no es un objeto";
  const label = isName(r.name) ? `«${r.name.trim().slice(0, 40)}»` : "un alimento sin nombre";
  if (!isStr(r.id)) return `${label} no tiene identificador`;
  if (!isName(r.name)) return "hay un alimento sin nombre";
  if (!isStr(r.unit)) return `${label} no tiene unidad`;
  if (!isStorage(r.storage)) return `${label}: ubicación válida requerida (${VALID_STORAGES.join(", ")})`;
  if (!fitsNumeric2(r.qty, 99_999_999)) return `${label} tiene una cantidad no válida (debe ser un número entre 0 y 99.999.999,99)`;
  if (!absent(r.expires) && r.expires !== "" && !isCalendarDate(r.expires)) return `${label} tiene una fecha de caducidad no válida (formato AAAA-MM-DD y fecha existente)`;
  if (!optNumeric2(r.price, 999_999)) return `${label} tiene un precio no válido (debe ser un número entre 0 y 999.999,99)`;
  if (!optNumeric2(r.kcal, 99_999)) return `${label} tiene unas kcal no válidas (número entre 0 y 99.999,99)`;
  for (const k of MACRO_KEYS_6) if (!optNumeric2(r[k], 9_999)) return `${label} tiene un valor de ${k === "protein" ? "proteína" : k} no válido (número entre 0 y 9.999,99)`;
  if (!optNumeric2(r.unitSize, 999_999)) return `${label} tiene un tamaño de unidad no válido (número entre 0 y 999.999,99)`;
  if (!absent(r.unitSizeUnit) && r.unitSizeUnit !== "g" && r.unitSizeUnit !== "ml") return `${label} tiene una unidad de tamaño no válida (g o ml)`;
  if (!absent(r.brand) && !isStr(r.brand)) return `${label} tiene una marca no válida`;
  if (!absent(r.imageUrl) && !isStr(r.imageUrl)) return `${label} tiene una imagen no válida`;
  if (!absent(r.allergenTags) && !(Array.isArray(r.allergenTags) && r.allergenTags.every(isStr))) return `${label} tiene alérgenos no válidos`;
  return null;
}
/**
 * Identificador con el que cada alimento llega a Supabase: `ensureUuid` (el mismo de `pushState`) y, como PostgreSQL
 * compara los uuid sin distinguir mayúsculas, en minúsculas. Dos registros con el mismo valor harían fallar el
 * upsert completo (21000: «ON CONFLICT DO UPDATE command cannot affect row a second time»).
 */
export const inventoryRowId = (id: string): string => ensureUuid(id).toLowerCase();

/** Primer par de alimentos que terminan con el mismo identificador; `null` si todos son únicos. No decide cuál conservar. */
export function duplicateInventoryIds(list: readonly Obj[]): { first: string; second: string } | null {
  const seen = new Map<string, string>();
  for (const r of list) {
    if (!isStr(r.id) || !isName(r.name)) continue; // los registros inválidos ya se rechazan por otro motivo
    const key = inventoryRowId(r.id);
    const previous = seen.get(key);
    if (previous !== undefined) return { first: previous, second: r.name.trim() };
    seen.set(key, r.name.trim());
  }
  return null;
}
/** Campos mínimos por registro, según los tipos de `@foodos/types` y lo que las vistas leen sin comprobar. */
const RECORD_RULES: Record<string, (r: Obj) => boolean> = {
  inventory: (r) => inventoryRecordProblem(r) === null, // incluye storage (la búsqueda usa storage.toLowerCase()) y los rangos de las columnas de Supabase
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
    const problem = imported.inventory.map(inventoryRecordProblem).find((p) => p !== null);
    return { ok: false, reason: `Inventario no válido: ${problem ?? "hay registros inválidos"}.` };
  }
  // Identificadores únicos tras la misma normalización que la sincronización: si no, se rechaza el archivo entero
  // (no se elige qué registro conservar ni se reasignan identificadores en silencio).
  const dup = duplicateInventoryIds(imported.inventory as Obj[]);
  if (dup) {
    return {
      ok: false,
      reason: `Inventario no válido: «${dup.first.slice(0, 40)}» y «${dup.second.slice(0, 40)}» tienen el mismo identificador (se comparan sin distinguir mayúsculas de minúsculas). No se importa nada para no elegir uno de los dos.`,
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
