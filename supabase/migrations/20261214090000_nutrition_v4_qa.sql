-- FoodOS — Nutrition V4 en modo QA: cuentas sintéticas habilitadas desde el servidor, propuestas con
-- confirmación explícita y aceptación transaccional. Ver docs/NUTRITION_V4_QA.md.
--
-- ESTA MIGRACIÓN NO SE HA APLICADO EN NINGÚN ENTORNO REMOTO. Aplicarla no activa nada: la tabla de
-- cuentas nace vacía y el cliente solo consulta V4 si se construyó con NEXT_PUBLIC_NUTRITION_V4_QA=1.
--
-- Diseño:
--   - El motor V4 (TypeScript) calcula en el cliente. El servidor decide QUIÉN usa V4, guarda el ajuste
--     V4 aparte del offset V3.1, y al aceptar escribe el objetivo desde la propuesta ALMACENADA (el
--     cliente no vuelve a enviar cifras).
--   - El offset V3.1 (extra_state.adaptiveKcalOffsetKcal) no se toca: deshabilitar V4 devuelve la cuenta
--     a V3.1 tal como estaba.
--   - Las propuestas V4 van en su propia tabla: un cliente V3.1 no las ve ni puede aplicarlas a su offset.
--   - Orden de bloqueo: cuenta V4 → propuesta → perfil → objetivo.

-- ── 1. Tablas y columnas ──────────────────────────────────────────────────────
create table if not exists public.nutrition_v4_accounts (
  user_id uuid primary key references auth.users(id) on delete cascade,
  enabled boolean not null default false,
  adjustment_kcal integer not null default 0 check (abs(adjustment_kcal) <= 10000),
  revision integer not null default 1,
  last_decision_on date,
  enabled_at timestamptz,
  disabled_at timestamptz
);
comment on table public.nutrition_v4_accounts is
  'Cuentas sintéticas con Nutrition V4 (QA). Solo la escriben fn_nutrition_v4_set_enabled (service_role) y la aceptación de propuestas.';
alter table public.nutrition_v4_accounts enable row level security;
drop policy if exists nutrition_v4_accounts_select_own on public.nutrition_v4_accounts;
create policy nutrition_v4_accounts_select_own on public.nutrition_v4_accounts for select using (user_id = auth.uid());
revoke all on public.nutrition_v4_accounts from public, anon, authenticated;
grant select on public.nutrition_v4_accounts to authenticated;
grant all on public.nutrition_v4_accounts to service_role;

create table if not exists public.nutrition_v4_proposals (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'rejected', 'expired')),
  status_reason text,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '7 days',
  resolved_at timestamptz,
  base_revision integer not null,
  basis_token text not null,
  delta_kcal integer not null check (delta_kcal in (-100, 100)),
  current_weekly_kcal integer not null check (current_weekly_kcal > 0),
  proposed_weekly_kcal integer not null check (proposed_weekly_kcal > 0),
  -- Objetivo propuesto por día ISO de la semana ('1' = lunes … '7' = domingo): {kcal,protein,carbs,fat}
  days jsonb not null,
  evidence jsonb not null default '{}'::jsonb,
  -- Diario y pesajes con los que se calculó: huella de la ventana [referencia - 28 días, referencia].
  evidence_reference date not null,
  evidence_digest text not null,
  applied_goal_date date,
  snapshot_id uuid references public.nutrition_calculation_snapshots(id) on delete set null
);
create unique index if not exists nutrition_v4_proposals_one_pending_uidx
  on public.nutrition_v4_proposals (user_id) where status = 'pending';
alter table public.nutrition_v4_proposals enable row level security;
drop policy if exists nutrition_v4_proposals_select_own on public.nutrition_v4_proposals;
create policy nutrition_v4_proposals_select_own on public.nutrition_v4_proposals for select using (user_id = auth.uid());
revoke all on public.nutrition_v4_proposals from public, anon, authenticated;
grant select on public.nutrition_v4_proposals to authenticated;
grant all on public.nutrition_v4_proposals to service_role;

alter table public.nutrition_goals add column if not exists v4_revision integer;
comment on column public.nutrition_goals.v4_revision is
  'Revisión de la cuenta V4 con la que se calculó este objetivo. NULL en objetivos V3.1.';

