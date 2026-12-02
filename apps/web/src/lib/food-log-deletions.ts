// Borrados EXPLÍCITOS del diario.
//
// Antes, la sincronización borraba del servidor toda fila de `food_log` que no
// estuviera en el estado local. Pero el estado local es parcial (la lectura
// carga como mucho 500 filas), así que lo no cargado se perdía. Ahora un
// borrado solo existe si una acción del usuario QUITÓ una entrada que este
// dispositivo tenía: se anota en la transición, no se deduce de una ausencia.

import type { FoodOSState } from "@foodos/types";
import { ensureUuid } from "./utils";

/** El mismo identificador con el que la entrada vive en `food_log`. */
export const foodLogRowId = (id: string): string => ensureUuid(id).toLowerCase();

/**
 * Lista de borrados pendientes tras pasar de `previous` a `next`:
 * lo ya anotado en `previous`, más lo que `next` ha quitado, menos lo que está
 * presente en `next` (deshacer un borrado lo retira de la lista). La lista que
 * traiga `next` se ignora: restaurar una copia o importar un archivo no puede
 * introducir ni perder borrados.
 */
export function recordFoodLogDeletions(previous: FoodOSState, next: FoodOSState): string[] {
  const present = new Set((next.foodLog ?? []).map((e) => foodLogRowId(e.id)));
  const deleted = new Set(previous.deletedFoodLogIds ?? []);
  for (const entry of previous.foodLog ?? []) deleted.add(foodLogRowId(entry.id));
  // Solo quedan: lo anotado antes y lo que estaba en `previous`, si ya no está.
  return [...deleted].filter((id) => !present.has(id));
}

/** Ids a borrar en el servidor al sincronizar `state`: nunca uno que el propio estado contiene. */
export function pendingFoodLogDeletes(state: FoodOSState): string[] {
  const present = new Set((state.foodLog ?? []).map((e) => foodLogRowId(e.id)));
  const listed = Array.isArray(state.deletedFoodLogIds) ? state.deletedFoodLogIds : [];
  return [...new Set(listed.filter((id): id is string => typeof id === "string").map(foodLogRowId))].filter((id) => !present.has(id));
}

/** Aplica la anotación sobre `next` (lo muta). Sin borrados no deja el campo. */
export function trackFoodLogDeletions(previous: FoodOSState, next: FoodOSState): void {
  const deleted = recordFoodLogDeletions(previous, next);
  if (deleted.length > 0) next.deletedFoodLogIds = deleted;
  else delete next.deletedFoodLogIds;
}
