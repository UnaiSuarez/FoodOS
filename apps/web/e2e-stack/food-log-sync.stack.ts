// Regresión del diario contra un stack Supabase REAL pero DESECHABLE (Chromium → app → Auth/PostgREST →
// Postgres), con datos SINTÉTICOS. La lectura de la app carga como mucho 500 filas del diario: sincronizar no
// puede borrar las que no cargó, y borrar una a propósito tiene que seguir funcionando.
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { assertIsolated, createQaUser, deleteQaUser, signedClient, todayUtc, type QaUser } from "./helpers";
import type { SupabaseClient } from "@supabase/supabase-js";

const evidence: Record<string, unknown> = {};
test.beforeAll(() => assertIsolated());
test.afterAll(() => {
  mkdirSync("stack-evidence", { recursive: true });
  writeFileSync(`stack-evidence/food-log-sync-${process.pid}.json`, JSON.stringify({ note: "datos sintéticos; stack local desechable; sin secretos", evidence }, null, 2));
});

const TARGET = "entrada sintética a borrar";
const day = (back: number) => {
  const d = new Date(`${todayUtc()}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - back);
  return d.toISOString().slice(0, 10);
};
const badge = (page: Page) => page.locator(".sync-status-badge");

/** 502 filas con id conocido: la de hoy que se borrará, 496 repartidas en los 50 días siguientes y 5 en la fecha
    del corte (de ellas entran 3 en las 500 cargadas y quedan 2 fuera). */
function rows(userId: string) {
  const dates = [day(0), ...Array.from({ length: 496 }, (_, i) => day(1 + (i % 50))), ...Array.from({ length: 5 }, () => day(60))];
  return dates.map((log_date, i) => ({
    id: randomUUID(), user_id: userId, log_date, item_name: i === 0 ? TARGET : `fila sintética ${i}`, quantity_g: null,
    kcal: 100, protein_g: 5, carbs_g: 10, fat_g: 2, source: "manual", client_meta: { time: "13:00", mealType: "lunch" },
  }));
}

async function serverIds(c: SupabaseClient, userId: string): Promise<string[]> {
  const r = await c.from("food_log").select("id").eq("user_id", userId).limit(1000);
  if (r.error) throw new Error(`lectura del diario: ${r.error.message}`);
  return (r.data ?? []).map((x) => String(x.id)).sort();
}

/** Espera a que la app termine de sincronizar: insignia «Guardado» y 4 s seguidos sin escrituras a PostgREST. */
function tracker(page: Page) {
  const writes: string[] = [];
  let last = Date.now();
  page.on("request", (r) => {
    const path = r.url().split("/rest/v1/")[1];
    if (!path || ["GET", "HEAD", "OPTIONS"].includes(r.method()) || path.startsWith("rpc/fn_plan_state_read")) return;
    writes.push(`${r.method()} ${path.split("?")[0]}`);
    last = Date.now();
  });
  const synced = async () => {
    await expect(badge(page)).toHaveText("Guardado", { timeout: 90_000 });
    await expect.poll(() => Date.now() - last, { timeout: 90_000, message: "la app no deja de escribir" }).toBeGreaterThan(4_000);
  };
  return { writes, synced };
}

async function scenario(page: Page, label: string) {
  const user: QaUser = await createQaUser(label);
  const c = await signedClient(user);
  const profile = await c.from("user_profiles").upsert({
    user_id: user.id, age: 32, sex: "male", height_cm: 178, weight_kg: 80, activity_level: "moderate", goal: "fat_loss",
    gym_days: [1, 3, 5], onboarding_completed: true, extra_state: { adaptiveKcalOffsetKcal: 0 },
  }, { onConflict: "user_id" });
  if (profile.error) throw new Error(`perfil sintético: ${profile.error.message}`);
  const seeded = rows(user.id);
  const insert = await c.from("food_log").insert(seeded);
  if (insert.error) throw new Error(`diario sintético: ${insert.error.message}`);
  const all = seeded.map((r) => r.id).sort();
  expect(await serverIds(c, user.id)).toEqual(all);

  const sync = tracker(page);
  await page.addInitScript(() => {
    window.localStorage.setItem("foodos-ob-done", "1");
    window.localStorage.setItem("foodos-tour-done", "1");
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Iniciar sesión" }).first().click();
  await page.getByLabel("Email").fill(user.email);
  await page.getByLabel("Contraseña").fill(user.password);
  await page.getByRole("button", { name: "Entrar" }).click();
  await page.waitForURL(/\/dashboard/);
  await page.goto("/dashboard/settings");
  await expect(page.locator('input[type="range"]').first()).toBeVisible();
  await sync.synced();
  const trasEntrar = await serverIds(c, user.id);

  // Un ajuste ajeno al diario dispara una sincronización completa.
  const before = sync.writes.filter((w) => w === "POST food_log").length;
  await page.locator('input[type="range"]').first().fill("5");
  await expect.poll(() => sync.writes.filter((w) => w === "POST food_log").length, { timeout: 60_000, message: "no hubo sincronización del diario" }).toBeGreaterThan(before);
  await sync.synced();
  return { user, c, all, sync, trasEntrar, trasAjuste: await serverIds(c, user.id) };
}

test("D1: sincronizar un ajuste ajeno al diario conserva las 502 entradas", async ({ page }) => {
  const s = await scenario(page, "g1");
  try {
    evidence.D1 = { sembradas: s.all.length, trasEntrar: s.trasEntrar.length, trasAjuste: s.trasAjuste.length };
    console.log(`D1 ${JSON.stringify(evidence.D1)}`);
    expect(s.trasEntrar).toEqual(s.all);
    expect(s.trasAjuste).toEqual(s.all);
    expect(s.sync.writes.filter((w) => w === "DELETE food_log")).toEqual([]);
  } finally { await deleteQaUser(s.user); }
});

test("D2: borrar una entrada desde el diario deja exactamente las otras 501 y no vuelve al recargar", async ({ page }) => {
  const s = await scenario(page, "g2");
  try {
    const target = await s.c.from("food_log").select("id").eq("user_id", s.user.id).eq("item_name", TARGET).single();
    if (target.error) throw new Error(`entrada a borrar: ${target.error.message}`);
    const expected = s.all.filter((id) => id !== target.data.id);

    await page.goto("/dashboard/diary");
    await waitDiary(page, s);
    await page.getByRole("button", { name: `Borrar ${TARGET}` }).click();
    await expect(page.getByRole("button", { name: `Borrar ${TARGET}` })).toHaveCount(0);
    await expect.poll(async () => (await serverIds(s.c, s.user.id)).includes(String(target.data.id)), { timeout: 60_000, message: "el borrado no llegó al servidor" }).toBe(false);
    await s.sync.synced();
    const trasBorrar = await serverIds(s.c, s.user.id);

    await page.reload();
    await s.sync.synced();
    await expect(page.getByRole("button", { name: /^Borrar fila sintética/ }).first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("button", { name: `Borrar ${TARGET}` })).toHaveCount(0);
    const trasRecargar = await serverIds(s.c, s.user.id);

    evidence.D2 = { sembradas: s.all.length, trasAjuste: s.trasAjuste.length, trasBorrar: trasBorrar.length, trasRecargar: trasRecargar.length };
    console.log(`D2 ${JSON.stringify(evidence.D2)}`);
    expect(trasBorrar).toEqual(expected);
    expect(trasRecargar).toEqual(expected);
  } finally { await deleteQaUser(s.user); }
});

/** Borra la entrada objetivo desde el diario y espera a que el servidor lo haya aplicado. Devuelve su fila previa. */
async function deleteFromDiary(page: Page, s: Awaited<ReturnType<typeof scenario>>) {
  const row = await s.c.from("food_log").select("*").eq("user_id", s.user.id).eq("item_name", TARGET).single();
  if (row.error) throw new Error(`entrada a borrar: ${row.error.message}`);
  await page.goto("/dashboard/diary");
  await waitDiary(page, s);
  await page.getByRole("button", { name: `Borrar ${TARGET}` }).click();
  await expect(page.getByRole("button", { name: `Borrar ${TARGET}` })).toHaveCount(0);
  return row.data as Record<string, unknown> & { id: string };
}

test("D3: A borra y sincroniza, B restaura el mismo id y A guarda un ajuste antes de enterarse: la entrada sigue", async ({ page }) => {
  // A no recibe actualizaciones en tiempo real: el socket se queda en el navegador y nunca llega al servidor.
  await page.routeWebSocket(/\/realtime\/v1\//, () => {});
  // Cambiar de vista vuelve a montar la app y relee el servidor, así que A borra y guarda SIN salir de Ajustes:
  // la cuenta es «admin» en este servidor desechable y usa «Limpiar registro del día actual» (la única entrada
  // de hoy es la objetivo).
  const s = await scenario(page, "g3");
  try {
    const row = await s.c.from("food_log").select("*").eq("user_id", s.user.id).eq("item_name", TARGET).single();
    if (row.error) throw new Error(`entrada a borrar: ${row.error.message}`);
    let diaryReads = 0;
    page.on("request", (r) => { if (r.method() === "GET" && r.url().includes("/rest/v1/food_log?") && r.url().includes("client_meta")) diaryReads++; });

    await page.getByRole("button", { name: /Limpiar registro del día actual/ }).click();
    await page.getByRole("button", { name: "Limpiar registro", exact: true }).click();
    await expect.poll(async () => (await serverIds(s.c, s.user.id)).includes(String(row.data.id)), { timeout: 60_000, message: "el borrado no llegó al servidor" }).toBe(false);
    await s.sync.synced();
    expect(await serverIds(s.c, s.user.id)).toEqual(s.all.filter((id) => id !== row.data.id));

    const restored = await s.c.from("food_log").insert(row.data); // «dispositivo B»: misma cuenta, mismo id
    if (restored.error) throw new Error(`restaurar: ${restored.error.message}`);
    expect(await serverIds(s.c, s.user.id)).toEqual(s.all);

    const from = s.sync.writes.length;
    await page.locator('input[type="range"]').first().fill("6");
    await expect.poll(() => s.sync.writes.slice(from).filter((w) => w === "POST food_log").length, { timeout: 60_000, message: "A no sincronizó el diario" }).toBeGreaterThan(0);
    await s.sync.synced();
    const after = await serverIds(s.c, s.user.id);
    evidence.D3 = { sembradas: s.all.length, trasBorrarYRestaurar: s.all.length, trasAjusteDeA: after.length, borradosDeATrasRestaurar: s.sync.writes.slice(from).filter((w) => w === "DELETE food_log").length, lecturasDelDiarioDeA: diaryReads };
    console.log(`D3 ${JSON.stringify(evidence.D3)}`);
    expect(diaryReads, "A releyó el diario: la prueba no sería válida").toBe(0);
    expect(after).toEqual(s.all);
  } finally { await deleteQaUser(s.user); }
});
test("D4: si el borrado falla se conserva y se reintenta tras recargar", async ({ page }) => {
  const s = await scenario(page, "g4");
  try {
    let aborted = 0;
    const isDelete = "**/rest/v1/food_log?*";
    await page.route(isDelete, (route) => {
      if (route.request().method() !== "DELETE") return route.continue();
      aborted++;
      return route.abort("failed");
    });
    const row = await deleteFromDiary(page, s);
    await expect.poll(() => aborted, { timeout: 60_000, message: "no se intentó el borrado" }).toBeGreaterThan(0);
    const conFallo = await serverIds(s.c, s.user.id);
    expect(conFallo).toEqual(s.all);
    await page.unroute(isDelete);
    await page.reload();
    const expected = s.all.filter((id) => id !== row.id);
    await expect.poll(async () => (await serverIds(s.c, s.user.id)).length, { timeout: 90_000, message: "el borrado pendiente no se reintentó" }).toBe(501);
    await s.sync.synced();
    await expect(page.getByRole("button", { name: `Borrar ${TARGET}` })).toHaveCount(0);
    const after = await serverIds(s.c, s.user.id);
    evidence.D4 = { intentosFallidos: aborted, conFallo: conFallo.length, trasRecargar: after.length };
    console.log(`D4 ${JSON.stringify(evidence.D4)}`);
    expect(after).toEqual(expected);
  } finally { await deleteQaUser(s.user); }
});

/** Tras navegar (recarga completa) la app vuelve a hidratar: se espera antes de tocar nada. */
async function waitDiary(page: Page, s: Awaited<ReturnType<typeof scenario>>) {
  await expect(page.getByRole("button", { name: `Borrar ${TARGET}` })).toBeVisible({ timeout: 60_000 });
  await s.sync.synced();
}
