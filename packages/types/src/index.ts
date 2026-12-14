// Tipos compartidos de FoodOS.
// Los usan apps/web hoy, y apps/mobile y apps/desktop en el futuro.
// Reflejan el modelo de datos de supabase/schema.sql (ver docs/data-model.md).

import type { FoodStateConfidence, NutrientKey, NutrientStatus, QuantityLowConfidenceReason } from "./nutrient-value";

export type StorageName = "Nevera" | "Congelador" | "Despensa";

/** Dimensión física que declara un `unitSize`: "g" para un conteo de sólido
    (ej. 1 huevo = 60 g), "ml" para líquido (ej. 1 lata = 250 ml). Sin esta
    etiqueta, `unitSize` es un número que no dice de qué magnitud es — un 60
    podría ser gramos o mililitros y nada distingue un caso del otro. Ver
    convertQty() en apps/web/src/lib/utils.ts: sin unitSizeUnit (o si no
    coincide con la dimensión pedida), la conversión de "ud" a masa o
    volumen se rehúsa (null) en vez de asumir. */
export type UnitSizeUnit = "g" | "ml";

export interface InventoryItem {
  id: string;
  name: string;
  qty: number;
  unit: string;
  storage: StorageName;
  /** Fecha ISO yyyy-mm-dd */
  expires: string;
  price: number;
  /** kcal por 100 g */
  kcal: number;
  /** Proteína por 100 g */
  protein: number;
  /** Hidratos de carbono por 100 g (de OFF / USDA) */
  carbs?: number;
  /** Grasas totales por 100 g (de OFF / USDA) */
  fat?: number;
  /** Sal por 100 g en g (de OFF) */
  salt?: number;
  /** Fibra por 100 g en g (de OFF / USDA) */
  fiber?: number;
  /** Azúcares por 100 g en g (de OFF) */
  sugars?: number;
  /** Cantidad que representa 1 unidad cuando unit==="ud" (ej. una lata de 250 ml).
      Si no se indica, se asume 60 — solo como ESCALA para estimar macros
      (ver toGrams en utils.ts), nunca para descontar/comparar contra masa o
      volumen sin que unitSizeUnit declare de qué magnitud es. */
  unitSize?: number;
  /** Dimensión de unitSize ("g" o "ml") — ver UnitSizeUnit. Sin ella,
      convertQty() no puede usar unitSize para cruzar a masa o volumen. */
  unitSizeUnit?: UnitSizeUnit;
  /** Marca del producto (de OFF), si está disponible. */
  brand?: string;
  /** URL de la foto del producto (de OFF) — solo se enlaza, no se descarga ni se aloja. */
  imageUrl?: string;
  /** Tags de alérgenos de Open Food Facts (ej. "en:gluten", "en:milk"), sin traducir. */
  allergenTags?: string[];
  /**
   * Origen de los datos nutricionales (kcal/protein) de este lote.
   * "ai" = estimado por un modelo de lenguaje, no viene de una base de datos
   * verificada — mostrar como aproximado y animar a revisarlo.
   */
  dataSource?: "local" | "off" | "usda" | "ai" | "manual";
  /**
   * PR3a — procedencia por nutriente, independiente de `dataSource` (que
   * describe el LOTE, no cada campo). Ausente = equivalente a "unknown"
   * para esa clave: no fijar aquí un valor por defecto sustituye a la
   * ausencia real. El número de kcal/protein/carbs/fat/salt/fiber/sugars
   * NUNCA cambia por esto — este campo describe cuánto confiar en el
   * número que ya existe, no lo sustituye. Ver
   * docs/NUTRITION_V4_DATA_INTEGRITY_DESIGN.md §1.3/§1.6.
   */
  nutrientStatus?: Partial<Record<NutrientKey, NutrientStatus>>;
  /**
   * PR3a — confianza en que la referencia usada describe el alimento en el
   * estado (crudo/cocido/...) en que realmente se consume. Eje
   * independiente de `nutrientStatus`: un valor `known_nonzero` con
   * `foodStateConfidence: "unknown"` sigue sin ser fiable para Nutrition
   * v4 (ver el documento de diseño, §1.6).
   */
  foodStateConfidence?: FoodStateConfidence;
}

export interface CartItem {
  id: string;
  name: string;
  qty: number;
  unit: string;
  price: number;
  store: string;
  checked: boolean;
  /** Origen del item para mostrar badge contextual */
  source?: "manual" | "plan" | "lowstock" | "recipe";
  /** Motivo concreto por el que está en el carrito, ej. "Para: Bowl de pollo".
      Para items de receta/plan; se muestra bajo el nombre en el carrito. */
  reason?: string;
  /** Cantidad que representa 1 unidad cuando unit==="ud", heredado del item de inventario origen. */
  unitSize?: number;
  /** Dimensión de unitSize ("g"/"ml"), heredada del item de inventario origen. */
  unitSizeUnit?: UnitSizeUnit;
}

export type MovementType = "expense" | "income";

export interface Movement {
  id: string;
  type: MovementType;
  amount: number;
  category: string;
  description: string;
  /** Fecha ISO yyyy-mm-dd */
  date: string;
}

export type IncomeFrequency = "weekly" | "biweekly" | "monthly" | "yearly";

/** Gasto fijo mensual recurrente (alquiler, suscripciones, suministros…). */
export interface RecurringExpense {
  id: string;
  name: string;
  amount: number;
  frequency: IncomeFrequency;
  category: string;
  active: boolean;
}

/** Fuente de ingreso recurrente (PDF §8.1). */
export interface IncomeSource {
  id: string;
  name: string;
  amount: number;
  frequency: IncomeFrequency;
  /** Dia del mes en que se cobra (1-31), opcional. */
  dayOfMonth: number | null;
  active: boolean;
}

/** Meta de ahorro con nombre propio (ej. "Viaje en agosto"), en vez de solo un % abstracto. */
export interface SavingsGoal {
  name: string;
  targetAmount: number;
  /** Fecha ISO yyyy-mm-dd objetivo, opcional. */
  targetDate: string | null;
  /** Fecha ISO en que se creó la meta — desde aquí se estima el progreso acumulado. */
  createdAt: string;
}

/** Ingrediente de receta con cantidad, para poder escalar (PDF §5.3). */
export interface RecipeIngredient {
  name: string;
  quantity: number;
  unit: string;
  /** Macros por 100 g — opcionales, se rellenan en la UI al crear/editar receta */
  kcalPer100?: number;
  proteinPer100?: number;
  carbsPer100?: number;
  fatPer100?: number;
  /** Cantidad por unidad cuando unit==="ud" (ej. 1 huevo = 60g). Si no se indica, se asume 60
      solo como escala para macros — ver nota de unitSizeUnit en InventoryItem. */
  unitSize?: number;
  /** Dimensión de unitSize ("g" o "ml") — ver UnitSizeUnit en InventoryItem. */
  unitSizeUnit?: UnitSizeUnit;
  /** PR3a — mismo significado que en InventoryItem: procedencia por
      nutriente, independiente del número. Ausente = "unknown" para esa
      clave. Debe sobrevivir tanto a la búsqueda/selección del ingrediente
      como a la serialización final de la receta (ver ingToRecord en
      CreateRecipeModal.tsx/EditRecipeModal.tsx). */
  nutrientStatus?: Partial<Record<NutrientKey, NutrientStatus>>;
  /** PR3a — mismo significado que en InventoryItem. */
  foodStateConfidence?: FoodStateConfidence;
}

