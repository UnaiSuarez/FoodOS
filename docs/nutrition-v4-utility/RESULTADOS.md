# Utilidad de la comparación v3.1/v4 con diarios variados — resultados

Generado por `apps/web/src/lib/nutrition-v4-utility.test.ts`. **No editar a mano.** Datos ficticios; ventana de 28 días.

La puerta de integridad (0.85: 24 de 28 días) es **experimental, sin calibrar**. Nada de esto aprueba un umbral de producción.

## Diarios

- **A1 · Bien documentado, pesado:** 3 comidas/día de inventario manual con estado en el nombre, todas con «he pesado».
- **A2 · Bien documentado, sin pesar:** Lo mismo, registrando la cantidad por el camino por defecto.
- **A3 · Bien documentado, productos escaneados:** 3 comidas/día de productos con código de barras, pesadas.
- **B · Mixto:** Base pesada; comida con receta 2 días/semana y estimación de IA 1; cena de plato rápido 1 día/semana.
- **C · Antiguo e incompleto:** Dos semanas de entradas anteriores a las etiquetas, dos de catálogo local; 6 días sin registrar, 4 con una sola comida pequeña, 10 sin objetivo y 10 pesajes.

## Días fiables y provisionales

«Fiables» y «provisionales» son recuentos del informe. «Cuentan» es el recuento exacto de días con kcal fiables y no provisionales que usa la puerta experimental.

| Diario | Con registro | Plausibles | Con objetivo | Fiables (kcal) | Provisionales | Solo sin etiquetar | Sin registro | Cuentan |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A1 | 28 | 28 | 28 | 28 | 0 | 0 | 0 | 28 |
| A2 | 28 | 28 | 28 | 28 | 28 | 0 | 0 | 0 |
| A3 | 28 | 28 | 28 | 0 | 0 | 0 | 0 | 0 |
| B | 28 | 28 | 28 | 12 | 16 | 0 | 0 | 12 |
| C | 23 | 20 | 15 | 0 | 0 | 23 | 5 | 0 |

## Cantidad estimada frente a pesada

Cada pareja usa los mismos alimentos, kcal, procedencia y estado crudo/cocido; solo cambia si la cantidad se declara con «he pesado». Declararla afirma algo sobre la cantidad, nada más.

| Diario (28 días) | Cantidad | Fiables (kcal) | Provisionales | Fiables y no provisionales | Puerta |
| --- | --- | --- | --- | --- | --- |
| A2 · alimento manual con estado en el nombre | Estimada | 28 | 28 | 0 | blocked |
| A2 · alimento manual con estado en el nombre | Pesada y declarada | 28 | 0 | 28 | passed |
| El mismo diario con alimento sin procedencia (anterior a las etiquetas) | Estimada | 0 | 0 | 0 | blocked |
| El mismo diario con alimento sin procedencia (anterior a las etiquetas) | Pesada y declarada | 0 | 0 | 0 | blocked |
| El mismo diario con producto escaneado (crudo/cocido sin confirmar) | Estimada | 0 | 28 | 0 | blocked |
| El mismo diario con producto escaneado (crudo/cocido sin confirmar) | Pesada y declarada | 0 | 0 | 0 | blocked |

## Por qué no cuenta cada día

| Causa | A1 | A2 | A3 | B | C |
| --- | --- | --- | --- | --- | --- |
| Fiable y no provisional | 28 | 0 | 0 | 12 | 0 |
| Sin registro | 0 | 0 | 0 | 0 | 5 |
| Alguna comida sin procedencia de kcal (receta, plato, catálogo, antigua) | 0 | 0 | 0 | 12 | 23 |
| Kcal estimadas o estado crudo/cocido sin confirmar | 0 | 0 | 28 | 4 | 0 |
| Fiable, pero cantidad sin confirmar (provisional) | 0 | 28 | 0 | 0 | 0 |

## Qué decide el motor y qué impide la propuesta

| Diario | Motor v4 | V3.1 propondría | Puerta | Qué impide una propuesta utilizable |
| --- | --- | --- | --- | --- |
| A1 | propuesta hipotética -100 kcal/día | -100 kcal/día | passed | Nada: llega a propuesta y la puerta experimental no la veta. |
| A2 | propuesta hipotética -100 kcal/día | -100 kcal/día | blocked | Calidad (puerta experimental): cuentan 0 de 28 días. Pide 24. Causas por día: fiable, pero cantidad sin confirmar (provisional) (28 días). |
| A3 | propuesta hipotética -100 kcal/día | -100 kcal/día | blocked | Calidad (puerta experimental): cuentan 0 de 28 días. Pide 24. Causas por día: kcal estimadas o estado crudo/cocido sin confirmar (28 días). |
| B | propuesta hipotética -100 kcal/día | -100 kcal/día | blocked | Calidad (puerta experimental): cuentan 12 de 28 días. Pide 24. Causas por día: alguna comida sin procedencia de kcal (receta, plato, catálogo, antigua) (12 días); kcal estimadas o estado crudo/cocido sin confirmar (4 días). |
| C | insufficient_evidence: weight_measurements_below_minimum, intake_records_missing_daily_targets, intake_plausible_coverage_below_minimum | no | blocked | Hay menos de 21 pesajes en la ventana de 29 días. Hay días con comidas registradas sin objetivo guardado para su fecha. La cobertura del registro de comidas no llega al 85 % de los 28 días. Calidad (puerta experimental): cuentan 0 de 28 días. Pide 24. Causas por día: alguna comida sin procedencia de kcal (receta, plato, catálogo, antigua) (23 días); sin registro (5 días). |

