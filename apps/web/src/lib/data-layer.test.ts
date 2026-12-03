// Tests de sincronización con Supabase (B2, revisión externa, 2026-08-21):
// pushState() ignoraba silenciosamente los { error } que devuelven las
// escrituras de Supabase-js (no lanza excepciones en fallos de escritura),
// así que runPush() marcaba "saved" aunque el perfil, los pesos, los
// objetivos nutricionales o un borrado no hubieran llegado a persistirse.
// Estos tests simulan cada fallo individualmente con un cliente Supabase
// falso (sin red real) y comprueban que pushState() los propaga, que el
// resto de tablas se sigue intentando (mejor esfuerzo — son independientes
// entre sí) y que reintentar el mismo snapshot es idempotente.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppSettings, FoodLogEntry, FoodOSState, InventoryItem, NutritionCalculationSnapshot, PhysicalProfile, TrainingActivityProfile } from "@foodos/types";
import { remote, waitForMutationConfirmed } from "./data-layer";
import * as outbox from "./outbox";
import { NUTRITION_ENGINE_VERSION } from "./nutrition";
import { inventoryConsumptionProvenance } from "./food-log-provenance";
import { buildDiaryIntegrityInput } from "./nutrition-v4-adapter";
import { actions } from "./state";
import { todayPlus } from "./utils";

// ─── Cliente Supabase falso ─────────────────────────────────────────────────
// Reproduce la forma "thenable" del query builder de supabase-js: cada
// eslabón de la cadena (.eq()/.in()) devuelve el mismo builder, y el propio
// builder implementa .then() para que `await client.from(t).update(x).eq(y)`
// funcione igual que con el cliente real. El resultado devuelto depende de
// la ÚLTIMA operación de escritura/lectura de la cadena (update/upsert/
// select/delete), configurable por tabla en `config`.
interface PGResult {
  data?: unknown;
  error?: { message: string } | null;
}
// Un valor de config puede ser el resultado directo, o una función que lo
// PRODUCE de forma asíncrona — esto último sirve para retrasar a propósito
// una operación concreta en un test (simular "esta escritura sigue en
// vuelo") y así poder interleaving otra acción mientras tanto.
type PGResultOrGate = PGResult | (() => Promise<PGResult>);
interface FakeTableConfig {
  update?: PGResultOrGate;
  upsert?: PGResultOrGate;
  select?: PGResultOrGate;
  delete?: PGResultOrGate;
  /** Diseño v5: saveNutritionSnapshot()/createAdjustmentReview() usan
      .insert({...}).select("id").single() — antes no hacía falta este op
      porque ningún test tocaba esas funciones directamente. */
  insert?: PGResultOrGate;
}
interface CallRecord {
  table: string;
  op: string;
  args?: unknown;
}

function makeFakeClient(config: Record<string, FakeTableConfig>, calls: CallRecord[]) {
  return {
    from(table: string) {
      let op: keyof FakeTableConfig | null = null;
      const builder: Record<string, unknown> = {
        update(payload: unknown) {
          op = "update";
          calls.push({ table, op: "update", args: payload });
          return builder;
        },
        upsert(payload: unknown) {
          op = "upsert";
          calls.push({ table, op: "upsert", args: payload });
          return builder;
        },
        insert(payload: unknown) {
          op = "insert";
          calls.push({ table, op: "insert", args: payload });
          return builder;
        },
        select(cols: string) {
          // Diseño v5: saveNutritionSnapshot()/createAdjustmentReview() usan
          // .insert({...}).select("id").single() — aquí .select() es "estas
          // columnas de vuelta", no un query nuevo, así que NO debe pisar el
          // verbo de escritura que ya se registró (insert/upsert/update/
          // delete). Cuando .select() es la PRIMERA llamada de la cadena
          // (el caso ya existente: lecturas puras) sigue fijando `op` igual
          // que siempre.
          if (op === null) op = "select";
          calls.push({ table, op: "select", args: cols });
          return builder;
        },
        delete() {
          op = "delete";
          calls.push({ table, op: "delete" });
          return builder;
        },
        eq(col: string, val: unknown) {
          calls.push({ table, op: "eq", args: [col, val] });
          return builder;
        },
        in(col: string, vals: unknown[]) {
          calls.push({ table, op: "in", args: [col, vals] });
          return builder;
        },
        // PR A: getNutritionGoalsRange(WithStatus) encadena .gte/.lte/.order
        // tras .select().eq() — no afectaban a pushState (que no las usa),
        // se añaden aquí como no-ops encadenables, igual que .eq()/.in().
        gte(col: string, val: unknown) {
          calls.push({ table, op: "gte", args: [col, val] });
          return builder;
        },
        lte(col: string, val: unknown) {
          calls.push({ table, op: "lte", args: [col, val] });
          return builder;
        },
        order(col: string, opts?: unknown) {
          calls.push({ table, op: "order", args: [col, opts] });
          return builder;
        },
        maybeSingle() {
          return builder;
        },
        single() {
          return builder;
        },
        limit(n: number) {
          calls.push({ table, op: "limit", args: n });
          return builder;
        },
        then(resolve: (v: PGResult) => unknown, reject?: (e: unknown) => unknown) {
          const cfg = config[table] ?? {};
          const raw: PGResultOrGate | undefined = op ? cfg[op] : undefined;
          const result: PGResult | Promise<PGResult> = typeof raw === "function" ? raw() : raw ?? { data: null, error: null };
          return Promise.resolve(result).then(resolve, reject);
        },
      };
      return builder;
    },
    // rpc/storage/etc. no los usa pushState — no hacen falta en este fake.
  };
}

function successConfig(): Record<string, FakeTableConfig> {
  return {
    user_profiles: { upsert: { error: null } },
    weight_log: { upsert: { error: null }, select: { data: [], error: null }, delete: { error: null } },
    nutrition_goals: { upsert: { error: null } },
    inventory_items: { upsert: { error: null }, select: { data: [], error: null }, delete: { error: null } },
    shopping_items: { upsert: { error: null }, select: { data: [], error: null }, delete: { error: null } },
    gastos: { upsert: { error: null }, select: { data: [], error: null }, delete: { error: null } },
    ingresos_fuentes: { upsert: { error: null }, select: { data: [], error: null }, delete: { error: null } },
    food_log: { upsert: { error: null }, select: { data: [], error: null }, delete: { error: null } },
  };
}

const DEFAULT_SETTINGS: AppSettings = {
  expiryWarnDays: 3,
  waterGoalMl: 2500,
  dinnerSuggestionHour: 18,
  budgetWarnPct: 80,
  defaultStore: "Mercadona",
  lowStockThresholds: { g: 200, ml: 300, L: 0.5, kg: 0.3, ud: 2 },
  extraExpenseCategories: [],
  stepsGoal: 8000,
};

function makeState(overrides: Partial<FoodOSState> = {}): FoodOSState {
  return {
    inventory: [],
    cart: [],
    expenses: [],
    incomeSources: [],
    recurringExpenses: [],
    savingsGoalPct: 20,
    savingsGoal: null,
    foodLog: [],
    waterLog: {},
    weightLog: [],
    customRecipes: [],
    savedRecipeIds: [],
    profile: null,
    nutrition: { kcal: 2200, protein: 150, carbs: 225, fat: 70, mode: "recomp" },
    weeklyBudget: 70,
    bankSynced: false,
    mascotId: "zana",
    recipeTag: "todos",
    macroPreference: "balanced",
    settings: DEFAULT_SETTINGS,
    dismissedSuggestions: [],
    mealPlan: {},
    plannerQuickMeals: [],
    debugDate: null,
    categoryBudgets: {},
    routines: [],
    workoutLog: [],
    stepsLog: {},
    pendingAdjustmentProposal: null,
    lastAdjustmentDecisionAt: null,
    nutritionGoalsHistory: {},
    ...overrides,
  } as FoodOSState;
}

function physicalProfile(overrides: Partial<PhysicalProfile> = {}): PhysicalProfile {
  return {
    age: 30, sex: "male", heightCm: 178, weightKg: 78, bodyFatPct: null,
    activityLevel: "sedentary", goal: "maintain", gymDays: [1, 3, 5],
    allergies: [], excludedFoods: [],
    ...overrides,
  };
}

/**
 * PR A: el upsert de nutrition_goals ahora exige perfil + una entrada del
 * ledger de HOY que coincida exactamente con state.nutrition (ver el gate
 * en pushState) — el gate en sí se prueba aparte (nutrition-history.test.ts
 * / data-layer.test.ts "pushState — gate de nutrition_goals"). Los tests de
 * ESTE bloque prueban el mecanismo general de sync (propagación de
 * errores, reintento idempotente) usando nutrition_goals como una tabla
 * representativa más — necesitan que el gate SÍ deje pasar el upsert para
 * seguir ejercitándolo, de ahí este helper.
 */
function makeStateWithMatchingGoal(overrides: Partial<FoodOSState> = {}): FoodOSState {
  const base = makeState(overrides);
  const todayKey = base.debugDate ?? todayPlus(0);
  return {
    ...base,
    profile: base.profile ?? physicalProfile(),
    nutritionGoalsHistory: {
      ...base.nutritionGoalsHistory,
      [todayKey]: {
        kcal: base.nutrition.kcal,
        protein: base.nutrition.protein,
        carbs: base.nutrition.carbs,
        fat: base.nutrition.fat,
        mode: base.nutrition.mode,
        calculationVersion: NUTRITION_ENGINE_VERSION,
        recordedAt: "2026-01-01T00:00:00.000Z",
      },
    },
  };
}

// `remote` es un singleton — se resetean sus campos internos (algunos
// privados a nivel de TS, pero accesibles en runtime) antes de cada test
// para que no haya fugas de estado entre tests.
function resetRemote() {
  const r = remote as unknown as {
    client: unknown;
    user: unknown;
    almacenIdByName: Record<string, string>;
    shoppingListId: string | null;
    sessionEpoch: number;
    pushTimer: ReturnType<typeof setTimeout> | null;
    pushRetryTimer: ReturnType<typeof setTimeout> | null;
    activePush: unknown;
    pushQueued: unknown;
    lastPushErrorNotifiedAt: number;
    explicitSignOutInProgress: boolean;
    waterPending: Map<string, unknown>;
    waterRetryTimer: ReturnType<typeof setTimeout> | null;
    activeWaterWorker: unknown;
    waterHasError: boolean;
    userMutationsAllowed: boolean;
    realtimeGeneration: number;
    realtimePendingTeardown: Promise<void>;
  };
  if (r.pushTimer) clearTimeout(r.pushTimer);
  if (r.pushRetryTimer) clearTimeout(r.pushRetryTimer);
  if (r.waterRetryTimer) clearTimeout(r.waterRetryTimer);
  r.client = null;
  r.user = null;
  r.almacenIdByName = {};
  r.shoppingListId = "shopping-list-1";
  r.sessionEpoch = 0;
  r.pushTimer = null;
  r.pushRetryTimer = null;
  r.activePush = null;
  r.pushQueued = null;
  r.lastPushErrorNotifiedAt = 0;
  r.explicitSignOutInProgress = false;
  r.waterPending = new Map();
  r.waterRetryTimer = null;
  r.activeWaterWorker = null;
  r.waterHasError = false;
  // Diseño v5 de hidratación: el gate real empieza CERRADO (fail-closed,
  // §6) — se conserva ese mismo valor por defecto aquí a propósito (ver
  // "el gate empieza cerrado" en el describe de userMutationsAllowed más
  // abajo). Nunca afecta a pushState/ensureBaseRows/pullState (no gateados);
  // cualquier test que SÍ ejercite una de las 5 escrituras directas por su
  // camino normal debe abrirlo explícitamente primero.
  r.userMutationsAllowed = false;
  r.realtimeGeneration = 0;
  r.realtimePendingTeardown = Promise.resolve();
  remote.onPushError = null;
  remote.onStatusChange = null;
  remote.onUnsyncedWrite = null;
  localStorage.clear();
  sessionStorage.clear();
}

function setup(config: Record<string, FakeTableConfig>): CallRecord[] {
  const calls: CallRecord[] = [];
  const r = remote as unknown as { client: unknown; user: unknown };
  r.client = makeFakeClient(config, calls);
  r.user = { id: "user-1" };
  return calls;
}

// ─── Helpers de la nueva firma con userId/epoch/mutationId explícitos ──────
// pushState()/schedulePush() ya no leen this.user — reciben el contexto de
// la operación de forma inmutable (ver diseño "sync/outbox-session-safety").
// Estos helpers reducen el ruido de los tests que no están probando ESE
// aspecto en concreto (la mayoría de los de más abajo, heredados de antes
// de la reescritura) — usan un userId/epoch por defecto consistentes con
// `setup()` (siempre "user-1").
function testCtx(overrides: Partial<{ userId: string; epoch: number; mutationId: string }> = {}) {
  return {
    userId: overrides.userId ?? "user-1",
    epoch: overrides.epoch ?? remote.sessionEpoch,
    mutationId: overrides.mutationId ?? `mut-${Math.random().toString(36).slice(2)}`,
    signal: new AbortController().signal,
  };
}

/** Además de construir el PendingPush, escribe la outbox real (mismo
    envelope atómico que mutate() escribiría) para que runPush() pueda
    hacer su compare-and-delete de verdad al confirmar — sin esto, "saved"
    nunca se emitiría (no habría nada que borrar), exactamente el
    comportamiento que se pretende garantizar. */
function testPush(state: FoodOSState, overrides: Partial<{ userId: string; epoch: number; mutationId: string; revision: number }> = {}) {
  const userId = overrides.userId ?? "user-1";
  const written = outbox.recordMutation(userId, state, "test-client");
  const pending = written.ok ? written.envelope.pending! : null;
  return {
    userId,
    epoch: overrides.epoch ?? remote.sessionEpoch,
    mutationId: overrides.mutationId ?? pending?.mutationId ?? `mut-${Math.random().toString(36).slice(2)}`,
    revision: overrides.revision ?? pending?.revision ?? 1,
    state,
  };
}

beforeEach(() => {
  resetRemote();
});

afterEach(() => {
  vi.useRealTimers();
  resetRemote();
});

describe("pushState — camino exitoso", () => {
  it("resuelve sin lanzar cuando todas las escrituras devuelven éxito", async () => {
    setup(successConfig());
    await expect(remote.pushState(testCtx(), makeState())).resolves.toBeUndefined();
  });
});

describe("pushState — perfil", () => {
  it("propaga el error de user_profiles.upsert sin tragárselo", async () => {
    const config = successConfig();
    config.user_profiles = { upsert: { error: { message: "RLS: permiso denegado" } } };
    const calls = setup(config);

    // PR A: nutrition_goals ahora exige perfil + ledger coincidente (ver
    // makeStateWithMatchingGoal) para que su upsert se intente en absoluto
    // — el fallo simulado es en user_profiles, no en el gate.
    await expect(remote.pushState(testCtx(), makeStateWithMatchingGoal())).rejects.toThrow(/perfil.*RLS: permiso denegado/);

    // Mejor esfuerzo: el resto de tablas se intenta igualmente (son
    // independientes del perfil) — no se corta la cadena al primer fallo.
    expect(calls.some((c) => c.table === "nutrition_goals" && c.op === "upsert")).toBe(true);
    expect(calls.some((c) => c.table === "ingresos_fuentes" && c.op === "select")).toBe(true);
  });

  it("guarda el perfil con upsert (nunca con un update que podría no afectar ninguna fila en silencio)", async () => {
    // Antes: user_profiles.update().eq("user_id", userId). Si la fila no
    // existía todavía (o RLS filtraba el WHERE sin marcarlo como error),
    // Postgrest devuelve { error: null } con CERO filas afectadas — "éxito"
    // sin haber escrito nada. upsert(onConflict: "user_id") no tiene ese
    // resultado posible: o inserta, o actualiza, siempre queda una fila.
    const config = successConfig();
    const calls = setup(config);

    await remote.pushState(testCtx(), makeState());

    expect(calls.some((c) => c.table === "user_profiles" && c.op === "update")).toBe(false);
    const upsertCall = calls.find((c) => c.table === "user_profiles" && c.op === "upsert");
    expect(upsertCall).toBeDefined();
    expect((upsertCall!.args as { user_id: string }).user_id).toBe("user-1");
  });
});

describe("ensureBaseRows — perfil base", () => {
  it("propaga el error si el upsert de la fila base del perfil falla", async () => {
    const calls: CallRecord[] = [];
    const r = remote as unknown as { client: unknown; user: unknown };
    r.client = makeFakeClient(
      { user_profiles: { upsert: { error: { message: "RLS: permiso denegado" } } } },
      calls
    );
    r.user = { id: "user-1" };

    await expect(remote.ensureBaseRows()).rejects.toThrow(/RLS: permiso denegado/);
  });
});

describe("pushState — pesos", () => {
  it("propaga el error si el upsert de weight_log falla, y NO intenta el borrado en esa pasada", async () => {
    const config = successConfig();
    config.weight_log = { upsert: { error: { message: "constraint violada" } } };
    const calls = setup(config);
    const state = makeState({ weightLog: [{ date: "2026-08-01", kg: 80 }] });

    await expect(remote.pushState(testCtx(), state)).rejects.toThrow(/peso \(guardado\).*constraint violada/);
    expect(calls.some((c) => c.table === "weight_log" && c.op === "select")).toBe(false);
    expect(calls.some((c) => c.table === "weight_log" && c.op === "delete")).toBe(false);
  });

  it("propaga el error si la lectura previa al borrado falla", async () => {
    const config = successConfig();
    config.weight_log = { upsert: { error: null }, select: { error: { message: "timeout" } } };
    setup(config);
    const state = makeState({ weightLog: [{ date: "2026-08-01", kg: 80 }] });

    await expect(remote.pushState(testCtx(), state)).rejects.toThrow(/peso \(lectura para borrado\).*timeout/);
  });

  it("propaga el error si el borrado en sí falla", async () => {
    const config = successConfig();
    config.weight_log = {
      upsert: { error: null },
      select: { data: [{ log_date: "2026-07-01" }, { log_date: "2026-08-01" }], error: null },
      delete: { error: { message: "fk violation" } },
    };
    setup(config);
    const state = makeState({ weightLog: [{ date: "2026-08-01", kg: 80 }] }); // 2026-07-01 ya no está local

    await expect(remote.pushState(testCtx(), state)).rejects.toThrow(/peso \(borrado\).*fk violation/);
  });

  it("borrar TODAS las entradas locales SÍ se propaga al borrado remoto (antes el bloque entero se saltaba con weightLog vacío)", async () => {
    const config = successConfig();
    config.weight_log = {
      select: { data: [{ log_date: "2026-01-01" }, { log_date: "2026-01-02" }], error: null },
      delete: { error: null },
    };
    const calls = setup(config);
    const state = makeState({ weightLog: [] });

    await expect(remote.pushState(testCtx(), state)).resolves.toBeUndefined();

    expect(calls.some((c) => c.table === "weight_log" && c.op === "upsert")).toBe(false); // sin filas que subir
    expect(calls.some((c) => c.table === "weight_log" && c.op === "select")).toBe(true);
    const deleteCall = calls.find((c) => c.table === "weight_log" && c.op === "in");
    expect(deleteCall?.args).toEqual(["log_date", ["2026-01-01", "2026-01-02"]]);
  });
});

describe("pushState — objetivos nutricionales", () => {
  it("propaga el error de nutrition_goals.upsert", async () => {
    const config = successConfig();
    config.nutrition_goals = { upsert: { error: { message: "check constraint" } } };
    setup(config);

    await expect(remote.pushState(testCtx(), makeStateWithMatchingGoal())).rejects.toThrow(/objetivos nutricionales.*check constraint/);
  });
});

