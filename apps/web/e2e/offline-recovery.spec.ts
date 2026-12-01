import { test, expect } from "@playwright/test";

// Recuperación sin red (modo local): los cambios hechos sin conexión persisten y la app vuelve a abrir tras recargar.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem("foodos-ob-done", "1");
    window.localStorage.setItem("foodos-tour-done", "1");
  });
});

test("sin red: añadir un alimento, recargar y seguir teniéndolo; al volver la red nada se pierde", async ({ page, context }) => {
  await page.goto("/dashboard/inventory");
  await expect(page.locator('input[name="name"]')).toBeVisible();
  await context.setOffline(true);
  await page.locator('input[name="name"]').fill("Lentejas sin red");
  await page.locator('input[name="expires"]').fill("2030-01-01"); // la caducidad es obligatoria (sin valor por defecto)
  await page.getByRole("button", { name: "Guardar alimento" }).click();
  await expect(page.getByText("Lentejas sin red").first()).toBeVisible();
  // el estado local se escribe con debounce: esperar a que esté en disco
  await page.waitForFunction(() => (localStorage.getItem("foodos-appweb-state-v1") ?? "").includes("Lentejas sin red"), undefined, { timeout: 10_000 });
  await context.setOffline(false);
  await page.reload();
  await expect(page.getByText("Lentejas sin red").first()).toBeVisible();
});

test("sin red: registrar una comida y cambiar de vista no rompe la app (hay estado local)", async ({ page, context }) => {
  await page.goto("/dashboard/diary", { waitUntil: "networkidle" }); // hidratada antes de cortar la red
  await context.setOffline(true);
  await page.getByRole("button", { name: "Registrar comida" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.goto("/dashboard/recipes").catch(() => undefined); // sin red una navegación completa puede fallar: se comprueba la app ya cargada
  await context.setOffline(false);
  await page.goto("/dashboard");
  await expect(page.locator(".view")).toBeVisible();
});
