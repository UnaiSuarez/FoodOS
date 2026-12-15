import type {
  AcceptAdjustmentResult,
  ActivityLevel,
  AdjustmentDecision,
  AdjustmentProposal,
  AdjustmentProposalEvidence,
  FoodLogDeletion,
  FoodLogEntry,
  FoodOSState,
  GoalMode,
  IncomeFrequency,
  InventoryItem,
  MealType,
  NutritionCalculationSnapshot,
  PhysicalProfile,
  SanitizedRemoteGoalRow,
  Sex,
  StorageName,
} from "@foodos/types";
import type { AuthChangeEvent, RealtimeChannel, SupabaseClient, User } from "@supabase/supabase-js";
import { migrateLegacyTrainingActivity, sanitizeRemoteGoalRow } from "./nutrition";
import * as outbox from "./outbox";
import { getSupabase } from "./supabase";
import { NUTRITION_V4_QA, NUTRITION_V4_VERSION } from "./nutrition-v4-flag";
import { ensureUuid, mealTypeFromTime, todayPlus } from "./utils";
import { sanitizeFoodLogProvenance } from "./food-log-provenance";
import { deletionKey, pendingFoodLogDeletes, readConfirmedFoodLogDeletions, rememberConfirmedFoodLogDeletions, withoutDeletions } from "./food-log-deletions";
import { inventoryProvenanceFromColumn, inventoryProvenanceToColumn } from "./inventory-provenance-persistence";
import { parsePlanReadback, sanitizePlanDate, sanitizePlanOffset, type PlanReadback, type PlanReadbackAck } from "./plan-state";

/** Snapshot de sincronización programado por mutate() — captura de forma
    INMUTABLE userId/epoch/mutationId/estado en el momento de la mutación,
    nunca se resuelven leyendo `this.user`/`this.sessionEpoch` más tarde
    (esa lectura tardía es exactamente la causa del cruce A→B, ver diseño). */
export interface PendingPush {
  userId: string;
  epoch: number;
  mutationId: string;
  revision: number;
  state: FoodOSState;
}

interface PushContext {
  userId: string;
  epoch: number;
  mutationId: string;
  signal: AbortSignal;
}

/** Se lanza dentro de pushState() cuando se detecta que la sesión cambió
    mientras la operación estaba en vuelo — runPush() la trata distinto de
    un fallo de red real: no cuenta como error, no dispara retry ni el
    toast de aviso, simplemente se descarta (la sesión nueva ya tiene su
    propio push programado). */
class AbortedPushError extends Error {
  constructor() {
    super("push abortado: la sesión cambió mientras estaba en vuelo");
    this.name = "AbortedPushError";
  }
}

/** C0 — no se pudo determinar si el servidor soporta la protección del estado de plan (red, permisos,
    respuesta inválida). Hace fallar el push de forma visible en vez de degradar en silencio. */
class PlanProtectionUnavailableError extends Error {
  constructor(message: string, readonly detail?: unknown) {
    super(message);
    this.name = "PlanProtectionUnavailableError";
  }
}

// "unsynced" NO es un estado que RemoteAdapter emita — vive un nivel por
// encima (SyncStatus en state.tsx), derivado de si la ÚLTIMA escritura de
// outbox falló (ver mutate()). Aquí solo lo que de verdad puede pasarle a
// una operación de red: en curso, confirmada, o fallida.
export type SyncPushStatus = "syncing" | "saved" | "error";

/** Contrato de bloqueo explícito para las escrituras directas a Supabase que
    NO pasan por outbox/schedulePush (uploadProductImage, deleteProductImage,
    saveNutritionSnapshot, createAdjustmentReview — ver diseño v5 de
    hidratación, corrección §4/§9). Nunca colapsar "sin sesión"/"bloqueado
    por el gate"/"error real" en el mismo `null`/`void` que antes: el caller
    debe poder distinguir "no aplica" (unavailable) de "espera, no ahora"
    (blocked) de "falló de verdad" (error) — solo "ok" habilita el camino
    feliz (mostrar éxito, encadenar una mutación local dependiente).
    "stale-session" (corrección de revisión, P1 "falta proteger operaciones
    directas que cambian de sesión mientras esperan"): la operación empezó
    para un usuario/epoch que ya no es el vigente cuando se comprobó tras un
    `await` — el caller debe IGNORARLO POR COMPLETO (nunca mostrar éxito, ni
    error, ni encadenar ninguna mutación local: lo que se estaba mirando ya
    no existe). */
export interface NutritionV4Proposal {
  id: string;
  status: "pending" | "accepted" | "rejected" | "expired";
  statusReason: string | null;
  createdAt: string;
  expiresAt: string;
  deltaKcal: number;
  currentWeeklyKcal: number;
  proposedWeeklyKcal: number;
  days: Record<string, { kcal: number; protein: number; carbs: number; fat: number }>;
  evidence: { reasons?: string[] };
}

export type NutritionV4ServerState =
  | { enabled: false }
  | {
      enabled: true;
      revision: number;
      adjustmentKcal: number;
      lastDecisionOn: string | null;
      basisToken: string;
      basis: import("./nutrition-v4-plan").V4ServerBasis;
      pending: NutritionV4Proposal | null;
      lastResolved: NutritionV4Proposal | null;
    };

export interface NutritionV4Answer { ok: boolean; status?: string; reason?: string | null; replayed?: boolean; created?: boolean }

export type NutritionV4RpcResult =
  | { kind: "answered"; data: NutritionV4Answer }
  | { kind: "stale-session" }
  | { kind: "error"; message: string };

export type RemoteMutationResult<T> =
  | { kind: "ok"; value: T }
  | { kind: "blocked" }
  | { kind: "unavailable" }
  | { kind: "stale-session" }
  | { kind: "error"; error: unknown };

// Capa de persistencia de FoodOS.
// - Local: localStorage, siempre activa.
// - Remota: Supabase (supabase/schema.sql). Se activa con .env.local y sesion.
//   pull = reconstruye el estado desde las tablas; push = sincroniza con
//   estrategia naive de MVP (upsert + delete de lo ausente), suficiente para
//   un usuario. Para multiusuario: pasar a mutaciones por accion.

const LOCAL_KEY = "foodos-appweb-state-v1";
const PUSH_DEBOUNCE_MS = 400;
const PUSH_RETRY_MS = 10_000;
const PUSH_ERROR_NOTIFY_THROTTLE_MS = 30_000;

const STORAGE_TYPE_BY_NAME: Record<StorageName, string> = {
  Nevera: "fridge",
  Congelador: "freezer",
  Despensa: "pantry",
};

const GOAL_MODES: GoalMode[] = ["fat_loss", "muscle_gain", "recomp", "maintain"];

function today(): string {
  return todayPlus(0);
}

/** Extrae un mensaje legible de cualquier error, sin asumir que sea una
    instancia de Error — un PostgrestError de supabase-js trae `.message`
    pero no siempre puede darse por hecho que sea `instanceof Error` en
    todas las versiones/builds. Sin este fallback, un error que no lo fuera
    se convertía en el inútil "[object Object]" al concatenarlo con String(). */
function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  return String(err);
}

// ---------- Local ----------

export function loadLocalState(defaults: FoodOSState): FoodOSState {
  if (typeof window === "undefined") return structuredClone(defaults);
  try {
    const stored = JSON.parse(localStorage.getItem(LOCAL_KEY) ?? "null");
    return stored ? { ...structuredClone(defaults), ...stored } : structuredClone(defaults);
  } catch {
    return structuredClone(defaults);
  }
}

export function saveLocalState(state: FoodOSState): void {
  try {
    localStorage.setItem(LOCAL_KEY, JSON.stringify(state));
  } catch (error) {
    // Cuota de localStorage superada (~5MB, alcanzable con muchas fotos de
    // producto en base64): sin este catch, el setItem lanzaba dentro del
    // updater de React y rompía la mutación entera, no solo la persistencia.
    console.warn("FoodOS: no se pudo guardar el estado en localStorage", error);
  }
}

// Escritura diferida: serializar el estado completo (que puede superar 1MB con
// fotos en base64) en cada tecleo/clic bloqueaba el hilo principal. El debounce
// agrupa ráfagas de mutaciones en una sola escritura; flushLocalState() se
// invoca en pagehide para no perder los últimos ~300ms al cerrar o recargar.
const LOCAL_SAVE_DEBOUNCE_MS = 300;
let localSaveTimer: ReturnType<typeof setTimeout> | null = null;
let pendingLocalState: FoodOSState | null = null;

export function saveLocalStateDebounced(state: FoodOSState): void {
  pendingLocalState = state;
  if (localSaveTimer) clearTimeout(localSaveTimer);
  localSaveTimer = setTimeout(() => {
    localSaveTimer = null;
    if (pendingLocalState) {
      saveLocalState(pendingLocalState);
      pendingLocalState = null;
    }
  }, LOCAL_SAVE_DEBOUNCE_MS);
}

export function flushLocalState(): void {
  if (localSaveTimer) {
    clearTimeout(localSaveTimer);
    localSaveTimer = null;
  }
  if (pendingLocalState) {
    saveLocalState(pendingLocalState);
    pendingLocalState = null;
  }
}

export function clearLocalState(): void {
  if (localSaveTimer) clearTimeout(localSaveTimer);
  localSaveTimer = null;
  pendingLocalState = null;
  localStorage.removeItem(LOCAL_KEY);
}

// ---------- Remota (Supabase) ----------

class RemoteAdapter {
  client: SupabaseClient | null = null;
  user: User | null = null;
  private almacenIdByName: Record<string, string> = {};
  private shoppingListId: string | null = null;
  /** Incrementa SOLO en un cambio REAL de sesión (nunca en un
      TOKEN_REFRESHED/USER_UPDATED del mismo usuario — ver onAuthChange en
      state.tsx). Toda operación programada (push, RPC de agua, hidratación)
      captura este valor de forma inmutable al programarse y lo revalida
      antes de tocar cualquier estado compartido — outbox, badge, cachés. */
  sessionEpoch = 0;
  /** Identidad de la suscripción Realtime vigente — diseño v5 §Realtime.
      Se incrementa en CADA subscribeRealtime() y en CADA cleanup() que
      todavía sea la generación vigente (ver subscribeRealtime() para el
      porqué de ambos sitios). El topic del canal incluye este número
      precisamente para que dos generaciones nunca puedan colisionar por
      nombre, ni siquiera si el desmontaje de la anterior está en vuelo o
      falla — ver el comentario grande de subscribeRealtime(). */
  private realtimeGeneration = 0;
  /** Promesa del desmontaje MÁS RECIENTE registrado — cada subscribeRealtime()
      nuevo encadena su creación detrás de ella (serializado cuando es
      posible, nunca bloqueante para quien llama). */
  private realtimePendingTeardown: Promise<void> = Promise.resolve();
  private pushTimer: ReturnType<typeof setTimeout> | null = null;
  private pushRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Sustituye al antiguo booleano `pushing` (bloqueante de revisión: un
      booleano global no distingue DE QUIÉN es el push en vuelo — su propio
      `finally` podía pisar el turno de la sesión siguiente). Cada intento
      real tiene un `token` propio; solo el código que sigue teniendo el
      token vigente puede tocar outbox/badge/cola. */
  private activePush: { token: string; userId: string; epoch: number; controller: AbortController } | null = null;
  private pushQueued: PendingPush | null = null;
  private lastPushErrorNotifiedAt = 0;
  /** true solo entre que requestSignOut() (state.tsx) decide cerrar sesión
      y que termina — así el listener de auth sabe que el SIGNED_OUT que
      viene a continuación es explícito (la decisión sobre lo pendiente ya
      se tomó) y no debe tratarlo como una expulsión involuntaria a aparcar. */
  explicitSignOutInProgress = false;

  /** Gate EXCLUSIVO de las 5 escrituras directas a Supabase que no pasan por
      outbox/schedulePush (diseño v5 de hidratación, corrección §3/§6).
      Empieza CERRADO (fail-closed: un singleton reutilizado entre montajes o
      tests no debe arrancar en "permitido" por defecto) — FoodOSProvider lo
      abre explícitamente solo cuando ya sabemos que es seguro escribir
      directamente: modo local puro, o sesión Supabase con
      canAcceptRemoteMutations(scope) === true. NUNCA se consulta desde
      schedulePush/runPush/pushState/ensureBaseRows/pullState/el reenvío de
      un pending — esas son operaciones de RECUPERACIÓN interna, validadas
      solo por epoch/generación (isCurrent()), jamás por este booleano: si lo
      bloquearan, un resetAll() con un pending real en la outbox nunca
      podría confirmarse (el propio pending necesita schedulePush para
      resolverse, y la hidratación nunca terminaría de esperarlo) — deadlock
      documentado explícitamente en la revisión que motivó esta separación. */
  private userMutationsAllowed = false;

  setUserMutationsAllowed(allowed: boolean): void {
    this.userMutationsAllowed = allowed;
  }

  /** Corrección de revisión (P1, "falta proteger operaciones directas que
      cambian de sesión mientras esperan"): el gate solo se comprueba ANTES
      del primer `await` de cada escritura directa — una vez en vuelo, nada
      impedía que la sesión cambiara de A a B mientras la operación seguía
      esperando red, y que el resultado (URL subida, propuesta creada,
      ajuste aceptado) se aplicara sobre el estado de B. Cada una de las 5
      escrituras directas captura esta identidad ANTES de su primer await y
      la revuelve a comprobar tras CADA await posterior (sessionIdentityChanged) —
      si cambió, se descarta como "stale-session" en vez de devolver "ok".
      Usa `identity.userId` (nunca `this.user?.id` releído tarde) para
      cualquier dato que vaya a Supabase (user_id de una fila, carpeta de
      Storage) — así, aunque la sesión cambie A MITAD de una llamada ya
      enviada, el destino sigue siendo el de la sesión que la inició. */
  private captureSessionIdentity(): { userId: string; epoch: number } | null {
    if (!this.user) return null;
    return { userId: this.user.id, epoch: this.sessionEpoch };
  }

  private sessionIdentityChanged(identity: { userId: string; epoch: number }): boolean {
    return this.user?.id !== identity.userId || this.sessionEpoch !== identity.epoch;
  }

  // ── RPC de agua: cola propia, separada del snapshot genérico, pero
  // integrada en el estado de sincronización visible (ver hasPendingWater
  // y pushIsFullyIdle) — un fallo aquí no puede quedar oculto detrás de un
  // "guardado" global si el snapshot sí confirmó a tiempo.
  //
  // Corrección de revisión (P0, dos hallazgos distintos):
  // 1. Durabilidad: esto vivía SOLO en memoria — una recarga (o el cierre
  //    de la pestaña) mientras un reintento seguía pendiente lo perdía sin
  //    dejar rastro, aunque la outbox del snapshot genérico sí sobreviviera.
  //    Ahora cada cambio del mapa se persiste en outbox.ts
  //    (foodos-water-pending-v1-<userId>, ver readWaterPending/
  //    writeWaterPending) y resumePendingWater() lo recupera al iniciar/
  //    reanudar una sesión.
  // 2. Idempotencia: la versión anterior encolaba DELTAS y, tras un fallo
  //    ambiguo (¿aplicó el servidor el incremento antes de que se perdiera
  //    la respuesta?), reintentaba reenviando el MISMO delta — si sí había
  //    aplicado, eso duplicaba los mililitros. Sin una RPC idempotente por
  //    operation_id (fuera de alcance sin migración — habría que
  //    consultarlo aparte), la cola ahora guarda el OBJETIVO ABSOLUTO por
  //    fecha, no un delta: CADA intento (el primero y cualquier reintento)
  //    lee el valor remoto actual justo antes de enviar y calcula la
  //    diferencia en ese momento. Si el intento anterior sí aplicó, la
  //    diferencia recién calculada da 0 y no se reenvía nada — nunca se
  //    reenvía "a ciegas". Limitación residual: sigue existiendo una
  //    ventana estrecha entre esa lectura y el envío en la que OTRO
  //    dispositivo podría escribir la misma fecha (mismo tipo de "última
  //    escritura gana" ya documentado para el snapshot genérico) — no hay
  //    bloqueo distribuido; se acepta y se documenta, no se oculta.
  private waterPending: Map<string, { userId: string; epoch: number; date: string; targetMl: number }> = new Map();
  private waterRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Corrección de revisión (P0, cuarta ronda): sustituye al antiguo
      booleano `waterProcessing` — el mismo bug de propiedad que ya se
      había corregido para `pushing`→`activePush` (ver el comentario junto
      a `activePush`) seguía existiendo aquí. resetSessionState() ponía
      `waterProcessing = false` incondicionalmente al cambiar de sesión
      (correcto: una sesión nueva no debe quedar bloqueada por la bandera
      "en curso" de la anterior), pero el WORKER antiguo de A, si seguía en
      vuelo, ejecutaba en su propio `finally` el mismo
      `waterProcessing = false` — sin comprobar si esa bandera pertenecía
      todavía a su propio turno o ya al de un worker de B arrancado
      mientras tanto. Con el booleano, ambos comparten el mismo bit; con un
      token por worker, el `finally` de A solo puede limpiar `activeWaterWorker`
      si `activeWaterWorker.token` sigue siendo el suyo — igual que
      `activePush`. Todo acceso a `waterHasError`/`waterRetryTimer`/
      `notifyStatus("error"|"saved")` desde dentro de un worker debe pasar
      primero por esta misma comprobación de propiedad. */
  private activeWaterWorker: { token: string } | null = null;
  private waterHasError = false;

  /** C0 — ¿soporta el servidor la protección del estado de plan
      (fn_plan_state_read + guardas)? "unknown" hasta la primera sonda de la
      sesión; "absent" = servidor anterior a la migración (el cliente se
      comporta exactamente como antes: sin base ni lectura autoritativa).
      Se reinicia en resetSessionState(): es una propiedad del servidor que
      se vuelve a comprobar por sesión, nunca se asume. */
  private planProtection: "unknown" | "available" | "absent" = "unknown";
  /** Orden de las lecturas autoritativas dentro de la sesión: cada petición toma un número al EMITIRSE; una
      respuesta más antigua que otra ya aplicada se descarta (la época de sesión no distingue lecturas
      obsoletas dentro de la misma cuenta). */
  private planReadbackSeq = 0;
  private planReadbackApplied = 0;
  /** Relectura pendiente tras un fallo (o una lectura que no se pudo aplicar): bloquea el «guardado» y se
      reintenta con espera creciente y tope; la marca persiste en disco para sobrevivir a una recarga. */
  private planRecheck: { userId: string; epoch: number; goalDate: string | null; attempt: number; exhausted: boolean } | null = null;
  private planRecheckTimer: ReturnType<typeof setTimeout> | null = null;

