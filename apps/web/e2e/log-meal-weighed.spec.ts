// «He pesado esta cantidad (g)» en Registrar comida → Inventario, en un navegador
// real, modo SOLO LOCAL y con datos FICTICIOS. Con WEIGHED_SHOTS=<carpeta> guarda
// además las capturas del modal.
import AxeBuilder from "@axe-core/playwright";
import { test, expect, type Page } from "@playwright/test";

const STORAGE_KEY = "foodos-appweb-state-v1";
const shots = process.env.WEIGHED_SHOTS;

const food = (id: string, name: string, qty: number, unit: string, kcal: number, protein: number) => ({
  id, name, qty, unit, storage: "Nevera", expires: "2099-01-01", price: 1, kcal, protein, carbs: 20, fat: 2, dataSource: "manual",
  nutrientStatus: { kcal: "known_nonzero", protein: "known_nonzero", carbs: "known_nonzero", fat: "known_nonzero" }, foodStateConfidence: "confirmed",
});
const seed = {
  inventory: [
    food("00000000-0000-4000-8000-000000000001", "Arroz cocido ficticio", 1000, "g", 130, 3),
    food("00000000-0000-4000-8000-000000000002", "Pollo cocido ficticio", 150, "g", 165, 31),
    food("00000000-0000-4000-8000-000000000003", "Leche ficticia", 1000, "ml", 46, 3),
  ],
  foodLog: [],
};

async function openModal(page: Page) {
  await page.addInitScript(([key, value]) => {
    if (window.localStorage.getItem("e2e-seeded")) return;
    window.localStorage.setItem("e2e-seeded", "1");
    window.localStorage.setItem(key, value);
    window.localStorage.setItem("foodos-ob-done", "1");
    window.localStorage.setItem("foodos-tour-done", "1");
  }, [STORAGE_KEY, JSON.stringify(seed)]);
  await page.goto("/dashboard/diary");
  await page.getByRole("button", { name: "Registrar comida" }).click();
  const dialog = page.getByRole("dialog", { name: "¿Qué has comido?" });
  await expect(dialog).toBeVisible();
  return dialog;
}

const stored = (page: Page) => page.evaluate((key) => JSON.parse(window.localStorage.getItem(key) ?? "{}"), STORAGE_KEY) as Promise<{
  foodLog: Array<Record<string, unknown> & { name: string }>; inventory: Array<{ name: string; qty: number }>;
}>;

for (const viewport of [{ name: "escritorio", width: 1280, height: 900 }, { name: "movil", width: 390, height: 844 }]) {
  test(`una comida con alimentos pesados y estimados (${viewport.name})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const dialog = await openModal(page);
    const rice = dialog.locator(".lm-inv-row", { hasText: "Arroz cocido ficticio" });
    const chicken = dialog.locator(".lm-inv-row", { hasText: "Pollo cocido ficticio" });
    const milk = dialog.locator(".lm-inv-row", { hasText: "Leche ficticia" });
    for (const row of [rice, chicken, milk]) await row.locator(".lm-inv-name").click();
    await expect(milk.getByRole("checkbox")).toHaveCount(0);
    await expect(rice.getByRole("checkbox")).not.toBeChecked();

    await rice.getByRole("checkbox").check();
    await rice.getByLabel("Gramos pesados").fill("233.456");
    await expect(rice.getByRole("alert")).toContainText("Usa como máximo 2 decimales");
    await expect(dialog.getByRole("button", { name: /^Registrar \(3\)/ })).toBeDisabled();
    await rice.getByLabel("Gramos pesados").fill("233.45");
    await chicken.getByRole("checkbox").check();
    await chicken.getByLabel("Gramos pesados").fill("200");
    await expect(chicken.getByRole("alert")).toContainText("Solo quedan 150 g, no los 200 g indicados. La cantidad quedará con confianza baja.");
    await expect(chicken).toContainText("Se registrarán 150 g: 248 kcal");
    await milk.getByLabel("Cantidad de Leche ficticia (ml)").fill("200");

    const overflow = await dialog.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    const axe = await new AxeBuilder({ page }).include('[role="dialog"]').analyze();
    expect(axe.violations.filter((v) => (v.impact === "critical" || v.impact === "serious") && v.nodes.some((n) => n.html.includes("lm-inv-weigh") || n.html.includes("Gramos")))).toEqual([]);
    if (shots) {
      // La lista tiene desplazamiento propio: para la captura se muestra entera.
      await page.addStyleTag({ content: ".lm-inv-list{max-height:none !important}" });
      await dialog.screenshot({ path: `${shots}/modal-${viewport.name}.png` });
    }

    await dialog.getByRole("button", { name: /^Registrar \(3\)/ }).click();
    await expect(dialog).toBeHidden();
    await expect.poll(async () => (await stored(page)).foodLog.length).toBe(3);
    await page.reload();
    await expect(page.getByText("Arroz cocido ficticio").first()).toBeVisible();
    const state = await stored(page);
    const entry = (name: string) => state.foodLog.find((e) => e.name === name)!;
    expect(entry("Arroz cocido ficticio").quantityConfidence).toEqual({ level: "high", declaredGrams: 233.45 });
    expect(entry("Pollo cocido ficticio").quantityConfidence).toEqual({ level: "low" });
    expect(entry("Leche ficticia").quantityConfidence).toBeUndefined();
    expect(state.inventory.map((i) => [i.name, i.qty])).toEqual([["Arroz cocido ficticio", 766.55], ["Leche ficticia", 800]]);

    await page.getByRole("button", { name: "Registrar comida" }).click();
    await dialog.locator(".lm-inv-row", { hasText: "Arroz cocido ficticio" }).locator(".lm-inv-name").click();
    await expect(dialog.getByRole("checkbox", { name: "He pesado esta cantidad (g)" })).not.toBeChecked();
  });
}
