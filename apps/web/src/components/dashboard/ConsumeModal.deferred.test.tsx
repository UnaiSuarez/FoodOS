// @vitest-environment jsdom
//
// «Consumir»: confirmación cuando React aplaza el actualizador de mutate().
// ConsumeModal REAL sobre el FoodOSProvider REAL, con sesión contra un servidor
// SIMULADO (sin red). Datos ficticios.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { InventoryItem } from "@foodos/types";
import { FoodOSProvider, useFoodOS } from "@/lib/state";
import { remote } from "@/lib/data-layer";
import { ConsumeModal } from "./ConsumeModal";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const clientHolder: { client: unknown } = vi.hoisted(() => ({ client: null }));
vi.mock("@/lib/supabase", () => ({ hasSupabaseConfig: () => true, getSupabase: () => clientHolder.client }));

const USER_ID = "user-ficticio-consumo";
const NAME = "Arroz cocido ficticio";

type Row = Record<string, unknown>;

/** Servidor simulado: lecturas fijas, escrituras anotadas. `gate` retiene todas
    las consultas, y con ellas la hidratación (gate de mutaciones cerrado). */
function fakeServer(gate: Promise<void>) {
  const writes: { table: string; rows: Row[] }[] = [];
  const reads: Record<string, unknown> = {
    user_profiles: null,
    almacenes: [
      { id: "a1", name: "Nevera", type: "fridge" },
      { id: "a2", name: "Congelador", type: "freezer" },
      { id: "a3", name: "Despensa", type: "pantry" },
    ],
    shopping_lists: [{ id: "list-1" }],
    inventory_items: [{
      id: "00000000-0000-4000-8000-000000000001", name: NAME, quantity: 1000, unit: "g", expiry_date: "2099-01-01",
      price_estimate: 1, kcal_per_100: 130, protein_per_100: 3, carbs_per_100: 28, fat_per_100: 0.5, almacen_id: "a3",
    }],
  };
  function from(table: string) {
    const builder: Record<string, unknown> = {};
    for (const verb of ["select", "eq", "neq", "in", "is", "not", "gte", "lte", "order", "limit", "range", "maybeSingle", "single", "update", "delete"]) builder[verb] = () => builder;
    for (const verb of ["upsert", "insert"]) builder[verb] = (payload: Row | Row[]) => { writes.push({ table, rows: [payload].flat() }); return builder; };
    builder.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      gate.then(() => ({ data: reads[table] ?? [], error: null })).then(resolve, reject);
    return builder;
  }
  const session = { user: { id: USER_ID } };
  const channel = { on: () => channel, subscribe: (cb: (s: string) => void) => { queueMicrotask(() => cb("SUBSCRIBED")); return channel; } };
  const client = {
    from,
    // Sin la función de protección del plan: el cliente usa el envío directo.
    rpc: async () => ({ data: null, error: { code: "PGRST202", message: "función no disponible en el servidor simulado" } }),
    channel: () => channel,
    removeChannel: async () => "ok",
    auth: {
      getSession: async () => ({ data: { session } }),
      onAuthStateChange: (cb: (event: string, s: typeof session) => void) => {
        queueMicrotask(() => cb("INITIAL_SESSION", session));
        return { data: { subscription: { unsubscribe() {} } } };
      },
      signOut: async () => ({ error: null }),
    },
  };
  /** Filas distintas que el servidor ha recibido en una tabla (última versión por id). */
  const received = (table: string) => [...new Map(writes.filter((w) => w.table === table).flatMap((w) => w.rows).map((r) => [r.id, r])).values()];
  return { client, received };
}

function resetRemote() {
  const r = remote as unknown as Record<string, unknown>;
  for (const timer of ["pushTimer", "pushRetryTimer", "waterRetryTimer"]) {
    if (r[timer]) clearTimeout(r[timer] as ReturnType<typeof setTimeout>);
    r[timer] = null;
  }
  Object.assign(r, {
    client: null, user: null, sessionEpoch: 0, almacenIdByName: {}, shoppingListId: null, activePush: null, pushQueued: null,
    explicitSignOutInProgress: false, userMutationsAllowed: false, waterPending: new Map(), activeWaterWorker: null,
    waterHasError: false, realtimeGeneration: 0, realtimePendingTeardown: Promise.resolve(),
  });
  remote.onPushError = null;
  remote.onStatusChange = null;
  remote.onUnsyncedWrite = null;
  localStorage.clear();
  sessionStorage.clear();
}

type Ctx = ReturnType<typeof useFoodOS>;
let container: HTMLDivElement;
let root: Root | null = null;
let holder: { current: Ctx | null };

function Capture() {
  const ctx = useFoodOS();
  holder.current = ctx;
  return null;
}

const tick = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
async function untilReady() {
  for (let i = 0; i < 50 && holder.current!.hydrationScope?.phase !== "ready"; i++) await tick();
  expect(holder.current!.hydrationScope?.phase).toBe("ready");
}

