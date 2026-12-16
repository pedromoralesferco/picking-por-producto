-- DevopFERCO · rutas_staging: país de cada documento (decide la empresa de SAP donde se crea el cuadro).
-- El valor por defecto 'GT' cubre lo histórico y a quien todavía no manda el campo (Power Automate). Se puede repetir.
alter table public.rutas_staging add column if not exists pais text not null default 'GT';
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'ck_rutas_staging_pais') then
    alter table public.rutas_staging add constraint ck_rutas_staging_pais check (pais in ('GT','SV','HN','MX'));
  end if;
end $$;
comment on column public.rutas_staging.pais is 'GT=sboferco, SV=sbointergres, HN=sbopym, MX=sbomcp';
notify pgrst, 'reload schema';
