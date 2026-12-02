"use client";

// Lecturas de la comparación v3.1/v4: dos SELECT (objetivos por fecha e
// identificadores del diario de la ventana). Ninguna escritura. Cada resultado
// viaja etiquetado con la consulta que lo produjo y se enmascara EN EL RENDER:
// al cambiar de cuenta, el primer render de B nunca ve nada de A.

import { useEffect, useState } from "react";
import { remote } from "./data-layer";
import type { DateWindow, FoodLogWindowRead } from "./nutrition-v4-comparison-inputs";

/**
 * `revision` fuerza una relectura cuando el diario cargado cambia o la persona
 * pide actualizar. `scopeKey` = id de la cuenta.
 */
export function useFoodLogWindowRead(enabled: boolean, scopeKey: string, window: DateWindow, revision: string): FoodLogWindowRead {
  const key = `${scopeKey}|${window.startDateKey}|${window.endDateKey}|${revision}`;
  const [stored, setStored] = useState<{ key: string; value: FoodLogWindowRead }>({ key, value: { status: "loading" } });

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void remote.getFoodLogWindowIds(window.startDateKey, window.endDateKey).then((result) => {
      if (cancelled) return;
      setStored({ key, value: result.ok ? { status: "ready", remoteIds: result.ids, exact: result.exact } : { status: "error", error: result.error } });
    });
    return () => { cancelled = true; };
    // `key` resume scopeKey, ventana y revisión.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, key]);

  return stored.key === key ? stored.value : { status: "loading" };
}
