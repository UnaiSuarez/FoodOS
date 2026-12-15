// Recorrido REAL de navegador: Chromium → app (supabase-js con la clave pública) → Auth/PostgREST → Postgres.
// El «dispositivo B» es la aplicación en el navegador con una sesión real; el «dispositivo A» es otra sesión de
// la MISMA cuenta (cliente supabase-js en Node) que acepta el ajuste. Fallos de red/respuesta se inyectan en el
// NAVEGADOR con page.route (red real del navegador), no con dobles del cliente.
//
// Límites declarados: el cambio de cuenta A→B dentro de una misma pestaña no se maneja desde la interfaz (la
// pantalla de acceso recarga la página); se cubre el logout con la lectura en vuelo y A→B en las pruebas del
// proveedor (plan-state-provider.test.tsx).
import { test, expect, type Page, type Request, type Route } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import {
  acceptArgs, assertIsolated, createQaUser, deleteQaUser, propose, serverGoal, serverOffset, signedClient, todayUtc, type QaUser,
} from "./helpers";
import { PLAN_PROTOCOL_CLIENT_INFO } from "../src/lib/supabase";
import { PLAN_RECONCILE_MAX_REPUSH } from "../src/lib/plan-state";
import type { SupabaseClient } from "@supabase/supabase-js";

const evidence: Record<string, unknown> = {};
const idsEvidence: unknown[] = [];
test.describe.configure({ mode: "serial" });
test.beforeAll(() => assertIsolated());
test.afterAll(() => {
  mkdirSync("stack-evidence", { recursive: true });
  const pass = process.env.STACK_PASS ?? "";
  writeFileSync(`stack-evidence/browser${pass}.json`, JSON.stringify({ note: "datos sintéticos; stack local desechable; sin secretos", evidence }, null, 2));
  writeFileSync(`stack-evidence/a3-ids${pass}-${process.pid}.json`, JSON.stringify({ note: "A1-A3: IDs y ajuste en dispositivo y base antes y después de recargar", idsEvidence }, null, 2));
});

const READBACK = "**/rest/v1/rpc/fn_plan_state_read";
const isGoalReadback = (req: Request): boolean => {
  try { return (req.postDataJSON() as { p_goal_date?: string | null } | null)?.p_goal_date != null; } catch { return false; }
};
const badge = (page: Page) => page.locator(".sync-status-badge");

async function uiLogin(page: Page, u: QaUser) {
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
}
/** Estado local de la sesión: con cuenta vive en el envelope por usuario (`foodos-user-state-v2-<id>`), sin cuenta en la clave local. */
const localState = (page: Page) => page.evaluate(() => {
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i) ?? "";
    if (k.startsWith("foodos-user-state-v2-")) {
      try { return ((JSON.parse(localStorage.getItem(k) ?? "{}") as { state?: Record<string, any> }).state ?? {}) as Record<string, any>; } catch { /* envelope ilegible */ }
    }
  }
  return JSON.parse(localStorage.getItem("foodos-appweb-state-v1") ?? "{}") as Record<string, any>;
});
const setting = (s: Record<string, any>) => s.settings?.expiryWarnDays as number | undefined;
/** Edición legítima y mínima del usuario que dispara una sincronización completa (mutate → pushState). */
let bumpN = 0;
async function bump(page: Page): Promise<number> {
  const v = [4, 5, 6, 7, 2, 1][bumpN++ % 6];
  await page.locator('input[type="range"]').first().fill(String(v));
  return v;
}

