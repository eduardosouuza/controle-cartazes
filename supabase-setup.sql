-- Controle de Cartazes - Setup Supabase
-- Cole este script no SQL Editor do Supabase e clique em "Run".

-- 1. Metadados do catálogo e alterações de preço
create table if not exists public.catalog_meta (
  id text primary key default 'default',
  products_count integer not null default 0,
  gtins_count integer not null default 0,
  new_count integer not null default 0,
  changes jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id)
);

-- 2. Lista compartilhada de placas para impressão
create table if not exists public.posters (
  code text primary key,
  description text not null,
  price numeric(12,2) not null default 0,
  gtins jsonb not null default '[]'::jsonb,
  department text not null default '',
  added_at timestamptz not null default now(),
  added_by uuid references auth.users(id)
);

-- 3. Ativar Row Level Security (RLS)
alter table public.catalog_meta enable row level security;
alter table public.posters enable row level security;

-- Políticas: apenas usuários autenticados da loja podem ler e gravar
drop policy if exists "Authenticated read catalog_meta" on public.catalog_meta;
create policy "Authenticated read catalog_meta"
  on public.catalog_meta for select
  to authenticated
  using (true);

drop policy if exists "Authenticated write catalog_meta" on public.catalog_meta;
create policy "Authenticated write catalog_meta"
  on public.catalog_meta for all
  to authenticated
  using (true)
  with check (true);

drop policy if exists "Authenticated read posters" on public.posters;
create policy "Authenticated read posters"
  on public.posters for select
  to authenticated
  using (true);

drop policy if exists "Authenticated write posters" on public.posters;
create policy "Authenticated write posters"
  on public.posters for all
  to authenticated
  using (true)
  with check (true);

-- 4. Bucket no Storage para armazenar o arquivo products.json
insert into storage.buckets (id, name, public)
values ('catalog', 'catalog', false)
on conflict (id) do nothing;

drop policy if exists "Authenticated read catalog storage" on storage.objects;
create policy "Authenticated read catalog storage"
  on storage.objects for select
  to authenticated
  using (bucket_id = 'catalog');

drop policy if exists "Authenticated insert catalog storage" on storage.objects;
create policy "Authenticated insert catalog storage"
  on storage.objects for insert
  to authenticated
  with check (bucket_id = 'catalog');

drop policy if exists "Authenticated update catalog storage" on storage.objects;
create policy "Authenticated update catalog storage"
  on storage.objects for update
  to authenticated
  using (bucket_id = 'catalog')
  with check (bucket_id = 'catalog');