export interface Recipe {
  id: string;
  title: string;
  ingredients: RecipeIngredient[];
  /** Macros POR RACION */
  kcal: number;
  protein: number;
  carbs: number;
  fat: number;
  /** Coste por racion en EUR */
  cost: number;
  image: string;
  time: number;
  servings: number;
  difficulty: string;
  tags: string[];
  steps: string[];
  /** true si la genero la IA (PDF §15.7) */
  aiGenerated?: boolean;
  /** Una frase de la IA explicando por qué esta receta encaja AHORA con el
      usuario: qué ingrediente del inventario aprovecha (sobre todo si caduca
      pronto), qué macros pendientes cubre, o cómo respeta el presupuesto
      (why_this_recipe, PDF §15). Solo en recetas generadas por IA. */
  whyThisRecipe?: string;
}

export interface MacroTotals {
  kcal: number;
  protein: number;
  carbs: number;
  fat: number;
}

export type FoodLogSource = "recipe" | "inventory" | "manual";

export type MealType = "breakfast" | "lunch" | "dinner" | "snack";

/** Borrado de una entrada del diario pendiente de confirmar (ver food-log-deletions.ts). */
export interface FoodLogDeletion {
  /** Id de la fila de `food_log` (uuid en minúsculas). */
  id: string;
  /** Acción que la quitó: confirmar una no retira un borrado posterior de la misma entrada. */
  opId: string;
}

/** Snapshot de un item de inventario en el momento de consumirlo: permite
    recrearlo si fue eliminado por completo (qty llegó a 0) y luego se
    borra/edita la entrada del diario que lo consumió. */
export interface InventorySnapshot {
  storage: StorageName;
  expires: string;
  price: number;
  kcal: number;
  protein: number;
  carbs?: number;
  fat?: number;
  salt?: number;
  fiber?: number;
  sugars?: number;
  unitSize?: number;
  unitSizeUnit?: UnitSizeUnit;
}

/** Entrada del diario de comidas (espejo de la tabla food_log). */
export interface FoodLogEntry extends MacroTotals {
  id: string;
  /** Fecha ISO yyyy-mm-dd */
  date: string;
  /** Hora HH:mm */
  time: string;
  name: string;
  /** Cantidad consumida (g/ml/ud), si aplica. */
  qty: number | null;
  unit: string | null;
  source: FoodLogSource;
  /** Tipo de comida: se infiere de la hora al registrar (PDF §9.5). */
  mealType: MealType;
  /** Id del item de inventario consumido, para poder localizarlo al editar/borrar. */
  inventoryItemId?: string;
  inventorySnapshot?: InventorySnapshot;
  /** Para recetas cocinadas o platos elaborados que descontaron de varios
      items de inventario: uno por ingrediente, para poder devolverlos todos
      si se borra esta entrada. */
  consumedIngredients?: Array<{
    inventoryItemId?: string;
    name: string;
    qty: number;
    unit: string;
    snapshot?: InventorySnapshot;
  }>;
  /**
   * PR3 — procedencia por macro, decidida en el MOMENTO de escribir la
   * entrada (nunca inferida después del número): solo `kcal`/`protein`/
   * `carbs`/`fat` existen aquí. El número visible NO cambia por esto; el
   * campo describe cuánto confiar en él. **Ausente = entrada anterior a PR3
   * (o de una migración): equivale a `legacy_unlabeled` para sus cuatro
   * macros, nunca a `known_*`.** Un estado presente debe ser coherente con el
   * número guardado (`known_zero` ⇔ 0, `known_nonzero` ⇒ > 0), o el kernel de
   * cobertura rechazaría la ventana entera. Ver
   * docs/NUTRITION_V4_DATA_INTEGRITY_DESIGN.md §18.
   */
  nutrientStatus?: Partial<Record<NutrientKey, NutrientStatus>>;
  /**
   * PR3 — confianza en la cantidad registrada. Solo se escribe cuando hay un
   * motivo concreto para NO fiarse (`level: "low"`): PR3 nunca afirma `"high"`
   * sin una comprobación positiva, y su ausencia se lee como baja.
   *
   * §20 — `"high"` solo lo emite un consumo directo de inventario declarado
   * como pesado, en `"g"`/`"kg"`. `declaredGrams` SIEMPRE son gramos — nunca
   * la unidad de la entrada (`unit`/`qty` arriba) — y solo acompaña a
   * `level:"high"`; la relectura lo compara contra `qty` convertido a
   * gramos, nunca contra `qty` directamente (docs/NUTRITION_V4_DATA_INTEGRITY_DESIGN.md §20.5/§20.7).
   */
  quantityConfidence?: { level: "high" | "low"; reason?: QuantityLowConfidenceReason; declaredGrams?: number };
  /** PR3 — mismo significado que en InventoryItem (eje independiente de
      `nutrientStatus`). Ausente = "unknown". */
  foodStateConfidence?: FoodStateConfidence;
  /**
   * PR3 — solo `true`, solo en filas de DEMOSTRACIÓN escritas por el propio
   * código (`seedHistorico`, "Cargar datos demo"): no representan ninguna
   * ingesta real. Nunca aportan nutrientes ni cobertura; se filtran por
   * entrada (nunca por día) antes de agregar, y la ventana no se reduce.
   */
  synthetic?: true;
}

// ---------- Perfil fisico y objetivos (PDF §9) ----------

export type Sex = "male" | "female";

export type ActivityLevel = "sedentary" | "light" | "moderate" | "active" | "very_active";

export type GoalMode = "fat_loss" | "muscle_gain" | "recomp" | "maintain";

/** Entrada del historial de peso corporal. */
export interface WeightEntry {
  /** Fecha ISO yyyy-mm-dd */
  date: string;
  kg: number;
}

/** Nivel de confianza de una estimación derivada de datos del usuario
    (tendencia de peso, TDEE adaptativo...) — basado en cuántos datos válidos
    hay disponibles, no en la precisión estadística real de la estimación. */
export type ConfidenceLevel = "low" | "moderate" | "high";

/**
 * Resultado de calcWeightTrend(): peso suavizado (mediana móvil + EWMA) y su
 * pendiente diaria, calculados sobre una ventana de hasta 28 días. Solo
 * informativo — no modifica ningún objetivo por sí solo.
 */
export interface WeightTrendResult {
  /** Último peso registrado tal cual (sin suavizar). */
  latestWeightKg: number;
  /** Peso suavizado (EWMA sobre mediana móvil de 3) en el punto más reciente. */
  trendWeightKg: number;
  slopeKgPerDay: number;
  weeklyChangeKg: number;
  weeklyChangePercent: number;
  /** Cuántas entradas de peso había dentro de la ventana usada. */
  validMeasurements: number;
  confidence: ConfidenceLevel;
  /**
   * Score continuo (0-1) del que sale `confidence` — combina cantidad de
   * datos, cobertura temporal real (no solo conteo: 14 mediciones en 3 días
   * puntúan mal aquí aunque cuenten como "muchas"), regularidad del registro
   * y calidad del ajuste de la regresión (R²). Ver N7 en
   * docs/REVISION_NUTRICION_PR48-52.md — antes `confidence` dependía
   * únicamente del número de mediciones. Se expone para diagnóstico/UI, no
   * es un contrato estable para tomar decisiones fuera de esta librería
   * (usa `confidence` para eso).
   */
  qualityScore: number;
}

/** Cobertura de registro de ingesta en una ventana de días — cuánto se puede
    confiar en el promedio de kcal calculado sobre esos días. */
export interface IntakeCoverageResult {
  avgKcal: number;
  /** Fracción (0-1) de días de la ventana con registro suficiente. */
  coverageFraction: number;
  daysWithData: number;
  windowDays: number;
}

/** Avisos de calidad del propio cálculo adaptativo (no de seguridad del
    objetivo — ver SafetyWarning). */
