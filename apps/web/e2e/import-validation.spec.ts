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

const ESTADO_PREVIO = {
  inventory: [{ id: "22222222-2222-4222-8222-222222222222", name: "Existente", qty: 3, unit: "ud", storage: "Nevera", expires: "2030-01-01", price: 1, kcal: 100, protein: 5 }],
  weeklyBudget: 55,
};

// Regresiones: un inventario inválido (sin nombre, sin ubicación, ubicación desconocida, cantidad negativa, caducidad inexistente o precio en texto) deja el estado anterior INTACTO,
// aunque el resto del archivo sea válido (weeklyBudget y mascotId lo serían).
const CASOS_INVALIDOS: Array<{ nombre: string; registro: Record<string, unknown>; aviso: string }> = [
  { nombre: "sin nombre", registro: { id: "33333333-3333-4333-8333-333333333333", qty: 1, unit: "kg", storage: "Despensa" }, aviso: "no es un export válido" },
  { nombre: "sin ubicación (storage)", registro: { id: "33333333-3333-4333-8333-333333333333", name: "Arroz", qty: 1, unit: "kg" }, aviso: "ubicación válida" },
  { nombre: "con cantidad negativa", registro: { id: "33333333-3333-4333-8333-333333333333", name: "Arroz", qty: -2, unit: "kg", storage: "Despensa" }, aviso: "cantidad no válida" },
  { nombre: "con fecha de caducidad inválida", registro: { id: "33333333-3333-4333-8333-333333333333", name: "Arroz", qty: 1, unit: "kg", storage: "Despensa", expires: "2026-02-30" }, aviso: "caducidad no válida" },
  { nombre: "con precio en texto", registro: { id: "33333333-3333-4333-8333-333333333333", name: "Arroz", qty: 1, unit: "kg", storage: "Despensa", price: "2,80" }, aviso: "precio no válido" },  { nombre: "ubicación desconocida", registro: { id: "33333333-3333-4333-8333-333333333333", name: "Arroz", qty: 1, unit: "kg", storage: "Frigorífico" }, aviso: "ubicación válida" },
];

for (const caso of CASOS_INVALIDOS) {
  test(`regresión: inventario ${caso.nombre} → se rechaza y el estado anterior queda INTACTO`, async ({ page }) => {
    await page.addInitScript((previo) => {
      if (!localStorage.getItem("foodos-appweb-state-v1")) localStorage.setItem("foodos-appweb-state-v1", JSON.stringify(previo));
    }, ESTADO_PREVIO);
    const snapshot = () => page.evaluate(() => {
      const s = JSON.parse(localStorage.getItem("foodos-appweb-state-v1") ?? "{}") as { inventory?: unknown; weeklyBudget?: number; mascotId?: string };
      return JSON.stringify({ inventory: s.inventory, weeklyBudget: s.weeklyBudget, mascotId: s.mascotId ?? null });
    });
    await page.goto("/dashboard/settings", { waitUntil: "networkidle" });
    const before = await snapshot();
    expect(before).toContain("Existente");
    const archivo = JSON.stringify({ inventory: [caso.registro], weeklyBudget: 999, mascotId: "basil" });
    await page.locator('input[type="file"]').setInputFiles({ name: "malo.json", mimeType: "application/json", buffer: Buffer.from(archivo) });
    await expect(page.locator(".toast")).toContainText(caso.aviso);
    await page.waitForTimeout(600); // el guardado local tiene debounce: si algo se hubiera aplicado, ya estaría escrito
    expect(await snapshot()).toBe(before);
    await page.goto("/dashboard/inventory"); // la vista (búsqueda por ubicación incluida) sigue funcionando
    await expect(page.getByText("Existente").first()).toBeVisible();
  });
}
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