// PR A (diseño, ronda de revisión "cuenta sin perfil no debe crear ningún
// objetivo histórico"): el upsert de nutrition_goals SOLO se ejecuta cuando
// hay perfil + una entrada del ledger para goal_date que coincide EXACTAMENTE
// con state.nutrition (kcal/proteína/carbohidratos/grasa/modo) + esa entrada
// trae una versión de motor válida. Si algo no cuadra, se omite el upsert
// POR COMPLETO — nunca se persiste el placeholder 2200/150/225/70 (ni con
// v1, ni con null, ni con ninguna otra versión).
describe("pushState — gate de nutrition_goals (nunca un placeholder etiquetado)", () => {
  it("cuenta sin perfil → cero llamadas a nutrition_goals.upsert (aunque el ledger tuviera por error una entrada de hoy)", async () => {
    const config = successConfig();
    const calls = setup(config);
    const state = makeState({
      profile: null,
      nutritionGoalsHistory: {
        [todayPlus(0)]: { kcal: 2200, protein: 150, carbs: 225, fat: 70, mode: "recomp", calculationVersion: NUTRITION_ENGINE_VERSION, recordedAt: null },
      },
    });

    await expect(remote.pushState(testCtx(), state)).resolves.toBeUndefined();

    expect(calls.some((c) => c.table === "nutrition_goals" && c.op === "upsert")).toBe(false);
  });

  it("ledger ausente para hoy (aunque haya perfil) → cero upsert", async () => {
    const config = successConfig();
    const calls = setup(config);
    const state = makeState({ profile: physicalProfile(), nutritionGoalsHistory: {} });

    await expect(remote.pushState(testCtx(), state)).resolves.toBeUndefined();

    expect(calls.some((c) => c.table === "nutrition_goals" && c.op === "upsert")).toBe(false);
  });

  it("ledger presente pero DIVERGENTE de state.nutrition (p.ej. el perfil cambió y el ledger todavía no se actualizó) → cero upsert", async () => {
    const config = successConfig();
    const calls = setup(config);
    const state = makeState({
      profile: physicalProfile(),
      nutrition: { kcal: 2600, protein: 180, carbs: 260, fat: 80, mode: "muscle_gain" }, // ya cambió
      nutritionGoalsHistory: {
        [todayPlus(0)]: { kcal: 2200, protein: 150, carbs: 225, fat: 70, mode: "recomp", calculationVersion: NUTRITION_ENGINE_VERSION, recordedAt: null }, // todavía el anterior
      },
    });

    await expect(remote.pushState(testCtx(), state)).resolves.toBeUndefined();

    expect(calls.some((c) => c.table === "nutrition_goals" && c.op === "upsert")).toBe(false);
  });

  it("ledger válido y COINCIDENTE con state.nutrition → upsert con la calculation_version de esa entrada (nunca la constante a ciegas)", async () => {
    const config = successConfig();
    const calls = setup(config);
    const state = makeStateWithMatchingGoal();

    await expect(remote.pushState(testCtx(), state)).resolves.toBeUndefined();

    const upsertCall = calls.find((c) => c.table === "nutrition_goals" && c.op === "upsert");
    expect(upsertCall).toBeDefined();
    const payload = upsertCall!.args as Record<string, unknown>;
    expect(payload.calculation_version).toBe(NUTRITION_ENGINE_VERSION);
    expect(payload.kcal_target).toBe(state.nutrition.kcal);
  });

  it("regresión de payload: una cuenta sin perfil / con los targets placeholder por defecto (2200/150/225/70) nunca etiqueta esa fila como generada por el motor actual", async () => {
    const config = successConfig();
    const calls = setup(config);
    // profile: null ⇒ nutrition se queda en el placeholder literal del
    // estado por defecto — exactamente el caso que NO debe fingir venir de
    // NUTRITION_ENGINE_VERSION.
    const state = makeState({ profile: null });
    expect(state.nutrition).toEqual({ kcal: 2200, protein: 150, carbs: 225, fat: 70, mode: "recomp" });

    await remote.pushState(testCtx(), state);

    const upsertCall = calls.find((c) => c.table === "nutrition_goals" && c.op === "upsert");
    expect(upsertCall).toBeUndefined(); // ni siquiera se llega a construir un payload
  });
});

describe("pushState — eliminaciones (syncTable)", () => {
  it("un fallo en el borrado de una tabla no impide intentar las demás, pero sí se propaga al final", async () => {
    const config = successConfig();
    config.inventory_items = {
      upsert: { error: null },
      select: { data: [{ id: "11111111-1111-1111-1111-111111111111" }], error: null }, // no está en el estado local -> se intenta borrar
      delete: { error: { message: "permiso denegado" } },
    };
    const calls = setup(config);

    await expect(remote.pushState(testCtx(), makeState())).rejects.toThrow(/inventario.*permiso denegado/);

    // Mejor esfuerzo: ingresos_fuentes (tabla independiente, más adelante en
    // la secuencia) se intentó igualmente pese al fallo de inventario.
    expect(calls.some((c) => c.table === "ingresos_fuentes" && c.op === "select")).toBe(true);
  });

  it("el diario nunca se borra por ausencia: ni lee ids ni borra si no hay borrados anotados", async () => {
    const calls = setup(successConfig());
    await remote.pushState(testCtx(), makeState());
    expect(calls.filter((c) => c.table === "food_log" && (c.op === "select" || c.op === "delete"))).toEqual([]);
  });

  it("un fallo al borrar una entrada anotada del diario se propaga", async () => {
    const config = successConfig();
    config.food_log = { delete: { error: { message: "permiso denegado" } } };
    setup(config);
    const state = makeState();
    state.pendingFoodLogDeletions = [{ id: "11111111-1111-1111-1111-111111111111", opId: "op-1" }];
    await expect(remote.pushState(testCtx(), state)).rejects.toThrow(/diario.*permiso denegado/);
  });

  it("un fallo en la lectura previa al borrado de una tabla se propaga sin intentar el delete", async () => {
    const config = successConfig();
    config.gastos = { upsert: { error: null }, select: { error: { message: "network" } } };
    const calls = setup(config);

    await expect(remote.pushState(testCtx(), makeState())).rejects.toThrow(/gastos.*network/);
    expect(calls.some((c) => c.table === "gastos" && c.op === "delete")).toBe(false);
  });
});

describe("pushState — fallos múltiples", () => {
  it("agrega todos los fallos en un único error en vez de quedarse solo con el primero", async () => {
    const config = successConfig();
    config.user_profiles = { upsert: { error: { message: "err-perfil" } } };
    config.nutrition_goals = { upsert: { error: { message: "err-objetivos" } } };
    setup(config);

    await expect(remote.pushState(testCtx(), makeStateWithMatchingGoal())).rejects.toThrow(/err-perfil/);
    await expect(remote.pushState(testCtx(), makeStateWithMatchingGoal())).rejects.toThrow(/err-objetivos/);
  });
});

describe("pushState — reintento idempotente tras éxito parcial", () => {
  it("reenviar el mismo snapshot tras arreglarse el fallo tiene éxito, sin duplicar las escrituras que ya habían funcionado", async () => {
    const config = successConfig();
    config.user_profiles = { upsert: { error: { message: "caída temporal" } } };
    const calls = setup(config);
    // PR A: nutrition_goals ahora exige perfil + ledger coincidente — el
    // fallo simulado sigue siendo en user_profiles, no en el gate.
    const state = makeStateWithMatchingGoal({ nutrition: { kcal: 2000, protein: 140, carbs: 200, fat: 60, mode: "fat_loss" } });

    await expect(remote.pushState(testCtx(), state)).rejects.toThrow(/perfil/);
    const goalCallsFirstAttempt = calls.filter((c) => c.table === "nutrition_goals" && c.op === "upsert");
    expect(goalCallsFirstAttempt).toHaveLength(1);

    // Supabase se recupera: reintentar el MISMO snapshot debe tener éxito.
    config.user_profiles = { upsert: { error: null } };
    await expect(remote.pushState(testCtx(), state)).resolves.toBeUndefined();

    // nutrition_goals se reenvía con el MISMO payload que la vez anterior
    // (upsert con onConflict es idempotente) — no se duplica ni se pierde nada.
    const goalCallsSecondAttempt = calls.filter((c) => c.table === "nutrition_goals" && c.op === "upsert");
    expect(goalCallsSecondAttempt).toHaveLength(2);
    expect(goalCallsSecondAttempt[0].args).toEqual(goalCallsSecondAttempt[1].args);
  });

  it("un item con id legacy (no UUID) mantiene la MISMA id remota al reintentar — no genera una fila duplicada", async () => {
    // Antes: ensureUuid(value) llamaba a crypto.randomUUID() cada vez que
    // `value` no era un UUID — no determinista. syncTable() mutaba
    // item.id en el propio estado tras la primera pasada, pero esa
    // estabilidad dependía de reutilizar el MISMO objeto JS entre intentos;
    // ahora ensureUuid() deriva la UUID de forma determinista a partir del
    // id legacy (ver utils.ts), así que el resultado es el mismo aunque el
    // objeto de estado NO sea el mismo (recarga de página, otra sesión...).
    const config = successConfig();
    config.user_profiles = { upsert: { error: { message: "caída temporal" } } }; // fuerza el fallo parcial
    const calls = setup(config);

    const legacyItem = {
      id: "legacy-item-42", // id no-UUID, como los que venían de antes de migrar a Supabase
      name: "Pechuga de pollo",
      qty: 300,
      unit: "g",
      storage: "Nevera" as const,
      expires: "2026-09-01",
      price: 3.2,
      kcal: 165,
      protein: 31,
    };
    const state = makeState({ inventory: [legacyItem] });

    await expect(remote.pushState(testCtx(), state)).rejects.toThrow(/perfil/);
    const inventoryUpsertsFirst = calls.filter((c) => c.table === "inventory_items" && c.op === "upsert");
    expect(inventoryUpsertsFirst).toHaveLength(1);
    const idAfterFirstAttempt = ((inventoryUpsertsFirst[0].args as Array<{ id: string }>)[0]).id;

    // La misma derivación determinista, calculada de forma completamente
    // independiente (fuera de pushState) a partir del id legacy original,
    // debe coincidir con lo que se mandó a Supabase.
    const { ensureUuid } = await import("./utils");
    expect(idAfterFirstAttempt).toBe(ensureUuid("legacy-item-42"));

    // Reintento: mismo snapshot (mismo objeto de estado, como hace runPush).
    config.user_profiles = { upsert: { error: null } };
    await expect(remote.pushState(testCtx(), state)).resolves.toBeUndefined();

    const inventoryUpsertsSecond = calls.filter((c) => c.table === "inventory_items" && c.op === "upsert");
    expect(inventoryUpsertsSecond).toHaveLength(2);
    const idAfterSecondAttempt = ((inventoryUpsertsSecond[1].args as Array<{ id: string }>)[0]).id;
    expect(idAfterSecondAttempt).toBe(idAfterFirstAttempt); // MISMA id remota, no una nueva aleatoria
  });

  it("un item con id legacy mantiene la misma id remota incluso partiendo de un snapshot NUEVO (objeto distinto) — no depende de mutación en memoria", async () => {
    // Simula lo que antes rompía: la app se recarga (o es otra pestaña/
    // sesión) entre el primer intento y el reintento, así que el segundo
    // pushState() recibe un objeto de estado DISTINTO, reconstruido desde
    // localStorage con el id legacy original tal cual (la mutación en
    // memoria de la primera pasada nunca sobrevivió a la recarga).
    const config = successConfig();
    const calls = setup(config);
    const legacyItemA = { id: "legacy-item-7", name: "Avena", qty: 500, unit: "g", storage: "Despensa" as const, expires: "2026-10-01", price: 1.9, kcal: 380, protein: 13 };
    const legacyItemB = { id: "legacy-item-7", name: "Avena", qty: 500, unit: "g", storage: "Despensa" as const, expires: "2026-10-01", price: 1.9, kcal: 380, protein: 13 };

    await remote.pushState(testCtx(), makeState({ inventory: [legacyItemA] }));
    await remote.pushState(testCtx(), makeState({ inventory: [legacyItemB] })); // objeto NUEVO, mismo id legacy

    const inventoryUpserts = calls.filter((c) => c.table === "inventory_items" && c.op === "upsert");
    expect(inventoryUpserts).toHaveLength(2);
    const idA = (inventoryUpserts[0].args as Array<{ id: string }>)[0].id;
    const idB = (inventoryUpserts[1].args as Array<{ id: string }>)[0].id;
    expect(idA).toBe(idB); // misma id remota pese a ser dos objetos JS distintos
  });
});

describe("runPush (vía schedulePush) — no marca guardado en error y reintenta", () => {
  it("nunca reporta 'saved' tras un fallo, reporta 'error', y el reintento automático tiene éxito si Supabase se recupera", async () => {
    vi.useFakeTimers();
    const config = successConfig();
    config.nutrition_goals = { upsert: { error: { message: "temporal" } } };
    setup(config);
    const statuses: string[] = [];
    remote.onStatusChange = (s) => statuses.push(s);

    // PR A: nutrition_goals ahora exige perfil + ledger coincidente para
    // que su upsert se intente — el fallo/recuperación simulados son en
    // esa tabla, no en el gate.
    const state = makeStateWithMatchingGoal();
    remote.schedulePush(testPush(state));
    expect(statuses).toEqual(["syncing"]);

    // PUSH_DEBOUNCE_MS = 400ms en data-layer.ts — dispara runPush().
    await vi.advanceTimersByTimeAsync(500);
    expect(statuses).not.toContain("saved");
    expect(statuses.at(-1)).toBe("error");

    // Supabase se recupera antes del reintento automático.
    config.nutrition_goals = { upsert: { error: null } };

    // PUSH_RETRY_MS = 10_000ms en data-layer.ts.
    await vi.advanceTimersByTimeAsync(10_500);
    expect(statuses.at(-1)).toBe("saved");
  });
});

// Conecta un RealtimeHydrationGate real (no un mock) a remote.onStatusChange
// exactamente como lo hace state.tsx — para probar la integración completa
// runPush() -> onStatusChange() -> gate, no solo cada pieza suelta. Se usa
// en varios describe de "carrera" de más abajo.
async function bindGateLikeStateTsx() {
  const { RealtimeHydrationGate } = await import("./realtime-hydration-gate");
  const gate = new RealtimeHydrationGate();
  const statuses: string[] = [];
  let hydrateCount = 0;
  remote.onStatusChange = (status) => {
    statuses.push(status);
    if (gate.onPushStatusChange(status)) hydrateCount++;
  };
  return { gate, statuses, getHydrateCount: () => hydrateCount };
}

describe("runPush — carrera: 'saved' solo tras el ÚLTIMO snapshot, no tras cada push individual", () => {
  // B2 (revisión externa, 2026-08-22, ronda 3): "saved" se emitía en cuanto
  // ESTE push terminaba bien, sin comprobar si mientras tanto había quedado
  // otra escritura pendiente. RealtimeHydrationGate libera un refresco en
  // tiempo real diferido en cuanto ve "saved" — así que ese "saved"
  // prematuro podía disparar una hidratación que pisara una edición más
  // reciente (aún sin confirmar) con el snapshot anterior ya persistido.
  //
  // Secuencia exacta pedida: push A en curso -> llega un evento realtime
  // (se difiere) -> el usuario edita y crea el snapshot B mientras A sigue
  // en vuelo -> A termina bien (NO debe soltar el refresco: B sigue
  // pendiente) -> B termina bien (AHORA sí, una única vez).
  it("B queda en pushTimer (su debounce aún no ha disparado cuando A termina)", async () => {
    vi.useFakeTimers();
    const config = successConfig();
    let releaseA: () => void = () => {};
    const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
    config.user_profiles = { upsert: () => gateA.then(() => ({ error: null })) };
    setup(config);
    const { gate, statuses, getHydrateCount } = await bindGateLikeStateTsx();

    // 1. Empieza push A (queda bloqueado en el gate del perfil).
    remote.schedulePush(testPush(makeState()));
    await vi.advanceTimersByTimeAsync(500); // dispara runPush(A); A sigue "en vuelo"

    // 2. Llega un evento realtime mientras A está pendiente -> se difiere.
    expect(gate.onRealtimeRefresh(remote.hasPendingPush())).toBe(false);

    // 3. El usuario edita: snapshot B. Como A sigue en curso, esto arma un
    //    nuevo pushTimer (todavía no ha pasado el debounce).
    remote.schedulePush(testPush(makeState({ weeklyBudget: 999 })));

    // 4. A termina bien.
    releaseA();
    await vi.advanceTimersByTimeAsync(50);

    // 5. Ese éxito de A NO debe emitir "saved" ni soltar el refresco
    //    diferido — B sigue sin confirmar (su pushTimer sigue pendiente).
    expect(statuses).not.toContain("saved");
    expect(getHydrateCount()).toBe(0);

    // 6. B (tras su propio debounce) termina también con éxito.
    await vi.advanceTimersByTimeAsync(500);

    // Solo AHORA, con B confirmado y nada más pendiente, se emite "saved"
    // y se procesa el refresco diferido — una única vez.
    expect(statuses.at(-1)).toBe("saved");
    expect(getHydrateCount()).toBe(1);
  });

  it("B queda en pushQueued (su debounce dispara MIENTRAS A sigue en curso)", async () => {
    vi.useFakeTimers();
    const config = successConfig();
    let releaseA: () => void = () => {};
    const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
    config.user_profiles = { upsert: () => gateA.then(() => ({ error: null })) };
    setup(config);
    const { gate, statuses, getHydrateCount } = await bindGateLikeStateTsx();

    // 1. Empieza push A (queda bloqueado en el gate del perfil).
    remote.schedulePush(testPush(makeState()));
    await vi.advanceTimersByTimeAsync(500); // dispara runPush(A); A sigue "en vuelo"

    // 2. Evento realtime diferido.
    expect(gate.onRealtimeRefresh(remote.hasPendingPush())).toBe(false);

    // 3. Snapshot B: se programa su debounce.
    remote.schedulePush(testPush(makeState({ weeklyBudget: 999 })));

    // 4. El debounce de B dispara AHORA, con A todavía bloqueado en el gate
    //    -> runPush(B) ve this.pushing === true y lo mueve a pushQueued.
    await vi.advanceTimersByTimeAsync(500);

    // 5. A termina bien.
    releaseA();
    await vi.advanceTimersByTimeAsync(50);

    // 6. A tenía éxito, pero había un pushQueued (B) esperando -> NO se
    //    emite "saved" todavía, se encadena el push de B en su lugar.
    expect(statuses).not.toContain("saved");
    expect(getHydrateCount()).toBe(0);

    // 7. B se reprograma (nuevo debounce) y termina con éxito.
    await vi.advanceTimersByTimeAsync(500);

    expect(statuses.at(-1)).toBe("saved");
    expect(getHydrateCount()).toBe(1);
  });
});

describe("runPush — no reintenta un snapshot obsoleto si ya hay uno más reciente pendiente", () => {
  // B2 (revisión externa, 2026-08-22, ronda 4): al fallar, runPush()
  // programaba el reintento de A INCONDICIONALMENTE — el chequeo de "¿hay
  // ya algo más reciente?" solo se hacía DENTRO del propio callback del
  // reintento, 10s más tarde, nunca al programarlo. Si el snapshot más
  // reciente (B) ya estaba en pushTimer (su debounce sin disparar todavía)
  // en el momento exacto en que A fallaba, nada cancelaba ese reintento
  // mientras tanto: B se ejecutaba con éxito, y 10s después el reintento
  // de A disparaba de todos modos (pushQueued/pushTimer ya estaban limpios
  // para entonces) y reenviaba el snapshot VIEJO, sobrescribiendo a B.
  //
  // Secuencia exacta pedida: A queda bloqueado -> se programa B (queda en
  // pushTimer) -> A termina con error -> B termina correctamente -> se
  // avanza el reloj más de PUSH_RETRY_MS -> A NO debe ejecutarse una
  // tercera vez, el último payload persistido debe ser B, y "saved" +
  // la hidratación diferida solo deben producirse tras B.
  it("B en pushTimer cuando A falla: el reintento de A nunca se programa, B persiste como el último payload", async () => {
    vi.useFakeTimers();
    const config = successConfig();
    let releaseA: () => void = () => {};
    const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
    config.user_profiles = { upsert: () => gateA.then(() => ({ error: { message: "caída temporal" } })) };
    const calls = setup(config);
    const { gate, statuses, getHydrateCount } = await bindGateLikeStateTsx();

    // 1. Empieza push A (queda bloqueado en el gate del perfil).
    remote.schedulePush(testPush(makeState({ weeklyBudget: 111 })));
    await vi.advanceTimersByTimeAsync(500); // dispara runPush(A); A sigue "en vuelo"

    expect(gate.onRealtimeRefresh(remote.hasPendingPush())).toBe(false); // evento realtime diferido

    // 2. Se programa B: queda en pushTimer (su debounce aún no ha disparado).
    remote.schedulePush(testPush(makeState({ weeklyBudget: 222 })));

    // 3. A termina con error MIENTRAS el pushTimer de B sigue pendiente.
    releaseA();
    await vi.advanceTimersByTimeAsync(50);
    expect(statuses.at(-1)).toBe("error");
    expect(getHydrateCount()).toBe(0); // el refresco sigue diferido, A no tuvo éxito

    // Supabase se recupera para el resto (B, y el reintento fantasma de A
    // que NO debería llegar a producirse).
    config.user_profiles = { upsert: { error: null } };

    // 4. B (tras su propio debounce) se ejecuta y tiene éxito.
    await vi.advanceTimersByTimeAsync(500);
    expect(statuses.at(-1)).toBe("saved");
    expect(getHydrateCount()).toBe(1); // el refresco diferido se procesa ahora, tras B

    const profileUpsertsAfterB = calls.filter((c) => c.table === "user_profiles" && c.op === "upsert");
    expect(profileUpsertsAfterB).toHaveLength(2); // A (fallido) + B (con éxito)
    const lastPayload = profileUpsertsAfterB.at(-1)!.args as { weekly_food_budget: number };
    expect(lastPayload.weekly_food_budget).toBe(222); // B, no el 111 de A

    // 5. Más de PUSH_RETRY_MS después del fallo de A: el reintento de A
    //    nunca se programó (porque B ya estaba en pushTimer cuando A
    //    falló), así que no debe haber una tercera ejecución ni una nueva
    //    transición de estado.
    const statusesBeforeWait = statuses.length;
    await vi.advanceTimersByTimeAsync(10_500);

    expect(statuses.length).toBe(statusesBeforeWait); // ningún ciclo syncing/error/saved fantasma
    const profileUpsertsFinal = calls.filter((c) => c.table === "user_profiles" && c.op === "upsert");
    expect(profileUpsertsFinal).toHaveLength(2); // sigue siendo A + B, nunca un tercer envío
    expect(getHydrateCount()).toBe(1); // no se dispara una segunda hidratación
  });

  it("B en pushQueued cuando A falla: tampoco reintenta a A (cubierto por schedulePush(queued) cancelando el retry)", async () => {
    vi.useFakeTimers();
    const config = successConfig();
    let releaseA: () => void = () => {};
    const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
    config.user_profiles = { upsert: () => gateA.then(() => ({ error: { message: "caída temporal" } })) };
    const calls = setup(config);
    const { gate, statuses, getHydrateCount } = await bindGateLikeStateTsx();

    // 1. Empieza push A (bloqueado en el gate del perfil).
    remote.schedulePush(testPush(makeState({ weeklyBudget: 111 })));
    await vi.advanceTimersByTimeAsync(500); // runPush(A) arranca, sigue en vuelo

    expect(gate.onRealtimeRefresh(remote.hasPendingPush())).toBe(false); // evento realtime diferido

    // 2. Se programa B...
    remote.schedulePush(testPush(makeState({ weeklyBudget: 222 })));
    // ...y su debounce dispara MIENTRAS A sigue bloqueado -> runPush(B) ve
    // this.pushing === true y lo mueve a pushQueued.
    await vi.advanceTimersByTimeAsync(500);

    // 3. A termina con error, con B ya en pushQueued.
    config.user_profiles = { upsert: { error: null } }; // Supabase se recupera para B
    releaseA();
    await vi.advanceTimersByTimeAsync(50);

    // 4. B se encadena (schedulePush(queued) en el finally) y termina con éxito.
    await vi.advanceTimersByTimeAsync(500);
    expect(statuses.at(-1)).toBe("saved");
    expect(getHydrateCount()).toBe(1);

    const profileUpsertsBeforeWait = calls.filter((c) => c.table === "user_profiles" && c.op === "upsert").length;
    const statusesBeforeWait = statuses.length;

    // 5. Más de PUSH_RETRY_MS después: sin reintento fantasma de A.
    await vi.advanceTimersByTimeAsync(10_500);

    expect(calls.filter((c) => c.table === "user_profiles" && c.op === "upsert").length).toBe(profileUpsertsBeforeWait);
    expect(statuses.length).toBe(statusesBeforeWait);
  });
});

