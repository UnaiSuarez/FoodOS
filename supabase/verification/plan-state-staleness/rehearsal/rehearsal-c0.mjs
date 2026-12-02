// ENSAYO del procedimiento de migración y reversión de C0 (docs/NUTRITION_V4_C0_RUNBOOK.md) en un PostgreSQL 17 REAL,
// aislado y desechable, con datos SINTÉTICOS. No toca ningún servicio alojado.
//
// Uso:   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:54329/ensayo node rehearsal/rehearsal-c0.mjs [carpeta-informe]
// Requiere una base VACÍA (crea los roles anon/authenticated/service_role y todo el esquema anterior a C0).
// "Cliente antiguo" = peticiones sin cabecera X-Client-Info y sin base declarada; "cliente nuevo" = con la cabecera y
// `basis_offset_kcal` (PostgREST se emula con SET ROLE authenticated + request.jwt.claim.sub + request.headers).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import pg from "pg";
import { C0_MIGRATION, MIGRATIONS_DIR, NEW_CLIENT_INFO, schemaSteps } from "../schema.mjs";

const URL_ = process.env.DATABASE_URL;
if (!URL_) throw new Error("falta DATABASE_URL (base vacía y desechable)");
if (/supabase\.co|supabase\.com|amazonaws/i.test(URL_)) throw new Error("DATABASE_URL apunta a un servicio gestionado: este ensayo es solo para una base desechable");
const REPORT_DIR = process.argv[2] ?? null;
// Comprobación de la propia comprobación: REHEARSAL_SABOTAJE=sin-funcion omite la restauración de la función en la reversión
// y el ensayo DEBE fallar en B.3; =sin-triggers omite retirar los triggers y debe fallar en B.4.
const SABOTAJE = process.env.REHEARSAL_SABOTAJE ?? null;

const report = { entorno: {}, pasos: [], fallo: null };
const step = (id, titulo, detalle = {}) => { report.pasos.push({ id, titulo, ...detalle }); console.log(`OK  ${id} ${titulo}`, Object.keys(detalle).length ? JSON.stringify(detalle) : ""); };

const admin = new pg.Client({ connectionString: URL_ });
await admin.connect();
const q = (sql, params) => admin.query(sql, params);
const one = async (sql, params) => (await q(sql, params)).rows[0];
const sha = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const norm = (s) => String(s).replace(/--[^\r\n]*/g, "").replace(/\s+/g, "").toLowerCase();

/** Ejecuta fn como `authenticated` con auth.uid() = userId (lo que haría PostgREST); header = cabecera X-Client-Info (null = cliente antiguo). */
async function asUser(userId, fn, { header = null } = {}) {
  await q("select set_config('request.jwt.claim.sub', $1, false), set_config('request.headers', $2, false)", [userId, header ? JSON.stringify({ "x-client-info": header }) : ""]);
  await q("set role authenticated");
  try { return await fn(); } finally { await q("reset role"); await q("select set_config('request.jwt.claim.sub','',false), set_config('request.headers','',false)"); }
}
async function asRole(role, fn) { await q(`set role ${role}`); try { return await fn(); } finally { await q("reset role"); } }
const tryErr = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };

const U = { A: "00000000-0000-0000-0000-00000000aaa1", B: "00000000-0000-0000-0000-00000000bbb2", C: "00000000-0000-0000-0000-00000000ccc3" };
const TODAY = new Date().toISOString().slice(0, 10);
const D1 = "2026-11-01", D2 = "2026-11-02", D3 = "2026-11-03";

// ───────────────────────── Fase 0 · entorno ─────────────────────────
const ver = await one("select version() v, current_setting('server_version_num')::int n");
report.entorno = { postgres: ver.v.split(",")[0], numero: ver.n, base: "desechable, vacía al empezar", datos: "sintéticos" };
assert.ok(ver.n >= 170000 && ver.n < 180000, `se esperaba PostgreSQL 17, hay ${ver.v}`);
step("0", "Entorno", report.entorno);