/** Cuenta QA + perfil sintético + sesión en el navegador + espera a que el servidor tenga el objetivo de hoy. */
async function bootDevice(page: Page, label: string) {
  const failedRest: string[] = [];
  page.on("response", (res) => { if (res.url().includes("/rest/v1/") && res.status() >= 400) failedRest.push(`${res.request().method()} ${res.url().split("/rest/v1/")[1]?.split("?")[0]} ${res.status()}`); });
  const user = await createQaUser(label);
  // Estado de partida sintético sembrado con la sesión DEL USUARIO (clave pública): perfil físico completo y un
  // pesaje del diario. Así la app arranca con perfil (sin pasar por el onboarding) y hay datos legítimos con los
  // que detectar efectos secundarios.
  const seed = await signedClient(user);
  const p = await seed.from("user_profiles").upsert({
    user_id: user.id, age: 32, sex: "male", height_cm: 178, weight_kg: 80, activity_level: "moderate", goal: "fat_loss",
    gym_days: [1, 3, 5], onboarding_completed: true, extra_state: { adaptiveKcalOffsetKcal: 0 },
  }, { onConflict: "user_id" });
  if (p.error) throw new Error(`perfil sintético: ${p.error.message}`);
  const wl = await seed.from("weight_log").upsert({ user_id: user.id, log_date: "2026-10-01", kg: 80.0 }, { onConflict: "user_id,log_date" });
  if (wl.error) throw new Error(`pesaje sintético: ${wl.error.message}`);
  await uiLogin(page, user);
  await gotoSettings(page);
  await expect(badge(page)).toHaveText("Guardado", { timeout: 60_000 }); // hidratación terminada
  await bump(page); // edición mínima: dispara la sincronización completa, que registra y envía el objetivo de hoy
  const a = await signedClient(user); // sesión independiente de la misma cuenta = dispositivo A
  try {
    await expect.poll(async () => (await serverGoal(a, user.id)) !== null, { timeout: 60_000, message: "el servidor no recibió el objetivo de hoy" }).toBe(true);
  } catch (e) {
    // Diagnóstico (sin secretos): qué hay en el servidor y en el cliente cuando el objetivo no llega.
    const prof = await a.from("user_profiles").select("weight_kg, goal, extra_state").eq("user_id", user.id).maybeSingle();
    const goals = await a.from("nutrition_goals").select("goal_date, kcal_target, basis_offset_kcal").eq("user_id", user.id);
    const conf = await a.from("nutrition_sync_conflicts").select("kind, subject").eq("user_id", user.id);
    const ls = await localState(page);
    throw new Error(`${(e as Error).message}\nDIAGNÓSTICO ${JSON.stringify({
      perfilServidor: prof.data ?? prof.error?.message, objetivosServidor: goals.data ?? goals.error?.message, conflictos: conf.data,
      insignia: await badge(page).textContent(), perfilLocal: !!ls.profile, offsetLocal: ls.profile?.adaptiveKcalOffsetKcal,
      libroLocal: Object.keys(ls.nutritionGoalsHistory ?? {}), nutricionLocal: ls.nutrition, respuestasNoOk: failedRest.slice(0, 12),
    })}`);
  }
  await expect(badge(page)).toHaveText("Guardado", { timeout: 60_000 });
  const goal = (await serverGoal(a, user.id))!;
  return { user, a, goal, weightRows: async () => ((await a.from("weight_log").select("log_date, kg").eq("user_id", user.id)).data ?? []) };
}
/** Dos artículos sintéticos, insertados tras la primera hidratación (que crea los almacenes) y cargados al recargar. */
async function seedInventory(page: Page, c: SupabaseClient, userId: string): Promise<void> {
  const store = await c.from("almacenes").select("id").eq("owner_id", userId).limit(1);
  if (!store.data?.[0]) throw new Error(`no hay almacén sintético: ${store.error?.message}`);
  const inserted = await c.from("inventory_items").insert(["arroz", "pollo"].map((name) => ({
    id: randomUUID(), owner_id: userId, almacen_id: store.data![0].id, name: `${name} sintético`, quantity: 500, unit: "g",
  })));
  if (inserted.error) throw new Error(`inventario sintético: ${inserted.error.message}`);
  await page.reload();
  await expect.poll(async () => ((await localState(page)).inventory ?? []).length, { timeout: 60_000 }).toBe(2);
  await expect(badge(page)).toHaveText("Guardado", { timeout: 60_000 });
}

