import { describe, expect, it } from "vitest";
import { defaultState } from "./state";
import { validateImportedState } from "./import-validation";

const ref = defaultState as unknown as Record<string, unknown>;
const valid = () => ({ ...structuredClone(ref), inventory: [{ id: "a", name: "Arroz", qty: 1 }] });

describe("validateImportedState (E17-02)", () => {
  it("acepta un export válido y lo copia entero", () => {
    const r = validateImportedState(valid(), ref);
    expect(r.ok).toBe(true);
    if (r.ok) { expect(r.ignored).toEqual([]); expect(r.clean.inventory).toHaveLength(1); }
  });

  it("rechaza lo que no es un objeto o no tiene inventario", () => {
    for (const bad of [null, 5, "x", [], { foo: 1 }, { inventory: "no" }]) expect(validateImportedState(bad, ref).ok).toBe(false);
  });

  it("descarta campos de tipo equivocado SIN aplicarlos y cuenta cuáles", () => {
    const r = validateImportedState({ ...valid(), mealPlan: 5, weeklyBudget: "mucho", cart: "x" }, ref);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.ignored.sort()).toEqual(["cart", "mealPlan", "weeklyBudget"]);
      expect(r.clean).not.toHaveProperty("mealPlan");
      expect(r.clean).not.toHaveProperty("weeklyBudget");
    }
  });

  it("no copia campos desconocidos", () => {
    const r = validateImportedState({ ...valid(), campoNuevo: { a: 1 } }, ref);
    expect(r.ok && r.ignored).toEqual(["campoNuevo"]);
    expect(r.ok && "campoNuevo" in r.clean).toBe(false);
  });

  it("las listas de registros solo admiten objetos", () => {
    const r = validateImportedState({ ...valid(), foodLog: [null, 3] }, ref);
    expect(r.ok && r.ignored).toEqual(["foodLog"]);
    const r2 = validateImportedState({ ...valid(), inventory: [null] }, ref);
    expect(r2.ok).toBe(false); // un inventario inválido invalida el archivo
  });

  it("bloquea claves de contaminación de prototipo, también anidadas", () => {
    const evil = JSON.parse('{"inventory":[],"settings":{"a":{"__proto__":{"polluted":true}}}}');
    expect(validateImportedState(evil, ref).ok).toBe(false);
    const evil2 = JSON.parse('{"inventory":[],"__proto__":{"polluted":true}}');
    expect(validateImportedState(evil2, ref).ok).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("permite perfil y objetivos nulos o compatibles con el estado por defecto", () => {
    const r = validateImportedState({ ...valid(), profile: null, savingsGoal: null, nutrition: { kcal: 1800 } }, ref);
    expect(r.ok && r.applied).toEqual(expect.arrayContaining(["profile", "savingsGoal", "nutrition"]));
  });
});