// ───────────────────────── Fase 1 · esquema ANTERIOR a C0 (producción, 01/12/2026) ─────────────────────────
for (const s of schemaSteps({ withProtection: false })) await q(s.sql);
const flags = async () => (await q(`
  select 'col basis_offset_kcal' k, exists(select 1 from information_schema.columns where table_schema='public' and table_name='nutrition_goals' and column_name='basis_offset_kcal') v
  union all select 'tabla '||t, to_regclass('public.'||t) is not null from unnest(array['nutrition_sync_conflicts','plan_protection_settings','plan_legacy_writes']) t
  union all select 'fn '||f, exists(select 1 from pg_proc p where p.pronamespace='public'::regnamespace and p.proname=f)
    from unnest(array['fn_plan_state_read','fn_plan_safe_date','fn_plan_admissible_date','fn_plan_protocol_level','fn_plan_set_legacy_goal_write_policy','fn_plan_record_conflict','fn_guard_plan_state_profile','fn_guard_plan_state_goals','fn_plan_valid_snapshot','fn_plan_snapshot_kcal']) f
  union all select 'trigger '||t, exists(select 1 from pg_trigger where tgname=t and not tgisinternal) from unnest(array['trg_guard_plan_state_profile','trg_guard_plan_state_goals']) t`)).rows;
const pre = await flags();
assert.ok(pre.every((r) => r.v === false), "el esquema previo ya tiene objetos de C0: " + JSON.stringify(pre.filter((r) => r.v)));
step("1.2", "Preflight: ningún objeto de C0 existe", { comprobados: pre.length });

const fnSql = `select pg_get_functiondef(p.oid) def, pg_get_userbyid(p.proowner) owner, p.prosecdef secdef, p.proacl::text acl, p.proconfig cfg
  from pg_proc p where p.pronamespace='public'::regnamespace and p.proname='fn_accept_nutrition_adjustment'`;
const prev = await one(fnSql);
const bodyOf = (def) => /\$([a-z]*)\$([\s\S]*)\$\1\$/.exec(def)?.[2] ?? "";
prev.bodyHash = sha(norm(bodyOf(prev.def)));
step("1.3", "Preflight: definición y permisos vigentes de la función de aceptación guardados", { owner: prev.owner, secdef: prev.secdef, acl: prev.acl, search_path: prev.cfg, cuerpoSha: prev.bodyHash });