const short = (ids: string[]) => ids.map((id) => id.slice(0, 8)).sort();
/** Foto a la vez del dispositivo (envelope y pantalla) y de la base (sesión del propio usuario). */
async function snapshotBoth(page: Page, c: SupabaseClient, userId: string) {
  const device = await page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.startsWith("foodos-user-state-v2-"));
    const raw = JSON.parse(localStorage.getItem(key ?? "foodos-appweb-state-v1") ?? "{}") as Record<string, any>;
    const s = (key ? raw.state : raw) ?? {};
    return {
      source: key ? "envelope" : "local", pending: raw.pending?.revision ?? null,
      setting: s.settings?.expiryWarnDays as number | undefined, offset: s.profile?.adaptiveKcalOffsetKcal as number | undefined,
      inventory: ((s.inventory ?? []) as Array<{ id: string }>).map((i) => i.id),
    };
  });
  const [inv, goals] = await Promise.all([
    c.from("inventory_items").select("id").eq("owner_id", userId),
    c.from("nutrition_goals").select("goal_date").eq("user_id", userId),
  ]);
  if (inv.error || goals.error) throw new Error(`foto de la base: ${inv.error?.message ?? goals.error?.message}`);
  return {
    badge: await badge(page).textContent(),
    screen: Number(await page.locator('input[type="range"]').first().inputValue()),
    device: { ...device, inventory: short(device.inventory) },
    server: {
      setting: (await serverSetting(c, userId)) as number | undefined, offset: await serverOffset(c, userId),
      inventory: short(inv.data.map((r) => r.id as string)), goalDates: goals.data.map((r) => r.goal_date as string).sort(),
    },
  };
}

async function serverSetting(c: SupabaseClient, userId: string): Promise<unknown> {
  const r = await c.from("user_profiles").select("extra_state").eq("user_id", userId).maybeSingle();
  return ((r.data?.extra_state as Record<string, any> | null)?.settings as Record<string, unknown> | undefined)?.expiryWarnDays;
}
async function acceptOnA(a: SupabaseClient, user: QaUser, fromKcal: number, delta = -100) {
  const id = await propose(a, user.id, fromKcal, fromKcal + delta);
  const r = await a.rpc("fn_accept_nutrition_adjustment", acceptArgs(id, { offset: delta, kcal: fromKcal + delta }));
  expect(r.error, r.error?.message).toBeNull();
}
async function gotoSettings(page: Page) {
  await page.goto("/dashboard/settings");
  await expect(page.locator('input[type="range"]').first()).toBeVisible();
}

test("§3 navegador: X-Client-Info llega a PostgREST, CORS permite las peticiones y el servidor ve nivel 1", async ({ page }) => {
  const user = await createQaUser("p");
  try {
    const seen: Array<{ info: string | undefined; status: number; acao: string | undefined; level: unknown }> = [];
    const consoleErrors: string[] = [];
    page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
    page.on("response", async (res) => {
      if (!res.url().includes("/rest/v1/rpc/fn_plan_state_read")) return;
      let level: unknown = null;
      try { level = ((await res.json()) as { clientProtocolLevel?: number }).clientProtocolLevel; } catch { /* sin cuerpo */ }
      seen.push({ info: res.request().headers()["x-client-info"], status: res.status(), acao: res.headers()["access-control-allow-origin"], level });
    });
    await uiLogin(page, user);
    await page.goto("/dashboard/settings");
    await page.getByRole("button", { name: "Cargar datos demo" }).click(); // perfil sintético → push completo → lectura autoritativa
    await expect.poll(() => seen.length, { timeout: 60_000 }).toBeGreaterThan(0);
    evidence.protocolo_navegador = { llamadas: seen.length, ejemplo: seen[0], erroresConsola: consoleErrors.filter((e) => /CORS|cross-origin/i.test(e)).length };
    for (const s of seen) {
      expect(s.info).toBe(PLAN_PROTOCOL_CLIENT_INFO);
      expect(s.status).toBe(200);
      expect(s.acao).toBeTruthy();
      expect(s.level).toBe(1);
    }
    expect(consoleErrors.filter((e) => /CORS|cross-origin/i.test(e))).toEqual([]);
  } finally { await deleteQaUser(user); }
});

