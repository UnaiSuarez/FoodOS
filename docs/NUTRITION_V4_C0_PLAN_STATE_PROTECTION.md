# C0 — protección del estado de plan frente a una sincronización obsoleta

Estado: **implementado y revisable; migración SIN aplicar en ningún entorno remoto; V4 sin activar.** Este documento describe lo que hay en la rama `feature/plan-state-protection-c0` (base `origin/main` = `8d1b6a0`), no un candidato. Las decisiones de V4 (comparación, propuestas persistidas, activación) siguen fuera de esta entrega.

> **C0 protege el offset adaptativo, la calibración y el objetivo diario de HOY. NO protege las columnas decisionales del perfil** (`goal`, `weight_kg`, `activity_level`, `age`…): siguen con «el último escritor gana». Eso es C0b/C1 y no debe presentarse como protección del perfil. La reproducción R2 lo muestra.

---

## 1. Defecto

Un dispositivo con el estado anterior reenvía su snapshot **completo** en cuanto hace cualquier mutación («gana el pendiente local», `state.tsx` / `SYNC_DECISIONES.md`). `pushState` escribe, sin comprobar vigencia frente al servidor:

| Escritura | Qué arrastra del estado local |
|---|---|
| `user_profiles` (upsert, `extra_state` **reemplazado entero**) | `adaptiveKcalOffsetKcal`, `adaptiveCalibrationStartedAt`, `lastTargetChangedAt`, `lastCalculationEngineVersion` |
| `nutrition_goals` (upsert por `(user_id, goal_date)`) | Los objetivos de hoy, siempre que el ledger local coincida con `state.nutrition` — coherencia *interna* que un dispositivo obsoleto cumple igual que uno vigente |

Resultado reproducido (cliente real + esquema real, `results/repro.json`, esquema «previo»): A acepta −100 kcal/día; B obsoleto registra un peso y sincroniza → offset **0**, objetivo de hoy **2039** (el de antes), mientras la propuesta y el snapshot siguen diciendo «aceptado». Con respuesta perdida, el propio dispositivo que aceptó se deshace en su siguiente push.

## 2. Modelo de propiedad

| Dato | Naturaleza | Regla en servidor | Cambio legítimo posible desde un push |
|---|---|---|---|
| `adaptiveKcalOffsetKcal` | Resultado de una decisión explícita (el tipo ya decía «nunca lo escribe nada salvo aceptar una propuesta») | **Escritor único: `fn_accept_nutrition_adjustment`.** Un valor válido ya almacenado no cambia por un push. **Sin valor válido almacenado (ausente, NULL, inválido) la primera escritura válida lo inicializa** | Solo la inicialización |
| `adaptiveCalibrationStartedAt`, `lastTargetChangedAt` | Fecha del último reinicio por un cambio de perfil relevante en *cualquier* dispositivo | Fusión monótona: la mayor fecha **válida y admitida**; nunca retrocede ni vuelve a null; el valor inválido se sanea a null sin abortar | Sí: un reinicio legítimo pone «hoy» ≥ la anterior |
| `lastCalculationEngineVersion` | Sello de transición de motor | No vuelve a null/ausente | Sí: un sello nuevo |
| `nutrition_goals` de una fecha | Caché derivada de perfil + offset + tipo de día | Solo se acepta con una **base declarada** (`basis_offset_kcal`) igual al offset del servidor; el sello no se quita; identidad y procedencia inmutables salvo recálculo legítimo | Sí: un recálculo con la base vigente |
| `nutrition_sync_conflicts` | Informativo | Lo insertan las guardas (o el cliente); **no concede autoridad** | — |

## 3. Servidor (`20261202153040_plan_state_protection.sql`)

Principio: **nunca lanza, conserva, registra y devuelve lo almacenado.** Un push obsoleto no puede fallar en bucle (los clientes antiguos no saben tratar el error); el cliente nuevo detecta el conflicto releyendo con `fn_plan_state_read`.

### 3.1 Sello y procedencia del objetivo (corrección de la revisión)

La reproducción de Codex —`UPDATE … SET basis_offset_kcal = NULL` sin cambiar cifras y luego `UPDATE kcal_target`— terminaba en 2039/base NULL. Ahora:

