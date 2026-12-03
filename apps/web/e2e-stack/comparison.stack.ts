// Comparación v3.1/v4 en el stack Supabase REAL pero DESECHABLE (Chromium → supabase-js → Auth/PostgREST →
// Postgres), con cuentas y datos SINTÉTICOS. Demuestra que la tarjeta es de solo lectura al abrirla, releer,
// actualizar la vista y cambiar de cuenta, y qué ocurre con un diario de más de 500 filas.
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { assertIsolated, createQaUser, deleteQaUser, signedClient, todayUtc, type QaUser } from "./helpers";
import type { SupabaseClient } from "@supabase/supabase-js";

const evidence: Record<string, unknown> = {};
test.describe.configure({ mode: "serial" });
test.beforeAll(() => assertIsolated());
test.afterAll(() => {
  mkdirSync("stack-evidence", { recursive: true });
  writeFileSync("stack-evidence/comparison.json", JSON.stringify({ note: "datos sintéticos; stack local desechable; sin secretos", evidence }, null, 2));
});

const day = (back: number) => {
  const d = new Date(`${todayUtc()}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - back);
  return d.toISOString().slice(0, 10);
};
const badge = (page: Page) => page.locator(".sync-status-badge");
const card = (page: Page) => page.getByTestId("v4-comparison");

const foodRow = (userId: string, date: string) => ({
  id: randomUUID(), user_id: userId, log_date: date, item_name: "comida sintética", quantity_g: 300,
  kcal: 2000, protein_g: 150, carbs_g: 200, fat_g: 60, source: "inventory",
  client_meta: {
    qty: 300, unit: "g", time: "13:00", mealType: "lunch",
    nutrientStatus: { kcal: "known_nonzero", protein: "known_nonzero", carbs: "known_nonzero", fat: "known_nonzero" },
    foodStateConfidence: "confirmed", quantityConfidence: { level: "high", declaredGrams: 300 },
  },
});

async function seedAccount(label: string, o: { weightKg: number; weights: number; dates: string[] }) {
  const user = await createQaUser(label);
  const c = await signedClient(user);
  const must = (r: { error: { message: string } | null }, what: string) => { if (r.error) throw new Error(`${what}: ${r.error.message}`); };
  must(await c.from("user_profiles").upsert({
    user_id: user.id, age: 32, sex: "male", height_cm: 178, weight_kg: o.weightKg, activity_level: "moderate", goal: "recomp",
    gym_days: [1, 3, 5], onboarding_completed: true, extra_state: { adaptiveKcalOffsetKcal: 0 },
  }, { onConflict: "user_id" }), "perfil sintético");
  must(await c.from("weight_log").upsert(Array.from({ length: o.weights }, (_, i) => ({ user_id: user.id, log_date: day(i), kg: o.weightKg })), { onConflict: "user_id,log_date" }), "pesajes sintéticos");
  must(await c.from("food_log").insert(o.dates.map((d) => foodRow(user.id, d))), "diario sintético");
  return { user, c };
}

/** Foto del servidor leída con la sesión del propio usuario: cualquier escritura la cambiaría. */
async function serverPhoto(c: SupabaseClient, userId: string): Promise<string> {
  const out: Record<string, unknown> = {};
  for (const table of ["user_profiles", "nutrition_goals", "food_log", "weight_log", "nutrition_adjustment_proposals", "nutrition_calculation_snapshots"]) {
    const r = await c.from(table).select("*").eq("user_id", userId);
    if (r.error) throw new Error(`${table}: ${r.error.message}`);
    out[table] = (r.data ?? []).map((row) => JSON.stringify(row)).sort();
  }
  return JSON.stringify(out);
}
async function foodCount(c: SupabaseClient, userId: string): Promise<number> {
  const r = await c.from("food_log").select("id", { count: "exact", head: true }).eq("user_id", userId);
  if (r.error) throw new Error(`recuento: ${r.error.message}`);
  return r.count ?? -1;
}

/** Peticiones de escritura a PostgREST. `fn_plan_state_read` es un RPC de lectura (POST). */
function trackWrites(page: Page) {
  const writes: string[] = [];
  const reads: string[] = [];
  let last = Date.now();
  page.on("request", (r) => {
    const path = r.url().split("/rest/v1/")[1];
    if (!path) return;
    if (["GET", "HEAD", "OPTIONS"].includes(r.method()) || path.startsWith("rpc/fn_plan_state_read")) { reads.push(path); return; }
    writes.push(`${r.method()} ${path.split("?")[0]}`);
    last = Date.now();
  });
  /** La sincronización propia de la app ha terminado: 4 s seguidos sin escrituras. */
  const quiet = () => expect.poll(() => Date.now() - last, { timeout: 90_000, message: "la app no deja de escribir" }).toBeGreaterThan(4_000);
  return { writes, reads, quiet };
}

async function login(page: Page, u: QaUser) {
  await page.goto("/");
  await page.getByRole("button", { name: "Iniciar sesión" }).first().click();
  await page.getByLabel("Email").fill(u.email);
  await page.getByLabel("Contraseña").fill(u.password);
  await page.getByRole("button", { name: "Entrar" }).click();
  await page.waitForURL(/\/dashboard/);
  await page.goto("/dashboard/settings");
  await expect(card(page)).toBeVisible();
  await expect(badge(page)).toHaveText("Guardado", { timeout: 60_000 });
}

async function watchLocalStorage(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { __writes: string[] };
    w.__writes = [];
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k: string, v: string) { if (k.startsWith("foodos")) w.__writes.push(k); return original.call(this, k, v); };
  });
  return () => page.evaluate(() => (window as unknown as { __writes: string[] }).__writes);
}

/** Abre, relee, oculta y vuelve a abrir; devuelve el texto de la tarjeta. */
async function exerciseCard(page: Page, c: SupabaseClient, userId: string, writes: ReturnType<typeof trackWrites>) {
  await writes.quiet();
  const photo = await serverPhoto(c, userId);
  const writesBefore = writes.writes.length;
  const readsBefore = writes.reads.length;
  const storageWrites = await watchLocalStorage(page);
  const ready = () => expect(card(page).getByTestId("v4-completeness")).not.toContainText("Todavía se está leyendo", { timeout: 30_000 });

  await card(page).getByRole("button", { name: "Calcular comparación" }).click();
  await ready();
  await card(page).getByRole("button", { name: "Volver a leer" }).click();
  await ready();
  await card(page).getByRole("button", { name: "Ocultar comparación" }).click();
  await card(page).getByRole("button", { name: "Calcular comparación" }).click();
  await ready();
  await page.waitForTimeout(5_000); // ventana de observación: una escritura diferida (la sincronización tiene antirrebote) aparecería aquí

  const result = {
    text: (await card(page).textContent()) ?? "",
    writes: writes.writes.slice(writesBefore),
    storage: await storageWrites(),
    comparisonReads: writes.reads.slice(readsBefore).filter((p) => /^(food_log|nutrition_goals)\?/.test(p)).length,
    serverUnchanged: (await serverPhoto(c, userId)) === photo,
  };
  expect(result.writes).toEqual([]);
  expect(result.storage).toEqual([]);
  expect(result.serverUnchanged).toBe(true);
  expect(result.comparisonReads).toBeGreaterThanOrEqual(2);
  return result;
}

test("V1: solo lectura al abrir, releer y cambiar de cuenta (servidor, red y almacenamiento)", async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem("foodos-ob-done", "1");
    window.localStorage.setItem("foodos-tour-done", "1");
  });
  const a = await seedAccount("v1", { weightKg: 80, weights: 29, dates: Array.from({ length: 28 }, (_, i) => day(i)) });
  const b = await seedAccount("v2", { weightKg: 62, weights: 2, dates: [day(0), day(1), day(2)] });
  try {
    const writes = trackWrites(page);
    await login(page, a.user);
    const first = await exerciseCard(page, a.c, a.user.id, writes);
    expect(first.text).toContain("Completitud del diario: acreditada");
    expect(first.text).toContain("28 de 28 días con comidas reales");

    await page.getByRole("button", { name: "Cerrar sesión" }).click();
    await expect(page.getByRole("button", { name: "Iniciar sesión" }).first()).toBeVisible({ timeout: 30_000 });
    await login(page, b.user);
    const second = await exerciseCard(page, b.c, b.user.id, writes);
    expect(second.text).toContain("3 de 28 días con comidas reales");
    expect(second.text).not.toContain("28 de 28 días con comidas reales");
    expect(second.text).toContain("V4 no decide: falta evidencia.");

    evidence.V1 = { escriturasA: first.writes.length, escriturasB: second.writes.length, almacenamientoA: first.storage.length, almacenamientoB: second.storage.length, lecturasA: first.comparisonReads, lecturasB: second.comparisonReads, servidorIntacto: first.serverUnchanged && second.serverUnchanged };
  } finally { await deleteQaUser(a.user); await deleteQaUser(b.user); }
});

test("V3: diario de 502 filas con el corte dentro del primer día de la ventana ⇒ completitud desconocida", async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem("foodos-ob-done", "1");
    window.localStorage.setItem("foodos-tour-done", "1");
  });
  const dates = [...Array.from({ length: 497 }, () => day(0)), ...Array.from({ length: 5 }, () => day(27))];
  const v = await seedAccount("v3", { weightKg: 80, weights: 29, dates });
  try {
    const sembradas = await foodCount(v.c, v.user.id);
    const writes = trackWrites(page);
    await login(page, v.user);
    await writes.quiet();
    const trasEntrar = await foodCount(v.c, v.user.id);
    const r = await exerciseCard(page, v.c, v.user.id, writes);
    expect(r.text).toContain("Completitud del diario: desconocida");
    expect(r.text).toContain("no ejecutada: la entrada no está acreditada");

    // MEDICIÓN (no es parte de la tarjeta): qué hace la sincronización de la app con las filas que no cargó.
    await page.locator('input[type="range"]').first().fill("5");
    await expect(badge(page)).toHaveText("Guardado", { timeout: 90_000 });
    await writes.quiet();
    evidence.V3 = { filasSembradas: sembradas, filasTrasEntrar: trasEntrar, filasTrasUnaEdicion: await foodCount(v.c, v.user.id), escriturasDeLaTarjeta: r.writes.length };
  } finally { await deleteQaUser(v.user); }
});
