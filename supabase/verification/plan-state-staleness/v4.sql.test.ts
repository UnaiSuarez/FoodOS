// Nutrition V4 QA: la migración REAL (20261214090000_nutrition_v4_qa.sql) sobre C0, en PGlite
// (una conexión, secuencial). La concurrencia real y PostgREST se prueban en el stack desechable.
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
// @ts-expect-error módulos .mjs sin tipos
import { asUser, buildDb, NEW_CLIENT_INFO } from "./schema.mjs";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any;
const V4_INFO = `${NEW_CLIENT_INFO} nutrition-v4/1`;

const admin = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows as Array<Record<string, any>>; // eslint-disable-line @typescript-eslint/no-explicit-any
const as = (u: string, sql: string, params: unknown[] = [], clientInfo: string | null = V4_INFO) =>
  asUser(db, u, async () => (await db.query(sql, params)).rows, { clientInfo }) as Promise<Array<Record<string, any>>>; // eslint-disable-line @typescript-eslint/no-explicit-any
const rpc = async (u: string, sql: string, params: unknown[] = []) => (await as(u, `select ${sql} as r`, params))[0].r;

let today = "";
const days = (kcal: number) => Object.fromEntries(["1", "2", "3", "4", "5", "6", "7"].map((d) => [d, { kcal, protein: 150, carbs: 200, fat: 60 }]));

async function newUser(email = `${randomUUID()}@example.invalid`) {
  const id = randomUUID();
  await admin(`insert into auth.users (id, email) values ($1,$2)`, [id, email]);
  await admin(
    `insert into public.user_profiles (user_id, age, sex, height_cm, weight_kg, activity_level, goal, extra_state)
     values ($1,32,'male',178,80,'moderate','recomp','{"adaptiveKcalOffsetKcal":-100}')`, [id]);
  return id;
}
const enable = (u: string, on = true) => admin(`select public.fn_nutrition_v4_set_enabled($1,$2)`, [u, on]);
const state = (u: string) => rpc(u, `public.fn_nutrition_v4_state()`);
/** Lo que enviaría el cliente: las filas del diario y de los pesajes de la ventana, tal como están guardadas. */
const clientRows = async (u: string) => ({
  food: (await admin(
    `select coalesce(jsonb_agg(jsonb_build_object('id', id, 'd', log_date, 'kcal', kcal, 'protein', protein_g, 'carbs', carbs_g, 'fat', fat_g, 'source', source, 'prov', client_meta)), '[]') as r
     from public.food_log where user_id=$1 and log_date between $2::date - 28 and $2::date`, [u, today]))[0].r,
  weights: (await admin(
    `select coalesce(jsonb_agg(jsonb_build_object('d', log_date, 'kg', kg)), '[]') as r
     from public.weight_log where user_id=$1 and log_date between $2::date - 28 and $2::date`, [u, today]))[0].r,
});
const propose = async (u: string, delta = 100, s?: { basisToken: string; revision: number }, rows?: { food: unknown; weights: unknown }) => {
  const st = s ?? (await state(u));
  const ev = rows ?? (await clientRows(u));
  return rpc(u, `public.fn_nutrition_v4_propose($1,$2,$3,$4,$5,$6::jsonb,'{}',$7::date,$8::jsonb,$9::jsonb)`,
    [st.basisToken, st.revision, delta, 14000, 14000 + 7 * delta, JSON.stringify(days(2000 + delta)), today, JSON.stringify(ev.food), JSON.stringify(ev.weights)]);
};
const meal = (u: string, kcal = 600, back = 1, meta: Record<string, unknown> = {}) => admin(
  `insert into public.food_log (id, user_id, log_date, item_name, kcal, protein_g, carbs_g, fat_g, source, client_meta)
   values ($1,$2,$3::date - $4::int,'comida sintética',$5,40,60,20,'inventory',$6::jsonb) returning id`,
  [randomUUID(), u, today, back, kcal, JSON.stringify({ quantityConfidence: { level: "high", declaredGrams: 300 }, ...meta })]);
const weigh = (u: string, kg: number, back = 1) => admin(
  `insert into public.weight_log (user_id, log_date, kg) values ($1, $2::date - $3::int, $4)
   on conflict (user_id, log_date) do update set kg = excluded.kg`, [u, today, back, kg]);