- Un cliente **sin protocolo** nunca *declara* una base. Sobre una fila sellada, la base entrante (NULL o igual a la almacenada) se descarta, el sello se restaura y **las cifras no pueden cambiar** (`sealed_row_legacy_write`).
- **Dos caminos distintos, no confundir:** (a) el `UPDATE` SQL explícito de la columna a NULL, que Codex reprodujo y que ahora se neutraliza; (b) el upsert habitual del cliente antiguo, cuyo `DO UPDATE SET` solo nombra las columnas de su payload y por tanto **no menciona** `basis_offset_kcal`. **No se ha demostrado que un cliente antiguo quite el sello en su uso normal**; (b) se prueba aparte (`c0.sql.test.ts`: «el upsert habitual de un cliente antiguo…», y `c0.repro.test.ts`: «cliente antiguo»).
- Un cliente **con protocolo** siempre declara: sin base → `missing_basis`; base ≠ offset del servidor → `basis_stale`. En ambos casos se conserva lo almacenado (UPDATE → `OLD`; INSERT de un upsert → fila omitida) y se registra un conflicto.
- `source_snapshot_id`: si una escritura legítima cambia cifras o base, el snapshot anterior **deja de acreditar** el objetivo y pasa a NULL, salvo que se aporte uno nuevo del mismo usuario cuya **kcal** coincida. Si no se recalcula nada, snapshot y `created_at` son inmutables desde un cliente.
- La identidad (`goal_date`, `user_id`) no puede cambiarse; un objetivo sellado o acreditado por un snapshot no se borra desde un cliente (impide «borrar y reinsertar sin sello»). El borrado en cascada de la cuenta corre como propietario y no se ve afectado.
- **Alcance de la procedencia: solo se valida la kcal del snapshot.** Macros, versión de cálculo y modo del snapshot los aporta el cliente y no se comprueban; que un snapshot figure como `source_snapshot_id` acredita la cifra de kcal, no el resto.

### 3.2 Snapshot estricto (corrección de la revisión)

`fn_plan_snapshot_kcal(calorie_target)` devuelve la kcal **solo** si `calorie_target` es un objeto con la clave `kcal` numérica; en cualquier otro caso devuelve NULL de forma explícita (ausente, JSON null, texto, array, objeto sin la clave, kcal no numérica). Los llamadores comparan con `IS NULL` —nunca `<>` sobre un posible NULL, que no entra en un `IF` y dejó pasar `calorie_target: {}`—. La aceptación exige además que el snapshot sea un objeto (`SNAPSHOT_INVALID`) y que su kcal coincida con la que se sella (`SNAPSHOT_MISMATCH`). La función auxiliar de procedencia aplica el mismo criterio. Pruebas: 11 formas × (función auxiliar, aceptación con **rollback completo**: propuesta sigue `pending`, offset intacto, ni snapshot nuevo ni objetivo ni conflicto) y formas no-objeto del snapshot completo.

### 3.3 Fechas y valores inválidos (corrección de la revisión)

El caso de Codex (`2026-99-99` aceptado y luego `date/time field value out of range` en la siguiente escritura) venía de un cast sin protección. Ahora toda interpretación pasa por funciones que **no abortan** (`fn_plan_safe_date`, `fn_plan_admissible_date`, `fn_plan_safe_offset`):

- Política temporal ÚNICA: fecha de calendario existente ∧ ≥ 2000-01-01 ∧ ≤ referencia + 1 día. Servidor: referencia = `current_date` (UTC), el +1 absorbe el huso. Cliente: referencia = `serverDate` de la lectura (no el reloj del host); solo al cargar estado local, donde aún no hay lectura, la fecha local del dispositivo.
- Valor entrante inválido → se sanea a null (calibración) o no se acepta (offset); valor **almacenado** inválido o «futuro» (p. ej. una fecha simulada) se trata como ausente y es corregible.
- La reconciliación del cliente aplica el mismo criterio **a ambos lados** de `max(local, servidor)`, así que no puede reintroducir una fecha inválida o futura. Un valor legítimo de otro huso cerca de medianoche (local = UTC±1) se conserva sin eliminarse ni reintroducirse en bucle (prueba específica).

### 3.4 Inicialización, importaciones y reinicios (revisados antes de imponer el escritor único)

