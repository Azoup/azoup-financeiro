-- Marcador local: cliente Azoup veio do sistema antigo (Asaas/legado).
-- Persistido no SistemaJessica (não no banco Azoup Admin).

create table if not exists public.azoup_cliente_marcadores (
  azoup_cliente_id text primary key,
  sistema_antigo boolean not null default false,
  updated_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now()
);

comment on table public.azoup_cliente_marcadores is
  'Flags operacionais dos clientes Azoup (ex.: sistema antigo).';
comment on column public.azoup_cliente_marcadores.sistema_antigo is
  'True = cliente migrado / proveniente do sistema antigo.';

alter table public.azoup_cliente_marcadores enable row level security;

drop policy if exists "azoup_marcadores_select_authenticated" on public.azoup_cliente_marcadores;
create policy "azoup_marcadores_select_authenticated"
  on public.azoup_cliente_marcadores for select
  to authenticated
  using (true);

drop policy if exists "azoup_marcadores_insert_authenticated" on public.azoup_cliente_marcadores;
create policy "azoup_marcadores_insert_authenticated"
  on public.azoup_cliente_marcadores for insert
  to authenticated
  with check (true);

drop policy if exists "azoup_marcadores_update_authenticated" on public.azoup_cliente_marcadores;
create policy "azoup_marcadores_update_authenticated"
  on public.azoup_cliente_marcadores for update
  to authenticated
  using (true)
  with check (true);

drop policy if exists "azoup_marcadores_delete_authenticated" on public.azoup_cliente_marcadores;
create policy "azoup_marcadores_delete_authenticated"
  on public.azoup_cliente_marcadores for delete
  to authenticated
  using (true);
