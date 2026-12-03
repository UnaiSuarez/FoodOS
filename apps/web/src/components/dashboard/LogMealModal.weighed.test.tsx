// @vitest-environment jsdom
//
// «He pesado esta cantidad (g)» en Registrar comida → Inventario: el modal REAL
// sobre el FoodOSProvider REAL; se pulsan los controles que usaría la persona y
// se inspeccionan diario, inventario y metadatos. Datos ficticios.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { FoodLogEntry, InventoryItem } from "@foodos/types";
import { FoodOSProvider, macrosForQuantity, useFoodOS } from "@/lib/state";
import { sanitizeFoodLogProvenance } from "@/lib/food-log-provenance";
import { buildDiaryIntegrityInput } from "@/lib/nutrition-v4-adapter";
import { evaluateDiaryNutrientCoverageReadOnly } from "@/lib/nutrition-v4-coverage-gateway";
import { INTEGRITY_POLICY } from "@/lib/nutrition-v4-comparison";
import { addDaysToDateKey } from "@/lib/utils";
import { LogMealModal } from "./LogMealModal";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Ctx = ReturnType<typeof useFoodOS>;
let container: HTMLDivElement;
let root: Root | null = null;
let holder: { current: Ctx | null };
let toasts: string[];

function Capture() {
  const ctx = useFoodOS();
  holder.current = ctx;
  return null;
}

