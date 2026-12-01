import { test, expect, type Page } from "@playwright/test";

// E17-02: la importación valida el archivo antes de aplicarlo (flujo real en el navegador, modo local).
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem("foodos-ob-done", "1");
    window.localStorage.setItem("foodos-tour-done", "1");
  });
});

const inventoryNames = (page: Page) => page.evaluate(() => {
  const raw = JSON.parse(localStorage.getItem("foodos-appweb-state-v1") ?? "{}") as { inventory?: Array<{ name: string }> };
  return (raw.inventory ?? []).map((i) => i.name);
});

async function importFile(page: Page, content: string) {
  await page.goto("/dashboard/settings");
  await page.locator('input[type="file"]').setInputFiles({ name: "datos.json", mimeType: "application/json", buffer: Buffer.from(content) });
}

test("un archivo con un campo de tipo equivocado se importa SIN ese campo y avisa", async ({ page }) => {
  await importFile(page, JSON.stringify({ inventory: [{ id: "11111111-1111-4111-8111-111111111111", name: "Arroz importado", qty: 1, unit: "kg", storage: "Despensa", expires: "2030-01-01", price: 1, kcal: 350, protein: 7 }], mealPlan: 5 }));
  await expect(page.locator(".toast")).toContainText("1 campo ignorado");
  await expect.poll(() => inventoryNames(page)).toContain("Arroz importado");
  await page.goto("/dashboard/planner"); // un mealPlan numérico habría roto el planificador
  await expect(page.getByRole("heading", { name: "¿Qué vas a comer esta semana?" })).toBeVisible();
});

test("un archivo sin inventario o con claves peligrosas se rechaza y no cambia nada", async ({ page }) => {
  await importFile(page, JSON.stringify({ foo: 1 }));
  await expect(page.locator(".toast")).toContainText("no es un export válido");
  expect(await inventoryNames(page)).not.toContain("Arroz importado");
  await importFile(page, '{"inventory":[],"__proto__":{"polluted":true}}');
  await expect(page.locator(".toast")).toContainText("no es un export válido");
});

test("JSON ilegible: aviso y nada aplicado", async ({ page }) => {
  await importFile(page, "esto no es json");
  await expect(page.locator(".toast")).toContainText("no es un export válido");
});

test("regresión: un inventario inválido deja el estado anterior INTACTO (aunque el resto del archivo sea válido)", async ({ page }) => {
  await page.addInitScript(() => {
    if (!localStorage.getItem("foodos-appweb-state-v1")) {
      localStorage.setItem("foodos-appweb-state-v1", JSON.stringify({
        inventory: [{ id: "22222222-2222-4222-8222-222222222222", name: "Existente", qty: 3, unit: "ud", storage: "Nevera", expires: "2030-01-01", price: 1, kcal: 100, protein: 5 }],
        weeklyBudget: 55,
      }));
    }
  });
  const snapshot = () => page.evaluate(() => {
    const s = JSON.parse(localStorage.getItem("foodos-appweb-state-v1") ?? "{}") as { inventory?: unknown; weeklyBudget?: number };
    return JSON.stringify({ inventory: s.inventory, weeklyBudget: s.weeklyBudget });
  });
  await page.goto("/dashboard/settings", { waitUntil: "networkidle" });
  const before = await snapshot();
  expect(before).toContain("Existente");
  const archivo = JSON.stringify({ inventory: [{ id: "33333333-3333-4333-8333-333333333333", qty: 1, unit: "kg" }], weeklyBudget: 999, mascotId: "basil" });
  await page.locator('input[type="file"]').setInputFiles({ name: "malo.json", mimeType: "application/json", buffer: Buffer.from(archivo) });
  await expect(page.locator(".toast")).toContainText("no es un export válido");
  await page.waitForTimeout(600); // el guardado local tiene debounce: si algo se hubiera aplicado, ya estaría escrito
  expect(await snapshot()).toBe(before);
});

test("una exportación válida (hecha con la propia app) se importa de vuelta sin ignorar nada", async ({ page }) => {
  await page.goto("/dashboard/settings", { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Cargar datos demo" }).click();
  await expect(page.locator(".toast")).toHaveText("Datos demo cargados");
  const names = await inventoryNames(page);
  expect(names.length).toBeGreaterThan(0);
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Exportar datos (JSON)" }).click()]);
  const path = await download.path();
  await page.locator('input[type="file"]').setInputFiles(path);
  await expect(page.locator(".toast")).toContainText("Datos importados");
  await expect(page.locator(".toast")).not.toContainText("ignorado");
  expect(await inventoryNames(page)).toEqual(names);
});