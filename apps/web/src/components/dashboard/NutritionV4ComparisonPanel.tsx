"use client";

// Comparación v3.1 vigente ↔ v4 simulada — tarjeta de SOLO LECTURA (admin).
// Todo el cálculo vive en lib/nutrition-v4-comparison.ts; aquí solo se reúnen
// las dos lecturas y se pinta el resultado. No hay botón de aplicar y no se
// llama a `mutate`, a la cola de salida ni a ningún escritor.

import { useMemo, useRef, useState, type ReactNode } from "react";
import { getToday, useFoodOS } from "@/lib/state";
import { hasSupabaseConfig } from "@/lib/supabase";
import { useNutritionGoalsRangeState } from "@/lib/nutrition-history";
import { useFoodLogWindowRead } from "@/lib/use-nutrition-comparison-reads";
import { isValidCalendarDateKey, todayPlus } from "@/lib/utils";
import {
  INTAKE_WINDOW_DAYS,
  WEIGHT_WINDOW_DAYS,
  windowEndingOn,
  type DiaryEntryKind,
  type FoodLogSourceEvidence,
} from "@/lib/nutrition-v4-comparison-inputs";
import {
  INTEGRITY_POLICY,
  buildNutritionComparison,
  type ComparisonSnapshot,
  type GoalsHistoryRead,
  type NutritionComparison,
  type ProjectedDay,
  type V4Day,
} from "@/lib/nutrition-v4-comparison";

export function NutritionV4ComparisonPanel() {
  const { authUser, hydrated, hydrationScope } = useFoodOS();
  const [open, setOpen] = useState(false);
  const [refresh, setRefresh] = useState(0);

  const withAccount = hasSupabaseConfig();
  const scopeKey = authUser?.id ?? "local";
  const sessionHydrated = withAccount
    ? Boolean(authUser) && hydrationScope?.userId === authUser?.id && hydrationScope?.phase === "ready"
    : hydrated;

  return (
    <article className="panel settings-section settings-admin" data-testid="v4-comparison" style={{ minWidth: 0 }}>
      <p className="eyebrow">Admin · Nutrition v4</p>
      <h2>Comparación V3.1 vigente / V4 simulada</h2>
      <p className="form-intro">
        SOLO LECTURA. V3.1 sigue fijando tus objetivos; V4 está desactivado y aquí solo se simula. No se aplica,
        propone ni guarda nada.
      </p>
      <div className="settings-footer">
        <button className="secondary-button" type="button" onClick={() => setOpen((v) => !v)}>
          {open ? "Ocultar comparación" : "Calcular comparación"}
        </button>
        {open && (
          <button className="secondary-button" type="button" onClick={() => setRefresh((n) => n + 1)}>
            Volver a leer
          </button>
        )}
      </div>
      {open && (sessionHydrated
        // `key`: al cambiar de cuenta (o releer) se desmonta todo, lecturas incluidas.
        ? <ComparisonReader key={`${scopeKey}|${refresh}`} scopeKey={scopeKey} withAccount={withAccount} />
        : <p className="form-intro mt-16" role="status">Esperando a que la sesión termine de cargar los datos de esta cuenta. No se muestra ninguna cifra hasta entonces.</p>)}
    </article>
  );
}

/** Número que cambia con cada cambio de `signature` y nunca se repite: volver a un conjunto anterior (p. ej.
    al deshacer) tiene que provocar otra lectura, no reutilizar la que se hizo entonces. */
function useRevision(signature: string): number {
  const counter = useRef(0);
  return useMemo(() => ++counter.current, [signature]);
}