// ───────────────────────── Datos sintéticos ─────────────────────────
for (const [name, id] of Object.entries(U)) {
  await q("insert into auth.users (id, email) values ($1,$2)", [id, `${name.toLowerCase()}@example.invalid`]);
  await q("insert into public.user_profiles (user_id, extra_state) values ($1,$2::jsonb)", [id, JSON.stringify({ adaptiveKcalOffsetKcal: 0, settings: { expiryWarnDays: 3 } })]);
  await q("insert into public.almacenes (id, owner_id, name) values (gen_random_uuid(), $1, 'Casa sintética')", [id]);
  const alm = (await one("select id from public.almacenes where owner_id=$1", [id])).id;
  for (const nm of ["Arroz sintético", "Leche sintética", "Lentejas sintéticas"]) await q("insert into public.inventory_items (almacen_id, owner_id, name, quantity, unit) values ($1,$2,$3,2,'kg')", [alm, id, nm]);
  for (const d of [D1, D2]) await q("insert into public.nutrition_goals (user_id, goal_date, kcal_target, protein_target_g, carbs_target_g, fat_target_g, mode, calculation_version) values ($1,$2,2039,160,204,54,'fat_loss','nutrition-v3.1')", [id, d]);
  await q("insert into public.food_log (user_id, log_date, item_name) values ($1,$2,'Comida sintética')", [id, D1]);
}
const propose = async (u) => {
  const s = (await one(`insert into public.nutrition_calculation_snapshots (user_id, calculation_version, trigger_reason, input_snapshot, resting_energy, tdee, calorie_target, macros, safety)
    values ($1,'nutrition-v3.1','adaptive_review','{}','{}','{}','{"kcal":2039}','{}','{}') returning id`, [u])).id;
  return (await one("insert into public.nutrition_adjustment_proposals (user_id, snapshot_id, current_target_kcal, proposed_target_kcal, delta_kcal, reason) values ($1,$2,2039,1939,-100,'t') returning id", [u, s])).id;
};
const propA = await propose(U.A);
const TABLES = ["user_profiles", "nutrition_goals", "nutrition_calculation_snapshots", "nutrition_adjustment_proposals", "almacenes", "inventory_items", "food_log"];
// Huella por tabla sobre las columnas que existían ANTES de C0 (la migración añade basis_offset_kcal, que se excluye) y sin updated_at.
const fingerprint = async () => {
  const out = {};
  for (const t of TABLES) {
    const rows = (await q(`select to_jsonb(x) - 'basis_offset_kcal' - 'updated_at' - 'source_snapshot_id' j from public.${t} x`)).rows.map((r) => JSON.stringify(r.j, Object.keys(r.j).sort())).sort();
    out[t] = { filas: rows.length, sha: sha(rows.join("\n")) };
  }
  return out;
};
const base = await fingerprint();
step("1.5", "Datos sintéticos sembrados y huella de referencia", Object.fromEntries(Object.entries(base).map(([t, v]) => [t, v.filas])));

// ───────────────────────── Fase 3 · aplicar C0 (migración completa, sin editar) ─────────────────────────
const C0 = readFileSync(MIGRATIONS_DIR + C0_MIGRATION, "utf8");
// 3.0 Fallo simulado a mitad: la migración y una sentencia final que falla en la MISMA petición. Debe quedar TODO sin aplicar
// (una sola transacción implícita) y el preflight 1.2 debe seguir en «nada existe»: así se detecta una aplicación parcial.
const fallo = await tryErr(() => q(C0 + "\nselect 1/0;"));
assert.equal(fallo?.code, "22012");
assert.ok((await flags()).every((r) => r.v === false), "un fallo a mitad dejó objetos de C0 aplicados");
assert.deepEqual(await fingerprint(), base);
step("3.0", "Un fallo a mitad de la migración no deja nada aplicado (transacción única) y los datos no cambian", { codigo: fallo.code });
await q(C0);
const post = await flags();
assert.ok(post.every((r) => r.v === true), "tras C0 faltan objetos: " + JSON.stringify(post.filter((r) => !r.v)));
step("3.1", "Migración aplicada: todos los objetos de C0 existen", { comprobados: post.length });
const policy = (await one("select value from public.plan_protection_settings where key='legacy_goal_write_policy'")).value;
assert.equal(policy, "allow_unsealed");
step("3.2", "Modo de transición", { legacy_goal_write_policy: policy });
const trg = (await q("select tgrelid::regclass::text t, tgname from pg_trigger where tgname in ('trg_guard_plan_state_profile','trg_guard_plan_state_goals') and not tgisinternal order by 2")).rows;
assert.equal(trg.length, 2);
step("3.3", "Triggers de protección presentes", { triggers: trg.map((t) => `${t.t}.${t.tgname}`) });
const acl = (await q("select p.proname, p.proacl::text acl from pg_proc p where p.pronamespace='public'::regnamespace and p.proname in ('fn_accept_nutrition_adjustment','fn_plan_state_read','fn_plan_set_legacy_goal_write_policy') order by 1")).rows;
assert.match(acl.find((r) => r.proname === "fn_accept_nutrition_adjustment").acl, /authenticated=X/);
assert.match(acl.find((r) => r.proname === "fn_plan_state_read").acl, /authenticated=X/);
assert.doesNotMatch(acl.find((r) => r.proname === "fn_plan_set_legacy_goal_write_policy").acl, /authenticated|anon/);
assert.match(acl.find((r) => r.proname === "fn_plan_set_legacy_goal_write_policy").acl, /service_role=X/);
step("3.4", "Permisos de las funciones", Object.fromEntries(acl.map((r) => [r.proname, r.acl])));
const anonErr = await tryErr(() => asRole("anon", () => q("select count(*) from public.nutrition_sync_conflicts")));
assert.equal(anonErr?.code, "42501");
const authPolicyErr = await tryErr(() => asUser(U.B, () => q("select public.fn_plan_set_legacy_goal_write_policy('reject')")));
assert.equal(authPolicyErr?.code, "42501");
step("3.5", "anon no lee las tablas nuevas y authenticated no puede cambiar la política (42501)");
const c0Fn = await one(fnSql);
c0Fn.bodyHash = sha(norm(bodyOf(c0Fn.def)));
assert.notEqual(c0Fn.bodyHash, prev.bodyHash, "la función de aceptación debería haber cambiado");
const afterApply = await fingerprint();
for (const t of TABLES) assert.deepEqual(afterApply[t], base[t], `la migración alteró datos de ${t}`);
step("3.6", "Los datos sintéticos siguen idénticos tras la migración (aditiva)", { tablas: TABLES.length });
await q(C0); // idempotencia (el runbook la da por idempotente)
assert.deepEqual(await fingerprint(), base);
step("3.7", "Reaplicar la migración es idempotente (sin error y sin cambios en los datos)");