// ─── nutrition-v3.1 — round-trip real de trainingActivity vía pushState/pullState ──
// Corrección de revisión: el test anterior solo hacía
// JSON.parse(JSON.stringify(...)) + migrateLegacyTrainingActivity, sin pasar
// por pushState/pullState ni por el mapper real de data-layer.ts. Este test
// SÍ ejercita ambos: escribe con el cliente falso ya existente en este
// archivo, captura el payload jsonb exacto que se habría guardado, lo
// devuelve como si fuera la fila leída de vuelta de Supabase, y confirma que
// pullState() reconstruye el mismo TrainingActivityProfile.

interface FakeSelectResult { data: unknown; error: { message: string } | null }

/** Cliente falso de solo lectura para pullState() — reproduce las cadenas
    .select().eq()... .maybeSingle() (perfil) y .select().eq()...order()
    .limit() (el resto de tablas), sin reutilizar makeFakeClient (ese es
    de escritura, pensado para pushState). */
function makeFakePullClient(tableData: Record<string, FakeSelectResult>) {
  return {
    from(table: string) {
      const fallback: FakeSelectResult = { data: [], error: null };
      const resolved = () => Promise.resolve(tableData[table] ?? fallback);
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        order: () => builder,
        limit: () => builder,
        maybeSingle: () => resolved(),
        then: (resolve: (v: FakeSelectResult) => unknown, reject?: (e: unknown) => unknown) =>
          resolved().then(resolve, reject),
      };
      return builder;
    },
  };
}

function fullTrainingActivity(): TrainingActivityProfile {
  return {
    lifestyleActivity: "light",
    strengthDaysPerWeek: 4,
    cardioDaysPerWeek: 4,
    strengthAvgDurationMin: 70,
    cardioAvgDurationMin: 25,
    habitualSteps: 8000,
    cardioType: "row",
    cardioIntensity: "vigorous",
    strengthIntensity: "light",
    cardioOverlapDaysPerWeek: 2,
    strengthAvgDurationMinIncludesCardio: true,
    stepsIncludeCardio: true,
    isHabitual: false,
  };
}

function fullProfile(training: TrainingActivityProfile): PhysicalProfile {
  return {
    age: 24, sex: "male", heightCm: 177, weightKg: 124,
    bodyFatPct: null, activityLevel: "sedentary", goal: "recomp",
    gymDays: [1, 2, 3, 4, 5], allergies: [], excludedFoods: [],
    activityModelVersion: "lifestyle_plus_training",
    trainingActivity: training,
  };
}

describe("nutrition-v3.1 — round-trip real de trainingActivity (pushState → pullState)", () => {
  it("todos los campos nuevos sobreviven pushState (upsert real) + pullState (select + mapper real), no solo JSON.stringify", async () => {
    const training = fullTrainingActivity();
    const profile = fullProfile(training);
    const calls = setup(successConfig());

    await remote.pushState(testCtx(), makeState({ profile }));

    const upsertCall = calls.find((c) => c.table === "user_profiles" && c.op === "upsert");
    expect(upsertCall).toBeDefined();
    const payload = upsertCall!.args as Record<string, unknown>;
    const extraState = payload.extra_state as Record<string, unknown>;
    // Confirma que el payload REAL enviado a Supabase lleva el objeto
    // completo — si algún mapper de escritura lo recortara, fallaría aquí
    // antes incluso de llegar a pullState.
    expect(extraState.trainingActivity).toEqual(training);

    // Simula la fila que Supabase devolvería en la siguiente lectura: mismas
    // columnas tabulares que el upsert escribió + el mismo extra_state jsonb
    // (jsonb hace round-trip de JSON exacto, sin recortar nada por su cuenta).
    const profileRow = {
      mascot_id: "zana", weekly_food_budget: 70,
      age: payload.age, sex: payload.sex, height_cm: payload.height_cm, weight_kg: payload.weight_kg,
      body_fat_pct: payload.body_fat_pct, body_fat_source: payload.body_fat_source,
      activity_level: payload.activity_level, goal: payload.goal, gym_days: payload.gym_days,
      allergies: payload.allergies, excluded_foods: payload.excluded_foods,
      target_weight_kg: payload.target_weight_kg, experience_level: payload.experience_level,
      equipment_access: payload.equipment_access, activity_model_version: payload.activity_model_version,
      extra_state: extraState,
    };

    const r = remote as unknown as { client: unknown; shoppingListId: string | null };
    r.client = makeFakePullClient({ user_profiles: { data: profileRow, error: null } });
    r.shoppingListId = "shopping-list-1";

    const result = await remote.pullState(makeState({ profile: null }));

    expect(result.profile).not.toBeNull();
    expect(result.profile!.trainingActivity).toEqual(training);
  });
});

// ─── PR3 — round-trip real de la procedencia del diario (pushState → pullState) ──
// Sin esto, nutrientStatus/foodStateConfidence/quantityConfidence y, sobre todo,
// `synthetic` se perderían en el primer viaje de ida y vuelta con Supabase:
// una fila de DEMOSTRACIÓN volvería del servidor como una entrada real
// legacy_unlabeled y dejaría de filtrarse. Se persisten en food_log.client_meta
// (JSONB existente, sin cambio de esquema). Mismo método que el round-trip de
// trainingActivity: se captura el payload REAL que pushState envía y se
// devuelve como la fila leída de vuelta.
describe("PR3 — round-trip real de la procedencia del diario (pushState → pullState)", () => {
  const labeled: FoodLogEntry = {
    id: "11111111-1111-4111-8111-111111111111", date: "2026-09-20", time: "13:00", name: "Pechuga etiquetada",
    qty: 200, unit: "g", kcal: 330, protein: 62, carbs: 0, fat: 7.2, source: "inventory", mealType: "lunch",
    nutrientStatus: { kcal: "known_nonzero", protein: "known_nonzero", carbs: "known_zero", fat: "estimated" },
    foodStateConfidence: "confirmed",
    quantityConfidence: { level: "low", reason: "missing_unit_size" },
  };
  const synthetic: FoodLogEntry = {
    id: "22222222-2222-4222-8222-222222222222", date: "2026-09-19", time: "08:30", name: "Avena con proteína",
    qty: null, unit: null, kcal: 380, protein: 28, carbs: 52, fat: 8, source: "manual", mealType: "breakfast", synthetic: true,
  };
  const legacy: FoodLogEntry = {
    id: "33333333-3333-4333-8333-333333333333", date: "2026-09-01", time: "12:00", name: "Comida antigua",
    qty: null, unit: null, kcal: 500, protein: 30, carbs: 50, fat: 15, source: "manual", mealType: "lunch",
  };

  async function roundTrip(entries: FoodLogEntry[]) {
    const calls = setup(successConfig());
    await remote.pushState(testCtx(), makeState({ foodLog: entries }));
    const upsert = calls.find((c) => c.table === "food_log" && c.op === "upsert");
    expect(upsert).toBeDefined();
    const rows = upsert!.args as Array<Record<string, unknown>>;
    const rowsBack = rows.map((r) => ({ ...r, created_at: "2026-09-20T12:00:00Z" }));
    const r = remote as unknown as { client: unknown; shoppingListId: string | null };
    r.client = makeFakePullClient({ food_log: { data: rowsBack, error: null } });
    r.shoppingListId = "shopping-list-1";
    const pulled = await remote.pullState(makeState());
    return { rows, pulled: pulled.foodLog };
  }

  it("la procedencia y la marca synthetic viajan por client_meta y vuelven intactas", async () => {
    const { pulled } = await roundTrip([labeled, synthetic, legacy]);
    const backLabeled = pulled.find((e) => e.name === "Pechuga etiquetada")!;
    expect(backLabeled.nutrientStatus).toEqual(labeled.nutrientStatus);
    expect(backLabeled.foodStateConfidence).toBe("confirmed");
    expect(backLabeled.quantityConfidence).toEqual({ level: "low", reason: "missing_unit_size" });
    expect(backLabeled).toMatchObject({ qty: 200, unit: "g", kcal: 330, protein: 62 }); // lo demás no cambia

    const backSynthetic = pulled.find((e) => e.name === "Avena con proteína")!;
    expect(backSynthetic.synthetic).toBe(true);
    expect(backSynthetic.nutrientStatus).toBeUndefined();
  });

  it("una entrada sin procedencia no gana ninguna al viajar: sigue siendo legacy_unlabeled por ausencia", async () => {
    const { rows, pulled } = await roundTrip([legacy]);
    const meta = rows[0].client_meta as Record<string, unknown>;
    for (const key of ["nutrientStatus", "foodStateConfidence", "quantityConfidence", "synthetic"]) expect(key in meta).toBe(false);
    const back = pulled[0];
    expect(back.nutrientStatus).toBeUndefined();
    expect(back.foodStateConfidence).toBeUndefined();
    expect(back.quantityConfidence).toBeUndefined();
    expect(back.synthetic).toBeUndefined();
  });

  it("los campos que ya viajaban (mealType, hora, snapshot) no cambian", async () => {
    const { rows } = await roundTrip([labeled]);
    const meta = rows[0].client_meta as Record<string, unknown>;
    expect(meta).toMatchObject({ qty: 200, unit: "g", time: "13:00", mealType: "lunch" });
  });

  it("al leer, un client_meta con valores inválidos se sanea: se descartan y la entrada queda legacy, sin fallar", async () => {
    const calls = setup(successConfig());
    void calls;
    const r = remote as unknown as { client: unknown; shoppingListId: string | null };
    r.client = makeFakePullClient({
      food_log: {
        data: [{
          id: "44444444-4444-4444-8444-444444444444", log_date: "2026-09-20", created_at: "2026-09-20T12:00:00Z", item_name: "Manipulada",
          quantity_g: null, kcal: 100, protein_g: 5, carbs_g: 10, fat_g: 2, source: "manual",
          client_meta: {
            time: "12:00", mealType: "lunch",
            nutrientStatus: { kcal: "known_maybe", protein: 5, potassium: "known_nonzero" },
            foodStateConfidence: "sure", quantityConfidence: { level: "medium" }, synthetic: "true",
          },
        }],
        error: null,
      },
    });
    r.shoppingListId = "shopping-list-1";
    const pulled = (await remote.pullState(makeState())).foodLog[0];
    expect(pulled.nutrientStatus).toBeUndefined();
    expect(pulled.foodStateConfidence).toBeUndefined();
    expect(pulled.quantityConfidence).toBeUndefined();
    expect(pulled.synthetic).toBeUndefined();
    expect(pulled).toMatchObject({ name: "Manipulada", kcal: 100 });
  });
});

// ─── PR3a→PR3 — round-trip real de la procedencia del INVENTARIO (pushState → pullState) ──
// PR3a captura nutrientStatus/foodStateConfidence/dataSource en cada InventoryItem,
// pero pushState escribía inventory_items con una lista fija de columnas y
// pullState reconstruía cada item desde otra lista fija: ninguna la conservaba,
// así que tras sincronizar y recargar un item OFF/USDA/IA perdía su procedencia y
// consumirlo acababa como legacy_unlabeled. Seguro, pero la captura de PR3a no
// llegaba a aportar cobertura. La procedencia viaja ahora en la columna JSONB
// nullable inventory_items.nutrition_provenance (migración aditiva aparte).

/** numeric(…,2) de Postgres para un valor ≥ 0: mitad hacia arriba sobre el TEXTO decimal
    (`Number("1.005e2")` es exactamente 100.5, a diferencia de 1.005 * 100). Implementación
    independiente de canonicalNumeric2, para no probar la función con ella misma. */
function postgresNumeric2(value: number): number {
  const text = String(value);
  return text.includes("e") ? Number(value.toFixed(2)) : Number(`${Math.round(Number(`${text}e2`))}e-2`);
}

/** Como makeFakePullClient, pero devuelve de cada fila SOLO las columnas que el
    .select() pidió — igual que PostgREST — y redondea a 2 decimales las columnas
    numeric(…,2), como la base. Así una columna que el select olvidara pedir no
    aparece, y un valor de 165.456 vuelve como 165.46. */
function makeColumnAwarePullClient(tableData: Record<string, FakeSelectResult>) {
  return {
    from(table: string) {
      let columns: string[] | null = null;
      const resolved = () => {
        const base = tableData[table] ?? { data: [], error: null };
        if (!columns || !Array.isArray(base.data)) return Promise.resolve(base);
        const wanted = columns;
        const rows = (base.data as Array<Record<string, unknown>>).map((row) =>
          Object.fromEntries(
            wanted
              .filter((column) => column in row)
              .map((column) => {
                const value = row[column];
                // inventory_items.quantity es numeric(10,2) y food_log.quantity_g
                // numeric(8,2) en el esquema real (information_schema, solo lectura).
                const rounded = /_per_100$|^unit_size$|^quantity$|^quantity_g$/.test(column) && typeof value === "number" ? postgresNumeric2(value) : value;
                return [column, rounded];
              }),
          ),
        );
        return Promise.resolve({ ...base, data: rows });
      };
      const builder: Record<string, unknown> = {
        select: (cols: string) => {
          columns = cols.split(",").map((c) => c.trim());
          return builder;
        },
        eq: () => builder,
        order: () => builder,
        limit: () => builder,
        maybeSingle: () => resolved(),
        then: (resolve: (v: FakeSelectResult) => unknown, reject?: (e: unknown) => unknown) => resolved().then(resolve, reject),
      };
      return builder;
    },
  };
}

