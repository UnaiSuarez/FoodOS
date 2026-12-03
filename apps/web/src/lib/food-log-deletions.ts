// Borrados EXPLÍCITOS del diario.
//
// Antes, la sincronización borraba del servidor toda fila de `food_log` que no
// estuviera en el estado local. Pero el estado local es parcial (la lectura
// carga como mucho 500 filas), así que lo no cargado se perdía. Ahora un
// borrado solo existe si una acción del usuario QUITÓ una entrada que este
// dispositivo tenía: se anota en la transición, no se deduce de una ausencia.
//
// Un borrado vive SOLO hasta que el servidor lo confirma. Si se repitiera en
// sincronizaciones posteriores, volvería a borrar una entrada que otro
// dispositivo hubiera restaurado con el mismo id. Cada anotación lleva el
// identificador de la operación que la creó (`opId`): confirmar una operación
// no retira un borrado posterior, aunque sea de la misma entrada.

import type { FoodLogDeletion, FoodOSState } from "@foodos/types";
import { ensureUuid } from "./utils";

/** El mismo identificador con el que la entrada vive en `food_log`. */
export const foodLogRowId = (id: string): string => ensureUuid(id).toLowerCase();

export const deletionKey = (d: FoodLogDeletion): string => `${d.id}#${d.opId}`;

function listed(state: FoodOSState): FoodLogDeletion[] {
  const raw: unknown = state.pendingFoodLogDeletions;
  if (!Array.isArray(raw)) return [];
  return raw.filter((d): d is FoodLogDeletion =>
    Boolean(d) && typeof (d as FoodLogDeletion).id === "string" && typeof (d as FoodLogDeletion).opId === "string");
}

const presentIds = (state: FoodOSState): Set<string> => new Set((state.foodLog ?? []).map((e) => foodLogRowId(e.id)));

/**
 * Borrados pendientes tras pasar de `previous` a `next`: los que `previous` ya
 * tenía, más lo que `next` ha quitado (anotado con `opId`), menos lo que está
 * presente en `next` (deshacer un borrado lo retira). La lista que traiga
 * `next` se ignora: restaurar una copia o importar un archivo no puede
 * introducir ni perder borrados.
 */
export function recordFoodLogDeletions(previous: FoodOSState, next: FoodOSState, opId: string): FoodLogDeletion[] {
  const present = presentIds(next);
  const removed = [...presentIds(previous)].filter((id) => !present.has(id));
  const removedNow = new Set(removed);
  return [
    ...listed(previous).filter((d) => !present.has(d.id) && !removedNow.has(d.id)),
    ...removed.map((id) => ({ id, opId })),
  ];
}

/** Aplica la anotación sobre `next` (lo muta). Sin borrados no deja el campo. */
export function trackFoodLogDeletions(previous: FoodOSState, next: FoodOSState, opId: string): void {
  const pending = recordFoodLogDeletions(previous, next, opId);
  if (pending.length > 0) next.pendingFoodLogDeletions = pending;
  else delete next.pendingFoodLogDeletions;
}

/** Lo que hay que borrar en el servidor al sincronizar `state`: nunca un id que el propio estado contiene ni
    una operación ya confirmada. */
export function pendingFoodLogDeletes(state: FoodOSState, confirmed: ReadonlySet<string> = new Set()): FoodLogDeletion[] {
  const present = presentIds(state);
  const out = new Map<string, FoodLogDeletion>();
  for (const d of listed(state)) {
    if (!present.has(foodLogRowId(d.id)) && !confirmed.has(deletionKey(d))) out.set(deletionKey(d), d);
  }
  return [...out.values()];
}

/** `state` sin las operaciones de `keys`; la MISMA referencia si no había ninguna. Los borrados posteriores quedan. */
export function withoutDeletions(state: FoodOSState, keys: ReadonlySet<string>): FoodOSState {
  const before = listed(state);
  const after = before.filter((d) => !keys.has(deletionKey(d)));
  if (after.length === before.length) return state;
  const next = { ...state };
  if (after.length > 0) next.pendingFoodLogDeletions = after;
  else delete next.pendingFoodLogDeletions;
  return next;
}

// ─── Registro durable de operaciones confirmadas ────────────────────────
//
// Retirar la anotación del estado no basta: puede seguir en copias que ya
// existían (un envío en cola, un reintento del mismo estado, otra pestaña). El
// envío consulta además este registro, por cuenta, y nunca repite una
// operación confirmada.

const CONFIRMED_PREFIX = "foodos-foodlog-confirmed-v1-";
const CONFIRMED_LIMIT = 2000;
const inMemory = new Map<string, Set<string>>();

export function readConfirmedFoodLogDeletions(userId: string): Set<string> {
  const keys = new Set(inMemory.get(userId));
  try {
    const raw = JSON.parse(localStorage.getItem(CONFIRMED_PREFIX + userId) ?? "[]") as unknown;
    if (Array.isArray(raw)) for (const k of raw) if (typeof k === "string") keys.add(k);
  } catch { /* ilegible: queda lo recordado en memoria */ }
  return keys;
}

export function rememberConfirmedFoodLogDeletions(userId: string, deletions: readonly FoodLogDeletion[]): void {
  const keys = readConfirmedFoodLogDeletions(userId);
  for (const d of deletions) keys.add(deletionKey(d));
  const recent = [...keys].slice(-CONFIRMED_LIMIT);
  inMemory.set(userId, new Set(recent));
  try {
    localStorage.setItem(CONFIRMED_PREFIX + userId, JSON.stringify(recent));
  } catch (error) {
    console.warn("FoodOS: no se pudo recordar un borrado confirmado", error);
  }
}