-- ── 2. Habilitación (solo servidor, solo cuentas sintéticas) ──────────────────
create or replace function public.fn_nutrition_v4_set_enabled(p_user uuid, p_enabled boolean)
returns jsonb language plpgsql security definer set search_path = public, pg_temp
as $fn$
declare
  v_email text;
  v_row public.nutrition_v4_accounts%rowtype;
begin
  select email into v_email from auth.users where id = p_user;
  if not found then
    raise exception 'USER_NOT_FOUND';
  end if;
  -- QA: solo dominios reservados que nunca pueden pertenecer a una persona real (RFC 2606 / 6761).
  if p_enabled and lower(coalesce(v_email, '')) !~ '@([a-z0-9-]+\.)*[a-z0-9-]+\.(invalid|test)$' then
    raise exception 'NOT_SYNTHETIC_ACCOUNT: V4 QA solo admite cuentas de dominios .invalid o .test';
  end if;

  select * into v_row from public.nutrition_v4_accounts where user_id = p_user for update;
  if not found then
    insert into public.nutrition_v4_accounts (user_id, enabled, enabled_at)
    values (p_user, p_enabled, case when p_enabled then now() end)
    returning * into v_row;
  elsif v_row.enabled is distinct from p_enabled then
    -- Al habilitar se empieza un plan nuevo (ajuste 0); en ambos sentidos avanza la revisión, de modo que
    -- cualquier cálculo anterior queda obsoleto.
    update public.nutrition_v4_accounts set
      enabled = p_enabled,
      adjustment_kcal = case when p_enabled then 0 else adjustment_kcal end,
      last_decision_on = case when p_enabled then null else last_decision_on end,
      revision = revision + 1,
      enabled_at = case when p_enabled then now() else enabled_at end,
      disabled_at = case when p_enabled then null else now() end
    where user_id = p_user
    returning * into v_row;
    update public.nutrition_v4_proposals set status = 'expired', status_reason = 'v4_toggled', resolved_at = now()
      where user_id = p_user and status = 'pending';
  end if;
  return jsonb_build_object('userId', p_user, 'enabled', v_row.enabled, 'revision', v_row.revision, 'adjustmentKcal', v_row.adjustment_kcal);
end;
$fn$;
revoke all on function public.fn_nutrition_v4_set_enabled(uuid, boolean) from public, anon, authenticated;
grant execute on function public.fn_nutrition_v4_set_enabled(uuid, boolean) to service_role;

-- ── 3. Base del cálculo ───────────────────────────────────────────────────────
-- Lo que entra en la estrategia V4. Si cambia cualquiera de estos campos, una propuesta queda obsoleta.
-- El diario y los pesajes son la EVIDENCIA y se vigilan aparte (sección 3b): su huella se guarda con la
-- propuesta y se vuelve a comprobar al aceptar.
create or replace function public.fn_nutrition_v4_basis(p_user uuid)
returns jsonb language sql stable set search_path = public, pg_temp
as $fn$
  select jsonb_build_object(
    'age', p.age, 'sex', p.sex, 'heightCm', p.height_cm, 'weightKg', p.weight_kg,
    'bodyFatPct', p.body_fat_pct, 'bodyFatSource', p.body_fat_source,
    'activityLevel', p.activity_level, 'activityModelVersion', p.activity_model_version,
    'goal', p.goal, 'gymDays', to_jsonb(p.gym_days),
    'trainingActivity', p.extra_state -> 'trainingActivity')
  from public.user_profiles p where p.user_id = p_user;
$fn$;
revoke all on function public.fn_nutrition_v4_basis(uuid) from public, anon;
grant execute on function public.fn_nutrition_v4_basis(uuid) to authenticated, service_role;

