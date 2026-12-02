// Comparación v3.1/v4 — cálculo puro, con datos ficticios.
import { describe, expect, it } from "vitest";
import type { FoodLogEntry, FoodOSState } from "@foodos/types";
import { buildNutritionComparison, INTEGRITY_POLICY, type ComparisonSnapshot } from "./nutrition-v4-comparison";
import { assessFoodLogCompleteness, windowEndingOn } from "./nutrition-v4-comparison-inputs";
import { calcDailyTargets, isGymDay } from "./nutrition";
import { addDaysToDateKey, dateFromKey, ensureUuid } from "./utils";
import { REF, diary, entry, ledger, missingEvidenceState, profile, remoteGoals, stateWith, sufficientState, weighed, weights } from "./nutrition-v4-comparison.fixtures";

function compare(state: FoodOSState, over: Partial<ComparisonSnapshot> = {}) {
  return buildNutritionComparison({
    state, referenceDateKey: REF, sessionHydrated: true,
    goalsHistory: { status: "ready", goalsByDate: new Map() },
    foodLogEvidence: { mode: "device" }, ...over,
  });
}
const ids = (c: ReturnType<typeof compare>) => c.differences.map((d) => d.id);

function deepFreeze<T>(o: T): T {
  if (o && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o);
    Object.values(o as object).forEach(deepFreeze);
  }
  return o;
}

describe("datos suficientes: propuesta hipotética y diferencias explicadas", () => {
  const c = compare(sufficientState());

  it("ejecuta la revisión y llega a una propuesta solo porque el motor llega", () => {
    expect(c.readiness).toEqual({ status: "ready" });
    expect(c.completeness).toMatchObject({ status: "complete", basis: "device_only" });
    expect(c.coordinator?.status).toBe("adjustment_proposal");
    expect(c.proposal).toMatchObject({ deltaKcalPerDay: -100 });
    expect(c.proposal!.proposedWeeklyKcal).toBe(c.proposal!.currentWeeklyKcal - 700);
    expect(c.integrityGate).toMatchObject({ status: "passed" });
    expect(c.presentation.headline).toContain("HIPOTÉTICA");
  });

  it("explica el reparto con ciclado y la grasa plana de v4", () => {
    expect(c.v4!.days).toHaveLength(7);
    expect(new Set(c.v4!.days!.map((d) => d.fat)).size).toBe(1);
    expect(ids(c)).toEqual(expect.arrayContaining(["daily_distribution", "fat"]));
  });

  it("v3.1 vigente coincide con calcDailyTargets día a día y la V4 no lo sustituye", () => {
    const p = profile({ adaptiveKcalOffsetKcal: -100 });
    c.v31!.projection.forEach((d) => expect(d.kcal).toBe(calcDailyTargets(p, isGymDay(p, dateFromKey(d.date)), "balanced").kcal));
    expect(c.v31!.today.computed.date).toBe(REF);
  });

  it("no muta el estado recibido y es determinista", () => {
    const state = deepFreeze(sufficientState());
    const snapshot = JSON.stringify(state);
    const first = compare(state);
    expect(JSON.stringify(compare(state))).toBe(JSON.stringify(first));
    expect(JSON.stringify(state)).toBe(snapshot);
  });
});

describe("falta evidencia: se entiende por qué", () => {
  const c = compare(missingEvidenceState());

  it("no hay propuesta y las razones están en español", () => {
    expect(c.coordinator?.status).toBe("insufficient_evidence");
    expect(c.proposal).toBeNull();
    expect(c.presentation.headline).toBe("V4 no decide: falta evidencia.");
    expect(c.presentation.details.join(" ")).toMatch(/pesajes/);
    expect(c.presentation.details.join(" ")).toMatch(/sin objetivo guardado/);
    expect(c.presentation.details.join(" ")).toMatch(/85 %/);
    expect(c.signals!.weightTrend.status).toBe("insufficient_data");
  });

  it("distingue sintéticas, estimaciones, desconocidos, recetas, platos rápidos, compuestos y sin etiqueta", () => {
    expect(c.composition!.byKind).toMatchObject({ synthetic: 1, estimated: 1, unknown_value: 1, recipe_or_planner: 2, composed_dish: 1, unlabeled: 1, labeled: 6 });
    expect(c.composition!.daysOnlySynthetic).toBe(1);
    expect(ids(c)).toEqual(expect.arrayContaining(["synthetic_entries", "dated_targets"]));
  });

  it("la entrada sintética no cuenta como día registrado en v4", () => {
    const intake = c.signals!.intakeCoverage;
    if (intake.status !== "evaluated") throw new Error("intake");
    expect(intake.loggedDays).toBe(12); // 13 fechas con filas, una solo sintética
    expect(intake.eligibleCalendarDays).toBe(28);
  });

  it("diario vacío: completo en el dispositivo, pero sin evidencia", () => {
    const empty = compare(stateWith({ profile: profile(), foodLog: [], weightLog: [], nutritionGoalsHistory: {} }));
    expect(empty.composition!.entries).toBe(0);
    expect(empty.coordinator?.status).toBe("insufficient_evidence");
    expect(empty.v31!.history!.every((d) => d.targets === null)).toBe(true);
  });

  it("diario incompleto (14 de 28 días): la cobertura es insuficiente", () => {
    const p = profile();
    const r = compare(stateWith({ profile: p, weightLog: weights(29), foodLog: diary(p, 14), nutritionGoalsHistory: ledger(p, 29) }));
    expect(r.coordinator).toMatchObject({ status: "insufficient_evidence", reasons: ["intake_plausible_coverage_below_minimum"] });
    expect(r.proposal).toBeNull();
  });
});