// ───────────── Guardado con el cliente ANTERIOR (allow_unsealed) ─────────────
const putProfile = (u, extra) => q("insert into public.user_profiles (user_id, extra_state) values ($1,$2::jsonb) on conflict (user_id) do update set extra_state = excluded.extra_state", [u, JSON.stringify(extra)]);
const putGoalOld = (u, d, kcal) => q("insert into public.nutrition_goals (user_id, goal_date, kcal_target, protein_target_g, carbs_target_g, fat_target_g, mode, calculation_version) values ($1,$2,$3,160,204,54,'fat_loss','nutrition-v3.1') on conflict (user_id, goal_date) do update set kcal_target = excluded.kcal_target", [u, d, kcal]);
const putGoalNew = (u, d, kcal, basis) => q("insert into public.nutrition_goals (user_id, goal_date, kcal_target, protein_target_g, carbs_target_g, fat_target_g, mode, calculation_version, basis_offset_kcal) values ($1,$2,$3,160,204,54,'fat_loss','nutrition-v3.1',$4) on conflict (user_id, goal_date) do update set kcal_target = excluded.kcal_target, basis_offset_kcal = excluded.basis_offset_kcal", [u, d, kcal, basis]);
const goalOf = async (u, d) => (await one("select kcal_target::float kcal, basis_offset_kcal basis, source_snapshot_id is not null sealed from public.nutrition_goals where user_id=$1 and goal_date=$2", [u, d])) ?? null;
const extraOf = async (u) => (await one("select extra_state from public.user_profiles where user_id=$1", [u])).extra_state;

await asUser(U.B, async () => { await putProfile(U.B, { adaptiveKcalOffsetKcal: 0, settings: { expiryWarnDays: 5 } }); await putGoalOld(U.B, D3, 2100); });
assert.equal((await extraOf(U.B)).settings.expiryWarnDays, 5);
assert.equal((await goalOf(U.B, D3)).kcal, 2100);
const legacyRows = (await one("select count(*)::int n from public.plan_legacy_writes where user_id=$1", [U.B])).n;
assert.ok(legacyRows >= 1);
step("4a", "CLIENTE ANTERIOR guarda con allow_unsealed (perfil y objetivo de un día sin sellar) y queda telemetría", { filasPlanLegacyWrites: legacyRows });