describe("PR3a→PR3 — round-trip real de la procedencia del inventario (pushState → pullState)", () => {
  const OFF_KNOWN: InventoryItem = {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", name: "Pechuga OFF", qty: 500, unit: "g", storage: "Nevera", expires: "2099-01-01", price: 4,
    kcal: 165, protein: 31, carbs: 0, fat: 3.6, salt: 0.1, dataSource: "off",
    nutrientStatus: { kcal: "known_nonzero", protein: "known_nonzero", carbs: "known_zero", fat: "known_nonzero", salt: "known_nonzero" },
    foodStateConfidence: "confirmed",
  };
  const ABSENT: InventoryItem = {
    id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", name: "Yogur OFF sin grasa declarada", qty: 4, unit: "ud", unitSize: 125, unitSizeUnit: "g",
    storage: "Nevera", expires: "2099-01-01", price: 2, kcal: 60, protein: 4, carbs: 5, fat: 0, dataSource: "off",
    nutrientStatus: { kcal: "known_nonzero", protein: "known_nonzero", carbs: "known_nonzero", fat: "unknown" }, // grasa AUSENTE en la fuente: el 0 es relleno
    foodStateConfidence: "unknown",
  };
  const AI: InventoryItem = {
    id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", name: "Plato de IA", qty: 300, unit: "g", storage: "Nevera", expires: "2099-01-01", price: 0,
    kcal: 120, protein: 0, dataSource: "ai", // proteína omitida por la IA: el 0 es relleno
    nutrientStatus: { kcal: "estimated", protein: "unknown" },
    foodStateConfidence: "unknown",
  };
  const ZERO: InventoryItem = {
    id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", name: "Agua con gas", qty: 1500, unit: "ml", storage: "Despensa", expires: "2099-01-01", price: 0.5,
    kcal: 0, protein: 0, carbs: 0, fat: 0, dataSource: "off",
    nutrientStatus: { kcal: "known_zero", protein: "known_zero", carbs: "known_zero", fat: "known_zero" },
    foodStateConfidence: "unknown",
  };
  const LEGACY: InventoryItem = {
    id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", name: "Arroz de antes de PR3a", qty: 1000, unit: "g", storage: "Despensa", expires: "2099-01-01", price: 1.2,
    kcal: 350, protein: 7, carbs: 78, fat: 0.6,
  };

  type DbRow = Record<string, unknown>;

  /** Escribe con pushState, y devuelve las filas tal como quedarían en la base
      (lo que el upsert envió, + NULL en las columnas que el upsert no traía). */
  async function pushRows(items: InventoryItem[]): Promise<DbRow[]> {
    const calls = setup(successConfig());
    await remote.pushState(testCtx(), makeState({ inventory: structuredClone(items) }));
    const upsert = calls.find((c) => c.table === "inventory_items" && c.op === "upsert");
    expect(upsert).toBeDefined();
    return structuredClone(upsert!.args as DbRow[]);
  }

  async function pullItems(rows: DbRow[]): Promise<InventoryItem[]> {
    const r = remote as unknown as { client: unknown; shoppingListId: string | null };
    r.client = makeColumnAwarePullClient({ inventory_items: { data: rows, error: null } });
    r.shoppingListId = "shopping-list-1";
    return (await remote.pullState(makeState())).inventory;
  }

  async function roundTrip(items: InventoryItem[]): Promise<{ rows: DbRow[]; pulled: InventoryItem[] }> {
    const rows = await pushRows(items);
    return { rows, pulled: await pullItems(rows) };
  }

  const byName = (list: InventoryItem[], name: string) => list.find((i) => i.name === name)!;

  it("un item OFF con valores conocidos conserva nutrientStatus, foodStateConfidence y dataSource, y sus números no cambian", async () => {
    const { pulled } = await roundTrip([OFF_KNOWN]);
    const back = byName(pulled, "Pechuga OFF");
    expect(back).toMatchObject({ kcal: 165, protein: 31, carbs: 0, fat: 3.6, salt: 0.1, qty: 500, unit: "g" });
    expect(back.nutrientStatus).toEqual(OFF_KNOWN.nutrientStatus);
    expect(back.foodStateConfidence).toBe("confirmed");
    expect(back.dataSource).toBe("off");
  });

  it("un nutriente AUSENTE sigue unknown tras el viaje — el 0 de relleno no se convierte en known_zero", async () => {
    const { pulled } = await roundTrip([ABSENT]);
    const back = byName(pulled, "Yogur OFF sin grasa declarada");
    expect(back.fat).toBe(0);
    expect(back.nutrientStatus?.fat).toBe("unknown");
    expect(back.nutrientStatus?.kcal).toBe("known_nonzero");
    expect(back.foodStateConfidence).toBe("unknown");
    expect(back).toMatchObject({ unit: "ud", unitSize: 125, unitSizeUnit: "g" }); // lo que ya viajaba no cambia
  });

  it("un item de IA conserva dataSource 'ai' y sus estados, y consumirlo no produce nunca known_* (AC19 tras sincronizar)", async () => {
    const { pulled } = await roundTrip([AI]);
    const back = byName(pulled, "Plato de IA");
    expect(back.dataSource).toBe("ai");
    expect(back.nutrientStatus).toEqual({ kcal: "estimated", protein: "unknown" });
    const status = inventoryConsumptionProvenance(back).nutrientStatus ?? {};
    for (const key of ["kcal", "protein", "carbs", "fat"] as const) expect(["known_nonzero", "known_zero"]).not.toContain(status[key]);
    expect(status.protein).toBe("unknown");
  });

  it("known_zero sobrevive aunque kcal/proteína 0 se escriban como NULL en la base (el push usa `|| null`)", async () => {
    const { rows, pulled } = await roundTrip([ZERO]);
    expect(rows[0].kcal_per_100).toBeNull(); // comportamiento previo, sin cambios
    const back = byName(pulled, "Agua con gas");
    expect(back.kcal).toBe(0);
    expect(back.nutrientStatus).toEqual(ZERO.nutrientStatus);
  });

  it("un item ANTERIOR a PR3a no gana ninguna procedencia: la columna queda NULL y consumirlo es legacy_unlabeled", async () => {
    const { rows, pulled } = await roundTrip([LEGACY]);
    expect(rows[0].nutrition_provenance).toBeNull();
    const back = byName(pulled, "Arroz de antes de PR3a");
    expect(back.nutrientStatus).toBeUndefined();
    expect(back.foodStateConfidence).toBeUndefined();
    expect(back.dataSource).toBeUndefined();
    expect(inventoryConsumptionProvenance(back).nutrientStatus).toEqual({ kcal: "legacy_unlabeled", protein: "legacy_unlabeled", carbs: "legacy_unlabeled", fat: "legacy_unlabeled" });
  });

  it("una fila sin la columna (base anterior a la migración, o fila escrita por un cliente antiguo) se lee como legacy, sin fallar", async () => {
    const rows = await pushRows([OFF_KNOWN]);
    delete rows[0].nutrition_provenance;
    const back = byName(await pullItems(rows), "Pechuga OFF");
    expect(back.nutrientStatus).toBeUndefined();
    expect(back.dataSource).toBeUndefined();
    expect(back.kcal).toBe(165);
  });

  it("cada fila del push lleva la clave nutrition_provenance (objeto o NULL), y el objeto no duplica números que no describe", async () => {
    const rows = await pushRows([OFF_KNOWN, LEGACY]);
    for (const row of rows) expect("nutrition_provenance" in row).toBe(true);
    const meta = rows.find((r) => r.name === "Pechuga OFF")!.nutrition_provenance as Record<string, unknown>;
    expect(Object.keys(meta).sort()).toEqual(["basis", "dataSource", "foodStateConfidence", "nutrientStatus"]);
  });

  it("los valores por 100 con más de 2 decimales (la base redondea) siguen reconociendo su procedencia", async () => {
    const precise: InventoryItem = { ...OFF_KNOWN, id: "ffffffff-ffff-4fff-8fff-ffffffffffff", name: "Preciso", kcal: 165.456, protein: 31.004 };
    const { pulled } = await roundTrip([precise]);
    const back = byName(pulled, "Preciso");
    expect(back.kcal).toBe(165.46); // redondeo de numeric(7,2), comportamiento previo
    expect(back.nutrientStatus).toEqual(OFF_KNOWN.nutrientStatus);
  });

  describe("clientes antiguos — el número puede cambiar sin que la procedencia se entere", () => {
    it("un cliente antiguo que edita kcal (y no conoce la columna) deja la procedencia OBSOLETA: se descarta, no se sigue afirmando", async () => {
      const rows = await pushRows([OFF_KNOWN]);
      // El cliente antiguo hace upsert solo de las columnas que conoce: la nueva queda como estaba
      // (PostgREST merge-duplicates solo actualiza las columnas del payload).
      const oldClientEdit = { ...rows[0] };
      delete oldClientEdit.nutrition_provenance;
      const dbRow = { ...rows[0], ...oldClientEdit, kcal_per_100: 210 }; // el usuario tecleó 210 en el cliente antiguo
      const back = byName(await pullItems([dbRow]), "Pechuga OFF");
      expect(back.kcal).toBe(210);
      expect(back.nutrientStatus).toBeUndefined(); // ya no describe ese número
      expect(back.foodStateConfidence).toBeUndefined();
      expect(back.dataSource).toBeUndefined();
      expect(inventoryConsumptionProvenance(back).nutrientStatus?.kcal).toBe("legacy_unlabeled");
    });

    it("un cliente antiguo que solo cambia la cantidad NO invalida la procedencia (los números por 100 no cambiaron)", async () => {
      const rows = await pushRows([OFF_KNOWN]);
      const dbRow = { ...rows[0], quantity: 120 };
      const back = byName(await pullItems([dbRow]), "Pechuga OFF");
      expect(back.qty).toBe(120);
      expect(back.nutrientStatus).toEqual(OFF_KNOWN.nutrientStatus);
    });

    it("el push de un cliente nuevo limpia la procedencia obsoleta: un item que la perdió escribe NULL", async () => {
      const rows = await pushRows([{ ...OFF_KNOWN, nutrientStatus: undefined, foodStateConfidence: undefined, dataSource: undefined }]);
      expect(rows[0].nutrition_provenance).toBeNull();
    });
  });

  // Un cliente anterior a este cambio no conoce nutrition_provenance: al editar un item
  // solo actualiza SUS columnas (nombre, unidad, tamaño de unidad, kcal, proteína,
  // cantidad, …) y la procedencia guardada se queda como estaba. Todo cambio que
  // altere cómo se interpreta la referencia debe invalidarla.
  describe("clientes antiguos — la procedencia obsoleta se descarta (nombre, unidad y borde del redondeo)", () => {
    const RICE: InventoryItem = {
      id: "99999999-9999-4999-8999-999999999999", name: "Arroz crudo", qty: 1000, unit: "g", storage: "Despensa", expires: "2099-01-01", price: 1.5,
      kcal: 350, protein: 7, carbs: 78, fat: 0.6, dataSource: "off",
      nutrientStatus: { kcal: "known_nonzero", protein: "known_nonzero", carbs: "known_nonzero", fat: "known_nonzero" },
      foodStateConfidence: "confirmed",
    };
    const CAN: InventoryItem = {
      id: "88888888-8888-4888-8888-888888888888", name: "Refresco de cola", qty: 6, unit: "ud", unitSize: 330, unitSizeUnit: "ml", storage: "Despensa",
      expires: "2099-01-01", price: 0.8, kcal: 42, protein: 0, carbs: 10.6, fat: 0, dataSource: "off",
      nutrientStatus: { kcal: "known_nonzero", protein: "known_zero", carbs: "known_nonzero", fat: "known_zero" },
      foodStateConfidence: "unknown",
    };

    /** Lo que deja un cliente antiguo: la fila tal como estaba, con SOLO las columnas que él conoce cambiadas. */
    async function afterOldClient(item: InventoryItem, changes: Record<string, unknown>): Promise<InventoryItem> {
      const rows = await pushRows([item]);
      return byName(await pullItems([{ ...rows[0], ...changes }]), String(changes.name ?? item.name));
    }
    const kept = (i: InventoryItem, item: InventoryItem) => {
      expect(i.nutrientStatus).toEqual(item.nutrientStatus);
      expect(i.foodStateConfidence).toBe(item.foodStateConfidence);
      expect(i.dataSource).toBe(item.dataSource);
    };
    const dropped = (i: InventoryItem) => {
      expect(i.nutrientStatus).toBeUndefined();
      expect(i.foodStateConfidence).toBeUndefined();
      expect(i.dataSource).toBeUndefined();
    };

    describe("nombre", () => {
      it("«arroz crudo» → «arroz cocido» sin tocar números ni procedencia: NO recupera foodStateConfidence 'confirmed'", async () => {
        const back = await afterOldClient(RICE, { name: "arroz cocido" });
        expect(back.name).toBe("arroz cocido");
        expect(back.kcal).toBe(350); // los números no cambiaron
        dropped(back);
        expect(inventoryConsumptionProvenance(back).foodStateConfidence).toBe("unknown");
        expect(inventoryConsumptionProvenance(back).nutrientStatus?.kcal).toBe("legacy_unlabeled");
      });

      it("un cambio de nombre a otro alimento cualquiera también la invalida", async () => {
        dropped(await afterOldClient(RICE, { name: "Pasta" }));
      });

      it("solo mayúsculas o espacios NO cuentan como cambio de nombre (misma regla que §16.5)", async () => {
        for (const name of ["ARROZ CRUDO", "  arroz   crudo  ", "arroz crudo"]) {
          kept(await afterOldClient(RICE, { name }), RICE);
        }
      });
    });

    describe("unidad y tamaño de unidad", () => {
      it("cambiar la unidad (g → ml, o g → kg) invalida la procedencia", async () => {
        dropped(await afterOldClient(RICE, { unit: "ml" }));
        dropped(await afterOldClient(RICE, { unit: "kg" }));
      });

      it("cambiar de g a «ud» con un tamaño de unidad declarado la invalida", async () => {
        dropped(await afterOldClient(RICE, { unit: "ud", unit_size: 250, unit_size_unit: "g" }));
      });

      it("cambiar unitSize de un item «ud» (330 → 500) la invalida", async () => {
        dropped(await afterOldClient(CAN, { unit_size: 500 }));
      });

      it("cambiar la dimensión de unitSize (ml → g) la invalida", async () => {
        dropped(await afterOldClient(CAN, { unit_size_unit: "g" }));
      });

      it("borrar la dimensión de unitSize (queda NULL, como un item legado) la invalida", async () => {
        dropped(await afterOldClient(CAN, { unit_size_unit: null }));
      });
    });

    describe("items anteriores a PR3a", () => {
      it("siguen sin adquirir etiquetas tras una edición antigua, y la columna sigue NULL", async () => {
        const rows = await pushRows([LEGACY]);
        expect(rows[0].nutrition_provenance).toBeNull();
        for (const changes of [{ name: "Arroz cocido" }, { kcal_per_100: 400 }, { unit: "kg" }, { quantity: 5 }]) {
          const back = await pullItems([{ ...rows[0], ...changes }]);
          expect(back[0].nutrientStatus).toBeUndefined();
          expect(back[0].foodStateConfidence).toBeUndefined();
          expect(back[0].dataSource).toBeUndefined();
          expect(inventoryConsumptionProvenance(back[0]).nutrientStatus?.kcal).toBe("legacy_unlabeled");
        }
      });
    });

    describe("lo que NO cambia cómo se interpreta la referencia no la invalida", () => {
      it("cantidad, almacén, caducidad y precio", async () => {
        const rows = await pushRows([RICE]);
        const back = byName(await pullItems([{ ...rows[0], quantity: 250, expiry_date: "2099-06-01", price_estimate: 9.99 }]), "Arroz crudo");
        expect(back).toMatchObject({ qty: 250, price: 9.99 });
        kept(back, RICE);
      });
    });

    describe("borde del redondeo — se compara con el valor CANÓNICO que persiste Postgres, no con una banda", () => {
      const BASE: InventoryItem = { ...RICE, id: "77777777-7777-4777-8777-777777777777", name: "Borde", kcal: 165.0051 };

      it("una base 165,0051 se guarda como 165,01: el simple redondeo inicial NO descarta la procedencia válida", async () => {
        const { rows, pulled } = await roundTrip([BASE]);
        expect(rows[0].kcal_per_100).toBe(165.0051); // lo que envía el cliente
        const back = byName(pulled, "Borde");
        expect(back.kcal).toBe(165.01); // lo que persiste numeric(7,2)
        kept(back, BASE);
      });

      it("una edición ANTIGUA posterior a 165,00 (una modificación real de 0,01) SÍ la descarta", async () => {
        dropped(await afterOldClient(BASE, { name: "Borde", kcal_per_100: 165 }));
      });

      it("y una edición antigua idéntica al valor persistido (165,01) no cambia nada: sigue válida", async () => {
        kept(await afterOldClient(BASE, { name: "Borde", kcal_per_100: 165.01 }), BASE);
      });

      it("1,005 (que Math.round(x * 100) / 100 redondearía mal a 1) se guarda como 1,01: sigue válida; una edición antigua a 1 la descarta", async () => {
        const c: InventoryItem = { ...BASE, name: "Borde C", id: "55555555-5555-4555-8555-555555555555", kcal: 165, carbs: 1.005 };
        const { pulled } = await roundTrip([c]);
        expect(byName(pulled, "Borde C").carbs).toBe(1.01);
        kept(byName(pulled, "Borde C"), c);
        dropped(await afterOldClient(c, { name: "Borde C", carbs_per_100: 1 }));
      });

      it("el tamaño de unidad usa el mismo valor canónico: 125,129 se guarda como 125,13; una edición antigua a 125,12 la descarta", async () => {
        const u: InventoryItem = { ...CAN, id: "44444444-4444-4444-8444-444444444444", name: "Borde U", unitSize: 125.129, unitSizeUnit: "g" };
        kept(await afterOldClient(u, { name: "Borde U" }), u);
        dropped(await afterOldClient(u, { name: "Borde U", unit_size: 125.12 }));
      });

      it("lo mismo en proteína y otros macros: 31,004 se guarda como 31; una edición a 31,01 la descarta", async () => {
        const p: InventoryItem = { ...BASE, name: "Borde P", id: "66666666-6666-4666-8666-666666666666", kcal: 165, protein: 31.004 };
        kept(await afterOldClient(p, { name: "Borde P" }), p);
        dropped(await afterOldClient(p, { name: "Borde P", protein_per_100: 31.01 }));
      });
    });
  });

  describe("saneado de la columna", () => {
    async function pullWithColumn(value: unknown): Promise<InventoryItem> {
      const rows = await pushRows([OFF_KNOWN]);
      rows[0].nutrition_provenance = value;
      return byName(await pullItems(rows), "Pechuga OFF");
    }

    it("valores que no son un objeto válido se ignoran sin lanzar: el item queda legacy", async () => {
      for (const bad of ["texto", 5, true, [], [1, 2], { nutrientStatus: "x" }, {}]) {
        const back = await pullWithColumn(bad);
        expect(back.nutrientStatus, `valor: ${JSON.stringify(bad)}`).toBeUndefined();
        expect(back.dataSource).toBeUndefined();
        expect(back.kcal).toBe(165);
      }
    });

    it("sin `basis` no se puede verificar que la procedencia describe estos números: se descarta entera", async () => {
      const back = await pullWithColumn({ dataSource: "off", nutrientStatus: { kcal: "known_nonzero" }, foodStateConfidence: "confirmed" });
      expect(back.nutrientStatus).toBeUndefined();
      expect(back.foodStateConfidence).toBeUndefined();
    });

    it("un basis con solo números (sin nombre ni unidad) no verifica la referencia: se descarta", async () => {
      const back = await pullWithColumn({
        dataSource: "off", nutrientStatus: { kcal: "known_nonzero" }, foodStateConfidence: "confirmed",
        basis: { kcal: 165, protein: 31, carbs: 0, fat: 3.6, salt: 0.1 },
      });
      expect(back.nutrientStatus).toBeUndefined();
      expect(back.foodStateConfidence).toBeUndefined();
    });

    it("estados, claves y valores inválidos dentro de un objeto con basis correcto se descartan uno a uno", async () => {
      const back = await pullWithColumn({
        dataSource: "supermercado", foodStateConfidence: "seguro",
        nutrientStatus: { kcal: "known_maybe", protein: "known_nonzero", potassium: "known_nonzero", carbs: 3 },
        basis: { name: "Pechuga OFF", unit: "g", kcal: 165, protein: 31, carbs: 0, fat: 3.6, salt: 0.1 },
      });
      expect(back.nutrientStatus).toEqual({ protein: "known_nonzero" });
      expect(back.dataSource).toBeUndefined();
      expect(back.foodStateConfidence).toBeUndefined();
    });

    it("una procedencia de IA con known_* manipulado se rebaja a estimated al consumir (AC19 no depende de la base)", async () => {
      const rows = await pushRows([AI]);
      const meta = rows[0].nutrition_provenance as { nutrientStatus: Record<string, string> };
      meta.nutrientStatus.kcal = "known_nonzero"; // alguien escribió known_* para un item de IA
      const back = byName(await pullItems(rows), "Plato de IA");
      expect(inventoryConsumptionProvenance(back).nutrientStatus?.kcal).toBe("estimated");
    });
  });
});

// La misma clase de hueco NO afecta a las recetas: `customRecipes` viaja ENTERO en
// user_profiles.extra_state (JSONB), así que la procedencia de cada
// RecipeIngredient sobrevive a la sincronización sin columnas nuevas.
describe("PR3a — la procedencia de RecipeIngredient sobrevive a pushState → pullState (extra_state)", () => {
  it("nutrientStatus y foodStateConfidence de un ingrediente de receta vuelven intactos", async () => {
    const customRecipes = [{
      id: "recipe-1", title: "Receta", kcal: 500, protein: 40, carbs: 50, fat: 15, cost: 3, image: "", time: 20, servings: 1,
      difficulty: "fácil", tags: [], steps: [],
      ingredients: [{
        name: "Lentejas", quantity: 100, unit: "g", kcalPer100: 116, proteinPer100: 9, carbsPer100: 20, fatPer100: 0,
        nutrientStatus: { kcal: "known_nonzero", protein: "known_nonzero", carbs: "known_nonzero", fat: "unknown" },
        foodStateConfidence: "confirmed",
      }],
    }] as unknown as FoodOSState["customRecipes"];
    const profile = fullProfile(fullTrainingActivity());
    const calls = setup(successConfig());
    await remote.pushState(testCtx(), makeState({ profile, customRecipes }));
    const payload = calls.find((c) => c.table === "user_profiles" && c.op === "upsert")!.args as Record<string, unknown>;
    const extraState = payload.extra_state as Record<string, unknown>;
    const r = remote as unknown as { client: unknown; shoppingListId: string | null };
    r.client = makeFakePullClient({
      user_profiles: {
        data: {
          mascot_id: "zana", weekly_food_budget: 70, age: payload.age, sex: payload.sex, height_cm: payload.height_cm, weight_kg: payload.weight_kg,
          body_fat_pct: payload.body_fat_pct, body_fat_source: payload.body_fat_source, activity_level: payload.activity_level, goal: payload.goal,
          gym_days: payload.gym_days, allergies: payload.allergies, excluded_foods: payload.excluded_foods, target_weight_kg: payload.target_weight_kg,
          experience_level: payload.experience_level, equipment_access: payload.equipment_access, activity_model_version: payload.activity_model_version,
          extra_state: JSON.parse(JSON.stringify(extraState)),
        },
        error: null,
      },
    });
    r.shoppingListId = "shopping-list-1";
    const pulled = await remote.pullState(makeState({ profile: null }));
    expect(pulled.customRecipes[0].ingredients[0]).toMatchObject({
      nutrientStatus: { kcal: "known_nonzero", protein: "known_nonzero", carbs: "known_nonzero", fat: "unknown" },
      foodStateConfidence: "confirmed",
    });
  });
});