| Ruta existente | Comportamiento con C0 |
|---|---|
| Cuenta nueva / primer `pushState` | El offset llega como `0`: **inicialización** aceptada; a partir de ahí protegido |
| Cuenta con offset ya persistido por `pushState` antes de la migración | Valor numérico válido: se conserva y queda protegido |
| `ensureBaseRows` (fila de perfil sin `extra_state`) | Sin valor válido → la primera escritura lo inicializa |
| Editar el perfil (`NutritionView`) | Ya conservaba el offset localmente; ahora además el servidor |
| `resetAll` | Solo rehidrata desde la nube: no envía un estado por defecto |
| `seedDemo` (admin) | Parte de `defaultState` (offset 0, calibración null): por análisis, el servidor conserva el offset y la calibración y registra un conflicto — efecto deseado (no cubierto por una prueba propia) |
| **Importar datos** (`DashboardShell.importData`) y **Restaurar copia** | Hacen `Object.assign` del estado entero, offset y calibración incluidos. **Con C0 un archivo no puede cambiar el offset aceptado ni retroceder la calibración**: el servidor los conserva y el cliente reconcilia hacia el servidor (el aviso dice «otro dispositivo había ajustado tu plan»). No existe hoy una acción explícita de «restablecer ajuste»; si se quisiera, tendría que ser una función propia con confirmación (C2), no una escritura de estado |
| Valores inválidos ya guardados | Se sanean al cargar (`normalizeState`) y al leer (pull); el servidor los trata como ausentes |

### 3.5 Cambio en la función de aceptación (misma firma)

Bloquea en el orden global **perfil → propuesta**; exige `p_new_offset_kcal = offset vigente + delta` (`OFFSET_MISMATCH`) en vez de escribir un absoluto calculado por un cliente posiblemente obsoleto; valida el snapshot (§3.2); `PROFILE_NOT_FOUND` en vez de «aceptar» sin poder persistir; sella el objetivo con la base y — corrección de un defecto previo — **actualiza también `mode`** en el objetivo del día (antes solo lo escribía al insertar). **No** añade idempotencia ante respuesta perdida: el reintento sigue lanzando `PROPOSAL_NOT_PENDING` (es C2; reproducido en R4).

## 4. Protocolo de bloqueo

Orden global: **perfil (P) → propuesta (R) → objetivo del día (G) → inserciones hoja (snapshot, conflictos, telemetría)**.

| Ruta | Bloqueos que mantiene | Espera a… |
|---|---|---|
| `fn_accept_nutrition_adjustment` | P, R, G (en ese orden) | P, R, G, y la fila de objetivo de otro escritor |
| Rechazo (misma función) | P, R | P, R |
| Push de perfil (upsert) | P (una sentencia) | P |
| Push de objetivo (upsert / update) | G (una sentencia) | G; **lee** P sin bloquearlo |
| Guardas (triggers) | los de su sentencia | nada más |
| Inserciones hoja (conflictos, telemetría) | índice único parcial | solo a otra transacción que inserte *la misma clave*, que ya posee P o G de esa misma fila |

Solo la aceptación toma más de un bloqueo y siempre en el mismo orden; los demás escritores mantienen uno y solo leen lo demás → **no hay ciclos posibles**. No se añade `FOR UPDATE`/`FOR SHARE` sobre el perfil dentro del trigger de objetivos precisamente porque invertiría el orden (G→P frente a P→G) y crearía el interbloqueo que se quería evitar.

La guarda de objetivos lee el offset sin coordinarse con la aceptación, y es correcto por estas razones, que las pruebas de concurrencia (§8) deben confirmar:

1. Si el push obsoleto ya tiene bloqueada la fila del objetivo, la aceptación espera y la **sobrescribe al final** (resultado: el de la aceptación).
2. Si la aceptación ya tiene la fila, el push espera; al reanudarse, el trigger `BEFORE UPDATE` se ejecuta tras el bloqueo y lee el offset ya confirmado (cada sentencia plpgsql toma instantánea propia en READ COMMITTED) → base obsoleta → se conserva.
3. **Límite explícito:** un push con la base *vigente en ese instante* sobre una fecha **distinta** a la que sella la aceptación, o sobre una fila aún inexistente, puede confirmarse justo antes de la aceptación (linealización B→A). Esa fila queda con la base anterior; **no se afirma prevención**: es detectable (`fn_plan_state_read` devuelve `basisOffsetKcal` ≠ offset) y el cliente la reescribe (§6). Prueba K4.

## 5. El marcador de protocolo NO es una prueba de autoridad