function ComparisonReader({ scopeKey, withAccount }: { scopeKey: string; withAccount: boolean }) {
  const { state, hydrationScope } = useFoodOS();
  const today = getToday(state);
  const referenceDateKey = isValidCalendarDateKey(today) ? today : todayPlus(0);
  const intakeWindow = windowEndingOn(referenceDateKey, INTAKE_WINDOW_DAYS);
  // QUÉ entradas hay, no cuántas: sustituir una por otra deja el mismo recuento y otra ventana que verificar.
  const windowIds = state.foodLog
    .filter((e) => e.date >= intakeWindow.startDateKey && e.date <= intakeWindow.endDateKey)
    .map((e) => e.id)
    .sort()
    .join(",");
  // Los borrados pendientes entran porque una lectura hecha antes de que el servidor aplique uno queda superada
  // cuando lo confirma (la anotación se retira) sin que el diario local vuelva a moverse. No basta el estado
  // de sincronización: puede seguir «sincronizando» por otras tablas con el diario ya confirmado.
  const pendingDeletes = (state.pendingFoodLogDeletions ?? []).map((d) => `${d.id}#${d.opId}`).join(",");
  const revision = useRevision(`${hydrationScope?.generation ?? 0}|${windowIds}|${pendingDeletes}`);

  const goals = useNutritionGoalsRangeState(scopeKey, referenceDateKey, WEIGHT_WINDOW_DAYS);
  const read = useFoodLogWindowRead(withAccount, scopeKey, intakeWindow, String(revision));

  const result = useMemo(() => {
    const goalsHistory: GoalsHistoryRead = goals.status === "ready"
      ? { status: "ready", goalsByDate: goals.goalsByDate }
      : goals.status === "error" ? { status: "error", error: goals.error } : { status: "loading" };
    const foodLogEvidence: FoodLogSourceEvidence = withAccount ? { mode: "account", read } : { mode: "device" };
    const snapshot: ComparisonSnapshot = { state, referenceDateKey: today, sessionHydrated: true, goalsHistory, foodLogEvidence };
    return buildNutritionComparison(snapshot);
  }, [state, today, goals, read, withAccount]);

  return <ComparisonView result={result} />;
}

// ─── Presentación ───────────────────────────────────────────────────────

const KIND_LABELS: Record<DiaryEntryKind, string> = {
  labeled: "Con kcal declaradas como conocidas",
  estimated: "Estimaciones (IA u otras)",
  unknown_value: "Valor de kcal desconocido",
  recipe_or_planner: "Recetas y platos rápidos del planificador",
  composed_dish: "Platos compuestos",
  derived: "Derivadas o imputadas",
  unlabeled: "Sin etiqueta de procedencia",
  synthetic: "Sintéticas (demo o sembradas)",
};

const TONE_COLOR = { info: "var(--text)", warning: "var(--amber)", blocked: "var(--amber)" } as const;

