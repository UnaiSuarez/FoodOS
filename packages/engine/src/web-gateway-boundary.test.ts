import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as ts from "typescript";
import { WEB_ENGINE_ALLOWLIST, findWebSrcBoundaryOffenders, repoRootFrom, walkSourceFiles } from "./test-support/web-boundary";

// El gateway de revisión de la comparación v3.1/v4: superficie fijada nombre a
// nombre. El gateway de cobertura tiene su propia prueba en
// nutrient-coverage-kernel.test.ts.

const root = repoRootFrom(import.meta.url);
const webSrc = join(root, "apps", "web", "src");
const gatewayPath = join(webSrc, "lib", "nutrition-v4-review-gateway.ts");
const source = ts.createSourceFile(gatewayPath, readFileSync(gatewayPath, "utf-8"), ts.ScriptTarget.Latest, true);

const imports = source.statements.filter(ts.isImportDeclaration).map((s) => ({
  from: (s.moduleSpecifier as ts.StringLiteral).text,
  names: s.importClause?.namedBindings && ts.isNamedImports(s.importClause.namedBindings)
    ? s.importClause.namedBindings.elements.map((e) => e.name.text).sort()
    : [],
}));

describe("frontera apps/web → motores: gateway de revisión de solo lectura", () => {
  it("la lista de excepciones son exactamente los dos gateways y nadie más cruza la frontera", () => {
    expect(WEB_ENGINE_ALLOWLIST).toEqual(["lib/nutrition-v4-coverage-gateway.ts", "lib/nutrition-v4-review-gateway.ts"]);
    expect(findWebSrcBoundaryOffenders(root)).toEqual([]);
  });

  it("importa únicamente los tipos y cinco funciones del barrel", () => {
    expect(imports.map((i) => i.from).sort()).toEqual(["@foodos/engine", "@foodos/types"]);
    expect(imports.find((i) => i.from === "@foodos/engine")!.names).toEqual([
      "calculateIntakeLoggingCoverage", "calculateWeightTrend", "evaluateAdaptiveReview", "evaluateExercisePerformance", "planWeeklyStrategy",
    ]);
  });

  it("exporta exactamente cinco funciones de solo lectura", () => {
    const exported = source.statements
      .filter((s) => ts.canHaveModifiers(s) && ts.getModifiers(s)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
      .map((s) => (ts.isFunctionDeclaration(s) ? s.name!.text : "(otro)"));
    expect(exported.sort()).toEqual([
      "calculateIntakeCoverageReadOnly", "calculateWeightTrendReadOnly", "evaluateAdaptiveReviewReadOnly", "evaluateExercisePerformanceReadOnly", "planWeeklyStrategyReadOnly",
    ]);
    expect(source.statements.some((s) => ts.isExportDeclaration(s) || ts.isExportAssignment(s))).toBe(false);
  });

  it("solo el orquestador de la comparación y el plan V4 (QA) consumen el gateway", () => {
    const consumers = walkSourceFiles(webSrc)
      .filter((f) => !f.endsWith("nutrition-v4-review-gateway.ts") && /from\s+["'][^"']*nutrition-v4-review-gateway["']/.test(readFileSync(f, "utf-8")))
      .map((f) => f.replace(/\\/g, "/").split("apps/web/src/")[1]);
    expect(consumers.sort()).toEqual(["lib/nutrition-v4-comparison.ts", "lib/nutrition-v4-plan.ts"]);
  });
});
