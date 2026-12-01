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