  /** C0 — el proveedor de estado se engancha aquí para reconciliar el
      estado local con la lectura autoritativa del plan tras cada
      sincronización. Recibe SIEMPRE la identidad con la que se pidió (userId,
      epoch): quien la consume debe descartarla si la sesión ya cambió. */
  onPlanReadback: ((info: { userId: string; epoch: number; readback: PlanReadback }) => PlanReadbackAck) | null = null;

  /** El proveedor de estado se engancha aquí para retirar de su estado en memoria los borrados del diario que
      el servidor acaba de confirmar. */
  onFoodLogDeletionsConfirmed: ((info: { userId: string; deletions: FoodLogDeletion[] }) => void) | null = null;

  /** La UI se engancha aquí para avisar al usuario de que un guardado no
      llegó al servidor (queda solo en este dispositivo hasta reintentar). */
  onPushError: ((error: unknown) => void) | null = null;
  /** E04-07: la UI se engancha aquí para mostrar el estado de sincronización
      en la cabecera. "saved" ahora significa "ni el snapshot genérico ni
      la RPC de agua tienen nada pendiente/en curso/en reintento" — nunca se
      emite mientras cualquiera de los dos siga sin confirmar. */
  onStatusChange: ((status: SyncPushStatus) => void) | null = null;
  /** Corrección de revisión (P1): utilidades internas (flushPendingOrTimeout,
      esperar a que una mutación concreta se confirme) necesitaban observar
      transiciones de estado SIN pisar `onStatusChange`, que es el único
      canal que usa la UI principal — sustituirlo temporalmente (como hacía
      la versión anterior de flushPendingOrTimeout) podía perder el aviso
      real si otra transición llegaba mientras el canal estaba "prestado".
      addStatusListener() añade un oyente adicional que se notifica SIEMPRE,
      además de (nunca en vez de) onStatusChange. */
  private statusListeners = new Set<(status: SyncPushStatus) => void>();

  addStatusListener(fn: (status: SyncPushStatus) => void): () => void {
    this.statusListeners.add(fn);
    return () => { this.statusListeners.delete(fn); };
  }

  private notifyStatus(status: SyncPushStatus): void {
    this.onStatusChange?.(status);
    this.statusListeners.forEach((fn) => fn(status));
  }

  get ready(): boolean {
    return this.client !== null;
  }

  /** true si hay un guardado local programado, en curso, en cola, o
      esperando su reintento tras un fallo. Se usa para que un refresco en
      tiempo real no pise con datos remotos desactualizados (o, tras un
      fallo parcial, directamente INCOMPLETOS) un cambio local que aún no ha
      llegado al servidor (condición de carrera).
      B2 (revisión externa, 2026-08-22): antes NO incluía pushRetryTimer —
      mientras un push fallido esperaba su reintento (hasta PUSH_RETRY_MS =
      10s), esta función ya devolvía false, así que un refresco en tiempo
      real de OTRA fila podía disparar una hidratación completa que pisara
      el estado local con el resultado a medias del push que aún no se
      había reintentado. Ver state.tsx (scheduleHydrate/onStatusChange) para
      la otra mitad del arreglo: ahora, mientras esto sea true, un refresco
      en tiempo real se difiere en vez de forzarse tras un margen fijo. */
  hasPendingPush(): boolean {
    if (this.pushTimer !== null || this.activePush !== null || this.pushQueued !== null || this.pushRetryTimer !== null) return true;
    // Corrección de revisión (P1): lo anterior solo miraba temporizadores en
    // memoria — justo tras una recarga, esos campos arrancan todos en null
    // aunque el envelope persistido siga teniendo un `pending` real (ver
    // outbox.ts) que todavía no se ha vuelto a programar. Sin esto, un
    // refresco en tiempo real podía colarse antes de que la hidratación
    // llegara a reprogramar ese push, pisando el cambio pendiente con datos
    // remotos desactualizados.
    return this.user != null && outbox.hasPending(this.user.id);
  }

  hasPendingWater(): boolean {
    if (this.waterPending.size > 0 || this.waterRetryTimer !== null || this.activeWaterWorker !== null) return true;
    // Igual que hasPendingPush(): justo tras una recarga, el mapa en
    // memoria todavía puede estar vacío aunque exista agua persistida sin
    // confirmar (ver resumePendingWater) que aún no se ha vuelto a encolar.
    return this.user != null && Object.keys(outbox.readWaterPending(this.user.id)).length > 0;
  }

  /** ¿No queda NADA por confirmar — ni snapshot genérico ni RPC de agua?
      Único sitio que decide si toca emitir "saved" (ver runPush/
      processWaterQueue). */
  private pushIsFullyIdle(): boolean {
    // Una relectura del plan pendiente impide declarar «guardado»: lo escrito no se ha comprobado.
    return !this.pushTimer && !this.activePush && !this.pushQueued && !this.pushRetryTimer && !this.hasPendingWater() && !this.planRecheck;
  }

  /** Cancela timers/retries, vacía cola y cachés, invalida cualquier
      operación en vuelo (vía epoch — el token de `activePush` deja de
      coincidir en cuanto se resuelva) y aborta su AbortController. Se
      llama en TODO cambio real de sesión (login, logout, cambio de
      usuario) — nunca en un simple refresco de token del mismo usuario.
      Deliberadamente NO toca el agua PERSISTIDA en disco (outbox.ts) — solo
      el mapa en memoria de la sesión que termina: si es una expulsión
      involuntaria, esa copia en disco es justo lo que resumePendingWater()
      necesita para retomarlo cuando el mismo usuario vuelva; si es un
      logout explícito, es signOut() quien la descarta explícitamente
      (ver más abajo) — resetSessionState() no puede saber cuál de los dos
      casos es. */
  resetSessionState(): void {
    this.sessionEpoch++;
    if (this.pushTimer) { clearTimeout(this.pushTimer); this.pushTimer = null; }
    if (this.pushRetryTimer) { clearTimeout(this.pushRetryTimer); this.pushRetryTimer = null; }
    this.pushQueued = null;
    this.activePush?.controller.abort();
    this.activePush = null;
    this.planProtection = "unknown";
    this.planReadbackSeq = 0;
    this.planReadbackApplied = 0;
    if (this.planRecheckTimer) { clearTimeout(this.planRecheckTimer); this.planRecheckTimer = null; }
    this.planRecheck = null; // la MARCA durable del usuario anterior sigue en disco; se retoma al volver esa sesión
    this.almacenIdByName = {};
    this.shoppingListId = null;
    if (this.waterRetryTimer) { clearTimeout(this.waterRetryTimer); this.waterRetryTimer = null; }
    this.waterPending = new Map();
    // Libera la exclusión mutua SIEMPRE, sin comprobar propiedad — una
    // sesión nueva no debe esperar al `finally` de un worker de agua de la
    // sesión anterior para poder arrancar el suyo propio (igual que
    // activePush arriba). El worker antiguo, si sigue en vuelo, comprobará
    // por su cuenta si `activeWaterWorker.token` sigue siendo el suyo antes
    // de tocar nada compartido — ver processWaterQueue().
    this.activeWaterWorker = null;
    this.waterHasError = false;
    // Corrección de revisión (bloqueante §6, diseño v5): fail-closed en TODO
    // cambio real de sesión — FoodOSProvider decide cuándo reabrirlo (nunca
    // este método, que no sabe si el usuario nuevo ya está listo para
    // aceptar mutaciones directas).
    this.userMutationsAllowed = false;
  }

  async init(): Promise<boolean> {
    this.client = getSupabase();
    if (!this.client) return false;
    const { data } = await this.client.auth.getSession();
    this.user = data.session?.user ?? null;
    return true;
  }

  onAuthChange(callback: (event: AuthChangeEvent, user: User | null) => void): void {
    this.client?.auth.onAuthStateChange((event, session) => {
      this.user = session?.user ?? null;
      callback(event, this.user);
    });
  }

  signInWithGoogle() {
    // El código PKCE se intercambia en /auth/callback antes de entrar al dashboard.
    // Si se redirige directamente a la página actual, el guard de auth puede
    // disparar antes de que termine el intercambio y devolver al landing.
    return this.client!.auth.signInWithOAuth({
      provider: "google",
      options: { redirectTo: `${window.location.origin}/auth/callback` },
    });
  }

  signUpWithPassword(email: string, password: string) {
    return this.client!.auth.signUp({ email, password });
  }

  signInWithPassword(email: string, password: string) {
    return this.client!.auth.signInWithPassword({ email, password });
  }

  signInWithMagicLink(email: string) {
    return this.client!.auth.signInWithOtp({
      email,
      options: { emailRedirectTo: `${window.location.origin}/auth/callback` },
    });
  }

  resetPassword(email: string) {
    return this.client!.auth.resetPasswordForEmail(email, {
      redirectTo: `${window.location.origin}/dashboard`,
    });
  }

  /** Logout — SIEMPRE llamado desde requestSignOut() (state.tsx) una vez
      decidido qué hacer con lo pendiente, nunca directamente desde la UI.
      Intenta borrar el envelope completo de este usuario en este
      dispositivo, exista o no `pending` — un logout explícito NUNCA debe
      dejar datos personales atrás (§4 del diseño) a propósito, pero
      `localStorage.removeItem` puede fallar (almacenamiento bloqueado,
      modo privado con cuota agotada...) y antes ese fallo se ignoraba en
      silencio — la garantía era solo "mejor esfuerzo" pese a lo que decía
      el comentario. Corrección de revisión (P1): cada discard*() ahora
      devuelve su resultado; `cleanupOk` en la respuesta le dice al caller
      (requestSignOut() en state.tsx) si de verdad se limpió el
      dispositivo, para poder avisar en vez de afirmar una garantía
      absoluta que no se cumplió. `explicitSignOutInProgress` le dice al
      listener de auth que este SIGNED_OUT no debe aparcarse como una
      expulsión involuntaria (ya se decidió/ejecutó el descarte aquí,
      haya tenido éxito completo o no). */
  async signOut(): Promise<{ ok: boolean; error: unknown; cleanupOk: boolean }> {
    // Corrección de revisión (P1, sexta ronda): la versión anterior hacía
    // `resetSessionState()`/`this.user = null` y borraba las cuatro claves
    // ANTES de llamar a `auth.signOut()` — si esa llamada fallaba, la app
    // ya se había puesto a sí misma en "sin sesión" pese a que Supabase
    // podía no haber cerrado nada de verdad. Confirmado contra
    // `@supabase/auth-js`: `_signOut()` devuelve el error ANTES de
    // ejecutar `_removeSession()` para errores que no sean los casos
    // explícitamente ignorados — la sesión persistida podía sobrevivir a
    // una recarga pese a que la UI ya decía "sesión cerrada". Ahora el
    // orden es: llamar a `auth.signOut()` PRIMERO; solo si confirma éxito
    // (sin error) se toca cualquier estado local — `resetSessionState()`,
    // `this.user = null`, y las cuatro claves. Si falla, NO se toca nada:
    // la sesión (en memoria y en Supabase) sigue activa tal cual estaba,
    // y el caller (resolveSignOutChoice/requestSignOut en state.tsx)
    // puede ofrecer reintentar sin haber perdido nada por el camino. */
    // Corrección de revisión (P1, séptima ronda): `outgoing` se leía
    // DESPUÉS del `await auth.signOut()` — en el cliente real, un logout
    // correcto dispara `SIGNED_OUT` durante `_removeSession()`, y el
    // callback registrado en onAuthChange() ejecuta `this.user = ... ??
    // null` de forma síncrona dentro de ese evento, ANTES de que la
    // promesa de `auth.signOut()` siquiera resuelva para este código. Para
    // cuando el `await` termina con éxito, `this.user` ya podía ser
    // `null` — `outgoing` se quedaba `null` y los cuatro discard*() se
    // saltaban enteros: el logout funcionaba, pero los datos personales
    // locales de ESE usuario nunca se borraban. Se captura ahora ANTES
    // del `await`, sin tocar ningún otro estado todavía — solo se usa si
    // `auth.signOut()` confirma éxito (si falla, se descarta sin más).
    const outgoing = this.user?.id ?? null;
    this.explicitSignOutInProgress = true;
    try {
      const { error } = await this.client!.auth.signOut();
      if (error) {
        return { ok: false, error, cleanupOk: true }; // "cleanupOk" no aplica: no se intentó limpiar nada porque no se confirmó el cierre
      }

      let cleanupOk = true;
      if (outgoing) {
        // Cuatro claves posibles para este usuario en este dispositivo:
        // el envelope activo, su aparcado, el agua activa, y su aparcado
        // — igual de "datos personales en este dispositivo" los cuatro.
        const r1 = outbox.discard(outgoing);
        const r2 = outbox.discardParked(outgoing);
        const r3 = outbox.discardWaterPending(outgoing);
        const r4 = outbox.discardParkedWater(outgoing);
        cleanupOk = r1.ok && r2.ok && r3.ok && r4.ok;
        if (!cleanupOk) {
          console.warn("FoodOS: no se pudo limpiar por completo los datos locales al cerrar sesión (mejor esfuerzo)", { r1, r2, r3, r4 });
        }
      }
      this.resetSessionState();
      this.user = null;
      return { ok: true, error: null, cleanupOk };
    } finally {
      this.explicitSignOutInProgress = false;
    }
  }

  resendConfirmation(email: string) {
    return this.client!.auth.resend({
      type: "signup",
      email,
      options: { emailRedirectTo: `${window.location.origin}/dashboard` },
    });
  }

  async deleteAccount(): Promise<{ error: string | null }> {
    if (!this.client || !this.user) return { error: "No hay sesión activa" };
    const { error } = await this.client.functions.invoke("delete-account");
    if (error) return { error: error.message };
    return { error: null };
  }

  /** Sube una foto de producto (data-URL JPEG ya comprimida) a Storage y
      devuelve su URL pública. Corrección de revisión (§4/§9, diseño v5):
      antes colapsaba "sin sesión" en el mismo `null` que un caller no podía
      distinguir de "bloqueado ahora mismo" — con RemoteMutationResult,
      "unavailable" (sin sesión) y "blocked" (gate cerrado, sincronización en
      curso) son casos DISTINTOS del caller, y ninguno de los dos permite
      mostrar éxito. El caller decide el fallback (guardar el base64 en el
      estado, modo local) SOLO para "unavailable" y "error" — así el estado
      solo lleva URLs y no ~30-80KB de base64 por foto en cada serialización
      cuando SÍ hay sesión y el gate está abierto. "blocked" y "stale-session"
      no llaman a onChange: ver ImagePickerField.tsx. */
  async uploadProductImage(dataUrl: string): Promise<RemoteMutationResult<string>> {
    if (!this.userMutationsAllowed) return { kind: "blocked" };
    if (!this.client || !this.user) return { kind: "unavailable" };
    const identity = this.captureSessionIdentity()!;
    const client = this.client;
    try {
      const blob = await (await fetch(dataUrl)).blob();
      if (this.sessionIdentityChanged(identity)) return { kind: "stale-session" };
      // `identity.userId`, no `this.user.id` releído aquí — la carpeta de
      // destino queda fijada a la sesión que INICIÓ la subida.
      const path = `${identity.userId}/${crypto.randomUUID()}.jpg`;
      const { error } = await client.storage
        .from("product-images")
        .upload(path, blob, { contentType: "image/jpeg" });
      if (this.sessionIdentityChanged(identity)) {
        // La subida pudo haber tenido éxito igualmente. Este intento de
        // limpieza es MEJOR ESFUERZO, nunca una garantía (corrección de
        // revisión, P1 §7): `client` sigue siendo el mismo objeto, pero para
        // cuando esto se ejecuta ya lleva la sesión de B — RLS normalmente
        // solo deja borrar la carpeta del usuario AUTENTICADO ahora mismo
        // (B), así que este remove() bajo la ruta de A probablemente
        // FALLARÁ y dejará un huérfano en Storage; nunca se afirma lo
        // contrario. `.catch()` explícito: es fire-and-forget (`void`), un
        // rechazo sin capturar aquí sería una unhandled rejection real.
        if (!error) {
          void client.storage.from("product-images").remove([path]).catch((cleanupError) => {
            console.warn("FoodOS: no se pudo limpiar la subida huérfana tras un cambio de sesión (mejor esfuerzo, esperable por RLS)", cleanupError);
          });
        }
        return { kind: "stale-session" };
      }
      if (error) return { kind: "error", error };
      const publicUrl = client.storage.from("product-images").getPublicUrl(path).data.publicUrl;
      return { kind: "ok", value: publicUrl };
    } catch (error) {
      // Corrección de revisión (P1, "las cinco escrituras directas
      // comprueban A→B al resolver pero no al rechazar"): sin esto, una
      // subida iniciada por A cuya promesa RECHAZA (en vez de resolver con
      // `{error}`) devolvía `kind:"error"` sin comprobar identidad — el
      // caller (ImagePickerField) entraba en su fallback y ejecutaba
      // `onChange(dataUrl)` sobre el formulario de B con un dataUrl que
      // nunca fue suyo. Misma comprobación que en el camino de éxito, ahora
      // también en el de rechazo.
      if (this.sessionIdentityChanged(identity)) return { kind: "stale-session" };
      return { kind: "error", error };
    }
  }

