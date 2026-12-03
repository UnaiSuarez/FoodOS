# ¿Es útil la comparación v3.1/v4 con diarios variados?

Cifras completas y reproducibles: [RESULTADOS.md](RESULTADOS.md). Diarios **ficticios**, construidos con las funciones que usa la app para capturar alimentos y registrar comidas. **V4 sigue desactivado** y el 85 % sigue siendo experimental: nada de esto aprueba un umbral.

```bash
cd apps/web
npx vitest run src/lib/nutrition-v4-utility.test.ts      # falla si la tabla ya no coincide
npx vitest run src/lib/nutrition-v4-utility.test.ts -u   # la regenera
```

## Respuesta corta

El motor llega a propuesta en cuanto hay peso, objetivos y cobertura. Lo que la comparación puede **concluir** es casi siempre «provisional»: solo el diario con alimentos manuales con estado en el nombre **y pesados** pasa la puerta.

| Diario (28 días) | Días que cuentan | Motor | Puerta experimental |
|---|---|---|---|
| A1 bien documentado, pesado | 28 | propone −100 | pasa |
| A2 lo mismo sin pesar | 0 | propone −100 | veta |
| A3 productos escaneados, pesados | 0 | propone −100 | veta |
| B mixto (recetas, IA, platos rápidos) | 12 | propone −100 | veta |
| C antiguo e incompleto | 0 | falta evidencia (pesajes, objetivos, cobertura) | veta |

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

- **Cantidad en el camino habitual:** sin declarar el peso, la cantidad es `low` y el día queda provisional. «He pesado» está disponible en `ConsumeModal` y en la pestaña de inventario de «Registrar comida» (`LogMealModal`), solo con inventario en gramos y desmarcado por defecto.
- **Productos escaneados:** `resolveFoodStateConfidenceForProduct` devuelve siempre `unknown`; en ningún punto se pregunta crudo/cocido.
- **Catálogo local:** `localCatalogStatusFromValue` es `legacy_unlabeled` por decisión (sin fuente por ficha).
- **Entradas antiguas:** no hay nada que recuperar.

## Recuento exacto

El [PR #160](https://github.com/UnaiSuarez/FoodOS/pull/160) incorporó el recuento exacto de días con kcal fiables y no provisionales. Con cuatro días que incluyen un plato rápido en un diario por lo demás fiable, cuentan **24 de 28** y la puerta pasa. Con cinco, cuentan **23 de 28** y bloquea. El diario mixto B sigue en 12 de 28 con las vías actuales. En la simulación, llega a 24 de 28 si se conserva la procedencia de las recetas y los platos compuestos, se confirma la ración y se declara la procedencia de los platos rápidos.

## Recomendación (qué mejorar primero)

1. **Ofrecer «he pesado» en «Registrar comida»** (hecho). En A2, de 0 a 28 días si la persona pesa y lo declara. Pesar no basta si falta la procedencia o el estado crudo/cocido: esos diarios siguen en 0 (tabla «Cantidad estimada frente a pesada»).
2. **Conservar la procedencia del total en recetas y platos compuestos** cuando todos los ingredientes la tienen y no hay corrección manual, y permitir confirmar la ración. En B, de 12 a 20 días. Heredar sin confirmar la ración no sube ningún día.
3. **Declarar la procedencia al crear un plato rápido.** En B, de 20 a 24 días al añadirlo a la mejora anterior.
4. **Preguntar crudo o cocido al escanear.** En A3, de 0 a 28 días.

La prioridad entre las mejoras depende de cómo registre cada persona. Estos diarios ficticios muestran el efecto de cada cambio en los escenarios probados.

## Límites

- Los contrafácticos alteran las entradas dentro de la prueba y **suponen que el dato añadido es cierto**. De las mejoras, solo la 1 está implementada.
- La composición de los diarios determina las cifras; no representan a usuarios.
- Se usan las funciones de captura y registro. El paso de 0 a 28 de A2 se comprueba además pulsando el modal en `LogMealModal.weighed.test.tsx`.
- Peso y sesiones siguen sin procedencia.
- No se ha probado con datos reales ni con Supabase alojado.