## Cada camino de registro

| Camino | Estado de kcal | Crudo/cocido | Cantidad | Día solo con él | Día pesado + 10 % por este camino | Día pesado + 40 % por este camino |
| --- | --- | --- | --- | --- | --- | --- |
| Inventario manual con estado en el nombre, «he pesado» | known_nonzero | confirmed | high | Fiable y no provisional | Fiable y no provisional | Fiable y no provisional |
| El mismo alimento, cantidad sin pesar (camino por defecto) | known_nonzero | confirmed | low | Fiable, pero cantidad sin confirmar (provisional) | Fiable y no provisional | Fiable, pero cantidad sin confirmar (provisional) |
| Producto escaneado (Open Food Facts), «he pesado» | known_nonzero | unknown | high | Kcal estimadas o estado crudo/cocido sin confirmar | Fiable y no provisional | Kcal estimadas o estado crudo/cocido sin confirmar |
| Catálogo local, «he pesado» | legacy_unlabeled | confirmed | high | Alguna comida sin procedencia de kcal (receta, plato, catálogo, antigua) | Alguna comida sin procedencia de kcal (receta, plato, catálogo, antigua) | Alguna comida sin procedencia de kcal (receta, plato, catálogo, antigua) |
| Receta cocinada | legacy_unlabeled | unknown | low | Alguna comida sin procedencia de kcal (receta, plato, catálogo, antigua) | Alguna comida sin procedencia de kcal (receta, plato, catálogo, antigua) | Alguna comida sin procedencia de kcal (receta, plato, catálogo, antigua) |
| Receta registrada desde el plan | legacy_unlabeled | unknown | low | Alguna comida sin procedencia de kcal (receta, plato, catálogo, antigua) | Alguna comida sin procedencia de kcal (receta, plato, catálogo, antigua) | Alguna comida sin procedencia de kcal (receta, plato, catálogo, antigua) |
| Plato rápido del planificador | legacy_unlabeled | unknown | low | Alguna comida sin procedencia de kcal (receta, plato, catálogo, antigua) | Alguna comida sin procedencia de kcal (receta, plato, catálogo, antigua) | Alguna comida sin procedencia de kcal (receta, plato, catálogo, antigua) |
| Plato compuesto en el diario | legacy_unlabeled | unknown | low | Alguna comida sin procedencia de kcal (receta, plato, catálogo, antigua) | Alguna comida sin procedencia de kcal (receta, plato, catálogo, antigua) | Alguna comida sin procedencia de kcal (receta, plato, catálogo, antigua) |
| Comida externa estimada por IA | estimated | not_applicable | low | Kcal estimadas o estado crudo/cocido sin confirmar | Fiable y no provisional | Kcal estimadas o estado crudo/cocido sin confirmar |
| Entrada anterior a las etiquetas (migrada) | legacy_unlabeled | unknown | low | Alguna comida sin procedencia de kcal (receta, plato, catálogo, antigua) | Alguna comida sin procedencia de kcal (receta, plato, catálogo, antigua) | Alguna comida sin procedencia de kcal (receta, plato, catálogo, antigua) |

## Cuántos días con un plato rápido (10 % de las kcal) aguanta un diario perfecto

| Días con plato rápido | Cuentan | Puerta | Motor v4 |
| --- | --- | --- | --- |
| 0 | 28 | passed | propuesta hipotética -100 kcal/día |
| 1 | 27 | passed | propuesta hipotética -100 kcal/día |
| 2 | 26 | passed | propuesta hipotética -100 kcal/día |
| 4 | 24 | passed | propuesta hipotética -100 kcal/día |
| 5 | 23 | blocked | propuesta hipotética -100 kcal/día |
| 8 | 20 | blocked | propuesta hipotética -100 kcal/día |
| 12 | 16 | blocked | propuesta hipotética -100 kcal/día |

## Contrafácticos: días que contarían con cada mejora

Cada celda muestra cuántos días cuentan y el resultado de la puerta experimental. Las mejoras de captura se simulan sobre estos diarios y suponen que el dato añadido es cierto.

| Mejora supuesta | A2 | A3 | B | C |
| --- | --- | --- | --- | --- |
| Hoy | 0 de 28 (veta) | 0 de 28 (veta) | 12 de 28 (veta) | 0 de 28 (veta) |
| (1) Declarar «he pesado» al consumir inventario (ya posible también en «Registrar comida») | 28 de 28 (pasa) | 0 de 28 (veta) | 12 de 28 (veta) | 0 de 28 (veta) |
| (2a) El total de receta y plato compuesto hereda la procedencia de sus ingredientes | 0 de 28 (veta) | 0 de 28 (veta) | 12 de 28 (veta) | 0 de 28 (veta) |
| (2b) (2a) + confirmar la cantidad de la ración | 0 de 28 (veta) | 0 de 28 (veta) | 20 de 28 (veta) | 0 de 28 (veta) |
| (3) (2b) + el plato rápido declara su procedencia | 0 de 28 (veta) | 0 de 28 (veta) | 24 de 28 (pasa) | 0 de 28 (veta) |
| (4) Confirmar crudo/cocido en productos escaneados | 0 de 28 (veta) | 28 de 28 (pasa) | 12 de 28 (veta) | 0 de 28 (veta) |
| Todas | 28 de 28 (pasa) | 28 de 28 (pasa) | 24 de 28 (pasa) | 0 de 28 (veta) |