export type AdaptiveTdeeWarning = "tdee_estimates_strongly_disagree";

/**
 * Resultado de calcAdaptiveTdee(): TDEE inicial (fórmula Mifflin-St Jeor +
 * actividad) combinado con el TDEE observado (ingesta real vs. tendencia de
 * peso real). Solo informativo en su primera versión — no cambia ningún
 * objetivo por sí solo.
 */
export interface AdaptiveTdeeResult {
  initialKcal: number;
  /** null si no hay suficiente tendencia de peso o cobertura de ingesta. */
  observedKcal: number | null;
  combinedKcal: number;
  confidence: ConfidenceLevel | "insufficient_data";
  /** "tdee_estimates_strongly_disagree" si el observado difiere del inicial
      en más de un 30% — señal de datos sospechosos (infrarregistro, agua,
      creatina...), no un juicio fisiológico. Vacío si no hay avisos. */
  warnings: AdaptiveTdeeWarning[];
}

/**
 * Diagnóstico interno completo del motor adaptativo — pensado para depurar
 * "por qué no me deja generar una propuesta" sin adivinar por consola.
 * A diferencia de evaluateAdjustmentProposal (que para en el primer criterio
 * que falla), ineligibilityReasons acumula TODOS los motivos a la vez.
 */
export interface AdaptiveDiagnostics {
  evaluationStart: string;
  evaluationEnd: string;
  averageLoggedCalories: number | null;
  calorieCoverage: number | null;
  weightMeasurements: number;
  /** Cambio total (kg) entre el primer y último registro crudo de la ventana. */
  rawWeightChangeKg: number | null;
  /** Cambio total (kg) que predice la pendiente suavizada en ese mismo tramo. */
  smoothedWeightChangeKg: number | null;
  regressionSlopeKgPerDay: number | null;
  initialTdeeKcal: number;
  observedTdeeKcal: number | null;
  blendedTdeeKcal: number;
  /** Peso (0-1) que recibe el TDEE observado en la media ponderada — ver
      ADAPTIVE_CONFIDENCE_WEIGHTS. NO es una medida de calidad de los datos
      (para eso, weightTrendQualityScore). */
  confidenceScore: number;
  confidenceLevel: ConfidenceLevel | "insufficient_data";
  /** Score de calidad (0-1) de la tendencia de peso en sí — ver
      WeightTrendResult.qualityScore. null si no hubo suficientes mediciones
      para calcular tendencia. */
  weightTrendQualityScore: number | null;
  proposalEligible: boolean;
  ineligibilityReasons: string[];
  /** Adaptive v3 — el AdjustmentDecision COMPLETO calculado por
      evaluateAdaptiveState(), la misma fuente que produjo
      proposalEligible/ineligibilityReasons de arriba. Los consumidores que
      necesiten deltaKcal/proposedTargetKcal/reason (p.ej. para crear la
      propuesta) deben leerlo de aquí — nunca volver a llamar a
      evaluateAdaptiveState() por su cuenta con inputs recalculados aparte,
      eso reintroduciría la doble fuente de verdad que este campo existe
      para evitar. */
  decision: AdjustmentDecision;
}

/**
 * Adaptive v3 (ver docs/NUTRITION_V3_DECISIONES.md §6.5): posición del
 * ritmo observado (weeklyChangePercent) respecto a la banda del objetivo.
 * "above"/"below" son respecto al signo de la banda, no "bueno/malo" —
 * "above" significa numéricamente más alto que el máximo de la banda
 * (engorda más rápido / adelgaza más despacio de lo esperado, según el
 * objetivo), "below" lo contrario. null si no hay tendencia de peso
 * suficiente para evaluarlo.
 */
export type WeightTrajectoryAssessment = "inside" | "below" | "above";

/**
 * Resultado de evaluateAdaptiveState() (Adaptive v3 — antes
 * evaluateAdjustmentProposal): si se cumplen los criterios mínimos para
 * proponer (nunca aplicar solo) un ajuste de calorías basado en el RITMO
 * observado vs. la banda objetivo del goal — NO en el TDEE adaptativo vía
 * 7700 (ese sigue existiendo solo como diagnóstico, ver AdaptiveTdeeResult).
 * shouldPropose=false siempre trae deltaKcal 0 y proposedTargetKcal igual
 * al actual — el reason explica por qué no procede.
 */
export interface AdjustmentDecision {
  shouldPropose: boolean;
  /** Entre -150 y 150 kcal cuando shouldPropose es true (ver migración de
      nutrition_adjustment_proposals) — nunca se propone un salto brusco.
      En Adaptive v3 el controlador normal solo produce -100/0/+100; el
      rango ±150 es un hard cap de esquema/seguridad, no un segundo
      escalón que el algoritmo seleccione por sí mismo. */
  deltaKcal: number;
  proposedTargetKcal: number;
  reason: string;
  /** null si no hay tendencia de peso suficiente para evaluar la banda. */
  trajectory: WeightTrajectoryAssessment | null;
  /** Todos los motivos de bloqueo acumulados (no solo el primero) — para
      diagnóstico ("¿por qué no me deja generar una propuesta?"). Vacío si
      shouldPropose es true. */
  blockingReasons: string[];
}

export type AdjustmentProposalStatus = "pending" | "accepted" | "rejected" | "expired";

/**
 * Instantánea de los datos del perfil que influyen en el cálculo adaptativo,
 * tomada en el momento de generar una propuesta — permite detectar que la
 * propuesta quedó obsoleta si el usuario cambia algo relevante antes de
 * aceptarla (ver isProposalStale en nutrition.ts y N4 en
 * docs/REVISION_NUTRICION_PR48-52.md). No incluye "objetivo manual" porque
 * ese campo todavía no existe en FoodOS.
 *
 * PR4 (auditoría final de nutrition-v3, ver
 * docs/NUTRITION_V3_DECISIONES.md §6.11): añade age/sex/heightCm/
 * bodyFatPct — los cuatro cambian materialmente el plan calculado (RMR,
 * IMC, base de proteína) y no estaban cubiertos. Deliberadamente NO
 * incluye:
 *   - bodyFatSource: en v3 la procedencia del % graso es solo
 *     informativa/UX, no cambia ningún target (ver §2.4/§9) — incluirla
 *     sería ruido en el fingerprint. Si en el futuro la fuente empieza a
 *     modificar confianza o macros, ahí sí debe entrar.
 *   - gymDays: el offset adaptativo (adaptiveKcalOffsetKcal) se suma como
 *     término plano en calcDailyTargets, independiente del tipo de día
 *     — evaluateAdaptiveState() ni siquiera recibe gymDay como input, así
 *     que la DECISIÓN del ajuste no depende de qué días son de gym.
 *     gymDays sí afecta qué target concreto ve el usuario cada día, pero
 *     eso se recalcula en vivo en la UI, no es parte de lo que este
 *     fingerprint protege (si la propuesta sigue siendo válida).
 */
export interface AdjustmentProfileFingerprint {
  goal: GoalMode;
  weightKg: number;
  heightCm: number;
  age: number;
  sex: Sex;
  bodyFatPct: number | null;
  activityLevel: ActivityLevel;
  activityModelVersion: ActivityModelVersion;
  trainingActivity: TrainingActivityProfile | null;
  macroPreference: MacroPreference;
  adaptiveKcalOffsetKcal: number;
  /** nutrition-v3.1: versión del motor (NUTRITION_ENGINE_VERSION) con la que
      se generó esta huella. Una propuesta creada bajo un motor distinto al
      actual queda obsoleta aunque ningún otro campo del perfil haya cambiado
      — un cambio de fórmula (p.ej. el MET de cardio) puede mover el TDEE
      calculado sin que el perfil en sí cambie. Fingerprints anteriores a
      este campo (undefined) siempre difieren del motor actual, así que
      también quedan obsoletas — comportamiento correcto para la transición,
      no un caso especial aparte. */
  engineVersion: string;
}

