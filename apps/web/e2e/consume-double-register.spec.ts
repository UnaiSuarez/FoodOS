// «Inventario → Consumir» en un navegador real, modo SOLO LOCAL y datos FICTICIOS.
// Mientras el diálogo está abierto caduca el aviso del consumo anterior (otra
// actualización de estado): el actualizador de mutate() queda aplazado y el
// consumo no puede darse por fallido ni repetirse.
import { test, expect, type Page } from "@playwright/test";

const STORAGE_KEY = "foodos-appweb-state-v1";
const food = (n: number, name: string) => ({
  id: `00000000-0000-4000-8000-00000000000${n}`, name, qty: 1000, unit: "g", storage: "Nevera", expires: "2099-01-01",
  price: 1, kcal: 130, protein: 3, carbs: 28, fat: 0.5,
});
const seed = { inventory: [food(1, "Arroz ficticio"), food(2, "Pasta ficticia")], foodLog: [] };

const stored = (page: Page) => page.evaluate((key) => {
  const state = JSON.parse(window.localStorage.getItem(key) ?? "{}");
  return {
    diary: (state.foodLog ?? []).map((e: { name: string; qty: number }) => `${e.name}: ${e.qty}`),
    stock: (state.inventory ?? []).map((i: { name: string; qty: number }) => `${i.name}: ${i.qty}`),
  };
}, STORAGE_KEY);

async function openConsume(page: Page, name: string, weighed: boolean) {
  await page.locator("article, .inv-card, .card", { hasText: name })
    .filter({ has: page.getByRole("button", { name: "Consumir" }) }).last()
    .getByRole("button", { name: "Consumir" }).click();
  const dialog = page.getByRole("dialog", { name: `Consumir ${name}` });
  if (weighed) {
    await dialog.getByRole("checkbox", { name: "He pesado esta cantidad (g)" }).check();
    await dialog.getByLabel("Gramos pesados").fill("233.45");
  } else {
    await dialog.getByRole("spinbutton").fill("233.45");
  }
  return dialog;
}

for (const weighed of [false, true]) {
  test(`un consumo ${weighed ? "pesado" : "estimado"} confirmado tras caducar el aviso anterior se registra una sola vez`, async ({ page }) => {
    await page.addInitScript(([key, value]) => {
      if (window.localStorage.getItem("e2e-seeded")) return;
      window.localStorage.setItem("e2e-seeded", "1");
      window.localStorage.setItem(key, value);
      window.localStorage.setItem("foodos-ob-done", "1");
      window.localStorage.setItem("foodos-tour-done", "1");
    }, [STORAGE_KEY, JSON.stringify(seed)]);
    await page.goto("/dashboard/inventory");

    const first = await openConsume(page, "Arroz ficticio", weighed);
    await first.getByRole("button", { name: "Registrar consumo" }).click();
    await expect(first).toBeHidden();

    const toast = page.getByText(/Arroz ficticio: 233\.45 g registrados/);
    const second = await openConsume(page, "Pasta ficticia", weighed);
    await expect(toast).toBeVisible();
    await expect(toast).toBeHidden({ timeout: 10_000 });

    const register = second.getByRole("button", { name: "Registrar consumo" });
    await register.click();
    // Si el diálogo siguiera abierto, la persona volvería a pulsar.
    await page.waitForTimeout(500);
    if (await second.isVisible()) await register.click();

    // Con ambas pulsaciones ya asentadas: una entrada por alimento y el stock descontado una vez.
    await page.waitForTimeout(500);
    expect(await stored(page)).toEqual({
      diary: ["Arroz ficticio: 233.45", "Pasta ficticia: 233.45"],
      stock: ["Arroz ficticio: 766.55", "Pasta ficticia: 766.55"],
    });
    await expect(second).toBeHidden();
  });
}
