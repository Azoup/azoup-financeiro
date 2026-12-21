-- Empresa usada para faturar cada cliente Azoup Web.
-- Persistido no SistemaJessica (não no banco Azoup Admin).
-- Rode no Supabase → SQL Editor → Run.

alter table public.azoup_cliente_marcadores
  add column if not exists emitente_nf_id uuid references public.nfse_emitente (id) on delete set null;

comment on column public.azoup_cliente_marcadores.emitente_nf_id is
  'Emitente NFS-e / empresa com a qual o cliente Azoup é faturado.';

create index if not exists idx_azoup_marcadores_emitente
  on public.azoup_cliente_marcadores (emitente_nf_id);
