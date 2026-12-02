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
import { foodLogRowId, recordFoodLogDeletions, pendingFoodLogDeletes } from "./food-log-deletions";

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
  const server = { food: seedRows(), deletes: [] as string[][], failDeletes: 0 };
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
            if (server.failDeletes > 0) { server.failDeletes--; error = { message: "fallo ficticio" }; }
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
        return Promise.resolve({ data: op === "select" ? (single && Array.isArray(data) ? null : data) : null, error }).then(resolve, reject);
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
  remote.onPushError = null; remote.onStatusChange = null; remote.onUnsyncedWrite = null; remote.onPlanReadback = null;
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
    await mutate((d) => { d.deletedFoodLogIds = [uuid(501), uuid(502)]; });
    await settle();
    expect(ids(server.food)).toEqual(ALL);
  });
});

describe("anotación de borrados", () => {
  const state = (idsList: string[], deleted?: string[]) => ({ foodLog: idsList.map((id) => ({ id })), deletedFoodLogIds: deleted }) as never;

  it("anota lo quitado, acumula y retira lo que vuelve", () => {
    const a = uuid(1); const b = uuid(2);
    expect(recordFoodLogDeletions(state([a, b]), state([b]))).toEqual([a]);
    expect(recordFoodLogDeletions(state([b], [a]), state([]))).toEqual([a, b]);
    expect(recordFoodLogDeletions(state([b], [a]), state([a, b]))).toEqual([]);
  });

  it("los ids antiguos no UUID se anotan como los guarda el servidor, y mayúsculas y minúsculas son la misma fila", () => {
    expect(recordFoodLogDeletions(state(["antiguo-1"]), state([]))).toEqual([foodLogRowId("antiguo-1")]);
    expect(recordFoodLogDeletions(state([uuid(1).toUpperCase()]), state([uuid(1)]))).toEqual([]);
  });

  it("nunca pide borrar algo que el propio estado contiene, y un estado antiguo sin lista no borra nada", () => {
    expect(pendingFoodLogDeletes(state([uuid(1)], [uuid(1), uuid(2), uuid(2)]))).toEqual([uuid(2)]);
    expect(pendingFoodLogDeletes(state([]))).toEqual([]);
  });
});
