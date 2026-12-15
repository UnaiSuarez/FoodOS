"use client";

// Nutrition V4 (QA) — propuestas con confirmación explícita. Solo se monta para cuentas que el SERVIDOR ha
// habilitado. Nada se aplica sin pulsar «Aplicar ajuste»; el cálculo vive en lib/nutrition-v4-plan.ts y la
// decisión final (base vigente, una sola pendiente, idempotencia) en el servidor.

import { useCallback, useEffect, useRef, useState } from "react";
import { getToday, useFoodOS } from "@/lib/state";
import { remote, type NutritionV4Proposal, type NutritionV4ServerState } from "@/lib/data-layer";
import { useNutritionGoalsRangeState } from "@/lib/nutrition-history";
import { useFoodLogWindowRead } from "@/lib/use-nutrition-comparison-reads";
import { INTAKE_WINDOW_DAYS, WEIGHT_WINDOW_DAYS, windowEndingOn } from "@/lib/nutrition-v4-comparison-inputs";
import { draftV4Proposal, v4EvidenceRows } from "@/lib/nutrition-v4-plan";

type EnabledState = Extract<NutritionV4ServerState, { enabled: true }>;

const WEEKDAYS = ["Lun", "Mar", "Mié", "Jue", "Vie", "Sáb", "Dom"];
const EXPIRED_REASON: Record<string, string> = {
  time: "venció su plazo",
  stale_basis: "tu perfil o tu ajuste cambiaron después de generarla",
  stale_evidence: "tu diario o tus pesajes cambiaron después de generarla",
  v4_toggled: "V4 se deshabilitó o se volvió a habilitar",
};
const signed = (n: number) => (n > 0 ? `+${n}` : String(n));

function describeResolved(p: NutritionV4Proposal): string {
  if (p.status === "accepted") return `La última propuesta (${signed(p.deltaKcal)} kcal/día) está aplicada.`;
  if (p.status === "rejected") return `La última propuesta (${signed(p.deltaKcal)} kcal/día) se rechazó.`;
  return `La última propuesta caducó: ${EXPIRED_REASON[p.statusReason ?? ""] ?? "ya no era válida"}.`;
}

