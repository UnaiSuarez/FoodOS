# Nutrition v4 — comparación de solo lectura (fases B1 y B2)

**V4 sigue desactivado.** Esta entrega añade una tarjeta en *Ajustes → administrador*, junto al diagnóstico de cobertura (que no cambia). Compara V3.1 vigente con una simulación de V4. No aplica, propone ni guarda nada. Sin migraciones.

Base: `v1.0.0` (`b7188d4`). Referencia: fases B1/B2 del contrato de integración v2 (rama `design/nutrition-v4-integration-contract`, no fusionada).

## 1. Piezas

| Pieza | Archivo | Papel |
|---|---|---|
| Gateway de revisión | `apps/web/src/lib/nutrition-v4-review-gateway.ts` | Cinco funciones puras del motor; segunda y última excepción de la frontera (`web-gateway-boundary.test.ts`) |
| Adaptadores | `apps/web/src/lib/nutrition-v4-comparison-inputs.ts` | Estado real → entradas del motor; completitud y composición del diario |
| Cálculo | `apps/web/src/lib/nutrition-v4-comparison.ts` | Orquestador puro: `entrada → modelo` |
| Lecturas | `use-nutrition-comparison-reads.ts`, `RemoteAdapter.getFoodLogWindowIds` | Dos `SELECT`: objetivos por fecha e identificadores del diario de la ventana |
| Tarjeta | `apps/web/src/components/dashboard/NutritionV4ComparisonPanel.tsx` | Solo pinta |

El cálculo de V3.1 reutiliza `calcDailyTargets`, `resolveHistoricalGoal` y `getAdaptiveDiagnostics` (la misma decisión que muestra la app). La integridad reutiliza `buildDiaryIntegrityInput` y el gateway de cobertura.

## 2. Qué es motor y qué es calidad

| Campo | Qué es |
|---|---|
| `coordinator` | Resultado de la revisión adaptativa V4, sin tocar. Solo se ejecuta con la entrada acreditada |
| `integrityReport` | Informe por nutriente (fiable, provisional, sin etiquetar, sin registro) |
| `integrityGate` | Puerta **experimental** `integration-policy-v1`, sin calibrar: días fiables en kcal **y** no provisionales en la misma fecha (`daysWithReliableNonProvisionalData`, contados por el kernel) ≥ 0,85 de los 28 de la ventana; fiabilidad diaria 0,8; provisional 0,25. Solo veta o anota. Sustituye a la cota `fiables − provisionales` (D6c), que restaba dos veces los días no fiables y provisionales |
| Cobertura del registro | Días con comidas plausibles (otra medida, del motor; su 0,85 es la heurística heredada de V3.1) |
| `presentation` | Texto derivado; nunca sustituye a los anteriores |

La propuesta hipotética aparece **solo** si el motor devuelve `adjustment_proposal`. Si la puerta bloquea, se dice «V4 habría propuesto X, pero la calidad del registro no es verificable».

Hipótesis de comparación (no son preferencias ni datos del usuario): objetivo actual → prioridad por equivalencia energética; días de gym → `strength`, resto → `rest`. Autoinforme de salud, embarazo/lactancia y fuerza confirmada: no recogidos. `macroPreference` no tiene canal en V4.

## 3. Completitud del diario (límite de 500 filas)

1. Si hay ≥500 filas cargadas y ninguna es **estrictamente** anterior al inicio de la ventana ⇒ **desconocida** (el corte puede haber partido ese día). En cualquier modo.
2. Con cuenta, además: el total del estado local mezcla filas remotas y locales y no acredita nada. Se leen del servidor todos los identificadores de la ventana (paginando contra el recuento exacto) y tienen que estar todos en el diario cargado. Lectura pendiente, fallida, parcial o con filas ausentes ⇒ desconocida.
3. Sin cuenta: «completo» significa solo respecto a lo guardado en el dispositivo.

Con completitud desconocida o histórico de objetivos en carga/error, la revisión V4 **no se ejecuta**.

**Cuándo vuelve a leer:** cuando cambian las entradas de la ventana (cuáles, no cuántas: sustituir una por otra cuenta), cuando el servidor confirma un borrado pendiente, tras una hidratación y con «Volver a leer». Mientras la lectura está en curso o el servidor aún no tiene el cambio, la completitud es desconocida.

## 4. Hallazgo corregido en #158: borrado de filas fuera del límite en `v1.0.0`

En `v1.0.0`, `pullState` leía el diario con `limit(500)` y `pushState` usaba `syncTable("food_log")` para borrar las filas ausentes del estado local. Una cuenta con más de 500 filas podía perder las más antiguas en la primera sincronización completa.

- `data-layer` real contra un servidor en memoria: 520 filas → 500 tras un `pull` + `push` sin tocar el diario.
- Stack desechable (Auth + PostgREST + Postgres 17), evidencia `V3` de `comparison.stack.ts`: 502 filas sintéticas sembradas → **500 solo con iniciar sesión**, sin editar nada; la tarjeta no escribió.

Esta rama incorpora el arreglo de [#158](https://github.com/UnaiSuarez/FoodOS/pull/158). El diario remoto solo borra entradas eliminadas explícitamente. La lectura del estado local sigue limitada a 500 filas.

Consecuencia para la comparación: no puede detectar filas ya borradas; por eso la regla 1 no se levanta aunque el servidor coincida.

## 5. Reproducir

Desde la raíz, con Node 22 y `npm ci`:

```bash
npm run test --workspace @foodos/engine
npm run test --workspace @foodos/web
(cd packages/engine && npx tsc --noEmit)
(cd apps/web && npx tsc --noEmit && npx next build && npm run check:bundle-size)
(cd apps/web && npx playwright test nutrition-v4-comparison)   # modo local, datos ficticios
```

Capturas: `COMPARISON_SHOTS=<ruta absoluta> npx playwright test nutrition-v4-comparison`. El stack autenticado (`comparison.stack.ts`) corre en el workflow *Plan-state stack* con Supabase CLI/Docker desechable.

A mano: `npm run dev` sin variables de Supabase (modo local, la persona es administradora), Ajustes → «Comparación V3.1 vigente / V4 simulada» → «Calcular comparación».

## 6. Capturas (datos ficticios)

| Caso | Escritorio | Móvil |
|---|---|---|
| Datos suficientes, diferencia explicada | [captura](nutrition-v4-comparison/escritorio-datos-suficientes.png) | [captura](nutrition-v4-comparison/movil-datos-suficientes.png) |
| Falta evidencia, se entiende por qué | [captura](nutrition-v4-comparison/escritorio-falta-evidencia.png) | [captura](nutrition-v4-comparison/movil-falta-evidencia.png) |

Los elementos flotantes de la app se ocultan solo para la captura.

## 7. Límites y pendiente

- Las decisiones D1c–D6c del contrato se usan **solo para comparar**; ninguna queda aprobada para propuestas reales.
- Con los caminos de captura actuales, casi ningún diario real superará la puerta de integridad.
- Peso y sesiones no tienen procedencia: no se distinguen pesajes sintéticos.
- La referencia es «hoy» (o la fecha simulada), con el día en curso dentro de la ventana (D17 pendiente).
- No probado contra Supabase alojado ni con datos reales.
- La tarjeta no se refresca sola si cambia el histórico de objetivos en el servidor, ni si otro dispositivo cambia el diario sin que esta sesión se entere: «Volver a leer».
- Utilidad con diarios variados: [nutrition-v4-utility](nutrition-v4-utility/README.md).