-- ── 3b. Evidencia: diario y pesajes ───────────────────────────────────────────
-- Huella de las filas que usó el cliente. Se calcula con la MISMA función sobre lo que envía el cliente y
-- sobre las tablas, de modo que la comparación no depende del formato. Cada fila del diario: id, d (fecha),
-- kcal, protein, carbs, fat, source, prov (procedencia: nutrientStatus, foodStateConfidence,
-- quantityConfidence, synthetic). Cada pesaje: d, kg. Cifras redondeadas a la precisión de la columna.
create or replace function public.fn_nutrition_v4_evidence_digest(p_food jsonb, p_weights jsonb)
returns text language sql immutable set search_path = public, pg_temp
as $fn$
  select md5(
    coalesce((
      select string_agg(concat_ws('~',
        lower(r.id), r.d,
        trim_scale(round(coalesce(r.kcal, 0), 2))::text, trim_scale(round(coalesce(r.protein, 0), 2))::text,
        trim_scale(round(coalesce(r.carbs, 0), 2))::text, trim_scale(round(coalesce(r.fat, 0), 2))::text,
        case when lower(r.source) in ('recipe', 'inventory') then lower(r.source) else 'manual' end,
        jsonb_strip_nulls(jsonb_build_object(
          'nutrientStatus', r.prov -> 'nutrientStatus', 'foodStateConfidence', r.prov -> 'foodStateConfidence',
          'quantityConfidence', r.prov -> 'quantityConfidence', 'synthetic', r.prov -> 'synthetic'))::text),
        '|' order by lower(r.id))
      from jsonb_to_recordset(coalesce(p_food, '[]'::jsonb))
        as r(id text, d text, kcal numeric, protein numeric, carbs numeric, fat numeric, source text, prov jsonb)
    ), '')
    || '#' ||
    coalesce((
      select string_agg(concat_ws('~', w.d, trim_scale(round(w.kg, 1))::text), '|' order by w.d)
      from jsonb_to_recordset(coalesce(p_weights, '[]'::jsonb)) as w(d text, kg numeric)
    ), ''));
$fn$;
revoke all on function public.fn_nutrition_v4_evidence_digest(jsonb, jsonb) from public, anon, authenticated;

-- La misma huella calculada sobre las tablas, para la ventana de 29 días que termina en p_reference.
create or replace function public.fn_nutrition_v4_evidence_digest_db(p_user uuid, p_reference date)
returns text language sql stable security definer set search_path = public, pg_temp
as $fn$
  select public.fn_nutrition_v4_evidence_digest(
    (select coalesce(jsonb_agg(jsonb_build_object('id', f.id, 'd', f.log_date, 'kcal', f.kcal, 'protein', f.protein_g,
        'carbs', f.carbs_g, 'fat', f.fat_g, 'source', f.source, 'prov', f.client_meta)), '[]'::jsonb)
       from public.food_log f where f.user_id = p_user and f.log_date between p_reference - 28 and p_reference),
    (select coalesce(jsonb_agg(jsonb_build_object('d', w.log_date, 'kg', w.kg)), '[]'::jsonb)
       from public.weight_log w where w.user_id = p_user and w.log_date between p_reference - 28 and p_reference));
$fn$;
revoke all on function public.fn_nutrition_v4_evidence_digest_db(uuid, date) from public, anon, authenticated;

-- Mientras una aceptación comprueba la huella y guarda, ninguna escritura del diario o los pesajes de esa
-- cuenta puede confirmarse en medio: ambas toman el mismo cerrojo de transacción. Solo cuentas V4 habilitadas.
create or replace function public.fn_nutrition_v4_evidence_lock()
returns trigger language plpgsql security definer set search_path = public, pg_temp
as $fn$
declare
  v_user uuid := case when TG_OP = 'DELETE' then OLD.user_id else NEW.user_id end;
begin
  if exists (select 1 from public.nutrition_v4_accounts where user_id = v_user and enabled) then
    perform pg_advisory_xact_lock(hashtextextended('nutrition_v4_evidence:' || v_user::text, 0));
  end if;
  if TG_OP = 'DELETE' then
    return OLD;
  end if;
  return NEW;
end;
$fn$;
drop trigger if exists trg_nutrition_v4_evidence_lock on public.food_log;
create trigger trg_nutrition_v4_evidence_lock before insert or update or delete on public.food_log
  for each row execute function public.fn_nutrition_v4_evidence_lock();
drop trigger if exists trg_nutrition_v4_evidence_lock on public.weight_log;
create trigger trg_nutrition_v4_evidence_lock before insert or update or delete on public.weight_log
  for each row execute function public.fn_nutrition_v4_evidence_lock();

-- Objetivo por día bien formado (lo único que el servidor puede comprobar del cálculo del cliente).
create or replace function public.fn_nutrition_v4_valid_days(p_days jsonb, p_weekly integer)
returns boolean language plpgsql immutable set search_path = public, pg_temp
as $fn$
declare
  v_key text;
  v_day jsonb;
  v_field text;
  v_sum numeric := 0;
