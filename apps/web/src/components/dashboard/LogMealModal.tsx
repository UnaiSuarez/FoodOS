"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { InventoryItem, MacroTotals, MealType, NutrientKey, NutrientStatus, Recipe, UnitSizeUnit } from "@foodos/types";
import { actions, allRecipes, getToday, macrosForQuantity, useFoodOS } from "@/lib/state";
import { parseDeclaredGrams, WEIGHABLE_UNIT } from "@/lib/declared-grams";
import { intentGuard, runGuardedIntentResult } from "@/lib/intent-guard";
import { loadAIConfig } from "@/lib/ai-config";
import { estimateMealFromPhoto, estimateMealMacros } from "@/lib/ai-inventory";
import { buildDishLogEntry, buildExternalLogEntry } from "@/lib/food-log-entries";
import { searchFoodDB } from "@/lib/food-db";
import { searchOFFSuggestions } from "@/lib/food-lookup";
import { mealTypeFromTime, toGrams, todayPlus, uid } from "@/lib/utils";
import { useComboboxKeyboard } from "@/lib/use-combobox-keyboard";
import { Modal } from "./Modal";

type Tab = "inventory" | "recipe" | "dish" | "external";

interface DishIngredient {
  id: string;
  name: string;
  qty: number;
  unit: string;
  kcalPer100: number;
  proteinPer100: number;
  carbsPer100: number;
  fatPer100: number;
  fromInventoryId?: string;
  /** Gramos/ml por unidad cuando unit==="ud", heredado del item de inventario. */
  unitSize?: number;
  /** Dimensión de unitSize, heredada del item de inventario — se propaga al
      snapshot de consumedIngredients (confirmDish) para que, si el item se
      recrea al borrar esta entrada (restoreInventoryQty), no pierda la
      dimensión que ya tenía declarada. */
  unitSizeUnit?: UnitSizeUnit;
}

interface DishSuggestion {
  key: string;
  type: "inventory" | "local" | "off";
  name: string;
  unit: string;
  kcalPer100: number;
  proteinPer100: number;
  carbsPer100: number;
  fatPer100: number;
  invId?: string;
  unitSize?: number;
  unitSizeUnit?: UnitSizeUnit;
}

function calcIngMacros(ing: DishIngredient): MacroTotals {
  const g = toGrams(ing.qty, ing.unit, ing.unitSize);
  return {
    kcal: Math.round((ing.kcalPer100 * g) / 100),
    protein: Math.round((ing.proteinPer100 * g) / 100 * 10) / 10,
    carbs: Math.round((ing.carbsPer100 * g) / 100 * 10) / 10,
    fat: Math.round((ing.fatPer100 * g) / 100 * 10) / 10,
  };
}

function sumMacros(list: MacroTotals[]): MacroTotals {
  const raw = list.reduce(
    (acc, m) => ({
      kcal: acc.kcal + m.kcal,
      protein: acc.protein + m.protein,
      carbs: acc.carbs + m.carbs,
      fat: acc.fat + m.fat,
    }),
    { kcal: 0, protein: 0, carbs: 0, fat: 0 }
  );
  return {
    kcal: Math.round(raw.kcal),
    protein: Math.round(raw.protein * 10) / 10,
    carbs: Math.round(raw.carbs * 10) / 10,
    fat: Math.round(raw.fat * 10) / 10,
  };
}

function MacroBar({ macros }: { macros: MacroTotals }) {
  return (
    <div className="lm-macros">
      <span><strong>{macros.kcal}</strong> kcal</span>
      <span><strong>{macros.protein}g</strong> prot</span>
      <span><strong>{macros.carbs}g</strong> carb</span>
      <span><strong>{macros.fat}g</strong> grasa</span>
    </div>
  );
}

const MEAL_OPTIONS: { id: MealType; label: string }[] = [
  { id: "breakfast", label: "🌅 Desayuno" },
  { id: "lunch",     label: "☀️ Comida" },
  { id: "snack",     label: "🌤 Snack" },
  { id: "dinner",    label: "🌙 Cena" },
];

const TABS: { id: Tab; label: string }[] = [
  { id: "inventory", label: "📦 Inventario" },
  { id: "recipe",    label: "🍽️ Receta" },
  { id: "dish",      label: "🥘 Plato" },
  { id: "external",  label: "🌍 Externa" },
];

