# C0 — runbook de preflight, migración, publicación, validación y reversión

Documento operativo de [`NUTRITION_V4_C0_PLAN_STATE_PROTECTION.md`](./NUTRITION_V4_C0_PLAN_STATE_PROTECTION.md). **Describe pasos; no autoriza ejecutarlos.** Cada fase marcada «PRODUCCIÓN» requiere autorización expresa del responsable. Coste: ninguna fase requiere plan de pago, rama de base de pago ni proyecto nuevo.

Proyecto alojado: `rwxysqzurjsrevdhbejy` (plan gratuito). Migración: `supabase/migrations/20261202153040_plan_state_protection.sql` (aditiva e idempotente: `create or replace`, `if not exists`, `drop … if exists`).

## Orden obligatorio (y por qué)

1. **Corrección de contraste a `main`** (PR `fix/planner-footer-eyebrow-contrast`): sin ella el `e2e` falla de tarde-noche en cualquier rama (no es de C0).
2. **Actualizar la rama de C0 con `main`** y repetir CI sobre el SHA final (todos los jobs verdes, `e2e` incluido).
3. **Preflight, copia recuperable y migración en producción (servidor primero).**
4. **Fusionar #153** → el despliegue automático de Vercel publica el cliente. *Fusionar antes de migrar publicaría un cliente que espera funciones que aún no existen;* el cliente lo tolera (sonda: «servidor anterior confirmado» → comportamiento de siempre), pero no se debe depender de ello.
5. Validación con cuenta QA y observación; `reject` solo después (§7 del documento principal).

Regla de rollback global: si algo falla antes del paso 4, no se fusiona. Si falla después, ver «Reversión».

## Fase 0 — Ensayo en un stack desechable (hecho el 02/12/2026; repetir si cambia la migración o este procedimiento)
Script: `supabase/verification/plan-state-staleness/rehearsal/rehearsal-c0.mjs`. Recorre este runbook sobre un **PostgreSQL 17 real**, aislado y con datos sintéticos: esquema anterior → preflight → función de aceptación guardada → datos → fallo simulado a mitad → migración → comprobaciones 3.1–3.7 → guardado con el cliente anterior y con el nuevo → aceptación y protección frente a un push obsoleto → `reject` y vuelta a `allow_unsealed` → **reversión (B)** → verificación de que se recupera la función anterior (definición, propietario, `SECURITY DEFINER`, `search_path` y ACL idénticos), de que los datos no cambian y de que el cliente anterior (y una pestaña con el nuevo) sincronizan → reaplicar C0.
- **Con Docker:** `docker run --rm -e POSTGRES_PASSWORD=postgres -p 54329:5432 postgres:17` y `createdb -h 127.0.0.1 -p 54329 -U postgres ensayo`.
- **Sin Docker (usado el 02/12/2026, Windows):** paquete npm `embedded-postgres` (binario PostgreSQL 17.12, gratuito) en una carpeta fuera del repositorio.
- **Ejecución:** `DATABASE_URL=postgres://postgres:postgres@127.0.0.1:54329/ensayo node rehearsal/rehearsal-c0.mjs [carpeta-informe]` desde `supabase/verification/plan-state-staleness/` (base **vacía y desechable**; el script se niega a ejecutarse contra `supabase.co`/`supabase.com`/`amazonaws`).
- **Prueba de la prueba:** `REHEARSAL_SABOTAJE=sin-funcion` (no restaura la función) debe fallar en B.3 y `REHEARSAL_SABOTAJE=sin-triggers` en B.4.
- **Límites:** no ejecuta PostgREST ni Auth (la petición se emula con `SET ROLE authenticated`, `request.jwt.claim.sub` y `request.headers`); el stack con PostgREST y Chromium es el del CI (`apps/web/e2e-stack`). Los privilegios de `authenticated` se aplican con el SQL de producción del 14/10/2026 (`schema.mjs`) y no se comparan con el catálogo remoto de hoy.

## Fase 1 — Preflight (solo lectura, ya hecho el 01/12/2026; repetir el día de la migración)

Conector de Supabase (`execute_sql`) o panel SQL. Todas son `SELECT`.

