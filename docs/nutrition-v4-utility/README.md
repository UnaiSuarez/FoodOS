# ¿Es útil la comparación v3.1/v4 con diarios variados?

Cifras completas y reproducibles: [RESULTADOS.md](RESULTADOS.md). Diarios **ficticios**, construidos con las funciones que usa la app para capturar alimentos y registrar comidas. **V4 sigue desactivado** y el 85 % sigue siendo experimental: nada de esto aprueba un umbral.

```bash
cd apps/web
npx vitest run src/lib/nutrition-v4-utility.test.ts      # falla si la tabla ya no coincide
npx vitest run src/lib/nutrition-v4-utility.test.ts -u   # la regenera
```

## Respuesta corta

El motor llega a propuesta en cuanto hay peso, objetivos y cobertura. Lo que la comparación puede **concluir** es casi siempre «provisional»: solo el diario con alimentos manuales con estado en el nombre **y pesados** pasa la puerta.

| Diario (28 días) | Días que cuentan | Cota inferior | Motor | Puerta experimental |
|---|---|---|---|---|
| A1 bien documentado, pesado | 28 | 28 | propone −100 | pasa |
| A2 lo mismo sin pesar | 0 | 0 | propone −100 | veta |
| A3 productos escaneados, pesados | 0 | 0 | propone −100 | veta |
| B mixto (recetas, IA, platos rápidos) | 12 | 0 | propone −100 | veta |
| C antiguo e incompleto | 0 | 0 | falta evidencia (pesajes, objetivos, cobertura) | veta |

«Cuenta» = día con kcal fiables y no provisional.

## Recetas y platos rápidos: qué falta y dónde se pierde

Una sola comida así excluye el **día entero**, aunque sea el 5 % de las kcal: su total se guarda como `legacy_unlabeled`, y el informe no pondera un día con una comida de procedencia desconocida.

| Camino | Dato que falta | Dónde se pierde |
|---|---|---|
| Receta cocinada | Procedencia del **total** y confirmación de la ración | `Recipe` guarda solo los números (no si salen de `macroOverride`, de una suma parcial o de ingredientes verificados). `cookRecipe` escribe `recipeTotalProvenance`, que descarta la de los ingredientes aunque sea la mejor posible; la cantidad queda `low` |
| Receta desde el plan | Lo mismo | `findPlanEntry` devuelve solo título y macros; `buildPlanLogEntry` escribe `legacyTotalProvenance` |
| Plato rápido | Origen de sus números | `QuickMeal` no tiene ningún campo de procedencia: se pierde al **crearlo** |
| Plato compuesto | Procedencia del total | `buildDishLogEntry` recibe totales ya sumados |

Otros puntos de pérdida:

- **Cantidad en el camino habitual:** la pestaña de inventario de «Registrar comida» (`LogMealModal`) solo envía `{ qty }`. «He pesado» existe en `ConsumeModal`, no ahí. Sin declaración, la cantidad es `low` y el día queda provisional.
- **Productos escaneados:** `resolveFoodStateConfidenceForProduct` devuelve siempre `unknown`; en ningún punto se pregunta crudo/cocido.
- **Catálogo local:** `localCatalogStatusFromValue` es `legacy_unlabeled` por decisión (sin fuente por ficha).
- **Entradas antiguas:** no hay nada que recuperar.

## La puerta subestima

La «cota inferior» (D6c) es `días fiables − días provisionales`. Un día con receta o plato rápido **no es fiable y además es provisional**, así que se resta dos veces. Con 4 platos rápidos en un diario por lo demás perfecto cuentan 24 días (el mínimo), la cota dice 20 y la puerta veta. En el diario B, aun suponiendo arregladas recetas y platos rápidos, cuentan 24 y la cota dice 20.

## Recomendación (qué mejorar primero)

1. **Contar exacto antes de juzgar nada.** Que el informe de integridad exponga los días que son a la vez fiables y no provisionales, y la puerta use ese número. No cambia el umbral ni pide datos nuevos; sin esto, las mejoras siguientes quedan ocultas.
2. **Ofrecer «he pesado» en «Registrar comida».** Reutiliza el mecanismo existente. En A2, de 0 a 28 días *si la persona pesa*; la mejora ofrece declararlo, no lo supone.
3. **Que receta y plato compuesto conserven la procedencia de su total** cuando todos los ingredientes la tienen y no hay corrección manual, junto con una forma de confirmar la ración. En B, de 12 a 20 días. Heredar sin confirmar la ración no sube ningún día.
4. **Procedencia declarada al crear un plato rápido.** En B, de 20 a 24.
5. **Preguntar crudo/cocido al escanear.** En A3, de 0 a 28.

El orden entre 2, 3 y 5 depende de cómo registre cada persona, y esto no lo mide: son diarios inventados. Antes de decidir conviene contar, en la comparación de una cuenta real propia, qué causa predomina.

## Límites

- Los contrafácticos alteran las entradas dentro de la prueba y **suponen que el dato añadido es cierto**. Ninguna mejora está implementada.
- La composición de los diarios determina las cifras; no representan a usuarios.
- Se usan las funciones de captura y registro, no la interfaz pulsada a mano.
- Peso y sesiones siguen sin procedencia.
- No se ha probado con datos reales ni con Supabase alojado.
