// @vitest-environment jsdom
//
// Tarjeta de comparación sobre el FoodOSProvider y el data-layer REALES; el
// servidor es un MODELO en memoria (SIMULADO) con dos cuentas ficticias. Lo que
// demuestra: abrir la tarjeta, releer, actualizar la vista y cambiar de cuenta
// no producen escrituras atribuibles a la comparación (ni en el servidor, ni en
// la cola de salida, ni en localStorage). No es Postgres: la misma comprobación
// contra el stack real está en e2e-stack/comparison.stack.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { FoodLogEntry, PhysicalProfile } from "@foodos/types";
import { FoodOSProvider, useFoodOS } from "@/lib/state";
import { remote } from "@/lib/data-layer";
import * as outbox from "@/lib/outbox";
import { diary, ledger, profile, weights } from "@/lib/nutrition-v4-comparison.fixtures";
import { buildExternalLogEntry } from "@/lib/food-log-entries";
import { NutritionV4ComparisonPanel } from "./NutritionV4ComparisonPanel";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const clientHolder: { client: unknown } = vi.hoisted(() => ({ client: null }));
vi.mock("@/lib/supabase", () => ({
  hasSupabaseConfig: () => true,
  getSupabase: () => clientHolder.client,
  PLAN_PROTOCOL_CLIENT_INFO: "foodos-web plan-protocol/1",
}));

const NOW = new Date("2026-11-20T12:00:00");
const REF = "2026-11-20";
const A = "user-a";
const B = "user-b";

type Row = Record<string, unknown>;
interface Account { profile: PhysicalProfile; tables: Record<string, Row[]> }

function account(p: PhysicalProfile, diaryDays: number): Account {
  return {
    profile: p,
    tables: {
      food_log: diary(p, diaryDays, undefined, REF).map((e: FoodLogEntry) => ({
        user_id: "", id: e.id, log_date: e.date, created_at: `${e.date}T12:00:00Z`, item_name: e.name, quantity_g: e.qty,
        kcal: e.kcal, protein_g: e.protein, carbs_g: e.carbs, fat_g: e.fat, source: e.source,
        client_meta: { qty: e.qty, unit: e.unit, time: e.time, mealType: e.mealType, nutrientStatus: e.nutrientStatus, foodStateConfidence: e.foodStateConfidence, quantityConfidence: e.quantityConfidence },
      })),
      weight_log: weights(29, 0.03, REF).map((w) => ({ log_date: w.date, kg: w.kg })),
      nutrition_goals: Object.entries(ledger(p, 29, REF)).map(([date, g]) => ({
        goal_date: date, kcal_target: g.kcal, protein_target_g: g.protein, carbs_target_g: g.carbs, fat_target_g: g.fat, mode: g.mode, calculation_version: g.calculationVersion,
      })),
    },
  };
}

function profileRow(p: PhysicalProfile): Row {
  return {
    mascot_id: "zana", weekly_food_budget: 70, age: p.age, sex: p.sex, height_cm: p.heightCm, weight_kg: p.weightKg,
    body_fat_pct: null, body_fat_source: null, activity_level: p.activityLevel, goal: p.goal, gym_days: p.gymDays,
    allergies: [], excluded_foods: [], target_weight_kg: null, experience_level: null, equipment_access: null,
    activity_model_version: "legacy_total_pal",
    extra_state: { adaptiveKcalOffsetKcal: p.adaptiveKcalOffsetKcal ?? 0, adaptiveCalibrationStartedAt: null, lastTargetChangedAt: null, lastCalculationEngineVersion: "nutrition-v3.1" },
  };
}