```sql
-- 1.1 Salud e historial
select version, name from supabase_migrations.schema_migrations order by version desc limit 5;
-- esperado: la última es 20261012200354 (foodos_lite_shopping_list); 20261202153040 NO figura

-- 1.2 C0 no está aplicado (ni parcialmente): todo debe dar false
select 'col' k, exists(select 1 from information_schema.columns where table_schema='public' and table_name='nutrition_goals' and column_name='basis_offset_kcal') v
union all select 'tabla '||t, to_regclass('public.'||t) is not null from unnest(array['nutrition_sync_conflicts','plan_protection_settings','plan_legacy_writes']) t
union all select 'fn '||f, exists(select 1 from pg_proc p where p.pronamespace='public'::regnamespace and p.proname=f)
  from unnest(array['fn_plan_state_read','fn_plan_safe_date','fn_plan_admissible_date','fn_plan_protocol_level','fn_plan_set_legacy_goal_write_policy','fn_plan_record_conflict','fn_guard_plan_state_profile','fn_guard_plan_state_goals','fn_plan_valid_snapshot','fn_plan_snapshot_kcal']) f
union all select 'trigger '||t, exists(select 1 from pg_trigger where tgname=t and not tgisinternal) from unnest(array['trg_guard_plan_state_profile','trg_guard_plan_state_goals']) t;

-- 1.3 Definición y permisos vigentes de la función que C0 sustituye (GUARDAR el resultado: es la reversión)
select pg_get_functiondef(p.oid) def, pg_get_userbyid(p.proowner) owner, p.prosecdef secdef, p.proacl::text acl, p.proconfig
from pg_proc p where p.pronamespace='public'::regnamespace and p.proname='fn_accept_nutrition_adjustment';
-- GUARDAR `def` TAL CUAL en un fichero .sql fuera del repositorio (p. ej. `rollback_fn_accept.sql`): es el texto que se ejecuta en la
-- reversión B.2. Incluye SECURITY DEFINER y SET search_path, pero NO los permisos (se reponen con REVOKE/GRANT en B.2).
-- esperado el 01/12/2026: owner postgres, secdef true, acl {postgres=X/postgres,authenticated=X/postgres}, search_path=public;
-- cuerpo idéntico al de 20260819124430 (sin comentarios). Cualquier diferencia → DETENER y reconciliar.

-- 1.4 Privilegios y políticas de las tablas afectadas (guardar; cualquier cambio inesperado → detener)
select table_name, grantee, privilege_type from information_schema.role_table_grants
where table_schema='public' and table_name in ('user_profiles','nutrition_goals','nutrition_adjustment_proposals','nutrition_calculation_snapshots') and grantee in ('anon','authenticated','service_role') order by 1,2,3;
select tablename, policyname, cmd from pg_policies where schemaname='public' and tablename in ('user_profiles','nutrition_goals','nutrition_adjustment_proposals','nutrition_calculation_snapshots') order by 1,2;

-- 1.5 Recuentos de referencia (agregados, sin datos personales)
select (select count(*) from public.nutrition_goals) goals, (select count(*) from public.user_profiles) perfiles, (select count(*) from public.nutrition_adjustment_proposals) propuestas;
```

Resultado guardado el 01/12/2026 (fuera del repositorio): `E:\espaciSeguroClaude\FoodOS-backups\supabase-rwxysqzurjsrevdhbejy-2026-12-01\preflight_c0_estado_previo.json` (definición, propietario, ACL, privilegios, políticas, triggers).

## Fase 2 — Copia recuperable (obligatoria; si no se puede verificar, NO migrar)

El plan gratuito no incluye copias gestionadas ni PITR. Procedimiento usado el 01/12/2026 (ver `LEEME_COPIA.md` de la carpeta de la copia): volcado lógico con `SELECT` de solo lectura (datos de `auth.users`, `auth.identities` y las tablas `public` con filas + catálogo de esquema) y **verificación por restauración** en un Postgres aislado (PGlite) con `restore-check.mjs`: 20/20 migraciones, 276/276 columnas, 14/14 tablas con filas idénticas, 0 huérfanas en 34 claves foráneas. **Repetir el volcado el día de la migración** (los datos cambian) y verificar de nuevo. Límites: sin archivos de Storage (0 objetos), sin configuración de Auth ni secretos, Auth restaurado como filas en un esquema simulado, no en GoTrue.