  /** Borra una foto de producto de Storage cuando ya no la referencia ningún
      item (comprobarlo antes con isImageUrlReferencedElsewhere). Limpieza de
      mejor esfuerzo: un fallo, un "unavailable" o un "blocked" no debe romper
      la mutación que la disparó (borrar/editar el item) — todos los
      callsites actuales son `void remote.deleteProductImage(...)` y así
      siguen siéndolo; RemoteMutationResult existe aquí solo para que un
      futuro caller que SÍ necesite saber el resultado pueda distinguirlo,
      sin cambiar el comportamiento fire-and-forget de hoy. Ignora URLs que no
      sean de nuestro bucket (fotos base64 legacy, o una URL externa pegada a
      mano) — ninguno de esos casos es "blocked" ni "error", son "ok" con
      valor vacío: no había nada que borrar, no es un fallo. */
  async deleteProductImage(url: string): Promise<RemoteMutationResult<void>> {
    if (!this.userMutationsAllowed) return { kind: "blocked" };
    if (!this.client || !this.user) return { kind: "unavailable" };
    const identity = this.captureSessionIdentity()!;
    const client = this.client;
    const marker = "/product-images/";
    const idx = url.indexOf(marker);
    if (idx === -1) return { kind: "ok", value: undefined };
    const path = url.slice(idx + marker.length);
    if (!path.startsWith(`${identity.userId}/`)) return { kind: "ok", value: undefined }; // defensivo: solo la carpeta propia de la sesión que llamó
    // Corrección de revisión (P1, "deleteProductImage() no captura una
    // excepción de storage.remove()"): sin try/catch, un rechazo real (no
    // el `{error}` habitual de supabase-js, sino una excepción de red/CDP)
    // se propagaba como promesa rechazada — como los dos callsites actuales
    // son `void remote.deleteProductImage(...)` (fire-and-forget), eso es
    // una unhandled rejection real, no solo teórica.
    try {
      const { error } = await client.storage.from("product-images").remove([path]);
      // El borrado ya se envió/aplicó bajo `identity.userId` (fijado antes
      // del await) — un cambio de sesión mientras tanto no puede haber
      // afectado a los archivos de OTRO usuario; esto solo decide qué le
      // reportamos al caller original, que además ya trata esta función
      // como mejor esfuerzo.
      if (this.sessionIdentityChanged(identity)) return { kind: "stale-session" };
      if (error) {
        console.warn("FoodOS: no se pudo borrar la imagen huérfana de Storage", error);
        return { kind: "error", error };
      }
      return { kind: "ok", value: undefined };
    } catch (error) {
      if (this.sessionIdentityChanged(identity)) return { kind: "stale-session" };
      console.warn("FoodOS: error borrando la imagen huérfana de Storage", error);
      return { kind: "error", error };
    }
  }

  /** Guarda un snapshot inmutable de cómo se calculó un objetivo nutricional y
      enlaza nutrition_goals de hoy con él (source_snapshot_id). Llamar SOLO
      desde eventos explícitos del usuario (guardar perfil, cambiar objetivo,
      recalcular manualmente) — nunca desde un render o el sync periódico, o
      generaría un snapshot por cada tecla. Todos los callsites actuales son
      `void remote.saveNutritionSnapshot(...)`: si falla, el perfil ya se
      guardó igualmente (viaja por mutate()/outbox, aparte) — perder la
      trazabilidad de un snapshot no debe bloquear al usuario.
      RemoteMutationResult (§4/§9, diseño v5) distingue "blocked" (gate
      cerrado) de "unavailable" (sin sesión) de "error" (falló de verdad) —
      ningún callsite actual consume el resultado hoy, pero el contrato
      queda listo para el que sí necesite reaccionar a un bloqueo. */
  async saveNutritionSnapshot(snapshot: NutritionCalculationSnapshot): Promise<RemoteMutationResult<void>> {
    if (!this.userMutationsAllowed) return { kind: "blocked" };
    if (!this.client || !this.user) return { kind: "unavailable" };
    const identity = this.captureSessionIdentity()!;
    const client = this.client;
    try {
      const { data, error } = await client
        .from("nutrition_calculation_snapshots")
        .insert({
          user_id: identity.userId,
          calculation_version: snapshot.calculationVersion,
          trigger_reason: snapshot.triggerReason,
          input_snapshot: snapshot.inputSnapshot,
          resting_energy: snapshot.restingEnergy,
          tdee: snapshot.tdee,
          calorie_target: snapshot.calorieTarget,
          macros: snapshot.macros,
          safety: snapshot.safety,
        })
        .select("id")
        .single();
      if (this.sessionIdentityChanged(identity)) return { kind: "stale-session" };
      if (error || !data) {
        console.warn("FoodOS: no se pudo guardar el snapshot nutricional", error);
        return { kind: "error", error };
      }

      const { error: linkError } = await client
        .from("nutrition_goals")
        .update({ source_snapshot_id: data.id, calculation_version: snapshot.calculationVersion })
        .eq("user_id", identity.userId)
        .eq("goal_date", today());
      if (this.sessionIdentityChanged(identity)) return { kind: "stale-session" };
      if (linkError) {
        console.warn("FoodOS: snapshot guardado pero no se pudo enlazar a nutrition_goals", linkError);
        return { kind: "error", error: linkError };
      }
      return { kind: "ok", value: undefined };
    } catch (err) {
      // Corrección de revisión (P1, "las cinco escrituras directas
      // comprueban A→B al resolver pero no al rechazar") — misma
      // comprobación que en los dos caminos de éxito de arriba, ahora
      // también cuando la promesa RECHAZA en vez de resolver con `{error}`.
      if (this.sessionIdentityChanged(identity)) return { kind: "stale-session" };
      console.warn("FoodOS: error guardando el snapshot nutricional", err);
      return { kind: "error", error: err };
    }
  }

