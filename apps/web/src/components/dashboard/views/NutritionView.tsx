"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { consumeQuickAddSignal } from "@/lib/quick-add-signal";
import type { ActivityLevel, ActivityModelVersion, BodyFatSource, CardioIntensity, CardioType, ConfidenceLevel, DailyTargets, DayAdherenceStatus, EquipmentAccess, ExperienceLevel, GoalMode, MacroPreference, NutritionCalculationSnapshot, NutritionSafetyResult, PhysicalProfile, Sex, StrengthIntensity, TrainingActivityProfile, WeightEntry } from "@foodos/types";
import { Modal } from "@/components/dashboard/Modal";
import { Tabs, TabPanel } from "@/components/ui";
import {
  actions,
  bestRecipe,
  countLowProteinDays,
  findRecipe,
  getConsumedToday,
  getKcalBurnedToday,
  getLatestWeight,
  getProteinRanking,
  getToday,
  getTodayLog,
  useFoodOS,
} from "@/lib/state";
import { adherenceFreshnessNote, describeEvaluableFraction, isNeutralAdherenceStatus, useAdherenceWindow, type AdherenceWindow } from "@/lib/nutrition-history";

const NUTRITION_ADHERENCE_WINDOW_DAYS = 60; // cubre la racha — ver diseño §6
import {
  ACTIVITY_LABELS,
  adjustmentCooldownDaysLeft,
  BODY_FAT_SOURCE_LABELS,
  buildAdjustmentEvidence,
  calcAdaptiveTdee,
  calcIntakeCoverage,
  EQUIPMENT_LABELS,
  EXPERIENCE_LABELS,
  GOAL_DESCRIPTIONS,
  GOAL_LABELS,
  buildCalorieBreakdownExplanation,
  explainPlannedVolumeRisk,
  CARDIO_INTENSITY_EXAMPLES,
  CARDIO_INTENSITY_LABELS,
  CARDIO_TYPE_LABELS,
  STRENGTH_INTENSITY_EXAMPLES,
  STRENGTH_INTENSITY_LABELS,
  calcDailyTargets,
  calcProteinRange,
  calcSummary,
  calcTdeeBreakdown,
  calculateFiberTarget,
  calcWeightTrend,
  estimateTdeeUncertainty,
  evaluateNutritionSafety,
  explainCalorieCycle,
  filterEntriesFromCalibrationStart,
  getAdaptiveDiagnostics,
  isAdjustmentCooldownActive,
  isGymDay,
  isProposalStale,
  isRelevantCalibrationChange,
  MACRO_PREFERENCE_LABELS,
  NUTRITION_ENGINE_VERSION,
  buildAdjustmentProfileFingerprint,
  shouldWarnMuscleGain,
  usesEspenAdjustedWeight,
  validateTrainingActivity,
  weeklyCycle,
} from "@/lib/nutrition";
import { remote } from "@/lib/data-layer";
import { plannedTargets, v4WeekPlan } from "@/lib/nutrition-v4-plan";
import { NutritionV4ProposalPanel } from "@/components/dashboard/NutritionV4ProposalPanel";
import { dateFromKey, dateOffset, eur } from "@/lib/utils";

const WEEKDAYS: Array<{ value: number; label: string }> = [
  { value: 1, label: "L" },
  { value: 2, label: "M" },
  { value: 3, label: "X" },
  { value: 4, label: "J" },
  { value: 5, label: "V" },
  { value: 6, label: "S" },
  { value: 0, label: "D" },
];

/**
 * Objetivos calóricos históricos reales por fecha (nutrition-v3 §2.3) —
 * para que calcIntakeCoverage nunca infiera el target de un día pasado con
 * el perfil ACTUAL. Lee getNutritionGoalsRange (data-layer.ts), que a su vez
 * lee nutrition_goals tal cual está en la base de datos (una fila por
 * fecha, nunca reconstruida). Un día sin fila para esa fecha simplemente no
 * tiene entrada en el Map — nunca se rellena con el objetivo de hoy.
 * `windowDays` se pasa explícito (no una constante compartida) porque los
 * tres consumidores actuales ya usan 28 por separado; si alguno cambiara de
 * ventana no debe arrastrar a los demás.
 */
function useNutritionGoalsHistory(referenceDate: string, windowDays: number): Map<string, number> {
  const [history, setHistory] = useState<Map<string, number>>(new Map());
  useEffect(() => {
    let cancelled = false;
    const fromDateKey = dateOffset(referenceDate, -windowDays);
    remote.getNutritionGoalsRange(fromDateKey, referenceDate).then((rows) => {
      if (cancelled) return;
      setHistory(new Map(rows.map((r) => [r.goalDate, r.kcalTarget])));
    });
    return () => {
      cancelled = true;
    };
  }, [referenceDate, windowDays]);
  return history;
}

/**
 * N16: la sección Nutrición había crecido a 8 paneles apilados verticalmente
 * (ver docs/REVISION_NUTRICION_PR48-52.md) — aquí se organiza el contenido
 * secundario en pestañas. El plan diario (perfil + resumen de hoy) se queda
 * FUERA de las pestañas, a propósito: es lo único que casi todo el mundo
 * quiere ver sin un clic extra, y moverlo a una pestaña "Objetivos" solo
 * habría duplicado ProfileSummary (ya es exactamente ese contenido) sin
 * ganar nada. Por eso hay 3 pestañas, no 4 — "Objetivos" ya está pinned.
 */
type NutritionTab = "hoy" | "peso" | "adaptativo";

export function NutritionView() {
  const { state, mutate, showToast, setMascotMessage } = useFoodOS();
  const [editing, setEditing] = useState(false);
  const [tab, setTab] = useState<NutritionTab>("hoy");
  const [weightAutoFocus, setWeightAutoFocus] = useState(false);

  // E04-04: acción universal "Añadir" → "Registrar peso" navega aquí y deja
  // esta señal — cambia a la pestaña Peso y lleva el foco a su campo (que
  // solo existe una vez esa pestaña está activa, de ahí el estado aparte
  // en vez de enfocar directamente).
  useEffect(() => {
    if (consumeQuickAddSignal("weight")) {
      setTab("peso");
      setWeightAutoFocus(true);
    }
  }, []);

  const showForm = !state.profile || editing;

  return (
    <section className="view">
      <div className="work-grid">
        {showForm ? (
          <ProfileForm
            onSaved={() => {
              setEditing(false);
              setMascotMessage("Perfil guardado. Tus objetivos diarios ya se calculan solos.");
              showToast("Perfil actualizado: objetivos recalculados");
            }}
          />
        ) : (
          <ProfileSummary onEdit={() => setEditing(true)} />
        )}

        <TodayRingPanel />
      </div>

      {state.profile && (
        <>
          {/* E03-14/E18-07: antes tres <button> sueltos sin relación entre
              sí para un lector de pantalla, y sin navegación por flechas —
              ver el comentario de Tabs.tsx para el patrón ARIA completo. */}
          <Tabs
            label="Secciones de Nutrición"
            idPrefix="nutrition"
            tabClassName="nutrition-tab"
            className="nutrition-tabs"
            activeId={tab}
            onChange={(id) => setTab(id as NutritionTab)}
            tabs={[
              { id: "hoy", label: "Hoy" },
              { id: "peso", label: "Peso" },
              { id: "adaptativo", label: "Adaptativo" },
            ]}
          />

          <TabPanel id="hoy" activeId={tab} idPrefix="nutrition">
            <NutritionTodayAdherence />
            <ProteinOptimizerPanel />
          </TabPanel>

          <TabPanel id="peso" activeId={tab} idPrefix="nutrition">
            <WeightPanel autoFocus={weightAutoFocus} />
            <WeightTrendPanel />
            <WeightProjectionPanel />
          </TabPanel>

          <TabPanel id="adaptativo" activeId={tab} idPrefix="nutrition">
            {state.nutritionV4 ? (
              <NutritionV4ProposalPanel />
            ) : (
              <>
                <AdaptiveTdeePanel />
                <AdjustmentProposalPanel />
              </>
            )}
          </TabPanel>
        </>
      )}
    </section>
  );
}

// ---------- Consumido hoy (deriva del diario, vista Registro) ----------