function Table({ caption, head, rows }: { caption: string; head: string[]; rows: ReactNode[][] }) {
  return (
    <div style={{ overflowX: "auto", maxWidth: "100%" }} tabIndex={0} role="region" aria-label={caption}>
      <table className="mt-8" style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
        <caption style={{ textAlign: "left", fontWeight: 600 }}>{caption}</caption>
        <thead>
          <tr>{head.map((h, i) => <th key={h} scope="col" style={{ textAlign: i === 0 ? "left" : "right", padding: "4px 6px" }}>{h}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} style={{ borderTop: "1px solid var(--border)" }}>
              {r.map((c, j) => <td key={j} style={{ textAlign: j === 0 ? "left" : "right", padding: "4px 6px", whiteSpace: j === 0 ? "normal" : "nowrap" }}>{c}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const shortDate = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}`;
const macros = (d: { kcal: number; protein: number; carbs: number; fat: number }) => `${d.kcal} · ${d.protein}/${d.carbs}/${d.fat}`;
const diff = (n: number) => (n > 0 ? `+${n}` : String(n));

/** Dos líneas por celda (kcal y, debajo, P/H/G) para que las tres columnas quepan en un móvil. */
const stacked = (top: ReactNode, bottom: string) => <>{top}<br /><span style={{ fontSize: 11, opacity: 0.75 }}>{bottom}</span></>;
const grams = (d: { protein: number; carbs: number; fat: number }) => `${d.protein}/${d.carbs}/${d.fat}`;

function planRows(v31: ProjectedDay[], v4: V4Day[]): ReactNode[][] {
  return v4.map((d, i) => [
    stacked(shortDate(d.date), v31[i].dayType === "gym" ? "gym" : "descanso"),
    stacked(v31[i].kcal, grams(v31[i])),
    stacked(<>{d.kcal} ({diff(d.kcal - v31[i].kcal)})</>, grams(d)),
  ]);
}
const PLAN_HEAD = ["Día", "V3.1 kcal · P/H/G", "V4 kcal (Δ) · P/H/G"];
export function ComparisonView({ result }: { result: NutritionComparison }) {
  const { v31, v4, coordinator, integrityGate, integrityReport, completeness, composition, proposal, signals, presentation, readiness, windows } = result;
  return (
    <div className="mt-16" style={{ minWidth: 0 }}>
      <div role="status" data-testid="v4-presentation" style={{ borderLeft: `3px solid ${TONE_COLOR[presentation.tone]}`, paddingLeft: 12 }}>
        <strong>{presentation.headline}</strong>
        {presentation.details.length > 0 && <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>{presentation.details.map((d, i) => <li key={i}>{d}</li>)}</ul>}
      </div>
      <p className="form-intro mt-8">
        Fecha de referencia: <strong>{result.referenceDateKey}</strong>{result.usesSimulatedDate ? " (fecha SIMULADA)" : ""} · estado: <code>{readiness.status}</code>
      </p>

      {v31 && (
        <section className="mt-16" data-testid="v31-block">
          <h3>V3.1 · vigente</h3>
          <p>
            Hoy ({v31.today.computed.dayType === "gym" ? "día de gym" : "descanso"}), calculado con el plan vigente:{" "}
            <strong>{v31.today.computed.kcal} kcal</strong> · P {v31.today.computed.protein} g · H {v31.today.computed.carbs} g · G {v31.today.computed.fat} g.
            {" "}Ajuste aceptado: {diff(v31.adjustmentKcal)} kcal/día.
          </p>
          <p>
            Objetivo guardado de hoy:{" "}
            {v31.history === null ? "histórico no disponible" : v31.today.stored?.targets
              ? `${macros(v31.today.stored.targets)} (${v31.today.stored.source === "remote" ? "servidor" : "este dispositivo"})`
              : "AUSENTE"}
          </p>
          {v31.history === null ? (
            <p>Objetivos por fecha: no disponibles todavía; no se sustituyen por el de hoy.</p>
          ) : (
            <details className="mt-8" data-testid="v31-history">
              <summary>Objetivos por fecha: {v31.history.filter((d) => d.targets).length} de {v31.history.length} fechas; {v31.history.filter((d) => !d.targets).length} ausentes</summary>
              <Table
                caption="Objetivo guardado de cada fecha"
                head={["Fecha", "kcal · P/H/G", "Origen"]}
                rows={v31.history.map((d) => [d.date, d.targets ? macros(d.targets) : "Ausente", d.source === "remote" ? "servidor" : d.source === "local" ? "dispositivo" : "—"])}
              />
            </details>
          )}
          <p className="mt-8">
            Revisión V3.1 (la que usa la app): <strong>{v31.decision.shouldPropose ? `propondría ${diff(v31.decision.deltaKcal)} kcal/día` : "no propone"}</strong>. {v31.decision.reason}
          </p>
          {v31.pendingProposal && <p>Hay una propuesta V3.1 pendiente ({diff(v31.pendingProposal.deltaKcal)} kcal/día).</p>}
        </section>
      )}

      {v4 && v31 && (
        <section className="mt-16" data-testid="v4-block">
          <h3>V4 · simulada (desactivada)</h3>
          <p>
            Estrategia semanal: <code>{v4.strategy.status}</code>
            {v4.weeklyKcal !== null && <> · <strong>{v4.weeklyKcal} kcal/semana</strong> (V3.1: {v31.weeklyKcal})</>}
          </p>
          <p style={{ fontSize: 13 }}>
            Hipótesis de la simulación: equivalencia con tu objetivo actual (no es una prioridad elegida por ti); tus días de gym se tratan como fuerza y el resto como descanso. Autoinforme de salud y embarazo/lactancia: <strong>no recogido</strong>.
          </p>
          {v4.days ? (
            <Table caption="Reparto de los próximos 7 días" head={PLAN_HEAD} rows={planRows(v31.projection, v4.days)} />
          ) : (
            <p>No hay reparto diario: la estrategia no es ejecutable{"reasons" in v4.strategy ? ` (${v4.strategy.reasons.join(", ")})` : ""}.</p>
          )}
          <p className="mt-16">
            <strong>Revisión adaptativa (motor):</strong>{" "}
            {coordinator ? <code>{coordinator.status}</code> : "no ejecutada: la entrada no está acreditada"}
            {coordinator && "reasons" in coordinator && <> · <code>{coordinator.reasons.join(", ")}</code></>}
          </p>
          {proposal && (
            <div className="mt-8" data-testid="v4-proposal" style={{ border: "1px dashed var(--amber)", borderRadius: 8, padding: 12 }}>
              <strong>Propuesta hipotética: {diff(proposal.deltaKcalPerDay)} kcal/día de media</strong>
              <p>Semana: {proposal.currentWeeklyKcal} → {proposal.proposedWeeklyKcal} kcal. Solo informativa: no se puede aplicar desde aquí y no se ha comprobado que siga siendo aplicable.</p>
              {proposal.v4Days
                ? <Table caption="Reparto si se sumara ese ajuste" head={PLAN_HEAD} rows={planRows(proposal.v31Days, proposal.v4Days)} />
                : <p>La replanificación con ese ajuste no produce un plan ejecutable.</p>}
            </div>
          )}
        </section>
      )}

      {result.differences.length > 0 && (
        <section className="mt-16" data-testid="v4-differences">
          <h3>Diferencias principales</h3>
          <ul style={{ paddingLeft: 18 }}>{result.differences.map((d) => <li key={d.id}><strong>{d.title}.</strong> {d.explanation}</li>)}</ul>
        </section>
      )}

      {signals && composition && completeness && windows && (
        <section className="mt-16" data-testid="v4-quality">
          <h3>Calidad de los datos</h3>
          <h4 className="mt-8">Lo que calcula el motor</h4>
          <ul style={{ paddingLeft: 18 }}>
            <li>
              Peso ({windows.weight.startDateKey} → {windows.weight.endDateKey}):{" "}
              {signals.weightTrend.status === "evaluated"
                ? `${signals.weightTrend.coverage.measurementsInWindow} pesajes, ${signals.weightTrend.weeklyChangePercent.toFixed(2)} %/semana, calidad ${signals.weightTrend.trendQualityLevel}`
                : signals.weightTrend.status === "insufficient_data"
                  ? `historial insuficiente (${signals.weightTrend.coverage.measurementsInWindow} de ${signals.weightTrend.coverage.minimumMeasurementsRequired} pesajes mínimos)`
                  : `entrada rechazada (${signals.weightTrend.reasons.join(", ")})`}
            </li>
            <li>
              Cobertura del registro de comidas:{" "}
              {signals.intakeCoverage.status === "evaluated"
                ? `${signals.intakeCoverage.loggedDays} de ${signals.intakeCoverage.eligibleCalendarDays} días con registro, ${signals.intakeCoverage.plausibleDays} plausibles (${Math.round(signals.intakeCoverage.plausibleCoverageFraction * 100)} %), ${signals.intakeCoverage.recordsWithTargetCount} con objetivo de su fecha. No mide si lo anotado es exacto.`
                : `entrada rechazada (${signals.intakeCoverage.reasons.join(", ")})`}
            </li>
          </ul>

          <h4 className="mt-8">Lo que permite concluir la calidad de los datos</h4>
          <p data-testid="v4-completeness">
            Completitud del diario: <strong>{completeness.status === "complete" ? "acreditada" : "desconocida"}</strong>. {completeness.detail}
          </p>
          {composition.entries === 0 ? <p>El diario de la ventana está vacío.</p> : (
            <>
              <p>{composition.daysWithRealEntries} de {composition.windowDays} días con comidas reales; {composition.daysWithoutEntries} sin registro; {composition.daysOnlySynthetic} solo con datos sintéticos.</p>
              <Table
                caption="Procedencia de las entradas"
                head={["Tipo", "Entradas"]}
                rows={(Object.keys(KIND_LABELS) as DiaryEntryKind[]).filter((k) => composition.byKind[k] > 0).map((k) => [KIND_LABELS[k], composition.byKind[k]])}
              />
            </>
          )}
          {integrityReport?.status === "evaluated" && (
            <p className="mt-8">
              Integridad: {integrityReport.perNutrient.find((n) => n.nutrient === "kcal")?.daysWithReliableData ?? 0} días con kcal fiables, {integrityReport.provisionalDays} provisionales, {integrityReport.legacyUnlabeledDays} sin etiquetar, {integrityReport.unloggedDays} sin registro (de {integrityReport.windowDays}).
            </p>
          )}
          {integrityGate && (
            <p data-testid="v4-gate">
              Puerta de integridad (EXPERIMENTAL, sin calibrar): <code>{integrityGate.status}</code>. Cota inferior de días fiables y no provisionales:{" "}
              {integrityGate.lowerBoundReliableNonProvisionalDays ?? "—"} de {integrityGate.windowDays}; parámetro experimental {INTEGRITY_POLICY.minReliableNonProvisionalFraction} (fiabilidad diaria {INTEGRITY_POLICY.dailyReliabilityThreshold}, provisional {INTEGRITY_POLICY.provisionalKcalFractionThreshold}). Es una medida distinta de la cobertura del registro y solo puede vetar o anotar.
            </p>
          )}
        </section>
      )}
    </div>
  );
}
