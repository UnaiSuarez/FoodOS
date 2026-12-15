// Nutrition V4 (QA) en el stack Supabase REAL pero DESECHABLE: Chromium → supabase-js → Auth/PostgREST →
// Postgres, con cuentas y datos SINTÉTICOS. La app se construye con NEXT_PUBLIC_NUTRITION_V4_QA=1
// (playwright.v4.config.ts); las cuentas se habilitan desde el servidor con la clave de servicio.
import { test, expect, type Browser, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { PLAN_PROTOCOL_CLIENT_INFO } from "../src/lib/supabase";
import { adminClient, ANON_KEY, API_URL, assertIsolated, createQaUser, deleteQaUser, signedClient, todayUtc, type QaUser } from "./helpers";
import { createClient } from "@supabase/supabase-js";

const evidence: Record<string, unknown> = {};
test.describe.configure({ mode: "serial" });
test.beforeAll(() => assertIsolated());
test.afterAll(() => {
  mkdirSync("stack-evidence", { recursive: true });
  writeFileSync("stack-evidence/nutrition-v4.json", JSON.stringify({ note: "datos sintéticos; stack local desechable; sin secretos", evidence }, null, 2));
});

const V4_CLIENT = `${PLAN_PROTOCOL_CLIENT_INFO} nutrition-v4/1`;
const day = (back: number) => {
  const d = new Date(`${todayUtc()}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - back);
  return d.toISOString().slice(0, 10);
};
const isoDay = () => String(((new Date(`${todayUtc()}T12:00:00Z`).getUTCDay() + 6) % 7) + 1);
const badge = (page: Page) => page.locator(".sync-status-badge");
const panel = (page: Page) => page.getByTestId("v4-proposals");
const must = (r: { error: { message: string } | null }, what: string) => { if (r.error) throw new Error(`${what}: ${r.error.message}`); };

async function setEnabled(user: QaUser, enabled: boolean) {
  must(await adminClient().rpc("fn_nutrition_v4_set_enabled", { p_user: user.id, p_enabled: enabled }), "habilitar V4");
}

/** Cuenta con recomposición, 29 pesajes al alza, 28 días pesados y con objetivo guardado: V4 propone bajar. */
async function seed(label: string, o: { weights: number; days: number }) {
  const user = await createQaUser(label);
  const c = await signedClient(user);
  must(await c.from("user_profiles").upsert({
    user_id: user.id, age: 32, sex: "male", height_cm: 178, weight_kg: 80, activity_level: "moderate", goal: "recomp",
    gym_days: [1, 3, 5], onboarding_completed: true, extra_state: { adaptiveKcalOffsetKcal: 0, lastCalculationEngineVersion: "nutrition-v3.1" },
  }, { onConflict: "user_id" }), "perfil");
  must(await c.from("weight_log").upsert(Array.from({ length: o.weights }, (_, i) => ({ user_id: user.id, log_date: day(i), kg: Math.round((80 - 0.03 * i) * 100) / 100 })), { onConflict: "user_id,log_date" }), "pesajes");
  must(await c.from("food_log").insert(Array.from({ length: o.days }, (_, i) => ({
    id: randomUUID(), user_id: user.id, log_date: day(i), item_name: "comida sintética", quantity_g: 300,
    kcal: 2600, protein_g: 160, carbs_g: 300, fat_g: 80, source: "inventory",
    client_meta: {
      qty: 300, unit: "g", time: "13:00", mealType: "lunch",
      nutrientStatus: { kcal: "known_nonzero", protein: "known_nonzero", carbs: "known_nonzero", fat: "known_nonzero" },
      foodStateConfidence: "confirmed", quantityConfidence: { level: "high", declaredGrams: 300 },
    },
  }))), "diario");
  must(await c.from("nutrition_goals").insert(Array.from({ length: o.days }, (_, i) => ({
    user_id: user.id, goal_date: day(i + 1), kcal_target: 2600, protein_target_g: 160, carbs_target_g: 300, fat_target_g: 80,
    mode: "recomp", calculation_version: "nutrition-v3.1", basis_offset_kcal: 0,
  }))), "histórico");
  return { user, c };
}

async function goals(c: SupabaseClient, userId: string) {
  const r = await c.from("nutrition_goals").select("goal_date, kcal_target, protein_target_g, calculation_version, v4_revision").eq("user_id", userId).order("goal_date");
  must(r, "objetivos");
  return r.data!;
}
const todayGoal = async (c: SupabaseClient, userId: string) => (await goals(c, userId)).find((g) => g.goal_date === todayUtc());
const history = async (c: SupabaseClient, userId: string) => (await goals(c, userId)).filter((g) => g.goal_date < todayUtc());

async function proposals(c: SupabaseClient, userId: string) {
  const r = await c.from("nutrition_v4_proposals").select("id, status, status_reason, delta_kcal, days").eq("user_id", userId).order("created_at");
  must(r, "propuestas");
  return r.data!;
}
async function account(c: SupabaseClient, userId: string) {
  const r = await c.from("nutrition_v4_accounts").select("enabled, adjustment_kcal, revision").eq("user_id", userId).single();
  must(r, "cuenta V4");
  return r.data!;
}
async function acceptedSnapshots(c: SupabaseClient, userId: string) {
  const r = await c.from("nutrition_calculation_snapshots").select("id", { count: "exact", head: true }).eq("user_id", userId).eq("calculation_version", "nutrition-v4-qa");
  must(r, "snapshots");
  return r.count;
}

async function openPanel(page: Page) {
  await page.goto("/dashboard/nutrition");
  await page.getByRole("tab", { name: "Adaptativo" }).click();
  await expect(panel(page)).toBeVisible({ timeout: 60_000 });
}

async function login(page: Page, u: QaUser) {
  await page.addInitScript(() => {
    window.localStorage.setItem("foodos-ob-done", "1");
    window.localStorage.setItem("foodos-tour-done", "1");
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Iniciar sesión" }).first().click();
  await page.getByLabel("Email").fill(u.email);
  await page.getByLabel("Contraseña").fill(u.password);
  await page.getByRole("button", { name: "Entrar" }).click();
  await page.waitForURL(/\/dashboard/);
  await openPanel(page);
  await expect(badge(page)).toHaveText("Guardado", { timeout: 60_000 });
}

/** El histórico y el diario se leen de forma asíncrona: se reintenta hasta que la propuesta aparece. */
async function generate(page: Page) {
  await expect(async () => {
    if (await panel(page).getByTestId("v4-pending").isVisible()) return;
    await panel(page).getByRole("button", { name: "Revisar y proponer" }).click();
    await expect(panel(page).getByTestId("v4-pending")).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 60_000 });
}
const apply = (page: Page) => panel(page).getByRole("button", { name: "Aplicar ajuste" });

test("V4-1: V4 fija el objetivo; generar → aceptar (doble pulsación) → recargar da el mismo objetivo; deshabilitar vuelve a V3.1", async ({ page }) => {
  const { user, c } = await seed("v4a", { weights: 29, days: 28 });
  try {
    await setEnabled(user, true);
    await login(page, user);
    await expect.poll(async () => (await todayGoal(c, user.id))?.calculation_version, { timeout: 60_000 }).toBe("nutrition-v4-qa");
    const before = (await todayGoal(c, user.id))!;
    const past = await history(c, user.id);

    await generate(page);
    const [pending] = await proposals(c, user.id);
    const expected = (pending.days as Record<string, { kcal: number }>)[isoDay()].kcal;
    await apply(page).dblclick();
    await expect(panel(page).getByTestId("v4-adjustment")).toHaveText("-100", { timeout: 30_000 });
    await expect(badge(page)).toHaveText("Guardado", { timeout: 60_000 });
    expect(await account(c, user.id)).toMatchObject({ adjustment_kcal: -100, revision: 2 });
    expect((await proposals(c, user.id)).map((p) => p.status)).toEqual(["accepted"]);
    expect(await acceptedSnapshots(c, user.id)).toBe(1);

    await page.reload();
    await openPanel(page);
    await expect(badge(page)).toHaveText("Guardado", { timeout: 60_000 });
    await page.waitForTimeout(5_000);
    const after = (await todayGoal(c, user.id))!;
    expect(after).toMatchObject({ kcal_target: expected, calculation_version: "nutrition-v4-qa", v4_revision: 2 });
    expect(await history(c, user.id)).toEqual(past);
    await expect(panel(page).getByTestId("v4-last")).toContainText("está aplicada");

    await setEnabled(user, false);
    await page.reload();
    await page.getByRole("tab", { name: "Adaptativo" }).click();
    await expect(page.getByRole("heading", { name: "Propuesta de ajuste" })).toBeVisible({ timeout: 60_000 });
    await expect(panel(page)).toHaveCount(0);
    await expect.poll(async () => (await todayGoal(c, user.id))?.calculation_version, { timeout: 60_000 }).toBe("nutrition-v3.1");
    const v31 = (await todayGoal(c, user.id))!;
    expect(v31.v4_revision).toBeNull();
    expect(await history(c, user.id)).toEqual(past);
    expect((await proposals(c, user.id)).map((p) => p.status)).toEqual(["accepted"]);
    evidence.V4_1 = { objetivoV4Inicial: before.kcal_target, objetivoAceptado: expected, trasRecargar: after.kcal_target, trasDeshabilitar: v31.kcal_target, versionTrasDeshabilitar: v31.calculation_version, diasHistoricosIntactos: past.length, snapshotsV4: 1 };
  } finally { await deleteQaUser(user); }
});

async function secondPage(browser: Browser, user: QaUser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await login(page, user);
  return { context, page };
}

test("V4-2: dos sesiones, respuesta perdida, reintento y clientes obsoletos: un solo ajuste", async ({ page, browser }) => {
  const { user, c } = await seed("v4b", { weights: 29, days: 28 });
  let other: Awaited<ReturnType<typeof secondPage>> | null = null;
  try {
    await setEnabled(user, true);
    await login(page, user);
    await generate(page);
    other = await secondPage(browser, user);
    await expect(other.page.getByTestId("v4-pending")).toBeVisible({ timeout: 30_000 });
    expect((await proposals(c, user.id)).length).toBe(1);
    const stale = (await todayGoal(c, user.id))!;

    // El servidor aplica, pero la respuesta nunca llega al navegador.
    let lost = 0;
    await page.route("**/rest/v1/rpc/fn_nutrition_v4_resolve", async (route) => { await route.fetch(); lost++; await route.abort(); });
    await apply(page).click();
    await expect(panel(page).getByTestId("v4-last")).toContainText("está aplicada", { timeout: 30_000 });
    await page.unroute("**/rest/v1/rpc/fn_nutrition_v4_resolve");
    expect(lost).toBe(1);

    // La segunda sesión todavía muestra la propuesta y vuelve a pulsar.
    const second = apply(other.page);
    if (await second.isVisible()) await second.click();
    await expect(other.page.getByTestId("v4-adjustment")).toHaveText("-100", { timeout: 30_000 });
    expect(await account(c, user.id)).toMatchObject({ adjustment_kcal: -100, revision: 2 });
    expect(await acceptedSnapshots(c, user.id)).toBe(1);
    const [p] = await proposals(c, user.id);
    const replay = await c.rpc("fn_nutrition_v4_resolve", { p_proposal_id: p.id, p_accept: true, p_goal_date: todayUtc() });
    expect(replay.data).toMatchObject({ ok: true, status: "accepted", replayed: true });

    await expect(badge(page)).toHaveText("Guardado", { timeout: 60_000 });
    await expect.poll(async () => (await todayGoal(c, user.id))?.v4_revision).toBe(2);
    const confirmed = (await todayGoal(c, user.id))!;
    const write = async (info: string | null, version: string, revision: number | null) => {
      const client = createClient(API_URL, ANON_KEY, { auth: { persistSession: false }, ...(info ? { global: { headers: { "X-Client-Info": info } } } : {}) });
      must(await client.auth.signInWithPassword({ email: user.email, password: user.password }), "sesión");
      must(await client.from("nutrition_goals").upsert({
        user_id: user.id, goal_date: todayUtc(), kcal_target: stale.kcal_target, protein_target_g: stale.protein_target_g,
        carbs_target_g: 200, fat_target_g: 60, mode: "recomp", calculation_version: version, basis_offset_kcal: 0,
        ...(revision === null ? {} : { v4_revision: revision }),
      }, { onConflict: "user_id,goal_date" }), "escritura obsoleta");
      expect(await todayGoal(c, user.id)).toEqual(confirmed);
    };
    await write(null, "nutrition-v3.1", null);
    await write(PLAN_PROTOCOL_CLIENT_INFO, "nutrition-v3.1", null);
    await write(V4_CLIENT, "nutrition-v4-qa", 1);
    evidence.V4_2 = { propuestas: 1, respuestasPerdidas: lost, ajusteAplicado: -100, snapshotsV4: 1, reintento: replay.data, escriturasObsoletasRechazadas: 3, objetivo: confirmed.kcal_target };
  } finally {
    await other?.context.close();
    await deleteQaUser(user);
  }
});

test("V4-3: propuesta caducada, base obsoleta y rechazo no aplican nada", async ({ page }) => {
  const { user, c } = await seed("v4c", { weights: 29, days: 28 });
  try {
    await setEnabled(user, true);
    await login(page, user);

    await generate(page);
    const [first] = await proposals(c, user.id);
    must(await adminClient().from("nutrition_v4_proposals").update({ expires_at: new Date(Date.now() - 1000).toISOString() }).eq("id", first.id), "vencer");
    await page.reload();
    await openPanel(page);
    await expect(panel(page).getByTestId("v4-last")).toContainText("venció su plazo", { timeout: 30_000 });
    await expect(apply(page)).toHaveCount(0);

    await generate(page);
    must(await c.from("user_profiles").update({ weight_kg: 83 }).eq("user_id", user.id), "cambio de base");
    await apply(page).click();
    await expect(panel(page).getByTestId("v4-last")).toContainText("cambiaron", { timeout: 30_000 });
    expect(await account(c, user.id)).toMatchObject({ adjustment_kcal: 0, revision: 1 });

    await page.reload();
    await openPanel(page);
    await expect(badge(page)).toHaveText("Guardado", { timeout: 60_000 });
    await generate(page);
    await panel(page).getByRole("button", { name: "Rechazar" }).click();
    await expect(panel(page).getByTestId("v4-last")).toContainText("se rechazó", { timeout: 30_000 });
    expect(await account(c, user.id)).toMatchObject({ adjustment_kcal: 0, revision: 1 });
    expect(await acceptedSnapshots(c, user.id)).toBe(0);
    const all = await proposals(c, user.id);
    expect(all.map((p) => [p.status, p.status_reason])).toEqual([["expired", "time"], ["expired", "stale_basis"], ["rejected", null]]);
    evidence.V4_3 = { propuestas: all.map((p) => `${p.status}:${p.status_reason ?? ""}`), ajuste: 0 };
  } finally { await deleteQaUser(user); }
});

/**
 * A genera la propuesta; B (otra sesión de la misma cuenta) cambia una comida o un pesaje; A intenta aceptar:
 * los objetivos quedan intactos y se pide recalcular. Tras releer, la propuesta recalculada se aplica una vez.
 */
async function staleEvidenceCase(page: Page, label: string, key: string, changeInB: (b: SupabaseClient, userId: string) => Promise<void>) {
  const { user, c: sessionB } = await seed(label, { weights: 29, days: 28 });
  try {
    await setEnabled(user, true);
    await login(page, user); // sesión A
    await expect.poll(async () => (await todayGoal(sessionB, user.id))?.calculation_version, { timeout: 60_000 }).toBe("nutrition-v4-qa");
    await generate(page);
    const [first] = await proposals(sessionB, user.id);
    const goalBefore = (await todayGoal(sessionB, user.id))!;
    const accountBefore = await account(sessionB, user.id);

    await changeInB(sessionB, user.id);

    await apply(page).click();
    await expect(panel(page).getByTestId("v4-last")).toContainText("tu diario o tus pesajes cambiaron", { timeout: 30_000 });
    await expect(page.getByText(/Vuelve a calcular la propuesta/).first()).toBeVisible({ timeout: 10_000 });
    await expect(apply(page)).toHaveCount(0);
    expect(await todayGoal(sessionB, user.id)).toEqual(goalBefore);
    expect(await account(sessionB, user.id)).toEqual(accountBefore);
    expect(await acceptedSnapshots(sessionB, user.id)).toBe(0);
    const afterStale = await proposals(sessionB, user.id);
    expect(afterStale.map((p) => [p.id, p.status, p.status_reason])).toEqual([[first.id, "expired", "stale_evidence"]]);

    // Recalcular: A relee lo que B cambió y la nueva propuesta se aplica una sola vez (doble pulsación).
    await page.reload();
    await openPanel(page);
    await expect(badge(page)).toHaveText("Guardado", { timeout: 60_000 });
    await generate(page);
    const second = (await proposals(sessionB, user.id)).find((p) => p.status === "pending")!;
    expect(second.id).not.toBe(first.id);
    await apply(page).dblclick();
    await expect(panel(page).getByTestId("v4-adjustment")).toHaveText(String(second.delta_kcal > 0 ? `+${second.delta_kcal}` : second.delta_kcal), { timeout: 30_000 });
    await expect(badge(page)).toHaveText("Guardado", { timeout: 60_000 });
    expect(await account(sessionB, user.id)).toMatchObject({ adjustment_kcal: second.delta_kcal, revision: accountBefore.revision + 1 });
    expect(await acceptedSnapshots(sessionB, user.id)).toBe(1);
    expect((await proposals(sessionB, user.id)).map((p) => `${p.status}:${p.status_reason ?? ""}`)).toEqual(["expired:stale_evidence", "accepted:"]);
    evidence[key] = {
      objetivosIntactosTrasIntentoObsoleto: true, propuestaObsoleta: "expired:stale_evidence", ajusteTrasIntento: accountBefore.adjustment_kcal,
      propuestaRecalculada: "accepted", ajusteAplicado: second.delta_kcal, snapshotsV4: 1,
    };
  } finally { await deleteQaUser(user); }
}

test("V4-5: una comida modificada en B invalida la propuesta de A; recalculada se aplica una sola vez", async ({ page }) => {
  await staleEvidenceCase(page, "v4e", "V4_5_comida", async (b, userId) => {
    const row = await b.from("food_log").select("id, kcal").eq("user_id", userId).eq("log_date", day(5)).limit(1);
    must(row, "comida de B");
    must(await b.from("food_log").update({ kcal: Number(row.data![0].kcal) - 50 }).eq("id", row.data![0].id), "B edita la comida");
  });
});

test("V4-6: un pesaje modificado en B invalida la propuesta de A; recalculada se aplica una sola vez", async ({ page }) => {
  await staleEvidenceCase(page, "v4f", "V4_6_pesaje", async (b, userId) => {
    const row = await b.from("weight_log").select("kg").eq("user_id", userId).eq("log_date", day(14)).single();
    must(row, "pesaje de B");
    must(await b.from("weight_log").update({ kg: Number(row.data!.kg) + 0.1 }).eq("user_id", userId).eq("log_date", day(14)), "B edita el pesaje");
  });
});

test("V4-4: con evidencia insuficiente explica el motivo y no ofrece aplicar; una cuenta sin habilitar sigue en V3.1", async ({ page }) => {
  const { user, c } = await seed("v4d", { weights: 2, days: 3 });
  try {
    await setEnabled(user, true);
    await login(page, user);
    await expect(async () => {
      await panel(page).getByRole("button", { name: "Revisar y proponer" }).click();
      await expect(panel(page).getByTestId("v4-refusal")).toContainText("falta evidencia", { timeout: 3_000 });
    }).toPass({ timeout: 60_000 });
    await expect(apply(page)).toHaveCount(0);
    expect(await proposals(c, user.id)).toEqual([]);
    evidence.V4_4 = { texto: await panel(page).getByTestId("v4-refusal").textContent(), propuestas: 0 };

    await setEnabled(user, false);
    await page.reload();
    await page.getByRole("tab", { name: "Adaptativo" }).click();
    await expect(page.getByRole("heading", { name: "Propuesta de ajuste" })).toBeVisible({ timeout: 60_000 });
    await expect(panel(page)).toHaveCount(0);
  } finally { await deleteQaUser(user); }
});