  /**
   * PR A: variante consciente de error de getNutritionGoalsRange (abajo) —
   * trae TODAS las columnas de macros/mode/versión (ya existían en la
   * tabla, ver 20260729222903_nutrition_engine_snapshots.sql), saneadas
   * (sanitizeRemoteGoalRow), y distingue explícitamente "sin sesión" (no es
   * un error: ok:true, rows:[]) de un fallo real de red/consulta (ok:false).
   * Usada por useNutritionGoalsRangeState (NutritionView.tsx) para poder
   * mostrar loading/error en vez de traducir un fallo en 60 días
   * "unknown_target" — ver diseño §5/§6. Método NUEVO: no se toca
   * getNutritionGoalsRange ni sus 3 llamadas existentes (feature adaptativa
   * ya auditada), que siguen exactamente igual debajo. */
  async getNutritionGoalsRangeWithStatus(
    fromDateKey: string,
    toDateKey: string,
  ): Promise<{ ok: true; rows: Array<{ goalDate: string } & SanitizedRemoteGoalRow> } | { ok: false; error: string }> {
    if (!this.client || !this.user) return { ok: true, rows: [] }; // sin sesión no es un fallo, es "no aplica"
    try {
      const { data, error } = await this.client
        .from("nutrition_goals")
        .select("goal_date, kcal_target, protein_target_g, carbs_target_g, fat_target_g, mode, calculation_version")
        .eq("user_id", this.user.id)
        .gte("goal_date", fromDateKey)
        .lte("goal_date", toDateKey)
        .order("goal_date", { ascending: true });
      if (error) return { ok: false, error: errorMessage(error) };
      const rows = (data ?? [])
        .map((row) =>
          sanitizeRemoteGoalRow({
            goal_date: row.goal_date,
            kcal_target: row.kcal_target,
            protein_target_g: row.protein_target_g,
            carbs_target_g: row.carbs_target_g,
            fat_target_g: row.fat_target_g,
            mode: row.mode,
            calculation_version: row.calculation_version,
          }),
        )
        .filter((row): row is { goalDate: string } & SanitizedRemoteGoalRow => row !== null);
      return { ok: true, rows };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  }

  /**
   * SOLO LECTURA — identificadores de TODAS las filas del diario del servidor
   * dentro de una ventana, paginando hasta agotar el recuento exacto. La usa la
   * comparación v3.1/v4 para acreditar que el diario cargado (que pullState
   * limita a 500 filas) contiene la ventana entera. No toca el estado, la cola
   * de salida ni el almacenamiento. `exact:false` = no se pudieron recorrer
   * todas las filas; nunca se presenta como completo.
   */
  async getFoodLogWindowIds(
    fromDateKey: string,
    toDateKey: string,
  ): Promise<{ ok: true; ids: string[]; exact: boolean } | { ok: false; error: string }> {
    if (!this.client || !this.user) return { ok: false, error: "sin sesión" };
    const userId = this.user.id;
    const PAGE = 500;
    const MAX_PAGES = 40;
    const ids: string[] = [];
    try {
      for (let page = 0; page < MAX_PAGES; page++) {
        const { data, error, count } = await this.client
          .from("food_log")
          .select("id", { count: "exact" })
          .eq("user_id", userId)
          .gte("log_date", fromDateKey)
          .lte("log_date", toDateKey)
          .order("id", { ascending: true })
          .range(ids.length, ids.length + PAGE - 1);
        if (error) return { ok: false, error: errorMessage(error) };
        if (this.user?.id !== userId) return { ok: false, error: "la sesión cambió durante la lectura" };
        const rows = (data ?? []) as Array<{ id: string }>;
        ids.push(...rows.map((r) => String(r.id)));
        if (typeof count !== "number") return { ok: true, ids, exact: false };
        if (ids.length >= count) return { ok: true, ids, exact: new Set(ids).size === count };
        if (rows.length === 0) break;
      }
      return { ok: true, ids, exact: false };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  }

  /**
   * Objetivos calóricos históricos por fecha (nutrition_goals), para
   * construir el targetByDate real que necesita calcIntakeCoverage — ver
   * docs/NUTRITION_V3_DECISIONES.md §2.3. La tabla ya guarda una fila por
   * (user_id, goal_date) desde antes de v3 (upsert en pushState y en
   * fn_accept_nutrition_adjustment, nunca delete); lo que faltaba era leer
   * el rango en vez de solo la última fila. `fromDateKey`/`toDateKey`
   * inclusive, formato YYYY-MM-DD. No lanza: si falla, el caller debe tratar
   * el resultado vacío como "sin histórico disponible para esa ventana"
   * (calcIntakeCoverage ya excluye días sin dato, así que un array vacío es
   * un estado válido, no un error). Sin cambios de contrato (PR A): ahora es
   * un envoltorio fino sobre getNutritionGoalsRangeWithStatus que preserva
   * exactamente la forma/comportamiento anteriores para sus 3 llamadas ya
   * existentes. */
  async getNutritionGoalsRange(
    fromDateKey: string,
    toDateKey: string,
  ): Promise<Array<{ goalDate: string; kcalTarget: number }>> {
    const result = await this.getNutritionGoalsRangeWithStatus(fromDateKey, toDateKey);
    if (!result.ok) {
      console.warn("FoodOS: no se pudo leer el histórico de nutrition_goals", result.error);
      return [];
    }
    return result.rows.map((row) => ({ goalDate: row.goalDate, kcalTarget: row.kcal }));
  }

  /** Mapea una fila de nutrition_adjustment_proposals al tipo de la app. */
  private mapAdjustmentProposalRow(row: {
    id: string;
    current_target_kcal: number;
    proposed_target_kcal: number;
    delta_kcal: number;
    reason: string;
    status: AdjustmentProposal["status"];
    created_at: string;
    resolved_at: string | null;
    evidence?: AdjustmentProposalEvidence | null;
  }): AdjustmentProposal {
    return {
      id: row.id,
      currentTargetKcal: row.current_target_kcal,
      proposedTargetKcal: row.proposed_target_kcal,
      deltaKcal: row.delta_kcal,
      reason: row.reason,
      status: row.status,
      createdAt: row.created_at,
      resolvedAt: row.resolved_at,
      evidence: row.evidence ?? undefined,
    };
  }

  /** Crea el snapshot de una revisión adaptativa (trigger_reason:
      'adaptive_review') y, solo si la decisión dice que procede, la propuesta
      de ajuste enlazada a él — con toda la evidencia numérica que la sustenta
      (cobertura, tendencia, TDEE, confianza...), nunca vacía (ver N13).
      Llamar SOLO desde el botón explícito "Generar propuesta" — nunca
      automáticamente desde un render o temporizador. Devuelve la propuesta
      creada (o null si no procedía o falló). */
  /** Corrección de revisión (§4/§9, diseño v5): antes devolvía
      `AdjustmentProposal | null`, donde `null` mezclaba tres causas muy
      distintas — sin sesión, la revisión concluyó que no procede proponer
      nada (`!decision.shouldPropose`, un resultado VÁLIDO, no un fallo), y
      un fallo real de Supabase. Con RemoteMutationResult, "unavailable" y
      "blocked" quedan aparte de "error"; `!decision.shouldPropose` sigue
      siendo `{kind:"ok", value:null}` — sigue siendo éxito (la revisión se
      guardó y concluyó que no hace falta ajuste), simplemente sin propuesta
      que mostrar — el caller (NutritionView) ya trataba ese `null` como "no
      hay nada que mostrar todavía" sin toast de error específico, y ese
      comportamiento se conserva íntegro. */
  async createAdjustmentReview(params: {
    snapshot: NutritionCalculationSnapshot;
    decision: AdjustmentDecision;
    evidence: AdjustmentProposalEvidence;
  }): Promise<RemoteMutationResult<AdjustmentProposal | null>> {
    if (!this.userMutationsAllowed) return { kind: "blocked" };
    if (!this.client || !this.user) return { kind: "unavailable" };
    const identity = this.captureSessionIdentity()!;
    const client = this.client;
    try {
      const { snapshot, decision, evidence } = params;
      const { data: snapshotRow, error: snapshotError } = await client
        .from("nutrition_calculation_snapshots")
        .insert({
          user_id: identity.userId,
          calculation_version: snapshot.calculationVersion,
          trigger_reason: snapshot.triggerReason,
          input_snapshot: snapshot.inputSnapshot,
          resting_energy: snapshot.restingEnergy,
          tdee: snapshot.tdee,
          calorie_target: snapshot.calorieTarget,
          macros: snapshot.macros,
          safety: snapshot.safety,
        })
        .select("id")
        .single();
      // Corrección de revisión (P1): comprobar identidad AQUÍ, antes de
      // seguir — una propuesta creada para A nunca debe terminar
      // instalándose en el estado local de B (ver el caller en
      // NutritionView.tsx, que solo hace mutate() si kind==="ok").
      if (this.sessionIdentityChanged(identity)) return { kind: "stale-session" };
      if (snapshotError || !snapshotRow) {
        console.warn("FoodOS: no se pudo guardar el snapshot de revisión adaptativa", snapshotError);
        return { kind: "error", error: snapshotError };
      }

      if (!decision.shouldPropose) return { kind: "ok", value: null };

      const { data: proposalRow, error: proposalError } = await client
        .from("nutrition_adjustment_proposals")
        .insert({
          user_id: identity.userId,
          snapshot_id: snapshotRow.id,
          current_target_kcal: decision.proposedTargetKcal - decision.deltaKcal,
          proposed_target_kcal: decision.proposedTargetKcal,
          delta_kcal: decision.deltaKcal,
          reason: decision.reason,
          evidence,
        })
        .select("id, current_target_kcal, proposed_target_kcal, delta_kcal, reason, status, created_at, resolved_at, evidence")
        .single();
      if (this.sessionIdentityChanged(identity)) return { kind: "stale-session" };
      if (proposalError || !proposalRow) {
        console.warn("FoodOS: no se pudo guardar la propuesta de ajuste", proposalError);
        return { kind: "error", error: proposalError };
      }

      return { kind: "ok", value: this.mapAdjustmentProposalRow(proposalRow) };
    } catch (err) {
      // Corrección de revisión (P1, "las cinco escrituras directas
      // comprueban A→B al resolver pero no al rechazar") — misma
      // comprobación que en los dos caminos de éxito de arriba.
      if (this.sessionIdentityChanged(identity)) return { kind: "stale-session" };
      console.warn("FoodOS: error creando la revisión adaptativa", err);
      return { kind: "error", error: err };
    }
  }

  // ── Nutrition V4 (QA) ─────────────────────────────────────────────────
  // Todo pasa por RPC: las tablas V4 son de solo lectura para el cliente.

  /** Estado V4 de la cuenta. `enabled:false` también si el servidor aún no tiene la migración V4. */
  async readNutritionV4State(): Promise<NutritionV4ServerState> {
    if (!NUTRITION_V4_QA || !this.client || !this.user) return { enabled: false };
    const { data, error } = await this.client.rpc("fn_nutrition_v4_state");
    if (error) {
      if (error.code === "PGRST202") return { enabled: false };
      throw new Error(`Nutrition V4: ${error.message}`);
    }
    return data as NutritionV4ServerState;
  }

  private async nutritionV4Rpc(name: string, args: Record<string, unknown>): Promise<NutritionV4RpcResult> {
    if (!this.userMutationsAllowed) return { kind: "error", message: "Cuenta sincronizándose todavía — inténtalo de nuevo en unos segundos." };
    if (!this.client || !this.user) return { kind: "error", message: "Sin conexión con el servidor." };
    const identity = this.captureSessionIdentity()!;
    try {
      const { data, error } = await this.client.rpc(name, args);
      if (this.sessionIdentityChanged(identity)) return { kind: "stale-session" };
      if (error) return { kind: "error", message: error.message };
      return { kind: "answered", data: data as NutritionV4Answer };
    } catch (err) {
      if (this.sessionIdentityChanged(identity)) return { kind: "stale-session" };
      return { kind: "error", message: err instanceof Error ? err.message : "Error de red desconocido." };
    }
  }

  proposeNutritionV4(p: {
    basisToken: string; revision: number; deltaKcal: number; currentWeeklyKcal: number; proposedWeeklyKcal: number;
    days: unknown; evidence: unknown;
    /** Diario y pesajes con los que se calculó (ver v4EvidenceRows): el servidor los compara con lo guardado. */
    referenceDateKey: string; food: unknown; weights: unknown;
  }): Promise<NutritionV4RpcResult> {
    return this.nutritionV4Rpc("fn_nutrition_v4_propose", {
      p_basis_token: p.basisToken, p_base_revision: p.revision, p_delta_kcal: p.deltaKcal,
      p_current_weekly_kcal: p.currentWeeklyKcal, p_proposed_weekly_kcal: p.proposedWeeklyKcal,
      p_days: p.days, p_evidence: p.evidence,
      p_reference: p.referenceDateKey, p_food: p.food, p_weights: p.weights,
    });
  }

  /** Idempotente: repetirla tras una respuesta perdida devuelve el mismo resultado sin aplicar dos veces. */
  resolveNutritionV4(proposalId: string, accept: boolean, goalDate: string): Promise<NutritionV4RpcResult> {
    return this.nutritionV4Rpc("fn_nutrition_v4_resolve", { p_proposal_id: proposalId, p_accept: accept, p_goal_date: goalDate });
  }

  /**
   * Acepta o rechaza una propuesta de ajuste pendiente a través de
   * fn_accept_nutrition_adjustment (RPC transaccional — ver
   * supabase/migrations/20260819_nutrition_adjustment_accept_rpc.sql).
   * A diferencia de la versión anterior (update directo + mutación local por
   * separado), aquí resolver la propuesta, guardar el snapshot final, aplicar
   * el offset al perfil y actualizar el objetivo vigente ocurren en una sola
   * transacción — y el resultado SIEMPRE indica si de verdad se aplicó.
   * El caller (UI) NO debe tocar ningún estado local salvo que ok sea true:
   * un error de Supabase aquí no lanza necesariamente una excepción (llega
   * como el campo `error` de la respuesta), así que ignorarlo dejaría a la UI
   * mostrando "aplicado" sin que el servidor hiciera nada (ver N3).
   */
  async acceptAdjustmentProposal(params: {
    proposalId: string;
    accepted: boolean;
    goalDate: string;
    /** Obligatorios solo cuando accepted es true — el RPC los ignora al rechazar. */
    newOffsetKcal?: number | null;
    kcalTarget?: number | null;
    proteinG?: number | null;
    carbsG?: number | null;
    fatG?: number | null;
    mode?: GoalMode | null;
    finalSnapshot?: NutritionCalculationSnapshot | null;
  }): Promise<AcceptAdjustmentResult> {
    // Corrección de revisión (§4/§9, diseño v5): AcceptAdjustmentResult ya
    // distinguía éxito de fallo (a diferencia de las otras 4 escrituras
    // directas) — lo único que faltaba era el gate. Se reutiliza el MISMO
    // campo `error` ya existente (nunca se introduce un segundo contrato en
    // paralelo): el caller ya hace `if (!result.ok) showToast(...)` para
    // cualquier fallo, así que "bloqueado por sincronización en curso" cae
    // en el mismo camino ya probado, sin tocar ningún callsite.
    if (!this.userMutationsAllowed) {
      return { ok: false, error: "Cuenta sincronizándose todavía — inténtalo de nuevo en unos segundos." };
    }
    if (!this.client || !this.user) {
      return { ok: false, error: "Sin conexión con el servidor — no se pudo aplicar el cambio." };
    }
    const identity = this.captureSessionIdentity()!;
    try {
      const s = params.finalSnapshot;
      const { data, error } = await this.client.rpc("fn_accept_nutrition_adjustment", {
        p_proposal_id: params.proposalId,
        p_accepted: params.accepted,
        p_new_offset_kcal: params.accepted ? params.newOffsetKcal ?? null : null,
        p_goal_date: params.goalDate,
        p_kcal_target: params.accepted ? params.kcalTarget ?? null : null,
        p_protein_g: params.accepted ? params.proteinG ?? null : null,
        p_carbs_g: params.accepted ? params.carbsG ?? null : null,
        p_fat_g: params.accepted ? params.fatG ?? null : null,
        p_mode: params.accepted ? params.mode ?? null : null,
        p_snapshot: params.accepted && s
          ? {
              calculation_version: s.calculationVersion,
              input_snapshot: s.inputSnapshot,
              resting_energy: s.restingEnergy,
              tdee: s.tdee,
              calorie_target: s.calorieTarget,
              macros: s.macros,
              safety: s.safety,
            }
          : null,
      });
      // Corrección de revisión (P1): la sesión pudo cambiar de A a B
      // mientras el RPC estaba en vuelo — un `acceptAdjustmentProposal`
      // iniciado por A no puede hacer que el caller (NutritionView.tsx)
      // ejecute mutate() sobre el estado de B. `staleSession:true` es
      // explícito para que el caller pueda ignorarlo en silencio, distinto
      // de un fallo real que sí merece un aviso.
      if (this.sessionIdentityChanged(identity)) {
        return { ok: false, error: "La sesión cambió mientras se procesaba esta acción.", staleSession: true };
      }
      if (error) {
        console.warn("FoodOS: fn_accept_nutrition_adjustment devolvió un error", error);
        return { ok: false, error: error.message };
      }
      const row = data as { ok: boolean; status: "accepted" | "rejected"; new_offset_kcal: number | null };
      if (!row?.ok) {
        return { ok: false, error: "El servidor no confirmó el cambio." };
      }
      return { ok: true, status: row.status, newOffsetKcal: row.new_offset_kcal };
    } catch (err) {
      // Corrección de revisión (P1, "las cinco escrituras directas
      // comprueban A→B al resolver pero no al rechazar") — misma
      // comprobación que en el camino de éxito de arriba.
      if (this.sessionIdentityChanged(identity)) {
        return { ok: false, error: "La sesión cambió mientras se procesaba esta acción.", staleSession: true };
      }
      console.warn("FoodOS: error de red respondiendo a la propuesta de ajuste", err);
      return { ok: false, error: err instanceof Error ? err.message : "Error de red desconocido." };
    }
  }

  /** Igual que onPushError, pero para el caso peor: ni siquiera se pudo
      escribir la copia LOCAL durable del agua pendiente — más grave que un
      fallo de red: ni siquiera queda una copia en este dispositivo que
      reintentar tras una recarga. Ver SyncStatus "unsynced" en state.tsx
      (corrección de revisión, P1: antes un fallo de writeWaterPending() se
      ignoraba en silencio). Se llama en CADA intento de persistencia, con
      `ok` indicando éxito o fallo — corrección de revisión (P1, cuarta
      ronda): antes solo se llamaba en el fallo, así que el flag de la UI
      (hadUnsyncedWaterWrite en state.tsx) nunca tenía una señal explícita
      de "esta fuente concreta ya se recuperó" — dependía de que otra
      escritura CUALQUIERA (incluida la del envelope genérico, una fuente
      totalmente distinta) lo limpiara por error. Llamar siempre, con el
      resultado real, permite que cada fuente se limpie solo a sí misma. */
  onUnsyncedWrite: ((ok: boolean) => void) | null = null;

  /** Persiste el conjunto ACTUAL de objetivos de agua sin confirmar de
      `userId` — se llama tras cualquier cambio de waterPending (añadir,
      reconciliar, borrar) para que sobreviva a una recarga (ver el
      comentario grande sobre waterPending más arriba). Notifica
      onUnsyncedWrite() con el resultado — la operación sigue intentándose
      en mejor esfuerzo si falla (mismo criterio que mutate() en
      state.tsx), pero nunca puede darse por "durable" mientras la copia
      local no exista de verdad. */
  private persistWaterPending(userId: string): outbox.WriteResult {
    const snapshot: Record<string, number> = {};
    for (const op of this.waterPending.values()) {
      if (op.userId === userId) snapshot[op.date] = op.targetMl;
    }
    const result = outbox.writeWaterPending(userId, snapshot);
    this.onUnsyncedWrite?.(result.ok);
    return result;
  }

  /** Fija el objetivo ABSOLUTO de agua de `date` a `targetMl` — cola
      durable, con reintento, integrada en el estado de sincronización
      global (ver hasPendingWater/pushIsFullyIdle): un fallo aquí mantiene
      el badge en "syncing"/"error" igual que un fallo del snapshot
      genérico — nunca puede quedar escondido detrás de un "saved" solo
      porque el resto sí confirmó.
      Corrección de revisión (P0): recibe el OBJETIVO absoluto, no un
      delta — ver el comentario grande sobre waterPending para el porqué
      (permite reconciliar de forma segura tras un fallo ambiguo, sin
      reenviar el mismo delta a ciegas). Deliberadamente NO se mete en la
      outbox del snapshot genérico (mutationId/compare-and-delete) — es una
      operación atómica independiente, con su propia cola y su propio
      reintento. Toda mutación de waterLog (addWater, "borrar hoy",
      deshacer, datos demo) debe pasar por aquí — nunca por mutate()
      genérico, porque pushState() excluye water_log a propósito (ver el
      comentario en pushState). */
  setWaterTargetDurable(date: string, targetMl: number): void {
    if (!this.ready || !this.user) return; // sin sesión: el valor ya se aplicó en local de forma optimista
    // Corrección de revisión (P2): la misma validación que se aplica al
    // leer localStorage (fecha de calendario real, entero finito no
    // negativo dentro de un límite plausible) se aplica también a esta
    // entrada PÚBLICA — nunca debe llegar un NaN/Infinity/decimal/fecha
    // imposible hasta encolarse y, eventualmente, el upsert. Se descarta
    // con un aviso en vez de intentar "arreglar" el valor a ciegas (p.ej.
    // redondeando) — un valor inválido aquí es indicio de un bug en quien
    // llama, no algo que debamos disimular.
    if (!outbox.isValidCalendarDateKey(date) || !outbox.isValidWaterTarget(targetMl)) {
      console.warn("FoodOS: setWaterTargetDurable() recibió una fecha/objetivo inválido — se ignora, no se encola", { date, targetMl });
      return;
    }
    const userId = this.user.id;
    const existing = this.waterPending.get(date);
    if (existing) existing.targetMl = targetMl; // la intención más reciente para esta fecha siempre gana
    else this.waterPending.set(date, { userId, epoch: this.sessionEpoch, date, targetMl });
    this.persistWaterPending(userId);
    this.notifyStatus("syncing");
    void this.processWaterQueue();
  }

  /** ¿Hay agua sin confirmar para `userId` — en memoria (en vuelo o
      esperando reintento) O persistida en disco (justo tras una recarga,
      antes de resumePendingWaterFor())? Corrección de revisión (P1): a
      diferencia de hasPendingWater() (que consulta implícitamente
      this.user, la sesión VIGENTE), esta consulta explícitamente por
      userId — imprescindible para que flushPendingOrTimeout(userId) /
      waitForMutationConfirmed(userId, ...) comprueben exactamente ESE
      usuario y nunca, por accidente, el que esté activo en este momento
      en `remote` (que podría ya ser otro). */
  hasPendingWaterFor(userId: string): boolean {
    for (const op of this.waterPending.values()) {
      if (op.userId === userId) return true;
    }
    return Object.keys(outbox.readWaterPending(userId)).length > 0;
  }

  /** Objetivo local todavía sin confirmar para `userId`+`date`, o null si
      no hay ninguno — usado por el patch de Realtime de water_log en
      state.tsx (corrección de revisión, P1) para NUNCA pisar
      temporalmente un objetivo local más nuevo con un evento remoto de una
      escritura anterior: si hay un pending para esa fecha, el evento se
      ignora hasta que el upsert absoluto lo confirme y lo borre. */
  pendingWaterTargetFor(userId: string, date: string): number | null {
    for (const op of this.waterPending.values()) {
      if (op.userId === userId && op.date === date) return op.targetMl;
    }
    const persisted = outbox.readWaterPending(userId);
    return date in persisted ? persisted[date] : null;
  }

  /** Recupera, al iniciar/reanudar una sesión, los objetivos de agua que
      quedaran persistidos de un intento anterior (recarga, cierre de
      pestaña) que la instancia en memoria nunca llegó a confirmar —
      corrección de revisión (P0): antes esta cola vivía solo en memoria y
      una recarga la perdía sin dejar rastro, aunque la outbox del snapshot
      genérico sí sobreviviera. Solo actúa si `userId` coincide con la
      sesión vigente — nombre explícito (P1) para dejar claro que el
      parámetro manda, nunca this.user implícitamente. */
  resumePendingWaterFor(userId: string): void {
    if (this.user?.id !== userId) return;
    const persisted = outbox.readWaterPending(userId);
    const dates = Object.keys(persisted);
    if (dates.length === 0) return;
    for (const date of dates) {
      if (!this.waterPending.has(date)) {
        this.waterPending.set(date, { userId, epoch: this.sessionEpoch, date, targetMl: persisted[date] });
      }
    }
    this.notifyStatus("syncing");
    void this.processWaterQueue();
  }

  /** `activeWaterWorker` con token identificado — mismo patrón que
      `activePush` (ver su comentario grande): solo el código que ve
      `activeWaterWorker?.token === token` puede tocar
      waterPending/waterHasError/waterRetryTimer o emitir "error"/"saved".
      resetSessionState() limpia `activeWaterWorker` SÍNCRONAMENTE al
      cambiar de sesión, así que el worker de la sesión nueva nunca tiene
      que esperar al `finally` del worker de la sesión vieja para poder
      arrancar el suyo — y el `finally` del worker viejo, si termina tarde,
      no puede pisar la exclusión mutua del nuevo (corrección de revisión,
      P0, cuarta ronda — ver el comentario junto a `activeWaterWorker`). */
  private async processWaterQueue(): Promise<void> {
    if (this.activeWaterWorker) return;
    const token = crypto.randomUUID();
    this.activeWaterWorker = { token };
    const stillOwnsWorker = () => this.activeWaterWorker?.token === token;
    // Si esta pasada termina por un fallo (catch más abajo), ya se programó
    // un pushRetryTimer con PUSH_RETRY_MS de espera — el `finally` NO debe
    // relanzar la cola de inmediato en ese caso, o el retry con temporizador
    // quedaría anulado por un reintento inmediato en bucle apretado.
    let scheduledRetry = false;
    try {
      for (const [date, op] of [...this.waterPending.entries()]) {
        // Comprobación INMEDIATA antes del await — corrección de revisión
        // (P0, severidad alta): la versión anterior hacía un select()
        // filtrado por op.userId y LUEGO llamaba a fn_water_increment(),
        // que usa auth.uid() internamente (no recibe userId) — si la
        // sesión cambiaba de A a B mientras el select estaba en vuelo, la
        // RPC se ejecutaba igualmente, pero bajo auth.uid()=B, aplicando
        // el delta de A a la cuenta de B. La comprobación de epoch solo
        // llegaba DESPUÉS de la RPC — demasiado tarde. (No hace falta
        // comprobar stillOwnsWorker() aquí: acabamos de establecer el
        // token síncronamente arriba, sin ningún await de por medio
        // todavía, así que sigue siendo el nuestro con toda seguridad.)
        if (op.epoch !== this.sessionEpoch || this.user?.id !== op.userId) { this.waterPending.delete(date); continue; }
        const targetAtStart = op.targetMl;
        try {
          // Corrección de revisión (P0, dos hallazgos): sustituye el
          // "select + fn_water_increment(delta)" por un UPSERT ABSOLUTO
          // e idempotente (la tabla ya tiene primary key (user_id,
          // log_date) — ver supabase/schema.sql). Dos motivos:
          // 1. Atomicidad del objetivo: leer el remoto y sumar un delta
          //    calculado en el cliente NO garantiza que el resultado final
          //    sea el objetivo pedido si OTRO dispositivo cambió el valor
          //    entre la lectura y el envío (ventana de carrera real, no
          //    solo un fallo ambiguo). Un upsert con `ml: targetAtStart`
          //    fija el valor exacto sin importar qué hubiera antes —
          //    repetirlo tras cualquier fallo (ambiguo o no) es un no-op
          //    idempotente que SIEMPRE converge al objetivo.
          // 2. Seguridad entre sesiones: el upsert lleva `user_id` EXPLÍCITO
          //    (op.userId, capturado al programarse — nunca this.user) y la
          //    policy `water_log_own` exige `user_id = auth.uid()` tanto
          //    para leer como para escribir (`with check`). Si la sesión ya
          //    cambió a B en el momento en que esta petición sale
          //    (auth.uid() = B) pero seguimos pidiendo escribir
          //    user_id=A, RLS RECHAZA la escritura — nunca se aplica ni
          //    como agua de A ni, mucho menos, como agua de B. A
          //    diferencia de la RPC anterior (que usaba auth.uid()
          //    internamente e ignoraba el userId que le pasábamos), este
          //    cruce queda estructuralmente cerrado por la base de datos,
          //    no solo por una comprobación de epoch en el cliente (que
          //    sigue existiendo como primera línea de defensa, ver arriba
          //    y abajo, pero ya no es la ÚNICA). Nota: esta garantía
          //    depende de la policy RLS real de Supabase — los tests de
          //    este archivo usan un cliente falso y comprueban el
          //    CONTRATO del lado del cliente (el payload lleva siempre el
          //    userId capturado, nunca ambient this.user), no la policy en
          //    sí, que no se ha ejecutado contra una base Postgres real.
          const { error: upsertError } = await this.client!
            .from("water_log")
            .upsert(
              { user_id: op.userId, log_date: op.date, ml: targetAtStart, updated_at: new Date().toISOString() },
              { onConflict: "user_id,log_date" },
            );
          if (upsertError) throw upsertError;
          // Comprobación de propiedad DESPUÉS del await — corrección de
          // revisión (P0, cuarta ronda): sin `stillOwnsWorker()`, un
          // worker de una sesión ya terminada podía seguir tocando
          // waterPending/waterHasError aunque otro worker (de una sesión
          // nueva) ya fuera el dueño legítimo de esas banderas.
          if (!stillOwnsWorker() || op.epoch !== this.sessionEpoch || this.user?.id !== op.userId) return;
          if (op.targetMl === targetAtStart) {
            // Nadie pidió un objetivo más nuevo para esta fecha mientras
            // esperábamos — el upsert remoto confirmó. Pero la operación
            // NO se da por completamente terminada hasta que la cola
            // DURABLE (en disco) también refleje la eliminación —
            // corrección de revisión (P0, cuarta ronda): si
            // persistWaterPending() (el removeItem/setItem de disco)
            // falla, NO se borra del mapa en memoria — se hace rollback y
            // se relanza como un fallo más (mismo camino de reintento:
            // reenviar el MISMO upsert, ya confirmado en remoto, es un
            // no-op idempotente). Sin esto, un objetivo antiguo podía
            // quedar persistido indefinidamente en disco mientras remoto
            // ya tenía el nuevo — y resumePendingWaterFor() lo habría
            // reenviado tras una recarga, REVIRTIENDO el agua remota al
            // valor antiguo.
            this.waterPending.delete(date);
            const persisted = this.persistWaterPending(op.userId);
            if (!persisted.ok) {
              this.waterPending.set(date, op);
              throw new Error("no se pudo actualizar la cola durable de agua tras confirmar en remoto");
            }
          } // si no, se deja pendiente: la próxima vuelta de la cola lo recogerá con el objetivo más reciente.
          this.waterHasError = false;
        } catch (error) {
          if (!stillOwnsWorker() || op.epoch !== this.sessionEpoch || this.user?.id !== op.userId) return;
          console.warn("FoodOS: el upsert de agua falló — se reintentará con el MISMO objetivo absoluto (idempotente, nunca duplica ni se desvía)", error);
          this.waterHasError = true;
          this.notifyStatus("error");
          scheduledRetry = true;
          this.waterRetryTimer = setTimeout(() => {
            this.waterRetryTimer = null;
            void this.processWaterQueue();
          }, PUSH_RETRY_MS);
          return; // no sigue con el resto de la cola hasta resolver este reintento
        }
      }
    } finally {
      // OJO: capturar la propiedad en una variable ANTES de limpiar
      // `activeWaterWorker` — si se comprobara `stillOwnsWorker()` DESPUÉS
      // de ponerlo a null, siempre daría false (bug descartado en
      // revisión propia antes de comitear: habría dejado esta rama muerta
      // incluso para el worker legítimo).
      const wasOwner = stillOwnsWorker();
      if (wasOwner) this.activeWaterWorker = null; // solo si sigue siendo NUESTRO turno
      if (!wasOwner) {
        // Perdimos la propiedad mientras tanto (una sesión nueva ya tiene
        // su propio worker) — no tocar cola/retry/badge ajenos.
      } else if (!scheduledRetry && this.waterPending.size > 0) {
        // Quedó algo pendiente sin que fuera por un fallo (p.ej. un objetivo
        // más nuevo llegó durante el envío del anterior) — se retoma de
        // inmediato, sin esperar el plazo de reintento.
        void this.processWaterQueue();
      } else if (!scheduledRetry && !this.waterHasError && this.pushIsFullyIdle()) {
        this.notifyStatus("saved");
      }
    }
  }

  /**
   * Suscripción Realtime con dos niveles de respuesta:
   * - onPatch: cambio puntual en water_log o weight_log → aplica el dato del payload
   *   directamente en estado, sin re-fetch. Latencia ≈ solo el WebSocket (~50-200ms).
   * - onRefresh: resto de tablas → re-fetch completo con debounce breve.
   *
   * Corrección de revisión (diseño v5 §Realtime — error de producción "cannot
   * add `postgres_changes` callbacks... after `subscribe()`"): el topic del
   * canal ANTES era fijo por usuario (`foodos-${userId}`). @supabase/realtime-js
   * dedupe por topic EXACTO en RealtimeClient.channel() — el mensaje solo
   * puede lanzarse si `client.channel(topic).on(...)` se invoca sobre un
   * canal que YA está "joined" o "joining" para ese mismo topic (ver la
   * comprobación exacta en RealtimeChannel.on() antes de lanzar). Esto
   * demuestra que, en algún momento, se intentó configurar dos veces el
   * mismo topic mientras el canal anterior seguía unido/uniéndose.
   *
   * Lo que NO está confirmado (fase de diagnóstico, ronda 1 — no se
   * reprodujo el incidente original): qué camino concreto de producción
   * omitió el cleanup de la generación anterior, o lo invocó sin que
   * llegara a ejecutarse antes de la segunda configuración.
   * `unsubscribe()`/`Channel.leave()` transiciona el estado a "leaving" de
   * forma SÍNCRONA en cuanto se llama (@supabase/phoenix, `channel.leave()`),
   * no al recibir el ACK del servidor — así que un cleanup fire-and-forget
   * que SÍ llega a invocarse antes de la reconstrucción ya deja de estar
   * "joined"/"joining" al instante, y por sí solo no explicaría el fallo.
   * El disparador real (qué reconstruyó el canal sin que el cleanup anterior
   * se hubiera invocado en absoluto) queda sin confirmar.
   *
   * La corrección de abajo es defensiva y no depende de identificar ese
   * origen exacto: cada llamada tiene su propia GENERACIÓN, con un topic que
   * la incluye — dos generaciones nunca pueden colisionar por nombre, haya o
   * no una reconstrucción sin cleanup previo, y sin importar cuánto tarde (o
   * si falla) el desmontaje de la anterior. Cada callback
   * (`onRefresh`/`onPatch`/`onStatus`) comprueba `isCurrent()` antes de tocar
   * nada — una respuesta tardía de una generación ya invalidada (canal
   * zombi que el SDK no garantiza retirar físicamente si su `unsubscribe()`
   * no dio "ok" — ver el cleanup más abajo) queda inerte.
   */
  subscribeRealtime(
    onRefresh: () => void,
    onPatch: (table: string, newRow: Record<string, unknown>) => void,
    onStatus?: (connected: boolean) => void,
  ): () => Promise<void> {
    if (!this.client || !this.user) return () => Promise.resolve();
    const client = this.client;
    const userId = this.user.id;
    const epoch = this.sessionEpoch;

    const generation = ++this.realtimeGeneration;
    const previousTeardown = this.realtimePendingTeardown;
    const isCurrent = () => this.realtimeGeneration === generation;
    const topic = `foodos-${userId}-${epoch}-${generation}`;

    const patch = (table: string) =>
      (payload: { new: Record<string, unknown> }) => {
        if (!isCurrent()) return;
        if (payload.new && Object.keys(payload.new).length > 0) {
          onPatch(table, payload.new);
        } else {
          onRefresh();
        }
      };
    const refresh = () => { if (isCurrent()) onRefresh(); };

    let channel: RealtimeChannel | null = null;
    let teardownPromise: Promise<void> | null = null;

    // No se crea nada todavía — solo se PROGRAMA la creación, encadenada
    // detrás del desmontaje anterior (serializado cuando es posible, nunca
    // bloqueante). Si el cleanup de ESTA MISMA generación se invoca antes de
    // que este .then() llegue a ejecutarse, isCurrent() ya será false y el
    // canal nunca llega a crearse (ver el test "cleanup antes de que ready
    // pueda crear").
    const ready = previousTeardown
      .catch(() => undefined) // un fallo del desmontaje anterior nunca debe impedir que esta generación se intente
      .then(() => {
        if (!isCurrent()) return;
        channel = client
          .channel(topic)
          .on("postgres_changes", { event: "*", schema: "public", table: "inventory_items",  filter: `owner_id=eq.${userId}` }, refresh)
          .on("postgres_changes", { event: "*", schema: "public", table: "gastos",           filter: `user_id=eq.${userId}` }, refresh)
          .on("postgres_changes", { event: "*", schema: "public", table: "shopping_items",   filter: `user_id=eq.${userId}` }, refresh)
          .on("postgres_changes", { event: "*", schema: "public", table: "food_log",         filter: `user_id=eq.${userId}` }, refresh)
          .on("postgres_changes", { event: "*", schema: "public", table: "user_profiles",    filter: `user_id=eq.${userId}` }, refresh)
          .on("postgres_changes", { event: "*", schema: "public", table: "nutrition_goals",  filter: `user_id=eq.${userId}` }, refresh)
          .on("postgres_changes", { event: "*", schema: "public", table: "ingresos_fuentes", filter: `user_id=eq.${userId}` }, refresh)
          .on("postgres_changes", { event: "*", schema: "public", table: "water_log",        filter: `user_id=eq.${userId}` }, patch("water_log"))
          .on("postgres_changes", { event: "*", schema: "public", table: "weight_log",       filter: `user_id=eq.${userId}` }, patch("weight_log"))
          .subscribe((status) => {
            // realtimeConnected ya se puso a false al empezar la transición
            // de sesión en state.tsx, ANTES de llegar aquí — si esta
            // generación nunca llega a SUBSCRIBED (incluida esta rama, que
            // nunca se ejecuta si el catch de abajo se dispara antes),
            // simplemente se queda en ese false, nunca hace falta repetirlo.
            if (!isCurrent()) return;
            onStatus?.(status === "SUBSCRIBED");
          });
      })
      .catch((error) => {
        // Si la creación misma fallara (client.channel()/.on() lanzando),
        // esta promesa `ready` debe quedar SIEMPRE resuelta — si el cleanup
        // nunca llegara a invocarse (p. ej. la pestaña se cierra con esta
        // suscripción todavía "viva"), un `ready` rechazado sin ningún
        // .catch() enganchado sería una unhandled rejection real.
        console.warn(`FoodOS: fallo creando el canal Realtime (generación ${generation})`, error);
      });

    const cleanup = (): Promise<void> => {
      if (teardownPromise) return teardownPromise; // idempotente: la primera llamada ya deja todo en marcha

      // Invalida esta generación SOLO si nadie más lo ha hecho ya — una
      // generación más nueva no debe poder ser invalidada por el cleanup
      // tardío de una más vieja (comparación exacta antes de tocar el
      // contador compartido).
      if (this.realtimeGeneration === generation) {
        this.realtimeGeneration++;
      }

      teardownPromise = ready
        .then(async () => {
          if (!channel) return; // nunca llegó a crearse (cleanup adelantado, o la creación falló)
          const result = await client.removeChannel(channel);
          if (result !== "ok") {
            // El SDK no garantiza retirar el canal de su colección interna
            // si esto no da "ok" — puede quedar zombi. isCurrent() en cada
            // callback es lo que lo hace inofensivo, no esto.
            console.warn(`FoodOS: removeChannel() de la generación ${generation} devolvió "${result}", no "ok"`, { topic });
          }
        })
        .catch((error) => {
          console.warn(`FoodOS: removeChannel() de la generación ${generation} rechazó`, error);
        });

      this.realtimePendingTeardown = teardownPromise; // registrado SÍNCRONAMENTE, antes de que setupRealtime() cree la siguiente generación
      return teardownPromise;
    };

    return cleanup;
  }

  // Crea (si faltan) perfil, almacenes base y lista de compra, y cachea ids.
  // `signal` (diseño v5 de hidratación): esta versión de postgrest-js no
  // expone `.abortSignal()` encadenable (ver el comentario grande sobre
  // `checkAlive()` en pushState() más abajo — misma limitación exacta) así
  // que ninguna petición YA en vuelo se cancela a nivel de red; lo que sí se
  // gana es no encadenar MÁS pasos tras saber que el intento ya quedó
  // obsoleto. Cada paso de aquí (upsert de perfil, creación de almacenes) es
  // idempotente — repetirlo en un intento posterior no duplica nada, así
  // que un corte a medias nunca deja resultados incorrectos, solo trabajo de
  // red potencialmente redundante.
  async ensureBaseRows(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    const client = this.client!;
    const userId = this.user!.id;

    // B2 (revisión externa, 2026-08-22): sin comprobar el error aquí, un
    // fallo creando la fila base del perfil (RLS, constraint...) pasaba
    // desapercibido y todo lo que dependiera de que esa fila existe fallaría
    // más tarde con un error mucho más confuso (o, peor, un pushState()
    // posterior que actualiza 0 filas sin avisar — ver el comentario grande
    // sobre el upsert de perfil en pushState()).
    const { error: baseProfileError } = await client
      .from("user_profiles")
      .upsert({ user_id: userId }, { onConflict: "user_id", ignoreDuplicates: true });
    if (baseProfileError) throw baseProfileError;

    const { data: almacenes } = await client.from("almacenes").select("id, name, type").eq("owner_id", userId);
    const existing = almacenes ?? [];
    for (const [name, type] of Object.entries(STORAGE_TYPE_BY_NAME)) {
      let row = existing.find((a) => a.type === type);
      if (!row) {
        const { data: created, error } = await client
          .from("almacenes")
          .insert({ owner_id: userId, name, type })
          .select("id")
          .single();
        if (error) throw error;
        row = { id: created.id, name, type };
        // El propietario tambien es miembro (lo exige la policy de inventario).
        await client.from("almacen_members").upsert(
          { almacen_id: row.id, user_id: userId, role: "owner" },
          { onConflict: "almacen_id,user_id", ignoreDuplicates: true }
        );
      }
      this.almacenIdByName[name] = row.id;
    }
    if (signal?.aborted) return; // el intento ya quedó obsoleto — no encadenar la consulta de la lista de compra

    const { data: lists } = await client
      .from("shopping_lists")
      .select("id")
      .eq("user_id", userId)
      .eq("status", "active")
      .limit(1);
    if (lists?.length) {
      this.shoppingListId = lists[0].id;
    } else {
      const { data: created, error } = await client
        .from("shopping_lists")
        .insert({ user_id: userId, name: "Compra" })
        .select("id")
        .single();
      if (error) throw error;
      this.shoppingListId = created.id;
    }
  }

  // Reconstruye el estado de la app desde las tablas. `signal` (diseño v5):
  // misma limitación de cancelación que ensureBaseRows() — cooperativa, no
  // de red — documentada allí.
  async pullState(defaults: FoodOSState, signal?: AbortSignal): Promise<FoodOSState> {
    if (signal?.aborted) throw new DOMException("pullState abortado antes de empezar", "AbortError");
    const client = this.client!;
    const userId = this.user!.id;
    const state = structuredClone(defaults);

    // Defensivo: si ensureBaseRows() no llegó a fijar shoppingListId (no debería
    // pasar si no lanzó, pero evita una consulta con list_id=null que "tendría
    // éxito" devolviendo 0 filas — preferimos fallar alto y mantener el estado
    // local anterior a mostrar un carrito vacío falso).
    if (!this.shoppingListId) {
      throw new Error("pullState: shoppingListId no está listo (ensureBaseRows no se completó)");
    }

    const [profileRes, inventoryRes, cartRes, gastosRes, ingresosRes, goalRes, logRes, waterRes, weightRes, proposalRes] = await Promise.all([
      client
        .from("user_profiles")
        .select(
          "mascot_id, weekly_food_budget, age, sex, height_cm, weight_kg, body_fat_pct, body_fat_source, activity_level, goal, gym_days, allergies, excluded_foods, target_weight_kg, experience_level, equipment_access, activity_model_version, extra_state"
        )
        .eq("user_id", userId)
        .maybeSingle(),
      client
        .from("inventory_items")
        .select("id, name, quantity, unit, expiry_date, price_estimate, kcal_per_100, protein_per_100, carbs_per_100, fat_per_100, salt_per_100, fiber_per_100, sugars_per_100, unit_size, unit_size_unit, brand, image_url, allergen_tags, almacen_id, nutrition_provenance")
        .eq("owner_id", userId),
      client
        .from("shopping_items")
        .select("id, name, quantity, unit, estimated_price, store, checked, unit_size, unit_size_unit")
        .eq("user_id", userId)
        .eq("list_id", this.shoppingListId),
      client.from("gastos").select("id, amount, description, category, txn_date").eq("user_id", userId),
      client.from("ingresos_fuentes").select("id, name, amount, frequency, day_of_month, active").eq("user_id", userId),
      client
        .from("nutrition_goals")
        .select("kcal_target, protein_target_g, carbs_target_g, fat_target_g, mode")
        .eq("user_id", userId)
        .order("goal_date", { ascending: false })
        .limit(1),
      client
        .from("food_log")
        .select("id, log_date, created_at, item_name, quantity_g, kcal, protein_g, carbs_g, fat_g, source, client_meta")
        .eq("user_id", userId)
        .order("log_date", { ascending: false })
        .limit(500),
      client
        .from("water_log")
        .select("log_date, ml")
        .eq("user_id", userId),
      client
        .from("weight_log")
        .select("log_date, kg")
        .eq("user_id", userId)
        .order("log_date", { ascending: true }),
      client
        .from("nutrition_adjustment_proposals")
        .select("id, current_target_kcal, proposed_target_kcal, delta_kcal, reason, status, created_at, resolved_at, evidence")
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .limit(1),
    ]);

    // Supabase-js NO lanza excepción en fallos de consulta (400, RLS, etc.):
    // devuelve {data: null, error}. Sin esta comprobación, cualquier consulta
    // fallida se traduciría en "no hay datos" y borraría silenciosamente esa
    // parte del estado en el próximo hydrateRemote(). Preferimos lanzar y que
    // el catch de hydrateRemote() conserve el estado local anterior.
    const namedResults: Array<[string, { error: { message: string } | null }]> = [
      ["perfil", profileRes],
      ["inventario", inventoryRes],
      ["carrito", cartRes],
      ["gastos", gastosRes],
      ["ingresos", ingresosRes],
      ["objetivos nutricionales", goalRes],
      ["diario", logRes],
      ["agua", waterRes],
      ["peso", weightRes],
      ["propuesta de ajuste", proposalRes],
    ];
    const failed = namedResults.find(([, res]) => res.error);
    if (failed) {
      const [label, res] = failed;
      throw new Error(`pullState: fallo consultando "${label}": ${res.error!.message}`);
    }
    if (signal?.aborted) throw new DOMException("pullState abortado tras recibir la respuesta", "AbortError"); // el intento ya quedó obsoleto — no malgastar CPU reconstruyendo un estado que se va a descartar

    const almacenNameById = Object.fromEntries(
      Object.entries(this.almacenIdByName).map(([name, id]) => [id, name])
    );

    if (NUTRITION_V4_QA) {
      const v4 = await this.readNutritionV4State();
      state.nutritionV4 = v4.enabled ? { revision: v4.revision, adjustmentKcal: v4.adjustmentKcal, lastDecisionOn: v4.lastDecisionOn } : null;
    }

    if (profileRes.data) {
      const p = profileRes.data;
      state.mascotId = p.mascot_id ?? state.mascotId;
      state.weeklyBudget = Number(p.weekly_food_budget) || state.weeklyBudget;
      // El perfil fisico solo existe si se completo el onboarding.
      if (p.age && p.sex && p.height_cm && p.weight_kg && p.activity_level && p.goal) {
        state.profile = {
          age: Number(p.age),
          sex: p.sex as Sex,
          heightCm: Number(p.height_cm),
          weightKg: Number(p.weight_kg),
          bodyFatPct: p.body_fat_pct != null ? Number(p.body_fat_pct) : null,
          bodyFatSource: (p.body_fat_source as PhysicalProfile["bodyFatSource"]) ?? null,
          activityLevel: p.activity_level as ActivityLevel,
          goal: GOAL_MODES.includes(p.goal as GoalMode) ? (p.goal as GoalMode) : "maintain",
          gymDays: p.gym_days ?? [],
          allergies: p.allergies ?? [],
          excludedFoods: p.excluded_foods ?? [],
          targetWeightKg: p.target_weight_kg != null ? Number(p.target_weight_kg) : undefined,
          experienceLevel: (p.experience_level as PhysicalProfile["experienceLevel"]) ?? undefined,
          equipmentAccess: (p.equipment_access as PhysicalProfile["equipmentAccess"]) ?? undefined,
          activityModelVersion: (p.activity_model_version as PhysicalProfile["activityModelVersion"]) ?? "legacy_total_pal",
        };
      }
      // extra_state: campos de app no tabulados (routines, workoutLog, etc.)
      const extra = p.extra_state as Record<string, unknown> | null;
      if (extra) {
        if (Array.isArray(extra.routines))         state.routines         = extra.routines;
        if (Array.isArray(extra.workoutLog))       state.workoutLog       = extra.workoutLog;
        if (Array.isArray(extra.recurringExpenses)) state.recurringExpenses = extra.recurringExpenses;
        if (Array.isArray(extra.customRecipes))    state.customRecipes    = extra.customRecipes;
        if (Array.isArray(extra.savedRecipeIds))    state.savedRecipeIds    = extra.savedRecipeIds;
        if (Array.isArray(extra.dismissedSuggestions)) state.dismissedSuggestions = extra.dismissedSuggestions;
        if (extra.mealPlan && typeof extra.mealPlan === "object") state.mealPlan = extra.mealPlan as typeof state.mealPlan;
        if (Array.isArray(extra.plannerQuickMeals)) state.plannerQuickMeals = extra.plannerQuickMeals;
        if (extra.categoryBudgets && typeof extra.categoryBudgets === "object") state.categoryBudgets = extra.categoryBudgets as typeof state.categoryBudgets;
        if (extra.settings && typeof extra.settings === "object") state.settings = { ...state.settings, ...(extra.settings as typeof state.settings) };
        if (typeof extra.savingsGoalPct === "number") state.savingsGoalPct = extra.savingsGoalPct;
        // savingsGoal (corrección de revisión): faltaba por completo del
        // round-trip remoto — se guardaba localmente pero nunca llegaba a
        // Supabase ni se leía de vuelta. null explícito borra una meta
        // existente (igual que el resto de campos "objeto o null" de aquí).
        if (extra.savingsGoal === null) state.savingsGoal = null;
        else if (extra.savingsGoal && typeof extra.savingsGoal === "object") state.savingsGoal = extra.savingsGoal as typeof state.savingsGoal;
        if (typeof extra.bankSynced === "boolean") state.bankSynced = extra.bankSynced;
        if (typeof extra.recipeTag === "string") state.recipeTag = extra.recipeTag;
        if (["higher_carbohydrate", "balanced", "higher_fat"].includes(extra.macroPreference as string)) {
          state.macroPreference = extra.macroPreference as typeof state.macroPreference;
        }
        if (typeof extra.debugDate === "string" || extra.debugDate === null) state.debugDate = extra.debugDate as string | null;
        if (extra.stepsLog && typeof extra.stepsLog === "object") state.stepsLog = extra.stepsLog as typeof state.stepsLog;
        // trainingActivity vive dentro de profile pero se persiste en extra_state
        // (igual que macroPreference): es aditivo, no requiere migración de
        // columna. Sí necesita migración de FORMA: perfiles guardados antes
        // de nutrition-v3 tienen el avgSessionDurationMin legacy compartido
        // entre fuerza y cardio — migrateLegacyTrainingActivity lo convierte
        // a la forma v3 marcando legacyDurationUnconfirmed (ver
        // docs/NUTRITION_V3_DECISIONES.md §2.1/§10). Si ya viene en forma
        // v3, la devuelve tal cual.
        if (state.profile && extra.trainingActivity && typeof extra.trainingActivity === "object") {
          state.profile.trainingActivity = migrateLegacyTrainingActivity(
            extra.trainingActivity as Record<string, unknown>
          );
        }
        // adaptiveKcalOffsetKcal vive dentro de profile pero se persiste en
        // extra_state (igual que trainingActivity/macroPreference): es
        // aditivo, no requiere migración. Solo lo escribe aceptar/rechazar
        // una AdjustmentProposal (PR6), nunca un guardado normal de perfil.
        // C0: un valor inválido (texto, decimal, fuera de rango, fecha inexistente o futura) NO se
        // propaga al estado: se trata como ausente con el mismo criterio que el servidor.
        const planOffset = sanitizePlanOffset(extra.adaptiveKcalOffsetKcal);
        if (state.profile && planOffset !== null) {
          state.profile.adaptiveKcalOffsetKcal = planOffset;
        }
        // adaptiveCalibrationStartedAt/lastTargetChangedAt (PR9): mismo
        // criterio que adaptiveKcalOffsetKcal — viven en extra_state, aditivo.
        if (state.profile && (typeof extra.adaptiveCalibrationStartedAt === "string" || extra.adaptiveCalibrationStartedAt === null)) {
          state.profile.adaptiveCalibrationStartedAt = sanitizePlanDate(extra.adaptiveCalibrationStartedAt, todayPlus(0));
        }
        if (state.profile && (typeof extra.lastTargetChangedAt === "string" || extra.lastTargetChangedAt === null)) {
          state.profile.lastTargetChangedAt = sanitizePlanDate(extra.lastTargetChangedAt, todayPlus(0));
        }
        // lastCalculationEngineVersion (nutrition-v3.1): mismo criterio —
        // vive en extra_state, aditivo. Sin este dato (perfiles guardados
        // antes de v3.1), queda undefined y applyEngineVersionTransition lo
        // detecta como pendiente de transición en el próximo render.
        if (state.profile && typeof extra.lastCalculationEngineVersion === "string") {
          state.profile.lastCalculationEngineVersion = extra.lastCalculationEngineVersion;
        }
      }
    }

    // water_log: Record<date, ml>
    state.waterLog = Object.fromEntries(
      (waterRes.data ?? []).map((row) => [row.log_date as string, Number(row.ml)])
    );

    // weight_log: serie temporal ordenada
    if ((weightRes.data ?? []).length > 0) {
      state.weightLog = (weightRes.data ?? []).map((row) => ({
        date: row.log_date as string,
        kg:   Number(row.kg),
      }));
    }

    // Propuesta de ajuste más reciente: si sigue pendiente, la UI la muestra
    // para aceptar/rechazar; si ya se resolvió, solo guardamos la fecha para
    // el cooldown (no proponer otra vez inmediatamente).
    const proposalRow = proposalRes.data?.[0];
    if (proposalRow && proposalRow.status === "pending") {
      state.pendingAdjustmentProposal = {
        id: proposalRow.id,
        currentTargetKcal: Number(proposalRow.current_target_kcal),
        proposedTargetKcal: Number(proposalRow.proposed_target_kcal),
        deltaKcal: Number(proposalRow.delta_kcal),
        reason: proposalRow.reason,
        status: proposalRow.status,
        createdAt: proposalRow.created_at,
        resolvedAt: proposalRow.resolved_at,
        evidence: (proposalRow.evidence as AdjustmentProposalEvidence | null) ?? undefined,
      };
      state.lastAdjustmentDecisionAt = null;
    } else {
      state.pendingAdjustmentProposal = null;
      state.lastAdjustmentDecisionAt = proposalRow?.resolved_at ? String(proposalRow.resolved_at).slice(0, 10) : null;
    }

    state.inventory = (inventoryRes.data ?? []).map((row) => {
      const item: InventoryItem = {
        id: row.id,
        name: row.name,
        qty: Number(row.quantity),
        unit: row.unit,
        storage: (almacenNameById[row.almacen_id] ?? "Despensa") as StorageName,
        expires: row.expiry_date ?? today(),
        price: Number(row.price_estimate) || 0,
        kcal: Number(row.kcal_per_100) || 0,
        protein: Number(row.protein_per_100) || 0,
        carbs: row.carbs_per_100 != null ? Number(row.carbs_per_100) : undefined,
        fat: row.fat_per_100 != null ? Number(row.fat_per_100) : undefined,
        salt: row.salt_per_100 != null ? Number(row.salt_per_100) : undefined,
        fiber: row.fiber_per_100 != null ? Number(row.fiber_per_100) : undefined,
        sugars: row.sugars_per_100 != null ? Number(row.sugars_per_100) : undefined,
        unitSize: row.unit_size != null ? Number(row.unit_size) : undefined,
        // unit_size_unit: columna añadida por la migración del PR
        // db/unit-size-dimension (rama/PR aparte, no vive en esta) — DEBE
        // estar aplicada en remoto antes de desplegar este código, o el
        // propio .select() de arriba (que ya la referencia) fallaría contra
        // Postgrest para inventario Y carrito enteros, no solo este campo.
        // Fila legacy con NULL → unitSizeUnit queda undefined, unitSize se
        // comporta como antes (solo escala para estimaciones, ver toGrams).
        unitSizeUnit: row.unit_size_unit ?? undefined,
        brand: row.brand ?? undefined,
        imageUrl: row.image_url ?? undefined,
        allergenTags: row.allergen_tags ?? undefined,
      };
      // PR3a→PR3: procedencia guardada con la fila (columna JSONB nullable). Un
      // valor ausente, inválido o que ya no describe estos números (lo cambió un
      // cliente antiguo) deja el item sin procedencia = legacy_unlabeled.
      return { ...item, ...inventoryProvenanceFromColumn(row.nutrition_provenance, item) };
    });

    state.cart = (cartRes.data ?? []).map((row) => ({
      id: row.id,
      name: row.name,
      qty: Number(row.quantity),
      unit: row.unit,
      price: Number(row.estimated_price) || 0,
      store: row.store ?? "Mercadona",
      checked: row.checked,
      unitSize: row.unit_size != null ? Number(row.unit_size) : undefined,
      unitSizeUnit: row.unit_size_unit ?? undefined,
    }));

    state.expenses = (gastosRes.data ?? []).map((row) => ({
      id: row.id,
      type: Number(row.amount) < 0 ? "income" as const : "expense" as const,
      amount: Math.abs(Number(row.amount)),
      category: row.category,
      description: row.description ?? "",
      date: row.txn_date,
    }));

    state.incomeSources = (ingresosRes.data ?? []).map((row) => ({
      id: row.id,
      name: row.name,
      amount: Number(row.amount),
      frequency: (row.frequency ?? "monthly") as IncomeFrequency,
      dayOfMonth: row.day_of_month != null ? Number(row.day_of_month) : null,
      active: Boolean(row.active),
    }));

    const goal = goalRes.data?.[0];
    if (goal) {
      state.nutrition = {
        kcal: Number(goal.kcal_target),
        protein: Number(goal.protein_target_g),
        carbs: Number(goal.carbs_target_g),
        fat: Number(goal.fat_target_g),
        mode: GOAL_MODES.includes(goal.mode as GoalMode) ? (goal.mode as GoalMode) : "recomp",
      };
    }

    state.foodLog = (logRes.data ?? []).map((row) => {
      // client_meta trae qty/unit reales y los datos de devolución al inventario.
      // Fallback a las columnas tabulares para entradas antiguas sin client_meta.
      const meta = (row.client_meta ?? {}) as Partial<FoodLogEntry> & { qty?: number | null; unit?: string | null };
      const fallbackTime = row.created_at ? new Date(row.created_at).toTimeString().slice(0, 5) : "12:00";
      const time = meta.time ?? fallbackTime;
      const mealType: MealType = meta.mealType ?? mealTypeFromTime(time);
      const qty = meta.qty !== undefined ? meta.qty : (row.quantity_g != null ? Number(row.quantity_g) : null);
      const unit = meta.unit !== undefined ? meta.unit : (row.quantity_g != null ? "g" : null);
      return {
        id: row.id,
        date: row.log_date,
        time,
        name: row.item_name,
        qty,
        unit,
        kcal: Number(row.kcal) || 0,
        protein: Number(row.protein_g) || 0,
        carbs: Number(row.carbs_g) || 0,
        fat: Number(row.fat_g) || 0,
        source: (["recipe", "inventory", "manual"].includes(row.source) ? row.source : "manual") as
          | "recipe"
          | "inventory"
          | "manual",
        mealType,
        ...(meta.inventoryItemId != null && { inventoryItemId: meta.inventoryItemId }),
        ...(meta.inventorySnapshot != null && { inventorySnapshot: meta.inventorySnapshot }),
        ...(meta.consumedIngredients != null && { consumedIngredients: meta.consumedIngredients }),
        // PR3: procedencia y marca `synthetic`, saneadas (un valor inválido se
        // descarta y la entrada se lee como legacy_unlabeled, el lado conservador).
        ...sanitizeFoodLogProvenance(meta),
      };
    });
    // TODO water_log: ejecutar supabase/schema.sql actualizado (tabla water_log)
    // y añadir aqui el pull/push del agua.

    return state;
  }

  /** Push con debounce para no saturar la API en rachas de cambios.
      `op` viene de mutate() con userId/epoch/mutationId ya capturados de
      forma inmutable — nunca se resuelven aquí ni en runPush/pushState
      leyendo `this.user`/`this.sessionEpoch` en el momento de ejecutar
      (esa lectura tardía era la causa exacta del cruce A→B). Si `op.epoch`
      ya no es el vigente, no se programa nada — pero el cambio NO se
      pierde: mutate() ya lo dejó escrito en la outbox (ver outbox.ts)
      antes de llamar aquí, así que sigue durable para cuando ese usuario
      vuelva a tener sesión. */
  schedulePush(op: PendingPush): void {
    if (!this.ready) return;
    if (op.epoch !== this.sessionEpoch) return;
    if (this.pushTimer) clearTimeout(this.pushTimer);
    // Una edición nueva ya incluye (por ser snapshot completo) lo que un
    // reintento pendiente iba a reenviar — cancelarlo evita un push duplicado.
    if (this.pushRetryTimer) {
      clearTimeout(this.pushRetryTimer);
      this.pushRetryTimer = null;
    }
    // Aviso inmediato: sin esto el indicador se queda en "guardado" hasta que
    // vence el debounce (PUSH_DEBOUNCE_MS) y arranca runPush de verdad — una
    // edición que tarda en confirmarse parecería ya sincronizada.
    this.notifyStatus("syncing");
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null;
      if (op.epoch !== this.sessionEpoch) return; // sesión cambió durante el debounce
      void this.runPush(op);
    }, PUSH_DEBOUNCE_MS);
  }

