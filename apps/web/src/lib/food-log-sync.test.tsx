// @vitest-environment jsdom
//
// La sincronización del diario sobre el FoodOSProvider y el data-layer REALES;
// el servidor es un MODELO en memoria (SIMULADO) con datos ficticios. La misma
// regresión contra Postgres/PostgREST está en e2e-stack/food-log-sync.stack.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { FoodOSProvider, useFoodOS } from "./state";
import { remote } from "./data-layer";
import { deletionKey, foodLogRowId, pendingFoodLogDeletes, recordFoodLogDeletions, withoutDeletions } from "./food-log-deletions";
import * as outbox from "./outbox";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const clientHolder: { client: unknown } = vi.hoisted(() => ({ client: null }));
vi.mock("./supabase", () => ({
  hasSupabaseConfig: () => true,
  getSupabase: () => clientHolder.client,
  PLAN_PROTOCOL_CLIENT_INFO: "foodos-web plan-protocol/1",
}));

const USER = "user-a";
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
type Row = Record<string, unknown> & { id: string; log_date: string };

/** 502 filas: 497 en fechas recientes y 5 en la fecha del corte (3 entran en las 500, 2 no). */
function seedRows(): Row[] {
  return Array.from({ length: 502 }, (_, i) => ({
    id: uuid(i + 1), user_id: USER, log_date: i < 497 ? `2026-11-${String(20 - (i % 15)).padStart(2, "0")}` : "2026-10-01",
    created_at: "2026-11-20T12:00:00Z", item_name: `fila ${i + 1}`, quantity_g: null,
    kcal: 100, protein_g: 1, carbs_g: 1, fat_g: 1, source: "manual", client_meta: {},
  }));
}

function makeServer() {
  const server = { food: seedRows(), deletes: [] as string[][], failDeletes: 0, failAfter: null as number | null, failTable: null as string | null, hold: null as Promise<void> | null };
  let authCb: ((e: string, s: { user: { id: string } } | null) => void) | null = null;
  function builder(table: string) {
    let op = "select"; let single = false; let limit: number | null = null; let byDate = false; let ids: string[] = []; let payload: Row[] = [];
    const b: Record<string, unknown> = {
      select: () => b, eq: () => b, gte: () => b, lte: () => b, range: () => b,
      order: (c: string) => { if (c === "log_date") byDate = true; return b; },
      limit: (n: number) => { limit = n; return b; },
      maybeSingle: () => { single = true; return b; }, single: () => { single = true; return b; },
      upsert: (p: Row | Row[]) => { op = "upsert"; payload = Array.isArray(p) ? p : [p]; return b; },
      update: () => { op = "update"; return b; }, insert: () => { op = "insert"; return b; },
      delete: () => { op = "delete"; return b; },
      in: (_c: string, v: string[]) => { ids = v; return b; },
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
        let data: unknown = [];
        let error: unknown = null;
        if (table === "food_log") {
          if (op === "upsert") for (const r of payload) { const k = server.food.findIndex((x) => x.id === r.id); if (k >= 0) server.food[k] = { ...server.food[k], ...r }; else server.food.push(r); }
          if (op === "delete") {
            if (server.failDeletes > 0 || (server.failAfter !== null && server.deletes.length >= server.failAfter)) { server.failDeletes--; error = { message: "fallo ficticio" }; }
            else { server.deletes.push(ids); server.food = server.food.filter((r) => !ids.includes(r.id)); }
          }
          if (op === "select") {
            let rows = [...server.food];
            if (byDate) rows.sort((a, c) => c.log_date.localeCompare(a.log_date));
            data = rows.slice(0, limit ?? 1000);
          }
        }
        if (table === "almacenes") data = [{ id: "a1", name: "Nevera", type: "fridge" }, { id: "a2", name: "Congelador", type: "freezer" }, { id: "a3", name: "Despensa", type: "pantry" }];
        if (table === "shopping_lists") data = single ? { id: "list-1" } : [{ id: "list-1" }];
        if (table === "user_profiles") data = null;
        if (server.failTable === table && op !== "select") error = { message: "fallo ficticio de otra tabla" };
        if (server.failTable === table && op === "select") error = { message: "fallo ficticio de otra tabla" };
        const result = { data: op === "select" ? (single && Array.isArray(data) ? null : data) : null, error };
        // Un borrado retenido: la petición ya salió y su respuesta no ha llegado.
        const wait = table === "food_log" && op === "delete" && server.hold ? server.hold : Promise.resolve();
        return wait.then(() => result).then(resolve, reject);
      },
    };
    return b;
  }
  const client = {
    from: (t: string) => builder(t),
    rpc: async () => ({ data: null, error: { code: "PGRST202", message: "sin RPC" } }),
    channel: () => { const ch = { on: () => ch, subscribe: (cb: (s: string) => void) => { queueMicrotask(() => cb("SUBSCRIBED")); return ch; } }; return ch; },
    removeChannel: async () => {},
    auth: {
      getSession: async () => ({ data: { session: { user: { id: USER } } } }),
      onAuthStateChange: (cb: typeof authCb) => { authCb = cb; queueMicrotask(() => authCb?.("INITIAL_SESSION", { user: { id: USER } })); return { data: { subscription: { unsubscribe() {} } } }; },
      signOut: async () => ({ error: null }),
    },
  };
  return { server, client };
}

