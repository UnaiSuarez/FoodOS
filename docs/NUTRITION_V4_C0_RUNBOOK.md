# C0 — runbook de preflight, migración, publicación, validación y reversión

Documento operativo de [`NUTRITION_V4_C0_PLAN_STATE_PROTECTION.md`](./NUTRITION_V4_C0_PLAN_STATE_PROTECTION.md). **Describe pasos; no autoriza ejecutarlos.** Cada fase marcada «PRODUCCIÓN» requiere autorización expresa del responsable. Coste: ninguna fase requiere plan de pago, rama de base de pago ni proyecto nuevo.

Proyecto alojado: `rwxysqzurjsrevdhbejy` (plan gratuito). Migración: `supabase/migrations/20261014120000_plan_state_protection.sql` (aditiva e idempotente: `create or replace`, `if not exists`, `drop … if exists`).

## Orden obligatorio (y por qué)

1. **Corrección de contraste a `main`** (PR `fix/planner-footer-eyebrow-contrast`): sin ella el `e2e` falla de tarde-noche en cualquier rama (no es de C0).
2. **Actualizar la rama de C0 con `main`** y repetir CI sobre el SHA final (todos los jobs verdes, `e2e` incluido).
3. **Preflight, copia recuperable y migración en producción (servidor primero).**
4. **Fusionar #153** → el despliegue automático de Vercel publica el cliente. *Fusionar antes de migrar publicaría un cliente que espera funciones que aún no existen;* el cliente lo tolera (sonda: «servidor anterior confirmado» → comportamiento de siempre), pero no se debe depender de ello.
5. Validación con cuenta QA y observación; `reject` solo después (§7 del documento principal).

Regla de rollback global: si algo falla antes del paso 4, no se fusiona. Si falla después, ver «Reversión».

## Fase 1 — Preflight (solo lectura, ya hecho el 01/12/2026; repetir el día de la migración)

Conector de Supabase (`execute_sql`) o panel SQL. Todas son `SELECT`.

```sql
-- 1.1 Salud e historial
select version, name from supabase_migrations.schema_migrations order by version desc limit 5;
-- esperado: la última es 20261012200354 (foodos_lite_shopping_list); 20261014120000 NO figura

-- 1.2 C0 no está aplicado (ni parcialmente): todo debe dar false
select 'col' k, exists(select 1 from information_schema.columns where table_schema='public' and table_name='nutrition_goals' and column_name='basis_offset_kcal') v
union all select 'tabla '||t, to_regclass('public.'||t) is not null from unnest(array['nutrition_sync_conflicts','plan_protection_settings','plan_legacy_writes']) t
union all select 'fn '||f, exists(select 1 from pg_proc p where p.pronamespace='public'::regnamespace and p.proname=f)
  from unnest(array['fn_plan_state_read','fn_plan_safe_date','fn_plan_admissible_date','fn_plan_protocol_level','fn_plan_set_legacy_goal_write_policy','fn_plan_record_conflict','fn_guard_plan_state_profile','fn_guard_plan_state_goals','fn_plan_valid_snapshot','fn_plan_snapshot_kcal']) f
union all select 'trigger '||t, exists(select 1 from pg_trigger where tgname=t and not tgisinternal) from unnest(array['trg_guard_plan_state_profile','trg_guard_plan_state_goals']) t;

-- 1.3 Definición y permisos vigentes de la función que C0 sustituye (GUARDAR el resultado: es la reversión)
select pg_get_functiondef(p.oid) def, pg_get_userbyid(p.proowner) owner, p.prosecdef secdef, p.proacl::text acl, p.proconfig
from pg_proc p where p.pronamespace='public'::regnamespace and p.proname='fn_accept_nutrition_adjustment';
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
2. Aplicar **solo** `20261014120000_plan_state_protection.sql`, completa y sin editar. Opciones gratuitas:
   - **A (preferida)**: `supabase db push --linked` con la CLI (requiere `supabase login` y `supabase link --project-ref rwxysqzurjsrevdhbejy` en un equipo con la CLI): registra la versión `20261014120000` en el historial.
   - **B**: conector `apply_migration` con el contenido exacto del fichero. **Registra una versión con la marca de tiempo del momento** (no `20261014120000`). En ese caso, antes de fusionar, renombrar el fichero de la rama a la versión registrada (commit separado) para que repositorio e historial coincidan. No editar el historial manualmente.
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
1. Retirar el cliente nuevo (despliegue anterior) y poner `allow_unsealed`.
2. En una transacción:
```sql
begin;
drop trigger if exists trg_guard_plan_state_goals   on public.nutrition_goals;
drop trigger if exists trg_guard_plan_state_profile on public.user_profiles;
-- restaurar fn_accept_nutrition_adjustment con la definición GUARDADA en la fase 1 (consulta 1.3):
-- <pegar aquí el CREATE OR REPLACE FUNCTION guardado>
revoke all on function public.fn_accept_nutrition_adjustment(uuid, boolean, integer, date, integer, numeric, numeric, numeric, text, jsonb) from public;
grant execute on function public.fn_accept_nutrition_adjustment(uuid, boolean, integer, date, integer, numeric, numeric, numeric, text, jsonb) to authenticated;
commit;
```
3. **No** borrar la columna `basis_offset_kcal`, las tablas ni `fn_plan_state_read` mientras queden pestañas con el cliente nuevo (la sonda las usa). No borrar sellos ni conflictos. Si se revierte el esquema, hacerlo con una migración compensatoria para conservar el historial.
4. Comprobar acceso, aceptación y sincronización con la cuenta QA.

**C. Pérdida de datos (no esperada):** restaurar desde la copia de la fase 2 es una medida aparte: elimina los cambios posteriores a la copia y requiere reconstruir Auth y datos desde el volcado; no hay restauración automática ni PITR en el plan gratuito.

## Qué no cubre este runbook
Activación de V4; limpieza de conflictos (retención propuesta de 90 días, sin implementar); C0b/C1/C2; Storage (vacío al 01/12/2026); la pausa por inactividad del plan gratuito (no se monta ningún mecanismo para evitarla: si se pausa, restaurar desde el panel mientras Supabase lo permita y reconfirmar con la fase 1).