function makeClient(accounts: Record<string, Account>, initialUser: string) {
  let authCb: ((e: string, s: { user: { id: string } } | null) => void) | null = null;
  const writes: string[] = [];
  const reads: string[] = [];
  const holds = new Map<string, Promise<void>>();
  let current = initialUser;
  // Escrituras del diario: el modelo las aplica (upsert/delete) para que la relectura vea el resultado.
  const diaryServer: { hold: Promise<void> | null; failDeletes: boolean } = { hold: null, failDeletes: false };

  function builder(table: string) {
    let op = "select";
    let single = false;
    let counted = false;
    let range: [number, number] | null = null;
    let limit: number | null = null;
    let user = current;
    let payload: Row[] = [];
    let ids: string[] = [];
    const filters: Array<(r: Row) => boolean> = [];
    const write = (kind: string) => { op = kind; writes.push(`${table}:${kind}`); return b; };
    const b: Record<string, unknown> = {
      upsert: (p: Row | Row[]) => { payload = Array.isArray(p) ? p : [p]; return (write("upsert") as unknown); }, update: () => write("update"), insert: () => write("insert"), delete: () => write("delete"),
      select: (_c?: string, o?: { count?: string }) => { counted = o?.count === "exact"; return b; },
      eq: (c: string, v: unknown) => { if (c === "user_id") user = String(v); return b; },
      gte: (c: string, v: string) => { filters.push((r) => String(r[c]) >= v); return b; },
      lte: (c: string, v: string) => { filters.push((r) => String(r[c]) <= v); return b; },
      order: () => b, in: (_c: string, v: string[]) => { ids = v; return b; },
      limit: (n: number) => { limit = n; return b; },
      range: (from: number, to: number) => { range = [from, to]; return b; },
      maybeSingle: () => { single = true; return b; },
      single: () => { single = true; return b; },
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
        const run = async () => {
          if (op !== "select") {
            if (table === "food_log" && accounts[user]) {
              await diaryServer.hold;
              const rows = accounts[user].tables.food_log;
              if (op === "upsert") for (const r of payload) { const k = rows.findIndex((x) => x.id === r.id); if (k >= 0) rows[k] = { ...rows[k], ...r }; else rows.push(r); }
              if (op === "delete") {
                if (diaryServer.failDeletes) return { data: null, error: { message: "fallo ficticio" } };
                accounts[user].tables.food_log = rows.filter((x) => !ids.includes(String(x.id)));
              }
            }
            return { data: null, error: null };
          }
          reads.push(`${table}:${user}${counted ? ":count" : ""}`);
          if (table === "user_profiles") { await holds.get(user); return { data: accounts[user] ? profileRow(accounts[user].profile) : null, error: null }; }
          if (table === "almacenes") return { data: [{ id: "a1", name: "Nevera", type: "fridge" }, { id: "a2", name: "Congelador", type: "freezer" }, { id: "a3", name: "Despensa", type: "pantry" }], error: null };
          if (table === "shopping_lists") return { data: single ? { id: "list-1" } : [{ id: "list-1" }], error: null };
          let rows = (accounts[user]?.tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
          const count = rows.length;
          if (range) rows = rows.slice(range[0], range[1] + 1);
          if (limit !== null) rows = rows.slice(0, limit);
          return { data: single ? rows[0] ?? null : rows, error: null, count: counted ? count : null };
        };
        return run().then(resolve, reject);
      },
    };
    return b;
  }

  const client = {
    writes, reads, holds, diaryServer,
    from: (t: string) => builder(t),
    async rpc(name: string, args: { p_goal_date: string | null }) {
      if (name !== "fn_plan_state_read") writes.push(`rpc:${name}`);
      return { data: { protocol: 1, serverDate: REF, offset: accounts[current]?.profile.adaptiveKcalOffsetKcal ?? 0, calibrationStartedAt: null, lastTargetChangedAt: null, engineVersion: "nutrition-v3.1", goal: null, conflicts: [], requested: args.p_goal_date }, error: null };
    },
    channel: () => { const ch = { on: () => ch, subscribe: (cb: (s: string) => void) => { queueMicrotask(() => cb("SUBSCRIBED")); return ch; } }; return ch; },
    removeChannel: async () => {},
    auth: {
      getSession: async () => ({ data: { session: { user: { id: current } } } }),
      onAuthStateChange: (cb: typeof authCb) => {
        authCb = cb;
        queueMicrotask(() => authCb?.("INITIAL_SESSION", { user: { id: current } }));
        return { data: { subscription: { unsubscribe() {} } } };
      },
      signOut: async () => ({ error: null }),
    },
    switchTo: (id: string) => { current = id; authCb?.("SIGNED_IN", { user: { id } }); },
  };
  return client;
}

const accounts = () => ({
  [A]: account(profile({ adaptiveKcalOffsetKcal: -100 }), 28),
  [B]: account(profile({ sex: "female", weightKg: 61, heightCm: 165, goal: "fat_loss", gymDays: [2, 4] }), 6),
});

type Ctx = ReturnType<typeof useFoodOS>;
const holder: { current: Ctx | null } = { current: null };
function Capture() { holder.current = useFoodOS(); return null; }

let container: HTMLDivElement;
let root: Root | null = null;

function resetRemote() {
  remote.resetSessionState();
  const r = remote as unknown as Record<string, unknown>;
  r.client = null; r.user = null; r.sessionEpoch = 0; r.shoppingListId = null; r.explicitSignOutInProgress = false;
  remote.onPushError = null; remote.onStatusChange = null; remote.onUnsyncedWrite = null; remote.onPlanReadback = null;
  localStorage.clear(); sessionStorage.clear();
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); resetRemote(); holder.current = null; container = document.createElement("div"); document.body.appendChild(container); });
afterEach(() => {
  if (root) { act(() => { root!.unmount(); }); root = null; }
  container.remove(); vi.useRealTimers(); vi.restoreAllMocks(); resetRemote();
});