export function LogMealModal({ onClose }: { onClose: () => void }) {
  const { state, mutate, showToast } = useFoodOS();
  const [tab, setTab] = useState<Tab>("inventory");
  const nowTime = () => new Date().toTimeString().slice(0, 5);
  const [mealType, setMealType] = useState<MealType>(() => mealTypeFromTime(new Date().toTimeString().slice(0, 5)));

  // E06-03: Modal.tsx enfoca el primer elemento enfocable al abrir (una
  // pestaña, no el buscador) — con este efecto, que corre después por ser
  // del componente padre, el buscador de la pestaña por defecto (Inventario)
  // se queda con el foco de verdad y se puede escribir sin un clic más.
  const invFilterRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (tab === "inventory") invFilterRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Tab Inventario ─────────────────────────────────────────────────────────
  const [invFilter, setInvFilter] = useState("");
  const [selectedQtys, setSelectedQtys] = useState<Map<string, number>>(new Map());
  // «He pesado», por alimento seleccionado: estar en el mapa = casilla marcada
  // (el valor es lo tecleado). Estado del montaje: cada apertura empieza vacía.
  const [weighedInputs, setWeighedInputs] = useState<Map<string, string>>(new Map());
  const [invBlockedReason, setInvBlockedReason] = useState<string | null>(null);
  // Una intención por montaje, como en ConsumeModal: un doble clic no duplica la comida.
  const [invIntentId] = useState(() => uid());

  const filteredInventory = useMemo(() =>
    state.inventory.filter(i =>
      !invFilter || i.name.toLowerCase().includes(invFilter.toLowerCase())
    ), [state.inventory, invFilter]);

  function toggleItem(id: string, defaultQty: number) {
    setSelectedQtys(prev => {
      const next = new Map(prev);
      if (next.has(id)) next.delete(id);
      else next.set(id, defaultQty);
      return next;
    });
    setWeighed(id, false);
  }

  function setWeighed(id: string, checked: boolean) {
    setWeighedInputs(prev => {
      const next = new Map(prev);
      if (checked) next.set(id, "");
      else next.delete(id);
      return next;
    });
    setInvBlockedReason(null);
  }

  /** Lo que se puede afirmar HOY de un peso declarado: el motivo por el que no
      vale, o los gramos que el escritor registrará (lo declarado, o el stock
      entero si no llega) con sus macros. */
  function weighedPreview(item: InventoryItem, raw: string) {
    if (item.unit !== WEIGHABLE_UNIT) return { error: "La unidad ha cambiado: ya no está en gramos. Desmarca «He pesado» y revisa la cantidad." };
    const declared = parseDeclaredGrams(raw);
    if ("error" in declared) return declared;
    const grams = Math.min(declared.value, item.qty);
    return { declared: declared.value, grams, reduced: declared.value > item.qty, macros: macrosForQuantity(item, grams) };
  }

  const invalidWeighed: string[] = [];
  const invMacroList: MacroTotals[] = [];
  for (const [id, qty] of selectedQtys) {
    const item = state.inventory.find(i => i.id === id);
    if (!item) continue;
    const raw = weighedInputs.get(id);
    if (raw === undefined) { invMacroList.push(macrosForQuantity(item, qty)); continue; }
    const preview = weighedPreview(item, raw);
    if ("error" in preview) invalidWeighed.push(item.name);
    else invMacroList.push(preview.macros);
  }
  const invMacroTotal = sumMacros(invMacroList);

  function confirmInventory() {
    if (selectedQtys.size === 0 || invalidWeighed.length > 0) return;
    setInvBlockedReason(null);

    const outcome = runGuardedIntentResult(
      intentGuard,
      invIntentId,
      () => {
        let result:
          | { kind: "written"; count: number; reduced: string[] }
          | { kind: "stale_declaration"; missing: string[]; changed: string[] }
          | undefined;
        let applied = false;
        // flushSync: el actualizador de mutate() es un setState y React puede
        // aplazarlo; sin forzarlo, el resultado aún no existiría al leerlo y una
        // comida ya registrada se daría por fallida (y se repetiría al reintentar).
        flushSync(() => { applied = mutate(draft => {
          // Antes de escribir nada: si algún alimento pesado ya no admite la
          // declaración, no se registra la comida a medias.
          const missing: string[] = [];
          const changed: string[] = [];
          for (const id of weighedInputs.keys()) {
            const item = draft.inventory.find(i => i.id === id);
            if (!item || !(item.qty > 0)) missing.push(id);
            else if (item.unit !== WEIGHABLE_UNIT) changed.push(item.name);
          }
          if (missing.length > 0 || changed.length > 0) {
            result = { kind: "stale_declaration", missing, changed };
            return false; // sin cambios
          }
          let count = 0;
          const reduced: string[] = [];
          for (const [id, qty] of selectedQtys) {
            const raw = weighedInputs.get(id);
            const declared = raw === undefined ? null : parseDeclaredGrams(raw);
            if (declared && "error" in declared) continue; // ya excluido arriba
            const name = draft.inventory.find(i => i.id === id)?.name ?? "";
            const written = actions.consumeInventoryItem(draft, id, declared ? { declaredGrams: declared.value } : { qty }, mealType);
            if (written.kind === "written" || written.kind === "written_reduced") count++;
            if (declared && written.kind === "written_reduced") reduced.push(name);
          }
          result = { kind: "written", count, reduced };
        }); });
        return applied && result ? result : { kind: "mutation_blocked" as const };
      },
      r => r.kind === "written",
    );
    if ("claimed" in outcome) return;

    if (outcome.kind === "mutation_blocked") {
      setInvBlockedReason("No se pudo registrar ahora mismo — inténtalo de nuevo en unos segundos.");
      return;
    }
    if (outcome.kind === "stale_declaration") {
      // Los que ya no existen salen de la selección: su fila ha desaparecido.
      for (const id of outcome.missing) {
        setSelectedQtys(prev => { const next = new Map(prev); next.delete(id); return next; });
        setWeighed(id, false);
      }
      setInvBlockedReason([
        "No se ha registrado nada.",
        outcome.missing.length > 0 ? "Un alimento que habías pesado ya no está en el inventario y se ha quitado de la selección." : "",
        outcome.changed.length > 0 ? `Ha cambiado la unidad de: ${outcome.changed.join(", ")}.` : "",
        "Revisa la comida y vuelve a registrarla.",
      ].filter(Boolean).join(" "));
      return;
    }
    const n = outcome.count;
    const note = outcome.reduced.length > 0 ? `. Sin stock suficiente para el peso indicado: ${outcome.reduced.join(", ")} (cantidad con confianza baja)` : "";
    showToast(`${n} alimento${n !== 1 ? "s" : ""} registrado${n !== 1 ? "s" : ""} en el diario${note}`);
    onClose();
  }

  // ── Tab Receta ─────────────────────────────────────────────────────────────
  const recipes = useMemo(() => allRecipes(state), [state]);
  const [recipeFilter, setRecipeFilter] = useState("");
  const [selectedRecipeId, setSelectedRecipeId] = useState("");
  const [servings, setServings] = useState(1);

  const filteredRecipes = useMemo(() =>
    recipes.filter(r => !recipeFilter || r.title.toLowerCase().includes(recipeFilter.toLowerCase())),
    [recipes, recipeFilter]);

  const selectedRecipe: Recipe | null = useMemo(
    () => recipes.find(r => r.id === selectedRecipeId) ?? null,
    [recipes, selectedRecipeId]
  );

  const recipeRatio = selectedRecipe ? servings / Math.max(1, selectedRecipe.servings || 1) : 1;
  const recipeMacros: MacroTotals = selectedRecipe
    ? {
        kcal: Math.round(selectedRecipe.kcal * recipeRatio),
        protein: Math.round(selectedRecipe.protein * recipeRatio * 10) / 10,
        carbs: Math.round(selectedRecipe.carbs * recipeRatio * 10) / 10,
        fat: Math.round(selectedRecipe.fat * recipeRatio * 10) / 10,
      }
    : { kcal: 0, protein: 0, carbs: 0, fat: 0 };

  function confirmRecipe() {
    if (!selectedRecipe) return;
    mutate(draft => actions.cookRecipe(draft, selectedRecipe, recipeRatio, { deductIngredients: false, mealType }));
    showToast(`${selectedRecipe.title} registrado en el diario`);
    onClose();
  }

  // ── Tab Plato elaborado ────────────────────────────────────────────────────
  const [dishName, setDishName] = useState("");
  const [dishIngredients, setDishIngredients] = useState<DishIngredient[]>([]);
  const [dishSearch, setDishSearch] = useState("");
  const [dishSuggestions, setDishSuggestions] = useState<DishSuggestion[]>([]);
  const [dishLoading, setDishLoading] = useState(false);
  const [showDishSuggestions, setShowDishSuggestions] = useState(false);
  const [saveDishAsRecipe, setSaveDishAsRecipe] = useState(false);
  const [deductFromInv, setDeductFromInv] = useState(true);
  // Para guardar el plato como raciones en la despensa (batch cooking / meal prep).
  const [dishPortions, setDishPortions] = useState(1);
  const [dishStorage, setDishStorage] = useState<import("@foodos/types").StorageName>("Nevera");
  const dishTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(dishTimerRef.current), []);

  const dishMacroTotal = useMemo(
    () => sumMacros(dishIngredients.map(calcIngMacros)),
    [dishIngredients]
  );

  // Gramos totales del plato (suma de ingredientes convertidos) — necesario para
  // derivar macros por 100g y gramos por ración al guardarlo en inventario.
  const dishTotalGrams = useMemo(
    () => dishIngredients.reduce((sum, ing) => sum + toGrams(ing.qty, ing.unit, ing.unitSize), 0),
    [dishIngredients]
  );

  function handleDishSearch(q: string) {
    dishCombobox.reset();
    setDishSearch(q);
    clearTimeout(dishTimerRef.current);

    if (q.trim().length < 2) {
      setDishSuggestions([]);
      setShowDishSuggestions(false);
      return;
    }

    const invResults: DishSuggestion[] = state.inventory
      .filter(item => item.name.toLowerCase().includes(q.toLowerCase()))
      .slice(0, 4)
      .map(item => {
        // Igual que macrosForQuantity: si el item no tiene carbos/grasa explicitos
        // (el formulario de inventario solo pide kcal y proteina), se estiman a
        // partir de las kcal restantes en vez de darlos por 0.
        const fatPer100 = item.fat ?? Math.max(0, (item.kcal * 0.25) / 9);
        const carbsPer100 = item.carbs ?? Math.max(0, (item.kcal - item.protein * 4 - fatPer100 * 9) / 4);
        return {
          key: `inv-${item.id}`,
          type: "inventory" as const,
          name: item.name,
          unit: item.unit,
          kcalPer100: item.kcal,
          proteinPer100: item.protein,
          carbsPer100,
          fatPer100,
          invId: item.id,
          unitSize: item.unitSize,
          unitSizeUnit: item.unitSizeUnit,
        };
      });

    // Base local verificada (~200 alimentos españoles, BEDCA/USDA/valores
    // estándar) — búsqueda síncrona, sin red, se muestra antes que OFF por
    // ser más fiable que un producto crowdsourced.
    const localResults: DishSuggestion[] = searchFoodDB(q, 4).map(entry => ({
      key: `local-${entry.name}`,
      type: "local" as const,
      name: entry.name,
      unit: entry.unit,
      kcalPer100: entry.kcal,
      proteinPer100: entry.protein,
      carbsPer100: entry.carbs,
      fatPer100: entry.fat,
    }));

    setDishSuggestions([...invResults, ...localResults]);
    setShowDishSuggestions(true);
    setDishLoading(true);

    dishTimerRef.current = setTimeout(async () => {
      try {
        const offResults = await searchOFFSuggestions(q, 4);
        setDishSuggestions(prev => [
          ...prev.filter(s => s.type === "inventory" || s.type === "local"),
          ...offResults.map((s, i) => ({
            key: `off-${i}-${s.name}`,
            type: "off" as const,
            name: s.name,
            unit: "g",
            kcalPer100: s.kcal,
            proteinPer100: s.protein,
            carbsPer100: s.carbs,
            fatPer100: s.fat,
          })),
        ]);
      } catch {}
      setDishLoading(false);
    }, 600);
  }

  function addDishIngredient(s: DishSuggestion) {
    const defaultQty = s.unit === "ud" ? 1 : 100;
    setDishIngredients(prev => [
      ...prev,
      {
        id: uid(),
        name: s.name,
        qty: defaultQty,
        unit: s.unit,
        kcalPer100: s.kcalPer100,
        proteinPer100: s.proteinPer100,
        carbsPer100: s.carbsPer100,
        fatPer100: s.fatPer100,
        fromInventoryId: s.invId,
        unitSize: s.unitSize,
        unitSizeUnit: s.unitSizeUnit,
      },
    ]);
    setDishSearch("");
    setDishSuggestions([]);
    setShowDishSuggestions(false);
  }

  function removeDishIngredient(id: string) {
    setDishIngredients(prev => prev.filter(i => i.id !== id));
  }

  function updateDishQty(id: string, qty: number) {
    setDishIngredients(prev => prev.map(i => i.id === id ? { ...i, qty } : i));
  }

  function confirmDish() {
    if (dishIngredients.length === 0) return;
    const name = dishName.trim() || "Plato elaborado";
    const macros = dishMacroTotal;
    const t = nowTime();

    mutate(draft => {
      const consumedIngredients: NonNullable<(typeof draft.foodLog)[number]["consumedIngredients"]> = [];

      if (deductFromInv) {
        for (const ing of dishIngredients) {
          if (!ing.fromInventoryId) continue;
          const item = draft.inventory.find(i => i.id === ing.fromInventoryId);
          if (!item) continue;
          const take = Math.min(item.qty, ing.qty);
          item.qty = Math.max(0, Math.round((item.qty - take) * 100) / 100);
          consumedIngredients.push({
            inventoryItemId: item.id,
            name: item.name,
            qty: take,
            unit: item.unit,
            snapshot: {
              storage: item.storage, expires: item.expires, price: item.price,
              kcal: item.kcal, protein: item.protein, carbs: item.carbs, fat: item.fat,
              salt: item.salt, fiber: item.fiber, sugars: item.sugars,
              unitSize: item.unitSize, unitSizeUnit: item.unitSizeUnit,
            },
          });
        }
        draft.inventory = draft.inventory.filter(i => i.qty > 0);
      }

      // PR3: total de un plato compuesto -> legacy_unlabeled (food-log-entries.ts).
      draft.foodLog.push(buildDishLogEntry({
        id: uid(),
        date: getToday(draft),
        time: t,
        name,
        macros,
        mealType,
        consumedIngredients,
      }));

      if (saveDishAsRecipe) {
        draft.customRecipes.push({
          id: uid(),
          title: name,
          ingredients: dishIngredients.map(ing => ({
            name: ing.name,
            quantity: ing.qty,
            unit: ing.unit,
          })),
          kcal: Math.round(macros.kcal),
          protein: Math.round(macros.protein * 10) / 10,
          carbs: Math.round(macros.carbs * 10) / 10,
          fat: Math.round(macros.fat * 10) / 10,
          cost: 0,
          image: "",
          time: 20,
          servings: 1,
          difficulty: "Fácil",
          tags: ["elaborado"],
          steps: [],
          aiGenerated: false,
        });
      }
    });

    showToast(`${name} registrado${saveDishAsRecipe ? " y guardado como receta" : ""}`);
    onClose();
  }

  /** Guarda el plato compuesto como un item de inventario de N raciones (batch
      cooking). Se modela como unit "ud": qty=raciones, unitSize=gramos/ración,
      y kcal/proteína "por 100g" derivadas del total — así al consumir 1 ración
      los macros salen correctos por la misma vía que cualquier item "ud". */
  function saveDishToInventory() {
    if (dishIngredients.length === 0 || dishTotalGrams <= 0 || dishPortions <= 0) return;
    const name = dishName.trim() || "Plato preparado";
    const macros = dishMacroTotal;
    const per100 = (total: number) => Math.round((total / dishTotalGrams) * 100 * 10) / 10;
    const gramsPerPortion = Math.round(dishTotalGrams / dishPortions);

    mutate(draft => {
      // Consumir los ingredientes crudos del inventario (cocinaste con ellos).
      if (deductFromInv) {
        for (const ing of dishIngredients) {
          if (!ing.fromInventoryId) continue;
          const item = draft.inventory.find(i => i.id === ing.fromInventoryId);
          if (!item) continue;
          item.qty = Math.max(0, Math.round((item.qty - Math.min(item.qty, ing.qty)) * 100) / 100);
        }
        draft.inventory = draft.inventory.filter(i => i.qty > 0);
      }
      draft.inventory.push({
        id: uid(),
        name,
        qty: dishPortions,
        unit: "ud",
        unitSize: gramsPerPortion,
        // "g": dishTotalGrams (y por tanto gramsPerPortion) viene de sumar
        // toGrams() de cada ingrediente — la misma convención "per 100 g"
        // que ya usa el resto de la app para macros, sea el ingrediente
        // sólido o líquido. No es una suposición nueva: es declarar la
        // dimensión que este cálculo YA asume, para que el plato guardado
        // sea utilizable en conversiones estrictas (convertQty).
        unitSizeUnit: "g",
        storage: dishStorage,
        expires: todayPlus(3),
        price: 0,
        kcal: Math.round(per100(macros.kcal)),
        protein: per100(macros.protein),
        carbs: per100(macros.carbs),
        fat: per100(macros.fat),
      });
    });
    showToast(`"${name}" guardado en la despensa (${dishPortions} ración${dishPortions !== 1 ? "es" : ""})`);
    onClose();
  }

  // ── Tab Externa ────────────────────────────────────────────────────────────
  const [extDesc, setExtDesc] = useState("");
  const [extName, setExtName] = useState(""); // nombre editable de la entrada del diario, se rellena tras estimar
  const [extPhoto, setExtPhoto] = useState<{ base64: string; mimeType: string; fileName: string } | null>(null);
  const [extMacros, setExtMacros] = useState<MacroTotals | null>(null);
  // PR3: procedencia por macro que declaro el estimador, y macros que la persona
  // ajusto a mano despues (siguen siendo estimated, nunca known_*).
  const [extStatus, setExtStatus] = useState<Partial<Record<NutrientKey, NutrientStatus>> | undefined>(undefined);
  const [extEdited, setExtEdited] = useState<NutrientKey[]>([]);
  const [extEstimating, setExtEstimating] = useState(false);
  const [extPrice, setExtPrice] = useState(0);
  const aiConfig = useMemo(() => loadAIConfig(), []);
  const extCameraRef = useRef<HTMLInputElement>(null);
  const extGalleryRef = useRef<HTMLInputElement>(null);

  function handleExtPhotoFile(file: File | undefined) {
    if (!file) return;
    if (!file.type.startsWith("image/")) { showToast("Selecciona una imagen (JPG, PNG, WebP)"); return; }
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result as string;
      const base64 = dataUrl.split(",")[1];
      setExtPhoto({ base64, mimeType: file.type, fileName: file.name });
    };
    reader.readAsDataURL(file);
  }

  async function estimateExternal() {
    if (!aiConfig) return;
    if (!extPhoto && !extDesc.trim()) return;
    setExtEstimating(true);
    setExtMacros(null);
    setExtStatus(undefined);
    setExtEdited([]);
    try {
      if (extPhoto) {
        // Foto del plato (puede tener varios alimentos) — la nota de texto,
        // si hay, se manda como contexto extra para afinar la estimación
        // (mismo patrón que "Photo & Text" de MacroFactor).
        const result = await estimateMealFromPhoto(aiConfig, extPhoto.base64, extPhoto.mimeType, extDesc.trim() || undefined);
        if (result) {
          setExtMacros({ kcal: result.kcal, protein: result.protein, carbs: result.carbs, fat: result.fat });
          setExtStatus(result.nutrientStatus);
          setExtName(result.name);
        } else {
          showToast("La IA no pudo identificar la comida en la foto, inténtalo de nuevo");
        }
      } else {
        const result = await estimateMealMacros(aiConfig, extDesc.trim());
        if (result) {
          setExtMacros({ kcal: result.kcal, protein: result.protein, carbs: result.carbs, fat: result.fat });
          setExtStatus(result.nutrientStatus);
          setExtName(extDesc.trim());
        } else {
          showToast("La IA no pudo estimar los macros, inténtalo de nuevo");
        }
      }
    } finally {
      setExtEstimating(false);
    }
  }

  function confirmExternal() {
    if (!extMacros || !extName.trim()) return;
    const t = nowTime();
    mutate(draft => {
      // PR3: estimacion de IA de comida completa -> estimated/unknown, nunca known_*.
      draft.foodLog.push(buildExternalLogEntry({
        id: uid(),
        date: getToday(draft),
        time: t,
        name: extName.trim(),
        macros: extMacros,
        mealType,
        estimate: { nutrientStatus: extStatus, editedFields: extEdited },
      }));
      if (extPrice > 0) {
        draft.expenses.push({
          id: uid(),
          type: "expense",
          amount: extPrice,
          category: "Comida",
          description: extName.trim().slice(0, 60),
          date: getToday(draft),
        });
      }
    });
    showToast("Comida registrada en el diario");
    onClose();
  }

  // ── Render ─────────────────────────────────────────────────────────────────
  const canConfirm = {
    inventory: selectedQtys.size > 0 && invalidWeighed.length === 0,
    recipe: selectedRecipe !== null,
    dish: dishIngredients.length > 0,
    external: extMacros !== null && extName.trim().length > 0,
  };

  // Shared meal type + confirm row used by all tabs
  function BottomBar({ disabled, label, onConfirm }: { disabled: boolean; label: string; onConfirm: () => void }) {
    return (
      <div className="lm-bottom">
        <div className="lm-meal-picker">
          {MEAL_OPTIONS.map(o => (
            <button
              key={o.id}
              type="button"
              className={`lm-meal-chip ${mealType === o.id ? "active" : ""}`}
              onClick={() => setMealType(o.id)}
            >
              {o.label}
            </button>
          ))}
        </div>
        <div className="lm-actions">
          <button className="secondary-button" onClick={onClose}>Cancelar</button>
          <button className="primary-button" disabled={disabled} onClick={onConfirm}>{label}</button>
        </div>
      </div>
    );
  }

  // E18-08: patrón ARIA combobox — lista plana en el MISMO orden en que se
  // renderiza (inventario, base local, luego OFF) para que el índice
  // resaltado por teclado coincida con el que se ve.
  const dishInvSuggestions = dishSuggestions.filter((s) => s.type === "inventory");
  const dishLocalSuggestions = dishSuggestions.filter((s) => s.type === "local");
  const dishOffSuggestions = dishSuggestions.filter((s) => s.type === "off");
  const dishFlatOptions = [...dishInvSuggestions, ...dishLocalSuggestions, ...dishOffSuggestions];
  const dishCombobox = useComboboxKeyboard(
    dishFlatOptions.length,
    (index) => addDishIngredient(dishFlatOptions[index]),
    () => setShowDishSuggestions(false),
  );

  return (
    <Modal title="¿Qué has comido?" onClose={onClose}>
      {/* Tab bar */}
      <div className="lm-tabs">
        {TABS.map(t => (
          <button
            key={t.id}
            className={`lm-tab ${tab === t.id ? "active" : ""}`}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* ── Tab: Inventario ── */}
      {tab === "inventory" && (
        <div className="lm-body">
          <input
            ref={invFilterRef}
            className="lm-search"
            placeholder="Filtrar alimentos…"
            aria-label="Filtrar alimentos"
            value={invFilter}
            onChange={e => setInvFilter(e.target.value)}
          />

          {filteredInventory.length === 0 && (
            <p className="lm-empty">No hay alimentos en el inventario.</p>
          )}

          <ul className="lm-inv-list">
            {filteredInventory.map(item => {
              const checked = selectedQtys.has(item.id);
              const qty = selectedQtys.get(item.id) ?? item.qty;
              const weighedRaw = checked ? weighedInputs.get(item.id) : undefined;
              const weighed = weighedRaw !== undefined;
              const preview = weighedRaw !== undefined ? weighedPreview(item, weighedRaw) : null;
              return (
                <li
                  key={item.id}
                  className={`lm-inv-row ${checked ? "selected" : ""}`}
                  onClick={() => toggleItem(item.id, item.qty)}
                >
                  <span className={`lm-inv-dot ${checked ? "on" : ""}`} />
                  <span className="lm-inv-name">{item.name}</span>
                  <small className="lm-inv-stock">
                    {item.kcal > 0 ? `${item.kcal} kcal` : "sin macros"}
                  </small>
                  {checked ? (
                    <div className="lm-inv-qty" onClick={e => e.stopPropagation()}>
                      {!weighed && (
                        <>
                          <input
                            type="number"
                            min="0.1"
                            step="0.1"
                            aria-label={`Cantidad de ${item.name} (${item.unit})`}
                            value={qty}
                            onChange={e =>
                              setSelectedQtys(prev => {
                                const next = new Map(prev);
                                next.set(item.id, Number(e.target.value));
                                return next;
                              })
                            }
                          />
                          <span>{item.unit}</span>
                        </>
                      )}
                      <button
                        className="lm-inv-remove"
                        onClick={e => { e.stopPropagation(); toggleItem(item.id, item.qty); }}
                        aria-label={`Quitar ${item.name} de la selección`}
                      >×</button>
                    </div>
                  ) : null}
                  {checked && (item.unit === WEIGHABLE_UNIT || weighed) && (
                    <div className="lm-inv-weigh" role="group" aria-label={`Peso de ${item.name}`} onClick={e => e.stopPropagation()}>
                      <label className="lm-inv-weigh-check">
                        <input type="checkbox" checked={weighed} onChange={e => setWeighed(item.id, e.target.checked)} />
                        He pesado esta cantidad (g)
                      </label>
                      {weighed && (
                        <label className="lm-inv-weigh-grams">
                          Gramos pesados
                          <input
                            type="number"
                            min="0"
                            step="0.01"
                            placeholder="p. ej. 233"
                            autoFocus
                            value={weighedRaw}
                            onChange={e => {
                              const value = e.target.value;
                              setWeighedInputs(prev => new Map(prev).set(item.id, value));
                              setInvBlockedReason(null);
                            }}
                          />
                        </label>
                      )}
                      {preview && "error" in preview && <small className="lm-inv-weigh-error" role="alert">{preview.error}</small>}
                      {preview && !("error" in preview) && (
                        <small className={preview.reduced ? "lm-inv-weigh-warning" : "lm-inv-weigh-summary"} role={preview.reduced ? "alert" : undefined}>
                          {preview.reduced && `Solo quedan ${item.qty} g, no los ${preview.declared} g indicados. La cantidad quedará con confianza baja. `}
                          Se registrarán <strong>{preview.grams} g</strong>: {preview.macros.kcal} kcal · {preview.macros.protein} g prot · {preview.macros.carbs} g carb · {preview.macros.fat} g grasa.
                        </small>
                      )}
                    </div>
                  )}
                  {checked && item.unit === "kg" && !weighed && (
                    <small className="lm-inv-weigh lm-inv-weigh-summary">
                      Declarar un peso exacto solo está disponible con inventario en gramos; en kg se registra la cantidad estimada.
                    </small>
                  )}
                </li>
              );
            })}
          </ul>

          {selectedQtys.size > 0 && invalidWeighed.length === 0 && <MacroBar macros={invMacroTotal} />}
          {invalidWeighed.length > 0 && (
            <p className="lm-inv-weigh-error">Revisa los gramos pesados de: {invalidWeighed.join(", ")}.</p>
          )}
          {invBlockedReason && <p className="lm-inv-weigh-warning" role="alert">{invBlockedReason}</p>}

          <BottomBar
            disabled={!canConfirm.inventory}
            label={`Registrar${selectedQtys.size > 0 ? ` (${selectedQtys.size})` : ""}`}
            onConfirm={confirmInventory}
          />
        </div>
      )}

      {/* ── Tab: Receta ── */}
      {tab === "recipe" && (
        <div className="lm-body">
          <input
            className="lm-search"
            placeholder="Buscar receta…"
            aria-label="Buscar receta"
            value={recipeFilter}
            onChange={e => setRecipeFilter(e.target.value)}
          />

          <ul className="lm-recipe-list">
            {filteredRecipes.map(r => (
              <li
                key={r.id}
                className={`lm-recipe-row ${selectedRecipeId === r.id ? "selected" : ""}`}
                onClick={() => {
                  setSelectedRecipeId(r.id);
                  setServings(r.servings || 1);
                }}
              >
                <span className="lm-recipe-name">{r.title}</span>
                <span className="lm-recipe-macros">
                  {r.kcal} kcal · {r.protein}g P
                </span>
              </li>
            ))}
          </ul>

          {selectedRecipe && (
            <>
              <div className="lm-servings-row">
                <span className="lm-servings-lbl">Raciones</span>
                <button className="serving-btn" aria-label="Menos raciones" onClick={() => setServings(s => Math.max(0.5, Math.round((s - 0.5) * 10) / 10))}>−</button>
                <strong className="servings-val">{servings}</strong>
                <button className="serving-btn" aria-label="Más raciones" onClick={() => setServings(s => Math.min(12, Math.round((s + 0.5) * 10) / 10))}>+</button>
                <small className="lm-servings-hint">base: {selectedRecipe.servings || 1}</small>
              </div>
              <MacroBar macros={recipeMacros} />
            </>
          )}

          <BottomBar disabled={!canConfirm.recipe} label="Registrar" onConfirm={confirmRecipe} />
        </div>
      )}

      {/* ── Tab: Plato elaborado ── */}
      {tab === "dish" && (
        <div className="lm-body">
          <input
            className="lm-search"
            placeholder="Nombre del plato (opcional)…"
            aria-label="Nombre del plato"
            value={dishName}
            onChange={e => setDishName(e.target.value)}
          />

          <div className="lm-dish-search-wrap">
            <input
              className="lm-search"
              placeholder="Añadir ingrediente (inventario o buscar)…"
              aria-label="Añadir ingrediente"
              value={dishSearch}
              onChange={e => handleDishSearch(e.target.value)}
              onFocus={() => { if (dishSearch.trim().length >= 2) setShowDishSuggestions(true); }}
              onBlur={() => setTimeout(() => setShowDishSuggestions(false), 150)}
              onKeyDown={dishCombobox.onKeyDown}
              role="combobox"
              aria-expanded={showDishSuggestions}
              aria-controls="lm-dish-listbox"
              aria-autocomplete="list"
              aria-activedescendant={dishCombobox.activeIndex >= 0 ? `lm-dish-option-${dishCombobox.activeIndex}` : undefined}
            />
            {showDishSuggestions && (
              <ul className="ac-dropdown" role="listbox" id="lm-dish-listbox" aria-label="Sugerencias de ingrediente">
                {dishInvSuggestions.map((s, i) => (
                  <li
                    key={s.key}
                    id={`lm-dish-option-${i}`}
                    role="option"
                    aria-selected={i === dishCombobox.activeIndex}
                    onMouseDown={() => addDishIngredient(s)}
                    className={i === dishCombobox.activeIndex ? "active" : undefined}
                  >
                    <span>{s.name}</span>
                    <span className="ac-badge">📦 inv</span>
                    <span className="ac-muted">{s.kcalPer100} kcal/100{s.unit}</span>
                  </li>
                ))}
                {dishLocalSuggestions.map((s, i) => {
                  const flatIndex = dishInvSuggestions.length + i;
                  return (
                    <li
                      key={s.key}
                      id={`lm-dish-option-${flatIndex}`}
                      role="option"
                      aria-selected={flatIndex === dishCombobox.activeIndex}
                      onMouseDown={() => addDishIngredient(s)}
                      className={flatIndex === dishCombobox.activeIndex ? "active" : undefined}
                    >
                      <span>{s.name}</span>
                      <span className="ac-badge-verified">✓ Verificado</span>
                      <span className="ac-muted">{s.kcalPer100} kcal/100{s.unit}</span>
                    </li>
                  );
                })}
                {dishLoading && (
                  <li className="ac-loading" aria-hidden="true">Buscando en Open Food Facts…</li>
                )}
                {dishOffSuggestions.map((s, i) => {
                  const flatIndex = dishInvSuggestions.length + dishLocalSuggestions.length + i;
                  return (
                    <li
                      key={s.key}
                      id={`lm-dish-option-${flatIndex}`}
                      role="option"
                      aria-selected={flatIndex === dishCombobox.activeIndex}
                      onMouseDown={() => addDishIngredient(s)}
                      className={flatIndex === dishCombobox.activeIndex ? "active" : undefined}
                    >
                      <span>{s.name}</span>
                      <span className="ac-badge ac-badge-off">OFF</span>
                      <span className="ac-muted">{s.kcalPer100} kcal/100g</span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {dishIngredients.length === 0 && (
            <p className="lm-empty">Añade ingredientes buscando arriba.</p>
          )}

          <ul className="lm-dish-list">
            {dishIngredients.map(ing => {
              const m = calcIngMacros(ing);
              return (
                <li key={ing.id} className="lm-dish-row">
                  <span className="lm-dish-name">{ing.name}</span>
                  <input
                    type="number"
                    min="0.1"
                    step="0.1"
                    value={ing.qty}
                    onChange={e => updateDishQty(ing.id, Number(e.target.value))}
                    className="lm-dish-qty"
                  />
                  <span className="lm-dish-unit">{ing.unit}</span>
                  <span className="lm-dish-kcal">{m.kcal} kcal</span>
                  <button className="small-action bad" onClick={() => removeDishIngredient(ing.id)} aria-label={`Quitar ${ing.name}`}>×</button>
                </li>
              );
            })}
          </ul>

          {dishIngredients.length > 0 && <MacroBar macros={dishMacroTotal} />}

          <div className="lm-toggles">
            <label>
              <input type="checkbox" checked={deductFromInv} onChange={e => setDeductFromInv(e.target.checked)} />
              Descontar del inventario
            </label>
            <label>
              <input type="checkbox" checked={saveDishAsRecipe} onChange={e => setSaveDishAsRecipe(e.target.checked)} />
              Guardar como receta
            </label>
          </div>

          {/* Batch cooking: guardar el plato como raciones en la despensa */}
          {dishIngredients.length > 0 && (
            <div className="lm-dish-topantry">
              <div className="lm-dish-topantry-row">
                <label>
                  Raciones
                  <input
                    type="number" min="1" step="1" value={dishPortions}
                    onChange={e => setDishPortions(Math.max(1, Math.round(Number(e.target.value))))}
                  />
                </label>
                <label>
                  Almacén
                  <select value={dishStorage} onChange={e => setDishStorage(e.target.value as import("@foodos/types").StorageName)}>
                    <option>Nevera</option><option>Congelador</option><option>Despensa</option>
                  </select>
                </label>
                <span className="lm-dish-perportion">
                  {Math.round(dishMacroTotal.kcal / dishPortions)} kcal · {Math.round(dishMacroTotal.protein / dishPortions)}g prot / ración
                </span>
              </div>
              <button className="secondary-button" type="button" onClick={saveDishToInventory}>
                🥘 Guardar en la despensa ({dishPortions} ración{dishPortions !== 1 ? "es" : ""})
              </button>
            </div>
          )}

          <BottomBar disabled={!canConfirm.dish} label="Registrar plato" onConfirm={confirmDish} />
        </div>
      )}

      {/* ── Tab: Comida externa ── */}
      {tab === "external" && (
        <div className="lm-body">
          <div className="lm-ext-photo-row">
            <button
              type="button"
              className={`secondary-button ${extPhoto ? "active" : ""}`}
              onClick={() => extCameraRef.current?.click()}
            >
              📷 Foto del plato
            </button>
            <button
              type="button"
              className={`secondary-button ${extPhoto ? "active" : ""}`}
              onClick={() => extGalleryRef.current?.click()}
            >
              🖼 Galería
            </button>
            {extPhoto && (
              <span className="lm-ext-photo-name">
                {extPhoto.fileName}
                <button type="button" className="lm-ext-photo-remove" onClick={() => setExtPhoto(null)} aria-label="Quitar foto">×</button>
              </span>
            )}
          </div>
          <input
            ref={extCameraRef} type="file" accept="image/*" capture="environment" className="hidden-file-input"
            onChange={e => { handleExtPhotoFile(e.target.files?.[0]); e.target.value = ""; }}
          />
          <input
            ref={extGalleryRef} type="file" accept="image/*" className="hidden-file-input"
            onChange={e => { handleExtPhotoFile(e.target.files?.[0]); e.target.value = ""; }}
          />

          <textarea
            className="lm-ext-textarea"
            placeholder={extPhoto
              ? "Nota opcional para afinar la estimación, ej: con una cucharada extra de aceite…"
              : "Describe qué has comido, ej: menú del día con lentejas, filete y postre, o 2 trozos de pizza margarita…"}
            aria-label="Descripción de la comida"
            value={extDesc}
            onChange={e => setExtDesc(e.target.value)}
            rows={3}
          />

          {!aiConfig && (
            <p className="lm-no-ai">
              Configura tu IA en Ajustes para estimar macros automáticamente.
            </p>
          )}

          <button
            className="secondary-button lm-estimate-btn"
            disabled={!aiConfig || extEstimating || (!extPhoto && extDesc.trim().length < 5)}
            onClick={estimateExternal}
          >
            {extEstimating ? "Estimando…" : "✨ Estimar con IA"}
          </button>

          {extMacros && (
            <>
              <label className="lm-ext-field lm-ext-name-field">
                <small>Nombre</small>
                <input type="text" value={extName} onChange={e => setExtName(e.target.value)} />
              </label>
              <p className="lm-ext-hint">Macros estimados (puedes ajustarlos):</p>
              <div className="lm-ext-macros">
                {(["kcal", "protein", "carbs", "fat"] as const).map(k => (
                  <label key={k} className="lm-ext-field">
                    <small>{k === "kcal" ? "kcal" : k === "protein" ? "Proteína g" : k === "carbs" ? "Carbs g" : "Grasa g"}</small>
                    <input
                      type="number" min="0"
                      step={k === "kcal" ? "1" : "0.1"}
                      value={extMacros[k]}
                      onChange={e => {
                        setExtMacros(prev => prev ? { ...prev, [k]: Number(e.target.value) } : null);
                        setExtEdited(prev => (prev.includes(k) ? prev : [...prev, k]));
                      }}
                    />
                  </label>
                ))}
              </div>
            </>
          )}

          <label className="lm-ext-price-row">
            <small>Coste (€, opcional)</small>
            <input
              type="number" min="0" step="0.5"
              value={extPrice || ""}
              placeholder="0.00"
              onChange={e => setExtPrice(Number(e.target.value))}
              className="lm-ext-price-input"
            />
          </label>

          <BottomBar disabled={!canConfirm.external} label="Registrar" onConfirm={confirmExternal} />
        </div>
      )}
    </Modal>
  );
}