/**
 * Todo el contexto numérico con el que el motor decidió proponer (o no) el
 * ajuste — se guarda junto a la propuesta (columna evidence, jsonb) para que
 * siga siendo auditable aunque una versión futura del algoritmo cambie la
 * fórmula. Ver N13 en docs/REVISION_NUTRICION_PR48-52.md.
 */
export interface AdjustmentProposalEvidence {
  evaluationWindow: { start: string; end: string };
  intakeCoverage: number | null;
  averageIntakeKcal: number | null;
  weightMeasurements: number;
  regressionSlopeKgPerDay: number | null;
  confidence: ConfidenceLevel | "insufficient_data";
  /** Ver WeightTrendResult.qualityScore (N7) — null si no hubo tendencia. */
  weightTrendQualityScore: number | null;
  initialTdeeKcal: number;
  observedTdeeKcal: number | null;
  combinedTdeeKcal: number;
  warnings: AdaptiveTdeeWarning[];
  engineVersion: string;
  /** Con qué perfil se generó — ver AdjustmentProfileFingerprint. Opcional
      solo por compatibilidad con propuestas creadas antes de PR9. */
  profileFingerprint?: AdjustmentProfileFingerprint;
}

/** Espejo de una fila de nutrition_adjustment_proposals — nunca se aplica
    sola, siempre requiere una decisión explícita del usuario (aceptar/rechazar). */
export interface AdjustmentProposal {
  id: string;
  currentTargetKcal: number;
  proposedTargetKcal: number;
  deltaKcal: number;
  reason: string;
  status: AdjustmentProposalStatus;
  createdAt: string;
  resolvedAt: string | null;
  evidence?: AdjustmentProposalEvidence;
}

/**
 * Resultado de aceptar/rechazar una propuesta vía fn_accept_nutrition_adjustment
 * (RPC transaccional — ver supabase/migrations). La UI NO debe mutar ningún
 * estado local (perfil, pendingAdjustmentProposal...) hasta recibir ok:true:
 * Supabase puede rechazar la operación (propuesta ya resuelta por otro
 * dispositivo, error de red, RLS) y un catch silencioso dejaría al usuario
 * viendo un "aplicado" que nunca llegó a la base de datos.
 */
export type AcceptAdjustmentResult =
  | { ok: true; status: "accepted" | "rejected"; newOffsetKcal: number | null }
  // `staleSession` (corrección de revisión, P1 "falta proteger operaciones
  // directas que cambian de sesión mientras esperan"): opcional para no
  // romper ningún caller existente — todos ya tratan cualquier `ok:false`
  // como "no aplicar la mutación local, mostrar aviso". Un caller que
  // quiera distinguir "de verdad falló" de "la sesión cambió mientras
  // tanto, ignóralo en silencio" puede comprobar este campo explícitamente.
  | { ok: false; error: string; staleSession?: true };

/** Perfil fisico del usuario (PDF §9.1). Todos los campos editables. */
export interface PhysicalProfile {
  age: number;
  sex: Sex;
  heightCm: number;
  weightKg: number;
  /** % de grasa corporal, opcional — afina la proteina usando masa magra. */
  bodyFatPct: number | null;
  /** Procedencia de bodyFatPct — ver BodyFatSource. undefined/null = sin
      procedencia registrada. */
  bodyFatSource?: BodyFatSource | null;
  activityLevel: ActivityLevel;
  goal: GoalMode;
  /** Dias de gym: 0=Domingo, 1=Lunes ... 6=Sabado (ciclado calorico §9.4). */
  gymDays: number[];
  allergies: string[];
  excludedFoods: string[];
  /** Peso objetivo en kg, para la grafica de progreso. */
  targetWeightKg?: number;
  /** Nivel de experiencia entrenando — afina el volumen/complejidad que sugiere la IA. */
  experienceLevel?: ExperienceLevel;
  /** Material disponible — afina qué ejercicios puede sugerir la IA. */
  equipmentAccess?: EquipmentAccess;
  /** Qué modelo interpreta activityLevel — ver ActivityModelVersion. Por defecto "legacy_total_pal". */
  activityModelVersion?: ActivityModelVersion;
  /** Cuestionario del modelo nuevo — solo se usa (y solo hace falta rellenarlo)
      cuando activityModelVersion === "lifestyle_plus_training". */
  trainingActivity?: TrainingActivityProfile;
  /** Ajuste (kcal/día) aceptado explícitamente por el usuario a partir de una
      propuesta del motor adaptativo (PR6) — se suma al kcal calculado por la
      fórmula en calcDailyTargets. 0/undefined = sin ajuste, comportamiento
      idéntico a antes de que existiera este campo. Nunca lo escribe nada
      salvo aceptar una AdjustmentProposal explícitamente. */
  adaptiveKcalOffsetKcal?: number;
  /** Fecha (YYYY-MM-DD) desde la que el motor adaptativo puede usar datos de
      peso/ingesta para calcular tendencia y TDEE observado — null/undefined
      significa "usa toda la ventana normal" (comportamiento idéntico a antes
      de PR9). Se resetea a hoy cada vez que cambia algo que invalida el
      histórico anterior como referencia (objetivo, actividad, modelo de
      actividad) — ver isRelevantCalibrationChange en nutrition.ts. */
  adaptiveCalibrationStartedAt?: string | null;
  /** Fecha (YYYY-MM-DD) del último cambio de objetivo/actividad — distinta de
      adaptiveCalibrationStartedAt para poder mostrar en la UI "por qué" se
      reinició la calibración sin ambigüedad, y de lastAdjustmentDecisionAt
      (que es sobre aceptar/rechazar propuestas, no sobre editar el perfil). */
  lastTargetChangedAt?: string | null;
  /** nutrition-v3.1: última NUTRITION_ENGINE_VERSION bajo la que se confirmó
      la ventana de calibración adaptativa de este perfil. undefined/valor
      distinto al motor actual = pendiente de transición — ver
      applyEngineVersionTransition en nutrition.ts. Un cambio de fórmula
      (p.ej. el MET de cardio) puede mover el TDEE calculado sin que el
      usuario haya tocado su perfil; sin este campo, el histórico de
      peso/ingesta recogido contra el TDEE antiguo se seguiría mezclando con
      la evaluación bajo la fórmula nueva. */
  lastCalculationEngineVersion?: string;
}

/**
 * Cuestionario de "lifestyle_plus_training": vida cotidiana y entrenamiento
 * declarados por separado, en vez de un único nivel combinado (activityLevel).
 *
 * v3 (ver docs/NUTRITION_V3_DECISIONES.md §2.1): duración de fuerza y de
 * cardio separadas — v2 tenía un único avgSessionDurationMin aplicado a
 * ambas, así que "5 días fuerza + 5 días cardio + 60 min" se interpretaba
 * como 600 min/semana en vez de sesiones combinadas de 60 min.
 */
/** Tipo de sesión de cardio — nutrition-v3.1 (ver docs/NUTRITION_V3_DECISIONES.md §11).
    Determina qué fila de CARDIO_MET_TABLE se usa; "other" es el cajón de
    sastre explícito elegido por el usuario, distinto de "sin declarar". */
export type CardioType = "walk" | "incline_treadmill" | "bike" | "elliptical" | "run" | "row" | "other";

/** Intensidad autopercibida vía "talk test" — suave: conversación normal;
    moderada: se puede hablar pero con algo de dificultad; intensa: solo
    frases cortas. nutrition-v3.1. */