for (const run of [1, 2, 3]) // tres repeticiones: una ejecución anterior mostró una lectura local transitoria que no se ha podido explicar
test(`A${run}: dos dispositivos, B desconectado con el estado anterior → offset, calibración y objetivo protegido no retroceden; edición legítima y diario/inventario intactos`, async ({ page, context }) => {
  const { user, a, goal, weightRows } = await bootDevice(page, `a${run}`);
  const weightsBefore = await weightRows();
  try {
    await gotoSettings(page);
    await seedInventory(page, a, user.id);
    const before = await localState(page);
    const invBefore = (before.inventory ?? []).length;
    await context.setOffline(true);
    const edited = await bump(page); // edición legítima de B, sin red
    await expect.poll(async () => setting(await localState(page))).toBe(edited);
    await acceptOnA(a, user, goal.kcal_target); // A acepta el ajuste mientras B está desconectado
    await context.setOffline(false);
    // Serie temporal desde el instante de la reconexión: ¿se ve alguna vez la edición revertida, o el offset antiguo?
    const timeline: string[] = [];
    const sample = async () => {
      const ls = await localState(page);
      timeline.push(`local[ajuste=${setting(ls)} offset=${ls.profile?.adaptiveKcalOffsetKcal}] servidor[ajuste=${await serverSetting(a, user.id)} offset=${await serverOffset(a, user.id)}]`);
    };
    const t0 = Date.now();
    while (Date.now() - t0 < 90_000) {
      await sample();
      const last = timeline[timeline.length - 1];
      if (last === `local[ajuste=${edited} offset=-100] servidor[ajuste=${edited} offset=-100]`) break;
      await page.waitForTimeout(150);
    }
    const serie = Array.from(new Set(timeline));
    evidence[`A${run}_serie`] = serie;
    await expect(badge(page)).toHaveText("Guardado", { timeout: 90_000 });
    expect(serie[serie.length - 1], `la edición sin red no convergió; serie: ${serie.join(" | ")}`).toBe(`local[ajuste=${edited} offset=-100] servidor[ajuste=${edited} offset=-100]`);

    const srvGoal = await serverGoal(a, user.id);
    const off = await serverOffset(a, user.id);
    const local = await localState(page);
    evidence[`A${run}`] = {
      antes: { offset: 0, objetivoKcal: goal.kcal_target },
      despues: { offsetServidor: off, objetivoServidor: srvGoal, offsetLocalB: local.profile?.adaptiveKcalOffsetKcal, objetivoLocalB: local.nutritionGoalsHistory?.[todayUtc()]?.kcal, ajusteEditado: setting(local), inventario: (local.inventory ?? []).length - invBefore },
    };
    expect(off).toBe(-100);
    expect(srvGoal?.kcal_target).toBe(goal.kcal_target - 100);
    expect(srvGoal?.basis_offset_kcal).toBe(-100);
    expect(srvGoal?.source_snapshot_id).not.toBeNull();
    expect(local.nutritionGoalsHistory?.[todayUtc()]?.kcal).toBe(goal.kcal_target - 100);
    // efectos secundarios: el diario (pesajes) y las columnas del perfil no cambian por la reconciliación
    expect(await weightRows()).toEqual(weightsBefore);
    const prof = await a.from("user_profiles").select("weight_kg, goal, age").eq("user_id", user.id).single();
    expect({ w: Number(prof.data?.weight_kg), g: prof.data?.goal, age: prof.data?.age }).toEqual({ w: 80, g: "fat_loss", age: 32 });
    expect((local.inventory ?? []).length).toBe(invBefore);
    const beforeReload = await snapshotBoth(page, a, user.id);
    await page.reload(); // tras recargar sigue igual (el servidor es la fuente)
    await expect.poll(async () => ((await localState(page)).profile?.adaptiveKcalOffsetKcal), { timeout: 60_000 }).toBe(-100);
    await expect(page.locator('input[type="range"]').first()).toBeVisible();
    // La lectura que antes se afirmaba directamente. Se registra y se sigue observando hasta que la sincronización
    // termine, para distinguir una lectura adelantada de un retroceso real del dato o de una fila duplicada.
    const after = [await snapshotBoth(page, a, user.id)];
    const reloadedAt = Date.now();
    let stableSince = Date.now();
    while (Date.now() - reloadedAt < 60_000) {
      await page.waitForTimeout(250);
      const next = await snapshotBoth(page, a, user.id);
      if (JSON.stringify(next) !== JSON.stringify(after[after.length - 1])) { after.push(next); stableSince = Date.now(); }
      if (next.badge === "Guardado" && next.device.pending === null && Date.now() - stableSince > 4_000 && Date.now() - reloadedAt > 8_000) break;
    }
    const last = after[after.length - 1];
    idsEvidence.push({
      run: `A${run}`, edited, antesDeRecargar: beforeReload, trasRecargar: after,
      lecturaTempranaDesfasada: after[0].device.setting !== edited,
    });
    // Ninguna foto puede mostrar la base retrocedida ni filas de inventario de más o de menos.
    for (const s of [beforeReload, ...after]) {
      expect(s.server.setting).toBe(edited);
      expect(s.server.inventory).toEqual(beforeReload.server.inventory);
      expect(new Set(s.server.goalDates).size).toBe(s.server.goalDates.length);
    }
    expect(beforeReload.server.inventory).toHaveLength(2);
    expect(beforeReload.device.inventory).toEqual(beforeReload.server.inventory);
    expect(last.device.inventory).toEqual(beforeReload.server.inventory);
    // Tras recargar la sincronización DEBE terminar: «Guardado» y sin cambios pendientes en el dispositivo.
    expect({ badge: last.badge, pending: last.device.pending }, "tras recargar no llegó a «Guardado» o quedaron cambios pendientes").toEqual({ badge: "Guardado", pending: null });
    expect({ device: last.device.setting, screen: last.screen, server: last.server.setting }).toEqual({ device: edited, screen: edited, server: edited });
  } finally { await deleteQaUser(user); }
});