El cliente nuevo envía `X-Client-Info: foodos-web plan-protocol/1` (cabecera que supabase-js ya incluye y que CORS ya admite; comprobado en el código instalado que `global.headers` sustituye el valor por defecto). El servidor lo lee de `request.headers`. Es **un marcador de compatibilidad aportado por el cliente**: sirve para distinguir clientes que declaran base de los que no, y para la telemetría de transición. Cualquiera puede falsificarlo; la protección de datos **no** depende de él (la excepción a las guardas es el rol del escritor — `current_user` — y el cliente no puede cambiarlo). Verificación post-despliegue: `fn_plan_state_read` devuelve `clientProtocolLevel`, de modo que con una cuenta QA se comprueba que la cabecera llega a la base. Verificado en el stack desechable de CI con PostgREST y Chromium. Queda por comprobar el servicio alojado.

## 6. Cliente

Todo en `apps/web/src/lib/` (`plan-state.ts` puro; cambios acotados en `data-layer.ts`, `state.tsx`, `supabase.ts`; una llave en `DashboardShell.tsx`).

- **Sonda de capacidad** (una vez por sesión) que distingue: servidor **anterior confirmado** (`PGRST202`/`42883`/«could not find the function») → el cliente se comporta como antes; **error de red, permisos, respuesta inválida o protocolo desconocido** → el push **falla de forma visible, no escribe nada, no cachea** y reintenta con el mecanismo normal (el pendiente sigue en la outbox). No se degrada en silencio a «sin protección».
- **Base**: el upsert de objetivos incluye `basis_offset_kcal` (offset local saneado, o 0).
- **Lectura autoritativa explícita** tras escribir: `fn_plan_state_read(fecha)`; no se supone nada del `RETURNING` (un INSERT omitido no devuelve fila). Cada lectura toma un número al emitirse y una respuesta más antigua que otra ya aplicada **se descarta** (la época de sesión no distingue lecturas dentro de la misma cuenta). La identidad (userId, época) viaja con la lectura y se comprueba al entregarla y de nuevo en el proveedor.
- **Reconciliación** (`handlePlanReadback`): (1) offset del servidor manda; calibración por fusión monótona de valores admisibles de ambos lados; versión de motor solo si el local no tiene; (2) con el plan al día compara el **objetivo de HOY** (`classifyGoalReadback`; nunca otras fechas): sin fila o base distinta o versión distinta → re-envío (`mutate` sin cambios de datos) con tope de 2; mismas base y distintas cifras → refresco desde el servidor (tope de 2), **sin copiar cifras ni sobrescribir**; (3) los conflictos solo se reconocen cuando la lectura confirma que todo coincide (`in_sync`); (4) con una mutación local más nueva en cola, no se concluye nada sobre el objetivo. Aplica sobre el estado **más reciente**; si el cambio no puede aplicarse (mutaciones bloqueadas) o se agotan los reintentos, queda una **relectura pendiente** y no se presenta como reconciliado. **Recibido ≠ aplicado ≠ confirmado**: el consumidor de la lectura (el proveedor) devuelve `confirmed` solo cuando el estado local quedó comprobado contra el servidor (`in_sync`, o «sin perfil»); todo lo demás (`reconciled`, `repush`, `refresh`, `blocked`, `deferred_newer_mutation`, `unresolved`, `not_hydrated`, identidad distinta) devuelve `pending`. La capa de datos **solo retira la marca durable con `confirmed` para la misma identidad y época**; una respuesta válida pero no aplicable gasta el presupuesto acotado de reintentos como cualquier otro fallo. Si no hay objetivo comparable (`goalCompared = false`) tampoco se reconocen los conflictos del objetivo (solo los del plan, que sí se verificaron).
- **Relectura pendiente, durable y acotada**: marca en `localStorage` por usuario; espera creciente 5/15/45/120/300 s; no emite «guardado» mientras exista; agotada, el estado es «error» y la marca permanece (se retoma tras recargar, sin esperar otra edición). No se retoma para otro usuario ni tras un cambio de época; una relectura en vuelo cuya identidad cambió (A→B) no confirma nada ni toca la marca de A. Al agotarse no queda ningún temporizador activo.
- **No toca**: el resto del perfil, las ediciones pendientes del usuario, el ledger de fechas pasadas (el recalculado de HOY lo hace la función existente `recordTodayNutritionGoal`).
- `mutate()` admite devolver `false` («nada que cambiar») sin escribir outbox ni programar push — evita bucles cuando el estado ya está reconciliado.