begin
  if p_days is null or jsonb_typeof(p_days) <> 'object' or (select count(*) from jsonb_object_keys(p_days)) <> 7 then
    return false;
  end if;
  foreach v_key in array array['1','2','3','4','5','6','7'] loop
    v_day := p_days -> v_key;
    if v_day is null or jsonb_typeof(v_day) <> 'object' then
      return false;
    end if;
    foreach v_field in array array['kcal','protein','carbs','fat'] loop
      if jsonb_typeof(v_day -> v_field) is distinct from 'number' or (v_day ->> v_field)::numeric < 0 then
        return false;
      end if;
    end loop;
    if (v_day ->> 'kcal')::numeric < 800 or (v_day ->> 'kcal')::numeric > 10000 then
      return false;
    end if;
    v_sum := v_sum + (v_day ->> 'kcal')::numeric;
  end loop;
  return v_sum = p_weekly;
end;
$fn$;

create or replace function public.fn_nutrition_v4_proposal_json(p public.nutrition_v4_proposals)
returns jsonb language sql immutable set search_path = public, pg_temp
as $fn$
  select jsonb_build_object(
    'id', p.id, 'status', p.status, 'statusReason', p.status_reason, 'createdAt', p.created_at,
    'expiresAt', p.expires_at, 'deltaKcal', p.delta_kcal, 'currentWeeklyKcal', p.current_weekly_kcal,
    'proposedWeeklyKcal', p.proposed_weekly_kcal, 'days', p.days, 'evidence', p.evidence);
$fn$;

-- Caduca la propuesta pendiente si venció, si su base ya no está vigente o si el diario o los pesajes con los
-- que se calculó cambiaron. La cuenta debe estar bloqueada.
create or replace function public.fn_nutrition_v4_expire_pending(p_user uuid)
returns void language plpgsql security definer set search_path = public, pg_temp
as $fn$
declare
  v_revision integer;
  v_token text;
begin
  select revision into v_revision from public.nutrition_v4_accounts where user_id = p_user;
  v_token := md5(coalesce(public.fn_nutrition_v4_basis(p_user)::text, ''));
  update public.nutrition_v4_proposals set
    status = 'expired',
    status_reason = case
      when expires_at <= now() then 'time'
      when base_revision <> v_revision or basis_token <> v_token then 'stale_basis'
      else 'stale_evidence' end,
    resolved_at = now()
  where user_id = p_user and status = 'pending'
    and (expires_at <= now() or base_revision <> v_revision or basis_token <> v_token
         or evidence_digest <> public.fn_nutrition_v4_evidence_digest_db(p_user, evidence_reference));
end;
$fn$;
revoke all on function public.fn_nutrition_v4_expire_pending(uuid) from public, anon, authenticated;

-- ── 4. Lectura de estado ──────────────────────────────────────────────────────
create or replace function public.fn_nutrition_v4_state()
returns jsonb language plpgsql security definer set search_path = public, pg_temp
as $fn$
declare
  v_uid uuid := auth.uid();
  v_account public.nutrition_v4_accounts%rowtype;
  v_proposal public.nutrition_v4_proposals%rowtype;
  v_last public.nutrition_v4_proposals%rowtype;
  v_basis jsonb;
begin
  if v_uid is null then
    raise exception 'NOT_AUTHENTICATED';
  end if;
  select * into v_account from public.nutrition_v4_accounts where user_id = v_uid for update;
  if not found or not v_account.enabled then
    return jsonb_build_object('enabled', false);
  end if;
  perform public.fn_nutrition_v4_expire_pending(v_uid);
  select * into v_proposal from public.nutrition_v4_proposals where user_id = v_uid and status = 'pending';
  select * into v_last from public.nutrition_v4_proposals where user_id = v_uid and status <> 'pending'
    order by resolved_at desc nulls last limit 1;
  v_basis := public.fn_nutrition_v4_basis(v_uid);
  return jsonb_build_object(
    'enabled', true,
    'revision', v_account.revision,
    'adjustmentKcal', v_account.adjustment_kcal,
    'lastDecisionOn', v_account.last_decision_on,
    'basisToken', md5(coalesce(v_basis::text, '')),
    'basis', v_basis,
    'pending', case when v_proposal.id is not null then public.fn_nutrition_v4_proposal_json(v_proposal) end,
    'lastResolved', case when v_last.id is not null then public.fn_nutrition_v4_proposal_json(v_last) end);
end;
$fn$;
revoke all on function public.fn_nutrition_v4_state() from public, anon;
grant execute on function public.fn_nutrition_v4_state() to authenticated;