describe("calidad frente a motor: la puerta experimental solo veta o anota", () => {
  it("recetas y platos rápidos: el motor propone, la calidad dice que es provisional", () => {
    const p = profile();
    const state = stateWith({ profile: p, weightLog: weights(29, 0.03), nutritionGoalsHistory: ledger(p, 29), foodLog: diary(p, 28, (date, kcal) => entry({ date, kcal, source: "recipe" })) });
    const c = compare(state);
    expect(c.coordinator?.status).toBe("adjustment_proposal"); // el motor no se altera
    expect(c.integrityGate).toMatchObject({ status: "blocked", lowerBoundReliableNonProvisionalDays: 0, policy: { calibration: "uncalibrated", minReliableNonProvisionalFraction: 0.85 } });
    expect(c.presentation.headline).toMatch(/habría propuesto .* no es verificable/);
    expect(INTEGRITY_POLICY.minReliableNonProvisionalFraction).toBe(0.85);
  });
});

describe("objetivo histórico por fecha", () => {
  it("usa el de cada fecha, marca las ausentes y nunca rellena con el de hoy", () => {
    const p = profile();
    const l = ledger(p, 29);
    const gap = addDaysToDateKey(REF, -5);
    const other = addDaysToDateKey(REF, -6);
    delete l[gap];
    l[other] = { ...l[other], kcal: 3333 };
    const c = compare(stateWith({ profile: p, weightLog: weights(29), foodLog: diary(p, 28), nutritionGoalsHistory: l }));
    const byDate = new Map(c.v31!.history!.map((d) => [d.date, d]));
    expect(c.v31!.history).toHaveLength(29);
    expect(byDate.get(gap)).toMatchObject({ targets: null, source: null });
    expect(byDate.get(other)!.targets!.kcal).toBe(3333);
    expect(c.coordinator).toMatchObject({ status: "insufficient_evidence" });
    expect((c.coordinator as { reasons: string[] }).reasons).toContain("intake_records_missing_daily_targets");
  });

  it("el remoto manda en fechas pasadas", () => {
    const p = profile();
    const remote = remoteGoals(ledger(p, 29));
    const past = addDaysToDateKey(REF, -3);
    remote.set(past, { ...remote.get(past)!, kcal: 1999 });
    const c = compare(stateWith({ profile: p, nutritionGoalsHistory: ledger(p, 29) }), { goalsHistory: { status: "ready", goalsByDate: remote } });
    expect(c.v31!.history!.find((d) => d.date === past)).toMatchObject({ source: "remote", targets: { kcal: 1999 } });
  });

  it.each(["loading", "error"] as const)("histórico remoto en %s: no se ejecuta la revisión ni se inventan objetivos", (status) => {
    const c = compare(sufficientState(), { goalsHistory: status === "loading" ? { status } : { status, error: "fallo ficticio" } });
    expect(c.readiness).toEqual({ status: "not_ready", reasons: [`goals_history_${status}`] });
    expect(c.v31!.history).toBeNull();
    expect(c.coordinator).toBeNull();
    expect(c.proposal).toBeNull();
    expect(c.v4!.days).toHaveLength(7); // la estrategia no depende del histórico
  });
});