  /** B2 (revisión externa, 2026-08-21 y 2026-08-22): "saved" solo se emite
      cuando el ÚLTIMO snapshot programado está confirmado y no queda nada
      más pendiente — nunca "este push individual terminó" (ver el
      historial completo del bug en git blame de este archivo).
      Corrección de revisión (rama sync/outbox-session-safety): el booleano
      `pushing` se sustituye por `activePush` identificado por `token` —
      un booleano global no distinguía DE QUIÉN era el push en vuelo, así
      que el `finally` de una sesión A que terminaba DESPUÉS de que B
      iniciara sesión podía pisar el turno de B (dejar su cola sin
      procesar, o peor, tocar su badge/outbox). Con el token: solo el
      código que sigue viendo `activePush.token === token` puede tocar
      cola/badge/outbox — `resetSessionState()` limpia `activePush`
      SÍNCRONAMENTE al cambiar de sesión, así que B nunca tiene que
      esperar a que el `finally` de A se ejecute para poder arrancar. */
  private async runPush(op: PendingPush): Promise<void> {
    if (op.epoch !== this.sessionEpoch) return;
    if (this.activePush) {
      // Ya hay un push en vuelo de ESTA MISMA sesión (si fuera de otra, ya
      // se habría limpiado por resetSessionState()) — coalesce: la
      // revisión más alta gana la cola.
      if (!this.pushQueued || op.revision >= this.pushQueued.revision) this.pushQueued = op;
      return;
    }
    const token = crypto.randomUUID();
    const controller = new AbortController();
    this.activePush = { token, userId: op.userId, epoch: op.epoch, controller };
    this.notifyStatus("syncing");
    let succeeded = false;
    try {
      await this.pushState({ userId: op.userId, epoch: op.epoch, mutationId: op.mutationId, signal: controller.signal }, op.state);
      succeeded = true; // se registra aquí; el "saved" real se decide en el finally (ver arriba)
    } catch (error) {
      if (this.activePush?.token !== token) return; // la sesión ya cambió: ni error visible ni retry de esta operación
      if (error instanceof AbortedPushError) { this.activePush = null; return; }
      console.warn("FoodOS: fallo al sincronizar con Supabase", error);
      this.notifyPushError(error);
      this.notifyStatus("error");
      // Reintenta este mismo guardado tras una pausa — PERO solo si no hay
      // YA una edición más reciente en camino (esa ya lo incluye, al ser
      // snapshot completo). B2 (revisión externa, 2026-08-22, ronda 4): este
      // chequeo antes solo se hacía DENTRO del propio callback del retry,
      // 10s más tarde — nunca al programarlo. Si `op` (B) ya estaba en
      // pushTimer en ESTE momento, el retry de A se programaba de todos
      // modos, sin nada que lo cancelara mientras tanto — el caso "B ya
      // está en pushQueued" no tenía este problema (el finally de más abajo
      // llama a schedulePush(queued), que cancela cualquier pushRetryTimer
      // existente) pero el caso "B en pushTimer" sí, porque ese branch
      // nunca tocaba pushRetryTimer.
      if (!this.pushQueued && !this.pushTimer) {
        this.pushRetryTimer = setTimeout(() => {
          this.pushRetryTimer = null;
          if (op.epoch !== this.sessionEpoch) return;
          if (!this.pushQueued && !this.pushTimer) void this.runPush(op);
        }, PUSH_RETRY_MS);
      }
    } finally {
      if (this.activePush?.token === token) this.activePush = null; // solo si sigue siendo NUESTRO turno
      if (op.epoch !== this.sessionEpoch) return; // no toca cola/badge/outbox de una sesión nueva
      if (succeeded) {
        // Compare-and-delete por mutationId (NUNCA por revision — ver
        // outbox.ts): si mientras este push estaba en vuelo apareció una
        // mutación más nueva, esto no coincide y no borra nada; esa
        // mutación más nueva sigue pendiente y su propio push se encarga.
        const cleared = outbox.deleteIfMatches(op.userId, op.mutationId);
        if (cleared && this.pushIsFullyIdle()) this.notifyStatus("saved");
      }
      if (this.pushQueued) {
        // Hay una edición más reciente esperando: se encadena sin emitir
        // "saved" todavía — ese snapshot (op, el que acaba de terminar)
        // ya está obsoleto frente a `queued`.
        const queued = this.pushQueued;
        this.pushQueued = null;
        this.schedulePush(queued);
      }
    }
  }