export type CardioIntensity = "light" | "moderate" | "vigorous";

/** Intensidad de la sesión de fuerza — NO es un talk test como en cardio;
    se clasifica por estructura de sesión (ejercicios predominantes,
    repeticiones, descansos), ver StrengthIntensity en la interfaz
    TrainingActivityProfile más abajo. nutrition-v3.1. */
export type StrengthIntensity = "light" | "moderate" | "vigorous";

export interface TrainingActivityProfile {
  /** Actividad cotidiana SIN contar el entrenamiento (trabajo, desplazamientos, tareas de casa). */
  lifestyleActivity: ActivityLevel;
  strengthDaysPerWeek: number;
  cardioDaysPerWeek: number;
  /** Duración media de una sesión de fuerza, en minutos. Por defecto es
      tiempo EXCLUSIVO de fuerza (ver strengthAvgDurationMinIncludesCardio) —
      no incluye el cardio salvo que ese flag lo indique explícitamente. */
  strengthAvgDurationMin: number;
  /** Duración media de una sesión de cardio, en minutos. */
  cardioAvgDurationMin: number;
  /** Pasos diarios habituales — se guarda para afinar el modelo adaptativo más
      adelante (PR5/PR6); todavía no se usa en el cálculo de TDEE. */
  habitualSteps?: number | null;
  /** true si strengthAvgDurationMin/cardioAvgDurationMin vinieron de migrar
      automáticamente el avgSessionDurationMin legacy (mismo valor copiado a
      ambos campos) y el usuario todavía no ha confirmado que sean correctos
      por separado — ver migrateLegacyTrainingActivity en nutrition.ts y
      docs/NUTRITION_V3_DECISIONES.md §10. No tratar como dato confirmado
      mientras sea true. */
  legacyDurationUnconfirmed?: boolean;

  // ─── nutrition-v3.1 (ver docs/NUTRITION_V3_DECISIONES.md §11) ────────────

  /** Tipo de cardio declarado. null/undefined = no declarado — el cálculo
      usa un MET "sin confirmar" propio (CARDIO_MET_UNCONFIRMED), NUNCA el de
      "other"+"moderate": no es lo mismo "el usuario eligió genérico" que "no
      sabemos nada". Decisional: entra en el fingerprint. */
  cardioType?: CardioType | null;
  /** Intensidad de cardio (talk test). null/undefined = no declarada, mismo
      tratamiento "sin confirmar" que cardioType ausente. Decisional. */
  cardioIntensity?: CardioIntensity | null;
  /** Estructura de la sesión de fuerza — NO es un talk test como cardio (lo
      que separa estos MET en el Compendio es qué ejercicios/descanso, no el
      esfuerzo percibido). null/undefined = "general" por defecto (3.5,
      código 02054 — múltiples ejercicios, 8-15 reps, descansos normales) —
      corrección de revisión: el default anterior (5.0) correspondía en
      realidad al código 02052 (predominio sentadilla/peso muerto), una
      sesión más intensa que "general" y no representativa del caso sin
      especificar. A diferencia de cardio, este default SÍ es representativo
      de una sesión típica sin datos, así que no hace falta una categoría
      "sin confirmar" separada. Decisional. */
  strengthIntensity?: StrengthIntensity | null;
  /** Cuántos días/semana coinciden fuerza y cardio en la MISMA franja
      horaria — acotado a min(strengthDaysPerWeek, cardioDaysPerWeek). Solo
      afecta al cálculo si strengthAvgDurationMinIncludesCardio es true;
      si es false (o no declarado), ambos entrenos son aditivos aunque
      compartan día de calendario. Decisional (junto con el flag de abajo). */
  cardioOverlapDaysPerWeek?: number;
  /** false/undefined (por defecto): strengthAvgDurationMin es tiempo
      EXCLUSIVO de fuerza; el cardio de cardioOverlapDaysPerWeek es tiempo
      adicional aparte, no solapado. true: strengthAvgDurationMin es la
      duración TOTAL de la visita al gimnasio en esos días de solape, y
      cardioAvgDurationMin son minutos DENTRO de esa duración total — nunca
      minutos adicionales. Con true, cardioAvgDurationMin no puede superar
      strengthAvgDurationMin (ver validateTrainingActivity). Decisional. */
  strengthAvgDurationMinIncludesCardio?: boolean;
  /** true = los pasos habituales (habitualSteps) ya incluyen el movimiento
      de este cardio. Puramente informativo mientras los pasos no entren en
      ninguna fórmula de TDEE (igual que habitualSteps hoy) — NO afecta al
      cálculo ni al fingerprint. Se guarda para que la explicación no dé a
      entender que los pasos ya suman calorías. */
  stepsIncludeCardio?: boolean | null;
  /** true/undefined (por defecto): este entrenamiento ya es rutina habitual
      — se trata con la confianza normal del modelo. false: es un plan que
      empieza ahora, todavía no confirmado como hábito — NO reduce el kcal
      calculado (nunca se aplica un descuento arbitrario), pero baja el
      techo de `confidence` en TdeeUncertainty y cambia el texto explicativo.
      Puramente informativo para el cálculo — NO entra en el fingerprint. */
  isHabitual?: boolean;
}

export type ExperienceLevel = "beginner" | "intermediate" | "advanced";

export type EquipmentAccess = "full_gym" | "home_dumbbells" | "bodyweight";

/**
 * Procedencia del % de grasa corporal (PhysicalProfile.bodyFatPct) — v3,
 * procedencia mínima sin sistema completo de confidence/provenance (ver
 * docs/NUTRITION_V3_DECISIONES.md §2.4/§4/§9). undefined/null = sin
 * procedencia registrada (perfiles históricos o no indicado); no existe un
 * valor "unknown" separado porque null ya expresa exactamente eso.
 */
export type BodyFatSource =
  | "dxa"
  | "bia_professional"
  | "smart_scale"
  | "skinfold"
  | "visual_estimate"
  | "other";

/** Plantilla de reparto de grupos musculares por día, elegible en el asistente de IA. */
export type SplitTemplate = "push_pull_legs" | "upper_lower" | "full_body" | "bro_split" | "ai_decide";

/** Objetivo diario de macros. Si hay perfil, se calcula automaticamente. */
export interface NutritionGoal extends MacroTotals {
  mode: GoalMode;
}

/**
 * PR A (coherencia histórica nutricional) — entrada congelada del histórico
 * LOCAL de objetivos nutricionales: qué target aplicó en ESTE DISPOSITIVO
 * para una fecha concreta. `mode`/`calculationVersion`/`recordedAt` son
 * metadatos informativos — nunca deciden qué número se usa ni disparan un
 * recálculo (ver resolveHistoricalGoal en nutrition.ts).
 */
export interface NutritionGoalLedgerEntry extends MacroTotals {
  /** null si el valor original no era un GoalMode reconocido — nunca se
   *  sustituye por un valor inventado como "recomp". */
  mode: GoalMode | null;
  /** Motor que produjo ESTOS targets exactos, o null si se desconoce. */
  calculationVersion: string | null;
  /** Momento de escritura local (ISO), o null si no era parseable — puro diagnóstico. */
  recordedAt: string | null;
}

/** Clave = fecha YYYY-MM-DD. Nunca se reescribe para una fecha ya pasada —
 *  ver recordTodayNutritionGoal en state.tsx. */
export type NutritionGoalsLedger = Record<string, NutritionGoalLedgerEntry>;

/** Fila de nutrition_goals ya saneada (fechas/números/mode/versión
 *  validados) — ver sanitizeRemoteGoalRow en nutrition.ts. */