const resolve = (u: string, id: string, accept: boolean) => rpc(u, `public.fn_nutrition_v4_resolve($1,$2,$3::date)`, [id, accept, today]);
const goal = async (u: string) => (await admin(`select kcal_target::float as kcal, calculation_version as ver, v4_revision as rev, basis_offset_kcal as basis from public.nutrition_goals where user_id=$1 and goal_date=$2::date`, [u, today]))[0] ?? null;
const write = (u: string, kcal: number, version: string, rev: number | null, clientInfo: string | null) =>
  as(u,
    `insert into public.nutrition_goals (user_id, goal_date, kcal_target, protein_target_g, carbs_target_g, fat_target_g, mode, calculation_version, basis_offset_kcal, v4_revision)
     values ($1,$2::date,$3,150,200,60,'recomp',$4,-100,$5)
     on conflict (user_id, goal_date) do update set kcal_target=excluded.kcal_target, calculation_version=excluded.calculation_version, basis_offset_kcal=excluded.basis_offset_kcal, v4_revision=excluded.v4_revision`,
    [u, today, kcal, version, rev], clientInfo);

beforeAll(async () => {
  db = (await buildDb({ withProtection: true })).db;
  today = (await admin(`select to_char(current_date,'YYYY-MM-DD') as d`))[0].d;
});

describe("habilitación", () => {
  it("vacía por defecto y solo cuentas sintéticas, solo desde el servidor", async () => {
    const u = await newUser();
    expect((await state(u)).enabled).toBe(false);
    await expect(rpc(u, `public.fn_nutrition_v4_set_enabled($1,true)`, [u])).rejects.toThrow(/permission denied/);
    await expect(as(u, `insert into public.nutrition_v4_accounts (user_id, enabled) values ($1,true)`, [u])).rejects.toThrow(/permission denied/);
    const real = await newUser("persona@example.com");
    await expect(enable(real)).rejects.toThrow(/NOT_SYNTHETIC_ACCOUNT/);
    await enable(u);
    expect(await state(u)).toMatchObject({ enabled: true, adjustmentKcal: 0, pending: null });
    await expect(propose(await newUser(), 100, { basisToken: "x", revision: 1 })).rejects.toThrow(/V4_NOT_ENABLED/);
  });
});

describe("propuestas y aceptación", () => {
  it("una sola pendiente; aceptar guarda ajuste, objetivo e historial una vez", async () => {
    const u = await newUser();
    await enable(u);
    const first = await propose(u);
    const second = await propose(u);
    expect([first.created, second.created, second.proposal.id === first.proposal.id]).toEqual([true, false, true]);
    await expect(admin(`insert into public.nutrition_v4_proposals (user_id, base_revision, basis_token, delta_kcal, current_weekly_kcal, proposed_weekly_kcal, days, evidence_reference, evidence_digest) values ($1,1,'x',100,1,1,'{}',current_date,'x')`, [u])).rejects.toThrow(/one_pending/);

    const a = await resolve(u, first.proposal.id, true);
    const b = await resolve(u, first.proposal.id, true);
    expect([a.status, a.replayed, b.status, b.replayed]).toEqual(["accepted", false, "accepted", true]);
    expect(await state(u)).toMatchObject({ adjustmentKcal: 100, revision: a.revision, pending: null });
    expect(await goal(u)).toMatchObject({ kcal: 2100, ver: "nutrition-v4-qa", rev: a.revision, basis: -100 });
    expect((await admin(`select count(*)::int as n from public.nutrition_calculation_snapshots where user_id=$1`, [u]))[0].n).toBe(1);
    // Rechazar algo ya aceptado no cambia nada.
    expect(await resolve(u, first.proposal.id, false)).toMatchObject({ ok: false, status: "accepted" });
    // El offset V3.1 no se toca.
    expect((await admin(`select extra_state->>'adaptiveKcalOffsetKcal' as o from public.user_profiles where user_id=$1`, [u]))[0].o).toBe("-100");
  });

  it("base cambiada o tiempo vencido: caduca y no aplica; rechazo sin efectos", async () => {
    const u = await newUser();
    await enable(u);
    const old = await state(u);
    const p = await propose(u);
    await admin(`update public.user_profiles set weight_kg = 82 where user_id=$1`, [u]);
    expect(await resolve(u, p.proposal.id, true)).toMatchObject({ ok: false, status: "expired", reason: "stale_basis" });
    expect(await propose(u, 100, old)).toMatchObject({ ok: false, status: "stale_basis" });

    const q = await propose(u);
    await admin(`update public.nutrition_v4_proposals set expires_at = now() - interval '1 second' where id=$1`, [q.proposal.id]);
    expect(await resolve(u, q.proposal.id, true)).toMatchObject({ ok: false, status: "expired", reason: "time" });

    const r = await propose(u, -100);
    expect(await resolve(u, r.proposal.id, false)).toMatchObject({ ok: true, status: "rejected" });
    expect(await resolve(u, r.proposal.id, false)).toMatchObject({ ok: true, replayed: true });
    expect(await state(u)).toMatchObject({ adjustmentKcal: 0, pending: null });
    expect(await goal(u)).toBeNull();
  });

  it("cifras incoherentes o peligrosas no se guardan", async () => {
    const u = await newUser();
    await enable(u);
    const st = await state(u);
    const call = (d: unknown, weekly: number) => rpc(u, `public.fn_nutrition_v4_propose($1,$2,100,14000,$3,$4::jsonb,'{}',$5::date,'[]','[]')`, [st.basisToken, st.revision, weekly, JSON.stringify(d), today]);
    await expect(call(days(2100), 99999)).rejects.toThrow(/INVALID_PROPOSAL/);
    await expect(call(days(700), 14700)).rejects.toThrow(/INVALID_PROPOSAL/);
    await expect(call({}, 14700)).rejects.toThrow(/INVALID_PROPOSAL/);
  });
});