/** Espera (dentro de act) a que el envío diferido llegue al servidor simulado. */
async function untilReceived(server: ReturnType<typeof fakeServer>) {
  for (let i = 0; i < 80 && server.received("food_log").length === 0; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  expect(server.received("food_log")).toHaveLength(1);
}

const MODAL_ITEM: InventoryItem = {
  id: "00000000-0000-4000-8000-000000000001", name: NAME, qty: 1000, unit: "g", storage: "Despensa", expires: "2099-01-01",
  price: 1, kcal: 130, protein: 3, carbs: 28, fat: 0.5,
};

async function render(ui: React.ReactNode) {
  await act(async () => { root!.render(<FoodOSProvider><Capture />{ui}</FoodOSProvider>); });
}

const input = (label: string, type: string) =>
  Array.from(container.querySelectorAll("label")).find((l) => l.textContent?.includes(label))!.querySelector<HTMLInputElement>(`input[type="${type}"]`)!;
function setValue(el: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function fill(weighed: boolean) {
  if (weighed) act(() => { input("He pesado", "checkbox").click(); });
  setValue(input(weighed ? "Gramos pesados" : "Cantidad (g)", "number"), "233.45");
}
const registerButton = () => Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Registrar consumo")!;
const press = () => act(() => { registerButton().click(); });
/** Otra actualización de estado cualquiera, ajena al consumo. */
const otherUpdate = () => holder.current!.mutate((d) => { d.inventory.push({ ...MODAL_ITEM, id: "00000000-0000-4000-8000-000000000002", name: "Otro alimento ficticio" }); });

function expectOneConsumption(weighed: boolean) {
  const { foodLog, inventory } = holder.current!.state;
  expect(foodLog.filter((e) => e.name === NAME).map((e) => e.qty)).toEqual([233.45]);
  expect(inventory.find((i) => i.id === MODAL_ITEM.id)!.qty).toBe(766.55);
  expect(foodLog[0].quantityConfidence).toEqual(weighed ? { level: "high", declaredGrams: 233.45 } : undefined);
}

beforeEach(() => {
  resetRemote();
  holder = { current: null };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => { root!.unmount(); });
  root = null;
  container.remove();
  resetRemote();
});

describe.each([
  { mode: "estimado", weighed: false },
  { mode: "pesado", weighed: true },
])("ConsumeModal — confirmación con otra actualización en cola ($mode)", ({ weighed }) => {
  async function openReady(onClose: () => void) {
    const server = fakeServer(Promise.resolve());
    clientHolder.client = server.client;
    await render(null);
    await untilReady();
    await render(<ConsumeModal item={MODAL_ITEM} onClose={onClose} />);
    fill(weighed);
    return server;
  }

  it("dos pulsaciones seguidas dejan una sola entrada de 233,45 g y 766,55 g de stock, también en el servidor", async () => {
    const onClose = vi.fn();
    const server = await openReady(onClose);
    act(() => {
      otherUpdate();
      registerButton().click();
      registerButton().click();
    });

    expectOneConsumption(weighed);
    expect(onClose).toHaveBeenCalledTimes(1);
    await untilReceived(server);
    expect(server.received("inventory_items").find((r) => r.id === MODAL_ITEM.id)).toMatchObject({ quantity: 766.55 });
  });

  it("con la interfaz renderizada entre pulsaciones, la primera se da por registrada y la segunda no escribe", async () => {
    const onClose = vi.fn();
    await openReady(onClose);
    act(() => { otherUpdate(); });
    press();
    expect(container.textContent).not.toContain("No se pudo registrar");
    expect(onClose).toHaveBeenCalledTimes(1);
    press();

    expectOneConsumption(weighed);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("si el primer intento se bloquea de verdad no escribe nada, y el reintento registra una sola vez", async () => {
    let openGate!: () => void;
    const server = fakeServer(new Promise<void>((resolve) => { openGate = resolve; }));
    clientHolder.client = server.client;
    const onClose = vi.fn();
    await render(null);
    await render(<ConsumeModal item={MODAL_ITEM} onClose={onClose} />);
    await tick();
    fill(weighed);
    expect(holder.current!.hydrationScope?.phase).toBe("loading");

    press();
    // El motivo en el propio diálogo solo existe en el modo pesado; en el estimado avisa el toast del proveedor.
    if (weighed) expect(container.textContent).toContain("No se pudo registrar ahora mismo");
    expect(holder.current!.state.foodLog).toHaveLength(0);
    expect(server.received("food_log")).toHaveLength(0);
    expect(onClose).not.toHaveBeenCalled();

    openGate();
    await untilReady();
    expect(holder.current!.state.inventory.find((i) => i.id === MODAL_ITEM.id)!.qty).toBe(1000);
    act(() => {
      otherUpdate();
      registerButton().click();
      registerButton().click();
    });

    expectOneConsumption(weighed);
    expect(onClose).toHaveBeenCalledTimes(1);
    await untilReceived(server);
  });
});