-- ── 5. Crear propuesta (como máximo una pendiente) ────────────────────────────
create or replace function public.fn_nutrition_v4_propose(
  p_basis_token text,
  p_base_revision integer,
  p_delta_kcal integer,
  p_current_weekly_kcal integer,
  p_proposed_weekly_kcal integer,
  p_days jsonb,
  p_evidence jsonb,
  p_reference date,
  p_food jsonb,
  p_weights jsonb
) returns jsonb language plpgsql security definer set search_path = public, pg_temp
as $fn$
declare
  v_uid uuid := auth.uid();
  v_account public.nutrition_v4_accounts%rowtype;
  v_proposal public.nutrition_v4_proposals%rowtype;
  v_digest text;
begin
  if v_uid is null then
    raise exception 'NOT_AUTHENTICATED';
  end if;
  select * into v_account from public.nutrition_v4_accounts where user_id = v_uid for update;
  if not found or not v_account.enabled then
    raise exception 'V4_NOT_ENABLED';
  end if;
  perform public.fn_nutrition_v4_expire_pending(v_uid);

  -- Reintento o segunda sesión: se devuelve la que ya está pendiente, sin crear otra.
  select * into v_proposal from public.nutrition_v4_proposals where user_id = v_uid and status = 'pending';
  if found then
    return jsonb_build_object('ok', true, 'created', false, 'proposal', public.fn_nutrition_v4_proposal_json(v_proposal));
  end if;

  if p_base_revision is distinct from v_account.revision
     or p_basis_token is distinct from md5(coalesce(public.fn_nutrition_v4_basis(v_uid)::text, '')) then
    return jsonb_build_object('ok', false, 'status', 'stale_basis');
  end if;
  if p_delta_kcal is null or p_delta_kcal not in (-100, 100)
     or not public.fn_nutrition_v4_valid_days(p_days, p_proposed_weekly_kcal)
     or p_proposed_weekly_kcal - p_current_weekly_kcal is distinct from 7 * p_delta_kcal then
    raise exception 'INVALID_PROPOSAL';
  end if;
  if p_reference is null or jsonb_typeof(p_food) is distinct from 'array' or jsonb_typeof(p_weights) is distinct from 'array'
     or jsonb_array_length(p_food) > 5000 or jsonb_array_length(p_weights) > 100 then
    raise exception 'INVALID_PROPOSAL';
  end if;

  -- Lo que el cliente usó debe ser exactamente lo que hay guardado: si no, su cálculo ya no es el de la cuenta
  -- (cambios sin sincronizar, o hechos en otra sesión que este dispositivo aún no ha leído).
  v_digest := public.fn_nutrition_v4_evidence_digest(p_food, p_weights);
  if v_digest is distinct from public.fn_nutrition_v4_evidence_digest_db(v_uid, p_reference) then
    return jsonb_build_object('ok', false, 'status', 'evidence_mismatch');
  end if;

  insert into public.nutrition_v4_proposals (
    user_id, base_revision, basis_token, delta_kcal, current_weekly_kcal, proposed_weekly_kcal, days, evidence,
    evidence_reference, evidence_digest
  ) values (
    v_uid, v_account.revision, p_basis_token, p_delta_kcal, p_current_weekly_kcal, p_proposed_weekly_kcal,
    p_days, coalesce(p_evidence, '{}'::jsonb), p_reference, v_digest
  ) returning * into v_proposal;
  return jsonb_build_object('ok', true, 'created', true, 'proposal', public.fn_nutrition_v4_proposal_json(v_proposal));
end;
$fn$;
revoke all on function public.fn_nutrition_v4_propose(text, integer, integer, integer, integer, jsonb, jsonb, date, jsonb, jsonb) from public, anon;
grant execute on function public.fn_nutrition_v4_propose(text, integer, integer, integer, integer, jsonb, jsonb, date, jsonb, jsonb) to authenticated;

-- ── 6. Resolver (aceptar/rechazar), idempotente ───────────────────────────────
create or replace function public.fn_nutrition_v4_resolve(
  p_proposal_id uuid,
  p_accept boolean,
  p_goal_date date default current_date
) returns jsonb language plpgsql security definer set search_path = public, pg_temp
as $fn$
declare
  v_uid uuid := auth.uid();
  v_account public.nutrition_v4_accounts%rowtype;
  v_proposal public.nutrition_v4_proposals%rowtype;
  v_profile public.user_profiles%rowtype;
  v_day jsonb;
  v_snapshot uuid;
  v_revision integer;
