import base from "./playwright.stack.config";
import { defineConfig } from "@playwright/test";

/**
 * Nutrition V4 (QA) contra el mismo stack desechable. Va aparte porque la app se construye con
 * NEXT_PUBLIC_NUTRITION_V4_QA=1: el resto de la validación del stack sigue probando el build sin V4.
 */
const webServer = base.webServer as { env: Record<string, string> };

export default defineConfig({
  ...base,
  testMatch: /.*\.v4\.ts$/,
  outputDir: "test-results-v4",
  reporter: process.env.CI ? [["github"], ["list"], ["html", { open: "never", outputFolder: "playwright-v4-report" }]] : "list",
  webServer: { ...webServer, command: "npm run dev", url: "http://localhost:3000", reuseExistingServer: false, timeout: 180_000, env: { ...webServer.env, NEXT_PUBLIC_NUTRITION_V4_QA: "1" } },
});