export function NutritionV4ProposalPanel() {
  const { state, mutate, showToast, authUser } = useFoodOS();
  const today = getToday(state);
  const scopeKey = authUser?.id ?? "local";
  const goals = useNutritionGoalsRangeState(scopeKey, today, WEIGHT_WINDOW_DAYS);
  const intakeWindow = windowEndingOn(today, INTAKE_WINDOW_DAYS);
  const windowIds = state.foodLog.filter((e) => e.date >= intakeWindow.startDateKey).map((e) => e.id).sort().join(",");
  const [readCount, setReadCount] = useState(0);
  const foodLogRead = useFoodLogWindowRead(true, scopeKey, intakeWindow, `${readCount}|${windowIds}`);

  const [server, setServer] = useState<EnabledState | null>(null);
  const [refusal, setRefusal] = useState<{ headline: string; reasons: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);

  // La cuenta local converge con el servidor (otra sesión pudo aceptar, o V4 pudo deshabilitarse).
  const account = state.nutritionV4;
  const accountRef = useRef(account);
  accountRef.current = account;
  const refresh = useCallback(async () => {
    try {
      const next = await remote.readNutritionV4State();
      const incoming = next.enabled ? { revision: next.revision, adjustmentKcal: next.adjustmentKcal, lastDecisionOn: next.lastDecisionOn } : null;
      if (JSON.stringify(incoming) !== JSON.stringify(accountRef.current ?? null)) {
        mutate((draft) => { draft.nutritionV4 = incoming; });
      }
      setServer(next.enabled ? next : null);
      setError(null);
    } catch {
      setError("No se pudo leer el estado de V4. Revisa tu conexión y vuelve a intentarlo.");
    }
  }, [mutate]);
  useEffect(() => { void refresh(); }, [refresh]);

  async function run(action: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try { await action(); } finally { busyRef.current = false; setBusy(false); }
  }

  const generate = () => run(async () => {
    setRefusal(null);
    const fresh = await remote.readNutritionV4State().catch(() => null);
    if (!fresh?.enabled) { await refresh(); return; }
    if (fresh.pending) { await refresh(); return; }
    if (goals.status === "loading" || foodLogRead.status === "loading") {
      setRefusal({ headline: "Todavía se están leyendo tus datos.", reasons: ["Vuelve a pulsar en unos segundos."] });
      return;
    }
    const draft = draftV4Proposal({
      state,
      referenceDateKey: today,
      sessionHydrated: true,
      goalsHistory: goals.status === "ready" ? { status: "ready", goalsByDate: goals.goalsByDate } : { status: "error", error: goals.error },
      foodLogEvidence: { mode: "account", read: foodLogRead },
    }, fresh);
    if (!draft.offerable) { setRefusal(draft); setReadCount((n) => n + 1); return; }
    const rows = v4EvidenceRows(state, today);
    const result = await remote.proposeNutritionV4({
      ...draft, basisToken: fresh.basisToken, revision: fresh.revision,
      referenceDateKey: today, food: rows.food, weights: rows.weights,
    });
    if (result.kind === "stale-session") return;
    if (result.kind === "error") showToast(`No se pudo guardar la propuesta: ${result.message}`);
    else if (result.data.status === "evidence_mismatch") {
      setRefusal({
        headline: "Tu diario o tus pesajes no coinciden con los guardados.",
        reasons: ["Espera a que termine de guardarse, recarga la página para leer los cambios de otras sesiones y vuelve a proponer."],
      });
    } else if (!result.data.ok) showToast("Tus datos cambiaron mientras se calculaba. Vuelve a generar la propuesta.");
    await refresh();
  });

  const resolve = (proposal: NutritionV4Proposal, accept: boolean) => run(async () => {
    const result = await remote.resolveNutritionV4(proposal.id, accept, today);
    if (result.kind === "stale-session") return;
    if (result.kind === "error") {
      // La respuesta pudo perderse con el cambio ya guardado: se relee y, si sigue pendiente, repetir es seguro.
      showToast("No se recibió confirmación. Si la propuesta sigue aquí, puedes volver a pulsar: no se aplicará dos veces.");
    } else if (!result.data.ok) {
      const reason = result.data.reason ?? "";
      showToast(
        `La propuesta ya no se puede aplicar: ${EXPIRED_REASON[reason] ?? "se resolvió en otra sesión"}. Tus objetivos no han cambiado.` +
          (reason === "stale_evidence" || reason === "stale_basis" ? " Vuelve a calcular la propuesta." : ""),
      );
    } else {
      showToast(result.data.status === "accepted" ? "Ajuste V4 aplicado." : "Propuesta rechazada.");
    }
    await refresh();
  });

  const pending = server?.pending ?? null;

  return (
    <article className="panel" data-testid="v4-proposals">
      <div className="panel-head">
        <div>
          <p className="eyebrow">Nutrition V4 · QA</p>
          <h2>Propuesta de ajuste</h2>
        </div>
      </div>
      <p className="form-intro">
        Ajuste V4 aplicado: <strong data-testid="v4-adjustment">{signed(state.nutritionV4?.adjustmentKcal ?? 0)}</strong> kcal/día.
        El criterio de calidad del registro (85 %) es experimental.
      </p>
      {error && <p role="alert">{error}</p>}

      {pending ? (
        <div data-testid="v4-pending">
          <p>
            <strong>{signed(pending.deltaKcal)} kcal/día</strong>: la semana pasa de {pending.currentWeeklyKcal} a {pending.proposedWeeklyKcal} kcal.
            Caduca el {new Date(pending.expiresAt).toLocaleDateString("es-ES")}.
          </p>
          {pending.evidence.reasons?.map((reason) => <p key={reason} className="cycle-note">{reason}</p>)}
          <div className="cycle-grid">
            {WEEKDAYS.map((day, i) => (
              <div key={day} className="cycle-day">
                <span>{day}</span>
                <strong>{pending.days[String(i + 1)].kcal}</strong>
                <small>{pending.days[String(i + 1)].protein}/{pending.days[String(i + 1)].carbs}/{pending.days[String(i + 1)].fat}</small>
              </div>
            ))}
          </div>
          <div className="settings-footer">
            <button type="button" className="primary-button" disabled={busy} onClick={() => void resolve(pending, true)}>Aplicar ajuste</button>
            <button type="button" className="secondary-button" disabled={busy} onClick={() => void resolve(pending, false)}>Rechazar</button>
          </div>
        </div>
      ) : (
        <>
          {server?.lastResolved && <p data-testid="v4-last">{describeResolved(server.lastResolved)}</p>}
          {refusal && (
            <div className="nutrition-warn-banner" role="status" data-testid="v4-refusal">
              <strong>{refusal.headline}</strong>
              {refusal.reasons.length > 0 && <ul>{refusal.reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>}
            </div>
          )}
          <div className="settings-footer">
            <button type="button" className="secondary-button" disabled={busy || !server} onClick={() => void generate()}>Revisar y proponer</button>
          </div>
        </>
      )}
    </article>
  );
}