test("B: edición legítima mientras la lectura de la sincronización está en vuelo → se conserva y solo cambia lo que corresponde", async ({ page }) => {
  const { user, a, goal } = await bootDevice(page, "b1");
  try {
    await gotoSettings(page);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let held = 0;
    await page.route(READBACK, async (route: Route) => {
      if (!isGoalReadback(route.request())) return route.continue();
      held++; await gate; return route.continue();
    });
    await acceptOnA(a, user, goal.kcal_target); // el servidor ya tiene el ajuste; B aún no lo sabe
    await bump(page); // 1.ª edición → push → lectura retenida
    await expect.poll(() => held, { timeout: 60_000 }).toBeGreaterThan(0);
    const second = await bump(page); // 2.ª edición con la lectura en vuelo
    release();
    await expect(badge(page)).toHaveText("Guardado", { timeout: 90_000 });
    await expect.poll(async () => ((await localState(page)).profile?.adaptiveKcalOffsetKcal), { timeout: 60_000 }).toBe(-100);
    const local = await localState(page);
    evidence.B = { ajusteEsperado: second, ajusteLocal: setting(local), offsetLocal: local.profile?.adaptiveKcalOffsetKcal, objetivoServidor: await serverGoal(a, user.id) };
    expect(setting(local)).toBe(second);
    expect(await serverOffset(a, user.id)).toBe(-100);
    expect((await serverGoal(a, user.id))?.kcal_target).toBe(goal.kcal_target - 100);
  } finally { await deleteQaUser(user); }
});

