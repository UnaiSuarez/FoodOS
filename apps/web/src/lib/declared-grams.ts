// «He pesado esta cantidad (g)» — reglas compartidas por los modales que ofrecen
// declarar un peso (ConsumeModal y la pestaña Inventario de LogMealModal). El
// escritor (`consumeInventoryItem`) vuelve a validar por su cuenta (§20.5).
import { hasAtMostTwoDecimals } from "@/lib/pg-numeric";

// El modo pesado solo se ofrece con inventario en gramos: en "kg",
// inventory_items.quantity numeric(10,2) deja 10 g de granularidad y no
// conserva el peso declarado (1,5 kg − 233 g = 1,267 kg se guardaría como 1,27).
export const WEIGHABLE_UNIT = "g";

/** §20.5 — mismo saneado estricto que `sanitizeFoodLogProvenance`: finito,
 *  estrictamente positivo y con como mucho 2 decimales (la precisión
 *  persistida), o un mensaje de error comprensible. Nunca convierte una
 *  entrada vacía o inválida en 0 ni redondea en silencio un peso con más
 *  decimales: lo rechaza. */
export function parseDeclaredGrams(raw: string): { value: number } | { error: string } {
  const text = raw.trim().replace(",", ".");
  if (text === "") return { error: "Indica cuántos gramos has pesado." };
  const value = Number(text);
  if (!Number.isFinite(value)) return { error: "No es un número válido." };
  if (value <= 0) return { error: "Debe ser mayor que 0." };
  if (!hasAtMostTwoDecimals(value)) return { error: "Usa como máximo 2 decimales (0,01 g)." };
  return { value };
}
