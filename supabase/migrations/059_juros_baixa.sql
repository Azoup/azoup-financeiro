-- Juros cobrados na baixa manual (PIX etc.) — somam ao valor recebido, sem abater o título.
-- Rode no Supabase → SQL Editor → Run.

alter table public.mensalidades
  add column if not exists juros numeric(14, 2) not null default 0;

alter table public.parcelas_venda
  add column if not exists juros numeric(14, 2) not null default 0;

alter table public.pagamentos_mensalidades
  add column if not exists juros numeric(14, 2) not null default 0;

alter table public.pagamentos_venda
  add column if not exists juros numeric(14, 2) not null default 0;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'mensalidades_juros_nonneg'
  ) then
    alter table public.mensalidades
      add constraint mensalidades_juros_nonneg check (juros >= 0);
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'parcelas_venda_juros_nonneg'
  ) then
    alter table public.parcelas_venda
      add constraint parcelas_venda_juros_nonneg check (juros >= 0);
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'pagamentos_mensalidades_juros_nonneg'
  ) then
    alter table public.pagamentos_mensalidades
      add constraint pagamentos_mensalidades_juros_nonneg check (juros >= 0);
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'pagamentos_venda_juros_nonneg'
  ) then
    alter table public.pagamentos_venda
      add constraint pagamentos_venda_juros_nonneg check (juros >= 0);
  end if;
end $$;

comment on column public.mensalidades.juros is
  'Juros/multa recebidos na baixa (além do valor do título). Não abate o saldo.';
comment on column public.parcelas_venda.juros is
  'Juros/multa recebidos na baixa (além do valor da parcela). Não abate o saldo.';
comment on column public.pagamentos_mensalidades.juros is
  'Juros cobrados neste recebimento.';
comment on column public.pagamentos_venda.juros is
  'Juros cobrados neste recebimento.';