// ───────────── Guardado con el cliente NUEVO ─────────────
await asUser(U.C, async () => { await putProfile(U.C, { adaptiveKcalOffsetKcal: 0, settings: { expiryWarnDays: 7 } }); await putGoalNew(U.C, D3, 2050, 0); }, { header: NEW_CLIENT_INFO });
assert.equal((await extraOf(U.C)).settings.expiryWarnDays, 7);
assert.deepEqual(await goalOf(U.C, D3), { kcal: 2050, basis: 0, sealed: false });
const readNew = await asUser(U.C, async () => (await one("select public.fn_plan_state_read($1::date) as r", [D3])).r, { header: NEW_CLIENT_INFO });
const readOld = await asUser(U.C, async () => (await one("select public.fn_plan_state_read($1::date) as r", [D3])).r);
assert.equal(readNew.clientProtocolLevel, 1);
assert.equal(readOld.clientProtocolLevel, 0);
step("4b", "CLIENTE NUEVO guarda con base declarada y fn_plan_state_read ve clientProtocolLevel = 1 (0 sin cabecera)", { protocoloNuevo: readNew.clientProtocolLevel, protocoloAntiguo: readOld.clientProtocolLevel });

// ───────────── Aceptación con C0 y protección frente a un dispositivo obsoleto ─────────────
const SNAP = JSON.stringify({ calculation_version: "nutrition-v3.1", input_snapshot: {}, resting_energy: {}, tdee: {}, calorie_target: { kcal: 1939 }, macros: {}, safety: {} });
const accept = (id, d) => q("select public.fn_accept_nutrition_adjustment($1, true, -100, $2::date, 1939, 160, 204, 54, 'fat_loss', $3::jsonb) as r", [id, d, SNAP]);
const acc = await asUser(U.A, () => accept(propA, D1), { header: NEW_CLIENT_INFO });
assert.equal(acc.rows[0].r.ok, true);
assert.equal((await extraOf(U.A)).adaptiveKcalOffsetKcal, -100);
await asUser(U.A, () => putProfile(U.A, { adaptiveKcalOffsetKcal: 0, settings: { expiryWarnDays: 3 } })); // dispositivo antiguo y obsoleto
assert.equal((await extraOf(U.A)).adaptiveKcalOffsetKcal, -100, "el push obsoleto revirtió el ajuste aceptado");
await asUser(U.A, () => putGoalOld(U.A, D1, 2039)); // el objetivo sellado tampoco se revierte
assert.equal((await goalOf(U.A, D1)).kcal, 1939);
step("5", "Con C0: el ajuste aceptado (-100) y el objetivo sellado (1939) sobreviven a un push obsoleto del cliente antiguo");

// ───────────── Fase 6 · reject (y vuelta a allow_unsealed) ─────────────
await asRole("service_role", () => q("select public.fn_plan_set_legacy_goal_write_policy('reject')"));
await asUser(U.B, () => putGoalOld(U.B, "2026-11-04", 2222)); // cliente antiguo con reject
assert.equal(await goalOf(U.B, "2026-11-04"), null, "con reject el cliente antiguo no debe persistir objetivos");
await asUser(U.C, () => putGoalNew(U.C, "2026-11-04", 2060, 0), { header: NEW_CLIENT_INFO });
assert.equal((await goalOf(U.C, "2026-11-04")).kcal, 2060);
const conf = (await one("select count(*)::int n from public.nutrition_sync_conflicts where user_id=$1 and kind='daily_goal_overwrite_prevented'", [U.B])).n;
assert.ok(conf >= 1);
await asRole("service_role", () => q("select public.fn_plan_set_legacy_goal_write_policy('allow_unsealed')"));
assert.equal((await one("select value from public.plan_protection_settings where key='legacy_goal_write_policy'")).value, "allow_unsealed");
step("6", "reject: el cliente antiguo no persiste objetivos (queda conflicto), el nuevo sí; vuelta a allow_unsealed verificada", { conflictosB: conf });