function NutritionToday() {
  const { state, mutate, showToast } = useFoodOS();
  const consumed = getConsumedToday(state);
  const todayLog = getTodayLog(state);
  // E06-14/15: "Reiniciar día" borraba TODO el registro de hoy sin avisar ni
  // dar forma de deshacer — un solo click accidental perdía el diario
  // entero del día. Ahora pide confirmación explícita (explica qué se borra
  // y que el inventario se devuelve) y el toast de después ofrece deshacer,
  // igual que el borrado de una sola entrada.
  const [confirmingReset, setConfirmingReset] = useState(false);
  function resetToday() {
    const prevFoodLog = state.foodLog;
    const prevInventory = state.inventory;
    mutate((draft) => {
      const today = getToday(draft);
      for (const entry of draft.foodLog) {
        if (entry.date === today) actions.returnEntryToInventory(draft, entry);
      }
      draft.foodLog = draft.foodLog.filter((entry) => entry.date !== today);
    });
    showToast("Día nutricional reiniciado", {
      label: "Deshacer",
      onAction: () => mutate((draft) => {
        draft.foodLog = structuredClone(prevFoodLog);
        draft.inventory = structuredClone(prevInventory);
      }),
    });
  }

  return (
    <>
      <div className="nutrition-totals">
        <div>
          <span>kcal</span>
          <strong>{Math.round(consumed.kcal)}</strong>
          <small>de {state.nutrition.kcal}</small>
        </div>
        <div>
          <span>Proteína</span>
          <strong>{Math.round(consumed.protein)}g</strong>
          <small>de {state.nutrition.protein}g</small>
        </div>
        <div>
          <span>Carbos</span>
          <strong>{Math.round(consumed.carbs)}g</strong>
          <small>de {state.nutrition.carbs}g</small>
        </div>
        <div>
          <span>Grasas</span>
          <strong>{Math.round(consumed.fat)}g</strong>
          <small>de {state.nutrition.fat}g</small>
        </div>
      </div>

      <div className="meal-list">
        {todayLog.length ? (
          todayLog.map((entry) => (
            <article key={entry.id} className="meal-item">
              <span className="meal-icon">{entry.source === "inventory" ? "🥕" : "🍽"}</span>
              <div>
                <h3>{entry.name}</h3>
                <p>
                  {entry.time} · {entry.qty != null ? `${entry.qty} ${entry.unit} · ` : ""}
                  {Math.round(entry.kcal)} kcal · {entry.protein}g prot · {entry.carbs}g carb · {entry.fat}g grasa
                </p>
              </div>
              <button
                className="small-action bad"
                onClick={() => {
                  let restored = false;
                  mutate((draft) => {
                    restored = actions.returnEntryToInventory(draft, entry);
                    draft.foodLog = draft.foodLog.filter((candidate) => candidate.id !== entry.id);
                  });
                  showToast(restored ? "Comida eliminada · cantidad devuelta al inventario" : "Comida eliminada");
                }}
              >
                Borrar
              </button>
            </article>
          ))
        ) : (
          <div className="empty">Todavía no has registrado comidas hoy.</div>
        )}
      </div>

      <button
        className="secondary-button"
        disabled={todayLog.length === 0}
        onClick={() => setConfirmingReset(true)}
      >
        Reiniciar día
      </button>

      {confirmingReset && (
        <Modal title="¿Reiniciar el día?" onClose={() => setConfirmingReset(false)}>
          <p className="cycle-note">
            Se borrarán las <strong>{todayLog.length}</strong> comida{todayLog.length !== 1 ? "s" : ""}{" "}
            registradas hoy. Lo que se descontó del inventario al registrarlas se devuelve.
            Podrás deshacerlo justo después, desde el aviso.
          </p>
          <div className="meta-row mt-12">
            <button className="secondary-button" onClick={() => setConfirmingReset(false)}>
              Cancelar
            </button>
            <button
              className="danger-button"
              onClick={() => { setConfirmingReset(false); resetToday(); }}
            >
              Reiniciar día
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}

// ---------- Onboarding / edicion de perfil fisico (PDF §9.1) ----------

function ProfileForm({ onSaved }: { onSaved: () => void }) {
  const { state, mutate, showToast } = useFoodOS();
  const profile = state.profile;
  const [goal, setGoal] = useState<GoalMode>(profile?.goal ?? "recomp");
  const [gymDays, setGymDays] = useState<number[]>(profile?.gymDays ?? [1, 3, 5]);
  const [macroPreference, setMacroPreference] = useState<MacroPreference>(state.macroPreference ?? "balanced");
  const [activityModelVersion, setActivityModelVersion] = useState<ActivityModelVersion>(
    profile?.activityModelVersion ?? "legacy_total_pal"
  );
  const isNewActivityModel = activityModelVersion === "lifestyle_plus_training";
  const defaultTraining = profile?.trainingActivity;
  // nutrition-v3.1: el input de días de solape solo tiene efecto real
  // cuando esta casilla está marcada (ver calcHabitualTrainingBreakdownWithMets)
  // — se deshabilita/oculta cuando no lo está para no dejar que el usuario
  // rellene un número que el cálculo ignoraría en silencio.
  const [strengthIncludesCardio, setStrengthIncludesCardio] = useState<boolean>(
    defaultTraining?.strengthAvgDurationMinIncludesCardio ?? false
  );
  // nutrition-v3.1: controlado para que los ejemplos observables de
  // intensidad (CARDIO_INTENSITY_EXAMPLES) reaccionen en vivo al tipo
  // elegido, no solo al valor guardado la última vez.
  const [cardioTypeSelected, setCardioTypeSelected] = useState<CardioType | "">(defaultTraining?.cardioType ?? "");
  const nutritionGoalsHistory = useNutritionGoalsHistory(getToday(state), 28);

  // Antes este bloqueo (bodyFatRaw && bodyFatChanged && !bodyFatSourceRaw, ver
  // save()) solo se comunicaba con un toast de 2.6s — el guardado se frenaba
  // en silencio y, si el usuario no veía el toast a tiempo, el formulario se
  // quedaba tal cual sin ninguna pista de qué campo lo bloqueaba (parecía que
  // "no se guardaba" sin más). Ahora el campo se marca y el aviso queda fijo
  // junto al select hasta que se corrija.
  const [bodyFatSourceMissing, setBodyFatSourceMissing] = useState(false);
  const bodyFatSourceRef = useRef<HTMLSelectElement>(null);

  // N10: un déficit agresivo (>30% del TDEE) ya no se guarda con solo un
  // toast informativo — se detiene el guardado y se pide una confirmación
  // real, persistente, con el dato concreto delante. pendingConfirm != null
  // mientras esa decisión está pendiente.
  const [pendingConfirm, setPendingConfirm] = useState<{
    next: PhysicalProfile;
    tmb: number;
    tdee: number;
    targets: DailyTargets;
    safety: NutritionSafetyResult;
    trainingActivity?: TrainingActivityProfile;
  } | null>(null);

  /** Escribe el perfil de verdad — solo se llama cuando no hace falta
      confirmación, o después de que el usuario la haya dado explícitamente. */
  function commitSave(
    next: PhysicalProfile,
    tmb: number,
    tdee: number,
    targets: DailyTargets,
    safety: NutritionSafetyResult,
    trainingActivity: TrainingActivityProfile | undefined,
  ) {
    mutate((draft) => {
      draft.profile = next;
      draft.macroPreference = macroPreference;
    });

    // Desglose adaptativo (PR5), solo si ya hay tendencia de peso e ingesta
    // registradas — se guarda como contexto adicional del snapshot, nunca
    // dispara un snapshot por sí solo. Se filtra por la calibración vigente
    // TRAS este guardado (next.adaptiveCalibrationStartedAt): si este mismo
    // guardado acaba de reiniciarla, el desglose ya refleja que apenas hay
    // histórico bajo el nuevo régimen, en vez de mezclar datos de antes.
    const weightLogAtSave = filterEntriesFromCalibrationStart(state.weightLog, next.adaptiveCalibrationStartedAt);
    const weightTrendAtSave = calcWeightTrend(weightLogAtSave, getToday(state));
    const dailyKcalAtSaveMap = new Map<string, number>();
    for (const entry of state.foodLog) {
      dailyKcalAtSaveMap.set(entry.date, (dailyKcalAtSaveMap.get(entry.date) ?? 0) + entry.kcal);
    }
    const dailyKcalAtSave = filterEntriesFromCalibrationStart(
      Array.from(dailyKcalAtSaveMap, ([date, kcal]) => ({ date, kcal })),
      next.adaptiveCalibrationStartedAt
    );
    const coverageAtSave = calcIntakeCoverage(dailyKcalAtSave, getToday(state), 28, nutritionGoalsHistory);
    const adaptiveAtSave = calcAdaptiveTdee({
      initialTdeeKcal: tdee,
      avgIntakeKcal: coverageAtSave?.avgKcal ?? null,
      weightTrend: weightTrendAtSave,
    });

    // Snapshot inmutable de cómo se calculó — solo en este evento explícito
    // (guardar perfil), nunca desde un render. No bloquea el guardado si falla.
    // safety puede llevar confirmedDespiteWarning:true (N10) — queda en el
    // snapshot como constancia de que el aviso no se ignoró en silencio.
    // Decisión explícita (corrección de revisión, P1): MEJOR ESFUERZO — el
    // perfil ya se guardó por separado vía mutate() (gateado); esto es solo
    // trazabilidad, nunca condiciona una mutación posterior.
    void remote.saveNutritionSnapshot({
      calculationVersion: NUTRITION_ENGINE_VERSION,
      triggerReason: profile ? "profile_changed" : "initial_calculation",
      inputSnapshot: {
        age: next.age, sex: next.sex, heightCm: next.heightCm, weightKg: next.weightKg,
        goal: next.goal, activityLevel: next.activityLevel, macroPreference,
        activityModelVersion, trainingActivity,
      },
      restingEnergy: { valueKcal: tmb, method: "mifflin_st_jeor" },
      tdee: {
        valueKcal: tdee,
        ...(adaptiveAtSave.confidence !== "insufficient_data" && { adaptive: adaptiveAtSave }),
      },
      calorieTarget: { kcal: targets.kcal, dayType: targets.dayType },
      macros: {
        kcal: targets.kcal, protein: targets.protein, carbs: targets.carbs, fat: targets.fat,
        fiber: calculateFiberTarget(targets.kcal),
      },
      safety,
    });

    onSaved();
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const parseList = (value: string) =>
      value
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean);
    const bodyFatRaw = String(data.get("bodyFat")).trim();
    const targetWeightRaw = String(data.get("targetWeight")).trim();

    // Procedencia del % graso (nutrition-v3 §2.4/§9): solo se exige fuente
    // para un dato NUEVO — si el % cambia respecto al perfil guardado (o
    // aparece por primera vez). Un % antiguo que el usuario no toca se
    // conserva tal cual, sin forzar retroactivamente una fuente que nunca
    // se pidió cuando se guardó — se queda marcado como procedencia
    // desconocida hasta que el propio usuario lo revise.
    const bodyFatSourceRaw = String(data.get("bodyFatSource") ?? "").trim();
    const nextBodyFatPct = bodyFatRaw ? Number(bodyFatRaw) : null;
    const bodyFatChanged = nextBodyFatPct !== (profile?.bodyFatPct ?? null);

    const cardioTypeRaw = String(data.get("cardioType") ?? "").trim();
    const cardioIntensityRaw = String(data.get("cardioIntensity") ?? "").trim();
    const strengthIntensityRaw = String(data.get("strengthIntensity") ?? "").trim();
    const overlapRaw = String(data.get("cardioOverlapDays") ?? "").trim();

    const trainingActivity: TrainingActivityProfile | undefined = isNewActivityModel
      ? {
          lifestyleActivity: String(data.get("lifestyleActivity")) as ActivityLevel,
          strengthDaysPerWeek: Number(data.get("strengthDays")),
          cardioDaysPerWeek: Number(data.get("cardioDays")),
          strengthAvgDurationMin: Number(data.get("strengthAvgDuration")),
          cardioAvgDurationMin: Number(data.get("cardioAvgDuration")),
          habitualSteps: String(data.get("habitualSteps") ?? "").trim()
            ? Number(data.get("habitualSteps"))
            : null,
          // nutrition-v3.1: sin declarar → undefined, NUNCA "other"+"moderate"
          // como sustituto silencioso (ver CARDIO_MET_UNCONFIRMED).
          cardioType: cardioTypeRaw ? (cardioTypeRaw as CardioType) : undefined,
          cardioIntensity: cardioIntensityRaw ? (cardioIntensityRaw as CardioIntensity) : undefined,
          strengthIntensity: strengthIntensityRaw ? (strengthIntensityRaw as StrengthIntensity) : undefined,
          cardioOverlapDaysPerWeek: overlapRaw ? Number(overlapRaw) : 0,
          strengthAvgDurationMinIncludesCardio: data.get("strengthIncludesCardio") === "on",
          stepsIncludeCardio: data.get("stepsIncludeCardio") === "on",
          isHabitual: data.get("isNewPlan") === "on" ? false : true,
        }
      : undefined;

    if (trainingActivity) {
      const issues = validateTrainingActivity(trainingActivity);
      if (issues.length > 0) {
        alert(issues.join("\n"));
        return;
      }
    }

    const next: PhysicalProfile = {
      age: Number(data.get("age")),
      sex: String(data.get("sex")) as Sex,
      heightCm: Number(data.get("height")),
      weightKg: Number(data.get("weight")),
      bodyFatPct: nextBodyFatPct,
      bodyFatSource: bodyFatSourceRaw
        ? (bodyFatSourceRaw as BodyFatSource)
        : (bodyFatChanged ? null : (profile?.bodyFatSource ?? null)),
      // En el modelo nuevo, activityLevel deja de usarse para calcular el TDEE
      // (ver calcTDEE) — se rellena con la actividad cotidiana declarada solo
      // para que el campo no quede vacío en el resto de la app.
      activityLevel: isNewActivityModel
        ? (trainingActivity!.lifestyleActivity)
        : (String(data.get("activity")) as ActivityLevel),
      goal,
      gymDays,
      allergies: parseList(String(data.get("allergies"))),
      excludedFoods: parseList(String(data.get("excluded"))),
      targetWeightKg: targetWeightRaw ? Number(targetWeightRaw) : undefined,
      experienceLevel: (data.get("experienceLevel") as ExperienceLevel) || undefined,
      equipmentAccess: (data.get("equipmentAccess") as EquipmentAccess) || undefined,
      activityModelVersion,
      trainingActivity,
      // Se conservan salvo que este guardado dispare un reinicio de
      // calibración más abajo — antes de PR9 este objeto ni siquiera
      // incluía adaptiveKcalOffsetKcal, así que guardar el perfil borraba
      // en silencio cualquier ajuste adaptativo ya aceptado.
      adaptiveKcalOffsetKcal: profile?.adaptiveKcalOffsetKcal ?? 0,
      adaptiveCalibrationStartedAt: profile?.adaptiveCalibrationStartedAt ?? null,
      lastTargetChangedAt: profile?.lastTargetChangedAt ?? null,
      // nutrition-v3.1: guardar el perfil (con cualquier cambio) siempre deja
      // el motor al día — evita que ProfileSummary tenga que disparar la
      // transición de calibración justo después de un guardado explícito.
      lastCalculationEngineVersion: NUTRITION_ENGINE_VERSION,
    };

    // Reinicia la calibración adaptativa si este guardado cambia objetivo,
    // actividad o modelo de actividad: el histórico de peso/ingesta previo ya
    // no representa el nuevo régimen (ver N5). No se toca por cambios de
    // peso o preferencia de macros — esos no invalidan la ventana adaptativa.
    if (isRelevantCalibrationChange(profile ?? null, next)) {
      const changeDate = getToday(state);
      next.adaptiveCalibrationStartedAt = changeDate;
      next.lastTargetChangedAt = changeDate;
    }

    // ── Guardarraíles de seguridad ──────────────────────────────────────────
    const { tmb, tdee } = calcSummary(next);
    const gymTodayForNext = isGymDay(next, dateFromKey(getToday(state)));
    const targets = calcDailyTargets(next, gymTodayForNext, macroPreference);
    const safety = evaluateNutritionSafety({
      targetKcal: targets.kcal,
      estimatedTdeeKcal: tdee,
      restingEnergyKcal: tmb,
    });
    // Edad mínima del motor adulto (nutrition-v3 §2.2) — no basta con el
    // min="18" del input: alguien puede enviar el form saltándose la
    // validación HTML5 (herramientas de desarrollador, autocompletar con un
    // valor viejo antes del cambio de mínimo, etc.). Sin este guardarraíl
    // explícito, ese perfil se guardaría igual.
    if (next.age < 18) {
      showToast("FoodOS calcula objetivos para adultos (18+) — revisa la edad introducida.");
      return;
    }
    // % graso nuevo o modificado sin procedencia (nutrition-v3 §2.4/§9) —
    // un dato antiguo sin fuente NO dispara esto (bodyFatChanged es false
    // si el usuario no tocó el campo). El toast por sí solo pasaba
    // desapercibido y el guardado se frenaba sin ninguna pista visible junto
    // al campo — ahora además se marca el select y se le lleva el foco.
    if (bodyFatRaw && bodyFatChanged && !bodyFatSourceRaw) {
      setBodyFatSourceMissing(true);
      bodyFatSourceRef.current?.focus();
      showToast("Indica de dónde viene tu % de grasa (báscula, DEXA, plicómetro...) — es un dato nuevo.");
      return;
    }
    setBodyFatSourceMissing(false);
    if (!safety.automaticPlanAllowed) {
      showToast("Ese objetivo queda por debajo de 800 kcal — revisa peso/altura/edad o consulta a un profesional.");
      return;
    }
    if (safety.warnings.includes("below_resting_energy")) {
      showToast("El objetivo queda por debajo de tu TMB estimada — no es peligroso por sí solo, pero merece revisión.");
    }

    // N10: un déficit agresivo detiene el guardado y pide confirmación real
    // (diálogo persistente, no un toast) — antes se avisaba y se guardaba
    // igual, así que "requiresConfirmation" nunca llegaba a exigir nada.
    if (safety.requiresConfirmation) {
      setPendingConfirm({ next, tmb, tdee, targets, safety, trainingActivity });
      return;
    }

    commitSave(next, tmb, tdee, targets, safety, trainingActivity);
  }

  return (
    <>
    <form className="panel form-panel" onSubmit={save}>
      <p className="eyebrow">{profile ? "Editar perfil" : "Configura tu perfil"}</p>
      <h2>{profile ? "Tu perfil físico" : "Cuéntanos tu objetivo"}</h2>
      <p className="form-intro">
        Con estos datos FoodOS calcula tus calorías y macros diarios (fórmula Mifflin-St Jeor) y los
        ajusta cada día según si entrenas o descansas.
      </p>

      <div className="form-grid">
        <label>
          Edad
          {/* Sin valor por defecto (N9): un dato inventado (25 años) podía
              guardarse sin que el usuario lo notara. Al editar sí se muestra
              el valor ya guardado — eso no es un dato inventado. */}
          <input name="age" type="number" min="18" max="100" required defaultValue={profile?.age} placeholder="ej. 28" />
        </label>
        <label>
          Sexo biológico
          <select name="sex" defaultValue={profile?.sex ?? ""} required>
            {!profile && <option value="" disabled>Elige una opción</option>}
            <option value="male">Hombre</option>
            <option value="female">Mujer</option>
          </select>
        </label>
        <label>
          Altura (cm)
          <input name="height" type="number" min="120" max="230" required defaultValue={profile?.heightCm} placeholder="ej. 175" />
        </label>
        <label>
          Peso (kg)
          <input name="weight" type="number" min="35" max="250" step="0.1" required defaultValue={profile?.weightKg} placeholder="ej. 75" />
        </label>
        <label>
          % graso <small>(opcional)</small>
          <input name="bodyFat" type="number" min="3" max="60" step="0.1" defaultValue={profile?.bodyFatPct ?? ""} placeholder="—" />
        </label>
        <label>
          Procedencia del % graso <small>(obligatoria solo si cambias el % de arriba)</small>
          {/* nutrition-v3 §2.4/§9: si ya tenías un % guardado de antes y no
              lo tocas, no se exige fuente — se mantiene marcado como
              procedencia desconocida hasta que lo revises tú mismo (ver
              validación en save()). Solo es obligatoria para un dato NUEVO. */}
          <select
            ref={bodyFatSourceRef}
            name="bodyFatSource"
            defaultValue={profile?.bodyFatSource ?? ""}
            aria-invalid={bodyFatSourceMissing}
            className={bodyFatSourceMissing ? "field-error" : ""}
            onChange={() => setBodyFatSourceMissing(false)}
          >
            <option value="">
              {profile?.bodyFatPct != null && !profile?.bodyFatSource ? "Desconocida (dato antiguo)" : "—"}
            </option>
            {(Object.keys(BODY_FAT_SOURCE_LABELS) as BodyFatSource[]).map((source) => (
              <option key={source} value={source}>
                {BODY_FAT_SOURCE_LABELS[source]}
              </option>
            ))}
          </select>
          {bodyFatSourceMissing && (
            <small role="alert" className="field-error-text">
              Falta indicar de dónde viene el % de grasa nuevo — sin esto no se guarda.
            </small>
          )}
        </label>
        <label>
          Peso objetivo kg <small>(opcional)</small>
          <input name="targetWeight" type="number" min="30" max="250" step="0.1" defaultValue={profile?.targetWeightKg ?? ""} placeholder="—" />
        </label>
        <label>
          Preferencia de grasa/carbos
          <select
            name="macroPreference"
            value={macroPreference}
            onChange={(e) => setMacroPreference(e.target.value as MacroPreference)}
          >
            {(Object.keys(MACRO_PREFERENCE_LABELS) as MacroPreference[]).map((pref) => (
              <option key={pref} value={pref}>
                {MACRO_PREFERENCE_LABELS[pref]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Experiencia entrenando <small>(para el asistente de rutinas IA)</small>
          <select name="experienceLevel" defaultValue={profile?.experienceLevel ?? "intermediate"}>
            {(Object.keys(EXPERIENCE_LABELS) as ExperienceLevel[]).map((level) => (
              <option key={level} value={level}>
                {EXPERIENCE_LABELS[level]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Material disponible <small>(para el asistente de rutinas IA)</small>
          <select name="equipmentAccess" defaultValue={profile?.equipmentAccess ?? "full_gym"}>
            {(Object.keys(EQUIPMENT_LABELS) as EquipmentAccess[]).map((level) => (
              <option key={level} value={level}>
                {EQUIPMENT_LABELS[level]}
              </option>
            ))}
          </select>
        </label>
      </div>

      <fieldset className="activity-model-section">
        <legend>Actividad y entrenamiento</legend>
        <div className="activity-model-toggle">
          <button
            type="button"
            className={`activity-model-option ${!isNewActivityModel ? "active" : ""}`}
            onClick={() => setActivityModelVersion("legacy_total_pal")}
          >
            <strong>Clásico</strong>
            <small>Un solo nivel combina tu día a día y el entreno.</small>
          </button>
          <button
            type="button"
            className={`activity-model-option ${isNewActivityModel ? "active" : ""}`}
            onClick={() => setActivityModelVersion("lifestyle_plus_training")}
          >
            <strong>Nuevo (beta)</strong>
            <small>Declara tu día a día y tu entreno por separado — más preciso.</small>
          </button>
        </div>

        {!isNewActivityModel ? (
          <label className="activity-legacy-field">
            Nivel de actividad
            <select name="activity" defaultValue={profile?.activityLevel ?? ""} required>
              {!profile && <option value="" disabled>Elige una opción</option>}
              {(Object.keys(ACTIVITY_LABELS) as ActivityLevel[]).map((level) => (
                <option key={level} value={level}>
                  {ACTIVITY_LABELS[level]}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <div className="activity-new-model">
            <p className="activity-model-note">
              Así separamos cuánto te mueves fuera del gimnasio de cuánto entrenas — útil si tienes
              un trabajo sedentario pero entrenas duro, o al revés.
            </p>
            <div className="form-grid compact">
              <label>
                Actividad cotidiana <small>(sin contar el entreno)</small>
                <select name="lifestyleActivity" defaultValue={defaultTraining?.lifestyleActivity ?? ""} required>
                  {!defaultTraining && <option value="" disabled>Elige una opción</option>}
                  {(Object.keys(ACTIVITY_LABELS) as ActivityLevel[]).map((level) => (
                    <option key={level} value={level}>
                      {ACTIVITY_LABELS[level]}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Días de fuerza/semana
                {/* Sin valor por defecto (N9): "3 días" sin que el usuario lo
                    tocara podía sumar gasto de entreno inventado al TDEE. */}
                <input
                  name="strengthDays"
                  type="number"
                  min="0"
                  max="7"
                  required
                  defaultValue={defaultTraining?.strengthDaysPerWeek}
                  placeholder="ej. 3"
                />
              </label>
              <label>
                Días de cardio/semana
                <input
                  name="cardioDays"
                  type="number"
                  min="0"
                  max="7"
                  required
                  defaultValue={defaultTraining?.cardioDaysPerWeek}
                  placeholder="ej. 0"
                />
              </label>
              {defaultTraining?.legacyDurationUnconfirmed && (
                <small role="status">
                  ⚠️ Estas dos duraciones se rellenaron automáticamente a
                  partir de tu valor anterior (fuerza y cardio compartían el
                  mismo campo) — revísalas y ajústalas si no son iguales en
                  realidad. Al guardar quedan confirmadas.
                </small>
              )}
              <label>
                {strengthIncludesCardio
                  ? "Duración media — visita TOTAL al gimnasio, cardio incluido (min)"
                  : "Duración media — sesión de fuerza EN EXCLUSIVA, sin contar el cardio (min)"}
                {/* nutrition-v3.1: qué significa este número cambia según la
                    casilla de abajo — aclarado aquí en vez de dejar que el
                    usuario adivine si "60 min" incluye o no el cardio. */}
                <input
                  name="strengthAvgDuration"
                  type="number"
                  min="10"
                  max="240"
                  required
                  defaultValue={defaultTraining?.strengthAvgDurationMin}
                  placeholder="ej. 60"
                />
              </label>
              <label>
                Duración media — sesión de cardio (min)
                {/* Separada de fuerza (nutrition-v3 §2.1): un único input
                    compartido hacía que "5 días fuerza + 5 días cardio +
                    60 min" se interpretara como 600 min/semana en vez de
                    sesiones combinadas de 60 min. */}
                <input
                  name="cardioAvgDuration"
                  type="number"
                  min="10"
                  max="240"
                  required
                  defaultValue={defaultTraining?.cardioAvgDurationMin}
                  placeholder="ej. 30"
                />
              </label>
              <label>
                Pasos diarios habituales <small>(opcional — todavía no afecta al cálculo, ver abajo)</small>
                <input
                  name="habitualSteps"
                  type="number"
                  min="0"
                  max="40000"
                  placeholder="—"
                  defaultValue={defaultTraining?.habitualSteps ?? ""}
                />
              </label>
              {/* nutrition-v3.1: tipo/intensidad de cardio. Sin rellenar →
                  el cálculo usa un MET "sin confirmar" propio (más bajo que
                  el 7.0 fijo de antes), NUNCA "Otro"+"Moderada" como
                  sustituto silencioso — por eso ninguno tiene valor por
                  defecto. */}
              <label>
                Tipo de cardio <small>(opcional — sin elegir, se trata como "sin confirmar")</small>
                <select
                  name="cardioType"
                  value={cardioTypeSelected}
                  onChange={(e) => setCardioTypeSelected(e.target.value as CardioType | "")}
                >
                  <option value="">Sin especificar</option>
                  {(Object.keys(CARDIO_TYPE_LABELS) as CardioType[]).map((type) => (
                    <option key={type} value={type}>{CARDIO_TYPE_LABELS[type]}</option>
                  ))}
                </select>
              </label>
              <label>
                Intensidad de cardio <small>("talk test" + ejemplo orientativo — elige tipo primero)</small>
                <select name="cardioIntensity" defaultValue={defaultTraining?.cardioIntensity ?? ""}>
                  <option value="">Sin especificar</option>
                  {(Object.keys(CARDIO_INTENSITY_LABELS) as CardioIntensity[]).map((level) => (
                    <option key={level} value={level}>
                      {CARDIO_INTENSITY_LABELS[level]}
                      {cardioTypeSelected ? ` (${CARDIO_INTENSITY_EXAMPLES[cardioTypeSelected][level]})` : ""}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Intensidad de fuerza <small>(opcional — sin elegir, se asume "general", 3.5 MET)</small>
                <select name="strengthIntensity" defaultValue={defaultTraining?.strengthIntensity ?? ""}>
                  <option value="">Sin especificar (general, 3.5 MET)</option>
                  {(Object.keys(STRENGTH_INTENSITY_LABELS) as StrengthIntensity[]).map((level) => (
                    <option key={level} value={level}>
                      {STRENGTH_INTENSITY_LABELS[level]} ({STRENGTH_INTENSITY_EXAMPLES[level]})
                    </option>
                  ))}
                </select>
              </label>
              <label className="checkbox-label">
                <input
                  name="strengthIncludesCardio"
                  type="checkbox"
                  checked={strengthIncludesCardio}
                  onChange={(e) => setStrengthIncludesCardio(e.target.checked)}
                />
                Los días de solape, la duración de fuerza es el total de la visita (el cardio va incluido dentro, no es tiempo adicional)
              </label>
              {strengthIncludesCardio && (
                <label>
                  Días/semana en que cardio y fuerza coinciden en la misma sesión
                  {/* nutrition-v3.1: solo se muestra/tiene efecto con la
                      casilla de arriba marcada — sin ella, este número no
                      cambiaría nada en el cálculo (ver
                      calcHabitualTrainingBreakdownWithMets), así que
                      mostrarlo igualmente invitaría a rellenar un dato
                      inerte. */}
                  <input
                    name="cardioOverlapDays"
                    type="number"
                    min="0"
                    max="7"
                    placeholder="0"
                    defaultValue={defaultTraining?.cardioOverlapDaysPerWeek ?? 0}
                  />
                </label>
              )}
              <label className="checkbox-label">
                <input
                  name="stepsIncludeCardio"
                  type="checkbox"
                  defaultChecked={defaultTraining?.stepsIncludeCardio ?? false}
                />
                Mis pasos diarios habituales ya incluyen este cardio
              </label>
              <label className="checkbox-label">
                <input
                  name="isNewPlan"
                  type="checkbox"
                  defaultChecked={defaultTraining?.isHabitual === false}
                />
                Es un plan que empiezo ahora, todavía no es una rutina habitual confirmada
              </label>
            </div>
            {/* N8: se captura para un futuro modelo que evite doble conteo
                con la actividad cotidiana, pero hoy no entra en ningún
                cálculo — sin esto, el usuario podía asumir que rellenarlo
                cambiaba su TDEE. */}
            <p className="activity-model-note">
              📌 Los pasos diarios se guardan como referencia — <strong>todavía no afectan</strong> a tu
              cálculo de calorías. Los tendremos en cuenta más adelante, evitando contar dos veces el
              mismo movimiento si ya está incluido en tu actividad cotidiana.
            </p>
          </div>
        )}
      </fieldset>

      <fieldset className="goal-options">
        <legend>Objetivo corporal</legend>
        {(Object.keys(GOAL_LABELS) as GoalMode[]).map((mode) => (
          <button
            key={mode}
            type="button"
            className={`goal-option ${goal === mode ? "active" : ""}`}
            onClick={() => setGoal(mode)}
          >
            <strong>{GOAL_LABELS[mode]}</strong>
            <small>{GOAL_DESCRIPTIONS[mode]}</small>
          </button>
        ))}
      </fieldset>

      <fieldset className="gym-days">
        <legend>Días de entrenamiento</legend>
        <div className="day-toggles">
          {WEEKDAYS.map((day) => (
            <button
              key={day.value}
              type="button"
              className={`day-toggle ${gymDays.includes(day.value) ? "active" : ""}`}
              aria-pressed={gymDays.includes(day.value)}
              onClick={() =>
                setGymDays((current) =>
                  current.includes(day.value)
                    ? current.filter((value) => value !== day.value)
                    : [...current, day.value]
                )
              }
            >
              {day.label}
            </button>
          ))}
        </div>
      </fieldset>

      <div className="form-grid compact">
        <label>
          Alergias <small>(separadas por comas)</small>
          <input name="allergies" placeholder="lactosa, frutos secos" defaultValue={profile?.allergies.join(", ") ?? ""} />
        </label>
        <label>
          Alimentos que no quieres <small>(separados por comas)</small>
          <input name="excluded" placeholder="cilantro, hígado" defaultValue={profile?.excludedFoods.join(", ") ?? ""} />
        </label>
      </div>

      <button className="primary-button" type="submit">
        {profile ? "Guardar cambios" : "Calcular mis objetivos"}
      </button>
    </form>

    {pendingConfirm && (
      <Modal title="Revisa tu déficit antes de continuar" onClose={() => setPendingConfirm(null)}>
        <p className="cycle-note">
          Este objetivo ({pendingConfirm.targets.kcal} kcal/día) equivale aproximadamente al{" "}
          <strong>{Math.round((pendingConfirm.targets.kcal / pendingConfirm.tdee) * 100)}%</strong> de tu
          mantenimiento estimado ({pendingConfirm.tdee} kcal/día) — un déficit superior al 30% se considera
          agresivo. No es peligroso por sí solo, pero conviene revisarlo antes de seguir: comprueba que edad,
          peso, altura y actividad son correctos, o consulta con un profesional si mantienes este ritmo mucho
          tiempo.
        </p>
        <div className="meta-row mt-12">
          <button className="secondary-button" onClick={() => setPendingConfirm(null)}>
            ← Revisar los datos
          </button>
          <button
            className="primary-button"
            onClick={() => {
              const { next, tmb, tdee, targets, safety, trainingActivity } = pendingConfirm;
              commitSave(next, tmb, tdee, targets, { ...safety, confirmedDespiteWarning: true }, trainingActivity);
              setPendingConfirm(null);
            }}
          >
            Guardar de todos modos
          </button>
        </div>
      </Modal>
    )}
    </>
  );
}

// ---------- Historial de peso (Feature 1) ----------

function WeightPanel({ autoFocus }: { autoFocus?: boolean }) {
  const { state, mutate, showToast } = useFoodOS();
  const latest = getLatestWeight(state);
  const today = getToday(state);
  const target = state.profile?.targetWeightKg;
  const [inputKg, setInputKg] = useState(String(latest?.kg ?? state.profile?.weightKg ?? ""));

  const sorted = [...state.weightLog].sort((a, b) => a.date.localeCompare(b.date)).slice(-30);

  return (
    <article className="panel weight-panel-section">
      <div className="panel-head">
        <div>
          <p className="eyebrow">Evolución</p>
          <h2>Peso corporal</h2>
        </div>
        <div className="weight-log-form">
          <input
            type="number"
            min="30"
            max="250"
            step="0.1"
            value={inputKg}
            onChange={(e) => setInputKg(e.target.value)}
            placeholder="kg de hoy"
            aria-label="Peso de hoy en kilogramos"
            className="weight-input"
            autoFocus={autoFocus}
          />
          <button
            className="secondary-button"
            onClick={() => {
              const kg = parseFloat(inputKg);
              if (!kg || kg < 30 || kg > 300) return;
              mutate((draft) => actions.logWeight(draft, kg));
              showToast(`Peso registrado: ${kg} kg`);
            }}
          >
            Guardar hoy
          </button>
        </div>
      </div>

      {sorted.length >= 2 ? (
        <WeightChart entries={sorted} target={target} />
      ) : (
        <p className="empty">Registra tu peso al menos 2 días para ver la gráfica.</p>
      )}

      {latest && (
        <div className="meta-row" style={{ marginTop: 10 }}>
          <span className="badge green">
            Último: {latest.kg} kg ({latest.date === today ? "hoy" : latest.date})
          </span>
          {target && (
            <span className="badge amber">
              Objetivo: {target} kg (
              {latest.kg > target
                ? `faltan ${Math.round((latest.kg - target) * 10) / 10} kg`
                : latest.kg < target
                  ? `+${Math.round((target - latest.kg) * 10) / 10} kg por ganar`
                  : "¡objetivo alcanzado! ✓"}
              )
            </span>
          )}
        </div>
      )}
    </article>
  );
}

function WeightChart({ entries, target }: { entries: WeightEntry[]; target?: number }) {
  const weights = entries.map((e) => e.kg);
  const all = target ? [...weights, target] : weights;
  const minKg = Math.min(...all) - 0.8;
  const maxKg = Math.max(...all) + 0.8;
  const range = maxKg - minKg || 1;
  const W = 500, H = 90;

  const xOf = (i: number) => (i / Math.max(entries.length - 1, 1)) * W;
  const yOf = (kg: number) => H - ((kg - minKg) / range) * H;

  const linePath = entries
    .map((e, i) => `${i === 0 ? "M" : "L"}${xOf(i).toFixed(1)},${yOf(e.kg).toFixed(1)}`)
    .join(" ");

  const last = entries[entries.length - 1];

  // E18-12: role="img" hace que un lector de pantalla trate todo el <svg>
  // como una sola imagen opaca — ni siquiera los <text> con el peso final
  // se anuncian, solo el aria-label. Un resumen en texto real (visualmente
  // oculto, el badge "Último: X kg" de abajo ya cubre lo visible) le da el
  // mismo dato que transmite la forma de la línea: de dónde a dónde y
  // cuánto ha cambiado en el periodo mostrado.
  const first = entries[0];
  const deltaKg = Math.round((last.kg - first.kg) * 10) / 10;
  const chartSummary =
    `De ${first.kg} kg (${first.date}) a ${last.kg} kg (${last.date}): ` +
    `${deltaKg > 0 ? "+" : ""}${deltaKg} kg en ${entries.length} mediciones` +
    (target ? `. Objetivo: ${target} kg.` : ".");

  return (
    <>
    <svg viewBox={`0 0 ${W} ${H}`} className="weight-chart" role="img" aria-label="Evolución del peso" aria-describedby="weight-chart-summary">
      {/* Área bajo la línea */}
      <path
        d={`${linePath} L${xOf(entries.length - 1).toFixed(1)},${H} L0,${H} Z`}
        fill="rgba(74,222,128,0.07)"
      />
      {/* Línea de objetivo */}
      {target && (
        <line
          x1="0" y1={yOf(target)} x2={W} y2={yOf(target)}
          stroke="var(--amber)" strokeWidth="1.2" strokeDasharray="5 3"
        />
      )}
      {/* Línea de peso */}
      <path d={linePath} fill="none" stroke="var(--green)" strokeWidth="2" strokeLinejoin="round" />
      {/* Punto final */}
      <circle cx={xOf(entries.length - 1)} cy={yOf(last.kg)} r="4" fill="var(--green)" />
      <text
        x={Math.min(xOf(entries.length - 1), W - 30)}
        y={yOf(last.kg) - 7}
        textAnchor="middle"
        fill="var(--green)"
        fontSize="11"
        fontWeight="600"
      >
        {last.kg} kg
      </text>
      {/* Etiqueta objetivo */}
      {target && (
        <text x={W - 2} y={yOf(target) - 4} textAnchor="end" fill="var(--amber)" fontSize="9">
          objetivo {target} kg
        </text>
      )}
    </svg>
    <p id="weight-chart-summary" className="sr-only">{chartSummary}</p>
    </>
  );
}

// ---------- Tendencia de peso suavizada (solo informativa, PR4) ----------

const TREND_CONFIDENCE_LABELS: Record<ConfidenceLevel, string> = {
  low: "Baja",
  moderate: "Moderada",
  high: "Alta",
};

function WeightTrendPanel() {
  const { state } = useFoodOS();
  const trend = calcWeightTrend(state.weightLog, getToday(state));

  if (!trend) {
    return (
      <article className="panel">
        <div className="panel-head">
          <div>
            <p className="eyebrow">Tendencia</p>
            <h2>Peso suavizado</h2>
          </div>
        </div>
        <p className="empty">
          Registra tu peso al menos 3 días (dentro de las últimas 4 semanas) para ver tu tendencia suavizada.
        </p>
      </article>
    );
  }

  const isLoss = trend.weeklyChangeKg < 0;
  const isFlat = Math.abs(trend.weeklyChangeKg) < 0.05;
  const confidenceBadge = trend.confidence === "high" ? "green" : trend.confidence === "moderate" ? "amber" : "";

  return (
    <article className="panel">
      <div className="panel-head">
        <div>
          <p className="eyebrow">Tendencia · {trend.validMeasurements} mediciones (últimas 4 semanas)</p>
          <h2>Peso suavizado</h2>
        </div>
        <span className={`badge ${confidenceBadge}`}>Confianza: {TREND_CONFIDENCE_LABELS[trend.confidence]}</span>
      </div>
      <div className="nutrition-totals">
        <div>
          <span>Registrado</span>
          <strong>{trend.latestWeightKg} kg</strong>
          <small>último dato tal cual</small>
        </div>
        <div>
          <span>Tendencia</span>
          <strong>{trend.trendWeightKg} kg</strong>
          <small>suavizado (mediana + EWMA)</small>
        </div>
        <div>
          <span>Cambio estimado</span>
          <strong>
            {isFlat ? "≈0" : `${isLoss ? "−" : "+"}${Math.abs(trend.weeklyChangeKg).toFixed(2)}`} kg
          </strong>
          <small>
            por semana ({trend.weeklyChangePercent >= 0 ? "+" : ""}
            {trend.weeklyChangePercent}%)
          </small>
        </div>
      </div>
      <p className="cycle-note">
        Este dato es solo informativo — todavía no ajusta tu objetivo de calorías.
      </p>
    </article>
  );
}

// ---------- TDEE adaptativo pasivo (solo informativo, PR5) ----------

const ADAPTIVE_TDEE_WINDOW_DAYS = 28;

function AdaptiveTdeePanel() {
  const { state } = useFoodOS();
  const profile = state.profile!;
  const today = getToday(state);
  const { tdee: initialTdeeKcal } = calcSummary(profile);
  // Target real por fecha (nutrition-v3 §2.3) — antes se usaba el objetivo
  // de HOY aplicado a los ~28 días de la ventana por igual; un día de
  // descanso en el histórico se evaluaba contra el objetivo de un día de
  // gym (o al revés) si el tipo de día no coincidía con hoy.
  const nutritionGoalsHistory = useNutritionGoalsHistory(today, ADAPTIVE_TDEE_WINDOW_DAYS);
  // Filtrado por calibración (PR9): tras cambiar objetivo/actividad, el
  // histórico previo ya no representa el régimen actual — ver N5.
  const calibrationFloor = profile.adaptiveCalibrationStartedAt ?? null;
  const weightLogForAdaptive = filterEntriesFromCalibrationStart(state.weightLog, calibrationFloor);
  const weightTrend = calcWeightTrend(weightLogForAdaptive, today);

  const dailyKcalByDate = new Map<string, number>();
  for (const entry of state.foodLog) {
    dailyKcalByDate.set(entry.date, (dailyKcalByDate.get(entry.date) ?? 0) + entry.kcal);
  }
  const dailyKcal = filterEntriesFromCalibrationStart(
    Array.from(dailyKcalByDate, ([date, kcal]) => ({ date, kcal })),
    calibrationFloor
  );
  const coverage = calcIntakeCoverage(dailyKcal, today, ADAPTIVE_TDEE_WINDOW_DAYS, nutritionGoalsHistory);

  const adaptive = calcAdaptiveTdee({
    initialTdeeKcal,
    avgIntakeKcal: coverage?.avgKcal ?? null,
    weightTrend,
  });

  if (adaptive.confidence === "insufficient_data") {
    return (
      <article className="panel">
        <div className="panel-head">
          <div>
            <p className="eyebrow">TDEE adaptativo (beta)</p>
            <h2>Mantenimiento real estimado</h2>
          </div>
        </div>
        <p className="empty">
          Registra tu peso y tus comidas durante unas semanas para ver una estimación de tu
          mantenimiento real basada en datos, no solo en la fórmula.
        </p>
      </article>
    );
  }

  const confidenceBadge = adaptive.confidence === "high" ? "green" : adaptive.confidence === "moderate" ? "amber" : "";

  return (
    <article className="panel">
      <div className="panel-head">
        <div>
          <p className="eyebrow">
            TDEE adaptativo (beta) · cobertura {coverage ? Math.round(coverage.coverageFraction * 100) : 0}%
          </p>
          <h2>Mantenimiento real estimado</h2>
        </div>
        <span className={`badge ${confidenceBadge}`}>Confianza: {TREND_CONFIDENCE_LABELS[adaptive.confidence]}</span>
      </div>
      <div className="nutrition-totals">
        <div>
          <span>Fórmula</span>
          <strong>{adaptive.initialKcal}</strong>
          {/* N15: Mifflin-St Jeor solo calcula la TMB (reposo) — este número
              ya incluye el factor de actividad, así que atribuirlo solo a
              la fórmula del metabolismo basal inducía a error. */}
          <small title="TMB (Mifflin-St Jeor) × tu factor de actividad declarado — no es solo la fórmula del metabolismo basal.">
            kcal (TMB + actividad)
          </small>
        </div>
        <div>
          <span>Observado</span>
          <strong>{adaptive.observedKcal}</strong>
          <small>ingesta real vs. peso real</small>
        </div>
        <div>
          <span>Combinado</span>
          <strong>{adaptive.combinedKcal}</strong>
          <small>mantenimiento adaptativo</small>
        </div>
      </div>
      <p className="cycle-note">
        Tu mantenimiento adaptativo estimado es de {adaptive.combinedKcal} kcal. Todavía no ha
        modificado tu objetivo diario.
      </p>
      {adaptive.warnings.includes("tdee_estimates_strongly_disagree") && (
        <div className="nutrition-warn-banner">
          ⚠ Tu ingesta real y tu tendencia de peso implican un mantenimiento muy distinto al de la
          fórmula (más de un 30% de diferencia). Puede deberse a registros incompletos, retención
          de agua, creatina u otro factor puntual — de momento no se generan propuestas de ajuste
          hasta que los datos se estabilicen.
        </div>
      )}
    </article>
  );
}

// ---------- Propuestas de ajuste adaptativo (PR6) ----------

function AdjustmentProposalPanel() {
  const { state, mutate, showToast } = useFoodOS();
  const profile = state.profile!;
  const today = getToday(state);
  const gymToday = isGymDay(profile, dateFromKey(today));
  const pending = state.pendingAdjustmentProposal ?? null;

  const { tmb, tdee: initialTdeeKcal } = calcSummary(profile);
  // Filtrado por calibración (PR9) — mismo criterio que AdaptiveTdeePanel.
  const calibrationFloor = profile.adaptiveCalibrationStartedAt ?? null;
  const weightLogForAdaptive = filterEntriesFromCalibrationStart(state.weightLog, calibrationFloor);
  const weightTrend = calcWeightTrend(weightLogForAdaptive, today);
  const dailyKcalByDate = new Map<string, number>();
  for (const entry of state.foodLog) {
    dailyKcalByDate.set(entry.date, (dailyKcalByDate.get(entry.date) ?? 0) + entry.kcal);
  }
  const dailyKcalForAdaptive = filterEntriesFromCalibrationStart(
    Array.from(dailyKcalByDate, ([date, kcal]) => ({ date, kcal })),
    calibrationFloor
  );
  const currentTargets = calcDailyTargets(profile, gymToday, state.macroPreference);
  // Target real por fecha (nutrition-v3 §2.3) — mismo criterio que
  // AdaptiveTdeePanel: nunca evaluar el histórico contra el objetivo de hoy.
  const nutritionGoalsHistory = useNutritionGoalsHistory(today, 28);
  const coverage = calcIntakeCoverage(dailyKcalForAdaptive, today, 28, nutritionGoalsHistory);
  // Diagnóstico únicamente (7700) — se sigue mostrando, nunca decide.
  const adaptive = calcAdaptiveTdee({ initialTdeeKcal, avgIntakeKcal: coverage?.avgKcal ?? null, weightTrend });

  const cooldownDaysLeft = pending ? 0 : adjustmentCooldownDaysLeft(state.lastAdjustmentDecisionAt ?? null, today);
  const inCooldown = !pending && isAdjustmentCooldownActive(state.lastAdjustmentDecisionAt ?? null, today);

  // Adaptive v3 (docs/NUTRITION_V3_DECISIONES.md §6.5): fuente única.
  // `decision` NO se calcula por separado aquí — se lee de
  // diagnostics.decision, la misma evaluateAdaptiveState() que ya decidió
  // proposalEligible/ineligibilityReasons. Dos llamadas independientes a
  // la lógica de decisión (con inputs que podían divergir) era exactamente
  // el bug de doble fuente detectado en el mapeo previo a este PR.
  const diagnostics = getAdaptiveDiagnostics({
    goal: profile.goal,
    weightLog: weightLogForAdaptive,
    dailyKcal: dailyKcalForAdaptive,
    referenceDate: today,
    initialTdeeKcal,
    currentTargetKcal: currentTargets.kcal,
    lastAdjustmentDecisionAt: state.lastAdjustmentDecisionAt ?? null,
    calibrationStartedAt: calibrationFloor,
  });
  const decision = diagnostics.decision;

  // ¿Sigue siendo válida la propuesta pendiente con el perfil actual? Un
  // cambio de objetivo/peso/actividad/macros/offset desde que se generó la
  // invalida — aceptarla aplicaría un ajuste calculado para otro contexto
  // (ver N4). Rechazar siempre es seguro, solo se bloquea aceptar.
  const currentFingerprint = buildAdjustmentProfileFingerprint(profile, state.macroPreference ?? "balanced");
  const proposalStale = pending ? isProposalStale(pending.evidence?.profileFingerprint, currentFingerprint) : false;

  // N11: si aceptar el ajuste cruza un umbral de advertencia (déficit
  // agresivo o por debajo de la TMB) — sin llegar al bloqueo duro de <800
  // kcal, que ya se rechaza solo — antes se aplicaba igual y el aviso solo
  // aparecía después en un toast. Ahora se detiene y se pide confirmación
  // explícita, igual criterio que el guardado de perfil (N10).
  const [pendingWarningConfirm, setPendingWarningConfirm] = useState<{
    nextOffset: number;
    nextProfile: PhysicalProfile;
    nextTargets: DailyTargets;
    nextTmb: number;
    nextTdee: number;
    safety: NutritionSafetyResult;
  } | null>(null);

  async function commitAccept(
    nextOffset: number,
    nextProfile: PhysicalProfile,
    nextTargets: DailyTargets,
    nextTmb: number,
    nextTdee: number,
    safety: NutritionSafetyResult,
  ) {
    if (!pending) return;
    const finalSnapshot: NutritionCalculationSnapshot = {
      calculationVersion: NUTRITION_ENGINE_VERSION,
      triggerReason: "adaptive_adjustment_accepted",
      inputSnapshot: {
        age: nextProfile.age, sex: nextProfile.sex, heightCm: nextProfile.heightCm, weightKg: nextProfile.weightKg,
        goal: nextProfile.goal, activityLevel: nextProfile.activityLevel,
        macroPreference: state.macroPreference ?? "balanced",
        activityModelVersion: nextProfile.activityModelVersion ?? "legacy_total_pal",
        trainingActivity: nextProfile.trainingActivity,
      },
      restingEnergy: { valueKcal: nextTmb, method: "mifflin_st_jeor" },
      tdee: { valueKcal: nextTdee },
      calorieTarget: { kcal: nextTargets.kcal, dayType: nextTargets.dayType },
      macros: {
        kcal: nextTargets.kcal, protein: nextTargets.protein, carbs: nextTargets.carbs, fat: nextTargets.fat,
        fiber: calculateFiberTarget(nextTargets.kcal),
      },
      safety,
    };

    // La UI NO toca perfil/propuesta local hasta que el RPC confirme ok:true
    // — si falla (red, RLS, propuesta ya resuelta en otro dispositivo...) el
    // estado local se queda exactamente como estaba, sin un "aplicado" falso.
    const result = await remote.acceptAdjustmentProposal({
      proposalId: pending.id,
      accepted: true,
      goalDate: today,
      newOffsetKcal: nextOffset,
      kcalTarget: nextTargets.kcal,
      proteinG: nextTargets.protein,
      carbsG: nextTargets.carbs,
      fatG: nextTargets.fat,
      mode: nextProfile.goal,
      finalSnapshot,
    });
    if (!result.ok) {
      // Corrección de revisión (P1): la sesión pudo cambiar (A→B) mientras
      // el RPC estaba en vuelo — un `staleSession` se ignora POR COMPLETO,
      // nunca con un toast (desde B, esto simplemente no ocurrió); solo un
      // fallo real (RLS, red, propuesta ya resuelta) merece aviso.
      if (!result.staleSession) showToast(`No se pudo aplicar el ajuste: ${result.error}`);
      return;
    }

    mutate((draft) => {
      if (draft.profile) draft.profile.adaptiveKcalOffsetKcal = nextOffset;
      draft.pendingAdjustmentProposal = null;
      draft.lastAdjustmentDecisionAt = today;
    });
    showToast(
      safety.warnings.length
        ? `Ajuste aplicado (${pending.deltaKcal > 0 ? "+" : ""}${pending.deltaKcal} kcal/día) — revisa el aviso de seguridad en tu resumen.`
        : `Ajuste aplicado: ${pending.deltaKcal > 0 ? "+" : ""}${pending.deltaKcal} kcal/día`
    );
  }

  async function generateProposal() {
    const snapshot: NutritionCalculationSnapshot = {
      calculationVersion: NUTRITION_ENGINE_VERSION,
      triggerReason: "adaptive_review",
      inputSnapshot: {
        age: profile.age, sex: profile.sex, heightCm: profile.heightCm, weightKg: profile.weightKg,
        goal: profile.goal, activityLevel: profile.activityLevel,
        macroPreference: state.macroPreference ?? "balanced",
        activityModelVersion: profile.activityModelVersion ?? "legacy_total_pal",
        trainingActivity: profile.trainingActivity,
      },
      restingEnergy: { valueKcal: tmb, method: "mifflin_st_jeor" },
      tdee: { valueKcal: initialTdeeKcal, adaptive },
      calorieTarget: { kcal: currentTargets.kcal, dayType: currentTargets.dayType },
      macros: {
        kcal: currentTargets.kcal, protein: currentTargets.protein, carbs: currentTargets.carbs, fat: currentTargets.fat,
        fiber: calculateFiberTarget(currentTargets.kcal),
      },
      safety: evaluateNutritionSafety({ targetKcal: currentTargets.kcal, estimatedTdeeKcal: initialTdeeKcal, restingEnergyKcal: tmb }),
    };
    const evidence = {
      ...buildAdjustmentEvidence(diagnostics, adaptive.warnings, NUTRITION_ENGINE_VERSION),
      profileFingerprint: currentFingerprint,
    };
    // createAdjustmentReview() ya no devuelve `AdjustmentProposal | null`
    // directo — RemoteMutationResult distingue "ok" (con o sin propuesta:
    // decision.shouldPropose===false también es "ok", simplemente sin
    // valor) de "blocked"/"unavailable"/"error" (diseño v5, §9). Solo
    // "ok" con valor real activa el camino feliz — el resto conserva
    // exactamente el mismo mensaje que antes mostraba cualquier `null`.
    const result = await remote.createAdjustmentReview({ snapshot, decision, evidence });
    if (result.kind === "ok" && result.value) {
      mutate((draft) => { draft.pendingAdjustmentProposal = result.value; });
      showToast("Propuesta de ajuste generada — revísala abajo.");
    } else if (result.kind === "stale-session") {
      // Corrección de revisión (P1): la sesión cambió (A→B) mientras se
      // generaba la propuesta — se ignora POR COMPLETO, nunca se instala en
      // el estado de B ni se muestra ningún aviso (desde B, no ocurrió).
    } else {
      showToast("No se pudo generar la propuesta (revisa tu conexión).");
    }
  }

  async function respond(accepted: boolean) {
    if (!pending) return;

    if (accepted) {
      // Bloqueo de propuesta obsoleta (N4): si el perfil cambió desde que se
      // generó, el delta ya no corresponde al contexto actual — nunca se
      // aplica silenciosamente sobre un régimen distinto. Rechazar sigue
      // permitido siempre (no aplica nada, es seguro por definición).
      if (proposalStale) {
        showToast("Tu perfil cambió desde que se generó esta propuesta — descártala y genera una nueva para que refleje tu situación actual.");
        return;
      }

      const nextOffset = (profile.adaptiveKcalOffsetKcal ?? 0) + pending.deltaKcal;
      const nextProfile: PhysicalProfile = { ...profile, adaptiveKcalOffsetKcal: nextOffset };
      const nextTargets = calcDailyTargets(nextProfile, gymToday, state.macroPreference);
      const { tmb: nextTmb, tdee: nextTdee } = calcSummary(nextProfile);
      const safety = evaluateNutritionSafety({
        targetKcal: nextTargets.kcal,
        estimatedTdeeKcal: nextTdee,
        restingEnergyKcal: nextTmb,
      });

      if (!safety.automaticPlanAllowed) {
        const result = await remote.acceptAdjustmentProposal({ proposalId: pending.id, accepted: false, goalDate: today });
        if (!result.ok) {
          // Corrección de revisión (P1): staleSession se ignora en silencio.
          if (!result.staleSession) showToast(`No se pudo rechazar la propuesta: ${result.error}`);
          return;
        }
        mutate((draft) => { draft.pendingAdjustmentProposal = null; draft.lastAdjustmentDecisionAt = today; });
        showToast("Ese ajuste dejaría tu objetivo por debajo de 800 kcal — rechazado automáticamente por seguridad.");
        return;
      }

      // N11: cualquier warning nuevo (déficit agresivo o por debajo de la
      // TMB) detiene la aplicación y pide confirmación explícita — antes se
      // aplicaba directamente y el aviso solo se veía después, en un toast.
      if (safety.warnings.length > 0) {
        setPendingWarningConfirm({ nextOffset, nextProfile, nextTargets, nextTmb, nextTdee, safety });
        return;
      }

      await commitAccept(nextOffset, nextProfile, nextTargets, nextTmb, nextTdee, safety);
    } else {
      const result = await remote.acceptAdjustmentProposal({ proposalId: pending.id, accepted: false, goalDate: today });
      if (!result.ok) {
        // Corrección de revisión (P1): staleSession se ignora en silencio.
        if (!result.staleSession) showToast(`No se pudo rechazar la propuesta: ${result.error}`);
        return;
      }
      mutate((draft) => { draft.pendingAdjustmentProposal = null; draft.lastAdjustmentDecisionAt = today; });
      showToast("Propuesta rechazada");
    }
  }

  return (
    <>
    <article className="panel">
      <div className="panel-head">
        <div>
          <p className="eyebrow">Revisión adaptativa (beta)</p>
          <h2>Propuesta de ajuste</h2>
        </div>
      </div>

      {pending ? (
        <>
          <p className="cycle-note">{pending.reason}</p>
          <div className="nutrition-totals">
            <div>
              <span>Actual</span>
              <strong>{pending.currentTargetKcal}</strong>
              <small>kcal/día</small>
            </div>
            <div>
              <span>Propuesto</span>
              <strong>{pending.proposedTargetKcal}</strong>
              <small>
                ({pending.deltaKcal > 0 ? "+" : ""}
                {pending.deltaKcal} kcal/día)
              </small>
            </div>
          </div>
          {proposalStale && (
            <div className="nutrition-warn-banner">
              ⚠ Tu perfil cambió desde que se generó esta propuesta (objetivo, peso, actividad, macros u offset) —
              ya no aplica a tu situación actual. Descártala y genera una nueva.
            </div>
          )}
          <div className="meta-row mt-12">
            <button className="primary-button" onClick={() => void respond(true)} disabled={proposalStale}>
              Aceptar ajuste
            </button>
            <button className="secondary-button" onClick={() => void respond(false)}>
              {proposalStale ? "Descartar propuesta obsoleta" : "Rechazar"}
            </button>
          </div>
        </>
      ) : decision.shouldPropose && !inCooldown ? (
        <>
          <p className="cycle-note">{decision.reason}</p>
          <button className="primary-button" onClick={() => void generateProposal()}>
            Generar propuesta de ajuste
          </button>
        </>
      ) : inCooldown ? (
        <p className="empty">
          Ya revisamos tu objetivo hace poco. Próxima revisión disponible en {cooldownDaysLeft} día
          {cooldownDaysLeft === 1 ? "" : "s"}.
        </p>
      ) : (
        <p className="empty">{decision.reason}</p>
      )}

      <details className="adaptive-diagnostics">
        <summary>Diagnóstico</summary>
        <div className="adaptive-diagnostics-grid">
          <div>
            <span>Ventana evaluada</span>
            <strong>
              {diagnostics.evaluationStart} → {diagnostics.evaluationEnd}
            </strong>
            {calibrationFloor && (
              <small>Recortada: cambiaste objetivo/actividad el {calibrationFloor} — solo cuentan datos desde entonces.</small>
            )}
          </div>
          <div>
            <span>Ingesta media registrada</span>
            <strong>{diagnostics.averageLoggedCalories != null ? `${diagnostics.averageLoggedCalories} kcal` : "—"}</strong>
          </div>
          <div>
            <span>Cobertura de ingesta</span>
            <strong>
              {diagnostics.calorieCoverage != null ? `${Math.round(diagnostics.calorieCoverage * 100)}%` : "—"}
            </strong>
          </div>
          <div>
            <span>Mediciones de peso</span>
            <strong>{diagnostics.weightMeasurements}</strong>
          </div>
          <div>
            <span>Cambio de peso (crudo / suavizado)</span>
            <strong>
              {diagnostics.rawWeightChangeKg != null ? `${diagnostics.rawWeightChangeKg} kg` : "—"}
              {" / "}
              {diagnostics.smoothedWeightChangeKg != null ? `${diagnostics.smoothedWeightChangeKg} kg` : "—"}
            </strong>
          </div>
          <div>
            <span>Pendiente de regresión</span>
            <strong>
              {diagnostics.regressionSlopeKgPerDay != null ? `${diagnostics.regressionSlopeKgPerDay} kg/día` : "—"}
            </strong>
          </div>
          <div>
            <span>TDEE inicial / observado / combinado</span>
            <strong>
              {diagnostics.initialTdeeKcal} / {diagnostics.observedTdeeKcal ?? "—"} / {diagnostics.blendedTdeeKcal}
            </strong>
          </div>
          <div>
            <span>Confianza</span>
            <strong>
              {diagnostics.confidenceLevel} ({Math.round(diagnostics.confidenceScore * 100)}%)
            </strong>
          </div>
          <div>
            <span>Calidad de la tendencia</span>
            <strong>
              {diagnostics.weightTrendQualityScore != null ? `${Math.round(diagnostics.weightTrendQualityScore * 100)}%` : "—"}
            </strong>
            <small>Cantidad + cobertura temporal + regularidad + ajuste — no solo nº de mediciones.</small>
          </div>
          <div>
            <span>Elegible para propuesta</span>
            <strong>{diagnostics.proposalEligible ? "Sí" : "No"}</strong>
          </div>
        </div>
        {diagnostics.ineligibilityReasons.length > 0 && (
          <ul className="adaptive-diagnostics-reasons">
            {diagnostics.ineligibilityReasons.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        )}
      </details>
    </article>

    {pendingWarningConfirm && (
      <Modal title="Revisa el aviso antes de aplicar" onClose={() => setPendingWarningConfirm(null)}>
        {pendingWarningConfirm.safety.warnings.includes("aggressive_energy_deficit") && (
          <p className="cycle-note">
            ⚠ Con este ajuste tu objetivo pasaría a {pendingWarningConfirm.nextTargets.kcal} kcal/día — un
            déficit agresivo, por debajo del 70% de tu TDEE estimado ({pendingWarningConfirm.nextTdee} kcal).
            No es peligroso por sí solo, pero conviene revisarlo antes de aplicarlo.
          </p>
        )}
        {!pendingWarningConfirm.safety.warnings.includes("aggressive_energy_deficit") &&
          pendingWarningConfirm.safety.warnings.includes("below_resting_energy") && (
          <p className="cycle-note">
            Con este ajuste tu objetivo pasaría a {pendingWarningConfirm.nextTargets.kcal} kcal/día — por
            debajo de tu TMB estimada ({pendingWarningConfirm.nextTmb} kcal). No es un mínimo obligatorio,
            pero merece revisión.
          </p>
        )}
        <div className="meta-row mt-12">
          <button className="secondary-button" onClick={() => setPendingWarningConfirm(null)}>
            ← No aplicar todavía
          </button>
          <button
            className="primary-button"
            onClick={() => {
              const { nextOffset, nextProfile, nextTargets, nextTmb, nextTdee, safety } = pendingWarningConfirm;
              setPendingWarningConfirm(null);
              void commitAccept(nextOffset, nextProfile, nextTargets, nextTmb, nextTdee, {
                ...safety,
                confirmedDespiteWarning: true,
              });
            }}
          >
            Aplicar de todos modos
          </button>
        </div>
      </Modal>
    )}
    </>
  );
}

// ---------- Gráfica semanal de macros (analytics) ----------

// PR A (revisión — P2): MacroWeekChart y MacroAdherencePanel comparaban
// ambos días pasados contra el objetivo histórico y cada uno llamaba a
// useAdherenceWindow por su cuenta — montados juntos (misma pestaña "Hoy"),
// generaban dos consultas idénticas de 60 días. Este wrapper hace la ÚNICA
// llamada y reparte el mismo AdherenceWindow a los dos — sin tocar las 3
// llamadas legacy de useNutritionGoalsHistory (pestaña Adaptativo).
function NutritionTodayAdherence() {
  const { state, authUser } = useFoodOS();
  const adherence = useAdherenceWindow(state, getToday(state), NUTRITION_ADHERENCE_WINDOW_DAYS, authUser?.id ?? "local");
  return (
    <>
      <MacroWeekChart adherence={adherence} />
      <MacroAdherencePanel adherence={adherence} />
    </>
  );
}

function MacroWeekChart({ adherence }: { adherence: AdherenceWindow }) {
  // PR A: cada día compara contra SU objetivo histórico real (resuelto por
  // resolveHistoricalGoal), nunca el objetivo de hoy aplicado
  // retroactivamente — ver diseño.
  const history = adherence.history.slice(-7);

  const W = 560, H = 100, PAD = 20;
  const gap = (W - PAD * 2) / 7;
  const BAR_W = Math.max(20, gap * 0.55);
  const DAY_LABELS = ["L", "M", "X", "J", "V", "S", "D"];

  return (
    <article className="panel">
      <div className="panel-head">
        <div>
          <p className="eyebrow">Últimos 7 días</p>
          <h2>Evolución de macros</h2>
        </div>
        <div className="meta-row">
          <span className="badge green legend">■ Proteína</span>
          <span className="badge blue legend">■ Kcal</span>
        </div>
      </div>
      <svg
        viewBox={`0 0 ${W} ${H + 28}`}
        className="macro-week-chart"
        role="img"
        aria-label="Evolución semanal de macros"
      >
        {/* Línea objetivo 100% */}
        <line x1={PAD} y1={1} x2={W - PAD} y2={1} stroke="rgba(74,222,128,0.25)" strokeWidth="1" strokeDasharray="4 3" />
        {history.map((day, i) => {
          const isNeutral = isNeutralAdherenceStatus(day.status);
          const kcal = day.consumed?.kcal ?? 0;
          const protein = day.consumed?.protein ?? 0;
          const targetKcal = day.targets?.kcal ?? 0;
          const targetProtein = day.targets?.protein ?? 0;
          const kcalPct = targetKcal > 0 ? Math.min(1, kcal / targetKcal) : 0;
          const protPct = targetProtein > 0 ? Math.min(1, protein / targetProtein) : 0;
          const x = PAD + i * gap + (gap - BAR_W) / 2;
          const barKcalH = kcalPct * H;
          const barProtH = protPct * H;
          const dateObj = new Date(`${day.date}T12:00:00`);
          const dow = dateObj.getDay();
          const label = DAY_LABELS[dow === 0 ? 6 : dow - 1];
          return (
            <g key={day.date}>
              {isNeutral ? (
                <rect x={x} y={H - 3} width={BAR_W} height={3} fill="rgba(150,163,144,0.35)" rx="1" />
              ) : (
                <>
                  <rect x={x} y={H - barKcalH} width={BAR_W} height={barKcalH} fill="rgba(59,130,246,0.28)" rx="3" />
                  <rect x={x + BAR_W * 0.2} y={H - barProtH} width={BAR_W * 0.6} height={barProtH} fill="var(--macro-protein)" rx="2" />
                </>
              )}
              <text x={x + BAR_W / 2} y={H + 18} textAnchor="middle" fill="rgba(150,163,144,0.85)" fontSize="11">{label}</text>
              {!isNeutral && protein > 0 && (
                <text
                  x={x + BAR_W / 2}
                  y={Math.max(11, H - barProtH - 4)}
                  textAnchor="middle"
                  fill="var(--green)"
                  fontSize="9"
                  fontWeight="600"
                >
                  {Math.round(protPct * 100)}%
                </text>
              )}
            </g>
          );
        })}
      </svg>
      {/* E18-12: role="img" en el <svg> de arriba lo trata como una imagen
          opaca para un lector de pantalla — ni los <text> con el % ni las
          barras se anuncian, solo el aria-label genérico. Esta tabla
          (visualmente oculta, el .chart-legend de abajo ya explica el
          color a quien sí ve las barras) da el mismo dato día a día. */}
      <table className="sr-only">
        <caption>Calorías y proteína de los últimos 7 días, con el % del objetivo histórico de cada día alcanzado</caption>
        <thead>
          <tr>
            <th scope="col">Día</th>
            <th scope="col">Calorías</th>
            <th scope="col">% objetivo calorías</th>
            <th scope="col">Proteína</th>
            <th scope="col">% objetivo proteína</th>
          </tr>
        </thead>
        <tbody>
          {history.map((day) => (
            <tr key={day.date}>
              <td>{day.date}</td>
              {day.status === "unknown_target" ? (
                <td colSpan={4}>Sin objetivo registrado</td>
              ) : day.status === "unlogged" ? (
                <td colSpan={4}>Sin consumo registrado</td>
              ) : (
                <>
                  <td>{Math.round(day.consumed?.kcal ?? 0)} kcal</td>
                  <td>{day.targets && day.targets.kcal > 0 ? Math.round(Math.min(1, (day.consumed?.kcal ?? 0) / day.targets.kcal) * 100) : 0}%</td>
                  <td>{Math.round(day.consumed?.protein ?? 0)} g</td>
                  <td>{day.targets && day.targets.protein > 0 ? Math.round(Math.min(1, (day.consumed?.protein ?? 0) / day.targets.protein) * 100) : 0}%</td>
                </>
              )}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="chart-legend">
        Las barras verdes muestran % de proteína alcanzado. Las azules, % de calorías.
        {adherenceFreshnessNote(adherence.remoteStatus) && ` ${adherenceFreshnessNote(adherence.remoteStatus)}`}
      </p>
    </article>
  );
}

// ---------- Panel de adherencia: racha + heatmap 28 días ----------

function MacroAdherencePanel({ adherence }: { adherence: AdherenceWindow }) {
  // PR A: cada día compara contra SU objetivo histórico real — el % y la
  // racha excluyen unknown_target/unlogged del denominador (ver diseño §7),
  // y ninguno de los dos se presenta como fracaso nutricional.
  const history = adherence.history.slice(-28);
  const streak  = adherence.streak;
  const freshnessNote = adherenceFreshnessNote(adherence.remoteStatus);

  const last7 = history.slice(-7);
  const last7Evaluable = last7.filter((d) => d.status !== "unknown_target" && d.status !== "unlogged");
  const hitDays = last7.filter((d) => d.status === "hit").length;
  const avgKcal = last7Evaluable.length
    ? Math.round(last7Evaluable.reduce((s, d) => s + (d.consumed?.kcal ?? 0), 0) / last7Evaluable.length)
    : null;
  const avgProt = last7Evaluable.length
    ? Math.round(last7Evaluable.reduce((s, d) => s + (d.consumed?.protein ?? 0), 0) / last7Evaluable.length)
    : null;

  const statusColor: Record<DayAdherenceStatus, string> = {
    hit:            "var(--green)",
    partial:        "var(--amber)",
    miss:           "rgba(239,68,68,0.55)",
    unlogged:       "rgba(150,163,144,0.15)",
    unknown_target: "rgba(150,163,144,0.15)",
  };
  const statusLabel: Record<DayAdherenceStatus, string> = {
    hit: "objetivo cumplido",
    partial: "parcial",
    miss: "no cumplido",
    unlogged: "sin registrar",
    unknown_target: "sin objetivo registrado",
  };

  return (
    <article className="panel adherence-panel">
      <div className="panel-head">
        <div>
          <p className="eyebrow">Constancia</p>
          <h2>Adherencia a macros</h2>
        </div>
        {streak >= 3 && (
          <span className="badge green">
            🔥 Racha {streak} días{!adherence.historyComplete ? " (provisional)" : ""}
          </span>
        )}
      </div>

      <div className="adherence-body">
        {/* Racha + stats */}
        <div className="adherence-stats">
          <div className="adherence-streak-block">
            <span className="adherence-streak-num">{streak}</span>
            <span className="adherence-streak-label">
              días de racha{!adherence.historyComplete ? " (provisional)" : ""}
            </span>
          </div>
          <div className="adherence-week-stats">
            <div className="adherence-stat">
              {/* PR A (revisión — P3): "0 || 7" convertía 0 días evaluables
                  en un falso "0/7" — un 7 nunca real. Con cero evaluables no
                  hay fracción que mostrar en absoluto. */}
              <span>{describeEvaluableFraction(hitDays, last7Evaluable.length).label}</span>
              <small>
                {last7Evaluable.length > 0
                  ? `días objetivo esta semana${last7Evaluable.length < 7 ? " (evaluables)" : ""}`
                  : "sin días evaluables esta semana"}
              </small>
            </div>
            <div className="adherence-stat">
              <span>{avgKcal != null ? `${avgKcal} kcal` : "—"}</span>
              <small>promedio vs objetivo de cada día</small>
            </div>
            <div className="adherence-stat">
              <span>{avgProt != null ? `${avgProt}g` : "—"}</span>
              <small>proteína promedio vs objetivo de cada día</small>
            </div>
          </div>
        </div>

        {/* Heatmap 28 días: cabecera L…D + celdas de relleno al inicio para que
            cada fecha caiga bajo SU día de la semana real — sin el offset, la
            primera celda (hace 27 días) aterrizaba siempre bajo "L" aunque
            fuera miércoles, y toda la cuadrícula quedaba desplazada salvo que
            hoy fuera domingo. */}
        <div className="adherence-heatmap">
          {["L", "M", "X", "J", "V", "S", "D"].map((d) => (
            <span key={d} className="adherence-heatmap-header">{d}</span>
          ))}
          {Array.from({
            length: history.length > 0
              ? (new Date(`${history[0].date}T12:00:00`).getDay() + 6) % 7
              : 0,
          }).map((_, i) => (
            <div key={`pad-${i}`} className="adherence-cell" aria-hidden="true" style={{ visibility: "hidden" }} />
          ))}
          {history.map((day) => (
            <div
              key={day.date}
              className="adherence-cell"
              title={`${day.date}: ${statusLabel[day.status]}`}
              style={{ background: statusColor[day.status] }}
            />
          ))}
        </div>

        <div className="adherence-legend">
          <span style={{ color: "var(--green)" }}>■ Cumplido</span>
          <span style={{ color: "var(--amber)" }}>■ Parcial (proteína O kcal)</span>
          <span style={{ color: "rgba(239,68,68,0.75)" }}>■ No cumplido</span>
          <span style={{ color: "rgba(150,163,144,0.5)" }}>■ Sin registrar / sin objetivo</span>
        </div>
        {freshnessNote && (
          <p className="chart-legend" role={adherence.remoteStatus === "error" ? "alert" : undefined}>
            {freshnessNote} El % y la racha mostrados son provisionales.
          </p>
        )}
      </div>
    </article>
  );
}

// ---------- Optimizador proteína/€ (§9.8) ----------

function ProteinOptimizerPanel() {
  const { state } = useFoodOS();
  const ranking = getProteinRanking(state);
  const lowDays = countLowProteinDays(state);

  return (
    <article className="panel">
      <div className="panel-head">
        <div>
          <p className="eyebrow">Eficiencia</p>
          <h2>Optimizador proteína/€</h2>
        </div>
        {lowDays >= 2 && (
          <span className="badge red">⚠ Baja proteína {lowDays}/3 días</span>
        )}
      </div>

      {lowDays >= 2 && (
        <p className="optimizer-alert">
          Has estado por debajo del 80% de tu objetivo de proteína {lowDays} de los últimos 3
          días. Estas recetas son las más eficientes:
        </p>
      )}

      {ranking.length === 0 ? (
        <p className="empty">
          Añade recetas con coste y macros para ver el ranking de eficiencia proteica.
        </p>
      ) : (
        <div className="optimizer-list">
          {ranking.map((item, i) => (
            <div key={item.id} className="optimizer-row">
              <span className="optimizer-rank">{i + 1}</span>
              <span className="optimizer-name">{item.title}</span>
              <span className="optimizer-macro">{item.protein}g prot</span>
              <span className="optimizer-cost">{eur(item.cost)}/ración</span>
              <span className={`badge ${i === 0 ? "green" : i <= 2 ? "amber" : ""}`}>
                {item.proteinPerEuro}g/€
              </span>
            </div>
          ))}
        </div>
      )}
    </article>
  );
}

// ---------- Resumen del perfil y ciclo semanal ----------

function ProfileSummary({ onEdit }: { onEdit: () => void }) {
  const { state } = useFoodOS();
  const profile = state.profile!;
  // nutrition-v3.1: la transición de motor (applyEngineVersionTransition) ya
  // NO se dispara desde aquí — corrección de revisión (riesgo de carrera en
  // el arranque). Un componente visual podía disparar un mutate()/push del
  // snapshot LOCAL mientras la hidratación remota autoritativa (state.tsx,
  // FoodOSProvider) seguía en curso, arriesgándose a pisar datos remotos
  // más recientes. Ahora se aplica en la capa de estado (normalizeState,
  // llamada tanto tras cargar localStorage como tras pullState()) y se
  // persiste allí mismo, nunca desde este componente.

  const { tmb, tdee } = calcSummary(profile);
  const activeDate = dateFromKey(getToday(state));
  const gymToday = isGymDay(profile, activeDate);
  const today = plannedTargets(state, profile, getToday(state), state.macroPreference);
  const v4 = state.nutritionV4 ? v4WeekPlan(profile, state.nutritionV4.adjustmentKcal, getToday(state)) : null;
  // weeklyCycle() va de lunes a domingo, igual que las claves 1..7 de V4.
  const cycle = weeklyCycle(profile, state.macroPreference).map((c, i) => {
    const day = v4?.days?.[String(i + 1)];
    return day ? { day: c.day, targets: { ...day, dayType: c.targets.dayType } } : c;
  });
  const protRange = calcProteinRange(profile);
  const warnMuscle = shouldWarnMuscleGain(profile);
  const safety = evaluateNutritionSafety({ targetKcal: today.kcal, estimatedTdeeKcal: tdee, restingEnergyKcal: tmb });

  const usesNewActivityModel = profile.activityModelVersion === "lifestyle_plus_training" && !!profile.trainingActivity;
  // Fuente única (nutrition-v3 §3.2) — antes este panel reconstruía el
  // desglose llamando por su cuenta a LIFESTYLE_ONLY_FACTORS/
  // calcHabitualTrainingAllowanceKcal, una segunda implementación del
  // mismo cálculo que calcTDEE() ya hacía internamente.
  const tdeeBreakdown = calcTdeeBreakdown(profile, tmb);
  const uncertainty = estimateTdeeUncertainty(profile, tdeeBreakdown);

  // Valores de gym/descanso canónicos (nutrition-v3.1): no dependen de qué
  // día es hoy — así el texto y la sección "¿Por qué estas calorías?" son
  // estables aunque el usuario los mire un día de descanso.
  const gymDayTargets = calcDailyTargets(profile, true, state.macroPreference);
  const restDayTargets = calcDailyTargets(profile, false, state.macroPreference);
  const weeklyAverageTargetKcal = Math.round(
    (gymDayTargets.kcal * profile.gymDays.length + restDayTargets.kcal * (7 - profile.gymDays.length)) / 7,
  );
  const cycleExplanation = explainCalorieCycle({
    gymDayKcal: gymDayTargets.kcal,
    restDayKcal: restDayTargets.kcal,
    gymDaysPerWeek: profile.gymDays.length,
    tdeeKcal: tdee,
  });
  const calorieBreakdown = buildCalorieBreakdownExplanation(tdeeBreakdown, weeklyAverageTargetKcal);
  const plannedVolumeWarning = explainPlannedVolumeRisk(
    profile.trainingActivity, tdeeBreakdown.replacementIncrementKcalPerDay, tdeeBreakdown.lifestyleTdeeKcal,
  );

  return (
    <article className="panel form-panel">
      <div className="panel-head">
        <div>
          <p className="eyebrow">Objetivo: {GOAL_LABELS[profile.goal]}</p>
          <h2>Tu plan diario</h2>
        </div>
        <button className="secondary-button" onClick={onEdit}>
          Editar perfil
        </button>
      </div>

      <div className="meta-row mb-14">
        <span className={`badge ${gymToday ? "green" : "blue"}`}>
          Hoy: {gymToday ? "día de gym 💪" : "día de descanso"}
        </span>
        <span className="badge">
          {profile.weightKg} kg · {profile.heightCm} cm · {profile.age} años
        </span>
        {usesNewActivityModel && (
          <span className="badge blue">Actividad: vida diaria + entreno (beta)</span>
        )}
      </div>

      <div className="nutrition-totals">
        <div>
          <span>TMB</span>
          <strong>{tmb}</strong>
          <small>kcal en reposo</small>
        </div>
        <div>
          <span>Gasto medio diario estimado de la semana</span>
          <strong>{tdee}</strong>
          <small>
            rango orientativo {uncertainty.lowKcal}–{uncertainty.highKcal} kcal · confianza {
              uncertainty.confidence === "low" ? "baja" : "moderada"
            }
            {usesNewActivityModel && ` · ${tdeeBreakdown.lifestyleTdeeKcal} vida diaria + ${tdeeBreakdown.replacementIncrementKcalPerDay} entreno`}
          </small>
        </div>
        <div>
          <span>Objetivo hoy</span>
          <strong>{today.kcal}</strong>
          <small>kcal ({today.kcal - tdee >= 0 ? "+" : ""}{today.kcal - tdee} vs TDEE)</small>
        </div>
        <div>
          <span>Proteína</span>
          <strong>{today.protein}g</strong>
          <small>
            {profile.bodyFatPct != null
              ? "afinada con masa magra"
              : `rango ${protRange.recommendedMin}–${protRange.recommendedMax} g`}
          </small>
        </div>
      </div>

      {warnMuscle && (
        <div className="nutrition-warn-banner">
          Tu IMC actual es superior a 27. Un superávit calórico en este punto favorecería la
          acumulación de grasa más que el músculo, así que FoodOS parte de mantenimiento (sin
          superávit) en vez de subirte las calorías por encima de tu gasto estimado.
          {/* No decimos "nunca déficit": si has aceptado un ajuste adaptativo, tu
              objetivo final puede quedar por debajo del mantenimiento de la fórmula
              — ver comentario junto a kcalFactor en nutrition.ts. */}
          {" "}Te recomendamos{" "}
          <strong>Recomposición</strong> o <strong>Pérdida de grasa</strong> primero.
        </div>
      )}

      {safety.warnings.includes("aggressive_energy_deficit") && (
        <div className="nutrition-warn-banner" role="alert">
          ⚠ Tu objetivo de hoy ({today.kcal} kcal) es un déficit agresivo — menos del 70% de tu
          TDEE estimado ({tdee} kcal). Revisa si es el ritmo que buscas.
        </div>
      )}
      {!safety.warnings.includes("aggressive_energy_deficit") && safety.warnings.includes("below_resting_energy") && (
        <div className="nutrition-warn-banner">
          Tu objetivo de hoy ({today.kcal} kcal) queda por debajo de tu TMB estimada ({tmb} kcal).
          No es peligroso por sí solo — la TMB no es un mínimo obligatorio — pero merece revisión.
        </div>
      )}

      <div className="cycle-card">
        <h3>Tu semana ({profile.gymDays.length} días de gym)</h3>
        <div className="cycle-grid">
          {cycle.map(({ day, targets }) => (
            <div key={day} className={`cycle-day ${targets.dayType === "gym" ? "gym" : ""}`}>
              <span>{day}</span>
              <strong>{targets.kcal}</strong>
              <small>{targets.dayType === "gym" ? "gym" : "descanso"}</small>
            </div>
          ))}
        </div>
        {/* nutrition-v3.1 P0: texto generado a partir de las cifras reales
            (explainCalorieCycle compara gymDayKcal/restDayKcal/media contra
            el TDEE real) — nunca un texto fijo que pueda afirmar superávit
            cuando el número real es un déficit. Se muestra para todos los
            objetivos, no solo recomp. */}
        <p className="cycle-note" data-testid="cycle-note">
          {!v4 ? cycleExplanation
            : v4.days ? `Objetivos calculados por Nutrition V4 (QA): ${v4.weeklyKcal} kcal esta semana.`
            : "Nutrition V4 (QA) no puede generar un plan seguro con este perfil: se muestran las cifras V3.1."}
        </p>
      </div>

      {!v4?.days && <details className="calorie-breakdown-details">
        <summary>¿Por qué estas calorías?</summary>
        <ul className="calorie-breakdown-list">
          <li>Metabolismo basal en reposo: <strong>{calorieBreakdown.restingEnergyKcal} kcal</strong></li>
          <li>Vida cotidiana (trabajo, desplazamientos, tareas): <strong>{calorieBreakdown.dailyLifeKcal >= 0 ? "+" : ""}{calorieBreakdown.dailyLifeKcal} kcal</strong></li>
          <li>Entrenamiento habitual estimado: <strong>{calorieBreakdown.habitualTrainingKcal >= 0 ? "+" : ""}{calorieBreakdown.habitualTrainingKcal} kcal</strong></li>
          <li>Ajuste según tu objetivo: <strong>{calorieBreakdown.goalAdjustmentKcal >= 0 ? "+" : ""}{calorieBreakdown.goalAdjustmentKcal} kcal</strong></li>
          <li>Objetivo inicial recomendado (media semanal): <strong>{calorieBreakdown.weeklyAverageTargetKcal} kcal</strong></li>
          <li>Diferencia vs. tu gasto medio diario estimado: <strong>{calorieBreakdown.deltaVsTdeeKcal >= 0 ? "+" : ""}{calorieBreakdown.deltaVsTdeeKcal} kcal</strong></li>
        </ul>
        <p className="cycle-note">{calorieBreakdown.expectedPaceLabel}</p>
        <p className="cycle-note">{uncertainty.confidenceReason}</p>
        {plannedVolumeWarning && (
          <div className="nutrition-warn-banner" role="alert">
            ⚠ {plannedVolumeWarning}
          </div>
        )}
        <p className="activity-model-note">
          📌 Este es un <strong>objetivo inicial recomendado</strong>, no una cifra óptima ni exacta.
          Las calorías extra de los días de entrenamiento son un reparto semanal pensado para
          rendimiento y recuperación — no una devolución automática de todo lo "quemado" en la
          sesión.
        </p>
      </details>}

      {(profile.allergies.length > 0 || profile.excludedFoods.length > 0) && (
        <div className="meta-row">
          {profile.allergies.map((item) => (
            <span key={item} className="badge red">
              ⚠ {item}
            </span>
          ))}
          {profile.excludedFoods.map((item) => (
            <span key={item} className="badge">
              sin {item}
            </span>
          ))}
        </div>
      )}
    </article>
  );
}

// ---------- Anillo de kcal + barras de macros (Resumen de hoy) ----------

function TodayRingPanel() {
  const { state } = useFoodOS();
  const consumed    = getConsumedToday(state);
  const burnedToday = getKcalBurnedToday(state);
  const targets     = state.nutrition;
  const profile     = state.profile;
  const gymToday    = profile ? isGymDay(profile, dateFromKey(getToday(state))) : false;
  const fiberTarget = calculateFiberTarget(targets.kcal);

  // El objetivo diario no cambia con el entrenamiento de hoy: el PAL/perfil ya
  // asume la actividad habitual, y sumar además cada sesión concreta duplicaría
  // ese mismo entrenamiento en el balance energético. burnedToday se muestra
  // aparte como dato informativo (ver badge más abajo), nunca como presupuesto extra.
  const dailyKcalTarget = targets.kcal;

  const clamp = (v: number) => Math.min(100, Math.max(0, v));
  const kcalPct = dailyKcalTarget > 0 ? clamp(Math.round((consumed.kcal    / dailyKcalTarget) * 100)) : 0;
  const protPct = targets.protein > 0 ? clamp(Math.round((consumed.protein / targets.protein) * 100)) : 0;
  const carbPct = targets.carbs   > 0 ? clamp(Math.round((consumed.carbs   / targets.carbs)   * 100)) : 0;
  const fatPct  = targets.fat     > 0 ? clamp(Math.round((consumed.fat     / targets.fat)     * 100)) : 0;

  const ringColor = kcalPct >= 90 ? "var(--amber)" : "var(--green)";
  const ringBg    = `conic-gradient(${ringColor} 0deg ${kcalPct * 3.6}deg, rgba(240,244,238,0.1) ${kcalPct * 3.6}deg 360deg)`;

  const MACROS = [
    { key: "prot",    label: "Proteína", consumed: consumed.protein, target: targets.protein, unit: "g", pct: protPct },
    { key: "carbs",   label: "Carbos",   consumed: consumed.carbs,   target: targets.carbs,   unit: "g", pct: carbPct },
    { key: "fat",     label: "Grasas",   consumed: consumed.fat,     target: targets.fat,     unit: "g", pct: fatPct  },
  ];

  return (
    <article className="panel">
      <div className="panel-head">
        <h2>Resumen de hoy</h2>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>
          {profile && (
            <span className={`badge ${gymToday ? "green" : "blue"}`}>
              {gymToday ? "Gym 💪" : "Descanso 😴"}
            </span>
          )}
        </div>
      </div>
      <div className="today-ring-layout">
        <div
          className="kcal-ring-wrap"
          style={{ background: ringBg }}
          role="img"
          aria-label={`${kcalPct}% de las calorías del día consumidas`}
        >
          <div className="kcal-ring-center">
            <strong>{kcalPct}%</strong>
            <span>{Math.round(consumed.kcal)}</span>
            <small>/ {dailyKcalTarget} kcal</small>
          </div>
        </div>
        <div className="macro-bars">
          {MACROS.map(({ key, label, consumed: c, target: t, unit, pct }) => (
            <div key={key} className="macro-bar-row">
              <div className="macro-bar-label">
                <span>{label}</span>
                <span>
                  {Math.round(c)}{unit} <em>/ {t}{unit}</em> · <b>{pct}%</b>
                </span>
              </div>
              <div className="macro-bar-track">
                <div className={`macro-bar-fill macro-bar-${key}`} style={{ width: `${pct}%` }} />
              </div>
            </div>
          ))}
          <p className="today-ring-hint">
            Fibra recomendada: ~{fiberTarget}g · Detalle de comidas en <strong>Registro</strong>
          </p>
          {burnedToday > 0 && (
            <p className="today-ring-hint workout-informational">
              🔥 Gasto orientativo del entrenamiento de hoy: ~{burnedToday} kcal — no modifica tu objetivo diario.
            </p>
          )}
        </div>
      </div>
    </article>
  );
}

// ---------- Proyección de peso a futuro ----------

function WeightProjectionPanel() {
  const { state } = useFoodOS();
  const profile = state.profile!;
  const { tdee } = calcSummary(profile);
  const protRange = calcProteinRange(profile);
  const latest = getLatestWeight(state);
  const currentKg = latest?.kg ?? profile.weightKg;
  const targetKg = profile.targetWeightKg;

  // Promedio de kcal ingeridas en los últimos 14 días (solo días con ≥500 kcal registradas)
  const today = getToday(state);
  const daysWithData = Array.from({ length: 14 }, (_, i) => dateOffset(today, -i))
    .map((date) => ({
      date,
      kcal: state.foodLog.filter((e) => e.date === date).reduce((s, e) => s + e.kcal, 0),
    }))
    .filter((d) => d.kcal >= 500);

  const minDays = 3;
  if (daysWithData.length < minDays) {
    return (
      <article className="panel">
        <div className="panel-head">
          <div>
            <p className="eyebrow">Proyección</p>
            <h2>Peso a futuro</h2>
          </div>
        </div>
        <p className="empty">
          Registra al menos {minDays} días de comidas en <strong>Registro</strong> para ver tu
          proyección de peso ({daysWithData.length}/{minDays} días disponibles).
        </p>
      </article>
    );
  }

  const avgKcal = Math.round(daysWithData.reduce((s, d) => s + d.kcal, 0) / daysWithData.length);
  const dailyDelta = tdee - avgKcal; // positivo = déficit, negativo = superávit
  const weeklyKg = (dailyDelta * 7) / 7700;

  const projectKg = (days: number) =>
    Math.round((currentKg - (dailyDelta * days) / 7700) * 10) / 10;

  const kg30  = projectKg(30);
  const kg90  = projectKg(90);
  const kg180 = projectKg(180);

  const daysToTarget =
    targetKg && dailyDelta > 0 && currentKg > targetKg
      ? Math.ceil(((currentKg - targetKg) * 7700) / dailyDelta)
      : null;

  // Estado del ritmo
  const absWeekly = Math.abs(weeklyKg);
  const isSurplus  = dailyDelta < 0;
  const isAggressive = absWeekly > 0.75;
  const isSlow       = absWeekly < 0.2 && profile.goal !== "maintain" && profile.goal !== "recomp";
  const isHealthy    = !isAggressive && !isSlow;

  const rateColor = isAggressive ? "red" : isSlow ? "amber" : isSurplus ? "blue" : "green";
  const rateLabel = isSurplus
    ? `+${Math.abs(weeklyKg).toFixed(2)} kg/semana`
    : `−${Math.abs(weeklyKg).toFixed(2)} kg/semana`;

  // SVG proyección (0 → 180 días)
  const W = 520, H = 80;
  const minW = Math.min(currentKg, kg180, targetKg ?? Infinity) - 1.5;
  const maxW = Math.max(currentKg, kg180, targetKg ?? -Infinity) + 1.5;
  const rangeW = maxW - minW || 2;
  const xOf = (day: number) => (day / 180) * W;
  const yOf = (kg: number)  => H - ((kg - minW) / rangeW) * H;

  const projLine = `M${xOf(0).toFixed(1)},${yOf(currentKg).toFixed(1)} L${xOf(180).toFixed(1)},${yOf(kg180).toFixed(1)}`;
  const markers  = [30, 90, 180];

  return (
    <article className="panel weight-projection-panel">
      <div className="panel-head">
        <div>
          <p className="eyebrow">Proyección</p>
          <h2>Peso a futuro</h2>
        </div>
        <span className={`badge ${rateColor}`}>{rateLabel}</span>
      </div>

      <p className="projection-intro">
        Basado en tu ingesta media de los últimos{" "}
        <strong>{daysWithData.length} días</strong> ({avgKcal} kcal/día vs {tdee} kcal TDEE).
        Déficit diario: <strong>{dailyDelta > 0 ? `−${dailyDelta}` : `+${Math.abs(dailyDelta)}`} kcal</strong>.
      </p>

      {/* Tarjetas de proyección */}
      <div className="projection-cards">
        {[
          { label: "En 30 días", kg: kg30, days: 30 },
          { label: "En 90 días", kg: kg90, days: 90 },
          { label: "En 180 días", kg: kg180, days: 180 },
        ].map(({ label, kg, days }) => {
          const diff = Math.round((currentKg - kg) * 10) / 10;
          const isLoss = diff > 0;
          return (
            <div key={days} className="projection-card">
              <span className="projection-card-label">{label}</span>
              <span className="projection-card-kg">{kg} kg</span>
              <span className={`projection-card-diff ${isLoss ? "loss" : "gain"}`}>
                {isLoss ? `−${diff}` : `+${Math.abs(diff)}`} kg
              </span>
            </div>
          );
        })}
      </div>

      {/* SVG línea de proyección */}
      <svg viewBox={`0 0 ${W} ${H + 24}`} className="projection-chart" aria-hidden="true">
        {/* Línea objetivo */}
        {targetKg && targetKg >= minW && targetKg <= maxW && (
          <line
            x1={0} y1={yOf(targetKg)} x2={W} y2={yOf(targetKg)}
            stroke="var(--amber)" strokeWidth="1" strokeDasharray="5 3"
          />
        )}
        {/* Área bajo la proyección */}
        <path
          d={`${projLine} L${xOf(180)},${H} L${xOf(0)},${H} Z`}
          fill={dailyDelta > 0 ? "rgba(74,222,128,0.07)" : "rgba(59,130,246,0.07)"}
        />
        {/* Línea de proyección */}
        <path d={projLine} fill="none" stroke={dailyDelta > 0 ? "var(--green)" : "var(--blue, #3b82f6)"} strokeWidth="2" strokeDasharray="8 4" />
        {/* Punto actual */}
        <circle cx={xOf(0)} cy={yOf(currentKg)} r="4" fill="var(--green)" />
        <text x={xOf(0) + 6} y={yOf(currentKg) - 6} fill="var(--green)" fontSize="10" fontWeight="600">
          {currentKg} kg
        </text>
        {/* Marcadores en 30/90/180 días */}
        {markers.map((d) => (
          <g key={d}>
            <line x1={xOf(d)} y1={0} x2={xOf(d)} y2={H} stroke="rgba(150,163,144,0.2)" strokeWidth="1" strokeDasharray="3 3" />
            <text x={xOf(d)} y={H + 17} textAnchor="middle" fill="rgba(150,163,144,0.7)" fontSize="10">
              {d}d
            </text>
          </g>
        ))}
        {/* Etiqueta objetivo */}
        {targetKg && targetKg >= minW && targetKg <= maxW && (
          <text x={W - 2} y={yOf(targetKg) - 4} textAnchor="end" fill="var(--amber)" fontSize="9">
            objetivo {targetKg} kg
          </text>
        )}
      </svg>

      {/* Progreso hacia objetivo */}
      {targetKg && currentKg > targetKg && (
        <div className="projection-target">
          <div className="projection-target-row">
            <span>Objetivo: <strong>{targetKg} kg</strong></span>
            <span>Faltan <strong>{Math.round((currentKg - targetKg) * 10) / 10} kg</strong></span>
            {daysToTarget && (
              <span className="badge amber">
                ~{daysToTarget < 365
                  ? `${Math.round(daysToTarget / 7)} semanas`
                  : `${(daysToTarget / 365).toFixed(1)} años`}
              </span>
            )}
          </div>
          <div className="projection-progress-bar">
            <div
              className="projection-progress-fill"
              style={{
                width: `${Math.min(100, Math.max(0, ((profile.weightKg - currentKg) / (profile.weightKg - targetKg)) * 100))}%`,
              }}
            />
          </div>
        </div>
      )}

      {/* Alertas */}
      {isAggressive && (
        <div className="projection-alert projection-alert--danger">
          ⚠ Ritmo agresivo ({Math.abs(weeklyKg).toFixed(2)} kg/semana). Riesgo de pérdida muscular. Lo
          recomendado es ≤ 0,5 kg/semana.
        </div>
      )}
      {isSurplus && profile.goal === "fat_loss" && (
        <div className="projection-alert projection-alert--warning">
          Estás en superávit calórico pero tu objetivo es pérdida de grasa. Ajusta la ingesta.
        </div>
      )}

      {/* Recomendaciones */}
      <div className="projection-recommendations">
        <p className="projection-rec-title">Recomendaciones</p>
        <ul>
          {isSlow && profile.goal === "fat_loss" && (
            <li>Tu déficit es pequeño. Prueba reducir 150–200 kcal más al día o añadir 20 min de cardio.</li>
          )}
          {isAggressive && (
            <li>Aumenta 200–300 kcal/día para proteger el músculo. La pérdida de grasa seguirá siendo efectiva.</li>
          )}
          {isHealthy && dailyDelta > 0 && (
            <li>Ritmo saludable. Mantén la constancia y los resultados llegarán.</li>
          )}
          <li>
            Proteína recomendada:{" "}
            <strong>{protRange.recommendedMin}–{protRange.target} g/día</strong> para preservar masa muscular
            {usesEspenAdjustedWeight(profile)
              ? " (peso ajustado ESPEN)"
              : ` (${(protRange.target / currentKg).toFixed(1)} g/kg)`}
            .
          </li>
          <li>
            Agua recomendada: <strong>{Math.round(currentKg * 35)} ml/día</strong> ({(currentKg * 35 / 1000).toFixed(1)} L).
          </li>
          {profile.gymDays.length < 3 && profile.goal !== "maintain" && (
            <li>Añadir 1–2 días de entrenamiento de fuerza aceleraría la recomposición.</li>
          )}
        </ul>
      </div>
    </article>
  );
}