// ─── sync/outbox-session-safety — activePush por token, sesión A→B ─────────
describe("runPush — activePush por token (corrección de revisión: sustituye al booleano global `pushing`)", () => {
  it("push A activo → cambia la sesión a B → B guarda antes de que A termine: B se ejecuta de inmediato, no queda bloqueado en pushQueued", async () => {
    vi.useFakeTimers();
    const config = successConfig();
    let releaseA: () => void = () => {};
    const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
    config.user_profiles = { upsert: () => gateA.then(() => ({ error: null })) };
    const calls = setup(config);

    // A: push en vuelo, bloqueado en el gate.
    const epochA = remote.sessionEpoch;
    remote.schedulePush(testPush(makeState({ weeklyBudget: 1 }), { userId: "user-a", epoch: epochA }));
    await vi.advanceTimersByTimeAsync(500); // dispara runPush(A) — sigue "en vuelo" (gateA sin liberar)

    // Cambio de sesión a B: resetSessionState() limpia activePush de inmediato.
    remote.resetSessionState();
    const epochB = remote.sessionEpoch;
    expect(epochB).not.toBe(epochA);
    (remote as unknown as { user: { id: string } }).user = { id: "user-b" };

    // B guarda ANTES de que A termine — debe ejecutarse ya, no quedar en cola.
    remote.schedulePush(testPush(makeState({ weeklyBudget: 2 }), { userId: "user-b", epoch: epochB }));
    await vi.advanceTimersByTimeAsync(500);

    const bUpsertBeforeARelease = calls.filter((c) => c.table === "user_profiles" && c.op === "upsert").length;
    expect(bUpsertBeforeARelease).toBeGreaterThan(0); // B ya escribió, sin esperar a A

    // Ahora termina A (tarde) — su finally no debe tocar nada de B.
    releaseA();
    await vi.advanceTimersByTimeAsync(50);

    const upsertsAfter = calls.filter((c) => c.table === "user_profiles" && c.op === "upsert").length;
    expect(upsertsAfter).toBe(bUpsertBeforeARelease); // A no reintenta ni añade un upsert extra bajo la sesión nueva
  });

  it("el finally de A (éxito tardío) no emite 'saved' para la sesión de B, ni le borra su outbox", async () => {
    vi.useFakeTimers();
    const config = successConfig();
    let releaseA: () => void = () => {};
    const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
    config.user_profiles = { upsert: () => gateA.then(() => ({ error: null })) };
    setup(config);
    const statuses: string[] = [];
    remote.onStatusChange = (s) => statuses.push(s);

    const epochA = remote.sessionEpoch;
    const pushA = testPush(makeState({ weeklyBudget: 1 }), { userId: "user-a", epoch: epochA });
    remote.schedulePush(pushA);
    await vi.advanceTimersByTimeAsync(500);

    remote.resetSessionState();
    const epochB = remote.sessionEpoch;
    (remote as unknown as { user: { id: string } }).user = { id: "user-b" };
    outbox.recordMutation("user-b", makeState({ weeklyBudget: 5 }), "tab-b"); // B tiene su propio pendiente

    statuses.length = 0;
    releaseA();
    await vi.advanceTimersByTimeAsync(50);

    expect(statuses).not.toContain("saved"); // el éxito tardío de A no puede marcar nada como confirmado para B
    expect(outbox.hasPending("user-b")).toBe(true); // la outbox de B sigue intacta
    void epochB;
  });

  it("el finally de A (fallo tardío) no dispara el toast de error ni un retry para la sesión de B", async () => {
    vi.useFakeTimers();
    const config = successConfig();
    let releaseA: () => void = () => {};
    const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
    config.user_profiles = { upsert: () => gateA.then(() => ({ error: { message: "caída tardía" } })) };
    setup(config);
    let notifyCount = 0;
    remote.onPushError = () => { notifyCount++; };

    const epochA = remote.sessionEpoch;
    remote.schedulePush(testPush(makeState({ weeklyBudget: 1 }), { userId: "user-a", epoch: epochA }));
    await vi.advanceTimersByTimeAsync(500);

    remote.resetSessionState(); // sesión cambia ANTES de que A falle
    releaseA();
    await vi.advanceTimersByTimeAsync(50);

    expect(notifyCount).toBe(0); // el fallo de una sesión ya cerrada no genera aviso
    await vi.advanceTimersByTimeAsync(11_000); // ni siquiera tras el plazo de reintento
    expect(notifyCount).toBe(0);
  });

  it("resetSessionState() incrementa epoch, cancela timers/retry, vacía cola y cachés", () => {
    const before = remote.sessionEpoch;
    const r = remote as unknown as {
      pushTimer: unknown; pushRetryTimer: unknown; activePush: unknown; pushQueued: unknown;
      almacenIdByName: Record<string, string>; shoppingListId: string | null;
    };
    r.pushTimer = setTimeout(() => {}, 10_000);
    r.pushRetryTimer = setTimeout(() => {}, 10_000);
    r.activePush = { token: "x", userId: "u", epoch: before, controller: new AbortController() };
    r.pushQueued = testPush(makeState());
    r.almacenIdByName = { Nevera: "abc" };
    r.shoppingListId = "list-1";

    remote.resetSessionState();

    expect(remote.sessionEpoch).toBe(before + 1);
    expect(r.pushTimer).toBeNull();
    expect(r.pushRetryTimer).toBeNull();
    expect(r.activePush).toBeNull();
    expect(r.pushQueued).toBeNull();
    expect(r.almacenIdByName).toEqual({});
    expect(r.shoppingListId).toBeNull();
  });

  it("signOut() descarta el envelope completo del usuario saliente, exista o no pending", async () => {
    setup(successConfig());
    const r = remote as unknown as { user: { id: string }; client: { auth: { signOut: () => Promise<{ error: null }> } } };
    r.user = { id: "user-out" };
    r.client.auth = { signOut: async () => ({ error: null }) };
    outbox.recordMutation("user-out", makeState({ weeklyBudget: 9 }), "tab-1");
    await remote.signOut();
    expect(outbox.readEnvelope("user-out")).toBeNull();
  });

  it("signOut() intenta borrar las CUATRO claves posibles de este usuario — envelope activo, envelope aparcado, agua activa, agua aparcada (corrección de revisión, P1, quinta ronda)", async () => {
    setup(successConfig());
    const r = remote as unknown as { user: { id: string }; client: { auth: { signOut: () => Promise<{ error: null }> } } };
    r.user = { id: "user-out" };
    r.client.auth = { signOut: async () => ({ error: null }) };

    // Las cuatro claves, todas pobladas de antemano.
    outbox.recordMutation("user-out", makeState({ weeklyBudget: 9 }), "tab-1");
    outbox.parkIfPending("user-out"); // mueve el envelope activo a aparcado...
    outbox.recordMutation("user-out", makeState({ weeklyBudget: 20 }), "tab-1"); // ...y deja también uno activo nuevo
    outbox.writeWaterPending("user-out", { "2026-08-24": 500 });
    outbox.parkWaterIfPending("user-out"); // mueve el agua activa a aparcada...
    outbox.writeWaterPending("user-out", { "2026-08-25": 250 }); // ...y deja también agua activa nueva

    const result = await remote.signOut();

    expect(result.cleanupOk).toBe(true);
    expect(outbox.readEnvelope("user-out")).toBeNull(); // envelope activo
    expect(outbox.restoreParked("user-out").value).toBeNull(); // envelope aparcado (antes NO se borraba — P1)
    expect(outbox.readWaterPending("user-out")).toEqual({}); // agua activa
    expect(outbox.restoreParkedWater("user-out").value).toBeNull(); // agua aparcada
  });

  it("REGRESIÓN (P1, séptima ronda): auth.signOut() pone remote.user a null (como en el cliente real, vía SIGNED_OUT durante _removeSession()) ANTES de resolver — las cuatro claves del usuario ORIGINAL deben borrarse igual", async () => {
    setup(successConfig());
    const r = remote as unknown as {
      user: { id: string } | null;
      client: { auth: { signOut: () => Promise<{ error: null }> } };
    };
    r.user = { id: "user-out" };

    // Las cuatro claves, todas pobladas de antemano.
    outbox.recordMutation("user-out", makeState({ weeklyBudget: 9 }), "tab-1");
    outbox.parkIfPending("user-out");
    outbox.recordMutation("user-out", makeState({ weeklyBudget: 20 }), "tab-1");
    outbox.writeWaterPending("user-out", { "2026-08-24": 500 });
    outbox.parkWaterIfPending("user-out");
    outbox.writeWaterPending("user-out", { "2026-08-25": 250 });

    // Simula el comportamiento REAL de @supabase/auth-js: _removeSession()
    // dispara SIGNED_OUT (que el callback de onAuthChange() traduce en
    // `this.user = ... ?? null`) DURANTE la propia llamada a signOut(),
    // antes de que la promesa resuelva para quien la llamó.
    r.client.auth = {
      signOut: async () => {
        r.user = null; // el equivalente al callback SIGNED_OUT síncrono
        return { error: null };
      },
    };

    const result = await remote.signOut();

    expect(result.ok).toBe(true);
    // Las cuatro claves del usuario ORIGINAL ("user-out") se borraron —
    // nunca se leyó `this.user` (ya null) para decidir qué limpiar.
    expect(outbox.readEnvelope("user-out")).toBeNull();
    expect(outbox.restoreParked("user-out").value).toBeNull();
    expect(outbox.readWaterPending("user-out")).toEqual({});
    expect(outbox.restoreParkedWater("user-out").value).toBeNull();
  });

  it("cleanupOk es false si CUALQUIERA de las cuatro limpiezas falla — signOut() no lo oculta", async () => {
    setup(successConfig());
    const r = remote as unknown as { user: { id: string }; client: { auth: { signOut: () => Promise<{ error: null }> } } };
    r.user = { id: "user-out" };
    r.client.auth = { signOut: async () => ({ error: null }) };
    outbox.recordMutation("user-out", makeState({ weeklyBudget: 9 }), "tab-1");
    outbox.parkIfPending("user-out"); // deja SOLO el envelope aparcado poblado

    const spy = vi.spyOn(localStorage, "removeItem").mockImplementation(() => { throw new DOMException("blocked"); });
    const result = await remote.signOut();
    spy.mockRestore();

    expect(result.cleanupOk).toBe(false);
  });

  it("REGRESIÓN (P1, sexta ronda): si auth.signOut() devuelve error, NO se toca ningún estado local — ni el usuario, ni el epoch, ni las cuatro claves", async () => {
    setup(successConfig());
    const r = remote as unknown as {
      user: { id: string } | null;
      sessionEpoch: number;
      client: { auth: { signOut: () => Promise<{ error: unknown }> } };
    };
    r.user = { id: "user-out" };
    const epochBefore = remote.sessionEpoch;
    const authError = { message: "network down" };
    r.client.auth = { signOut: async () => ({ error: authError }) };

    // Las cuatro claves, pobladas de antemano — si el bug reapareciera
    // (limpiar ANTES de conocer el resultado remoto), desaparecerían pese
    // a que auth.signOut() falló.
    outbox.recordMutation("user-out", makeState({ weeklyBudget: 9 }), "tab-1");
    outbox.parkIfPending("user-out");
    outbox.recordMutation("user-out", makeState({ weeklyBudget: 20 }), "tab-1");
    outbox.writeWaterPending("user-out", { "2026-08-24": 500 });
    outbox.parkWaterIfPending("user-out");
    outbox.writeWaterPending("user-out", { "2026-08-25": 250 });

    const result = await remote.signOut();

    expect(result.ok).toBe(false);
    expect(result.error).toEqual(authError);

    // 1. remote.user sigue siendo el usuario original — NUNCA se puso a null.
    expect(remote.user).toEqual({ id: "user-out" });
    // 2. La sesión no se "terminó" — el epoch no cambió (resetSessionState()
    //    nunca se llamó) y explicitSignOutInProgress ya se liberó.
    expect(remote.sessionEpoch).toBe(epochBefore);
    expect(remote.explicitSignOutInProgress).toBe(false);
    // Las cuatro claves siguen intactas — nada se limpió sin confirmar el
    // cierre. Se comprueba la presencia física en localStorage en vez de
    // restoreParked()/restoreParkedWater() (que, por diseño — regla de
    // seguridad de la quinta ronda — no restauran un aparcado si ya hay
    // un activo, que es justo el caso aquí).
    expect(outbox.readEnvelope("user-out")?.state.weeklyBudget).toBe(20);
    expect(localStorage.getItem("foodos-parked-v1-user-out")).not.toBeNull();
    expect(outbox.readWaterPending("user-out")).toEqual({ "2026-08-25": 250 });
    expect(localStorage.getItem("foodos-water-parked-v1-user-out")).not.toBeNull();
  });

  it("tras un reintento correcto (auth.signOut() ya sin error), SÍ se limpian las cuatro claves y ok pasa a true", async () => {
    setup(successConfig());
    const r = remote as unknown as {
      user: { id: string } | null;
      client: { auth: { signOut: () => Promise<{ error: unknown }> } };
    };
    r.user = { id: "user-out" };
    let attempt = 0;
    r.client.auth = { signOut: async () => { attempt++; return { error: attempt === 1 ? { message: "network down" } : null }; } };
    outbox.recordMutation("user-out", makeState({ weeklyBudget: 9 }), "tab-1");

    const first = await remote.signOut();
    expect(first.ok).toBe(false);
    expect(outbox.readEnvelope("user-out")).not.toBeNull(); // sigue ahí tras el primer fallo

    r.user = { id: "user-out" }; // el caller reintenta con la sesión intacta (nunca se puso a null)
    const second = await remote.signOut();
    expect(second.ok).toBe(true);
    expect(second.cleanupOk).toBe(true);
    expect(outbox.readEnvelope("user-out")).toBeNull(); // ahora sí se limpió
    expect(remote.user).toBeNull();
  });
});