describe("evidencia: diario y pesajes", () => {
  it("una comida o un pesaje que cambian tras generar la propuesta la caducan y no tocan los objetivos", async () => {
    for (const change of ["comida editada", "comida borrada", "comida nueva", "pesaje editado", "pesaje nuevo", "procedencia cambiada"]) {
      const u = await newUser();
      await enable(u);
      const [m] = await meal(u, 600, 1);
      await meal(u, 700, 2);
      await weigh(u, 80.0, 3);
      const p = await propose(u);
      expect(p, change).toMatchObject({ ok: true, created: true });
      if (change === "comida editada") await admin(`update public.food_log set kcal = 650 where id=$1`, [m.id]);
      if (change === "comida borrada") await admin(`delete from public.food_log where id=$1`, [m.id]);
      if (change === "comida nueva") await meal(u, 300, 4);
      if (change === "pesaje editado") await weigh(u, 80.4, 3);
      if (change === "pesaje nuevo") await weigh(u, 79.8, 5);
      if (change === "procedencia cambiada") await admin(`update public.food_log set client_meta = '{"quantityConfidence":{"level":"low"}}' where id=$1`, [m.id]);

      const before = await state(u);
      expect(await resolve(u, p.proposal.id, true), change).toMatchObject({ ok: false, status: "expired", reason: "stale_evidence" });
      expect(await state(u), change).toMatchObject({ adjustmentKcal: before.adjustmentKcal, revision: before.revision, pending: null });
      expect(await goal(u), change).toBeNull();
      expect((await admin(`select count(*)::int as n from public.nutrition_calculation_snapshots where user_id=$1`, [u]))[0].n, change).toBe(0);
    }
  });

  it("lo que cambia fuera de la ventana, o en otra cuenta, no invalida; la propuesta recalculada se aplica una sola vez", async () => {
    const u = await newUser();
    const other = await newUser();
    await enable(u);
    await meal(u, 600, 1);
    await weigh(u, 80.0, 2);
    const p = await propose(u);
    await meal(u, 900, 60); // fuera de la ventana de 29 días
    await weigh(u, 75, 90);
    await meal(other, 900, 1); // otra cuenta
    expect((await state(u)).pending?.id).toBe(p.proposal.id);

    // Cambia el diario: caduca. La recalculada parte de lo nuevo y se aplica una vez.
    await meal(u, 450, 3);
    expect(await resolve(u, p.proposal.id, true)).toMatchObject({ ok: false, reason: "stale_evidence" });
    const again = await propose(u, -100);
    expect(again).toMatchObject({ ok: true, created: true });
    expect(again.proposal.id).not.toBe(p.proposal.id);
    const a = await resolve(u, again.proposal.id, true);
    const b = await resolve(u, again.proposal.id, true);
    expect([a.status, a.replayed, b.replayed]).toEqual(["accepted", false, true]);
    expect(await state(u)).toMatchObject({ adjustmentKcal: -100 });
    expect((await admin(`select count(*)::int as n from public.nutrition_calculation_snapshots where user_id=$1`, [u]))[0].n).toBe(1);
    expect((await admin(`select status, status_reason from public.nutrition_v4_proposals where user_id=$1`, [u])).map((r) => `${r.status}:${r.status_reason ?? ""}`).sort())
      .toEqual(["accepted:", "expired:stale_evidence"]);
  });

  it("no se propone con una evidencia que no es la guardada (datos sin sincronizar o de otra sesión)", async () => {
    const u = await newUser();
    await enable(u);
    await meal(u, 600, 1);
    await weigh(u, 80.0, 2);
    const rows = await clientRows(u);
    await meal(u, 500, 2); // otra sesión añade una comida que este cliente no ha leído
    expect(await propose(u, 100, undefined, rows)).toMatchObject({ ok: false, status: "evidence_mismatch" });
    // Cifras locales distintas de las guardadas.
    const edited = { ...rows, food: (rows.food as Array<Record<string, unknown>>).map((f) => ({ ...f, kcal: 999 })) };
    expect(await propose(u, 100, undefined, edited)).toMatchObject({ ok: false, status: "evidence_mismatch" });
    expect((await admin(`select count(*)::int as n from public.nutrition_v4_proposals where user_id=$1`, [u]))[0].n).toBe(0);
    // Con los datos actuales, sí; y el formato numérico del cliente (enteros, sin ceros finales) es equivalente.
    const fresh = await clientRows(u);
    const trimmed = { ...fresh, food: (fresh.food as Array<Record<string, number>>).map((f) => ({ ...f, kcal: Number(f.kcal), protein: Number(f.protein) })) };
    expect(await propose(u, 100, undefined, trimmed)).toMatchObject({ ok: true, created: true });
  });
});

