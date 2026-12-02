import { describe, expect, it } from "vitest";
import { buildDemoFoodLog, defaultState } from "./state";
import { validateImportedState, inventoryRowId } from "./import-validation";
import { ensureUuid } from "./utils";

const ref = defaultState as unknown as Record<string, unknown>;
const item = (over: Record<string, unknown> = {}) => ({ id: "a", name: "Arroz", qty: 1, unit: "kg", storage: "Despensa", expires: "2030-01-01", price: 1, kcal: 350, protein: 7, ...over });
const valid = (over: Record<string, unknown> = {}) => ({ ...structuredClone(ref), inventory: [item()], ...over });

describe("validateImportedState (E17-02)", () => {
  it("acepta un export válido y lo copia entero, sin ignorar nada", () => {
    const r = validateImportedState(valid(), ref);
    expect(r.ok).toBe(true);
    if (r.ok) { expect(r.ignored).toEqual([]); expect(r.clean.inventory).toHaveLength(1); }
  });

  it("las exportaciones válidas con datos reales de cada lista siguen importándose", () => {
    const full = valid({
      cart: [{ id: "c1", name: "Leche", qty: 2, unit: "L", price: 1.2, store: "Mercadona", checked: false }],
      foodLog: buildDemoFoodLog((n) => `2026-10-${String(20 - n).padStart(2, "0")}`),
      expenses: [{ id: "e1", amount: 12.5, category: "Comida", description: "x", date: "2026-10-01", type: "expense" }],
      incomeSources: [{ id: "i1", name: "Nómina", amount: 1000, frequency: "monthly", dayOfMonth: 1, active: true }],
      recurringExpenses: [{ id: "r1", name: "Alquiler", amount: 500, frequency: "monthly", category: "Casa", active: true }],
      weightLog: [{ date: "2026-10-01", kg: 80.2 }],
      customRecipes: [{ id: "rc1", title: "Guiso", ingredients: [{ name: "Pollo", quantity: 200, unit: "g" }], kcal: 500, protein: 40, carbs: 40, fat: 10, cost: 3, image: "", time: 20, servings: 1, difficulty: "fácil", tags: [], steps: [] }],
      plannerQuickMeals: [{ id: "q1", name: "Tostada", kcal: 300, protein: 9, carbs: 30, fat: 12, cost: 0 }],
      routines: [{ id: "ro1", name: "Fuerza", goal: "general", exercises: [], estimatedMinutes: 40, createdAt: "2026-10-01T00:00:00Z" }],
      mealPlan: { "2026-10-20": { breakfast: "rc1", dinner: "q1" } },
      waterLog: { "2026-10-20": 1500 },
      stepsLog: { "2026-10-20": 6000 },
      profile: { age: 32, sex: "male", heightCm: 178, weightKg: 80, bodyFatPct: null, activityLevel: "moderate", goal: "fat_loss", gymDays: [1, 3, 5], allergies: [], excludedFoods: [] },
      savingsGoal: { name: "Viaje", targetAmount: 800 },
      lastAdjustmentDecisionAt: "2026-10-10",
    });
    const r = validateImportedState(full, ref);
    expect(r.ok && r.ignored).toEqual([]);
  });

  it("rechaza lo que no es un objeto o no tiene inventario", () => {
    for (const bad of [null, 5, "x", [], { foo: 1 }, { inventory: "no" }]) expect(validateImportedState(bad, ref).ok).toBe(false);
  });

  it("un registro de inventario sin nombre (o con nombre vacío) invalida el archivo entero", () => {
    const sinNombre = item(); delete (sinNombre as Record<string, unknown>).name;
    for (const bad of [sinNombre, item({ name: "   " }), item({ name: 5 }), item({ qty: "mucho" }), item({ id: 3 }), item({ unit: null })]) {
      const r = validateImportedState(valid({ inventory: [item(), bad] }), ref);
      expect(r.ok).toBe(false);
    }
    expect(validateImportedState(valid({ inventory: [null] }), ref).ok).toBe(false);
  });

  it("storage: falta o no es una ubicación admitida → rechaza el archivo con un aviso claro", () => {
    const sinStorage = item(); delete (sinStorage as Record<string, unknown>).storage;
    for (const bad of [sinStorage, item({ storage: "Frigorífico" }), item({ storage: "nevera" }), item({ storage: "" }), item({ storage: null }), item({ storage: 3 })]) {
      const r = validateImportedState(valid({ inventory: [item(), bad] }), ref);
      expect(r.ok).toBe(false);
      if (!r.ok) { expect(r.reason).toContain("ubicación válida"); expect(r.reason).toContain("Nevera, Congelador, Despensa"); }
    }
  });

  const rechaza = (bad: Record<string, unknown>, aviso: RegExp) => {
    const r = validateImportedState(valid({ inventory: [item(), bad] }), ref);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(aviso);
  };
  const acepta = (over: Record<string, unknown>) => expect(validateImportedState(valid({ inventory: [item(over)] }), ref).ok).toBe(true);

  it("cantidad: negativa, en texto, infinita o fuera del rango de numeric(10,2) → rechaza", () => {
    for (const qty of [-1, -0.01, "3", null, 1e9, 100_000_000, 99_999_999.999, 1e308]) rechaza(item({ qty }), /cantidad no válida/);
    expect(validateImportedState(valid({ inventory: [{ id: "a", name: "Arroz", unit: "kg", storage: "Despensa" }] }), ref).ok).toBe(false); // sin cantidad
    for (const qty of [0, 0.5, 250, 99_999_999.99]) acepta({ qty });
  });

  it("caducidad: una fecha que no existe en el calendario o con otro formato → rechaza; vacía, nula o ausente se tolera", () => {
    for (const expires of ["2026-02-30", "2026-13-01", "2026-00-10", "2027-02-29", "2026-1-5", "mañana", "01/10/2026", 20261001, true]) rechaza(item({ expires }), /caducidad no válida/);
    for (const expires of ["2026-10-01", "2028-02-29", "", null]) acepta({ expires });
    const sinExpires = item(); delete (sinExpires as Record<string, unknown>).expires;
    expect(validateImportedState(valid({ inventory: [sinExpires] }), ref).ok).toBe(true);
  });

  it("precio: en texto, negativo o fuera de rango de numeric(8,2) → rechaza; nulo o ausente se tolera", () => {
    for (const price of ["2,80", "3", -1, 1_000_000, 1e9, {}, []]) rechaza(item({ price }), /precio no válido/);
    for (const price of [0, 2.8, 999_999.99, null]) acepta({ price });
  });

  it("kcal, proteína y demás nutrientes: tipo y rango (numeric(7,2) y numeric(6,2))", () => {
    for (const kcal of ["350", -5, 100_000]) rechaza(item({ kcal }), /kcal no válidas/);
    for (const protein of ["7", -1, 10_000]) rechaza(item({ protein }), /proteína no válido/);
    for (const key of ["carbs", "fat", "fiber", "salt", "sugars"]) { rechaza(item({ [key]: "x" }), new RegExp(`${key} no válido`)); rechaza(item({ [key]: 10_000 }), new RegExp(`${key} no válido`)); acepta({ [key]: 12.5 }); }
    for (const kcal of [0, 99_999.99, null]) acepta({ kcal });
  });

  it("tamaño de unidad, dimensión, marca, imagen y alérgenos", () => {
    rechaza(item({ unitSize: "100" }), /tamaño de unidad no válido/);
    rechaza(item({ unitSize: 1_000_000 }), /tamaño de unidad no válido/);
    rechaza(item({ unitSizeUnit: "kg" }), /unidad de tamaño no válida/);
    rechaza(item({ brand: 5 }), /marca no válida/);
    rechaza(item({ imageUrl: 5 }), /imagen no válida/);
    rechaza(item({ allergenTags: ["gluten", 3] }), /alérgenos no válidos/);
    acepta({ unitSize: 500, unitSizeUnit: "g", brand: "Hacendado", imageUrl: "https://x/y.png", allergenTags: ["gluten"] });
  });

  it("un archivo ANTIGUO con los campos opcionales ausentes o nulos se importa tal cual, sin inventar valores", () => {
    const minimo = { id: "viejo-1", name: "Lentejas", qty: 2, unit: "kg", storage: "Despensa" };
    const conNulos = { ...minimo, expires: null, price: null, kcal: null, protein: null, carbs: null, fat: null, fiber: null, salt: null, sugars: null, unitSize: null, unitSizeUnit: null, brand: null, imageUrl: null, allergenTags: null };
    for (const registro of [minimo, conNulos]) {
      const r = validateImportedState({ inventory: [registro] }, ref);
      expect(r.ok).toBe(true);
      if (r.ok) { expect(r.clean.inventory).toEqual([registro]); expect(r.ignored).toEqual([]); }
    }
  });

  const U1 = "123e4567-e89b-42d3-a456-426614174000";

  it("identificadores: dos alimentos con el MISMO id → rechaza el archivo entero, nombra a los dos y no elige ninguno", () => {
    for (const id of [U1, "viejo-1"]) {
      const r = validateImportedState(valid({ inventory: [item({ id, name: "Arroz" }), item({ id, name: "Lentejas" })] }), ref);
      expect(r.ok).toBe(false);
      if (!r.ok) { expect(r.reason).toContain("«Arroz»"); expect(r.reason).toContain("«Lentejas»"); expect(r.reason).toContain("mismo identificador"); }
    }
  });

  it("identificadores: dos uuid que solo difieren en mayúsculas coinciden (PostgreSQL no distingue) → rechaza", () => {
    const r = validateImportedState(valid({ inventory: [item({ id: U1.toLowerCase(), name: "Arroz" }), item({ id: U1.toUpperCase(), name: "Lentejas" })] }), ref);
    expect(r.ok).toBe(false);
  });

  it("identificadores: dos ids distintos que coinciden tras la normalización de la sincronización (ensureUuid) → rechaza", () => {
    // un id antiguo no-uuid y el uuid determinista al que se convierte
    const antiguo = "viejo-1";
    expect(inventoryRowId(antiguo)).toBe(ensureUuid(antiguo).toLowerCase());
    const r = validateImportedState(valid({ inventory: [item({ id: antiguo, name: "Arroz" }), item({ id: ensureUuid(antiguo).toUpperCase(), name: "Lentejas" })] }), ref);
    expect(r.ok).toBe(false);
  });

  it("identificadores: los ids antiguos y los uuid que son únicos tras normalizar se siguen aceptando", () => {
    const r = validateImportedState(valid({ inventory: [item({ id: "viejo-1" }), item({ id: "viejo-2" }), item({ id: "7" }), item({ id: U1 }), item({ id: "223e4567-e89b-42d3-a456-426614174000" })] }), ref);
    expect(r.ok).toBe(true);
    expect(r.ok && (r.clean.inventory as unknown[]).length).toBe(5);
  });
  it("el aviso nombra el alimento y el campo", () => {
    const r = validateImportedState(valid({ inventory: [item({ name: "Arroz basmati", qty: -3 })] }), ref);
    expect(!r.ok && r.reason).toContain("«Arroz basmati»");
    expect(!r.ok && r.reason).toContain("cantidad no válida");
  });
  it("storage: las tres ubicaciones admitidas se aceptan", () => {
    for (const storage of ["Nevera", "Congelador", "Despensa"]) expect(validateImportedState(valid({ inventory: [item({ storage })] }), ref).ok).toBe(true);
  });
  it("un perfil numérico, de texto o incompleto se ignora; un perfil nulo o completo se admite", () => {
    for (const bad of [5, "perfil", [], { age: 30 }, { age: 30, heightCm: 170, weightKg: "70", sex: "male", goal: "x", activityLevel: "y" }]) {
      const r = validateImportedState(valid({ profile: bad }), ref);
      expect(r.ok && r.ignored).toEqual(["profile"]);
      expect(r.ok && "profile" in r.clean).toBe(false);
    }
    expect(validateImportedState(valid({ profile: null }), ref).ok).toBe(true);
  });

  it("descarta campos de tipo equivocado SIN aplicarlos y cuenta cuáles", () => {
    const r = validateImportedState(valid({ mealPlan: 5, weeklyBudget: "mucho", cart: "x", nutrition: 3, waterLog: { a: "x" } }), ref);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.ignored.sort()).toEqual(["cart", "mealPlan", "nutrition", "waterLog", "weeklyBudget"]);
      for (const k of ["mealPlan", "weeklyBudget", "cart", "nutrition", "waterLog"]) expect(r.clean).not.toHaveProperty(k);
    }
  });

  it("no copia campos desconocidos", () => {
    const r = validateImportedState(valid({ campoNuevo: { a: 1 } }), ref);
    expect(r.ok && r.ignored).toEqual(["campoNuevo"]);
    expect(r.ok && "campoNuevo" in r.clean).toBe(false);
  });

  it("las listas de registros exigen sus campos mínimos; si no, solo se ignora ESA lista", () => {
    const r = validateImportedState(valid({ foodLog: [null, 3], cart: [{ id: "c", qty: 1 }], customRecipes: [{ id: "r", title: "", ingredients: [] }] }), ref);
    expect(r.ok && r.ignored.sort()).toEqual(["cart", "customRecipes", "foodLog"]);
  });

  it("bloquea claves de contaminación de prototipo, también anidadas", () => {
    const evil = JSON.parse('{"inventory":[],"settings":{"a":{"__proto__":{"polluted":true}}}}');
    expect(validateImportedState(evil, ref).ok).toBe(false);
    const evil2 = JSON.parse('{"inventory":[],"__proto__":{"polluted":true}}');
    expect(validateImportedState(evil2, ref).ok).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
