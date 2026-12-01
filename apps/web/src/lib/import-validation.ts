// E17-02: validación de un archivo de importación ANTES de aplicarlo al estado.
// Antes solo se comprobaba que `inventory` fuera un array y después se hacía `Object.assign(draft, imported)`:
// un archivo con cualquier otro campo de tipo equivocado (p. ej. `mealPlan: 5`) se aplicaba entero y, además,
// se sincronizaba a la nube. Ahora solo pasan los campos que EXISTEN en el estado por defecto y tienen una forma
// compatible; el resto se descarta y se cuenta. Es una validación estructural (tipo de cada campo y, en las listas
// de objetos, que cada elemento sea un objeto); no valida cada propiedad de cada registro.

type Json = unknown;

const isPlainObject = (v: Json): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

/** Listas cuyos elementos son registros (objetos); un `null`, un número o un texto dentro de ellas rompería la interfaz. */
const OBJECT_LISTS = new Set([
  "inventory", "cart", "expenses", "incomeSources", "recurringExpenses", "foodLog", "weightLog",
  "customRecipes", "plannerQuickMeals", "routines", "workoutLog",
]);

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function hasForbiddenKey(value: Json, depth = 0): boolean {
  if (depth > 20 || typeof value !== "object" || value === null) return false;
  for (const key of Object.keys(value as object)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (hasForbiddenKey((value as Record<string, unknown>)[key], depth + 1)) return true;
  }
  return false;
}

function compatible(key: string, value: Json, reference: Json): boolean {
  if (Array.isArray(reference)) {
    if (!Array.isArray(value)) return false;
    return !OBJECT_LISTS.has(key) || value.every(isPlainObject);
  }
  if (reference === null) return value === null || isPlainObject(value) || typeof value === "string" || typeof value === "number";
  if (isPlainObject(reference)) return isPlainObject(value);
  return typeof value === typeof reference;
}

export type ImportValidation =
  | { ok: true; clean: Record<string, unknown>; applied: string[]; ignored: string[] }
  | { ok: false; reason: string };

/** `reference` = estado por defecto (define qué campos existen y su forma). */
export function validateImportedState(imported: Json, reference: Record<string, unknown>): ImportValidation {
  if (!isPlainObject(imported)) return { ok: false, reason: "El archivo no contiene un objeto de estado." };
  if (hasForbiddenKey(imported)) return { ok: false, reason: "El archivo contiene claves no permitidas." };
  if (!Array.isArray(imported.inventory)) return { ok: false, reason: "Falta la lista de inventario: no parece un export de FoodOS." };

  const clean: Record<string, unknown> = {};
  const applied: string[] = [];
  const ignored: string[] = [];
  for (const key of Object.keys(imported)) {
    if (!(key in reference)) { ignored.push(key); continue; } // campo desconocido: no se copia
    if (compatible(key, imported[key], reference[key])) { clean[key] = imported[key]; applied.push(key); }
    else ignored.push(key);
  }
  if (!applied.includes("inventory")) return { ok: false, reason: "La lista de inventario del archivo no es válida." };
  return { ok: true, clean, applied, ignored };
}