  /** Throttlea los avisos de error de sync: en una caída prolongada, los
      reintentos no deben generar un toast nuevo cada vez. */
  private notifyPushError(error: unknown): void {
    if (!this.onPushError) return;
    const now = Date.now();
    if (now - this.lastPushErrorNotifiedAt < PUSH_ERROR_NOTIFY_THROTTLE_MS) return;
    this.lastPushErrorNotifiedAt = now;
    this.onPushError(error);
  }

  /**
   * C0 — sonda de capacidad, una vez por sesión. Distingue TRES cosas y no las mezcla:
   *  - `true`  → el servidor soporta la protección (respuesta válida con protocol 1);
   *  - `false` → servidor ANTERIOR a la migración, confirmado: la función no existe (PGRST202 / 42883 /
   *              «could not find the function»). El cliente se comporta exactamente como antes;
   *  - lanza   → red, permisos, respuesta inválida o cualquier otro error: NO se sabe. No se degrada en
   *              silencio a «sin protección» (el cliente lleva la cabecera de protocolo 1 y el servidor
   *              omitiría objetivos sin base): el push falla de forma visible y se reintenta con el
   *              mecanismo normal, conservando el pendiente en la outbox.
   */
  private async ensurePlanProtection(client: SupabaseClient): Promise<boolean> {
    if (this.planProtection === "available") return true;
    if (this.planProtection === "absent") return false;
    const rpc = (client as unknown as { rpc?: unknown }).rpc;
    if (typeof rpc !== "function") { this.planProtection = "absent"; return false; }
    let result: { data: unknown; error: { code?: string; message?: string } | null };
    try {
      result = (await client.rpc("fn_plan_state_read", { p_goal_date: null })) as typeof result;
    } catch (cause) {
      throw new PlanProtectionUnavailableError("la sonda de protección del plan falló", cause);
    }
    if (!result.error) {
      const data = result.data as { protocol?: unknown } | null;
      if (data && typeof data === "object" && data.protocol === 1) { this.planProtection = "available"; return true; }
      throw new PlanProtectionUnavailableError("respuesta inválida de fn_plan_state_read", result.data);
    }
    const e = result.error;
    if (e.code === "PGRST202" || e.code === "42883" || /could not find the function/i.test(e.message ?? "")) {
      this.planProtection = "absent";
      return false;
    }
    throw new PlanProtectionUnavailableError(`la sonda de protección del plan devolvió un error (${e.code ?? "sin código"}): ${e.message ?? ""}`, e);
  }