async function settle(ms = 20_000, step = 100) {
  for (let t = 0; t < ms; t += step) await act(async () => { await vi.advanceTimersByTimeAsync(step); });
}
async function mount() {
  const client = makeClient(accounts(), A);
  clientHolder.client = client;
  root = createRoot(container);
  await act(async () => { root!.render(<FoodOSProvider><Capture /><NutritionV4ComparisonPanel /></FoodOSProvider>); await vi.advanceTimersByTimeAsync(0); });
  await settle();
  return client;
}
async function click(text: string) {
  const b = Array.from(container.querySelectorAll("button")).find((x) => x.textContent === text);
  if (!b) throw new Error(`No hay botón «${text}»`);
  await act(async () => { b.click(); await vi.advanceTimersByTimeAsync(0); });
}
const storage = () => JSON.stringify(Object.keys(localStorage).sort().map((k) => [k, localStorage.getItem(k)]));
const text = () => container.textContent ?? "";
const todayKcal = () => container.querySelector('[data-testid="v31-block"] strong')?.textContent ?? "";

describe("NutritionV4ComparisonPanel — solo lectura", () => {
  it("abrir, releer, ocultar y volver a abrir: cero escrituras de servidor, de cola y de almacenamiento", async () => {
    const client = await mount();
    const writesBefore = client.writes.length;
    const storageBefore = storage();
    const stateBefore = JSON.stringify(holder.current!.state);
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const removeItem = vi.spyOn(Storage.prototype, "removeItem");
    const record = vi.spyOn(outbox, "recordMutation");
    const push = vi.spyOn(remote, "schedulePush");

    await click("Calcular comparación");
    await settle();
    expect(text()).toContain("Comparación V3.1 vigente / V4 simulada");
    expect(text()).toContain("Completitud del diario: acreditada");
    expect(container.querySelector('[data-testid="v4-proposal"]')).not.toBeNull();
    await click("Volver a leer");
    await settle();
    await click("Ocultar comparación");
    await click("Calcular comparación");
    await settle();

    expect(client.writes.slice(writesBefore)).toEqual([]);
    expect(setItem).not.toHaveBeenCalled();
    expect(removeItem).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    expect(storage()).toBe(storageBefore);
    expect(JSON.stringify(holder.current!.state)).toBe(stateBefore);
    expect(client.reads).toContain(`food_log:${A}:count`);
  });

  it("no ofrece aplicar, aceptar ni guardar nada", async () => {
    await mount();
    await click("Calcular comparación");
    await settle();
    const card = container.querySelector('[data-testid="v4-comparison"]')!;
    expect(Array.from(card.querySelectorAll("button")).map((b) => b.textContent)).toEqual(["Ocultar comparación", "Volver a leer"]);
    expect(card.querySelectorAll("input, select, textarea, form")).toHaveLength(0);
  });

  /** Mismo recorrido (edición del usuario + cambio de cuenta A→B) con la tarjeta cerrada o abierta. */
  async function journey(openCard: boolean) {
    const client = await mount();
    if (openCard) { await click("Calcular comparación"); await settle(); }
    const writesBefore = client.writes.length;

    // 1) La vista se actualiza por una edición legítima del usuario.
    await act(async () => { holder.current!.mutate((d) => { d.waterLog[REF] = 750; }); await vi.advanceTimersByTimeAsync(0); });
    await settle();

    // 2) Cambio de cuenta, con la carga de B retenida.
    const aKcal = openCard ? todayKcal() : "";
    let release!: () => void;
    client.holds.set(B, new Promise<void>((r) => { release = r; }));
    await act(async () => { client.switchTo(B); await vi.advanceTimersByTimeAsync(0); });
    await settle(1_000);
    const during = openCard ? { text: text(), kcal: todayKcal() } : null;
    await act(async () => { release(); await vi.advanceTimersByTimeAsync(0); });
    await settle();

    const result = {
      writes: client.writes.slice(writesBefore).sort(),
      keys: Object.keys(localStorage).sort(),
      aKcal, during, bKcal: openCard ? todayKcal() : "", text: text(), reads: [...client.reads],
    };
    act(() => { root!.unmount(); });
    root = null;
    resetRemote();
    return result;
  }

  it("con la tarjeta abierta, editar y cambiar de cuenta escribe EXACTAMENTE lo mismo que sin ella", async () => {
    const control = await journey(false);
    const withCard = await journey(true);
    expect(control.writes.length).toBeGreaterThan(0); // el recorrido sí escribe: es la app, no la comparación
    expect(withCard.writes).toEqual(control.writes);
    expect(withCard.keys).toEqual(control.keys);
  });

  it("al cambiar de cuenta no se ve ninguna cifra de A mientras B carga, y después se ven las de B", async () => {
    const r = await journey(true);
    expect(r.aKcal).toMatch(/kcal/);
    expect(r.during!.kcal).toBe("");
    expect(r.during!.text).toContain("Esperando a que la sesión termine de cargar");
    expect(r.bKcal).toMatch(/kcal/);
    expect(r.bKcal).not.toBe(r.aKcal);
    expect(r.reads).toContain(`food_log:${B}:count`);
    expect(r.text).toContain("V4 no decide: falta evidencia.");
  });
});

