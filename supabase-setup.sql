-- Controle de Cartazes - Setup Supabase (acesso direto sem login)
-- Cole este script no SQL Editor do Supabase e clique em "Run".

-- 1. Metadados do catálogo e alterações de preço
create table if not exists public.catalog_meta (
  id text primary key default 'default',
  products_count integer not null default 0,
  gtins_count integer not null default 0,
  new_count integer not null default 0,
  changes jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now()
);

-- 2. Lista compartilhada de placas para impressão
create table if not exists public.posters (
  code text primary key,
  description text not null,
  price numeric(12,2) not null default 0,
  gtins jsonb not null default '[]'::jsonb,
  department text not null default '',
  added_at timestamptz not null default now()
);

-- 3. Ativar Row Level Security (RLS) com acesso direto (sem login)
grant usage on schema public to anon, authenticated;
grant all on table public.catalog_meta to anon, authenticated;
grant all on table public.posters to anon, authenticated;

alter table public.catalog_meta enable row level security;
alter table public.posters enable row level security;

drop policy if exists "Authenticated read catalog_meta" on public.catalog_meta;
drop policy if exists "Authenticated write catalog_meta" on public.catalog_meta;
drop policy if exists "Public access catalog_meta" on public.catalog_meta;
create policy "Public access catalog_meta"
  on public.catalog_meta for all
  to anon, authenticated
  using (true)
  with check (true);

drop policy if exists "Authenticated read posters" on public.posters;
drop policy if exists "Authenticated write posters" on public.posters;
drop policy if exists "Public access posters" on public.posters;
create policy "Public access posters"
  on public.posters for all
  to anon, authenticated
  using (true)
  with check (true);

-- 4. Bucket no Storage para armazenar o arquivo products.json
insert into storage.buckets (id, name, public)
values ('catalog', 'catalog', false)
on conflict (id) do nothing;

drop policy if exists "Authenticated read catalog storage" on storage.objects;
drop policy if exists "Authenticated insert catalog storage" on storage.objects;
drop policy if exists "Authenticated update catalog storage" on storage.objects;
drop policy if exists "Public read catalog storage" on storage.objects;
drop policy if exists "Public insert catalog storage" on storage.objects;
drop policy if exists "Public update catalog storage" on storage.objects;

create policy "Public read catalog storage"
  on storage.objects for select
  to anon, authenticated
  using (bucket_id = 'catalog');

create policy "Public insert catalog storage"
  on storage.objects for insert
  to anon, authenticated
  with check (bucket_id = 'catalog');

create policy "Public update catalog storage"
  on storage.objects for update
  to anon, authenticated
  using (bucket_id = 'catalog')
  with check (bucket_id = 'catalog');

-- 5. Ativar Realtime para sincronização instantânea entre aparelhos
do $$
begin
  alter publication supabase_realtime add table public.catalog_meta, public.posters;
exception when duplicate_object then
  null;
end $$;