describe("guarda de objetivos y vuelta a V3.1", () => {
  it("clientes antiguos o con revisión vieja no pisan un objetivo V4; al deshabilitar vuelve V3.1", async () => {
    const u = await newUser();
    await enable(u);
    const p = await propose(u);
    const { revision } = await resolve(u, p.proposal.id, true);

    await write(u, 1111, "nutrition-v3.1", null, NEW_CLIENT_INFO); // cliente V3.1 con protocolo
    await write(u, 1111, "nutrition-v3.1", null, null); // cliente antiguo sin cabecera
    await write(u, 1111, "nutrition-v4-qa", revision - 1, V4_INFO); // sesión V4 obsoleta
    await write(u, 1111, "nutrition-v4-qa", revision, NEW_CLIENT_INFO); // sin marcador V4
    expect(await goal(u)).toMatchObject({ kcal: 2100, rev: revision });

    await write(u, 2222, "nutrition-v4-qa", revision, V4_INFO); // recálculo V4 vigente
    expect(await goal(u)).toMatchObject({ kcal: 2222, ver: "nutrition-v4-qa" });

    await enable(u, false);
    await write(u, 3333, "nutrition-v4-qa", revision, V4_INFO); // pestaña V4 abierta tras deshabilitar
    expect(await goal(u)).toMatchObject({ kcal: 2222 });
    await write(u, 1800, "nutrition-v3.1", null, NEW_CLIENT_INFO);
    expect(await goal(u)).toMatchObject({ kcal: 1800, ver: "nutrition-v3.1", rev: null });
    // El histórico de propuestas y snapshots se conserva.
    expect((await admin(`select status from public.nutrition_v4_proposals where user_id=$1`, [u])).map((r) => r.status)).toEqual(["accepted"]);
  });

  it("no altera los objetivos de una cuenta sin V4", async () => {
    const u = await newUser();
    await write(u, 2000, "nutrition-v3.1", null, NEW_CLIENT_INFO);
    await write(u, 1900, "nutrition-v3.1", null, NEW_CLIENT_INFO);
    expect(await goal(u)).toMatchObject({ kcal: 1900, rev: null });
  });
});