export interface SanitizedRemoteGoalRow extends MacroTotals {
  mode: GoalMode | null;
  calculationVersion: string | null;
}

export type ResolvedGoalStatus = "known" | "unknown";

/** Resultado del resolver puro central — nunca incluye "future-planned":
 *  las fechas futuras usan la proyección del plan actual (weeklyCycle/
 *  calcDailyTargets), no este resolver histórico. */
export interface ResolvedDailyGoal {
  status: ResolvedGoalStatus;
  targets: MacroTotals | null;
  mode: GoalMode | null;
  source: "remote" | "local" | null;
  calculationVersion: string | null;
}

/**
 * Estados de adherencia diaria:
 * - unknown_target: no existe objetivo histórico resuelto para esa fecha.
 * - unlogged: objetivo conocido, pero sin ingesta registrada ese día.
 * - hit/partial/miss: objetivo conocido y hay datos suficientes para evaluar.
 * unknown_target y unlogged se excluyen del porcentaje y cortan la racha,
 * pero NUNCA se presentan como fracaso nutricional (ver diseño PR A).
 */
export type DayAdherenceStatus = "unknown_target" | "unlogged" | "hit" | "partial" | "miss";

/** Preferencia de reparto grasa/carbohidratos dentro del rango EFSA (20-35% kcal en grasa). */
export type MacroPreference = "higher_carbohydrate" | "balanced" | "higher_fat";

/**
 * Qué modelo interpreta activityLevel/PAL:
 * - "legacy_total_pal": el único que existe hoy — el PAL representa vida
 *   cotidiana Y entrenamiento habitual juntos (ver ACTIVITY_LABELS).
 * - "lifestyle_plus_training": futuro — el PAL representaría solo vida
 *   cotidiana, con el entrenamiento asignado aparte. Requiere un cuestionario
 *   nuevo que todavía no existe; ningún perfil usa este valor por ahora.
 */
export type ActivityModelVersion = "legacy_total_pal" | "lifestyle_plus_training";

/** Avisos de seguridad que puede generar evaluateNutritionSafety(). */
export type SafetyWarning = "very_low_energy_diet" | "aggressive_energy_deficit" | "below_resting_energy";

export interface NutritionSafetyResult {
  automaticPlanAllowed: boolean;
  requiresConfirmation: boolean;
  warnings: SafetyWarning[];
  /**
   * true si el usuario vio un diálogo persistente explicando el aviso y
   * pulsó "continuar de todos modos" — evaluateNutritionSafety() nunca lo
   * pone (es una función pura de cálculo, no sabe de diálogos); lo añade el
   * caller antes de guardar el snapshot, para que quede trazado que
   * `requiresConfirmation: true` no se ignoró en silencio (ver N10 en
   * docs/REVISION_NUTRICION_PR48-52.md — antes solo se mostraba un toast y
   * el guardado continuaba igual, sin registrar ninguna decisión).
   */
  confirmedDespiteWarning?: boolean;
}

export type SnapshotTriggerReason =
  | "initial_calculation"
  | "profile_changed"
  | "goal_changed"
  | "manual_recalculation"
  | "adaptive_review"
  | "manual_override"
  /** Snapshot del objetivo final tras aceptar una AdjustmentProposal — ver
      fn_accept_nutrition_adjustment. Distinto de "adaptive_review" (que es la
      revisión que generó la propuesta, no el resultado de aceptarla). */
  | "adaptive_adjustment_accepted";

/**
 * Registro inmutable de cómo se calculó un objetivo nutricional concreto —
 * ver supabase/migrations/20260730_nutrition_engine_snapshots.sql. Se crea
 * solo en eventos explícitos (guardar perfil, cambiar objetivo...), nunca
 * desde un render o efecto.
 */
export interface NutritionCalculationSnapshot {
  calculationVersion: string;
  triggerReason: SnapshotTriggerReason;
  inputSnapshot: {
    age: number;
    sex: Sex;
    heightCm: number;
    weightKg: number;
    goal: GoalMode;
    activityLevel: ActivityLevel;
    macroPreference: MacroPreference;
    activityModelVersion: ActivityModelVersion;
    trainingActivity?: TrainingActivityProfile;
  };
  restingEnergy: {
    valueKcal: number;
    method: "mifflin_st_jeor";
  };
  tdee: {
    valueKcal: number;
    /** Desglose del TDEE adaptativo (PR5) si había datos suficientes en el
        momento de guardar — ausente en la mayoría de guardados (perfiles
        nuevos, sin histórico de peso/ingesta todavía). */
    adaptive?: AdaptiveTdeeResult;
  };
  calorieTarget: {
    kcal: number;
    dayType: DayType;
  };
  macros: MacroTotals & { fiber: number };
  safety: NutritionSafetyResult;
}

export type DayType = "gym" | "rest";

export interface DailyTargets extends MacroTotals {
  dayType: DayType;
}

/**
 * Desglose de calcTDEE() (ver calcTdeeBreakdown en nutrition.ts) — fuente
 * única para que la UI muestre "vida diaria + entreno" sin reimplementar
 * la fórmula por su cuenta (nutrition-v3 §3.2). En el modelo
 * "legacy_total_pal", habitualTrainingGrossKcalPerDay/
 * baselineDisplacedKcalPerDay/replacementIncrementKcalPerDay son 0 — el
 * PAL clásico ya mezcla vida cotidiana y entreno en un único factor, no
 * hay desglose que mostrar.
 */
export interface TdeeBreakdown {
  restingEnergyKcal: number;
  /** "lifestyle_plus_training": solo trabajo/desplazamientos/tareas (RMR ×
      LIFESTYLE_ONLY_FACTORS). "legacy_total_pal": el TDEE total, porque no
      hay desglose. */
  lifestyleTdeeKcal: number;
  /** Gasto bruto medio diario del entreno declarado (MET estándar, sin
      ajustar) — diagnóstico, nunca se suma directamente al mantenimiento. */
  habitualTrainingGrossKcalPerDay: number;
  /** Gasto que lifestyleTdeeKcal ya asignaba a esos minutos — convención
      contable, no medición del gasto contrafactual real de esa hora. */
  baselineDisplacedKcalPerDay: number;
  /** Lo único que realmente incrementa el mantenimiento respecto al
      lifestyle ya modelado — max(0, gross − baselineDisplaced) por sesión,
      sumado semanalmente y dividido entre 7. */
  replacementIncrementKcalPerDay: number;
  /** lifestyleTdeeKcal + replacementIncrementKcalPerDay — igual a
      calcTDEE(). */
  totalTdeeKcal: number;
}

/**
 * Rango de incertidumbre del TDEE estático (nutrition-v3.1, ver
 * docs/NUTRITION_V3_DECISIONES.md §11.3) — nunca se muestra el TDEE como una
 * cifra exacta. lowKcal/highKcal se derivan de propagar los MET bajo/alto de
 * la MISMA actividad declarada (no un ±% arbitrario) a través del mismo
 * pipeline gross→baselineDisplaced→replacementIncrement que totalTdeeKcal;
 * midKcal es siempre igual a TdeeBreakdown.totalTdeeKcal (el valor que de
 * verdad se usa para el plan). `confidence` de este tipo NUNCA es "high" —
 * "high" queda reservado al motor adaptativo con datos suficientes y
 * consistentes; el estimador estático inicial, con todo confirmado, llega
 * como mucho a "moderate" (y baja a "moderate" incluso con IMC≥30, por la
 * incertidumbre individual conocida de las ecuaciones de TDEE en obesidad).
 */
