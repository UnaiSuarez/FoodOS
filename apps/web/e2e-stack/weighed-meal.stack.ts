// «He pesado» en Registrar comida contra un stack Supabase REAL pero DESECHABLE (Chromium → app →
// Auth/PostgREST → Postgres), con datos SINTÉTICOS: la declaración sobrevive a sincronizar y recargar.
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { assertIsolated, createQaUser, deleteQaUser, signedClient, type QaUser } from "./helpers";
import { inventoryProvenanceToColumn } from "../src/lib/inventory-provenance-persistence";
import type { SupabaseClient } from "@supabase/supabase-js";

const evidence: Record<string, unknown> = {};
test.beforeAll(() => assertIsolated());
test.afterAll(() => {
  mkdirSync("stack-evidence", { recursive: true });
  writeFileSync("stack-evidence/weighed-meal.json", JSON.stringify({ note: "datos sintéticos; stack local desechable; sin secretos", evidence }, null, 2));
});

const RICE = "Arroz cocido sintético";
const CHICKEN = "Pollo cocido sintético";
const PROVENANCE = {
  dataSource: "manual" as const, foodStateConfidence: "confirmed" as const,
  nutrientStatus: { kcal: "known_nonzero" as const, protein: "known_nonzero" as const, carbs: "known_nonzero" as const, fat: "known_nonzero" as const },
};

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
    await expect(page.locator(".sync-status-badge")).toHaveText("Guardado", { timeout: 90_000 });
    await expect.poll(() => Date.now() - last, { timeout: 90_000, message: "la app no deja de escribir" }).toBeGreaterThan(4_000);
  };
  return { writes, synced };
}

async function server(c: SupabaseClient, user: QaUser) {
  const log = await c.from("food_log").select("item_name, quantity_g, kcal, client_meta").eq("user_id", user.id).order("item_name");
  const inv = await c.from("inventory_items").select("name, quantity, nutrition_provenance").eq("owner_id", user.id).order("name");
  if (log.error || inv.error) throw new Error(`lectura: ${log.error?.message ?? inv.error?.message}`);
  return {
    log: (log.data ?? []).map((r) => {
      const m = r.client_meta as Record<string, unknown>;
      return { name: r.item_name, grams: Number(r.quantity_g), quantityConfidence: m.quantityConfidence ?? null, foodStateConfidence: m.foodStateConfidence, nutrientStatus: m.nutrientStatus };
    }),
    inventory: (inv.data ?? []).map((r) => ({ name: r.name, qty: Number(r.quantity) })),
  };
}

test("W1: el peso declarado llega al servidor, sobrevive a recargar y a otra sincronización", async ({ page }) => {
  const user = await createQaUser("w1");
  try {
    const c = await signedClient(user);
    const profile = await c.from("user_profiles").upsert({
      user_id: user.id, age: 32, sex: "male", height_cm: 178, weight_kg: 80, activity_level: "moderate", goal: "fat_loss",
      gym_days: [1, 3, 5], onboarding_completed: true, extra_state: { adaptiveKcalOffsetKcal: 0 },
    }, { onConflict: "user_id" });
    if (profile.error) throw new Error(`perfil sintético: ${profile.error.message}`);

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
    await sync.synced();

    // La app crea los almacenes al entrar; el inventario sintético se inserta después.
    const store = await c.from("almacenes").select("id").eq("owner_id", user.id).eq("type", "pantry").limit(1);
    const almacen = store.data?.[0] ?? (await c.from("almacenes").select("id").eq("owner_id", user.id).limit(1)).data?.[0];
    if (!almacen) throw new Error("no hay almacén sintético");
    const item = (name: string, quantity: number, kcal: number, protein: number) => ({
      id: randomUUID(), owner_id: user.id, almacen_id: almacen.id, name, quantity, unit: "g", kcal_per_100: kcal, protein_per_100: protein, carbs_per_100: 20, fat_per_100: 2,
      nutrition_provenance: inventoryProvenanceToColumn({ ...PROVENANCE, name, unit: "g", kcal, protein, carbs: 20, fat: 2 }),
    });
    const inserted = await c.from("inventory_items").insert([item(RICE, 1000, 130, 3), item(CHICKEN, 150, 165, 31)]);
    if (inserted.error) throw new Error(`inventario sintético: ${inserted.error.message}`);

    await page.goto("/dashboard/diary");
    await sync.synced();
    await page.getByRole("button", { name: "Registrar comida" }).click();
    const dialog = page.getByRole("dialog", { name: "¿Qué has comido?" });
    const rice = dialog.locator(".lm-inv-row", { hasText: RICE });
    const chicken = dialog.locator(".lm-inv-row", { hasText: CHICKEN });
    await rice.locator(".lm-inv-name").click();
    await chicken.locator(".lm-inv-name").click();
    await rice.getByRole("checkbox").check();
    await rice.getByLabel("Gramos pesados").fill("233.45");
    await chicken.getByRole("checkbox").check();
    await chicken.getByLabel("Gramos pesados").fill("200"); // quedan 150
    await dialog.getByRole("button", { name: /^Registrar \(2\)/ }).click();
    await expect(dialog).toBeHidden();
    await expect.poll(async () => (await server(c, user)).log.length, { timeout: 60_000, message: "la comida no llegó al servidor" }).toBe(2);
    await sync.synced();

    const expected = {
      log: [
        { name: RICE, grams: 233.45, quantityConfidence: { level: "high", declaredGrams: 233.45 }, foodStateConfidence: "confirmed", nutrientStatus: PROVENANCE.nutrientStatus },
        { name: CHICKEN, grams: 150, quantityConfidence: { level: "low" }, foodStateConfidence: "confirmed", nutrientStatus: PROVENANCE.nutrientStatus },
      ],
      inventory: [{ name: RICE, qty: 766.55 }],
    };
    const trasRegistrar = await server(c, user);
    expect(trasRegistrar).toEqual(expected);

    // Recargar relee el servidor; un ajuste ajeno al diario vuelve a subirlo entero.
    await page.goto("/dashboard/settings");
    await sync.synced();
    const before = sync.writes.filter((w) => w === "POST food_log").length;
    await page.locator('input[type="range"]').first().fill("5");
    await expect.poll(() => sync.writes.filter((w) => w === "POST food_log").length, { timeout: 60_000, message: "no hubo sincronización del diario" }).toBeGreaterThan(before);
    await sync.synced();
    const trasRecargar = await server(c, user);
    evidence.W1 = { trasRegistrar, trasRecargarYSincronizar: trasRecargar };
    console.log(`W1 ${JSON.stringify(evidence.W1)}`);
    expect(trasRecargar).toEqual(expected);
  } finally { await deleteQaUser(user); }
});