begin
  if v_uid is null then
    raise exception 'NOT_AUTHENTICATED';
  end if;
  select * into v_account from public.nutrition_v4_accounts where user_id = v_uid for update;
  if not found then
    raise exception 'V4_NOT_ENABLED';
  end if;
  select * into v_proposal from public.nutrition_v4_proposals where id = p_proposal_id and user_id = v_uid for update;
  if not found then
    raise exception 'PROPOSAL_NOT_FOUND';
  end if;

  -- Doble pulsación o reintento tras perder la respuesta: el mismo resultado, sin volver a aplicar.
  if (v_proposal.status = 'accepted' and p_accept) or (v_proposal.status = 'rejected' and not p_accept) then
    return jsonb_build_object('ok', true, 'status', v_proposal.status, 'replayed', true);
  end if;
  if v_proposal.status <> 'pending' then
    return jsonb_build_object('ok', false, 'status', v_proposal.status, 'reason', v_proposal.status_reason);
  end if;
  if not v_account.enabled then
    raise exception 'V4_NOT_ENABLED';
  end if;

  -- Cerrojo de la evidencia: hasta el final de esta transacción, ninguna escritura del diario o de los pesajes
  -- de la cuenta se confirma en medio de la comprobación y el guardado (ver fn_nutrition_v4_evidence_lock).
  perform pg_advisory_xact_lock(hashtextextended('nutrition_v4_evidence:' || v_uid::text, 0));
  -- El perfil se bloquea antes de comprobar la base: no puede cambiar entre la comprobación y el guardado.
  select * into v_profile from public.user_profiles where user_id = v_uid for update;
  perform public.fn_nutrition_v4_expire_pending(v_uid);
  select * into v_proposal from public.nutrition_v4_proposals where id = p_proposal_id;
  if v_proposal.status <> 'pending' then
    return jsonb_build_object('ok', false, 'status', v_proposal.status, 'reason', v_proposal.status_reason);
  end if;

  if not p_accept then
    update public.nutrition_v4_proposals set status = 'rejected', resolved_at = now() where id = p_proposal_id;
    update public.nutrition_v4_accounts set last_decision_on = current_date where user_id = v_uid;
    return jsonb_build_object('ok', true, 'status', 'rejected', 'replayed', false);
  end if;

  if p_goal_date is null or p_goal_date < current_date - 1 or p_goal_date > current_date + 1 then
    raise exception 'INVALID_GOAL_DATE';
  end if;
  v_day := v_proposal.days -> extract(isodow from p_goal_date)::int::text;

  insert into public.nutrition_calculation_snapshots (
    user_id, calculation_version, trigger_reason, input_snapshot, resting_energy, tdee, calorie_target, macros, safety
  ) values (
    v_uid, 'nutrition-v4-qa', 'adaptive_adjustment_accepted',
    jsonb_build_object('basis', public.fn_nutrition_v4_basis(v_uid), 'proposalId', v_proposal.id,
      'adjustmentBeforeKcal', v_account.adjustment_kcal, 'adjustmentAfterKcal', v_account.adjustment_kcal + v_proposal.delta_kcal,
      'weeklyDays', v_proposal.days),
    '{}'::jsonb, '{}'::jsonb,
    jsonb_build_object('kcal', v_day -> 'kcal'), v_day, coalesce(v_proposal.evidence, '{}'::jsonb)
  ) returning id into v_snapshot;

  update public.nutrition_v4_accounts set
    adjustment_kcal = adjustment_kcal + v_proposal.delta_kcal,
    revision = revision + 1,
    last_decision_on = current_date
  where user_id = v_uid
  returning revision into v_revision;

  insert into public.nutrition_goals (
    user_id, goal_date, kcal_target, protein_target_g, carbs_target_g, fat_target_g,
    mode, calculation_version, source_snapshot_id, basis_offset_kcal, v4_revision
  ) values (
    v_uid, p_goal_date, (v_day ->> 'kcal')::numeric, (v_day ->> 'protein')::numeric,
    (v_day ->> 'carbs')::numeric, (v_day ->> 'fat')::numeric,
    coalesce(v_profile.goal, 'recomp'), 'nutrition-v4-qa', v_snapshot,
    coalesce(public.fn_plan_safe_offset(v_profile.extra_state -> 'adaptiveKcalOffsetKcal'), 0), v_revision
  )
  on conflict (user_id, goal_date) do update set
    kcal_target = excluded.kcal_target,
    protein_target_g = excluded.protein_target_g,
    carbs_target_g = excluded.carbs_target_g,
    fat_target_g = excluded.fat_target_g,
    mode = excluded.mode,
    calculation_version = excluded.calculation_version,
    source_snapshot_id = excluded.source_snapshot_id,
    basis_offset_kcal = excluded.basis_offset_kcal,
    v4_revision = excluded.v4_revision;

  update public.nutrition_v4_proposals set
    status = 'accepted', resolved_at = now(), applied_goal_date = p_goal_date, snapshot_id = v_snapshot
  where id = p_proposal_id;

  return jsonb_build_object('ok', true, 'status', 'accepted', 'replayed', false, 'revision', v_revision);