## 7. Transición de clientes antiguos

La migración se despliega con `legacy_goal_write_policy = allow_unsealed` (orden seguro: migración → bundle). En ese modo **queda un residual**: un cliente antiguo y obsoleto puede escribir la fila de un día **aún sin sellar** con el offset obsoleto (prueba S1/K4). Publicar el bundle nuevo **no** lo cierra por sí solo (pestañas abiertas, otros clientes). Se cierra con datos:

1. **Medir**: cada escritura de objetivos sin marcador deja como máximo una fila por usuario y día en `plan_legacy_writes`.
   ```sql
   select day, count(*) as usuarios_sin_protocolo
   from public.plan_legacy_writes where day >= current_date - 14 group by day order by day;
   ```
2. **Criterio para pasar a `reject`** (decisión del responsable): ningún usuario con escritura sin protocolo durante **14 días consecutivos posteriores a publicar el bundle**, y comprobación en una cuenta QA de que `clientProtocolLevel = 1`. **Los 14 días son una observación, no una prueba**: no demuestran que no existan dispositivos desconectados que vuelvan más tarde. Por eso el comportamiento tras `reject` está probado (ver abajo) en lugar de asumido.
3. **Fijarlo**: `select public.fn_plan_set_legacy_goal_write_policy('reject');` (solo rol de servicio). Efecto: un cliente sin marcador **no persiste objetivos** (ni inserta ni actualiza); sigue sincronizando el resto. Un cliente con marcador no se ve afectado. Cada intento queda como conflicto `daily_goal_overwrite_prevented` con `reason: legacy_policy_reject` (monitorizable).
4. **Reversible**: `select public.fn_plan_set_legacy_goal_write_policy('allow_unsealed');`.

**Cliente antiguo que vuelve tras `reject`** (probado en `c0.sql.test.ts`): un dispositivo que estuvo desconectado con el estado previo al ajuste reenvía su perfil (offset 0) y su objetivo; el offset aceptado se conserva, el objetivo sellado no cambia y no se inserta ningún día nuevo. **Qué no cubre** (declarado): un cliente antiguo que reaparezca después de `reject` simplemente no persiste objetivos (su caché diaria no llega al servidor; los datos locales y el resto de tablas sí); la telemetría solo ve usuarios que escriben objetivos; **C0 no debe darse por completo para producción hasta que `reject` esté fijado y verificado**. El residual de columnas del perfil (§ cabecera) permanece para clientes antiguos y nuevos hasta C0b/C1.

## 8. Evidencia y límites

| Qué | Dónde | Resultado | Qué demuestra / NO demuestra |
|---|---|---|---|
| Batería SQL (31) | `supabase/verification/plan-state-staleness/c0.sql.test.ts` | 31/31 | Migración real en PGlite, rol `authenticated`, **una conexión**: sello, procedencia, identidad, borrado, snapshot estricto, fechas inválidas, offset (init/escritor único/saneado), políticas, RLS, lectura. **No** concurrencia, **no** PostgREST, **no** Postgres 17 (PGlite es 18.x) |
| Reproducción de extremo a extremo (11) | `c0.repro.test.ts` | 11/11 | Cliente **real** (`pushState`, `pullState`, aceptación, `plan-state.ts`) contra el esquema «previo» (defecto) y «migrado» (protección y reconciliación); R1–R5 y cliente antiguo. PostgREST **emulado**; el «dispositivo» aplica la reconciliación sobre un estado en memoria (sin outbox ni hidratación) |
| Pruebas de plan-state (25) y de capa de datos con cliente falso (21) | `apps/web/src/lib/plan-state.test.ts`, `data-layer.plan-state.test.ts` | 46/46 | **Simulado**: política temporal (incl. otro huso), clasificación del objetivo, presupuestos, sonda (servidor antiguo / error / inválida), lecturas fuera de orden, A→B/época, relectura pendiente |
| **FoodOSProvider real** (6) | `plan-state-provider.test.tsx` | 6/6 | react-dom + jsdom: pendiente tras recarga, edición durante sincronización en vuelo, lectura de mutación anterior con otra más nueva en cola, A→B con lectura en vuelo, lectura fallida + recarga, y **lectura válida pero no reconciliable de forma persistente** (reintentos acotados, marca durable, recarga, A→B, y confirmación posterior). El caso «gate cerrado con perfil cargado» no es alcanzable con el proveedor real (la lectura solo se entrega tras hidratar); se cubre en la capa de datos con un consumidor que devuelve `pending`. Servidor = **modelo en memoria** |
| Suite completa web / engine | `apps/web`, `packages/engine` | 1375/1375 (51 archivos) · 833/833 (ejecutadas el 01/12/2026 sobre `3304761`, que ya incluye `main` = `a252a59`) | `tsc` limpio en ambos; `next build` y comprobación de bundle correctos (margen 137 KB sobre 650 KB). Las suites SQL/reproducción (31 + 11) se repitieron en la misma fecha: 42/42 |
| **Concurrencia real** | PostgreSQL 17, varias conexiones | K1–K7 correctas | Estrés 30×5 sin interbloqueos detectados. K4 detecta el desfase de otra fecha. |