test("un archivo ANTIGUO (formato plano, sin envoltorio y con los campos opcionales ausentes) se importa tal cual", async ({ page }) => {
  await page.goto("/dashboard/settings", { waitUntil: "networkidle" });
  const antiguo = { inventory: [{ id: "44444444-4444-4444-8444-444444444444", name: "Lentejas antiguas", qty: 2, unit: "kg", storage: "Despensa" }] };
  await page.locator('input[type="file"]').setInputFiles({ name: "antiguo.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(antiguo)) });
  await expect(page.locator(".toast")).toContainText("Datos importados");
  await expect(page.locator(".toast")).not.toContainText("ignorado");
  await expect.poll(() => inventoryNames(page)).toContain("Lentejas antiguas");
  await page.goto("/dashboard/inventory"); // la vista funciona con campos ausentes (sin caducidad, precio ni macros)
  await expect(page.getByText("Lentejas antiguas").first()).toBeVisible();
});

// Identificadores duplicados: la sincronización haría fallar el upsert (21000) tras anunciar «importado». Se rechaza el archivo
// entero y el inventario anterior —con datos— queda IDÉNTICO, también tras recargar.
const INVENTARIO_PREVIO = [
  { id: "55555555-5555-4555-8555-555555555551", name: "Garbanzos previos", qty: 2, unit: "kg", storage: "Despensa", expires: "2030-01-01", price: 1.5, kcal: 360, protein: 20 },
  { id: "55555555-5555-4555-8555-555555555552", name: "Leche previa", qty: 6, unit: "L", storage: "Nevera", expires: "2030-02-02", price: 0.9, kcal: 45, protein: 3 },
];
const U = "123e4567-e89b-42d3-a456-426614174000";
const DUPLICADOS: Array<{ nombre: string; inventory: Array<Record<string, unknown>> }> = [
  { nombre: "mismo id en dos alimentos", inventory: [{ id: U, name: "Arroz", qty: 1, unit: "kg", storage: "Despensa" }, { id: U, name: "Lentejas", qty: 1, unit: "kg", storage: "Despensa" }] },
  { nombre: "mismo uuid en mayúsculas y minúsculas", inventory: [{ id: U.toLowerCase(), name: "Arroz", qty: 1, unit: "kg", storage: "Despensa" }, { id: U.toUpperCase(), name: "Lentejas", qty: 1, unit: "kg", storage: "Despensa" }] },
  { nombre: "id antiguo repetido", inventory: [{ id: "viejo-1", name: "Arroz", qty: 1, unit: "kg", storage: "Despensa" }, { id: "viejo-1", name: "Lentejas", qty: 1, unit: "kg", storage: "Despensa" }] },
];

for (const caso of DUPLICADOS) {
  test(`regresión: ${caso.nombre} → se rechaza todo y el inventario anterior sigue idéntico tras el rechazo y la recarga`, async ({ page }) => {
    await page.addInitScript((inventory) => {
      if (!localStorage.getItem("foodos-appweb-state-v1")) localStorage.setItem("foodos-appweb-state-v1", JSON.stringify({ inventory, weeklyBudget: 55 }));
    }, INVENTARIO_PREVIO);
    const inventario = () => page.evaluate(() => JSON.stringify((JSON.parse(localStorage.getItem("foodos-appweb-state-v1") ?? "{}") as { inventory?: unknown }).inventory));
    await page.goto("/dashboard/settings", { waitUntil: "networkidle" });
    const antes = await inventario();
    expect(JSON.parse(antes)).toHaveLength(2);
    const archivo = JSON.stringify({ inventory: caso.inventory, weeklyBudget: 999 });
    await page.locator('input[type="file"]').setInputFiles({ name: "duplicado.json", mimeType: "application/json", buffer: Buffer.from(archivo) });
    await expect(page.locator(".toast")).toContainText("mismo identificador");
    await expect(page.locator(".toast")).toContainText("«Arroz»");
    await page.waitForTimeout(600); // el guardado local tiene debounce: si algo se hubiera aplicado, ya estaría escrito
    expect(await inventario()).toBe(antes);
    await page.reload({ waitUntil: "networkidle" });
    expect(await inventario()).toBe(antes);
    await page.goto("/dashboard/inventory");
    await expect(page.getByText("Garbanzos previos").first()).toBeVisible();
    await expect(page.getByText("Leche previa").first()).toBeVisible();
    await expect(page.getByText("Lentejas")).toHaveCount(0);
  });
}