type Ctx = ReturnType<typeof useFoodOS>;
const holder: { current: Ctx | null } = { current: null };
function Capture() { holder.current = useFoodOS(); return null; }
let container: HTMLDivElement;
let root: Root | null = null;

function resetRemote(clearStorage = true) {
  remote.resetSessionState();
  const r = remote as unknown as Record<string, unknown>;
  r.client = null; r.user = null; r.sessionEpoch = 0; r.shoppingListId = null; r.explicitSignOutInProgress = false;
  remote.onPushError = null; remote.onStatusChange = null; remote.onUnsyncedWrite = null; remote.onPlanReadback = null; remote.onFoodLogDeletionsConfirmed = null;
  if (clearStorage) { localStorage.clear(); sessionStorage.clear(); }
}
beforeEach(() => { vi.useFakeTimers(); resetRemote(); holder.current = null; container = document.createElement("div"); document.body.appendChild(container); });
afterEach(() => { unmount(); container.remove(); vi.useRealTimers(); resetRemote(); });

function unmount() { if (root) { act(() => { root!.unmount(); }); root = null; } }
async function settle(ms = 20_000) { for (let t = 0; t < ms; t += 100) await act(async () => { await vi.advanceTimersByTimeAsync(100); }); }
async function mount(client: unknown) {
  clientHolder.client = client;
  root = createRoot(container);
  await act(async () => { root!.render(<FoodOSProvider><Capture /></FoodOSProvider>); await vi.advanceTimersByTimeAsync(0); });
  await settle();
}
async function mutate(fn: Parameters<Ctx["mutate"]>[0]) {
  await act(async () => { holder.current!.mutate(fn); await vi.advanceTimersByTimeAsync(0); });
}
const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id).sort();
const ALL = ids(seedRows());

describe("diario con más filas de las que se cargan", () => {
  it("conserva las 502 filas tras sincronizar cambios ajenos al diario", async () => {
    const { server, client } = makeServer();
    await mount(client);
    expect(holder.current!.state.foodLog).toHaveLength(500);
    await mutate((d) => { d.settings.expiryWarnDays = 5; });
    await settle();
    await mutate((d) => { d.settings.expiryWarnDays = 6; });
    await settle();
    expect(ids(server.food)).toEqual(ALL);
    expect(server.deletes).toEqual([]);
  });

  it("borrar una entrada borra exactamente esa y no vuelve al recargar", async () => {
    const { server, client } = makeServer();
    await mount(client);
    const target = holder.current!.state.foodLog[0].id;
    await mutate((d) => { d.foodLog = d.foodLog.filter((e) => e.id !== target); });
    await settle();
    expect(ids(server.food)).toEqual(ALL.filter((i) => i !== target));
    unmount(); resetRemote(false);
    await mount(client);
    expect(holder.current!.state.foodLog.some((e) => e.id === target)).toBe(false);
    expect(server.food).toHaveLength(501);
  });

  it("si el borrado falla se reintenta, también después de recargar", async () => {
    const { server, client } = makeServer();
    await mount(client);
    const target = holder.current!.state.foodLog[0].id;
    server.failDeletes = 1_000;
    await mutate((d) => { d.foodLog = d.foodLog.filter((e) => e.id !== target); });
    await settle(5_000);
    expect(server.food).toHaveLength(502);
    unmount(); resetRemote(false); // «recarga» con el borrado pendiente en la cola de salida
    server.failDeletes = 0;
    await mount(client);
    await settle(60_000);
    expect(ids(server.food)).toEqual(ALL.filter((i) => i !== target));
  });

  it("deshacer un borrado lo restaura", async () => {
    const { server, client } = makeServer();
    await mount(client);
    const before = structuredClone(holder.current!.state.foodLog);
    const target = before[0].id;
    await mutate((d) => { d.foodLog = d.foodLog.filter((e) => e.id !== target); });
    await settle();
    await mutate((d) => { d.foodLog = structuredClone(before); });
    await settle();
    expect(ids(server.food)).toEqual(ALL);
  });

  it("importar o restaurar un estado con una lista ajena no borra nada por esa lista", async () => {
    const { server, client } = makeServer();
    await mount(client);
    await mutate((d) => { d.pendingFoodLogDeletions = [{ id: uuid(501), opId: "ajena" }, { id: uuid(502), opId: "ajena" }]; });
    await settle();
    expect(ids(server.food)).toEqual(ALL);
  });
});