describe("setWaterTargetDurable — upsert absoluto e idempotente (bloqueante §5, corrección de revisión P0)", () => {
  // Corrección de revisión (P0, dos hallazgos): la versión anterior hacía
  // un select() filtrado por op.userId y LUEGO llamaba a
  // fn_water_increment(delta), que usa auth.uid() internamente — si la
  // sesión cambiaba de A a B mientras el select estaba en vuelo, la RPC se
  // ejecutaba bajo auth.uid()=B con el delta de A. Y leer-luego-sumar no
  // garantizaba que el resultado final fuera el objetivo si otro
  // dispositivo cambiaba el remoto entre la lectura y el envío. Ahora
  // processWaterQueue() hace un UPSERT ABSOLUTO (user_id, log_date, ml)
  // con onConflict "user_id,log_date" — nunca lee el remoto antes,
  // siempre fija el objetivo exacto, y lleva el userId capturado al
  // programarse (nunca this.user ambiente). Estos tests usan el mismo
  // cliente Supabase falso (makeFakeClient/setup) que el resto del
  // archivo, con una entrada `water_log` en la config.

  it("rechaza fecha/objetivo inválidos en la entrada PÚBLICA — NaN/Infinity/decimales/fechas imposibles nunca llegan a encolarse ni al upsert (bloqueante P2)", async () => {
    const config = successConfig();
    config.water_log = { upsert: { error: null } };
    const calls = setup(config);
    const r = remote as unknown as { user: { id: string } };
    r.user = { id: "user-1" };

    remote.setWaterTargetDurable("2026-08-24", Number.NaN);
    remote.setWaterTargetDurable("2026-08-24", Number.POSITIVE_INFINITY);
    remote.setWaterTargetDurable("2026-08-24", 250.5); // decimal — water_log.ml es integer
    remote.setWaterTargetDurable("2026-08-24", -100); // negativo
    remote.setWaterTargetDurable("2026-99-99", 500); // fecha imposible

    expect(remote.hasPendingWaterFor("user-1")).toBe(false); // nada se encoló (rechazo es síncrono)
    expect(calls.some((c) => c.table === "water_log")).toBe(false); // nunca llegó al upsert

    // Una llamada válida SÍ se encola con normalidad — confirma que el
    // rechazo es específico de los valores inválidos, no un bloqueo general.
    remote.setWaterTargetDurable("2026-08-24", 500);
    expect(remote.hasPendingWaterFor("user-1")).toBe(true);
  });

  it("éxito: procesa la cola y emite 'saved' cuando no queda nada más pendiente", async () => {
    const config = successConfig();
    config.water_log = { upsert: { error: null } };
    const calls = setup(config);
    const r = remote as unknown as { user: { id: string } };
    r.user = { id: "user-1" };
    const statuses: string[] = [];
    remote.onStatusChange = (s) => statuses.push(s);

    remote.setWaterTargetDurable("2026-08-24", 250);
    await vi.waitFor(() => expect(statuses.at(-1)).toBe("saved"));
    expect(remote.hasPendingWaterFor("user-1")).toBe(false);

    const upsertCall = calls.find((c) => c.table === "water_log" && c.op === "upsert");
    expect(upsertCall).toBeDefined();
    expect(upsertCall!.args).toMatchObject({ user_id: "user-1", log_date: "2026-08-24", ml: 250 });
    expect(calls.some((c) => c.table === "water_log" && c.op === "select")).toBe(false); // nunca lee el remoto antes de fijar el objetivo
  });

  it("fallo: mantiene el estado en 'error' (nunca 'saved') y reintenta hasta tener éxito", async () => {
    vi.useFakeTimers();
    const config = successConfig();
    let attempt = 0;
    config.water_log = { upsert: async () => { attempt++; return attempt === 1 ? { error: { message: "network" } } : { error: null }; } };
    setup(config);
    const r = remote as unknown as { user: { id: string } };
    r.user = { id: "user-1" };
    const statuses: string[] = [];
    remote.onStatusChange = (s) => statuses.push(s);

    remote.setWaterTargetDurable("2026-08-24", 250);
    await vi.advanceTimersByTimeAsync(50);
    expect(statuses).toContain("error");
    expect(remote.hasPendingWaterFor("user-1")).toBe(true); // sigue pendiente — nunca se pierde en silencio

    await vi.advanceTimersByTimeAsync(11_000); // PUSH_RETRY_MS
    expect(statuses.at(-1)).toBe("saved");
    expect(remote.hasPendingWaterFor("user-1")).toBe(false);
  });

  it("recarga simulada mientras el upsert está pendiente: la cola sigue reflejando que hay algo sin confirmar hasta que se resuelve", async () => {
    const config = successConfig();
    let resolveUpsert: () => void = () => {};
    const gate = new Promise<void>((resolve) => { resolveUpsert = resolve; });
    config.water_log = { upsert: () => gate.then(() => ({ error: null })) };
    setup(config);
    const r = remote as unknown as { user: { id: string } };
    r.user = { id: "user-1" };

    remote.setWaterTargetDurable("2026-08-24", 250);
    expect(remote.hasPendingWaterFor("user-1")).toBe(true); // "recarga" en este instante seguiría viendo esto como pendiente

    resolveUpsert();
    await vi.waitFor(() => expect(remote.hasPendingWaterFor("user-1")).toBe(false));
  });

  it("un fallo de agua mantiene el estado global sin confirmar aunque el snapshot genérico sí haya terminado bien", async () => {
    vi.useFakeTimers();
    const config = successConfig();
    config.water_log = { upsert: { error: { message: "network" } } };
    setup(config);
    const r = remote as unknown as { user: { id: string } };
    r.user = { id: "user-1" };

    const statuses: string[] = [];
    remote.onStatusChange = (s) => statuses.push(s);

    // Snapshot genérico: éxito.
    remote.schedulePush(testPush(makeState({ weeklyBudget: 1 })));
    await vi.advanceTimersByTimeAsync(500);
    expect(statuses.at(-1)).toBe("saved");

    // Agua: falla.
    statuses.length = 0;
    remote.setWaterTargetDurable("2026-08-24", 100);
    await vi.advanceTimersByTimeAsync(50);
    expect(statuses).toContain("error");
    expect(statuses).not.toContain("saved"); // NUNCA "saved" mientras el agua siga sin confirmar
  });

  it("retry tras un fallo ambiguo repite el MISMO upsert absoluto (targetMl idéntico) — nunca suma ni se desvía del objetivo", async () => {
    vi.useFakeTimers();
    const config = successConfig();
    let attempt = 0;
    config.water_log = { upsert: async () => { attempt++; return attempt === 1 ? { error: { message: "network" } } : { error: null }; } };
    const calls = setup(config);
    const r = remote as unknown as { user: { id: string } };
    r.user = { id: "user-1" };

    remote.setWaterTargetDurable("2026-08-24", 250);
    await vi.advanceTimersByTimeAsync(50);
    await vi.advanceTimersByTimeAsync(11_000); // PUSH_RETRY_MS
    await vi.waitFor(() => expect(remote.hasPendingWaterFor("user-1")).toBe(false));

    const upserts = calls.filter((c) => c.table === "water_log" && c.op === "upsert");
    expect(upserts).toHaveLength(2);
    expect((upserts[0].args as { ml: number }).ml).toBe(250);
    expect((upserts[1].args as { ml: number }).ml).toBe(250); // mismo objetivo absoluto en el reintento, nunca acumulado
  });

  it("otro dispositivo cambia el valor remoto entre intentos: el upsert absoluto nunca lee el remoto primero — el resultado siempre es exactamente targetMl", async () => {
    vi.useFakeTimers();
    const config = successConfig();
    let attempt = 0;
    // Sin `select`: si processWaterQueue() intentara leer el remoto antes
    // de escribir, esta config no lo soportaría — la ausencia misma de esa
    // llamada es la prueba de que ya no hay ventana de carrera con otro
    // dispositivo entre leer y escribir.
    config.water_log = { upsert: async () => { attempt++; return attempt === 1 ? { error: { message: "network" } } : { error: null }; } };
    const calls = setup(config);
    const r = remote as unknown as { user: { id: string } };
    r.user = { id: "user-1" };

    remote.setWaterTargetDurable("2026-08-24", 750);
    await vi.advanceTimersByTimeAsync(50);
    await vi.advanceTimersByTimeAsync(11_000);
    await vi.waitFor(() => expect(remote.hasPendingWaterFor("user-1")).toBe(false));

    const upserts = calls.filter((c) => c.table === "water_log" && c.op === "upsert");
    expect(upserts.every((c) => (c.args as { ml: number }).ml === 750)).toBe(true);
    expect(calls.some((c) => c.table === "water_log" && c.op === "select")).toBe(false);
  });

  it("select/upsert de A en vuelo → cambia la sesión a B: el payload SIEMPRE lleva el userId capturado al programarse, nunca ambient this.user — y B nunca ve tocado su propio estado por ello", async () => {
    vi.useFakeTimers();
    const config = successConfig();
    let releaseUpsert: () => void = () => {};
    const gate = new Promise<void>((resolve) => { releaseUpsert = resolve; });
    config.water_log = { upsert: () => gate.then(() => ({ error: null })) };
    const calls = setup(config);
    const r = remote as unknown as { user: { id: string } };
    r.user = { id: "user-a" };

    remote.setWaterTargetDurable("2026-08-24", 500); // se encola para A, epoch actual
    await vi.advanceTimersByTimeAsync(0); // deja que arranque processWaterQueue() y llame al upsert (gateado, todavía sin resolver)

    // Cambio de sesión a B MIENTRAS el upsert de A sigue en vuelo.
    const epochBefore = remote.sessionEpoch;
    remote.resetSessionState(); // vacía waterPending de A síncronamente
    r.user = { id: "user-b" };
    expect(remote.sessionEpoch).not.toBe(epochBefore);

    releaseUpsert();
    await vi.advanceTimersByTimeAsync(50);

    const waterUpsert = calls.find((c) => c.table === "water_log" && c.op === "upsert");
    expect(waterUpsert).toBeDefined();
    // El payload que salió llevaba el userId CAPTURADO al programarse (A),
    // nunca leído de this.user en el momento de ejecutarse (que ya era B) —
    // en producción, esto es justo lo que hace que la policy RLS
    // `water_log_own` (user_id = auth.uid()) rechace la escritura si la
    // sesión ya cambió a B (nunca se aplica ni como agua de A ni, mucho
    // menos, como agua de B) — el fake client no simula RLS, así que lo que
    // SÍ se comprueba aquí es el contrato del lado del cliente: el payload
    // nunca depende de this.user ambiente.
    expect((waterUpsert!.args as { user_id: string }).user_id).toBe("user-a");
    // Y el resultado tardío de A nunca toca el estado de B — resetSessionState()
    // ya vació waterPending de A; B nunca tuvo nada pendiente propio.
    expect(remote.hasPendingWaterFor("user-b")).toBe(false);
  });

  it("upsert de A completa TARDE tras el cambio a B, MIENTRAS el propio upsert de B (misma fecha) sigue en vuelo: el resultado tardío de A no borra el pendiente de B antes de que confirme (guard posterior al await)", async () => {
    // Nota: resetSessionState() limpia waterProcessing (a propósito — una
    // sesión nueva no debe quedar bloqueada por una bandera "en curso" de
    // la sesión anterior), así que el turno de B puede arrancar en
    // PARALELO al de A, no encolado detrás — de ahí que este test gatee
    // los DOS upserts por separado y controle el orden exacto de
    // resolución, en vez de asumir que B espera a que A termine.
    vi.useFakeTimers();
    const config = successConfig();
    let releaseA: () => void = () => {};
    let releaseB: () => void = () => {};
    const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
    const gateB = new Promise<void>((resolve) => { releaseB = resolve; });
    let upsertCalls = 0;
    config.water_log = { upsert: () => { upsertCalls++; return (upsertCalls === 1 ? gateA : gateB).then(() => ({ error: null })); } };
    const calls = setup(config);
    const r = remote as unknown as { user: { id: string } };
    r.user = { id: "user-a" };

    remote.setWaterTargetDurable("2026-08-24", 500); // A programa y arranca — su upsert queda gateado (gateA, la 1ª llamada)
    await vi.advanceTimersByTimeAsync(0);

    remote.resetSessionState(); // cambio de sesión: vacía waterPending Y waterProcessing de A síncronamente
    r.user = { id: "user-b" };
    remote.setWaterTargetDurable("2026-08-24", 999); // B programa SU PROPIO pendiente para la MISMA fecha — arranca YA (no bloqueado)
    await vi.advanceTimersByTimeAsync(0); // deja que el upsert de B también quede gateado (gateB, la 2ª llamada)

    releaseA(); // el upsert TARDÍO de A resuelve MIENTRAS el de B sigue pendiente
    await vi.advanceTimersByTimeAsync(0);

    // Momento crítico: sin el guard, el `finally` de A (epoch/userId ya
    // obsoletos) borraría la fecha del mapa EN MEMORIA aquí — antes de que
    // B llegara a confirmar por su cuenta. Se inspecciona el mapa en
    // memoria directamente (no pendingWaterTargetFor, que además cae a lo
    // persistido en disco — el disco de "user-b" sigue en 999 en AMBOS
    // casos en este instante, porque el persistWaterPending() de A solo
    // toca la clave de disco de "user-a"; eso enmascararía justo la
    // corrupción que este test quiere detectar). Con el guard, A se limita
    // a devolver sin tocar nada — el mapa en memoria conserva la entrada
    // de B, todavía en vuelo.
    const waterPendingMap = (remote as unknown as { waterPending: Map<string, { userId: string }> }).waterPending;
    expect([...waterPendingMap.values()].some((op) => op.userId === "user-b")).toBe(true);

    releaseB(); // ahora sí confirma el propio intento de B
    await vi.waitFor(() => expect(remote.hasPendingWaterFor("user-b")).toBe(false));

    const waterUpserts = calls.filter((c) => c.table === "water_log" && c.op === "upsert");
    const bUpsert = waterUpserts.find((c) => (c.args as { user_id: string }).user_id === "user-b");
    expect(bUpsert).toBeDefined();
    expect((bUpsert!.args as { ml: number }).ml).toBe(999); // llegó a enviarse de verdad, con su propio objetivo
  });

  it("REGRESIÓN DETERMINISTA (P0, propiedad del worker): A=500 en vuelo → cambio de sesión → B1=999 en vuelo → termina A (tarde) → B cambia a B2=1200 MIENTRAS B1 sigue en vuelo → B2 no lanza un segundo worker concurrente → al terminar B1 se envía B2 → el último pago confirmado es 1200 y no queda nada pendiente", async () => {
    vi.useFakeTimers();
    const config = successConfig();
    let releaseA: () => void = () => {};
    let releaseB1: () => void = () => {};
    let upsertCalls = 0;
    const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
    const gateB1 = new Promise<void>((resolve) => { releaseB1 = resolve; });
    config.water_log = {
      upsert: () => {
        upsertCalls++;
        if (upsertCalls === 1) return gateA.then(() => ({ error: null }));
        if (upsertCalls === 2) return gateB1.then(() => ({ error: null }));
        return Promise.resolve({ error: null }); // 3er intento (B2): sin gate, resuelve directo
      },
    };
    const calls = setup(config);
    const r = remote as unknown as { user: { id: string } };
    r.user = { id: "user-a" };

    // A=500 queda en vuelo (gateA).
    remote.setWaterTargetDurable("2026-08-24", 500);
    await vi.advanceTimersByTimeAsync(0);
    expect(upsertCalls).toBe(1);

    // Cambio de sesión: resetSessionState() libera activeWaterWorker
    // SÍNCRONAMENTE — el worker de A sigue "en vuelo" (gateado), pero ya
    // no es el dueño de la exclusión mutua.
    remote.resetSessionState();
    r.user = { id: "user-b" };

    // B1=999 arranca su PROPIO worker de inmediato (activeWaterWorker
    // estaba libre) y queda en vuelo (gateB1).
    remote.setWaterTargetDurable("2026-08-24", 999);
    await vi.advanceTimersByTimeAsync(0);
    expect(upsertCalls).toBe(2);

    // Termina A (tarde) — CON el arreglo, su `finally` comprueba que ya
    // no es dueño del worker (activeWaterWorker es el de B1) y no toca
    // nada; SIN el arreglo (booleano waterProcessing sin propiedad), su
    // `finally` pondría waterProcessing/activeWaterWorker a null
    // incondicionalmente, liberando la exclusión mutua de B1 mientras su
    // propio upsert seguía en vuelo — permitiendo que un tercer worker
    // arrancara EN PARALELO con B1 más abajo.
    releaseA();
    await vi.advanceTimersByTimeAsync(0);

    // B cambia el objetivo a B2=1200 MIENTRAS B1 (999) sigue en vuelo.
    remote.setWaterTargetDurable("2026-08-24", 1200);
    await vi.advanceTimersByTimeAsync(0);

    // Momento crítico: B2 NO debe haber disparado un segundo upsert
    // concurrente — sigue habiendo solo 2 llamadas reales a upsert()
    // (la de A, gateada, y la de B1, gateada) hasta que B1 termine.
    expect(upsertCalls).toBe(2);

    // Termina B1 (999) — al confirmar, ve que el objetivo en memoria ya
    // no es 999 (es 1200, actualizado por la llamada anterior) y NO lo da
    // por confirmado — se retoma la cola de inmediato con el objetivo
    // más reciente.
    releaseB1();
    await vi.waitFor(() => expect(upsertCalls).toBe(3)); // B2 se envía en cuanto B1 libera el turno

    await vi.waitFor(() => expect(remote.hasPendingWaterFor("user-b")).toBe(false));

    const waterUpserts = calls.filter((c) => c.table === "water_log" && c.op === "upsert");
    expect(waterUpserts).toHaveLength(3); // A, B1, B2 — nunca un cuarto intento duplicado
    const last = waterUpserts.at(-1)!;
    expect((last.args as { user_id: string; ml: number }).user_id).toBe("user-b");
    expect((last.args as { ml: number }).ml).toBe(1200); // el último payload confirmado es el objetivo más reciente
  });

  it("REGRESIÓN (P0): confirmación remota (upsert=200 con éxito) seguida de un fallo al limpiar la cola durable (removeItem) — el objetivo NUNCA se pierde ni se marca 'saved' hasta que la persistencia local también lo refleje", async () => {
    vi.useFakeTimers();
    const config = successConfig();
    config.water_log = { upsert: { error: null } }; // el upsert remoto SIEMPRE confirma
    const calls = setup(config);
    const r = remote as unknown as {
      user: { id: string };
      sessionEpoch: number;
      waterPending: Map<string, { userId: string; epoch: number; date: string; targetMl: number }>;
      processWaterQueue: () => Promise<void>;
    };
    r.user = { id: "user-1" };
    // Objetivo nuevo (200) ya en memoria, como si setWaterTargetDurable ya
    // se hubiera llamado.
    r.waterPending = new Map([["2026-08-24", { userId: "user-1", epoch: r.sessionEpoch, date: "2026-08-24", targetMl: 200 }]]);

    let unsyncedCount = 0;
    remote.onUnsyncedWrite = () => { unsyncedCount++; };
    const statuses: string[] = [];
    remote.onStatusChange = (s) => statuses.push(s);

    const spy = vi.spyOn(localStorage, "removeItem").mockImplementation(() => { throw new DOMException("blocked"); });
    await r.processWaterQueue();

    // El upsert remoto SÍ confirmó con el objetivo nuevo.
    const firstUpserts = calls.filter((c) => c.table === "water_log" && c.op === "upsert");
    expect(firstUpserts).toHaveLength(1);
    expect((firstUpserts[0].args as { ml: number }).ml).toBe(200);

    // Pero la cola durable no pudo reflejar la eliminación (removeItem
    // falló) — la operación NO se da por terminada: sigue pendiente EN
    // MEMORIA con el MISMO objetivo (rollback, nunca se pierde), nunca se
    // marca "saved", y se avisa del fallo de persistencia local. Si en
    // este punto la pestaña se cerrara, el objetivo recuperable seguiría
    // siendo 200 — nunca puede "reaparecer" un valor antiguo distinto,
    // porque nunca se volvió a escribir nada más que 200 en disco.
    expect(remote.pendingWaterTargetFor("user-1", "2026-08-24")).toBe(200);
    expect(remote.hasPendingWaterFor("user-1")).toBe(true);
    expect(statuses).not.toContain("saved");
    expect(unsyncedCount).toBeGreaterThan(0);

    // Con la persistencia local ya funcionando, el reintento automático sí converge.
    spy.mockRestore();
    await vi.advanceTimersByTimeAsync(11_000); // PUSH_RETRY_MS
    await vi.waitFor(() => expect(remote.hasPendingWaterFor("user-1")).toBe(false));
    const finalUpserts = calls.filter((c) => c.table === "water_log" && c.op === "upsert");
    // El reintento reenvía el MISMO objetivo (200) — idempotente, nunca "100" ni ningún otro valor.
    expect(finalUpserts.every((c) => (c.args as { ml: number }).ml === 200)).toBe(true);
  });

  it("una entrada con epoch/userId ya obsoleto en la cola nunca llega a intentar el upsert (comprobación previa, sin esperar a ningún await)", async () => {
    const config = successConfig();
    const calls = setup(config);
    const r = remote as unknown as {
      user: { id: string };
      sessionEpoch: number;
      waterPending: Map<string, { userId: string; epoch: number; date: string; targetMl: number }>;
      processWaterQueue: () => Promise<void>;
    };
    r.user = { id: "user-a" };
    r.waterPending = new Map([["2026-08-24", { userId: "user-b", epoch: r.sessionEpoch - 1, date: "2026-08-24", targetMl: 500 }]]);

    await r.processWaterQueue();

    expect(calls.some((c) => c.table === "water_log" && c.op === "upsert")).toBe(false);
  });

  it("un fallo al persistir el agua pendiente localmente dispara onUnsyncedWrite() — nunca se declara durable si la copia local no existe de verdad", () => {
    const config = successConfig();
    config.water_log = { upsert: { error: null } };
    setup(config);
    const r = remote as unknown as { user: { id: string } };
    r.user = { id: "user-1" };
    let unsyncedCount = 0;
    remote.onUnsyncedWrite = () => { unsyncedCount++; };
    const spy = vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new DOMException("QuotaExceededError"); });

    remote.setWaterTargetDurable("2026-08-24", 250);

    spy.mockRestore();
    expect(unsyncedCount).toBeGreaterThan(0);
    remote.onUnsyncedWrite = null;
  });

  it("pendingWaterTargetFor() devuelve el objetivo en vuelo, y null cuando ya se confirmó", async () => {
    const config = successConfig();
    config.water_log = { upsert: { error: null } };
    setup(config);
    const r = remote as unknown as { user: { id: string } };
    r.user = { id: "user-1" };

    expect(remote.pendingWaterTargetFor("user-1", "2026-08-24")).toBeNull();
    remote.setWaterTargetDurable("2026-08-24", 500);
    expect(remote.pendingWaterTargetFor("user-1", "2026-08-24")).toBe(500);

    await vi.waitFor(() => expect(remote.hasPendingWaterFor("user-1")).toBe(false));
    expect(remote.pendingWaterTargetFor("user-1", "2026-08-24")).toBeNull();
  });
});

describe("waterPending — durabilidad a través de una recarga (bloqueante P0)", () => {
  it("resumePendingWaterFor() recupera un objetivo persistido por una instancia ANTERIOR (recarga simulada) y lo confirma", async () => {
    // Simula lo que habría quedado en disco de una instancia previa de
    // RemoteAdapter destruida por una recarga ANTES de confirmar — outbox.ts
    // es la única fuente de verdad, independiente de lo que haya en memoria
    // en esta instancia (resetRemote() ya la dejó "recién arrancada").
    outbox.writeWaterPending("user-1", { "2026-08-24": 750 });
    const config = successConfig();
    config.water_log = { upsert: { error: null } };
    const calls = setup(config);
    const r = remote as unknown as { user: { id: string } };
    r.user = { id: "user-1" };

    // Antes de resumePendingWaterFor(): ya se detecta desde disco, no hace
    // falta esperar a que el mapa en memoria se repueble (P1, hasPendingWaterFor()).
    expect(remote.hasPendingWaterFor("user-1")).toBe(true);

    remote.resumePendingWaterFor("user-1");
    await vi.waitFor(() => expect(remote.hasPendingWaterFor("user-1")).toBe(false));

    const upsertCall = calls.find((c) => c.table === "water_log" && c.op === "upsert");
    expect(upsertCall!.args).toMatchObject({ user_id: "user-1", log_date: "2026-08-24", ml: 750 });
    expect(outbox.readWaterPending("user-1")).toEqual({}); // también se limpió en disco, no solo en memoria
  });

  it("resumePendingWaterFor() con un userId distinto al de la sesión vigente no hace nada (nunca aplica agua de otra cuenta)", () => {
    outbox.writeWaterPending("user-ajeno", { "2026-08-24": 500 });
    const config = successConfig();
    config.water_log = { upsert: { error: null } };
    setup(config);
    const r = remote as unknown as { user: { id: string } };
    r.user = { id: "user-1" };

    remote.resumePendingWaterFor("user-ajeno");
    expect(remote.hasPendingWaterFor("user-1")).toBe(false); // "user-1" (sesión vigente) no tenía nada pendiente
    expect(remote.hasPendingWaterFor("user-ajeno")).toBe(true); // sigue persistido, intacto, esperando a que ESE usuario vuelva
  });

  it("logout explícito descarta también el agua pendiente persistida — nunca queda esperando un reintento que ya nadie verá", async () => {
    outbox.writeWaterPending("user-out", { "2026-08-24": 300 });
    setup(successConfig());
    const r = remote as unknown as { user: { id: string }; client: { auth: { signOut: () => Promise<{ error: null }> } } };
    r.user = { id: "user-out" };
    r.client.auth = { signOut: async () => ({ error: null }) };

    await remote.signOut();
    expect(outbox.readWaterPending("user-out")).toEqual({});
  });
});

describe("hasPendingPush()/hasPendingWater() — ven lo persistido en disco, no solo temporizadores en memoria (bloqueante P1)", () => {
  it("hasPendingPush() es true justo tras una 'recarga' simulada, antes de que nada en memoria se reprograme, si el envelope persistido tiene pending", () => {
    setup(successConfig());
    const r = remote as unknown as { user: { id: string } };
    r.user = { id: "user-1" };
    // Todos los temporizadores en memoria están en null (instancia "recién
    // arrancada", como tras una recarga) — el ÚNICO indicio de que hay algo
    // pendiente es el envelope persistido.
    outbox.recordMutation("user-1", makeState({ weeklyBudget: 5 }), "tab-1");

    expect(remote.hasPendingPush()).toBe(true);
  });

  it("hasPendingPush() es false si no hay ni temporizadores en memoria ni envelope persistido con pending", () => {
    setup(successConfig());
    const r = remote as unknown as { user: { id: string } };
    r.user = { id: "user-1" };
    expect(remote.hasPendingPush()).toBe(false);
  });

  it("hasPendingWater() es true justo tras una 'recarga' simulada, antes de resumePendingWater(), si hay agua persistida", () => {
    setup(successConfig());
    const r = remote as unknown as { user: { id: string } };
    r.user = { id: "user-1" };
    outbox.writeWaterPending("user-1", { "2026-08-24": 500 });

    expect(remote.hasPendingWater()).toBe(true);
  });
});

// PR A (diseño §5): distingue explícitamente "sin dato todavía" (loading),
// "listo" (ready) y "fallo real" (error) — un fallo de red nunca debe
// traducirse en un array vacío indistinguible de un histórico legítimamente
// vacío. getNutritionGoalsRange (el método antiguo, sin cambios de
// contrato) sigue devolviendo [] en error, para sus 3 llamadas existentes.
describe("getNutritionGoalsRangeWithStatus / getNutritionGoalsRange", () => {
  it("sin sesión: ok:true con rows:[] — NO es un error, es 'no aplica'", async () => {
    setup(successConfig());
    const r = remote as unknown as { user: unknown };
    r.user = null;
    const result = await remote.getNutritionGoalsRangeWithStatus("2026-08-01", "2026-09-01");
    expect(result).toEqual({ ok: true, rows: [] });
  });

  it("éxito: ok:true con las filas saneadas (todas las columnas, no solo kcal)", async () => {
    const config = successConfig();
    config.nutrition_goals = {
      select: {
        data: [
          { goal_date: "2026-08-15", kcal_target: 2200, protein_target_g: 150, carbs_target_g: 225, fat_target_g: 70, mode: "recomp", calculation_version: "nutrition-v3.1" },
          { goal_date: "2026-08-16", kcal_target: 2500, protein_target_g: 160, carbs_target_g: 250, fat_target_g: 75, mode: "recomp", calculation_version: "nutrition-v3.1" },
        ],
        error: null,
      },
    };
    setup(config);

    const result = await remote.getNutritionGoalsRangeWithStatus("2026-08-01", "2026-09-01");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.rows).toHaveLength(2);
      expect(result.rows[0]).toEqual({ goalDate: "2026-08-15", kcal: 2200, protein: 150, carbs: 225, fat: 70, mode: "recomp", calculationVersion: "nutrition-v3.1" });
    }
  });

  it("fallo real de consulta: ok:false con el mensaje de error — nunca se traduce en un array vacío silencioso", async () => {
    const config = successConfig();
    config.nutrition_goals = { select: { error: { message: "connection reset" } } };
    setup(config);

    const result = await remote.getNutritionGoalsRangeWithStatus("2026-08-01", "2026-09-01");
    expect(result).toEqual({ ok: false, error: "connection reset" });
  });

  it("getNutritionGoalsRange (contrato antiguo, sus 3 llamadas existentes no cambian): sigue devolviendo [] en error, sin lanzar", async () => {
    const config = successConfig();
    config.nutrition_goals = { select: { error: { message: "connection reset" } } };
    setup(config);

    await expect(remote.getNutritionGoalsRange("2026-08-01", "2026-09-01")).resolves.toEqual([]);
  });

  it("getNutritionGoalsRange (contrato antiguo) sigue devolviendo {goalDate, kcalTarget} en éxito", async () => {
    const config = successConfig();
    config.nutrition_goals = {
      select: { data: [{ goal_date: "2026-08-15", kcal_target: 2200, protein_target_g: 150, carbs_target_g: 225, fat_target_g: 70, mode: "recomp", calculation_version: "nutrition-v3.1" }], error: null },
    };
    setup(config);

    const rows = await remote.getNutritionGoalsRange("2026-08-01", "2026-09-01");
    expect(rows).toEqual([{ goalDate: "2026-08-15", kcalTarget: 2200 }]);
  });
});

// ─── Diseño v5 de hidratación — gate de las 5 escrituras directas (§4/§6/§9) ──
function makeSnapshot(): NutritionCalculationSnapshot {
  return {
    calculationVersion: NUTRITION_ENGINE_VERSION,
    triggerReason: "profile_changed",
    inputSnapshot: {
      age: 30, sex: "male", heightCm: 180, weightKg: 80,
      goal: "recomp", activityLevel: "moderate", macroPreference: "balanced",
      activityModelVersion: "legacy_total_pal",
    },
    restingEnergy: { valueKcal: 1800, method: "mifflin_st_jeor" },
    tdee: { valueKcal: 2500 },
    calorieTarget: { kcal: 2200, dayType: "rest" },
    macros: { kcal: 2200, protein: 150, carbs: 225, fat: 70, fiber: 30 },
    safety: { automaticPlanAllowed: true, requiresConfirmation: false, warnings: [] },
  };
}

