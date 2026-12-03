// Comparación v3.1/v4 en un navegador real, modo SOLO LOCAL (sin Supabase) y con
// datos FICTICIOS. Con COMPARISON_SHOTS=<carpeta> guarda además las capturas.
import { test, expect, type Page } from "@playwright/test";
import type { PhysicalProfile } from "@foodos/types";
import { calcDailyTargets, isGymDay } from "../src/lib/nutrition";
import { addDaysToDateKey, dateFromKey, todayPlus } from "../src/lib/utils";

const STORAGE_KEY = "foodos-appweb-state-v1";
const shots = process.env.COMPARISON_SHOTS;

const profile = {
  age: 32, sex: "male", heightCm: 178, weightKg: 80, bodyFatPct: null, activityLevel: "moderate", goal: "recomp",
  gymDays: [1, 3, 5], allergies: [], excludedFoods: [], adaptiveKcalOffsetKcal: -100, lastCalculationEngineVersion: "nutrition-v3.1",
} as unknown as PhysicalProfile;

let n = 0;
const id = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
const targets = (date: string) => calcDailyTargets(profile, isGymDay(profile, dateFromKey(date)), "balanced");
const ledger = (days: number) => Object.fromEntries(Array.from({ length: days }, (_, i) => {
  const date = addDaysToDateKey(todayPlus(0), -i);
  const t = targets(date);
  return [date, { kcal: t.kcal, protein: t.protein, carbs: t.carbs, fat: t.fat, mode: "recomp", calculationVersion: "nutrition-v3.1", recordedAt: null }];
}));
const weights = (days: number, slope: number) => Array.from({ length: days }, (_, i) => ({
  date: todayPlus(-(days - 1 - i)), kg: Math.round((80 - slope * (days - 1 - i)) * 100) / 100,
}));
const meal = (date: string, over: Record<string, unknown> = {}) => ({
  id: id(), date, time: "13:00", name: "Comida ficticia", qty: 300, unit: "g", kcal: targets(date).kcal, protein: 150, carbs: 220, fat: 60,
  source: "inventory", mealType: "lunch",
  nutrientStatus: { kcal: "known_nonzero", protein: "known_nonzero", carbs: "known_nonzero", fat: "known_nonzero" },
  foodStateConfidence: "confirmed", quantityConfidence: { level: "high", declaredGrams: 300 }, ...over,
});
const plain = { nutrientStatus: undefined, foodStateConfidence: undefined, quantityConfidence: undefined, qty: null, unit: null, source: "manual" };

const sufficient = () => ({
  profile, macroPreference: "balanced",
  weightLog: weights(29, 0.03),
  nutritionGoalsHistory: ledger(29),
  foodLog: Array.from({ length: 28 }, (_, i) => meal(todayPlus(-i))),
});
const missing = () => ({
  profile, macroPreference: "balanced",
  weightLog: weights(2, 0),
  nutritionGoalsHistory: ledger(4),
  foodLog: [
    ...Array.from({ length: 6 }, (_, i) => meal(todayPlus(-i))),
    meal(todayPlus(-7), { ...plain, name: "Estimación IA", nutrientStatus: { kcal: "estimated" } }),
    meal(todayPlus(-8), { ...plain, name: "Sin dato de kcal", nutrientStatus: { kcal: "unknown" } }),
    meal(todayPlus(-9), { ...plain, name: "Receta cocinada", source: "recipe" }),
    meal(todayPlus(-10), { ...plain, name: "Plato rápido", source: "recipe", kcal: 620 }),
    meal(todayPlus(-12), { ...plain, name: "Comida demo", synthetic: true }),
  ],
});

async function openSettings(page: Page, state: object) {
  await page.addInitScript(([key, value]) => {
    if (window.localStorage.getItem("e2e-seeded")) return;
    window.localStorage.setItem("e2e-seeded", "1");
    window.localStorage.setItem(key, value);
    window.localStorage.setItem("foodos-ob-done", "1");
    window.localStorage.setItem("foodos-tour-done", "1");
  }, [STORAGE_KEY, JSON.stringify(state)] as const);
  await page.goto("/dashboard/settings");
  await expect(page.getByTestId("v4-comparison")).toBeVisible();
}
const snapshot = (page: Page) => page.evaluate(() => JSON.stringify(Object.keys(localStorage).sort().map((k) => [k, localStorage.getItem(k)])));