describe("un borrado confirmado no se repite", () => {
  const remove = (id: string) => mutate((d) => { d.foodLog = d.foodLog.filter((e) => e.id !== id); });
  const setting = (n: number) => mutate((d) => { d.settings.expiryWarnDays = n; });
  const stored = () => outbox.readEnvelope(USER)?.state.pendingFoodLogDeletions?.map((d) => d.id) ?? [];
  const inMemory = () => holder.current!.state.pendingFoodLogDeletions?.map((d) => d.id) ?? [];

  it("A borra y sincroniza, B restaura el mismo id y A guarda un ajuste antes de enterarse: la entrada sigue", async () => {
    const { server, client } = makeServer();
    await mount(client);
    const target = holder.current!.state.foodLog[0].id;
    const row = structuredClone(server.food.find((r) => r.id === target)!);
    await remove(target);
    await settle();
    expect(server.food).toHaveLength(501);
    server.food.push(row); // «dispositivo B», sin aviso en tiempo real a A
    expect(holder.current!.state.foodLog.some((e) => e.id === target)).toBe(false);
    await setting(5);
    await settle();
    expect(ids(server.food)).toEqual(ALL);
    expect(server.deletes).toHaveLength(1);
    expect(inMemory()).toEqual([]);
    expect(stored()).toEqual([]);
  });

  it("ni después de recargar, ni desde un estado antiguo que aún lleve la anotación", async () => {
    const { server, client } = makeServer();
    await mount(client);
    const target = holder.current!.state.foodLog[0].id;
    const row = structuredClone(server.food.find((r) => r.id === target)!);
    server.hold = new Promise<void>(() => {}); // el primer borrado se queda en vuelo para capturar el estado
    let release!: () => void;
    server.hold = new Promise<void>((r) => { release = r; });
    await remove(target);
    await settle(3_000);
    const stale = structuredClone(holder.current!.state); // como la copia de otra pestaña o un envío ya en cola
    expect(stale.pendingFoodLogDeletions).toHaveLength(1);
    server.hold = null; release();
    await settle();
    server.food.push(row);
    await (remote as unknown as { pushState(c: unknown, s: unknown): Promise<void> }).pushState(
      { userId: USER, epoch: remote.sessionEpoch, signal: new AbortController().signal, mutationId: "m", revision: 99 }, stale);
    expect(ids(server.food)).toEqual(ALL);
    unmount(); resetRemote(false);
    await mount(client);
    await setting(5);
    await settle();
    expect(ids(server.food)).toEqual(ALL);
  });

  it("se retira al confirmarse el borrado aunque otra tabla falle y el mismo envío se reintente", async () => {
    const { server, client } = makeServer();
    await mount(client);
    const target = holder.current!.state.foodLog[0].id;
    const row = structuredClone(server.food.find((r) => r.id === target)!);
    server.failTable = "inventory_items";
    await remove(target);
    await settle(3_000);
    expect(server.food).toHaveLength(501);
    expect(inMemory()).toEqual([]);
    expect(outbox.readEnvelope(USER)?.pending).toBeTruthy(); // el envío en conjunto sigue sin confirmar
    expect(stored()).toEqual([]);
    server.food.push(row);
    server.failTable = null;
    await settle(60_000); // reintento automático del mismo estado
    expect(outbox.readEnvelope(USER)?.pending ?? null).toBeNull();
    expect(ids(server.food)).toEqual(ALL);
  });

  it("si la escritura falla, el borrado sigue pendiente en disco y se reintenta tras recargar", async () => {
    const { server, client } = makeServer();
    await mount(client);
    const target = holder.current!.state.foodLog[0].id;
    server.failDeletes = 1_000;
    await remove(target);
    await settle(5_000);
    expect(server.food).toHaveLength(502);
    expect(inMemory()).toEqual([target]);
    expect(stored()).toEqual([target]);
    unmount(); resetRemote(false);
    server.failDeletes = 0;
    await mount(client);
    await settle(60_000);
    expect(ids(server.food)).toEqual(ALL.filter((i) => i !== target));
    expect(stored()).toEqual([]);
  });

  it("confirmar un borrado conserva el que una mutación posterior dejó en cola, también si ese falla y se recarga", async () => {
    const { server, client } = makeServer();
    await mount(client);
    const [first, second] = holder.current!.state.foodLog.map((e) => e.id);
    let release!: () => void;
    server.hold = new Promise<void>((r) => { release = r; });
    await remove(first);
    await settle(3_000); // su borrado está en vuelo
    await remove(second); // mutación posterior, en cola
    await settle(3_000);
    server.failAfter = 1; // el servidor acepta el primero y rechaza los siguientes
    server.hold = null;
    await act(async () => { release(); await vi.advanceTimersByTimeAsync(0); });
    await settle(5_000);
    expect(server.food.some((r) => r.id === first)).toBe(false);
    expect(server.food.some((r) => r.id === second)).toBe(true);
    expect(inMemory()).toEqual([second]);
    expect(stored()).toEqual([second]);
    unmount(); resetRemote(false);
    server.failAfter = null;
    await mount(client);
    await settle(60_000);
    expect(ids(server.food)).toEqual(ALL.filter((i) => i !== first && i !== second));
    expect(stored()).toEqual([]);
  });

  it("volver a borrar la misma entrada con la primera confirmación en vuelo es un borrado nuevo y se conserva", async () => {
    const { server, client } = makeServer();
    await mount(client);
    const before = structuredClone(holder.current!.state.foodLog);
    const target = before[0].id;
    let release!: () => void;
    server.hold = new Promise<void>((r) => { release = r; });
    await remove(target);
    await settle(3_000);
    const firstOp = holder.current!.state.pendingFoodLogDeletions![0].opId;
    await mutate((d) => { d.foodLog = structuredClone(before); }); // deshacer
    await remove(target); // y borrar otra vez
    server.failAfter = 1;
    server.hold = null;
    await act(async () => { release(); await vi.advanceTimersByTimeAsync(0); });
    await settle(5_000);
    expect(holder.current!.state.pendingFoodLogDeletions).toHaveLength(1);
    expect(holder.current!.state.pendingFoodLogDeletions![0].opId).not.toBe(firstOp);
    expect(stored()).toEqual([target]);
    server.failAfter = null;
    await settle(120_000);
    expect(ids(server.food)).toEqual(ALL.filter((i) => i !== target));
    expect(stored()).toEqual([]);
  });
});