export interface TdeeUncertainty {
  lowKcal: number;
  highKcal: number;
  /** = TdeeBreakdown.totalTdeeKcal — el valor central usado para el plan. */
  midKcal: number;
  confidence: Exclude<ConfidenceLevel, "high">;
  confidenceReason: string;
}

/** "Cómo llegamos hasta aquí" — desglose para la sección "¿Por qué estas
    calorías?" (nutrition-v3.1). Puramente derivado de TdeeBreakdown +
    calcDailyTargets, nunca una fuente de verdad independiente. */
export interface CalorieBreakdownExplanation {
  restingEnergyKcal: number;
  dailyLifeKcal: number;
  habitualTrainingKcal: number;
  /** Efecto neto de kcalFactor(goal, gymDay, imc): weeklyAverageTargetKcal
      menos (dailyLifeKcal + habitualTrainingKcal + restingEnergyKcal, salvo
      modelo legacy donde resting+dailyLife ya es el total). */
  goalAdjustmentKcal: number;
  weeklyAverageTargetKcal: number;
  /** weeklyAverageTargetKcal - TdeeBreakdown.totalTdeeKcal. Negativo =
      déficit medio semanal, positivo = superávit medio semanal. */
  deltaVsTdeeKcal: number;
  /** Banda cualitativa de ritmo esperado — nunca kg/semana exactos ni deriva
      del factor 7700 kcal/kg (ese factor sigue siendo solo diagnóstico, ver
      calcAdaptiveTdee). La tendencia real la confirma el motor adaptativo. */
  expectedPaceLabel: string;
}

/** Cómo se compara un día concreto (o la media semanal) contra el TDEE —
    base para que ninguna explicación afirme superávit cuando en realidad hay
    déficit (nutrition-v3.1 P0). */
export type CalorieVsTdeeStance = "deficit" | "near_maintenance" | "surplus";

export interface Mascot {
  id: string;
  name: string;
  color: string;
  tagline: string;
  image: string;
  /** Texto de personalidad inyectado en el system prompt del asistente IA */
  personality?: string;
}

/** Ajustes configurables por el usuario (umbrales, metas, preferencias). */
export interface AppSettings {
  /** Días antes de caducidad para marcar item como urgente (default 3). */
  expiryWarnDays: number;
  /** Meta diaria de agua en ml (default 2500). */
  waterGoalMl: number;
  /** Hora a partir de la cual se activa la sugerencia de cena (default 18). */
  dinnerSuggestionHour: number;
  /** % de presupuesto semanal usado a partir del cual avisar (default 80). */
  budgetWarnPct: number;
  /** Tienda por defecto al añadir items al carrito (default "Mercadona"). */
  defaultStore: string;
  /** Umbrales de "stock bajo" por unidad para sugerencias de carrito. */
  lowStockThresholds: { g: number; ml: number; L: number; kg: number; ud: number };
  /** Categorías de gasto adicionales (además de las predefinidas). */
  extraExpenseCategories: string[];
  /** Meta diaria de pasos (default 8000). */
  stepsGoal: number;
  /** Notificaciones del sistema cuando algo caduca hoy/mañana (opt-in,
      default off). Opcional: los settings ya guardados no lo traen. */
  expiryNotifications?: boolean;
}

/** Una comida planificada en el planificador semanal. */
export interface MealPlanDay {
  breakfast?: string;
  almuerzo?: string;
  lunch?: string;
  merienda?: string;
  dinner?: string;
}

/** Plato rápido creado directamente en el planificador, sin receta completa. */
export interface QuickMeal {
  id: string;
  name: string;
  kcal: number;
  protein: number;
  carbs: number;
  fat: number;
  cost: number;
}

// ---------- Ejercicios y rutinas ----------

export interface ExerciseSet {
  reps: number;
  weight?: number | null; // kg, null para ejercicios de peso corporal
  rest?: number; // segundos de descanso entre series
}

export interface RoutineExercise {
  exerciseId: string; // ID de wger o "custom-N" / "ai-N"
  name: string;
  sets: ExerciseSet[];
  notes?: string;
  /** Músculo(s) principal(es), capturados de wger al añadir el ejercicio
      (name_en, ej. "Chest", "Quads") — permite agrupar volumen por músculo
      sin volver a consultar la API. Ausente en ejercicios añadidos antes de
      este campo o creados a mano/por IA sin pasar por el explorador. */
  muscles?: string[];
  musclesSecondary?: string[];
}

/** Un día de entrenamiento dentro de una rutina con split (ej. "Día 1 · Pecho y tríceps"). */
export interface RoutineDay {
  label: string;
  muscleGroups: string[];
  exercises: RoutineExercise[];
}

export interface Routine {
  id: string;
  name: string;
  goal: string; // fat_loss | muscle_gain | recomp | maintain | general
  /** Lista plana de ejercicios — usada por rutinas de un solo día (manuales o legacy). */
  exercises: RoutineExercise[];
  /** Si la rutina tiene split por días, los ejercicios viven aquí en vez de en `exercises`. */
  days?: RoutineDay[];
  splitTemplate?: SplitTemplate;
  estimatedMinutes: number;
  aiGenerated?: boolean;
  createdAt: string; // ISO
}

/** Tipo de serie — afecta a qué cuenta como volumen "de trabajo" y a qué
    serie sirve para estimar el 1RM. "normal" es el valor por defecto e
    implícito cuando el campo no está (sesiones guardadas antes de esto). */
export type SetType = "normal" | "warmup" | "dropset" | "failure";

/** Una serie realmente ejecutada durante la sesión — no la serie planeada. */
export interface CompletedSet {
  reps: number;
  weight?: number | null; // kg, null para ejercicios de peso corporal
  done: boolean;
  type?: SetType;
  /** Repeticiones en reserva (0 = al fallo). Opcional — no todo el mundo
      quiere registrarlo serie a serie. */
  rir?: number | null;
}

export interface CompletedExercise {
  exerciseId: string;
  name: string;
  setsCompleted: number;
  totalSets: number;
  /** Registro real serie a serie (peso × reps × completada). Opcional por
      compatibilidad con sesiones guardadas antes de este campo, que solo
      tienen el conteo agregado setsCompleted/totalSets. Con esto se puede
      calcular e1RM, PRs y volumen real — el conteo agregado no basta. */
  sets?: CompletedSet[];
  /** Copia de RoutineExercise.muscles en el momento de registrar la sesión
      — así el histórico no depende de que la rutina siga existiendo o sin
      cambios. Ausente si el ejercicio no tenía músculo capturado. */
  muscles?: string[];
}

export interface WorkoutSession {
  id: string;
  routineId?: string;
  routineName: string;
  /** Qué día de una rutina con split se entrenó (ej. "Día 1 · Pecho y tríceps"), si aplica. */
  dayLabel?: string;
  date: string; // ISO yyyy-mm-dd
  durationMin: number;
  kcalBurned?: number;
  notes?: string;
  completedExercises?: CompletedExercise[];
}

/** Estado completo de la app. Se persiste en localStorage y se sincroniza con Supabase. */
/** Cuenta con Nutrition V4 (QA) según el servidor. Su ajuste es independiente del offset V3.1. */
export interface NutritionV4Account {
  revision: number;
  adjustmentKcal: number;
  lastDecisionOn: string | null;
}