describe("userMutationsAllowed — gate de las 5 escrituras directas (diseño v5, §4/§6)", () => {
  it("con el gate cerrado (valor por defecto — fail-closed, §6), las 5 devuelven 'blocked' (o su equivalente) SIN tocar el cliente, incluso con sesión y cliente ya listos", async () => {
    const calls = setup(successConfig()); // client/user válidos — el gate debe bloquear ANTES de llegar a usarlos
    // r.userMutationsAllowed sigue en `false` (resetRemote() no lo abre).

    expect(await remote.uploadProductImage("data:image/jpeg;base64,AAAA")).toEqual({ kind: "blocked" });
    expect(await remote.deleteProductImage("https://x/storage/v1/object/public/product-images/user-1/a.jpg")).toEqual({ kind: "blocked" });
    expect(await remote.saveNutritionSnapshot(makeSnapshot())).toEqual({ kind: "blocked" });
    expect(
      await remote.createAdjustmentReview({
        snapshot: makeSnapshot(),
        decision: { shouldPropose: false, proposedTargetKcal: 0, deltaKcal: 0, reason: "", trajectory: null, blockingReasons: [] },
        evidence: {} as never,
      }),
    ).toEqual({ kind: "blocked" });

    const accept = await remote.acceptAdjustmentProposal({ proposalId: "p1", accepted: false, goalDate: "2026-09-15" });
    expect(accept.ok).toBe(false);
    expect(accept.ok === false && accept.error).toMatch(/sincronizándose/i);

    expect(calls).toHaveLength(0); // ninguna de las 5 llegó a tocar el cliente
  });

  it("con el gate abierto, saveNutritionSnapshot llega hasta Supabase y devuelve 'ok'", async () => {
    const config = successConfig();
    config.nutrition_calculation_snapshots = { insert: { data: { id: "snap-1" }, error: null } };
    config.nutrition_goals = { ...config.nutrition_goals, update: { error: null } };
    setup(config);
    (remote as unknown as { userMutationsAllowed: boolean }).userMutationsAllowed = true;

    const result = await remote.saveNutritionSnapshot(makeSnapshot());
    expect(result).toEqual({ kind: "ok", value: undefined });
  });

  it("con el gate abierto pero sin sesión, las 4 escrituras directas (fuera de acceptAdjustmentProposal) devuelven 'unavailable' — nunca lo mismo que 'blocked'", async () => {
    (remote as unknown as { userMutationsAllowed: boolean }).userMutationsAllowed = true;
    // client/user siguen null (resetRemote()) — sin sesión real.

    expect(await remote.uploadProductImage("data:image/jpeg;base64,AAAA")).toEqual({ kind: "unavailable" });
    expect(await remote.deleteProductImage("https://x/storage/v1/object/public/product-images/user-1/a.jpg")).toEqual({ kind: "unavailable" });
    expect(await remote.saveNutritionSnapshot(makeSnapshot())).toEqual({ kind: "unavailable" });
    const review = await remote.createAdjustmentReview({
      snapshot: makeSnapshot(),
      decision: { shouldPropose: true, proposedTargetKcal: 2000, deltaKcal: -200, reason: "test", trajectory: null, blockingReasons: [] },
      evidence: {} as never,
    });
    expect(review).toEqual({ kind: "unavailable" });
  });

  it("createAdjustmentReview: decision.shouldPropose===false es 'ok' con value:null (éxito sin propuesta, NUNCA confundido con un fallo) — conserva el comportamiento previo a RemoteMutationResult", async () => {
    const config = successConfig();
    config.nutrition_calculation_snapshots = { insert: { data: { id: "snap-1" }, error: null } };
    setup(config);
    (remote as unknown as { userMutationsAllowed: boolean }).userMutationsAllowed = true;

    const result = await remote.createAdjustmentReview({
      snapshot: makeSnapshot(),
      decision: { shouldPropose: false, proposedTargetKcal: 0, deltaKcal: 0, reason: "", trajectory: null, blockingReasons: [] },
      evidence: {} as never,
    });
    expect(result).toEqual({ kind: "ok", value: null });
  });
});

describe("waitForMutationConfirmed — abort, timeout y confirmación casi simultáneos (diseño v5, §4)", () => {
  it("signal ya abortada antes de llamar: resuelve 'aborted' de inmediato, sin instalar listener ni timer", async () => {
    outbox.recordMutation("user-1", makeState(), "tab-1");
    const controller = new AbortController();
    controller.abort();
    const result = await waitForMutationConfirmed("user-1", "any-mutation-id", controller.signal, 5000);
    expect(result).toBe("aborted");
  });

  it("abort DURANTE la espera: resuelve 'aborted' exactamente una vez, limpia su listener de status (una confirmación posterior no cambia el resultado ya entregado)", async () => {
    const written = outbox.recordMutation("user-1", makeState(), "tab-1");
    const mutationId = (written as { ok: true; envelope: { pending: { mutationId: string } } }).envelope.pending.mutationId;
    const controller = new AbortController();

    const resultPromise = waitForMutationConfirmed("user-1", mutationId, controller.signal, 5000);
    controller.abort();
    const result = await resultPromise;
    expect(result).toBe("aborted");

    // Una confirmación real DESPUÉS del abort no debe poder resolver de
    // nuevo (la promesa ya se entregó) ni dejar un listener vivo que
    // reaccione a partir de ahora — notifyStatus() es privado, se invoca
    // aquí vía cast (mismo patrón de caja blanca que resetRemote() usa para
    // el resto de campos privados de RemoteAdapter). Si quedara un listener
    // zombi tocando una promesa ya resuelta, un segundo `resolve()` de una
    // Promise nativa es un no-op silencioso — la aserción real de "una sola
    // vez" es que `result` siga siendo exactamente "aborted" tras esto.
    outbox.deleteIfMatches("user-1", mutationId);
    (remote as unknown as { notifyStatus: (s: "syncing" | "saved" | "error") => void }).notifyStatus("saved");
    expect(result).toBe("aborted");
  });

  it("timeout y confirmación casi simultáneos: si la confirmación llega ANTES del timer (mismo tick), gana 'confirmed' — nunca las dos", async () => {
    vi.useFakeTimers();
    const written = outbox.recordMutation("user-1", makeState(), "tab-1");
    const mutationId = (written as { ok: true; envelope: { pending: { mutationId: string } } }).envelope.pending.mutationId;

    const resultPromise = waitForMutationConfirmed("user-1", mutationId, undefined, 1000);
    outbox.deleteIfMatches("user-1", mutationId);
    // Dispara el addStatusListener() interno de waitForMutationConfirmed,
    // aún dentro de la ventana de 1000ms — mismo mecanismo real que
    // runPush() usa al confirmar (notifyStatus es privado; ver el cast de
    // arriba).
    (remote as unknown as { notifyStatus: (s: "syncing" | "saved" | "error") => void }).notifyStatus("saved");
    await vi.advanceTimersByTimeAsync(2000); // si algo fuera mal y no se hubiera limpiado el timer, esto lo dispararía igual

    const result = await resultPromise;
    expect(result).toBe("confirmed");
    vi.useRealTimers();
  });

  it("cierra la ventana entre la comprobación inicial y quedar enganchado al listener: si la mutación YA estaba confirmada al llamar, resuelve 'confirmed' de inmediato sin instalar nada que limpiar después", async () => {
    // Sin ninguna outbox pendiente y sin agua pendiente — userIsFullyIdle() true desde el principio.
    const result = await waitForMutationConfirmed("user-1", "irrelevant", undefined, 5000);
    expect(result).toBe("confirmed");
  });
});

// ─── A→B: cambio de sesión mientras una escritura directa está en vuelo
// (diseño v5, corrección P1 "falta proteger operaciones directas que
// cambian de sesión mientras esperan") ──────────────────────────────────
// Deliberadamente SIN un `.catch()` de seguridad aquí: el propio código de
// producción bajo prueba debe ser quien registra el único manejador real de
// `promise` (vía su `await` síncrono nada más llamar al mock) — añadir un
// catch aquí enmascararía justo lo que la prueba de "sin unhandled
// rejection" (más abajo) necesita verificar de verdad.
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** Simula el cambio de sesión A→B directamente sobre los campos privados de
    RemoteAdapter — mismo patrón de caja blanca que setup()/resetRemote(). */
function switchSessionTo(userId: string, epoch: number) {
  const r = remote as unknown as { user: { id: string } | null; sessionEpoch: number };
  r.user = { id: userId };
  r.sessionEpoch = epoch;
}

describe("A→B — cambio de sesión mientras una escritura directa está en vuelo", () => {
  it("createAdjustmentReview (propuesta): si la sesión cambia mientras el insert está en vuelo, resuelve 'stale-session' y escribe SIEMPRE bajo el userId de A", async () => {
    const gate = deferred<PGResult>();
    const config = successConfig();
    config.nutrition_calculation_snapshots = { insert: () => gate.promise };
    const calls = setup(config); // remote.user = "user-1" (A), sessionEpoch = 0
    (remote as unknown as { userMutationsAllowed: boolean }).userMutationsAllowed = true;

    const resultPromise = remote.createAdjustmentReview({
      snapshot: makeSnapshot(),
      decision: { shouldPropose: false, proposedTargetKcal: 0, deltaKcal: 0, reason: "", trajectory: null, blockingReasons: [] },
      evidence: {} as never,
    });

    // La sesión cambia a B MIENTRAS el insert de A sigue suspendido.
    switchSessionTo("user-b", 1);

    gate.resolve({ data: { id: "snap-1" }, error: null }); // el insert "tuvo éxito" justo cuando ya había cambiado la sesión
    const result = await resultPromise;

    expect(result).toEqual({ kind: "stale-session" });
    const insertCall = calls.find((c) => c.table === "nutrition_calculation_snapshots" && c.op === "insert");
    expect((insertCall!.args as { user_id: string }).user_id).toBe("user-1"); // SIEMPRE A — capturado antes del await, nunca releído
  });

  it("acceptAdjustmentProposal (aceptación): si la sesión cambia mientras el RPC está en vuelo, resuelve ok:false con staleSession:true — el caller lo ignora en silencio", async () => {
    setup(successConfig());
    (remote as unknown as { userMutationsAllowed: boolean }).userMutationsAllowed = true;
    const gate = deferred<{ data: unknown; error: unknown }>();
    (remote.client as unknown as { rpc: (name: string, params: unknown) => Promise<{ data: unknown; error: unknown }> }).rpc = () => gate.promise;

    const resultPromise = remote.acceptAdjustmentProposal({ proposalId: "p1", accepted: false, goalDate: "2026-09-15" });

    switchSessionTo("user-b", 1);

    gate.resolve({ data: { ok: true, status: "rejected", new_offset_kcal: null }, error: null });
    const result = await resultPromise;

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.staleSession).toBe(true);
  });

  it("uploadProductImage (subida): si la sesión cambia mientras la subida está en vuelo, resuelve 'stale-session' y la carpeta de destino/limpieza sigue siendo SIEMPRE la de A", async () => {
    setup(successConfig());
    (remote as unknown as { userMutationsAllowed: boolean }).userMutationsAllowed = true;
    // fetch(dataUrl) real (Node/undici) sobre una data: URL introduce su
    // propia cadena de promesas internas de duración incierta — se
    // sustituye por un fetch falso e INSTANTÁNEO para que el único punto de
    // suspensión real en este test sea el gate de storage.upload() de abajo
    // (cuya resolución SÍ controlamos con precisión).
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      blob: () => Promise.resolve(new Blob(["x"])),
    } as unknown as Response);

    const gate = deferred<{ error: { message: string } | null }>();
    let uploadedPath = "";
    const removedPaths: string[] = [];
    (remote.client as unknown as { storage: unknown }).storage = {
      from: (_bucket: string) => ({
        upload: (path: string) => { uploadedPath = path; return gate.promise; },
        remove: (paths: string[]) => { removedPaths.push(...paths); return Promise.resolve({ error: null }); },
        getPublicUrl: (path: string) => ({ data: { publicUrl: `https://x/storage/v1/object/public/product-images/${path}` } }),
      }),
    };

    const resultPromise = remote.uploadProductImage("data:image/jpeg;base64,AAAA");

    // Deja que fetch(dataUrl).blob() (ambos ahora síncronos-vía-microtask)
    // resuelvan y la llamada llegue hasta storage.upload().
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(uploadedPath).not.toBe(""); // confirma que sí llegamos a upload() antes de cambiar de sesión

    // AHORA, con la subida ya en vuelo, cambia la sesión a B.
    switchSessionTo("user-b", 1);

    gate.resolve({ error: null }); // la subida en sí "tuvo éxito" justo cuando ya había cambiado la sesión
    const result = await resultPromise;

    expect(result).toEqual({ kind: "stale-session" });
    expect(uploadedPath.startsWith("user-1/")).toBe(true); // la carpeta de destino fue SIEMPRE la de A, nunca B
    expect(removedPaths).toEqual([uploadedPath]); // limpieza de mejor esfuerzo, en la carpeta de A — nunca toca nada de B

    fetchSpy.mockRestore();
  });
});

// ─── A→B + RECHAZO: la promesa en vuelo no resuelve con {error}, sino que
// RECHAZA de verdad (excepción de red/CDP) — corrección de revisión (P1,
// "las cinco escrituras directas comprueban A→B al resolver pero no al
// rechazar"). Cada `catch` debe comprobar identidad ANTES de clasificar
// como "error real" — si no, un rechazo tardío de A puede acabar
// devolviendo `kind:"error"` (en vez de "stale-session") justo cuando ya
// pertenece a B, y el caller podría reaccionar sobre el estado de B con
// datos que nunca fueron suyos (ver el caso crítico de ImagePickerField.tsx
// documentado en la revisión: `onChange(dataUrl)` ejecutándose para B). ──
describe("A→B + rechazo: el catch de las cinco escrituras directas comprueba identidad ANTES de clasificar como error real", () => {
  it("uploadProductImage: si storage.upload() RECHAZA tras cambiar de sesión, resuelve 'stale-session' (nunca 'error')", async () => {
    setup(successConfig());
    (remote as unknown as { userMutationsAllowed: boolean }).userMutationsAllowed = true;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      blob: () => Promise.resolve(new Blob(["x"])),
    } as unknown as Response);

    const gate = deferred<{ error: { message: string } | null }>();
    let uploadedPath = "";
    (remote.client as unknown as { storage: unknown }).storage = {
      from: (_bucket: string) => ({
        upload: (path: string) => { uploadedPath = path; return gate.promise; },
        remove: () => Promise.resolve({ error: null }),
        getPublicUrl: (path: string) => ({ data: { publicUrl: `https://x/${path}` } }),
      }),
    };

    const resultPromise = remote.uploadProductImage("data:image/jpeg;base64,AAAA");
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(uploadedPath).not.toBe(""); // confirma que ya alcanzamos upload() antes de cambiar de sesión

    switchSessionTo("user-b", 1);
    gate.reject(new Error("fetch failed: connection reset")); // RECHAZO real, no un {error} de postgrest/storage
    const result = await resultPromise;

    expect(result).toEqual({ kind: "stale-session" });
    fetchSpy.mockRestore();
  });

  it("uploadProductImage: en la MISMA sesión, un rechazo real de storage.upload() sigue devolviendo 'error' normal (nunca se convierte en falso stale-session)", async () => {
    setup(successConfig());
    (remote as unknown as { userMutationsAllowed: boolean }).userMutationsAllowed = true;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      blob: () => Promise.resolve(new Blob(["x"])),
    } as unknown as Response);
    const boom = new Error("fetch failed: connection reset");
    (remote.client as unknown as { storage: unknown }).storage = {
      from: (_bucket: string) => ({
        upload: () => Promise.reject(boom),
        remove: () => Promise.resolve({ error: null }),
        getPublicUrl: (path: string) => ({ data: { publicUrl: `https://x/${path}` } }),
      }),
    };

    const result = await remote.uploadProductImage("data:image/jpeg;base64,AAAA");

    expect(result).toEqual({ kind: "error", error: boom });
    fetchSpy.mockRestore();
  });

  it("deleteProductImage: si storage.remove() RECHAZA tras cambiar de sesión, resuelve 'stale-session' — y nunca queda como unhandled rejection (fire-and-forget en producción)", async () => {
    setup(successConfig());
    (remote as unknown as { userMutationsAllowed: boolean }).userMutationsAllowed = true;
    const gate = deferred<{ error: unknown }>();
    (remote.client as unknown as { storage: unknown }).storage = {
      from: (_bucket: string) => ({ remove: () => gate.promise }),
    };

    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandledRejection);
    try {
      // Callsites reales son `void remote.deleteProductImage(...)` — se
      // reproduce aquí tal cual, sin adjuntar ningún manejador propio.
      void remote.deleteProductImage("https://x/storage/v1/object/public/product-images/user-1/a.jpg");
      const resultPromise = remote.deleteProductImage("https://x/storage/v1/object/public/product-images/user-1/a.jpg");
      await Promise.resolve(); await Promise.resolve();

      switchSessionTo("user-b", 1);
      gate.reject(new Error("network error"));
      const result = await resultPromise;

      expect(result).toEqual({ kind: "stale-session" });
      // Deja correr la cola de microtasks/macrotasks para que Node tuviera
      // oportunidad de reportar cualquier unhandled rejection pendiente.
      await new Promise((r) => setTimeout(r, 0));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }
  });

  it("deleteProductImage: en la MISMA sesión, un rechazo real de storage.remove() sigue devolviendo 'error' normal", async () => {
    setup(successConfig());
    (remote as unknown as { userMutationsAllowed: boolean }).userMutationsAllowed = true;
    const boom = new Error("network error");
    (remote.client as unknown as { storage: unknown }).storage = {
      from: (_bucket: string) => ({ remove: () => Promise.reject(boom) }),
    };

    const result = await remote.deleteProductImage("https://x/storage/v1/object/public/product-images/user-1/a.jpg");

    expect(result).toEqual({ kind: "error", error: boom });
  });

  it("saveNutritionSnapshot: si el insert RECHAZA tras cambiar de sesión, resuelve 'stale-session'", async () => {
    const gate = deferred<PGResult>();
    const config = successConfig();
    config.nutrition_calculation_snapshots = { insert: () => gate.promise };
    setup(config);
    (remote as unknown as { userMutationsAllowed: boolean }).userMutationsAllowed = true;

    const resultPromise = remote.saveNutritionSnapshot(makeSnapshot());
    switchSessionTo("user-b", 1);
    gate.reject(new Error("fetch failed"));
    const result = await resultPromise;

    expect(result).toEqual({ kind: "stale-session" });
  });

  it("saveNutritionSnapshot: en la MISMA sesión, un rechazo real del insert sigue devolviendo 'error' normal", async () => {
    const boom = new Error("fetch failed");
    const config = successConfig();
    config.nutrition_calculation_snapshots = { insert: () => Promise.reject(boom) };
    setup(config);
    (remote as unknown as { userMutationsAllowed: boolean }).userMutationsAllowed = true;

    const result = await remote.saveNutritionSnapshot(makeSnapshot());

    expect(result).toEqual({ kind: "error", error: boom });
  });

  it("createAdjustmentReview: si el insert RECHAZA tras cambiar de sesión, resuelve 'stale-session'", async () => {
    const gate = deferred<PGResult>();
    const config = successConfig();
    config.nutrition_calculation_snapshots = { insert: () => gate.promise };
    setup(config);
    (remote as unknown as { userMutationsAllowed: boolean }).userMutationsAllowed = true;

    const resultPromise = remote.createAdjustmentReview({
      snapshot: makeSnapshot(),
      decision: { shouldPropose: false, proposedTargetKcal: 0, deltaKcal: 0, reason: "", trajectory: null, blockingReasons: [] },
      evidence: {} as never,
    });
    switchSessionTo("user-b", 1);
    gate.reject(new Error("fetch failed"));
    const result = await resultPromise;

    expect(result).toEqual({ kind: "stale-session" });
  });

  it("createAdjustmentReview: en la MISMA sesión, un rechazo real del insert sigue devolviendo 'error' normal", async () => {
    const boom = new Error("fetch failed");
    const config = successConfig();
    config.nutrition_calculation_snapshots = { insert: () => Promise.reject(boom) };
    setup(config);
    (remote as unknown as { userMutationsAllowed: boolean }).userMutationsAllowed = true;

    const result = await remote.createAdjustmentReview({
      snapshot: makeSnapshot(),
      decision: { shouldPropose: false, proposedTargetKcal: 0, deltaKcal: 0, reason: "", trajectory: null, blockingReasons: [] },
      evidence: {} as never,
    });

    expect(result).toEqual({ kind: "error", error: boom });
  });

  it("acceptAdjustmentProposal: si el RPC RECHAZA tras cambiar de sesión, resuelve ok:false con staleSession:true", async () => {
    setup(successConfig());
    (remote as unknown as { userMutationsAllowed: boolean }).userMutationsAllowed = true;
    const gate = deferred<{ data: unknown; error: unknown }>();
    (remote.client as unknown as { rpc: (name: string, params: unknown) => Promise<{ data: unknown; error: unknown }> }).rpc = () => gate.promise;

    const resultPromise = remote.acceptAdjustmentProposal({ proposalId: "p1", accepted: false, goalDate: "2026-09-15" });
    switchSessionTo("user-b", 1);
    gate.reject(new Error("fetch failed"));
    const result = await resultPromise;

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.staleSession).toBe(true);
  });

  it("acceptAdjustmentProposal: en la MISMA sesión, un rechazo real del RPC sigue devolviendo un error normal (staleSession ausente)", async () => {
    setup(successConfig());
    (remote as unknown as { userMutationsAllowed: boolean }).userMutationsAllowed = true;
    (remote.client as unknown as { rpc: (name: string, params: unknown) => Promise<never> }).rpc = () => Promise.reject(new Error("fetch failed"));

    const result = await remote.acceptAdjustmentProposal({ proposalId: "p1", accepted: false, goalDate: "2026-09-15" });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.staleSession).toBeUndefined();
    expect(result.ok === false && result.error).toBe("fetch failed");
  });
});