async function render(ui: React.ReactNode) {
  await act(async () => {
    root!.render(<FoodOSProvider><Capture />{ui}</FoodOSProvider>);
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function start(seed: (draft: Ctx["state"]) => void) {
  root = createRoot(container);
  await render(null);
  act(() => { holder.current!.mutate(seed); });
  await open();
}

let opened = 0;
/** Abre un modal NUEVO (otro montaje), como al volver a pulsar «Registrar comida». */
async function open() {
  await render(null);
  await render(<LogMealModal key={++opened} onClose={() => { toasts.push("cerrado"); }} />);
}

const RICE: InventoryItem = {
  id: "rice", name: "Arroz cocido ficticio", qty: 1000, unit: "g", storage: "Despensa", expires: "2099-01-01", price: 1,
  kcal: 130, protein: 3, carbs: 28, fat: 0.5, dataSource: "manual",
  nutrientStatus: { kcal: "known_nonzero", protein: "known_nonzero", carbs: "known_nonzero", fat: "known_nonzero" },
  foodStateConfidence: "confirmed",
};
const CHICKEN: InventoryItem = {
  ...RICE, id: "chicken", name: "Pollo cocido ficticio", qty: 300, kcal: 165, protein: 31, carbs: 0.5, fat: 3.6, dataSource: "off",
  nutrientStatus: { kcal: "estimated", protein: "known_nonzero", carbs: "estimated", fat: "known_nonzero" },
  foodStateConfidence: "unknown",
};
const MILK: InventoryItem = { ...RICE, id: "milk", name: "Leche ficticia", qty: 1000, unit: "ml", kcal: 46 };
const FLOUR: InventoryItem = { ...RICE, id: "flour", name: "Harina ficticia", qty: 2, unit: "kg" };
const EGGS: InventoryItem = { ...RICE, id: "eggs", name: "Huevos ficticios", qty: 6, unit: "ud", unitSize: 60 };

function row(item: InventoryItem): HTMLLIElement {
  const found = Array.from(container.querySelectorAll<HTMLLIElement>(".lm-inv-row")).find((li) => li.querySelector(".lm-inv-name")?.textContent === item.name);
  if (!found) throw new Error(`No hay fila de «${item.name}»`);
  return found;
}
const click = (el: Element) => act(() => { (el as HTMLElement).click(); });
const select = (item: InventoryItem) => click(row(item));
const weighBox = (item: InventoryItem) => row(item).querySelector<HTMLInputElement>('input[type="checkbox"]');
const qtyInput = (item: InventoryItem) => row(item).querySelector<HTMLInputElement>(`input[aria-label="Cantidad de ${item.name} (${item.unit})"]`);
const gramsInput = (item: InventoryItem) => Array.from(row(item).querySelectorAll("label")).find((l) => l.textContent?.includes("Gramos pesados"))?.querySelector("input") ?? null;
function type(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function weigh(item: InventoryItem, grams: string) {
  click(weighBox(item)!);
  type(gramsInput(item)!, grams);
}
const register = () => Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.startsWith("Registrar"))!;
const diary = (): FoodLogEntry[] => holder.current!.state.foodLog;
const entryOf = (item: InventoryItem) => diary().find((e) => e.name === item.name)!;
const stock = (item: InventoryItem) => holder.current!.state.inventory.find((i) => i.id === item.id)?.qty;
const seedInventory = (...items: InventoryItem[]) => (d: Ctx["state"]) => { d.inventory = structuredClone(items); d.foodLog = []; };

beforeEach(() => {
  localStorage.clear();
  holder = { current: null };
  toasts = [];
  container = document.createElement("div");
  document.body.appendChild(container);
});
afterEach(() => {
  if (root) { act(() => { root!.unmount(); }); root = null; }
  container.remove();
  localStorage.clear();
});

describe("Registrar comida → Inventario: «He pesado» por alimento", () => {
  it("aparece solo al seleccionar un alimento en gramos, desmarcada", async () => {
    await start(seedInventory(RICE, MILK, FLOUR, EGGS));
    expect(weighBox(RICE)).toBeNull();
    for (const item of [RICE, MILK, FLOUR, EGGS]) select(item);
    expect(weighBox(RICE)!.checked).toBe(false);
    expect(gramsInput(RICE)).toBeNull();
    for (const item of [MILK, FLOUR, EGGS]) expect(weighBox(item), item.unit).toBeNull();
    expect(row(FLOUR).textContent).toContain("solo está disponible con inventario en gramos");
  });

  it("una comida con un alimento pesado y otro estimado: diario, stock y metadatos de cada entrada", async () => {
    await start(seedInventory(RICE, CHICKEN));
    select(RICE);
    select(CHICKEN);
    weigh(RICE, "233,45".replace(",", "."));
    type(qtyInput(CHICKEN)!, "120");
    expect(qtyInput(RICE)).toBeNull(); // marcada: la cantidad estimada deja de mostrarse
    const expected = macrosForQuantity(RICE, 233.45);
    expect(row(RICE).textContent).toContain(`Se registrarán 233.45 g: ${expected.kcal} kcal`);
    click(register());

    expect(diary()).toHaveLength(2);
    expect(entryOf(RICE)).toMatchObject({ source: "inventory", qty: 233.45, unit: "g", ...expected, foodStateConfidence: "confirmed", nutrientStatus: RICE.nutrientStatus });
    expect(entryOf(RICE).quantityConfidence).toEqual({ level: "high", declaredGrams: 233.45 });
    expect(entryOf(CHICKEN)).toMatchObject({ source: "inventory", qty: 120, unit: "g", ...macrosForQuantity(CHICKEN, 120), foodStateConfidence: "unknown", nutrientStatus: CHICKEN.nutrientStatus });
    expect(entryOf(CHICKEN).quantityConfidence).toBeUndefined();
    expect(entryOf(RICE).mealType).toBe(entryOf(CHICKEN).mealType);
    expect(stock(RICE)).toBe(766.55);
    expect(stock(CHICKEN)).toBe(180);
    // Lo que viaja a client_meta y vuelve conserva la declaración exacta.
    expect(sanitizeFoodLogProvenance(JSON.parse(JSON.stringify(entryOf(RICE)))).quantityConfidence).toEqual({ level: "high", declaredGrams: 233.45 });
  });

  it("la declaración no cambia la procedencia ni el estado: solo la confianza en la cantidad", async () => {
    await start(seedInventory(CHICKEN));
    select(CHICKEN);
    type(qtyInput(CHICKEN)!, "100");
    click(register());
    const estimated = entryOf(CHICKEN);
    await start2(seedInventory(CHICKEN));
    select(CHICKEN);
    weigh(CHICKEN, "100");
    click(register());
    const weighed = entryOf(CHICKEN);
    const rest = (e: FoodLogEntry) => ({ ...e, id: undefined, time: undefined, quantityConfidence: undefined });
    expect(rest(weighed)).toEqual(rest(estimated));
    expect(weighed.quantityConfidence).toEqual({ level: "high", declaredGrams: 100 });
  });

  it("más peso que stock: avisa antes con la cantidad y los macros reales, y la entrada queda con confianza baja", async () => {
    await start(seedInventory(CHICKEN, RICE));
    select(CHICKEN);
    select(RICE);
    weigh(CHICKEN, "450");
    weigh(RICE, "200");
    const real = macrosForQuantity(CHICKEN, 300);
    const text = row(CHICKEN).textContent!;
    expect(text).toContain("Solo quedan 300 g, no los 450 g indicados. La cantidad quedará con confianza baja.");
    expect(text).toContain(`Se registrarán 300 g: ${real.kcal} kcal · ${real.protein} g prot · ${real.carbs} g carb · ${real.fat} g grasa.`);
    expect(diary()).toHaveLength(0); // el aviso es previo
    expect(container.querySelector(".lm-macros")!.textContent).toContain(`${real.kcal + macrosForQuantity(RICE, 200).kcal} kcal`);
    click(register());
    expect(entryOf(CHICKEN)).toMatchObject({ qty: 300, ...real });
    expect(entryOf(CHICKEN).quantityConfidence).toEqual({ level: "low" });
    expect(entryOf(RICE).quantityConfidence).toEqual({ level: "high", declaredGrams: 200 });
    expect(stock(CHICKEN)).toBeUndefined();
    expect(stock(RICE)).toBe(800);
  });

  it.each([
    ["", "Indica cuántos gramos has pesado."],
    ["0", "Debe ser mayor que 0."],
    ["-5", "Debe ser mayor que 0."],
    ["12.345", "Usa como máximo 2 decimales"],
  ])("declaración inválida %j: muestra el motivo y no deja registrar nada", async (value, reason) => {
    await start(seedInventory(RICE, CHICKEN));
    select(RICE);
    select(CHICKEN);
    weigh(RICE, value);
    expect(row(RICE).querySelector('[role="alert"]')!.textContent).toContain(reason);
    expect(container.textContent).toContain(`Revisa los gramos pesados de: ${RICE.name}.`);
    expect(register().disabled).toBe(true);
    expect(container.querySelector(".lm-macros")).toBeNull(); // sin totales inventados
    click(register());
    expect(diary()).toHaveLength(0);
    expect(stock(RICE)).toBe(1000);
    expect(stock(CHICKEN)).toBe(300);
    // Corregirla desbloquea.
    type(gramsInput(RICE)!, "12.34");
    expect(register().disabled).toBe(false);
  });

  it("un alimento en otra unidad convive con uno pesado y se registra como siempre", async () => {
    await start(seedInventory(RICE, EGGS, MILK));
    for (const item of [RICE, EGGS, MILK]) select(item);
    weigh(RICE, "150");
    type(qtyInput(EGGS)!, "2");
    type(qtyInput(MILK)!, "200");
    click(register());
    expect(entryOf(RICE).quantityConfidence).toEqual({ level: "high", declaredGrams: 150 });
    expect(entryOf(EGGS)).toMatchObject({ qty: 2, unit: "ud" });
    expect(entryOf(MILK)).toMatchObject({ qty: 200, unit: "ml" });
    expect(entryOf(EGGS).quantityConfidence?.level).not.toBe("high");
    expect(entryOf(MILK).quantityConfidence?.level).not.toBe("high");
    expect([stock(RICE), stock(EGGS), stock(MILK)]).toEqual([850, 4, 800]);
  });

  it("empieza desmarcada al volver a abrir, y al quitar y volver a seleccionar el alimento", async () => {
    await start(seedInventory(RICE));
    select(RICE);
    weigh(RICE, "100");
    click(row(RICE).querySelector('button[aria-label^="Quitar"]')!);
    select(RICE);
    expect(weighBox(RICE)!.checked).toBe(false);
    weigh(RICE, "100");
    await open();
    select(RICE);
    expect(weighBox(RICE)!.checked).toBe(false);
    expect(gramsInput(RICE)).toBeNull();
  });

  it("si un alimento pesado deja de estar en gramos con el modal abierto, no se convierte en estimado", async () => {
    await start(seedInventory(RICE, CHICKEN));
    select(RICE);
    select(CHICKEN);
    weigh(RICE, "100");
    act(() => { holder.current!.mutate((d) => { d.inventory.find((i) => i.id === RICE.id)!.unit = "kg"; }); });
    expect(row(RICE).textContent).toContain("La unidad ha cambiado");
    expect(register().disabled).toBe(true);
  });

  it("si un alimento pesado desaparece del inventario, no se registra la comida a medias", async () => {
    await start(seedInventory(RICE, CHICKEN));
    select(RICE);
    select(CHICKEN);
    weigh(RICE, "100");
    act(() => { holder.current!.mutate((d) => { d.inventory = d.inventory.filter((i) => i.id !== RICE.id); }); });
    click(register());
    expect(diary()).toHaveLength(0);
    expect(stock(CHICKEN)).toBe(300);
    expect(toasts).toEqual([]);
    expect(container.textContent).toContain("No se ha registrado nada.");
    click(register()); // ya sin el desaparecido
    expect(diary().map((e) => e.name)).toEqual([CHICKEN.name]);
  });

  it("tras otro cambio de estado con el modal abierto, la primera pulsación ya se reconoce como registrada", async () => {
    await start(seedInventory(RICE));
    select(RICE);
    weigh(RICE, "100");
    act(() => { holder.current!.mutate((d) => { d.dismissedSuggestions = ["x"]; }); });
    click(register());
    expect(container.textContent).not.toContain("No se pudo registrar");
    expect(toasts).toEqual(["cerrado"]);
    click(register());
    expect(diary()).toHaveLength(1);
  });

  it("dos pulsaciones sobre el mismo modal registran la comida una sola vez", async () => {
    await start(seedInventory(RICE));
    select(RICE);
    weigh(RICE, "100");
    click(register());
    click(register()); // onClose de la prueba no desmonta
    expect(diary()).toHaveLength(1);
    expect(stock(RICE)).toBe(900);
  });
});

/** Reinicia el estado dentro de la misma prueba y abre otro modal. */
async function start2(seed: (draft: Ctx["state"]) => void) {
  await render(null);
  act(() => { holder.current!.mutate(seed); });
  await open();
}

describe("diario ficticio A2 registrado desde el modal: estimado frente a pesado", () => {
  const REF = "2026-11-20";
  const food: InventoryItem = { ...RICE, qty: 1_000_000 };

  async function diaryOfFourWeeks(weighed: boolean): Promise<FoodLogEntry[]> {
    await start(seedInventory(food));
    for (let back = 27; back >= 0; back--) {
      act(() => { holder.current!.mutate((d) => { d.debugDate = addDaysToDateKey(REF, -back); }); });
      await open();
      select(food);
      if (weighed) weigh(food, "1850");
      else type(qtyInput(food)!, "1850");
      click(register());
    }
    return diary();
  }

  function days(entries: FoodLogEntry[]) {
    const report = (from: string, to: string) => {
      const r = evaluateDiaryNutrientCoverageReadOnly(buildDiaryIntegrityInput(entries, { startDateKey: from, endDateKey: to }, {
        dailyReliabilityThreshold: INTEGRITY_POLICY.dailyReliabilityThreshold, provisionalKcalFractionThreshold: INTEGRITY_POLICY.provisionalKcalFractionThreshold,
      }));
      if (r.status !== "evaluated") throw new Error(r.reasons.join(","));
      return { kcal: r.perNutrient.find((n) => n.nutrient === "kcal")!, provisional: r.provisionalDays };
    };
    const r = report(addDaysToDateKey(REF, -27), REF);
    return { fiables: r.kcal.daysWithReliableData, provisionales: r.provisional, ambas: r.kcal.daysWithReliableNonProvisionalData };
  }

  it("pasa de 0 a 28 días que cuentan sin cambiar alimento, kcal, procedencia ni estado", async () => {
    const estimated = structuredClone(await diaryOfFourWeeks(false));
    act(() => { root!.unmount(); });
    root = null;
    localStorage.clear();
    const weighed = await diaryOfFourWeeks(true);

    expect(estimated).toHaveLength(28);
    const rest = (e: FoodLogEntry) => ({ ...e, id: undefined, time: undefined, quantityConfidence: undefined, inventorySnapshot: undefined });
    expect(weighed.map(rest)).toEqual(estimated.map(rest));
    expect(days(estimated)).toEqual({ fiables: 28, provisionales: 28, ambas: 0 });
    expect(days(weighed)).toEqual({ fiables: 28, provisionales: 0, ambas: 28 });
  });
});
