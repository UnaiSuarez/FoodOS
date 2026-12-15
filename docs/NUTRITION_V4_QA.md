# Nutrition V4 en modo QA

V4 calcula la estrategia semanal, los objetivos diarios y los macros **solo** de las cuentas sintéticas que el
servidor habilita. Todo lo demás sigue en V3.1. Desactivada por defecto en los dos lados.

## Piezas

| Pieza | Dónde |
|---|---|
| Migración (tablas, RPC, guarda) | `supabase/migrations/20261214090000_nutrition_v4_qa.sql` |
| Cálculo del cliente y borrador de propuesta | `apps/web/src/lib/nutrition-v4-plan.ts` |
| Panel de propuestas | `apps/web/src/components/dashboard/NutritionV4ProposalPanel.tsx` |
| Interruptor de build | `NEXT_PUBLIC_NUTRITION_V4_QA=1` (`lib/nutrition-v4-flag.ts`) |

## Qué garantiza el servidor

- Habilitar solo con la clave de servicio y solo para correos de dominios reservados (`.invalid`, `.test`).
- El ajuste V4 se guarda aparte; el offset V3.1 no se toca.
- Como máximo una propuesta pendiente por cuenta (índice único).
- Aceptar comprueba, en la misma transacción, la base (perfil y revisión) y la evidencia (diario y pesajes), y guarda
  el ajuste, el objetivo del día, el snapshot y el estado de la propuesta. Repetirlo devuelve el mismo resultado sin
  volver a aplicar.
- Evidencia: al proponer, el cliente envía las filas del diario y de los pesajes de la ventana [referencia − 28
  días, referencia] que usó. El servidor calcula la huella de esas filas y la de las suyas con la misma función
  (n_nutrition_v4_evidence_digest); si no coinciden, no hay propuesta (evidence_mismatch: cambios sin guardar o
  hechos en otra sesión que este dispositivo no ha leído). La huella se guarda con la propuesta. Al aceptar (y al
  leer el estado) se recalcula; si el diario o los pesajes cambiaron, la propuesta caduca con motivo
  stale_evidence, los objetivos y el ajuste no cambian y la pantalla pide volver a calcular.
- Mientras se acepta, las escrituras de diario y pesajes de esa cuenta esperan al final de la transacción (cerrojo
  de transacción compartido; solo para cuentas V4 habilitadas), así que no pueden confirmarse entre la
  comprobación y el guardado.
- Un objetivo V4 no lo pisa un cliente V3.1, un cliente sin el marcador V4 ni una sesión con revisión anterior.
- La propuesta caduca a los 7 días, si cambia la base o si se deshabilita/habilita V4.

El servidor **no** verifica la aritmética del motor: las cifras de la propuesta las calcula el cliente. Solo
comprueba su forma (7 días, 800–10 000 kcal, suma igual al total semanal, ajuste de ±100 kcal/día).

## Parámetros experimentales

La puerta de integridad (85 % de días con kcal fiables y no provisionales, `integration-policy-v1`) **no está
calibrada**. Solo puede vetar una propuesta. No es un criterio aprobado para cuentas reales.

## Habilitar en un entorno de QA

No ejecutar contra producción.

1. Aplicar las migraciones en el proyecto de QA (`supabase db push` contra ese proyecto, o `supabase start`
   en local, que las aplica solas).
2. Construir o arrancar la web con `NEXT_PUBLIC_NUTRITION_V4_QA=1`.
3. Crear la cuenta sintética (correo `…@example.invalid`).
4. Con la clave de servicio (editor SQL del proyecto de QA):

```sql
select public.fn_nutrition_v4_set_enabled('<uuid de la cuenta>', true);
```

Habilitar empieza un plan nuevo (ajuste 0). La cuenta lo ve al recargar.

## Revertir

- Una cuenta: `select public.fn_nutrition_v4_set_enabled('<uuid>', false);` — al recargar, V3.1 vuelve a
  calcular los objetivos desde hoy con su offset de antes. El histórico, las propuestas y los snapshots quedan.
- Todo el build: quitar `NEXT_PUBLIC_NUTRITION_V4_QA` y volver a publicar. Antes, deshabilitar las cuentas
  V4: si no, la guarda impediría que el build V3.1 actualice sus objetivos V4 ya guardados.
- La migración puede quedarse aplicada: sin cuentas habilitadas no cambia nada.

## Límites conocidos

- Una segunda sesión abierta no se entera sola: converge al recargar o al usar el panel. Mientras tanto el
  servidor rechaza sus objetivos obsoletos.
- La evidencia vigilada es el diario y los pesajes de la ventana de 29 días que termina en la fecha de referencia (un
  superconjunto de lo que usa el cálculo). Un cambio fuera de la ventana, o en otra cuenta, no invalida; cualquier
  cambio dentro (editar, borrar, añadir, cambiar la procedencia de una comida) sí.
- El diario del dispositivo se limita a 500 filas: si no coincide con el servidor no se propone.
- El cerrojo de evidencia y el orden de bloqueos (cuenta → propuesta → cerrojo → perfil) están razonados y
  cubiertos en secuencia (PGlite y dos sesiones en el stack), pero no hay una prueba con dos transacciones
  realmente simultáneas.
- Si V4 no puede generar un plan seguro se muestran las cifras V3.1 y se avisa; no sustituyen un objetivo V4
  ya guardado.
- La planificación de comidas y las demás pantallas usan el objetivo V4; la comparación de Ajustes sigue
  comparando contra V3.1.
- Cambiar para cuentas reales exige otra migración (la restricción de dominios es deliberada), calibrar la
  puerta y revisar los puntos anteriores.