describe("NutritionV4ComparisonPanel — vuelve a verificar la ventana al cambiar el diario", () => {
  const windowReads = (client: { reads: string[] }) => client.reads.filter((r) => r === `food_log:${A}:count`).length;
  const completeness = () => container.querySelector('[data-testid="v4-completeness"]')?.textContent ?? "";

  /** Sustituye una entrada de la ventana por otra: mismo recuento, identificadores distintos. Sin «Volver a leer». */
  async function replaceOne() {
    const before = holder.current!.state.foodLog;
    const victim = before.find((e) => e.date === REF)!;
    await act(async () => {
      holder.current!.mutate((d) => {
        d.foodLog = d.foodLog.filter((e) => e.id !== victim.id);
        d.foodLog.push(buildExternalLogEntry({ id: "00000000-0000-4000-9000-000000000001", date: REF, time: "14:00", name: "Sustituta ficticia", macros: { kcal: victim.kcal, protein: 30, carbs: 60, fat: 15 }, mealType: "lunch" }));
      });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(holder.current!.state.foodLog).toHaveLength(before.length);
    return victim.id;
  }

  async function openAccredited() {
    const client = await mount();
    await click("Calcular comparación");
    await settle();
    expect(completeness()).toContain("Completitud del diario: acreditada");
    return client;
  }

  it("mientras el servidor no tiene la sustitución es desconocida; al sincronizarse vuelve a leer y la acredita", async () => {
    const client = await openAccredited();
    const reads = windowReads(client);
    let release!: () => void;
    client.diaryServer.hold = new Promise<void>((r) => { release = r; });
    const removed = await replaceOne();
    await settle(5_000);
    expect(windowReads(client)).toBeGreaterThan(reads);
    expect(completeness()).toContain("Completitud del diario: desconocida");
    const during = windowReads(client);
    client.diaryServer.hold = null;
    await act(async () => { release(); await vi.advanceTimersByTimeAsync(0); });
    await settle();
    expect(windowReads(client)).toBeGreaterThan(during);
    expect(completeness()).toContain("Completitud del diario: acreditada");
    expect(completeness()).toContain("28 filas");
    expect(holder.current!.state.foodLog.some((e) => e.id === removed)).toBe(false);
  });

  it("si el servidor no aplica el borrado de la sustituida, relee pero sigue desconocida", async () => {
    const client = await openAccredited();
    const reads = windowReads(client);
    client.diaryServer.failDeletes = true;
    await replaceOne();
    await settle();
    expect(windowReads(client)).toBeGreaterThan(reads);
    expect(completeness()).toContain("Completitud del diario: desconocida");
    expect(completeness()).toMatch(/1 de \d+ filas del servidor en la ventana no están en el diario cargado/);
  });

  it("releer por un cambio del diario no añade escrituras propias de la tarjeta", async () => {
    async function run(openCard: boolean) {
      const client = await mount();
      if (openCard) { await click("Calcular comparación"); await settle(); }
      const from = client.writes.length;
      await replaceOne();
      await settle();
      const out = client.writes.slice(from).sort();
      act(() => { root!.unmount(); }); root = null; resetRemote();
      return out;
    }
    const control = await run(false);
    const withCard = await run(true);
    expect(control).toContain("food_log:delete");
    expect(withCard).toEqual(control);
  });
});

describe("getFoodLogWindowIds — lectura paginada con recuento exacto", () => {
  it("recorre más de 500 filas y solo entonces la declara exacta", async () => {
    const client = await mount();
    const many = Array.from({ length: 1203 }, (_, i) => ({ id: `id-${i}`, log_date: REF }));
    const accs = accounts();
    accs[A].tables.food_log = many;
    const paged = makeClient(accs, A);
    (remote as unknown as Record<string, unknown>).client = paged;
    const out = await remote.getFoodLogWindowIds("2026-10-24", REF);
    expect(out).toMatchObject({ ok: true, exact: true });
    expect(out.ok && out.ids.length).toBe(1203);
    expect(paged.writes).toEqual([]);
    (remote as unknown as Record<string, unknown>).client = client;
  });
});