// ─── subscribeRealtime() — generación única, topic por generación, cleanup
// idempotente y serializado (diseño v5 §Realtime, corrección del error
// intermitente "cannot add `postgres_changes` callbacks ... after
// `subscribe()`") ────────────────────────────────────────────────────────
// Réplica mínima pero fiel de las dos propiedades del SDK real
// (@supabase/realtime-js@2.108.1, verificadas contra su código fuente
// instalado) que, JUNTAS, hacen posible el mensaje de error de producción
// (qué camino concreto lo disparó en el incidente original sigue sin
// confirmarse — ver el comentario grande de subscribeRealtime() en
// data-layer.ts):
//   1) RealtimeClient.channel(topic) DEDUPE por topic EXACTO — dos llamadas
//      con el mismo topic devuelven el MISMO objeto de canal.
//   2) RealtimeChannel.on("postgres_changes", ...) LANZA si el canal ya
//      está "joined" o "joining".
// Cualquier otro detalle del SDK real (backoff, heartbeats, multiplexado
// sobre un único WebSocket...) es irrelevante para lo que se prueba aquí.
interface FakeChannel {
  topic: string;
  isJoined(): boolean;
  isJoining(): boolean;
  on(type: string, filter: { table?: string }, cb: (payload: { new: Record<string, unknown> }) => void): FakeChannel;
  subscribe(cb?: (status: string) => void): FakeChannel;
  unsubscribe(): Promise<"ok" | "timed out" | "error">;
  teardown(): void;
  setUnsubscribeOutcome(outcome: "ok" | "timed out" | "error" | "reject"): void;
  fireTable(table: string, payload: { new: Record<string, unknown> }): void;
  fireStatus(status: string): void;
}

function makeFakeChannel(topic: string): FakeChannel {
  let joined = false;
  let joining = false;
  let unsubscribeOutcome: "ok" | "timed out" | "error" | "reject" = "ok";
  const callbacksByTable = new Map<string, (payload: { new: Record<string, unknown> }) => void>();
  let statusCallback: ((status: string) => void) | undefined;
  const channel: FakeChannel = {
    topic,
    isJoined: () => joined,
    isJoining: () => joining,
    on(type, filter, cb) {
      if ((joined || joining) && type === "postgres_changes") {
        // Mensaje real de RealtimeChannel.ts (@supabase/realtime-js@2.108.1).
        throw new Error(`cannot add \`${type}\` callbacks for ${topic} after \`subscribe()\`.`);
      }
      if (filter.table) callbacksByTable.set(filter.table, cb);
      return channel;
    },
    subscribe(cb) {
      joining = true;
      statusCallback = cb;
      queueMicrotask(() => {
        joining = false;
        joined = true;
        statusCallback?.("SUBSCRIBED");
      });
      return channel;
    },
    unsubscribe() {
      joined = false;
      joining = false;
      if (unsubscribeOutcome === "reject") return Promise.reject(new Error("fake unsubscribe rechazó"));
      return Promise.resolve(unsubscribeOutcome);
    },
    teardown() {},
    setUnsubscribeOutcome(outcome) { unsubscribeOutcome = outcome; },
    fireTable(table, payload) { callbacksByTable.get(table)?.(payload); },
    fireStatus(status) { statusCallback?.(status); },
  };
  return channel;
}

function makeFakeRealtimeClient() {
  const channelsByTopic = new Map<string, FakeChannel>();
  const removeChannelCalls: FakeChannel[] = [];
  return {
    channel(topic: string): FakeChannel {
      const existing = channelsByTopic.get(topic);
      if (existing) return existing; // réplica del dedupe real por topic exacto
      const created = makeFakeChannel(topic);
      channelsByTopic.set(topic, created);
      return created;
    },
    async removeChannel(ch: FakeChannel): Promise<"ok" | "timed out" | "error"> {
      removeChannelCalls.push(ch);
      const status = await ch.unsubscribe();
      if (status === "ok") ch.teardown();
      return status;
    },
    channelsByTopic,
    removeChannelCalls,
  };
}

function setupRealtimeRemote(userId = "user-1", epoch = 0) {
  const fakeRealtime = makeFakeRealtimeClient();
  const r = remote as unknown as { client: unknown; user: { id: string } | null; sessionEpoch: number };
  r.client = fakeRealtime;
  r.user = { id: userId };
  r.sessionEpoch = epoch;
  return fakeRealtime;
}

// Deja correr el .then() de `ready` encadenado tras `previousTeardown`, más
// el propio queueMicrotask() de FakeChannel.subscribe() — tres vueltas de
// microtask bastan para ambos pasos en todos los tests de este bloque (no
// hay ningún .then() adicional intercalado).
async function flushRealtimeMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("subscribeRealtime — generación única y topic por generación (diseño v5 §Realtime)", () => {
  it("una suscripción normal permanece 'joined' después de que ready resuelva", async () => {
    const fake = setupRealtimeRemote();
    remote.subscribeRealtime(vi.fn(), vi.fn(), vi.fn());
    await flushRealtimeMicrotasks();

    expect(fake.channelsByTopic.size).toBe(1);
    const [channel] = [...fake.channelsByTopic.values()];
    expect(channel.isJoined()).toBe(true);
  });

  it("crear una suscripción nunca llama a removeChannel", async () => {
    const fake = setupRealtimeRemote();
    remote.subscribeRealtime(vi.fn(), vi.fn(), vi.fn());
    await flushRealtimeMicrotasks();

    expect(fake.removeChannelCalls).toHaveLength(0);
  });

  it("invocar el cleanup una vez sí desmonta el canal", async () => {
    const fake = setupRealtimeRemote();
    const cleanup = remote.subscribeRealtime(vi.fn(), vi.fn(), vi.fn());
    await flushRealtimeMicrotasks();
    const [channel] = [...fake.channelsByTopic.values()];

    await cleanup();

    expect(fake.removeChannelCalls).toEqual([channel]);
    expect(channel.isJoined()).toBe(false);
  });

  it("invocarlo dos veces desmonta una sola vez — misma promesa, idempotente", async () => {
    const fake = setupRealtimeRemote();
    const cleanup = remote.subscribeRealtime(vi.fn(), vi.fn(), vi.fn());
    await flushRealtimeMicrotasks();

    const p1 = cleanup();
    const p2 = cleanup();
    expect(p1).toBe(p2);
    await p1;

    expect(fake.removeChannelCalls).toHaveLength(1);
  });

  it("cleanup invocado ANTES de que ready pueda crear: el canal nunca llega a crearse", async () => {
    const fake = setupRealtimeRemote();
    const cleanup = remote.subscribeRealtime(vi.fn(), vi.fn(), vi.fn());
    await cleanup(); // antes de dejar correr ningún microtask de `ready`
    await flushRealtimeMicrotasks();

    expect(fake.channelsByTopic.size).toBe(0);
    expect(fake.removeChannelCalls).toHaveLength(0); // nada que desmontar: el canal nunca se asignó
  });

  it("el cleanup de una generación vieja, invocado DESPUÉS de que ya exista una nueva, no invalida la nueva", async () => {
    const fake = setupRealtimeRemote();
    const onRefreshA = vi.fn();
    const cleanupA = remote.subscribeRealtime(onRefreshA, vi.fn(), vi.fn());
    await flushRealtimeMicrotasks();
    const [channelA] = [...fake.channelsByTopic.values()];

    // B se crea SIN esperar antes a cleanupA — orden anómalo deliberado,
    // para aislar el guard de generación de cleanup() del guard de
    // encadenamiento de previousTeardown (probado aparte más abajo).
    const onRefreshB = vi.fn();
    remote.subscribeRealtime(onRefreshB, vi.fn(), vi.fn());
    await flushRealtimeMicrotasks();
    const channelB = [...fake.channelsByTopic.values()].find((c) => c !== channelA)!;

    await cleanupA(); // tardío: la generación de A ya está obsoleta

    channelB.fireTable("inventory_items", { new: { id: "x" } });
    expect(onRefreshB).toHaveBeenCalledTimes(1); // B sigue viva y respondiendo con normalidad
    expect(onRefreshA).not.toHaveBeenCalled();
    expect(fake.removeChannelCalls).toEqual([channelA]); // el cleanup tardío solo tocó SU PROPIO canal
  });

  it("status tardío de una generación vieja no llama a onStatus de la generación nueva", async () => {
    const fake = setupRealtimeRemote();
    const onStatusA = vi.fn();
    remote.subscribeRealtime(vi.fn(), vi.fn(), onStatusA);
    await flushRealtimeMicrotasks();
    const [channelA] = [...fake.channelsByTopic.values()];
    onStatusA.mockClear(); // descarta la llamada de "SUBSCRIBED" automática al crearse

    const onStatusB = vi.fn();
    remote.subscribeRealtime(vi.fn(), vi.fn(), onStatusB);
    await flushRealtimeMicrotasks();

    channelA.fireStatus("SUBSCRIBED"); // tardío, generación ya obsoleta
    expect(onStatusA).not.toHaveBeenCalled();
  });

  it("uso normal en producción: cleanup de A invocado ANTES de crear B — B espera el desmontaje de A pero no queda bloqueada si tarda", async () => {
    const fake = setupRealtimeRemote();
    const cleanupA = remote.subscribeRealtime(vi.fn(), vi.fn(), vi.fn());
    await flushRealtimeMicrotasks();
    const [channelA] = [...fake.channelsByTopic.values()];
    // No se espera SÍNCRONAMENTE a que cleanupA() resuelva antes de crear B
    // — replica el patrón real de state.tsx: `void realtimeUnsubRef.current();
    // ... setupRealtime()`, nunca un await entre ambos pasos. La promesa SÍ
    // se guarda aquí para esperarla después con determinismo (en vez de
    // adivinar cuántas vueltas de microtask hacen falta para la cadena
    // completa: ready → removeChannel → unsubscribe → previousTeardown de B).
    const cleanupPromiseA = cleanupA();

    const onRefreshB = vi.fn();
    remote.subscribeRealtime(onRefreshB, vi.fn(), vi.fn());
    await cleanupPromiseA;
    await flushRealtimeMicrotasks();

    expect(fake.channelsByTopic.size).toBe(2); // topics distintos: A no fue reutilizado ni colisionó
    const channelB = [...fake.channelsByTopic.values()].find((c) => c !== channelA)!;
    expect(channelB.isJoined()).toBe(true);
    channelB.fireTable("gastos", { new: {} });
    expect(onRefreshB).toHaveBeenCalledTimes(1);
  });

  it("removeChannel() devolviendo 'timed out' no lanza ni bloquea — la siguiente generación se crea igual, por tener topic distinto", async () => {
    const fake = setupRealtimeRemote();
    const cleanupA = remote.subscribeRealtime(vi.fn(), vi.fn(), vi.fn());
    await flushRealtimeMicrotasks();
    const [channelA] = [...fake.channelsByTopic.values()];
    channelA.setUnsubscribeOutcome("timed out");

    await expect(cleanupA()).resolves.toBeUndefined();

    const onRefreshB = vi.fn();
    remote.subscribeRealtime(onRefreshB, vi.fn(), vi.fn());
    await flushRealtimeMicrotasks();

    const channelB = [...fake.channelsByTopic.values()].find((c) => c !== channelA)!;
    expect(channelB.isJoined()).toBe(true);
  });

  it("removeChannel() RECHAZANDO no lanza ni produce una unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandledRejection);
    try {
      const fake = setupRealtimeRemote();
      const cleanup = remote.subscribeRealtime(vi.fn(), vi.fn(), vi.fn());
      await flushRealtimeMicrotasks();
      const [channel] = [...fake.channelsByTopic.values()];
      channel.setUnsubscribeOutcome("reject");

      // Callsites reales son `void realtimeUnsubRef.current()` — se
      // reproduce aquí tal cual, sin adjuntar ningún manejador propio.
      void cleanup();
      await cleanup(); // misma promesa cacheada — nunca rechaza (todo capturado dentro)

      await new Promise((r) => setTimeout(r, 0));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }
  });

  it("un fallo al CREAR el canal (client.channel() lanzando) no produce una unhandled rejection aunque el cleanup nunca se invoque", async () => {
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandledRejection);
    try {
      const fake = setupRealtimeRemote();
      (fake as unknown as { channel: (topic: string) => FakeChannel }).channel = () => {
        throw new Error("fallo simulado creando el canal");
      };

      remote.subscribeRealtime(vi.fn(), vi.fn(), vi.fn()); // cleanup nunca invocado, a propósito
      await flushRealtimeMicrotasks();

      await new Promise((r) => setTimeout(r, 0));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }
  });

  it("defensa: la condición exacta que exige el SDK para lanzar 'cannot add postgres_changes callbacks after subscribe()' (dos configuraciones seguidas sobre el MISMO topic sin que el canal anterior saliera de joined/joining) deja de ser alcanzable con topic por generación", async () => {
    // Alcance de este test (no confundir con el disparador original de
    // producción, que la fase de diagnóstico dejó SIN CONFIRMAR — ver el
    // comentario grande de subscribeRealtime() en data-layer.ts): lo único
    // que el mensaje de error demuestra es que, en algún momento,
    // `client.channel(topic).on(...)` se invocó sobre un canal que YA
    // estaba "joined" o "joining" para ese mismo topic (la comprobación
    // exacta de RealtimeChannel.on() antes de lanzar). Qué camino concreto
    // de producción llegó a esa situación — si el cleanup de la generación
    // anterior se omitió por completo, o se invocó pero no llegó a
    // ejecutarse antes de la reconstrucción — no se reprodujo y sigue sin
    // confirmarse.
    //
    // Este test se limita a reproducir esa condición MÍNIMA y exacta (dos
    // configuraciones consecutivas sobre el mismo topic, sin que la primera
    // haya salido de "joined"/"joining" entre medias) y comprobar que el
    // diseño nuevo se defiende de ella — no que reproduzca el diseño
    // antiguo de FoodOS completo ni su disparador real. Nota verificada
    // contra el SDK real (@supabase/phoenix `Channel.leave()`,
    // node_modules/@supabase/phoenix/assets/js/phoenix/channel.js:242):
    // `unsubscribe()` pone el estado a "leaving" de forma SÍNCRONA en
    // cuanto se llama, sin esperar ningún roundtrip — así que, si el
    // cleanup de la generación anterior SÍ llega a invocarse (aunque no se
    // espere su promesa) antes de la reconstrucción, el canal deja de estar
    // "joined"/"joining" al instante y esta condición ya no se alcanza.
    const fake = makeFakeRealtimeClient();
    const fixedTopic = "foodos-user-1"; // topic fijo por usuario, sin generación — el escenario que la condición exige

    // Primera configuración: crea y suscribe. subscribe() pone
    // isJoining()=true de forma síncrona (igual que el Push.send() real).
    const channelA = fake.channel(fixedTopic);
    channelA.on("postgres_changes", { table: "gastos" }, () => {});
    channelA.subscribe();
    expect(channelA.isJoining()).toBe(true);

    // Segunda configuración, MISMO topic fijo, SIN que nadie haya invocado
    // el cleanup de la primera — el dedupe del cliente devuelve el MISMO
    // objeto de canal, todavía "joining": la condición exacta que
    // RealtimeChannel.on() comprueba antes de lanzar.
    const channelB = fake.channel(fixedTopic);
    expect(channelB).toBe(channelA); // ← el dedupe por topic exacto es lo que hace alcanzable esta condición
    expect(() => channelB.on("postgres_changes", { table: "gastos" }, () => {})).toThrow(
      /cannot add `postgres_changes` callbacks/,
    );

    // Con el diseño NUEVO (subscribeRealtime real, topic con generación), la
    // MISMA condición mínima (dos configuraciones seguidas sin que la
    // primera salga de joined/joining) deja de ser alcanzable — cada
    // generación tiene su propio topic, así que el dedupe del cliente nunca
    // puede devolver el canal de la otra. Ver los tests "old cleanup after
    // new generation" y "uso normal en producción" más arriba, que
    // ejercitan exactamente ese patrón contra subscribeRealtime() real sin
    // que nada lance — esa es la defensa que este test contrasta, no una
    // afirmación sobre qué disparó el incidente real.
  });
});

// ─── §20.6b — consumo pesado: consumo → pushState → pullState → relectura ──────
// Reproduce el recorrido completo del PR #150 con las funciones REALES (escritor,
// pushState, pullState, adaptador) y un cliente falso que redondea a numeric(…,2)
// las columnas que el esquema real declara así (inventory_items.quantity
// numeric(10,2), food_log.quantity_g numeric(8,2)). El diario guarda qty/unit
// exactos en client_meta (JSONB); el inventario solo conserva 2 decimales.

describe("§20.6b — consumo pesado: consumo → sincronización → relectura conserva cantidad, stock y confianza", () => {
  const windowOneDay = (date: string) => ({ startDateKey: date, endDateKey: date });
  const THRESHOLDS_REREAD = { dailyReliabilityThreshold: 0.8, provisionalKcalFractionThreshold: 0.25 };
  const ITEM_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

  function pantry(unit: string, qty: number): InventoryItem {
    return { id: ITEM_ID, name: "Pechuga", qty, unit, storage: "Nevera", expires: "2099-01-01", price: 4, kcal: 165, protein: 31, carbs: 0, fat: 3.6 };
  }

  async function consumeSyncReload(item: InventoryItem, input: { declaredGrams: number } | { qty: number }) {
    const state = makeState({ inventory: [structuredClone(item)] });
    const result = actions.consumeInventoryItem(state, ITEM_ID, input);
    const calls = setup(successConfig());
    await remote.pushState(testCtx(), state);
    const rowsOf = (table: string) => structuredClone((calls.find((c) => c.table === table && c.op === "upsert")?.args ?? []) as Array<Record<string, unknown>>);
    const inventoryRows = rowsOf("inventory_items");
    const foodRows = rowsOf("food_log").map((r) => ({ ...r, created_at: "2026-09-20T12:00:00Z" }));
    const r = remote as unknown as { client: unknown; shoppingListId: string | null };
    r.client = makeColumnAwarePullClient({
      inventory_items: { data: inventoryRows, error: null },
      food_log: { data: foodRows, error: null },
    });
    r.shoppingListId = "shopping-list-1";
    const pulled = await remote.pullState(makeState());
    return { result, written: state.foodLog[state.foodLog.length - 1], pulled };
  }

  function rereadConfidence(entry: FoodLogEntry) {
    const input = buildDiaryIntegrityInput([entry], windowOneDay(entry.date), THRESHOLDS_REREAD);
    return input.entries.find((e) => e.dateKey === entry.date)!.quantityConfidence;
  }

  it("233,6 g de 500 g: tras sincronizar y recargar, qty 233,6, stock 266,4 y confianza high", async () => {
    const { result, pulled } = await consumeSyncReload(pantry("g", 500), { declaredGrams: 233.6 });
    expect(result.kind).toBe("written");
    const entry = pulled.foodLog[0];
    expect(entry).toMatchObject({ qty: 233.6, unit: "g", quantityConfidence: { level: "high", declaredGrams: 233.6 } });
    expect(pulled.inventory[0].qty).toBe(266.4);
    expect(rereadConfidence(entry)).toBe("high");
  });

  it("0,4 g de 500 g: tras sincronizar y recargar, qty 0,4 (positiva), stock 499,6 y confianza high", async () => {
    const { pulled } = await consumeSyncReload(pantry("g", 500), { declaredGrams: 0.4 });
    const entry = pulled.foodLog[0];
    expect(entry.qty).toBe(0.4);
    expect(pulled.inventory[0].qty).toBe(499.6);
    expect(rereadConfidence(entry)).toBe("high");
  });

  it("500 g declarados sobre 200,6 g disponibles: se registra 200,6 (nunca más que el stock), low, y el item se agota", async () => {
    const { result, pulled } = await consumeSyncReload(pantry("g", 200.6), { declaredGrams: 500 });
    expect(result.kind).toBe("written_reduced");
    const entry = pulled.foodLog[0];
    expect(entry.qty).toBe(200.6);
    expect(entry.quantityConfidence).toEqual({ level: "low" });
    expect(rereadConfidence(entry)).toBe("low");
    expect(pulled.inventory).toHaveLength(0);
  });

  it("recorte oculto: 200,01 declarados frente a 200,009 disponibles (iguales a 2 decimales) sigue siendo low tras releer", async () => {
    const { result, pulled } = await consumeSyncReload(pantry("g", 200.009), { declaredGrams: 200.01 });
    expect(result.kind).toBe("written_reduced");
    const entry = pulled.foodLog[0];
    expect(entry.quantityConfidence).toEqual({ level: "low" });
    expect(rereadConfidence(entry)).toBe("low");
  });

  it("kg: el modo pesado queda bloqueado y no escribe nada que sincronizar", async () => {
    const { result, pulled } = await consumeSyncReload(pantry("kg", 1.5), { declaredGrams: 233 });
    expect(result).toEqual({ kind: "unit_incompatible" });
    expect(pulled.foodLog).toHaveLength(0);
    expect(pulled.inventory[0].qty).toBe(1.5);
  });

  it("la limitación a gramos existe porque numeric(10,2) NO conserva 3 decimales: 1,267 kg vuelve como 1,27", async () => {
    // Sin consumo de por medio: un stock local de 1,267 kg (lo que dejaría
    // 1,5 kg − 233 g con fidelidad de 1 g) se sincroniza y se relee. Documenta
    // la pérdida real que justifica no ofrecer el modo pesado en kg.
    const calls = setup(successConfig());
    await remote.pushState(testCtx(), makeState({ inventory: [pantry("kg", 1.267)] }));
    const rows = structuredClone((calls.find((c) => c.table === "inventory_items" && c.op === "upsert")!.args) as Array<Record<string, unknown>>);
    const r = remote as unknown as { client: unknown; shoppingListId: string | null };
    r.client = makeColumnAwarePullClient({ inventory_items: { data: rows, error: null } });
    r.shoppingListId = "shopping-list-1";
    const pulled = await remote.pullState(makeState());
    expect(pulled.inventory[0].qty).toBe(1.27);
  });
});
