-- =====================================================================
--  COHÉRENCE DU WIKI — à lancer une fois (le workflow GitHub le fait seul)
--  canon_faits   : les faits extraits de chaque fiche (la mémoire du monde)
--  coherence     : les problèmes trouvés et les corrections proposées
--  coherence_etat: quand chaque fiche a été vérifiée (pour ne pas refaire le travail)
--  fiches.canon_valide : une fiche validée par un admin a la priorité en cas de conflit
--  Sans danger : ne modifie aucune fiche existante.
-- =====================================================================

alter table public.fiches add column if not exists canon_valide boolean not null default false;

-- seul un admin peut changer « canon validé »
create or replace function public.canon_admin_seulement() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.canon_valide is distinct from old.canon_valide and not public.est_admin() and auth.role() <> 'service_role' then
    new.canon_valide := old.canon_valide;
  end if;
  return new;
end $$;
drop trigger if exists fiches_canon_admin on public.fiches;
create trigger fiches_canon_admin before update on public.fiches
  for each row execute function public.canon_admin_seulement();

create table if not exists public.canon_faits (
  id        uuid primary key default gen_random_uuid(),
  fiche_id  uuid not null references public.fiches(id) on delete cascade,
  monde     text not null default 'aetheria',
  sujet     text not null check (char_length(sujet) <= 120),
  relation  text not null check (char_length(relation) <= 40),
  valeur    text not null check (char_length(valeur) <= 200),
  annee     int,
  extrait   text check (char_length(extrait) <= 400),
  cree_le   timestamptz not null default now()
);
create index if not exists canon_faits_fiche_idx on public.canon_faits (fiche_id);
create index if not exists canon_faits_monde_idx on public.canon_faits (monde, sujet);

create table if not exists public.coherence (
  id                uuid primary key default gen_random_uuid(),
  fiche_id          uuid not null references public.fiches(id) on delete cascade,  -- la fiche à corriger
  origine_id        uuid references public.fiches(id) on delete cascade,           -- la fiche dont la vérification a trouvé le problème
  monde             text not null default 'aetheria',
  gravite           text not null check (gravite in ('contradiction', 'risque', 'suggestion')),
  source            text not null default 'ia' check (source in ('regle', 'ia')),
  titre             text not null check (char_length(titre) <= 200),
  detail            text check (char_length(detail) <= 1500),
  fiches_liees      uuid[] not null default '{}',
  extrait           text check (char_length(extrait) <= 600),
  correction_avant  text check (char_length(correction_avant) <= 2000),
  correction_apres  text check (char_length(correction_apres) <= 2000),
  cle               text not null,
  statut            text not null default 'ouvert' check (statut in ('ouvert', 'ignore', 'corrige')),
  traite_par        uuid references public.profils(id) on delete set null,
  cree_le           timestamptz not null default now()
);
create index if not exists coherence_fiche_idx on public.coherence (fiche_id, statut);
create index if not exists coherence_liees_idx on public.coherence using gin (fiches_liees);
create index if not exists coherence_monde_idx on public.coherence (monde, statut);

create table if not exists public.coherence_etat (
  fiche_id    uuid primary key references public.fiches(id) on delete cascade,
  empreinte   text not null,
  verifie_le  timestamptz not null default now(),
  modele      text
);

alter table public.canon_faits    enable row level security;
alter table public.coherence      enable row level security;
alter table public.coherence_etat enable row level security;

drop policy if exists "canon lecture" on public.canon_faits;
create policy "canon lecture" on public.canon_faits for select using (true);
drop policy if exists "coherence lecture" on public.coherence;
create policy "coherence lecture" on public.coherence for select using (true);
drop policy if exists "coherence etat lecture" on public.coherence_etat;
create policy "coherence etat lecture" on public.coherence_etat for select using (true);
-- un membre peut marquer un problème « ignoré » ou « corrigé » (l'écriture des problèmes passe par la fonction IA)
drop policy if exists "coherence statut" on public.coherence;
create policy "coherence statut" on public.coherence for update to authenticated
  using (public.est_membre()) with check (public.est_membre());
drop policy if exists "coherence suppression admin" on public.coherence;
create policy "coherence suppression admin" on public.coherence for delete to authenticated using (public.est_admin());

-- =====================================================================
--  GALERIE DES ÉMOJIS — remplie par le bot Discord (!emote crée …)
--  image : le PNG 128×128 de l'émoji (data:image/png;base64,…)
-- =====================================================================
create table if not exists public.emotes (
  id          uuid primary key default gen_random_uuid(),
  nom         text not null check (char_length(nom) between 2 and 32),
  image       text not null check (char_length(image) <= 400000),
  description text check (char_length(description) <= 300),
  fiche_id    uuid references public.fiches(id) on delete set null,
  serveur     text,
  cree_par    text,
  discord_id  text,
  cree_le     timestamptz not null default now()
);
create index if not exists emotes_fiche_idx on public.emotes (fiche_id);
alter table public.emotes enable row level security;
drop policy if exists "emotes lecture" on public.emotes;
create policy "emotes lecture" on public.emotes for select using (true);
drop policy if exists "emotes suppression admin" on public.emotes;
create policy "emotes suppression admin" on public.emotes for delete to authenticated using (public.est_admin());

notify pgrst, 'reload schema';