// ───────────────────────── REVERSIÓN (runbook, apartado B) ─────────────────────────
const propB = await propose(U.B); // propuesta pendiente creada antes de revertir, para aceptarla con la función ANTERIOR después
const beforeRollback = await fingerprint();
const beforeCounts = Object.fromEntries(Object.entries(beforeRollback).map(([t, v]) => [t, v.filas]));
// B.1 política a allow_unsealed (ya lo está) y B.2 transacción con la definición GUARDADA en la fase 1
await asRole("service_role", () => q("select public.fn_plan_set_legacy_goal_write_policy('allow_unsealed')"));
await q("begin");
if (SABOTAJE !== "sin-triggers") await q("drop trigger if exists trg_guard_plan_state_goals   on public.nutrition_goals");
await q("drop trigger if exists trg_guard_plan_state_profile on public.user_profiles");
if (SABOTAJE !== "sin-funcion") await q(prev.def); // el CREATE OR REPLACE FUNCTION guardado
await q("revoke all on function public.fn_accept_nutrition_adjustment(uuid, boolean, integer, date, integer, numeric, numeric, numeric, text, jsonb) from public");
await q("grant execute on function public.fn_accept_nutrition_adjustment(uuid, boolean, integer, date, integer, numeric, numeric, numeric, text, jsonb) to authenticated");
await q("commit");
step("B.2", "Reversión ejecutada en una transacción con la definición guardada");

const restored = await one(fnSql);
restored.bodyHash = sha(norm(bodyOf(restored.def)));
assert.equal(restored.bodyHash, prev.bodyHash, "el cuerpo restaurado no coincide con el guardado");
assert.equal(norm(restored.def), norm(prev.def));
assert.equal(restored.acl, prev.acl, `ACL distinta: ${restored.acl} vs ${prev.acl}`);
assert.equal(restored.owner, prev.owner); assert.equal(restored.secdef, prev.secdef); assert.deepEqual(restored.cfg, prev.cfg);
step("B.3", "Función de aceptación ANTERIOR recuperada (definición, propietario, SECURITY DEFINER, search_path y ACL idénticos a los guardados)", { cuerpoSha: restored.bodyHash });
const trgAfter = (await q("select tgname from pg_trigger where not tgisinternal and tgrelid in ('public.user_profiles'::regclass,'public.nutrition_goals'::regclass) order by 1")).rows.map((r) => r.tgname);
assert.deepEqual(trgAfter, ["trg_user_profiles_updated_at"]);
const kept = await flags();
const keptTrue = kept.filter((r) => r.v).map((r) => r.k);
assert.ok(keptTrue.includes("col basis_offset_kcal") && keptTrue.includes("fn fn_plan_state_read") && keptTrue.includes("tabla nutrition_sync_conflicts"));
assert.ok(!keptTrue.some((k) => k.startsWith("trigger ")));
step("B.4", "Triggers de C0 retirados; columna, tablas y fn_plan_state_read se conservan (para pestañas con el cliente nuevo)", { triggersRestantes: trgAfter, objetosConservados: keptTrue.length });

const afterRollback = await fingerprint();
for (const t of TABLES) assert.deepEqual(afterRollback[t], beforeRollback[t], `la reversión alteró datos de ${t}`);
const origKept = (await q("select count(*)::int n from public.inventory_items")).rows[0].n;
assert.equal(origKept, beforeCounts.inventory_items);
// los datos sembrados originales siguen presentes: el inventario/diario/almacenes del inicio
assert.ok(afterRollback.inventory_items.filas === base.inventory_items.filas && afterRollback.food_log.filas === base.food_log.filas && afterRollback.almacenes.filas === base.almacenes.filas);
step("B.5", "Los datos siguen presentes e idénticos tras revertir (huella antes/después de la reversión) y el inventario, diario y almacenes originales no cambian", beforeCounts);