## Fase 3 — Migración (PRODUCCIÓN, tras autorización)

1. Congelar cambios de esquema: ninguna otra migración en la ventana.
2. Aplicar **solo** `20261202153040_plan_state_protection.sql`, completa y sin editar. Opciones gratuitas:
   - **A (preferida)**: `supabase db push --linked` con la CLI (requiere `supabase login` y `supabase link --project-ref rwxysqzurjsrevdhbejy` en un equipo con la CLI): registra la versión `20261202153040` en el historial.
   - **B (ejecutada el 02/12/2026)**: el conector `apply_migration` registró `20261202153040`. El archivo de esta rama tiene esa versión y su SQL coincide con el registro alojado. No volver a aplicar C0 en este proyecto.
   - **Atomicidad** (ensayada, paso 3.0): la migración y cualquier fallo a mitad van en una sola transacción; si falla, no queda **nada** aplicado. Tras un error, repetir la consulta 1.2: debe volver a dar todo `false` antes de reintentar. Si algo queda a medias (no debería), detener y reconciliar; no reaplicar a ciegas.
3. La migración deja `plan_protection_settings.legacy_goal_write_policy = 'allow_unsealed'` (orden seguro). Comprobar:

```sql
-- 3.1 objetos presentes (repetir la consulta 1.2: todo true)
-- 3.2 modo de transición
select key, value from public.plan_protection_settings;                  -- legacy_goal_write_policy = allow_unsealed
-- 3.3 triggers
select tgrelid::regclass, tgname from pg_trigger where tgname in ('trg_guard_plan_state_profile','trg_guard_plan_state_goals') and not tgisinternal;
-- 3.4 permisos: la función de aceptación sigue ejecutable solo por authenticated; la de política, solo service_role
select p.proname, p.proacl::text from pg_proc p where p.pronamespace='public'::regnamespace and p.proname in ('fn_accept_nutrition_adjustment','fn_plan_state_read','fn_plan_set_legacy_goal_write_policy');
-- 3.5 anon no puede leer las tablas nuevas (debe fallar con 42501 desde la API con la clave anónima)
```
4. Con el **cliente anterior** aún en producción: cuenta QA sintética → editar un ajuste, recargar, comprobar que guarda (`allow_unsealed`). Si falla guardado, permisos o sincronización → **Reversión, fase A**.

**Estado al 02/12/2026:** se aplicó C0 con `allow_unsealed`. Se verificaron ambos triggers, los permisos de lectura/cambio de política y los recuentos de perfiles, objetivos, propuestas, inventario, comidas y FoodOS Lite. Falta la comprobación autenticada de guardado y recarga. El cliente nuevo se publica en una fase separada.

## Fase 4 — Publicación del cliente (PRODUCCIÓN)

1. Actualizar la rama con `main`, CI verde sobre el SHA final, revisión de Codex.
2. Fusionar #153 (autorización expresa). Vercel despliega producción; anotar `dpl_…` y SHA.
3. Comprobar que el despliegue sirve ese SHA (`READY`) y que `/` y `/dashboard` responden 200.

## Fase 5 — Validación en el servicio alojado (cuenta QA sintética)

Cuenta QA dedicada (correo y datos sintéticos; nunca datos personales). Registro, inicio de sesión y recarga con sesión. Después:

```sql
-- 5.1 El marcador llega a la base: con la sesión QA desde la app (o la API autenticada), fn_plan_state_read devuelve clientProtocolLevel = 1
-- 5.2 Un cliente sin marcador (p. ej. el cliente antiguo en una pestaña sin recargar) deja a lo sumo una fila por usuario y día
select day, count(*) from public.plan_legacy_writes where day >= current_date - 14 group by day order by day;
-- 5.3 Conflictos registrados (solo recuentos)
select kind, count(*) from public.nutrition_sync_conflicts group by kind;
```
Comprobar en la app con la cuenta QA: aceptar un ajuste en un dispositivo y que otro con estado antiguo **no** lo revierta tras sincronizar; recarga y recuperación; cambio de cuenta A→B sin heredar estado; ausencia de errores de sincronización persistentes. Esto verifica **CORS, cabeceras y Auth del servicio alojado**, que el stack local no demuestra.