end;
$fn$;
revoke all on function public.fn_nutrition_v4_resolve(uuid, boolean, date) from public, anon;
grant execute on function public.fn_nutrition_v4_resolve(uuid, boolean, date) to authenticated;

-- ── 7. Guarda de objetivos V4 ─────────────────────────────────────────────────
-- Se ejecuta DESPUÉS de la guarda C0 (orden alfabético del nombre del trigger). Igual que ella: nunca
-- lanza; conserva lo almacenado.
create or replace function public.fn_guard_v4_goals()
returns trigger language plpgsql set search_path = public, pg_temp
as $fn$
declare
  v_enabled boolean;
  v_revision integer;
  v_headers text := current_setting('request.headers', true);
  v_aware boolean := false;
  v_existing public.nutrition_goals%rowtype;
  v_has boolean := false;
  v_new_v4 boolean;
  v_old_v4 boolean;
  v_keep boolean := false;
begin
  if current_user not in ('authenticated', 'anon') then
    return NEW;
  end if;
  select enabled, revision into v_enabled, v_revision from public.nutrition_v4_accounts where user_id = NEW.user_id;
  v_enabled := coalesce(v_enabled, false);

  if TG_OP = 'UPDATE' then
    v_existing := OLD;
    v_has := true;
  else
    select * into v_existing from public.nutrition_goals where user_id = NEW.user_id and goal_date = NEW.goal_date;
    v_has := found;
  end if;

  begin
    v_aware := position('nutrition-v4/1' in lower(coalesce((v_headers::json) ->> 'x-client-info', ''))) > 0;
  exception when others then
    v_aware := false;
  end;

  v_new_v4 := coalesce(NEW.calculation_version like 'nutrition-v4%', false);
  v_old_v4 := v_has and coalesce(v_existing.calculation_version like 'nutrition-v4%', false);

  if TG_OP = 'UPDATE' and v_old_v4 and
     (OLD.kcal_target, OLD.protein_target_g, OLD.carbs_target_g, OLD.fat_target_g, OLD.mode, OLD.calculation_version, OLD.v4_revision)
     is not distinct from
     (NEW.kcal_target, NEW.protein_target_g, NEW.carbs_target_g, NEW.fat_target_g, NEW.mode, NEW.calculation_version, NEW.v4_revision) then
    return NEW;
  end if;

  if v_new_v4 then
    -- Un objetivo V4 solo lo escribe un cliente que conoce V4, con la cuenta habilitada y la revisión vigente.
    v_keep := not (v_enabled and v_aware and NEW.v4_revision is not distinct from v_revision);
  elsif v_enabled and v_old_v4 then
    -- Cliente V3.1 (antiguo) sobre un objetivo V4 de una cuenta habilitada.
    v_keep := true;
  end if;

  if v_keep then
    perform public.fn_plan_record_conflict(NEW.user_id, 'daily_goal_overwrite_prevented', 'goal:' || NEW.goal_date::text,
      case when v_has then jsonb_build_object('kcal', v_existing.kcal_target, 'calculationVersion', v_existing.calculation_version) end,
      jsonb_build_object('kcal', NEW.kcal_target, 'calculationVersion', NEW.calculation_version, 'reason', 'nutrition_v4_guard'));
    if TG_OP = 'UPDATE' then
      return OLD;
    end if;
    return null;
  end if;

  if not v_new_v4 then
    NEW.v4_revision := null;
  end if;
  return NEW;
end;
$fn$;

drop trigger if exists trg_guard_v4_goals on public.nutrition_goals;
create trigger trg_guard_v4_goals
  before insert or update on public.nutrition_goals
  for each row execute function public.fn_guard_v4_goals();
