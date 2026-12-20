-- =====================================================================
--  MONDES (Aetheria + Veltarion) — à lancer UNE fois dans Supabase
--  Supabase › SQL Editor › New query › coller tout › Run
--  Sans danger : les fiches existantes restent dans Aetheria.
-- =====================================================================

-- chaque fiche appartient à un monde ; les anciennes fiches vont dans « aetheria »
alter table public.fiches add column if not exists monde text not null default 'aetheria';
alter table public.fiches drop constraint if exists fiches_monde_format;
alter table public.fiches add constraint fiches_monde_format check (monde ~ '^[a-z0-9-]{2,40}$');
create index if not exists fiches_monde_idx on public.fiches (monde);

-- recharge le schéma pour que le site voie la nouvelle colonne tout de suite
notify pgrst, 'reload schema';