// Sincronización con el cliente ANTERIOR tras revertir
await asUser(U.B, async () => { await putProfile(U.B, { adaptiveKcalOffsetKcal: 0, settings: { expiryWarnDays: 9 } }); await putGoalOld(U.B, "2026-11-05", 2300); });
assert.equal((await extraOf(U.B)).settings.expiryWarnDays, 9);
assert.equal((await goalOf(U.B, "2026-11-05")).kcal, 2300);
step("B.6", "CLIENTE ANTERIOR sincroniza otra vez tras revertir (perfil y objetivo guardados)");
await asUser(U.A, () => putProfile(U.A, { adaptiveKcalOffsetKcal: 0, settings: { expiryWarnDays: 3 } }));
assert.equal((await extraOf(U.A)).adaptiveKcalOffsetKcal, 0);
step("B.7", "Esperado y documentado: sin C0 vuelve el defecto original (un push obsoleto revierte el ajuste aceptado); es el efecto de desactivar la protección", { offsetTrasPushObsoleto: 0 });
const oldAcc = await asUser(U.B, () => accept(propB, "2026-11-05"));
assert.equal(oldAcc.rows[0].r.ok, true);
assert.equal((await extraOf(U.B)).adaptiveKcalOffsetKcal, -100);
step("B.8", "La función de aceptación ANTERIOR acepta una propuesta pendiente y aplica el offset", { status: oldAcc.rows[0].r.status });
await asUser(U.C, () => putGoalNew(U.C, "2026-11-06", 2070, 0), { header: NEW_CLIENT_INFO });
const readAfter = await asUser(U.C, async () => (await one("select public.fn_plan_state_read($1::date) as r", ["2026-11-06"])).r, { header: NEW_CLIENT_INFO });
assert.equal(readAfter.clientProtocolLevel, 1);
step("B.9", "Una pestaña con el cliente NUEVO sigue funcionando tras revertir (base declarada y fn_plan_state_read conservadas)");

// ───────────────────────── Volver a aplicar C0 (ida y vuelta) ─────────────────────────
await q(C0);
const again = await one(fnSql);
assert.equal(sha(norm(bodyOf(again.def))), c0Fn.bodyHash, "tras reaplicar, la función de C0 debe volver a ser la de C0");
assert.equal((await q("select 1 from pg_trigger where tgname in ('trg_guard_plan_state_profile','trg_guard_plan_state_goals') and not tgisinternal")).rowCount, 2);
assert.equal((await one("select value from public.plan_protection_settings where key='legacy_goal_write_policy'")).value, "allow_unsealed");
// y la protección vuelve a funcionar: se acepta otro ajuste con el cliente nuevo y un push obsoleto del antiguo no lo revierte
const propA2 = await propose(U.A);
await asUser(U.A, () => q("select public.fn_accept_nutrition_adjustment($1, true, -100, $2::date, 1939, 160, 204, 54, 'fat_loss', $3::jsonb)", [propA2, "2026-11-07", SNAP]), { header: NEW_CLIENT_INFO });
await asUser(U.A, () => putProfile(U.A, { adaptiveKcalOffsetKcal: 0, settings: { expiryWarnDays: 3 } }));
assert.equal((await extraOf(U.A)).adaptiveKcalOffsetKcal, -100);
step("F", "Reaplicar C0 tras la reversión restaura función y triggers de C0, deja allow_unsealed y la protección vuelve a conservar un ajuste aceptado frente a un push obsoleto");

report.resultado = "TODOS LOS PASOS CORRECTOS";
console.log("\n" + report.resultado);
await admin.end();
if (REPORT_DIR) { mkdirSync(REPORT_DIR, { recursive: true }); writeFileSync(`${REPORT_DIR}/ensayo-c0.json`, JSON.stringify(report, null, 1)); }