describe("completitud del diario y límite de 500 filas", () => {
  const window = windowEndingOn(REF, 28);
  const rows = (n: number, date: string): FoodLogEntry[] => Array.from({ length: n }, () => entry({ date }));
  /** 500 filas cargadas: 497 dentro de la ventana y 3 en su fecha inicial; ninguna anterior. */
  const loaded = () => [...rows(497, REF), ...rows(3, window.startDateKey)];

  it("solo dispositivo: 500 filas con varias en la fecha inicial ⇒ completitud desconocida", () => {
    expect(assessFoodLogCompleteness(loaded(), window, { mode: "device" })).toMatchObject({ status: "completeness_unknown", cause: "pull_limit_may_cut_first_day" });
  });

  it("solo dispositivo: una fila ESTRICTAMENTE anterior, o 499 filas, no activan la regla", () => {
    const older = [...loaded().slice(1), ...rows(1, addDaysToDateKey(window.startDateKey, -1))];
    expect(assessFoodLogCompleteness(older, window, { mode: "device" }).status).toBe("complete");
    expect(assessFoodLogCompleteness(loaded().slice(1), window, { mode: "device" }).status).toBe("complete");
  });

  it("con cuenta: el corte partió el primer día (el servidor tiene 503) ⇒ desconocida, y la revisión no se ejecuta", () => {
    const local = loaded();
    const remoteIds = [...local.map((e) => e.id), ...rows(3, window.startDateKey).map((e) => e.id)];
    const evidence = { mode: "account" as const, read: { status: "ready" as const, remoteIds, exact: true } };
    const result = assessFoodLogCompleteness(local, window, evidence);
    expect(result).toMatchObject({ status: "completeness_unknown", cause: "server_rows_missing" });
    expect(result.detail).toMatch(/3 de 503/);
    expect(result.detail).toMatch(/partido el primer día/);
    const c = compare(stateWith({ profile: profile(), foodLog: local }), { foodLogEvidence: evidence });
    expect(c.readiness).toEqual({ status: "not_ready", reasons: ["food_log_completeness_unknown"] });
    expect(c.coordinator).toBeNull();
    expect(c.integrityGate!.status).toBe("not_evaluable");
  });

  it("con cuenta: aunque el servidor coincida, 500 filas sin ninguna anterior siguen siendo desconocidas", () => {
    const local = loaded();
    const read = { status: "ready" as const, remoteIds: local.map((e) => e.id), exact: true };
    expect(assessFoodLogCompleteness(local, window, { mode: "account", read })).toMatchObject({ status: "completeness_unknown", cause: "pull_limit_may_cut_first_day" });
  });

  it("con cuenta: el total local mezclado no acredita nada (filas locales de más, una remota de menos)", () => {
    const local = [...rows(10, REF), ...rows(5, REF)];
    const remoteIds = [...local.slice(0, 10).map((e) => e.id), "99999999-0000-4000-8000-000000000000"];
    expect(assessFoodLogCompleteness(local, window, { mode: "account", read: { status: "ready", remoteIds, exact: true } }).status).toBe("completeness_unknown");
  });

  it.each([
    [{ status: "loading" as const }, "read_pending"],
    [{ status: "error" as const, error: "x" }, "read_failed"],
    [{ status: "ready" as const, remoteIds: [], exact: false }, "read_partial"],
  ])("con cuenta y lectura %j ⇒ desconocida", (read, cause) => {
    expect(assessFoodLogCompleteness(loaded(), window, { mode: "account", read })).toMatchObject({ status: "completeness_unknown", cause });
  });

  it("con cuenta: todas las filas del servidor presentes ⇒ acreditada (los ids locales no UUID se comparan como los envía la sincronización)", () => {
    const local = [entry({ id: "local-1" }), entry({})];
    const read = { status: "ready" as const, remoteIds: [ensureUuid("local-1"), local[1].id.toUpperCase()], exact: true };
    expect(assessFoodLogCompleteness(local, window, { mode: "account", read })).toMatchObject({ status: "complete", basis: "verified_against_server_read" });
  });
});

describe("estados de integración y de seguridad", () => {
  it("sesión sin hidratar: ninguna cifra", () => {
    const c = compare(sufficientState(), { sessionHydrated: false });
    expect(c).toMatchObject({ v31: null, v4: null, coordinator: null, proposal: null });
  });

  it("sin perfil y perfil inválido", () => {
    expect(compare(stateWith({ profile: null })).readiness).toEqual({ status: "not_ready", reasons: ["profile_missing"] });
    expect(compare(stateWith({ profile: profile({ weightKg: 0 }) })).readiness).toEqual({ status: "input_unbuildable", missing: ["peso"] });
  });

  it("propuesta v3.1 pendiente ⇒ v4 aplaza", () => {
    const state = sufficientState();
    state.pendingAdjustmentProposal = { id: "p1", status: "pending", deltaKcal: -100, reason: "ficticia" } as never;
    const c = compare(state);
    expect(c.coordinator).toMatchObject({ status: "deferred", reasons: ["proposal_pending_decision"] });
    expect(c.proposal).toBeNull();
  });

  it("suelo de 1200 kcal: v4 pide revisión especializada y la diferencia se explica", () => {
    const p = profile({ sex: "female", weightKg: 52, heightCm: 160, age: 45, activityLevel: "sedentary", goal: "fat_loss", gymDays: [], adaptiveKcalOffsetKcal: -100 });
    const c = compare(stateWith({ profile: p, weightLog: weights(29), foodLog: diary(p, 28, weighed), nutritionGoalsHistory: ledger(p, 29) }));
    expect(c.v4!.strategy.status).toBe("specialist_review_required");
    expect(c.v4!.days).toBeNull();
    expect(c.coordinator?.status).toBe("stop_and_recommend_review");
    expect(ids(c)).toContain("floor");
    expect(c.v31!.projection.every((d) => d.kcal === 1200)).toBe(true);
  });

  it("preferencia de macros: v4 no la aplica y se avisa", () => {
    const state = sufficientState();
    state.macroPreference = "higher_fat";
    expect(ids(compare(state))).toContain("macro_preference");
  });
});