test("D: falla la lectura posterior → la recuperación persiste, sobrevive a recargar y solo se retira al confirmar", async ({ page }) => {
  const { user, a } = await bootDevice(page, "d1");
  try {
    await gotoSettings(page);
    const markKey = `foodos-plan-recheck-v1-${user.id}`;
    let failing = true; let aborted = 0;
    await page.route(READBACK, (route) => {
      if (failing && isGoalReadback(route.request())) { aborted++; return route.abort("failed"); }
      return route.continue();
    });
    await bump(page);
    await expect.poll(() => page.evaluate((k) => localStorage.getItem(k) !== null, markKey), { timeout: 60_000 }).toBe(true);
    await expect(badge(page)).not.toHaveText("Guardado");
    await page.reload(); // la marca durable sobrevive a recargar
    expect(await page.evaluate((k) => localStorage.getItem(k) !== null, markKey)).toBe(true);
    failing = false; // el servidor vuelve a responder
    await expect.poll(() => page.evaluate((k) => localStorage.getItem(k), markKey), { timeout: 120_000 }).toBeNull();
    await expect(badge(page)).toHaveText("Guardado", { timeout: 60_000 });
    evidence.D = { lecturasAbortadas: aborted, marcaTrasRecarga: true, retiradaAlConfirmar: true, offsetServidor: await serverOffset(a, user.id) };
  } finally { await deleteQaUser(user); }
});

test("E: respuesta VÁLIDA que no se puede reconciliar → no «guardado», presupuesto acotado, marca durable y sin más peticiones al agotarlo", async ({ page }) => {
  await page.clock.install(); // reloj controlable: los reintentos de 5/15/45/120/300 s no se esperan en tiempo real
  const { user } = await bootDevice(page, "e1");
  try {
    await gotoSettings(page);
    const markKey = `foodos-plan-recheck-v1-${user.id}`;
    // `reads` cuenta las peticiones de relectura del plan (fn_plan_state_read con fecha) en cuanto el navegador las emite;
    // `inFlight` cuántas de ellas aún no han recibido respuesta. Solo se observa esta ruta: no la red en general.
    let reads = 0;
    let inFlight = 0;
    await page.route(READBACK, async (route) => {
      if (!isGoalReadback(route.request())) return route.continue();
      reads++; inFlight++;
      try {
        const res = await route.fetch();
        const body = (await res.json()) as Record<string, unknown>;
        return await route.fulfill({ response: res, json: { ...body, goal: null } }); // válida, pero el objetivo de hoy «no existe»
      } finally { inFlight--; }
    });
    await bump(page);
    // Origen de las lecturas (verificado con el servidor simulado del proveedor, plan-state-provider.test.tsx): la
    // respuesta es VÁLIDA pero «el objetivo de hoy no existe» (server_row_missing) → handlePlanReadback REESCRIBE el
    // objetivo (mutate → nuevo push → nueva lectura) hasta PLAN_RECONCILE_MAX_REPUSH veces, y además la relectura
    // pendiente hace sus 5 reintentos (5/15/45/120/300 s). Total legítimo = (1 + MAX_REPUSH) lecturas tras escribir
    // + 5 reintentos = 8. Las dos primeras clases ocurren en tiempo real (debounce de push); los reintentos se arman
    // SOLO cuando llega la respuesta anterior, y cada respuesta tarda tiempo REAL aunque el reloj sea virtual.
    //
    // «Agotado» es un hecho observable, no un número de iteraciones: la capa de datos emite el estado de error
    // (insignia «Error al sincronizar») justo cuando el 5.º reintento ha recibido su respuesta y no arma más. Se
    // avanza el reloj hasta ese momento; ahí ya no queda ninguna lectura en vuelo ni temporizador de este ciclo.
    // (El criterio anterior — N pasos de 30 s virtuales y comparar — medía antes de que llegase la última
    // respuesta: 7 lecturas «al agotar» cuando faltaba la 8.ª legítima, no una lectura indebida.)
    await expect.poll(async () => {
      await page.clock.runFor(30_000);
      return ((await badge(page).textContent()) ?? "").trim();
    }, { timeout: 120_000, intervals: [50], message: "el presupuesto de relectura no llegó a agotarse" }).toBe("Error al sincronizar");
    expect(await page.evaluate((k) => localStorage.getItem(k) !== null, markKey)).toBe(true);
    const readsAtExhaustion = reads;
    const maxLegit = 1 + PLAN_RECONCILE_MAX_REPUSH + 5; // tras escribir + reescrituras acotadas + reintentos acotados
    expect(readsAtExhaustion).toBeLessThanOrEqual(maxLegit);
    // Un temporizador huérfano o un reintento indebido dispararía aquí (600 s virtuales = el doble del mayor retardo).
    for (let i = 0; i < 20; i++) await page.clock.runFor(30_000);
    // Sin `networkidle` (esperaba a TODA la red —realtime, otras peticiones— y no mide lo que importa): se sincroniza con el
    // navegador con una ida y vuelta (CDP entrega los eventos en orden, así que cualquier relectura emitida antes ya ha pasado
    // por la ruta y está contada) y se espera, con una condición observable, a que ninguna relectura siga en vuelo.
    await page.evaluate(() => 0);
    await expect.poll(() => inFlight, { message: "una relectura del plan sigue en vuelo tras agotar el presupuesto" }).toBe(0);
    evidence.E = { lecturasAlAgotar: readsAtExhaustion, lecturasTrasAgotar: reads, enVueloTrasAvanzar: inFlight, maximoLegitimo: maxLegit, estado: await badge(page).textContent(), marcaDurable: true };
    expect(reads).toBe(readsAtExhaustion); // sin más peticiones al agotarse el presupuesto
    expect((await badge(page).textContent())?.trim()).toBe("Error al sincronizar");
    expect(await page.evaluate((k) => localStorage.getItem(k) !== null, markKey)).toBe(true);
  } finally { await deleteQaUser(user); }
});