## Fase 6 — Cierre de la transición `allow_unsealed` → `reject` (decisión posterior)

- Mientras esté `allow_unsealed`, un cliente antiguo y obsoleto puede escribir un día **aún sin sellar** con el offset obsoleto: **C0 no protege entonces todos los datos y no debe presentarse como completo**.
- Medir con 5.2 durante 14 días consecutivos **tras publicar el cliente**. Es una observación, no una prueba (hay dispositivos desconectados que vuelven después).
- Fijar (solo rol de servicio, decisión del responsable): `select public.fn_plan_set_legacy_goal_write_policy('reject');`. Efecto: un cliente sin marcador **no persiste objetivos**; el resto sigue sincronizando; cada intento queda como conflicto `daily_goal_overwrite_prevented / legacy_policy_reject`. Verificar con QA y vigilar errores.
- Reversible: `select public.fn_plan_set_legacy_goal_write_policy('allow_unsealed');`.
- Límites que **permanecen** con `reject` fijado: no se protegen las columnas decisionales del perfil (C0b/C1) y la aceptación no es idempotente ante respuesta perdida (C2).

## Reversión (por orden de impacto; ensayar antes en el stack aislado)

**A. Falla `reject` o la validación del cliente nuevo:** `select public.fn_plan_set_legacy_goal_write_policy('allow_unsealed');` y, si hace falta, volver al despliegue anterior de Vercel (anotado en la fase 4). Verificar que se recupera el guardado.

**B. Desactivar C0 (la migración causa fallos):**
1. Retirar el cliente nuevo (despliegue anterior) y poner `allow_unsealed` (como `postgres` en el panel SQL basta: la función pertenece a `postgres`; `service_role` también puede).
2. En una transacción:
```sql
begin;
drop trigger if exists trg_guard_plan_state_goals   on public.nutrition_goals;
drop trigger if exists trg_guard_plan_state_profile on public.user_profiles;
-- restaurar fn_accept_nutrition_adjustment con la definición GUARDADA en la fase 1 (consulta 1.3):
-- <pegar aquí el contenido COMPLETO de rollback_fn_accept.sql (el CREATE OR REPLACE FUNCTION guardado en 1.3)>
revoke all on function public.fn_accept_nutrition_adjustment(uuid, boolean, integer, date, integer, numeric, numeric, numeric, text, jsonb) from public;
grant execute on function public.fn_accept_nutrition_adjustment(uuid, boolean, integer, date, integer, numeric, numeric, numeric, text, jsonb) to authenticated;
commit;
```
3. **No** borrar la columna `basis_offset_kcal`, las tablas ni `fn_plan_state_read` mientras queden pestañas con el cliente nuevo (la sonda las usa). No borrar sellos ni conflictos. Si se revierte el esquema, hacerlo con una migración compensatoria para conservar el historial.
4. Verificar (ensayado como B.3–B.9): la definición, propietario, `SECURITY DEFINER`, `search_path` y ACL de `fn_accept_nutrition_adjustment` coinciden con los guardados (comparar el cuerpo sin comentarios ni espacios); los únicos triggers de `user_profiles` y `nutrition_goals` son los anteriores (`trg_user_profiles_updated_at`); los recuentos de las tablas no cambian; el cliente anterior guarda perfil y objetivos y puede aceptar una propuesta pendiente. **Efecto esperado de revertir:** vuelve el defecto original (un push obsoleto puede deshacer un ajuste aceptado), porque C0 deja de proteger.
5. Comprobar acceso, aceptación y sincronización con la cuenta QA.

**C. Pérdida de datos (no esperada):** restaurar desde la copia de la fase 2 es una medida aparte: elimina los cambios posteriores a la copia y requiere reconstruir Auth y datos desde el volcado; no hay restauración automática ni PITR en el plan gratuito.

## Qué no cubre este runbook
Activación de V4; limpieza de conflictos (retención propuesta de 90 días, sin implementar); C0b/C1/C2; Storage (vacío al 01/12/2026); la pausa por inactividad del plan gratuito (no se monta ningún mecanismo para evitarla: si se pausa, restaurar desde el panel mientras Supabase lo permita y reconfirmar con la fase 1).