describe("anotación de borrados", () => {
  const state = (idsList: string[], pending?: Array<[string, string]>) =>
    ({ foodLog: idsList.map((id) => ({ id })), pendingFoodLogDeletions: pending?.map(([id, opId]) => ({ id, opId })) }) as never;
  const a = uuid(1); const b = uuid(2);

  it("anota lo quitado con su operación, acumula y retira lo que vuelve", () => {
    expect(recordFoodLogDeletions(state([a, b]), state([b]), "1")).toEqual([{ id: a, opId: "1" }]);
    expect(recordFoodLogDeletions(state([b], [[a, "1"]]), state([]), "2")).toEqual([{ id: a, opId: "1" }, { id: b, opId: "2" }]);
    expect(recordFoodLogDeletions(state([b], [[a, "1"]]), state([a, b]), "2")).toEqual([]);
  });

  it("los ids antiguos no UUID se anotan como los guarda el servidor, y mayúsculas y minúsculas son la misma fila", () => {
    expect(recordFoodLogDeletions(state(["antiguo-1"]), state([]), "1")).toEqual([{ id: foodLogRowId("antiguo-1"), opId: "1" }]);
    expect(recordFoodLogDeletions(state([a.toUpperCase()]), state([a]), "1")).toEqual([]);
  });

  it("nunca pide borrar algo presente ni una operación confirmada; un estado antiguo sin lista no borra nada", () => {
    const s = state([a], [[a, "1"], [b, "2"], [b, "2"]]);
    expect(pendingFoodLogDeletes(s)).toEqual([{ id: b, opId: "2" }]);
    expect(pendingFoodLogDeletes(s, new Set([deletionKey({ id: b, opId: "2" })]))).toEqual([]);
    expect(pendingFoodLogDeletes(state([]))).toEqual([]);
  });

  it("retirar una operación no toca las demás ni crea un estado nuevo si no había nada que retirar", () => {
    const s = state([], [[a, "1"], [a, "3"], [b, "2"]]);
    expect(withoutDeletions(s, new Set([`${a}#1`])).pendingFoodLogDeletions).toEqual([{ id: a, opId: "3" }, { id: b, opId: "2" }]);
    expect(withoutDeletions(s, new Set(["otra#9"]))).toBe(s);
  });
});