test("F: logout con la lectura de A en vuelo → nada de A se aplica después; una cuenta distinta no hereda estado ni recuperación", async ({ page, browser }) => {
  const { user, a, goal } = await bootDevice(page, "f1");
  const other = await createQaUser("f2");
  try {
    await gotoSettings(page);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let held = 0;
    await page.route(READBACK, async (route) => {
      if (!isGoalReadback(route.request())) return route.continue();
      held++; await gate; return route.continue();
    });
    await acceptOnA(a, user, goal.kcal_target);
    await bump(page);
    await expect.poll(() => held, { timeout: 60_000 }).toBeGreaterThan(0);
    await page.getByRole("button", { name: "Cerrar sesión" }).click();
    // La mutación sigue «sin confirmar» (su confirmación espera a la lectura retenida): la app ofrece esperar, cancelar o salir.
    // Se elige salir descartando la copia local; en el servidor la escritura ya estaba confirmada.
    await page.getByRole("button", { name: "Salir y descartar esos cambios" }).click({ timeout: 15_000 });
    // El cierre de sesión espera a que la operación en vuelo termine (la lectura retenida): sigue «sincronizando».
    await page.waitForTimeout(2_000);
    release(); // la respuesta de A llega MIENTRAS se cierra la sesión
    await page.waitForTimeout(6_000); // margen para que cualquier efecto tardío de A se manifestase
    const after = await localState(page);
    evidence.F_logout = { offsetLocalTrasLogout: after.profile?.adaptiveKcalOffsetKcal ?? null };
    expect(after.profile?.adaptiveKcalOffsetKcal ?? 0).not.toBe(-100);
    // Otra cuenta, en un contexto nuevo del mismo navegador: no ve nada de A
    const ctx = await browser.newContext();
    const p2 = await ctx.newPage();
    await uiLogin(p2, other);
    await p2.goto("/dashboard/settings");
    await expect(p2.locator('input[type="range"]').first()).toBeVisible();
    const s2 = await localState(p2);
    expect(s2.profile?.adaptiveKcalOffsetKcal ?? 0).toBe(0);
    expect(await p2.evaluate((k) => localStorage.getItem(k), `foodos-plan-recheck-v1-${user.id}`)).toBeNull();
    const bClient = await signedClient(other);
    expect(await serverGoal(bClient, other.id)).toBeNull(); // nada de A se escribió en B
    await ctx.close();
  } finally { await deleteQaUser(user); await deleteQaUser(other); }
});