/** Registra desde AHORA toda escritura de almacenamiento y toda petición que no sea de lectura. */
async function watchWrites(page: Page) {
  const requests: string[] = [];
  page.on("request", (r) => { if (!["GET", "HEAD"].includes(r.method())) requests.push(`${r.method()} ${r.url()}`); });
  await page.evaluate(() => {
    const w = window as unknown as { __writes: string[] };
    w.__writes = [];
    for (const m of ["setItem", "removeItem", "clear"] as const) {
      const original = Storage.prototype[m] as (...a: unknown[]) => void;
      (Storage.prototype as unknown as Record<string, unknown>)[m] = function (this: Storage, ...a: unknown[]) {
        w.__writes.push(`${m} ${String(a[0] ?? "")}`);
        return original.apply(this, a);
      };
    }
  });
  return { requests, storage: () => page.evaluate(() => (window as unknown as { __writes: string[] }).__writes) };
}

const viewports = { escritorio: { width: 1280, height: 900 }, movil: { width: 390, height: 844 } };

for (const [name, viewport] of Object.entries(viewports)) {
  test.describe(`comparación v3.1/v4 · ${name}`, () => {
    test.use({ viewport });

    for (const [caseName, build] of [["datos-suficientes", sufficient], ["falta-evidencia", missing]] as const) {
      test(`${caseName}: se entiende el resultado y no escribe nada`, async ({ page }) => {
        await openSettings(page, build());
        const card = page.getByTestId("v4-comparison");
        await page.waitForLoadState("load");
        const before = await snapshot(page);
        const watch = await watchWrites(page);

        await card.getByRole("button", { name: "Calcular comparación" }).click();
        await expect(card.getByTestId("v4-quality")).toBeVisible();
        if (caseName === "datos-suficientes") {
          await expect(card.getByTestId("v4-presentation")).toContainText("Propuesta HIPOTÉTICA");
          await expect(card.getByTestId("v4-proposal")).toBeVisible();
          await expect(card.getByTestId("v4-differences")).toContainText("Reparto diario");
          await expect(card.getByTestId("v4-gate")).toContainText("Días fiables en kcal y no provisionales: 28 de 28");
          await expect(card).not.toContainText("Cota inferior");
        } else {
          await expect(card.getByTestId("v4-presentation")).toContainText("V4 no decide: falta evidencia.");
          await expect(card.getByTestId("v4-presentation")).toContainText("Faltan pesajes");
          await expect(card.getByTestId("v4-proposal")).toHaveCount(0);
          await expect(card.getByTestId("v4-quality")).toContainText("Recetas y platos rápidos del planificador");
        }
        await expect(card.getByRole("button", { name: /aplicar|aceptar|guardar/i })).toHaveCount(0);

        // La página no desborda en horizontal: las tablas se desplazan dentro de su contenedor.
        expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
        // Ninguna tabla queda cortada: todas sus columnas caben en el ancho disponible.
        expect(await card.getByRole("region").evaluateAll((els) => els.filter((e) => e.clientWidth > 0 && e.scrollWidth > e.clientWidth + 1).length)).toBe(0);
        if (shots) {
          // Solo para la captura: oculta los elementos flotantes de la app (aviso de la mascota, barra inferior).
          const hidden = await page.addStyleTag({ content: "[data-shot-hidden]{visibility:hidden!important}" });
          await page.evaluate(() => document.querySelectorAll<HTMLElement>("body *").forEach((el) => { if (getComputedStyle(el).position === "fixed") el.setAttribute("data-shot-hidden", ""); }));
          await card.screenshot({ path: `${shots}/${name}-${caseName}.png` });
          await hidden.evaluate((el) => (el as Element).remove());
        }

        await card.getByRole("button", { name: "Volver a leer" }).click();
        await expect(card.getByTestId("v4-quality")).toBeVisible();
        await card.getByRole("button", { name: "Ocultar comparación" }).click();
        await card.getByRole("button", { name: "Calcular comparación" }).click();
        await expect(card.getByTestId("v4-quality")).toBeVisible();

        expect(await watch.storage()).toEqual([]);
        expect(watch.requests).toEqual([]);
        expect(await snapshot(page)).toBe(before);
      });
    }
  });
}
