alter table public.foodos_lite_records drop constraint foodos_lite_records_kind_check;
alter table public.foodos_lite_records add constraint foodos_lite_records_kind_check check (kind in ('meal','weight','workout','routine','goals','meal_plan','recipe'));