export interface FoodOSState {
  /** Solo lo rellena la hidratación remota; ausente/null = la cuenta usa V3.1. */
  nutritionV4?: NutritionV4Account | null;
  inventory: InventoryItem[];
  cart: CartItem[];
  expenses: Movement[];
  incomeSources: IncomeSource[];
  recurringExpenses: RecurringExpense[];
  /** Meta de ahorro mensual en % sobre ingresos (por defecto 20). */
  savingsGoalPct: number;
  /** Meta de ahorro con nombre y fecha, opcional (null = no configurada). */
  savingsGoal: SavingsGoal | null;
  /** Diario de comidas con fecha — la fuente de verdad de lo consumido. */
  foodLog: FoodLogEntry[];
  /** Agua bebida por dia: { "2026-06-12": 1750 } en ml. */
  waterLog: Record<string, number>;
  /** Historial de peso corporal (PDF §9.1). */
  weightLog: WeightEntry[];
  customRecipes: Recipe[];
  savedRecipeIds: string[];
  /** null hasta completar el onboarding de nutricion. */
  profile: PhysicalProfile | null;
  nutrition: NutritionGoal;
  /** PR A — histórico local de objetivos nutricionales por fecha, ver
   *  NutritionGoalsLedger. Se sanea (nunca se crea una entrada) dentro de
   *  normalizeState(); la entrada de HOY solo se graba en momentos
   *  autoritativos explícitos (recordTodayNutritionGoal). */
  nutritionGoalsHistory: NutritionGoalsLedger;
  weeklyBudget: number;
  bankSynced: boolean;
  mascotId: string;
  recipeTag: string;
  /** Preferencia de reparto grasa/carbos, opcional (por defecto "balanced" — no cambia el % actual por objetivo). */
  macroPreference?: MacroPreference;
  settings: AppSettings;
  /** Nombres de sugerencias de stock bajo descartadas manualmente por el usuario. */
  dismissedSuggestions?: string[];
  /** Planificador semanal: key = "yyyy-mm-dd". */
  mealPlan: Record<string, MealPlanDay>;
  /** Platos rápidos creados directamente en el planificador. */
  plannerQuickMeals: QuickMeal[];
  /** Fecha de depuración (YYYY-MM-DD). Sustituye "hoy" en toda la app cuando está activa. */
  debugDate?: string | null;
  /** Presupuesto mensual por categoría (€), editable por el usuario. Clave = nombre de categoría. */
  categoryBudgets: Record<string, number>;
  /** Rutinas de entrenamiento guardadas. */
  routines: Routine[];
  /** Historial de sesiones de entrenamiento. */
  workoutLog: WorkoutSession[];
  /** Pasos registrados por dia (manual): { "2026-07-01": 6500 }. */
  stepsLog: Record<string, number>;
  /** Borrados del diario PENDIENTES de que el servidor los confirme: entradas que
   *  la persona ha QUITADO en este dispositivo. Es la ÚNICA razón por la que la
   *  sincronización borra filas de `food_log`: que una fila no esté en `foodLog`
   *  no significa que se haya borrado (la lectura carga como mucho 500). Cada uno
   *  se retira al confirmarse. Solo con cuenta; viaja con la cola de salida. */
  pendingFoodLogDeletions?: FoodLogDeletion[];
  /** Propuesta de ajuste adaptativo pendiente de decisión (null si no hay
      ninguna, o si la última ya fue aceptada/rechazada) — viene de
      nutrition_adjustment_proposals, se refresca en cada pull remoto. */
  pendingAdjustmentProposal?: AdjustmentProposal | null;
  /** Fecha ISO (yyyy-mm-dd) de la última propuesta resuelta (aceptada o
      rechazada) — cooldown para no volver a proponer inmediatamente después. */
  lastAdjustmentDecisionAt?: string | null;
}

// Nutrition Engine v4, PR1 — aplicabilidad de evidencia científica (ver
// nutrition-evidence.ts). Archivo separado a propósito: es un contrato
// autocontenido que packages/engine consume sin necesitar el resto de este
// archivo, y que ningún tipo existente de arriba necesita importar.
export * from "./nutrition-evidence";

// Nutrition Engine v4, PR2A — núcleo matemático de asignación diaria de
// macros (ver nutrition-macro-allocation.ts). Mismo motivo de archivo
// separado que nutrition-evidence.ts: contrato autocontenido, cero
// dependencias del resto de este archivo.
export * from "./nutrition-macro-allocation";

// Nutrition Engine v4, PR2B — plan semanal que reparte un total energético
// ya decidido entre 7 días y ejecuta PR2A una vez por día (ver
// nutrition-weekly-plan.ts). A diferencia de los dos anteriores, SÍ importa
// tipos de nutrition-macro-allocation.ts (relación deliberada: PR2B está
// construido sobre PR2A dentro del mismo paquete).
export * from "./nutrition-weekly-plan";

// Nutrition Engine v4, PR3 — estrategia nutricional semanal que transforma
// TDEE/objetivo/prioridad ya resueltos en una petición consumible por PR2B
// (ver nutrition-weekly-strategy.ts). Importa de nutrition-evidence.ts y
// nutrition-weekly-plan.ts (relación deliberada: PR3 consume el
// clasificador de PR1 y produce una salida compatible con PR2B).
export * from "./nutrition-weekly-strategy";

// Exercise Engine v2, PR4 — señales de rendimiento de entrenamiento a
// partir de un contrato de entrada normalizado propio (ver
// exercise-performance.ts). Cero dependencias de los tipos de nutrición de
// arriba: Nutrition Engine v4 y Exercise Engine v2 no se conocen entre sí.
export * from "./exercise-performance";

// Nutrition Engine v4, PR5A — tendencia de peso estimada y cobertura del
// registro de ingesta (ver weight-trend.ts e intake-logging-coverage.ts).
// Contratos autocontenidos: ninguno de los dos importa nada de este archivo
// ni de los tipos de nutrición o ejercicio. Sus nombres (`WeightTrendEstimate*`,
// `IntakeLoggingCoverage*`) evitan a propósito `WeightTrendResult` e
// `IntakeCoverageResult`, ya declarados arriba: una redeclaración local
// taparía en silencio un `export *` homónimo.
export * from "./weight-trend";
export * from "./intake-logging-coverage";

// Nutrition Engine v4, PR5B — Adaptive Coordinator: combina la estrategia
// semanal de PR3, las señales de trayectoria de PR5A y el contexto (no
// decisional) de rendimiento de PR4 en, como mucho, una propuesta
// preliminar de ajuste (ver adaptive-coordinator.ts). Puro e inerte: no
// llama a ningún otro motor, no persiste nada y no verifica que una
// propuesta siga siendo aplicable tras un replan real de PR3 — eso es un
// PR posterior. Nombres con prefijo `Adaptive*` para no colisionar con
// `AdjustmentDecision`/`AdjustmentProposal*`/`AdaptiveTdee*`/
// `AdaptiveDiagnostics`/`WeightTrajectoryAssessment`, ya exportados arriba
// desde el motor v3.1.
export * from "./adaptive-coordinator";

// Nutrition Engine v4 — verificación pura de aplicabilidad de propuestas
// adaptativas (paso 3 de la secuencia cerrada tras PR5B y el canal de
// ajuste energético de PR3, ver adaptive-proposal-application.ts). Puro e
// inerte: no persiste nada, no aplica nada, no llama a
// evaluateAdaptiveReview ni a ningún otro motor salvo planWeeklyStrategy.
export * from "./adaptive-proposal-application";

// Nutrition Engine v4 — taxonomía de valores nutricionales y cobertura de
// integridad diaria (ver nutrient-value.ts para el contexto completo:
// relación con `IntakeLoggingCoverageResult` de PR5A y el techo de
// `confidence` de PR5B). Ningún nombre colisiona con lo ya exportado desde
// este barrel (comprobado por grep antes de añadir este bloque). No se
// modifica ningún archivo existente ni se cablea con PR5A/PR5B en esta
// entrega — ver docs/NUTRITION_V4_DATA_INTEGRITY_DESIGN.md.
export * from "./nutrient-value";
export * from "./nutrient-coverage";