  /**
   * C0 — lee el estado de plan del servidor y lo entrega a `onPlanReadback` con la identidad de quien lo
   * pidió. Orden: cada petición toma un número al emitirse y una respuesta más antigua que otra ya aplicada
   * se descarta. Nunca lanza; devuelve qué ocurrió.
   *
   * RECIBIR UNA RESPUESTA NO ES RECONCILIAR. Resultados:
   *  - `confirmed`   → el consumidor comprobó que el estado local coincide con el servidor (devolvió
   *                    "confirmed"). Es el ÚNICO resultado que permite retirar una relectura pendiente;
   *  - `unconfirmed` → respuesta válida pero el consumidor no pudo aplicarla / sigue sin coincidir / no hay
   *                    consumidor ("pending"); la relectura pendiente se mantiene;
   *  - `stale`       → llegó después de una lectura más reciente ya entregada: no confirma nada por sí sola;
   *  - `failed`      → red, error o respuesta inválida; `aborted` → la sesión cambió.
   */
  private async fetchPlanReadback(
    client: SupabaseClient,
    identity: { userId: string; epoch: number },
    goalDate: string | null,
    mutationId: string | null,
  ): Promise<"confirmed" | "unconfirmed" | "stale" | "failed" | "aborted"> {
    const seq = ++this.planReadbackSeq;
    let result: { data: unknown; error: unknown };
    try {
      result = (await client.rpc("fn_plan_state_read", { p_goal_date: goalDate })) as typeof result;
    } catch (error) {
      console.warn("FoodOS: lectura del estado de plan fallida", error);
      return this.user?.id === identity.userId && this.sessionEpoch === identity.epoch ? "failed" : "aborted";
    }
    if (this.user?.id !== identity.userId || this.sessionEpoch !== identity.epoch) return "aborted";
    if (result.error) {
      console.warn("FoodOS: no se pudo leer el estado de plan", (result.error as { message?: string }).message);
      return "failed";
    }
    const parsed = parsePlanReadback(result.data, { fallbackDay: todayPlus(0), requestedGoalDate: goalDate, mutationId });
    if (!parsed) return "failed";
    if (seq < this.planReadbackApplied) return "stale"; // llegó después de una lectura más reciente ya aplicada
    this.planReadbackApplied = seq;
    let ack: PlanReadbackAck = "pending"; // sin consumidor no hay quien reconcilie: nada queda confirmado
    try {
      if (this.onPlanReadback) ack = this.onPlanReadback({ userId: identity.userId, epoch: identity.epoch, readback: parsed });
    } catch (error) {
      console.warn("FoodOS: el consumidor de la lectura del plan falló", error);
    }
    // La identidad pudo cambiar durante la entrega: lo confirmado entonces no pertenece a esta sesión.
    if (this.user?.id !== identity.userId || this.sessionEpoch !== identity.epoch) return "aborted";
    return ack === "confirmed" ? "confirmed" : "unconfirmed";
  }

  // ── Relectura pendiente (durable) ────────────────────────────────────────────────────────────────
  private static readonly PLAN_RECHECK_DELAYS_MS = [5_000, 15_000, 45_000, 120_000, 300_000];
  private planRecheckKey(userId: string): string { return `foodos-plan-recheck-v1-${userId}`; }

  private writePlanRecheckMark(userId: string, goalDate: string | null): void {
    try { localStorage.setItem(this.planRecheckKey(userId), JSON.stringify({ goalDate })); } catch { /* sin almacenamiento: queda la marca en memoria */ }
  }
  private clearPlanRecheckMark(userId: string): void {
    try { localStorage.removeItem(this.planRecheckKey(userId)); } catch { /* idem */ }
  }

  hasPendingPlanRecheck(): boolean { return this.planRecheck !== null; }

  /** Programa (o reprograma) una relectura acotada del plan. Se llama cuando una lectura falla o cuando el
      proveedor no pudo aplicar lo leído (mutaciones bloqueadas). Persiste una marca para sobrevivir a una
      recarga: `resumePlanRecheckFor` la retoma. */
  requestPlanRecheck(userId: string, epoch: number, goalDate: string | null): void {
    if (this.user?.id !== userId || this.sessionEpoch !== epoch) return;
    this.writePlanRecheckMark(userId, goalDate);
    if (this.planRecheck && !this.planRecheck.exhausted) return; // ya hay una en marcha
    this.planRecheck = { userId, epoch, goalDate, attempt: 0, exhausted: false };
    this.notifyStatus("syncing");
    this.armPlanRecheck();
  }

  /** Retoma, tras una recarga o un inicio de sesión, la relectura que quedó pendiente en este dispositivo. */
  resumePlanRecheckFor(userId: string): void {
    if (this.user?.id !== userId) return;
    let mark: { goalDate?: unknown } | null = null;
    try { const raw = localStorage.getItem(this.planRecheckKey(userId)); mark = raw ? JSON.parse(raw) : null; } catch { mark = null; }
    if (!mark) return;
    this.requestPlanRecheck(userId, this.sessionEpoch, typeof mark.goalDate === "string" ? mark.goalDate : null);
  }

  private armPlanRecheck(): void {
    const rc = this.planRecheck;
    if (!rc || rc.exhausted) return;
    if (this.planRecheckTimer) clearTimeout(this.planRecheckTimer);
    const delays = RemoteAdapter.PLAN_RECHECK_DELAYS_MS;
    this.planRecheckTimer = setTimeout(() => { this.planRecheckTimer = null; void this.runPlanRecheck(); }, delays[Math.min(rc.attempt, delays.length - 1)]);
  }

  private async runPlanRecheck(): Promise<void> {
    const rc = this.planRecheck;
    if (!rc || rc.exhausted) return;
    if (this.user?.id !== rc.userId || this.sessionEpoch !== rc.epoch || !this.client) { this.planRecheck = null; return; }
    // Si hay una sincronización en curso o en cola, su propia lectura sustituye a esta.
    if (this.activePush || this.pushTimer || this.pushQueued) { this.armPlanRecheck(); return; }
    let outcome: "confirmed" | "unconfirmed" | "stale" | "failed" | "aborted" = "failed";
    try {
      if (await this.ensurePlanProtection(this.client)) outcome = await this.fetchPlanReadback(this.client, { userId: rc.userId, epoch: rc.epoch }, rc.goalDate, null);
      else outcome = "confirmed"; // servidor anterior confirmado: no hay estado de plan que reconciliar
    } catch { outcome = "failed"; }
    // Identidad Y generación: si la sesión cambió o este intento fue sustituido mientras esperaba, esta
    // respuesta no puede retirar ni modificar el pendiente vigente (que pertenece a otra generación).
    if (this.planRecheck !== rc) return;
    if (outcome === "confirmed") {
      this.planRecheck = null;
      if (this.planRecheckTimer) { clearTimeout(this.planRecheckTimer); this.planRecheckTimer = null; }
      this.clearPlanRecheckMark(rc.userId);
      if (this.pushIsFullyIdle()) this.notifyStatus("saved");
      return;
    }
    if (outcome === "aborted") { this.planRecheck = null; return; }
    // failed | unconfirmed | stale: una respuesta recibida pero no confirmada consume intentos igual que un
    // fallo de red — el presupuesto acotado es el mismo.
    rc.attempt += 1;
    if (rc.attempt >= RemoteAdapter.PLAN_RECHECK_DELAYS_MS.length) {
      rc.exhausted = true; // se deja de insistir en esta carga; la marca durable permanece y se retoma tras recargar
      this.notifyStatus("error");
      return;
    }
    this.armPlanRecheck();
  }

  /** C0 — marca como vistos conflictos ya mostrados al usuario. Informativo y de mejor esfuerzo: nunca
      lanza ni bloquea. Comprueba la identidad ANTES de escribir. */
  async ackPlanConflicts(userId: string, epoch: number, ids: string[]): Promise<void> {
    if (!this.client || this.user?.id !== userId || this.sessionEpoch !== epoch || ids.length === 0) return;
    try {
      await this.client.from("nutrition_sync_conflicts").update({ acknowledged_at: new Date().toISOString() }).in("id", ids);
    } catch (error) {
      console.warn("FoodOS: no se pudieron marcar los conflictos como vistos", error);
    }
  }