- [Concurrencia K1–K7](https://github.com/UnaiSuarez/FoodOS/actions/runs/39293703355) sobre la revisión anterior `efbdbe1`.
- [Stack autenticado 18/18](https://github.com/UnaiSuarez/FoodOS/actions/runs/39293703253) sobre `efbdbe1`. Chromium, Auth y PostgREST en un stack desechable. El caso E mantuvo ocho lecturas antes y después del agotamiento. El caso F se ejecutó.
- [Repetición anterior 54/54](https://github.com/UnaiSuarez/FoodOS/actions/runs/39292060153) sobre `18de763`.

Sobre `3304761` (la combinación con `main` = `a252a59`): [concurrencia K1–K7](https://github.com/UnaiSuarez/FoodOS/actions/runs/46726853766) correcta, [stack autenticado](https://github.com/UnaiSuarez/FoodOS/actions/runs/46726855128) correcto, `ci` (tipos, pruebas, build, bundle) correcto y **`e2e` fallido** ([CI](https://github.com/UnaiSuarez/FoodOS/actions/runs/46726853876)): `theme.spec.ts › tema light › sin problemas de contraste en /dashboard`, selector `.eyebrow`. **No es de C0**: es un defecto de `main` que solo aparece de tarde-noche (la sugerencia del Panel pasa a «Cena para cerrar macros» y su color, `#818cf8`, da 2,92:1 en tema claro). Reproducido con el reloj fijado y corregido en una rama independiente (`fix/planner-footer-eyebrow-contrast`, `78bd361`, con una prueba que falla sin el arreglo). La combinación final de C0 debe repetirse **después de incorporar esa corrección a `main`**.

**Stack local desechable frente a servicio alojado.** Todo lo anterior (Auth, PostgREST, Chromium, concurrencia) se ejecutó en un stack Supabase local desechable (CLI + Docker del runner, PostgreSQL 17) o en PostgreSQL 17 aislado: demuestra el comportamiento de la migración y del cliente con los servicios reales de Supabase, **no** la configuración del proyecto alojado (CORS y cabeceras del borde de Supabase Cloud, pooler, ajustes de Auth, límites del plan gratuito). Eso solo se comprueba con una cuenta QA tras aplicar la migración (runbook, fase 5).

**Estado previo del proyecto alojado (solo lectura, 01/12/2026).** Proyecto recuperado en el plan gratuito. Ninguno de los objetos de `20261202153040` existe (columna `basis_offset_kcal`, tablas, funciones y triggers de C0); la migración no figura en el historial; `nutrition_adjustment_proposals` tiene 0 filas; el cuerpo de `fn_accept_nutrition_adjustment` coincide con el de `20260819124430` (sin comentarios ni espacios), con `SECURITY DEFINER`, propietario `postgres`, `EXECUTE` solo para `authenticated` y `search_path=public`. Procedimiento operativo completo: [`NUTRITION_V4_C0_RUNBOOK.md`](./NUTRITION_V4_C0_RUNBOOK.md).

## 9. Despliegue y recuperación

El procedimiento se ejecutará en una ventana aparte, tras autorizar el cambio de producción. El PR se mantiene en borrador hasta entonces.

1. **Ensayo y preparación.** Ejecutar CI, el stack desechable y K1–K7 sobre la versión candidata. Usar el stack local o CI con datos sintéticos, sin contratar una rama alojada. En ese stack, probar también el orden migración → cliente y la reversión. Dejar identificados el SHA candidato, la migración `20261202153040_plan_state_protection.sql` y el despliegue de producción anterior.
2. **Comprobaciones previas de solo lectura.** Una vez recuperado Supabase, confirmar que FoodOS está saludable y que el historial de migraciones remotas coincide con lo esperado. Comprobar que C0 aún está pendiente, que no hay otras migraciones en la operación prevista y que `nutrition_goals.basis_offset_kcal` y los objetos nuevos no existen de una aplicación parcial. Comparar la definición, propietario y permisos de `fn_accept_nutrition_adjustment` con la versión anterior (`20260819124430`) y guardar la definición y permisos efectivos. Revisar los privilegios de `authenticated` y las políticas sobre perfiles, objetivos, propuestas y snapshots. Si hay diferencias inesperadas, detener la publicación y reconciliar el esquema.
3. **Copia recuperable.** Confirmar una copia previa y documentar su alcance, ubicación privada y un ensayo de restauración aislado. Registrar qué queda fuera (por ejemplo, archivos de Storage) y quién puede restaurar. Si la copia o el procedimiento de recuperación no se pueden verificar, posponer la migración.
4. **Servidor primero.** Aplicar exclusivamente la migración C0 autorizada mediante el flujo de migraciones del proyecto, con registro en el historial. Conservar `allow_unsealed`. Antes de publicar el cliente, verificar el historial, columna, triggers, RPC y permisos. Confirmar con QA que el cliente anterior sigue guardando en este modo y que una cuenta autenticada puede leer su propio plan. Detenerse ante fallos de migración, de permisos o de sincronización.
5. **Publicar y comprobar.** Solo tras verificar el servidor, publicar el cliente asociado al SHA aprobado y comprobar el despliegue que sirve producción. Con una cuenta QA, verificar inicio de sesión, `clientProtocolLevel = 1`, aceptación y lectura del ajuste y del objetivo, recarga y recuperación entre dos sesiones. Vigilar errores de sincronización, conflictos y escrituras sin protocolo. No usar datos personales para pruebas.
6. **Cerrar la transición.** Observar 14 días consecutivos tras publicar el cliente según §7. Una observación sin escrituras antiguas no garantiza que no queden dispositivos desconectados. Decidir el cambio a `reject` aparte, tras comprobar el cliente nuevo y el retorno de un cliente antiguo en el entorno aislado. Verificar el efecto del cambio con QA y vigilar errores. Mientras siga `allow_unsealed`, la protección tiene el residual documentado.

**Reversión por orden de impacto.** Si falla `reject`, volver a `allow_unsealed` y verificar que se recupera el guardado. Si falla el cliente nuevo, mantener `allow_unsealed` y volver al despliegue anterior verificado. Si falla la migración y hay que desactivar C0, ensayar primero la reversión en el stack aislado: retirar el cliente nuevo, volver a `allow_unsealed`, desactivar las dos guardas y restaurar en una transacción la definición y permisos de la RPC guardados en el paso 2. Mantener la columna, las tablas y la RPC de lectura mientras queden pestañas con el cliente nuevo. Comprobar acceso, aceptación y sincronización tras revertir. No borrar sellos ni conflictos y conservar el historial mediante una migración compensatoria si se revierte el esquema. Restaurar la copia completa es una medida aparte ante pérdida de datos: puede eliminar cambios posteriores a la copia.

## 10. Decisiones de C0

| Id | Decisión | Estado |
|---|---|---|
| C0-D1 | Conservar-y-registrar frente a rechazar con error | **Cerrada** (conservar y registrar), con reconciliación visible en el cliente nuevo |
| C0-D2 | Calibración | **Cerrada**: avanza solo con fechas válidas y admitidas |
| C0-D3 | Residual de clientes antiguos | **Abierta**: resuelta solo cuando `reject` esté fijado y verificado (§7) |
| C0-D4 | Conflictos informativos insertables por el cliente | **Cerrada**: informativos, sin autoridad |
| C0-D5 | Retención de conflictos | **Cerrada**: 90 días desde el reconocimiento; los conflictos sin resolver no se borran automáticamente en esta fase; no se implementa limpieza ahora |
| C0-D6 | Columnas decisionales del perfil | **Fuera de C0** → C0b/C1 |