  /**
   * Sincroniza el snapshot completo del estado local con Supabase.
   *
   * Fail-closed frente a errores de escritura (B2, revisión externa,
   * 2026-08-21): antes, NINGUNA de las llamadas de este método comprobaba
   * `{ error }` en la respuesta de Supabase-js — salvo el upsert dentro de
   * syncTable(), que sí lanzaba. Supabase-js NO lanza excepciones en
   * fallos de escritura (permiso denegado por RLS, columna inválida,
   * violación de constraint...): los reporta como `{ data: null, error }`
   * con la promesa resuelta igualmente. Sin comprobar ese campo, un
   * pushState() que fallara a medias (p.ej. el perfil no se pudo guardar
   * por RLS, pero el resto de tablas sí) terminaba SIN lanzar, así que
   * runPush() lo trataba como éxito total: onStatusChange?.("saved") y el
   * indicador de la UI decía "guardado" con el perfil realmente perdido en
   * el servidor.
   *
   * Cada escritura relevante (perfil, pesos + su borrado, objetivos
   * nutricionales, y cada syncTable) se intenta con mejor esfuerzo — un
   * fallo en una no impide intentar las demás, porque son tablas
   * independientes sin relación entre sí. Los fallos se acumulan y, si hay
   * alguno, se lanza al final UN error agregado: eso es lo que hace que
   * runPush() (que si envuelve pushState en try/catch) NO marque
   * onStatusChange?.("saved") y programe un reintento (ver runPush más
   * abajo). El reintento reenvía el MISMO snapshot completo: como cada
   * operación es upsert (onConflict) + delete del complemento, repetir una
   * escritura que ya tuvo éxito es un no-op idempotente — no duplica filas
   * ni pierde las que sí se guardaron a la primera. Solo lo que de verdad
   * falló necesita reintentarse, y reintentarlo junto con lo que ya
   * funcionó no tiene coste de corrección, solo un poco de red de más.
   */
  /** `ctx.userId` es SIEMPRE el identificador con el que se escribe cada
      fila — deliberadamente NUNCA se lee `this.user` aquí (esa lectura
      tardía, en una función que puede ejecutarse mucho después de
      programarse, era la causa exacta del cruce A→B: el snapshot de A
      escrito bajo el user_id de B si la sesión cambiaba mientras el push
      estaba en cola). `checkAlive()` revalida antes/después de cada tabla
      — esta versión de postgrest-js no expone `.abortSignal()` encadenable
      en el query builder, así que una petición YA en vuelo hacia una tabla
      concreta no se puede cancelar a nivel de red; lo que sí se garantiza
      es que ninguna tabla POSTERIOR se toca tras detectar que la sesión
      cambió, y que el resultado completo se descarta en runPush() (vía el
      token de activePush) aunque esta función termine "bien". Push parcial
      documentado: en el peor caso, una tabla puede llegar a escribirse con
      datos de A incluso después de que B haya iniciado sesión — pero
      NUNCA bajo el user_id de B, porque userId sigue siendo ctx.userId. */
  async pushState(ctx: PushContext, state: FoodOSState): Promise<void> {
    const client = this.client!;
    const userId = ctx.userId;
    const failures: string[] = [];
    const checkAlive = () => {
      if (ctx.signal.aborted || ctx.epoch !== this.sessionEpoch) throw new AbortedPushError();
    };
    checkAlive();

    // C0: ¿el servidor protege el estado de plan? Se decide ANTES de escribir nada porque cambia el
    // contenido del upsert de objetivos (base declarada). Nunca lanza.
    const planProtected = await this.ensurePlanProtection(client);
    checkAlive();

    // upsert(onConflict: "user_id"), NO update().eq("user_id", userId) (B2,
    // revisión externa, 2026-08-22): un UPDATE que no encuentra ninguna fila
    // que coincida (RLS que filtra la fila sin marcarlo como error, o la
    // fila base todavía no existe pese a ensureBaseRows()) devuelve
    // { error: null } de todos modos — "éxito" con CERO filas afectadas.
    // pushState() daría el perfil por guardado sin haberse escrito nada. Un
    // upsert con la fila garantiza que, si no existía, se crea; si existía,
    // se actualiza — no hay ningún resultado silencioso de "no hice nada".
    const { error: profileError } = await client
      .from("user_profiles")
      .upsert({
        user_id: userId,
        mascot_id: state.mascotId,
        weekly_food_budget: state.weeklyBudget,
        extra_state: {
          routines:          state.routines          ?? [],
          workoutLog:        state.workoutLog        ?? [],
          recurringExpenses: state.recurringExpenses ?? [],
          customRecipes:     state.customRecipes     ?? [],
          savedRecipeIds:    state.savedRecipeIds    ?? [],
          dismissedSuggestions: state.dismissedSuggestions ?? [],
          mealPlan:          state.mealPlan          ?? {},
          plannerQuickMeals: state.plannerQuickMeals ?? [],
          categoryBudgets:   state.categoryBudgets   ?? {},
          settings:          state.settings,
          savingsGoalPct:    state.savingsGoalPct    ?? 20,
          savingsGoal:       state.savingsGoal        ?? null,
          bankSynced:        state.bankSynced        ?? false,
          recipeTag:         state.recipeTag         ?? "todos",
          macroPreference:   state.macroPreference    ?? "balanced",
          debugDate:         state.debugDate         ?? null,
          stepsLog:          state.stepsLog          ?? {},
          trainingActivity:  state.profile?.trainingActivity ?? null,
          adaptiveKcalOffsetKcal: state.profile?.adaptiveKcalOffsetKcal ?? 0,
          adaptiveCalibrationStartedAt: state.profile?.adaptiveCalibrationStartedAt ?? null,
          lastTargetChangedAt: state.profile?.lastTargetChangedAt ?? null,
          lastCalculationEngineVersion: state.profile?.lastCalculationEngineVersion ?? null,
        },
        ...(state.profile
          ? {
              age: state.profile.age,
              sex: state.profile.sex,
              height_cm: state.profile.heightCm,
              weight_kg: state.profile.weightKg,
              body_fat_pct: state.profile.bodyFatPct,
              body_fat_source: state.profile.bodyFatSource ?? null,
              activity_level: state.profile.activityLevel,
              goal: state.profile.goal,
              gym_days: state.profile.gymDays,
              allergies: state.profile.allergies,
              excluded_foods: state.profile.excludedFoods,
              target_weight_kg: state.profile.targetWeightKg ?? null,
              experience_level: state.profile.experienceLevel ?? null,
              equipment_access: state.profile.equipmentAccess ?? null,
              activity_model_version: state.profile.activityModelVersion ?? "legacy_total_pal",
              onboarding_completed: true,
            }
          : {}),
      }, { onConflict: "user_id" });
    if (profileError) failures.push(`perfil: ${profileError.message}`);
    checkAlive();

    // water_log: se gestiona exclusivamente vía setWaterTargetDurable()/
    // processWaterQueue() (upsert absoluto e idempotente — ver el
    // comentario grande junto a waterPending; ya NO usa fn_water_increment,
    // sustituida en la tercera ronda de revisión por el cruce A→B que esa
    // RPC podía reintroducir). No se incluye en el push completo para
    // evitar conflictos de concurrencia entre tabs.

    // weight_log: upsert de lo que hay + borrado de lo que ya no está. El
    // chequeo de borrado corre SIEMPRE, incluso si el estado local se quedó
    // sin ninguna entrada — antes el bloque entero se saltaba cuando
    // weightLog estaba vacío, así que borrar la ÚLTIMA entrada de peso local
    // nunca se propagaba: la fila quedaba huérfana en remoto para siempre.
    // Si el upsert falla, se salta el borrado de esta pasada — sin saber qué
    // filas llegaron a persistirse de verdad, borrar por diferencia podría
    // eliminar datos válidos; el reintento completo (mismo snapshot) lo
    // resuelve limpiamente en el siguiente intento.
    {
      const weightRows = (state.weightLog ?? []).map((e) => ({ user_id: userId, log_date: e.date, kg: e.kg }));
      let weightUpsertOk = true;
      if (weightRows.length > 0) {
        const { error: weightUpsertError } = await client.from("weight_log").upsert(weightRows, { onConflict: "user_id,log_date" });
        if (weightUpsertError) {
          failures.push(`peso (guardado): ${weightUpsertError.message}`);
          weightUpsertOk = false;
        }
      }
      if (weightUpsertOk) {
        const { data: existingWeights, error: weightSelectError } = await client.from("weight_log").select("log_date").eq("user_id", userId);
        if (weightSelectError) {
          failures.push(`peso (lectura para borrado): ${weightSelectError.message}`);
        } else {
          const keepDates = new Set(weightRows.map((r) => r.log_date));
          const toDeleteDates = (existingWeights ?? []).map((r) => r.log_date as string).filter((d) => !keepDates.has(d));
          if (toDeleteDates.length) {
            const { error: weightDeleteError } = await client.from("weight_log").delete().eq("user_id", userId).in("log_date", toDeleteDates);
            if (weightDeleteError) failures.push(`peso (borrado): ${weightDeleteError.message}`);
          }
        }
      }
    }
    checkAlive();

    // PR A (diseño §1): el upsert SOLO se ejecuta cuando hay perfil Y una
    // entrada del ledger para esta fecha exacta Y esa entrada coincide con
    // state.nutrition (kcal/proteína/carbohidratos/grasa/modo) Y trae una
    // versión de motor válida — es decir, cuando el ledger confirma que
    // ESTOS targets concretos los produjo ESA versión concreta. Si algo no
    // cuadra (cuenta sin perfil, placeholder 2200/150/225/70, ledger
    // todavía no actualizado tras un cambio, etc.) se omite el upsert POR
    // COMPLETO — nunca se persiste un objetivo con una versión inventada,
    // null, ni heredada del default de la columna.
    const goalDateKey = state.debugDate ?? today();
    const todayGoalEntry = state.nutritionGoalsHistory?.[goalDateKey];
    const goalEntryMatchesCurrentTargets =
      !!state.profile &&
      !!todayGoalEntry &&
      !!todayGoalEntry.calculationVersion &&
      todayGoalEntry.kcal === state.nutrition.kcal &&
      todayGoalEntry.protein === state.nutrition.protein &&
      todayGoalEntry.carbs === state.nutrition.carbs &&
      todayGoalEntry.fat === state.nutrition.fat &&
      todayGoalEntry.mode === state.nutrition.mode;

    if (goalEntryMatchesCurrentTargets) {
      const { error: goalError } = await client.from("nutrition_goals").upsert(
        {
          user_id: userId,
          goal_date: goalDateKey,
          kcal_target: state.nutrition.kcal,
          protein_target_g: state.nutrition.protein,
          carbs_target_g: state.nutrition.carbs,
          fat_target_g: state.nutrition.fat,
          mode: state.nutrition.mode,
          calculation_version: todayGoalEntry.calculationVersion,
          // C0: con qué offset se calcularon estas cifras. El servidor solo acepta el objetivo si
          // coincide con el offset que él tiene; si no, lo conserva y registra un conflicto. Solo se
          // envía cuando el servidor lo soporta (columna inexistente en un servidor anterior).
          ...(planProtected ? { basis_offset_kcal: sanitizePlanOffset(state.profile?.adaptiveKcalOffsetKcal) ?? 0 } : {}),
          // V4: revisión con la que se calculó; una sesión obsoleta es rechazada por el servidor.
          ...(NUTRITION_V4_QA && state.nutritionV4 && todayGoalEntry.calculationVersion === NUTRITION_V4_VERSION
            ? { v4_revision: state.nutritionV4.revision }
            : {}),
        },
        { onConflict: "user_id,goal_date" }
      );
      if (goalError) failures.push(`objetivos nutricionales: ${goalError.message}`);
    }
    checkAlive();

    // C0: lectura autoritativa EXPLÍCITA tras escribir. Ni el éxito del upsert ni su RETURNING prueban lo
    // almacenado (una guarda puede conservar el valor anterior, y un INSERT omitido no devuelve fila).
    // Un fallo aquí no es un fallo de sincronización: se reintentará con la siguiente.
    if (planProtected) {
      const outcome = await this.fetchPlanReadback(client, { userId: ctx.userId, epoch: ctx.epoch }, goalDateKey, ctx.mutationId);
      checkAlive(); // si la sesión cambió mientras tanto, nada de esto llega al estado de otra cuenta
      if (outcome === "failed" || outcome === "unconfirmed") {
        // Lo escrito NO está comprobado (la lectura falló, o llegó pero el estado local no pudo
        // reconciliarse todavía): la relectura queda pendiente (durable y acotada) y el estado no se
        // presenta como «guardado» hasta que se confirme. No es un fallo del push: el pendiente se confirma.
        this.requestPlanRecheck(ctx.userId, ctx.epoch, goalDateKey);
      } else if (outcome === "confirmed") {
        // Solo una reconciliación CONFIRMADA de esta misma identidad y generación (checkAlive acaba de
        // comprobarlo) retira el pendiente, en memoria y en disco.
        if (this.planRecheck && this.planRecheck.userId === ctx.userId && this.planRecheck.epoch === ctx.epoch) {
          this.planRecheck = null;
          if (this.planRecheckTimer) { clearTimeout(this.planRecheckTimer); this.planRecheckTimer = null; }
        }
        this.clearPlanRecheckMark(ctx.userId);
      }
      // `stale`: otra lectura más reciente ya fue entregada; su propio resultado decide. No confirma ni crea nada.
    }

    // Cada syncTable() es independiente de las demás (tablas sin relación
    // entre sí) — un fallo en una no impide intentar el resto; se recoge el
    // error para el agregado final en vez de dejar que aborte todo pushState.
    await this.trySyncTable(failures, "inventario", () =>
      this.syncTable(
        "inventory_items",
        state.inventory,
        (item) => ({
          id: ensureUuid(item.id),
          owner_id: userId,
          almacen_id: this.almacenIdByName[item.storage] ?? this.almacenIdByName.Despensa,
          name: item.name,
          quantity: item.qty,
          unit: item.unit,
          expiry_date: item.expires || null,
          price_estimate: item.price || null,
          kcal_per_100: item.kcal || null,
          protein_per_100: item.protein || null,
          carbs_per_100: item.carbs ?? null,
          fat_per_100: item.fat ?? null,
          salt_per_100: item.salt ?? null,
          fiber_per_100: item.fiber ?? null,
          sugars_per_100: item.sugars ?? null,
          unit_size: item.unitSize ?? null,
          // Requiere la migración del PR db/unit-size-dimension aplicada
          // ANTES de desplegar este cambio (ver nota en el pull, arriba).
          unit_size_unit: item.unitSizeUnit ?? null,
          brand: item.brand ?? null,
          image_url: item.imageUrl ?? null,
          allergen_tags: item.allergenTags ?? null,
          // PR3a→PR3: procedencia con la fila; NULL si el item no tiene ninguna
          // (también limpia una obsoleta). Requiere la migración
          // 20260924190000 aplicada ANTES de desplegar este cambio: sin la
          // columna, el upsert y el select de inventario fallan enteros.
          nutrition_provenance: inventoryProvenanceToColumn(item),
        }),
        { owner_id: userId }
      )
    );
    checkAlive();

    await this.trySyncTable(failures, "carrito", () =>
      this.syncTable(
        "shopping_items",
        state.cart,
        (item) => ({
          id: ensureUuid(item.id),
          list_id: this.shoppingListId,
          user_id: userId,
          name: item.name,
          quantity: item.qty,
          unit: item.unit,
          estimated_price: item.price || null,
          store: item.store || null,
          checked: Boolean(item.checked),
          unit_size: item.unitSize ?? null,
          // Ídem: requiere la migración de shopping_items (db/unit-size-dimension) aplicada antes.
          unit_size_unit: item.unitSizeUnit ?? null,
        }),
        { user_id: userId, list_id: this.shoppingListId! }
      )
    );
    checkAlive();

    await this.trySyncTable(failures, "gastos", () =>
      this.syncTable(
        "gastos",
        state.expenses,
        (entry) => ({
          id: ensureUuid(entry.id),
          user_id: userId,
          amount: entry.type === "income" ? -Math.abs(entry.amount) : Math.abs(entry.amount),
          description: entry.description || null,
          category: entry.category,
          txn_date: entry.date || today(),
        }),
        { user_id: userId }
      )
    );
    checkAlive();

    await this.trySyncTable(failures, "ingresos", () =>
      this.syncTable(
        "ingresos_fuentes",
        state.incomeSources,
        (source) => ({
          id: ensureUuid(source.id),
          user_id: userId,
          name: source.name,
          amount: source.amount,
          frequency: source.frequency,
          day_of_month: source.dayOfMonth,
          active: source.active,
        }),
        { user_id: userId }
      )
    );
    checkAlive();

    // El diario NO usa syncTable: `state.foodLog` es parcial (pullState carga como mucho 500 filas), así que
    // una fila ausente no es un borrado. Solo se borra lo que el usuario quitó (state.pendingFoodLogDeletions),
    // y cada borrado una sola vez: confirmado por el servidor, deja de estar pendiente.
    await this.trySyncTable(failures, "diario", () =>
      this.syncFoodLog(
        userId,
        state,
        (entry) => ({
          id: ensureUuid(entry.id),
          user_id: userId,
          log_date: entry.date,
          item_name: entry.name,
          quantity_g: entry.unit === "g" || entry.unit === "ml" ? entry.qty : null,
          kcal: entry.kcal,
          protein_g: entry.protein,
          carbs_g: entry.carbs,
          fat_g: entry.fat,
          source: entry.source,
          // Metadata no tabular: qty/unit reales (para "ud"), hora, y los datos que
          // permiten devolver al inventario al borrar (item origen o ingredientes).
          client_meta: {
            qty: entry.qty,
            unit: entry.unit,
            time: entry.time,
            mealType: entry.mealType,
            ...(entry.inventoryItemId != null && { inventoryItemId: entry.inventoryItemId }),
            ...(entry.inventorySnapshot != null && { inventorySnapshot: entry.inventorySnapshot }),
            ...(entry.consumedIngredients != null && { consumedIngredients: entry.consumedIngredients }),
            // PR3: procedencia y marca `synthetic`. Sin esto se perderían en el
            // primer viaje de ida y vuelta y una fila de demostración volvería del
            // servidor como una entrada real. client_meta es JSONB: sin cambio de esquema.
            ...sanitizeFoodLogProvenance(entry),
          },
        })
      )
    );

    // Fail-closed: si CUALQUIER escritura falló, se lanza aquí — esto es lo
    // que hace que runPush() (ver más abajo) NO marque onStatusChange?.("saved")
    // y programe un reintento con el mismo snapshot en vez de darlo por bueno.
    if (failures.length > 0) {
      throw new Error(`pushState: fallo(s) sincronizando — ${failures.join(" | ")}`);
    }
  }

  /** Ejecuta un syncTable() capturando su error (si lo lanza) en `failures`
      en vez de dejar que se propague — así el resto de tablas de pushState
      se siguen intentando aunque esta falle (ver el comentario grande de
      pushState). */
  private async trySyncTable(failures: string[], label: string, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (err) {
      failures.push(`${label}: ${errorMessage(err)}`);
    }
  }

  /** Diario: upsert de las entradas presentes + borrado SOLO de lo que el usuario quitó y aún no se ha
      confirmado. No lee los ids del servidor ni deduce nada de lo que falte. Cada lote se da por confirmado
      en cuanto el servidor lo acepta (aunque falle un lote o una tabla posterior); si falla, lanza y el
      borrado sigue pendiente en la cola de salida. En lotes para no alargar la URL del filtro `in`. */
  private async syncFoodLog(
    userId: string,
    state: FoodOSState,
    toRow: (item: FoodLogEntry) => Record<string, unknown> & { id: string },
  ): Promise<void> {
    const client = this.client!;
    const items = state.foodLog;
    const rows = items.map(toRow);
    items.forEach((item, index) => {
      item.id = rows[index].id;
    });
    if (rows.length) {
      const { error } = await client.from("food_log").upsert(rows, { onConflict: "id" });
      if (error) throw error;
    }
    const deletes = pendingFoodLogDeletes(state, readConfirmedFoodLogDeletions(userId));
    for (let i = 0; i < deletes.length; i += 100) {
      const batch = deletes.slice(i, i + 100);
      const { error } = await client.from("food_log").delete().eq("user_id", userId).in("id", batch.map((d) => d.id));
      if (error) throw error;
      this.confirmFoodLogDeletions(userId, batch);
    }
  }

  /** El servidor aceptó estos borrados: se recuerdan (ningún envío posterior los repite) y se retiran de la
      cola de salida y del estado en memoria. Solo esas operaciones: lo anotado después sigue pendiente. */
  private confirmFoodLogDeletions(userId: string, deletions: FoodLogDeletion[]): void {
    rememberConfirmedFoodLogDeletions(userId, deletions);
    const keys = new Set(deletions.map(deletionKey));
    outbox.amendEnvelopeState(userId, (stored) => withoutDeletions(stored, keys));
    this.onFoodLogDeletionsConfirmed?.({ userId, deletions });
  }

  // Upsert de filas actuales + delete de las que desaparecieron del estado.
  // OJO: solo es correcto si `items` contiene TODAS las filas del servidor (ver syncFoodLog para el diario).
  private async syncTable<T extends { id: string }>(
    table: string,
    items: T[],
    toRow: (item: T) => Record<string, unknown> & { id: string },
    ownershipFilter: Record<string, string>
  ): Promise<void> {
    const client = this.client!;
    const rows = items.map(toRow);
    // Reasigna ids no-uuid (estado antiguo) de forma estable en esta pasada.
    items.forEach((item, index) => {
      item.id = rows[index].id;
    });

    if (rows.length) {
      const { error } = await client.from(table).upsert(rows, { onConflict: "id" });
      if (error) throw error;
    }

    // El chequeo de borrado (lectura de ids existentes + delete del
    // complemento) también tiene que lanzar en error — antes ninguno de los
    // dos se comprobaba, así que un fallo aquí dejaba filas borradas
    // localmente pero nunca borradas en remoto, y pushState() lo daba por
    // sincronizado igualmente (B2, revisión externa 2026-08-21). Si la
    // LECTURA falla no sabemos qué ids existen de verdad en remoto — lanzar
    // aquí y no intentar el delete evita borrar de más con un `existing`
    // incompleto o vacío por error.
    let query = client.from(table).select("id");
    for (const [column, value] of Object.entries(ownershipFilter)) {
      query = query.eq(column, value);
    }
    const { data: existing, error: selectError } = await query;
    if (selectError) throw selectError;
    const keep = new Set(rows.map((row) => row.id));
    const toDelete = (existing ?? []).map((row) => row.id).filter((id) => !keep.has(id));
    if (toDelete.length) {
      const { error: deleteError } = await client.from(table).delete().in("id", toDelete);
      if (deleteError) throw deleteError;
    }
  }
}

export const remote = new RemoteAdapter();

/** ¿Queda ALGO sin confirmar para `userId` — snapshot genérico (outbox) O
    agua? Único criterio "de verdad ocioso" reutilizado por
    waitForMutationConfirmed()/flushPendingOrTimeout() — nunca solo la
    outbox genérica, o un fallo de agua pendiente podría darse por
    confirmado sin de verdad estarlo (corrección de revisión, P1).
    hasPendingWaterFor(userId) — explícito, nunca remote.hasPendingWater()
    (que consulta implícitamente la sesión VIGENTE, que podría ya ser
    otro usuario distinto de `userId` en este preciso momento). */
function userIsFullyIdle(userId: string): boolean {
  return !outbox.hasPending(userId) && !remote.hasPendingWaterFor(userId);
}

/** Espera a que la mutación `mutationId` de `userId` deje de estar activa:
    "confirmed" si de verdad se borró (compare-and-delete) Y no quedó nada
    más pendiente (outbox ni agua); "superseded" si mientras tanto una
    mutación MÁS NUEVA la reemplazó en la outbox (esa seguirá su propio
    ciclo, no es responsabilidad de este caller); "timeout" si se agotó el
    plazo sin resolverse ninguna de las dos; "aborted" (diseño v5 de
    hidratación) si `signal` se abortó — el intento que llamó a esto ya
    quedó obsoleto (sustituido o su sesión cambió), nunca es un error real.
    Corrección de revisión (P0/P1, y de nuevo en la ronda del diseño v5):
    usa addStatusListener() (nunca sustituye onStatusChange); TODO se
    inicializa (settled/timer/unsubscribe) ANTES de poder llamar a `finish`,
    para que `finish` sea idempotente desde el primer instante sin depender
    del orden de instalación; el listener/timer/suscripción de abort se
    instalan y SOLO DESPUÉS se vuelve a comprobar el estado una última vez —
    cierra la ventana de carrera en la que la confirmación (o el abort)
    podría llegar entre el primer chequeo y quedar enganchado. */
export function waitForMutationConfirmed(
  userId: string,
  mutationId: string,
  signal?: AbortSignal,
  timeoutMs = 20_000,
): Promise<"confirmed" | "superseded" | "timeout" | "aborted"> {
  const check = (): "confirmed" | "superseded" | null => {
    const env = outbox.readEnvelope(userId);
    if (!env?.pending) return userIsFullyIdle(userId) ? "confirmed" : null; // aún puede quedar la RPC de agua en vuelo
    if (env.pending.mutationId !== mutationId) return "superseded";
    return null; // sigue siendo ESTA mutación, todavía sin confirmar
  };
  if (signal?.aborted) return Promise.resolve("aborted");
  const immediate = check();
  if (immediate) return Promise.resolve(immediate);
  return new Promise((resolve) => {
    // Corrección de revisión (§4, diseño v5): declarar TODO (settled, timer,
    // unsubscribe, cleanup, finish) antes de instalar nada — así ningún
    // listener puede dispararse en una ventana donde `finish` todavía no
    // existiera o `cleanup` fuera a tocar un `timer`/`unsubscribe` sin
    // inicializar.
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let unsubscribe: () => void = () => {};
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      unsubscribe();
      signal?.removeEventListener("abort", onAbort);
    };
    const finish = (result: "confirmed" | "superseded" | "timeout" | "aborted") => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const onAbort = () => finish("aborted");
    signal?.addEventListener("abort", onAbort);
    timer = setTimeout(() => finish("timeout"), timeoutMs);
    unsubscribe = remote.addStatusListener(() => {
      const result = check();
      if (result) finish(result);
    });
    // Cierra la ventana entre la comprobación inicial y quedar enganchado a
    // listener+timer+abort: si cualquiera de las tres condiciones ya era
    // cierta en ese hueco, se resuelve aquí (idempotente vía `finish`).
    if (signal?.aborted) { finish("aborted"); return; }
    const again = check();
    if (again) finish(again);
  });
}
