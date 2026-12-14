import { supabase } from '@/lib/supabase';
import { garantirCarnePagoDaParcela, gerarBoletosParaVendaCriada } from '@/services/boletoParcelaService';
import type {
  NovaVendaInput,
  PagamentoParcelaRow,
  PagamentoVenda,
  ParcelaVenda,
  ParcelaVendaStatus,
  RegistrarPagamentoInput,
  Venda,
  VendaDetail,
  VendaFinanceiroStats,
  VendaListFilters,
  VendaListRow,
  VendaStatus,
} from '@/types/vendas';
import { formatDateTimeBRFromISO, toISODate } from '@/utils/date';
import { mapClienteJoinEmbed, isClienteCancelado } from '@/utils/clientesDbMapping';
import { serializeVendaDescricaoItens } from '@/utils/vendasDescricao';
import { centavosParaReais, reaisParaCentavos } from '@/utils/vendasParcelas';

export const VENDAS_PAGE_SIZE = 15;

export type ClienteVendaOption = {
  id: string;
  nome_cliente: string;
  nome_empresa: string | null;
};

export async function searchClientesVenda(
  userId: string,
  q: string,
  limit = 40,
): Promise<ClienteVendaOption[]> {
  let query = supabase
    .from('clientes')
    .select('id, nome_fantasia, nome, cancelado, ativo, data_cancelamento')
    .order('nome_fantasia', { ascending: true })
    .limit(limit);
  const t = q.trim();
  if (t) {
    const esc = t.replace(/%/g, '\\%').replace(/,/g, '');
    query = query.or(`nome_fantasia.ilike.%${esc}%,nome.ilike.%${esc}%`);
  }
  const { data, error } = await query;
  if (error) throw new Error(error.message);
  return (
    (data ?? []) as {
      id: string | number;
      nome_fantasia?: string | null;
      nome?: string | null;
      cancelado?: boolean | null;
      ativo?: string | null;
      data_cancelamento?: string | null;
    }[]
  )
    .filter((c) => !isClienteCancelado(c))
    .map((c) => {
      const join = mapClienteJoinEmbed(c);
      return {
        id: String(c.id),
        nome_cliente: join?.nome_cliente ?? '',
        nome_empresa: join?.nome_empresa ?? null,
      };
    });
}

function assertSomaParcelas(total: number, parcelas: NovaVendaInput['parcelas']) {
  const sum = parcelas.reduce((s, p) => s + reaisParaCentavos(p.valor), 0);
  const tot = reaisParaCentavos(total);
  if (sum !== tot) {
    throw new Error('A soma das parcelas deve ser igual ao valor total da venda.');
  }
}

export async function createVendaWithParcelas(
  userId: string,
  input: NovaVendaInput,
): Promise<{ id: string; avisoBoleto?: string; avisoEmail?: string }> {
  assertSomaParcelas(input.valor_total, input.parcelas);
  if (!input.parcelas.length) throw new Error('Inclua ao menos uma parcela.');

  const { descricao, itens_descricao } = serializeVendaDescricaoItens(input.descricao_itens);

  const gerarBoleto = input.gerar_boleto !== false;

  const baseVenda = {
    user_id: userId,
    cliente_id: input.cliente_id,
    descricao,
    itens_descricao,
    valor_total: input.valor_total,
    status: 'pendente' as VendaStatus,
  };

  let { data: vendaRow, error: e1 } = await supabase
    .from('vendas')
    .insert({ ...baseVenda, gerar_boleto: gerarBoleto })
    .select('id')
    .single();

  // Migration 058 ainda não rodada: grava sem a coluna (flag fica no log).
  if (e1 && /gerar_boleto/i.test(e1.message)) {
    ({ data: vendaRow, error: e1 } = await supabase
      .from('vendas')
      .insert(baseVenda)
      .select('id')
      .single());
  }

  if (e1 || !vendaRow) {
    throw new Error(e1?.message ?? 'Não foi possível criar a venda.');
  }
  const vendaId = vendaRow.id as string;

  const parcelasInsert = input.parcelas.map((p) => ({
    venda_id: vendaId,
    grupo_index: p.grupo_index,
    numero_parcela: p.numero_parcela,
    valor: p.valor,
    valor_pago: 0,
    data_vencimento: p.data_vencimento,
    status: 'pendente' as ParcelaVendaStatus,
    forma_pagamento_id: p.forma_pagamento_id,
  }));

  const { error: e2 } = await supabase.from('parcelas_venda').insert(parcelasInsert);
  if (e2) {
    await supabase.from('vendas').delete().eq('id', vendaId).eq('user_id', userId);
    throw new Error(e2.message);
  }

  let avisoBoleto: string | undefined;
  let avisoEmail: string | undefined;
  if (gerarBoleto) {
    try {
      const boletoRes = await gerarBoletosParaVendaCriada(userId, vendaId, {
        descricao,
        banco: input.banco_cobranca ?? null,
      });
      avisoEmail = boletoRes.avisoEmail;
      avisoBoleto = boletoRes.avisoBoleto;
      if (avisoBoleto) {
        await supabase.from('vendas_financeiro_log').insert({
          venda_id: vendaId,
          user_id: userId,
          tipo: 'aviso_boleto',
          detalhe: { mensagem: avisoBoleto },
        });
      }
    } catch (eb) {
      avisoBoleto = (eb as Error).message ?? 'Não foi possível gerar os carnês em A receber.';
      await supabase.from('vendas_financeiro_log').insert({
        venda_id: vendaId,
        user_id: userId,
        tipo: 'aviso_boleto',
        detalhe: { mensagem: avisoBoleto },
      });
    }
  }

  await supabase.from('vendas_financeiro_log').insert({
    venda_id: vendaId,
    user_id: userId,
    tipo: 'venda_criada',
    detalhe: {
      parcelas: input.parcelas.length,
      boletos_parcelas: gerarBoleto ? input.parcelas.length : 0,
      gerar_boleto: gerarBoleto,
      banco_cobranca: gerarBoleto ? input.banco_cobranca ?? null : null,
    },
  });

  return {
    id: vendaId,
    ...(avisoBoleto ? { avisoBoleto } : {}),
    ...(avisoEmail ? { avisoEmail } : {}),
  };
}

function intersectVendaIdSets(sets: string[][]): string[] {
  if (sets.length === 0) return [];
  if (sets.length === 1) return sets[0];
  return sets.slice(1).reduce((acc, s) => {
    const set = new Set(s);
    return acc.filter((id) => set.has(id));
  }, sets[0]);
}

export async function fetchVendasPage(params: {
  userId: string;
  filters: VendaListFilters;
  page: number;
}): Promise<{ rows: VendaListRow[]; hasMore: boolean }> {
  const from = params.page * VENDAS_PAGE_SIZE;
  const to = from + VENDAS_PAGE_SIZE - 1;

  const f = params.filters;
  const idConstraintSets: string[][] = [];

  let clienteIdsEmpresa: string[] | null = null;
  if (f.empresaId) {
    const { data: cliEmp, error: eEmp } = await supabase
      .from('clientes')
      .select('id')
      .eq('emitente_nf_id', f.empresaId);
    if (eEmp) throw new Error(eEmp.message);
    clienteIdsEmpresa = [...new Set(((cliEmp ?? []) as { id: string }[]).map((c) => c.id))];
    if (clienteIdsEmpresa.length === 0) return { rows: [], hasMore: false };
  }

  if (f.formaPagamentoId !== 'todos') {
    const { data: parcRows, error: ep } = await supabase
      .from('parcelas_venda')
      .select('venda_id')
      .eq('forma_pagamento_id', f.formaPagamentoId);
    if (ep) throw new Error(ep.message);
    const set = new Set((parcRows as { venda_id: string }[] | null)?.map((r) => r.venda_id) ?? []);
    const ids = [...set];
    if (ids.length === 0) {
      return { rows: [], hasMore: false };
    }
    idConstraintSets.push(ids);
  }

  if (f.vencimentoDe || f.vencimentoAte) {
    let pq = supabase.from('parcelas_venda').select('venda_id');
    if (f.vencimentoDe) {
      pq = pq.gte('data_vencimento', f.vencimentoDe);
    }
    if (f.vencimentoAte) {
      pq = pq.lte('data_vencimento', f.vencimentoAte);
    }
    const { data: venRows, error: ev } = await pq;
    if (ev) throw new Error(ev.message);
    const set = new Set((venRows as { venda_id: string }[] | null)?.map((r) => r.venda_id) ?? []);
    const ids = [...set];
    if (ids.length === 0) {
      return { rows: [], hasMore: false };
    }
    idConstraintSets.push(ids);
  }

  if (f.pagamentoDe || f.pagamentoAte) {
    let payQ = supabase.from('pagamentos_venda').select('venda_id');
    if (f.pagamentoDe) {
      payQ = payQ.gte('data_pagamento', f.pagamentoDe);
    }
    if (f.pagamentoAte) {
      payQ = payQ.lte('data_pagamento', f.pagamentoAte);
    }
    const { data: payRows, error: epay } = await payQ;
    if (epay) throw new Error(epay.message);
    const set = new Set((payRows as { venda_id: string }[] | null)?.map((r) => r.venda_id) ?? []);
    const ids = [...set];
    if (ids.length === 0) {
      return { rows: [], hasMore: false };
    }
    idConstraintSets.push(ids);
  }

  let vendaIdsFilter: string[] | null = null;
  if (idConstraintSets.length > 0) {
    vendaIdsFilter = intersectVendaIdSets(idConstraintSets);
    if (vendaIdsFilter.length === 0) {
      return { rows: [], hasMore: false };
    }
  }

  let q = supabase
    .from('vendas')
    .select('*')
    .eq('user_id', params.userId)
    .order('created_at', { ascending: false })
    .range(from, to);

  if (vendaIdsFilter) {
    q = q.in('id', vendaIdsFilter);
  }

  if (f.status !== 'todos') {
    q = q.eq('status', f.status);
  }
  if (f.clienteId !== 'todos') {
    q = q.eq('cliente_id', f.clienteId);
  } else if (clienteIdsEmpresa) {
    q = q.in('cliente_id', clienteIdsEmpresa);
  }
  if (f.dataDe) {
    q = q.gte('created_at', `${f.dataDe}T00:00:00`);
  }
  if (f.dataAte) {
    q = q.lte('created_at', `${f.dataAte}T23:59:59`);
  }
  const term = f.search.trim().replace(/[%_,()]/g, '');
  if (term) {
    const esc = term.replace(/%/g, '\\%').replace(/,/g, '');
    q = q.ilike('descricao', `%${esc}%`);
  }

  const { data, error } = await q;
  if (error) throw new Error(error.message);

  const baseRows = (data ?? []) as Venda[];

  const clienteIds = [...new Set(baseRows.map((r) => String(r.cliente_id ?? '')).filter(Boolean))];
  const clienteMap = new Map<string, { nome_cliente: string; nome_empresa: string | null }>();
  if (clienteIds.length) {
    const { data: cliRows, error: ec } = await supabase
      .from('clientes')
      .select('id, nome_fantasia, nome')
      .in('id', clienteIds);
    if (ec) throw new Error(ec.message);
    for (const c of (cliRows ?? []) as {
      id: string | number;
      nome_fantasia?: string | null;
      nome?: string | null;
    }[]) {
      const join = mapClienteJoinEmbed(c);
      if (join) clienteMap.set(String(c.id), join);
    }
  }

  const ids = baseRows.map((r) => r.id);
  const parcelasAgg = new Map<
    string,
    { qtd: number; pago: number; pendente: number; formaIds: Set<string> }
  >();
  if (ids.length) {
    const { data: parcs, error: ePar } = await supabase
      .from('parcelas_venda')
      .select('venda_id, valor, valor_pago, desconto, forma_pagamento_id')
      .in('venda_id', ids);
    if (!ePar && parcs) {
      for (const p of parcs as {
        venda_id: string;
        valor: number;
        valor_pago: number;
        desconto?: number;
        forma_pagamento_id: string;
      }[]) {
        const cur = parcelasAgg.get(p.venda_id) ?? {
          qtd: 0,
          pago: 0,
          pendente: 0,
          formaIds: new Set<string>(),
        };
        cur.qtd += 1;
        cur.pago += Number(p.valor_pago) || 0;
        cur.pendente += Math.max(
          0,
          (Number(p.valor) || 0) - (Number(p.valor_pago) || 0) - (Number(p.desconto) || 0),
        );
        cur.formaIds.add(p.forma_pagamento_id);
        parcelasAgg.set(p.venda_id, cur);
      }
    }
  }

  const rows: VendaListRow[] = baseRows.map((r) => {
    const c = clienteMap.get(String(r.cliente_id ?? ''));
    const agg = parcelasAgg.get(r.id);
    return {
      ...r,
      cliente: c ?? null,
      qtd_parcelas: agg?.qtd ?? 0,
      valor_pago_sum: agg?.pago ?? 0,
      valor_pendente: agg?.pendente ?? 0,
    };
  });

  const hasMore = baseRows.length === VENDAS_PAGE_SIZE;
  return { rows, hasMore };
}

export async function fetchVendasExportAll(params: {
  userId: string;
  filters: VendaListFilters;
}): Promise<VendaListRow[]> {
  const all: VendaListRow[] = [];
  let page = 0;
  let hasMore = true;
  while (hasMore && page < 100) {
    const { rows, hasMore: more } = await fetchVendasPage({ ...params, page });
    all.push(...rows);
    hasMore = more;
    page += 1;
  }
  return all;
}

export async function fetchVendaDetail(userId: string, vendaId: string): Promise<VendaDetail | null> {
  const { data: v, error: e1 } = await supabase
    .from('vendas')
    .select('*')
    .eq('id', vendaId)
    .eq('user_id', userId)
    .maybeSingle();
  if (e1) throw new Error(e1.message);
  if (!v) return null;

  const vr = v as Venda;

  const { data: cli, error: ec } = await supabase
    .from('clientes')
    .select('id, nome_fantasia, nome, emite_nf, emitente_nf_id')
    .eq('id', vr.cliente_id)
    .maybeSingle();
  if (ec) throw new Error(ec.message);
  if (!cli) throw new Error('Cliente não encontrado na venda.');
  const join = mapClienteJoinEmbed(cli as { nome_fantasia?: string | null; nome?: string | null });
  const cliente = {
    id: String((cli as { id: string | number }).id),
    nome_cliente: join?.nome_cliente ?? '',
    nome_empresa: join?.nome_empresa ?? null,
    emite_nf: Boolean((cli as { emite_nf?: boolean | null }).emite_nf),
    emitente_nf_id: (cli as { emitente_nf_id?: string | null }).emitente_nf_id ?? null,
  };

  const { data: parcelas, error: e2 } = await supabase
    .from('parcelas_venda')
    .select('*, formas_pagamento(nome)')
    .eq('venda_id', vendaId)
    .order('numero_parcela', { ascending: true });
  if (e2) throw new Error(e2.message);

  const { data: pagamentos, error: e3 } = await supabase
    .from('pagamentos_venda')
    .select('*')
    .eq('venda_id', vendaId)
    .order('created_at', { ascending: false });
  if (e3) throw new Error(e3.message);

  const payIds = (pagamentos as PagamentoVenda[] | null)?.map((p) => p.id) ?? [];
  let ppRows: PagamentoParcelaRow[] = [];
  if (payIds.length) {
    const { data: pp, error: e4 } = await supabase
      .from('pagamento_parcelas')
      .select('*')
      .in('pagamento_id', payIds);
    if (e4) throw new Error(e4.message);
    ppRows = (pp as PagamentoParcelaRow[] | null) ?? [];
  }

  const plist = (parcelas ?? []) as (ParcelaVenda & {
    formas_pagamento?: { nome: string } | { nome: string }[] | null;
  })[];
  const parcelasNorm: ParcelaVenda[] = plist.map((p) => {
    const fp = p.formas_pagamento;
    const nome = Array.isArray(fp) ? fp[0]?.nome : fp?.nome;
    return {
      ...p,
      forma_pagamento: nome ? { id: p.forma_pagamento_id, nome } : null,
      formas_pagamento: undefined,
    };
  });

  return {
    ...vr,
    cliente,
    parcelas: parcelasNorm,
    pagamentos: (pagamentos as PagamentoVenda[] | null) ?? [],
    pagamento_parcelas: ppRows,
  };
}

export async function fetchParcelaVendaById(parcelaId: string): Promise<ParcelaVenda | null> {
  const { data, error } = await supabase
    .from('parcelas_venda')
    .select('*')
    .eq('id', parcelaId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (data as ParcelaVenda | null) ?? null;
}

export async function fetchVendaParaNotaFiscal(
  userId: string,
  vendaId: string,
): Promise<{ id: string; cliente_id: string; valor_total: number; descricao: string } | null> {
  const { data, error } = await supabase
    .from('vendas')
    .select('id, cliente_id, valor_total, descricao')
    .eq('id', vendaId)
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;
  const row = data as { id: string; cliente_id: string; valor_total: number; descricao: string | null };
  return {
    id: row.id,
    cliente_id: row.cliente_id,
    valor_total: row.valor_total,
    descricao: row.descricao ?? '',
  };
}

function parcelaDescontoCent(p: { desconto?: number }) {
  return reaisParaCentavos(p.desconto ?? 0);
}

export function saldoParcelaAbertoCent(
  p: Pick<ParcelaVenda, 'valor' | 'valor_pago' | 'desconto'>,
): number {
  return Math.max(
    0,
    reaisParaCentavos(p.valor) - reaisParaCentavos(p.valor_pago) - parcelaDescontoCent(p),
  );
}

function nextParcelaDbStatus(
  valor: number,
  valorPago: number,
  desconto = 0,
): ParcelaVendaStatus {
  const vc = reaisParaCentavos(valor);
  const pc = reaisParaCentavos(valorPago) + reaisParaCentavos(desconto);
  if (pc <= 0) return 'pendente';
  if (pc >= vc) return 'pago';
  return 'parcial';
}

async function atualizarStatusVenda(vendaId: string, userId: string) {
  const { data: ps, error } = await supabase
    .from('parcelas_venda')
    .select('valor, valor_pago, desconto, status')
    .eq('venda_id', vendaId);
  if (error) return;
  const rows = (ps ?? []) as {
    valor: number;
    valor_pago: number;
    desconto?: number;
    status: string;
  }[];
  if (!rows.length) return;
  const allPaid = rows.every(
    (r) => r.status === 'cancelado' || saldoParcelaAbertoCent(r) <= 0,
  );
  const anyPaid = rows.some(
    (r) => reaisParaCentavos(r.valor_pago) > 0 || parcelaDescontoCent(r) > 0,
  );
  const allCancelled = rows.every((r) => r.status === 'cancelado');
  let status: VendaStatus = 'pendente';
  if (allCancelled) status = 'cancelada';
  else if (allPaid) status = 'quitada';
  else if (anyPaid) status = 'parcial';

  await supabase.from('vendas').update({ status }).eq('id', vendaId).eq('user_id', userId);
}

export async function registrarPagamentoVenda(
  userId: string,
  vendaId: string,
  input: RegistrarPagamentoInput,
): Promise<void> {
  const valorCent = reaisParaCentavos(input.valor_pago);
  const descCent = reaisParaCentavos(input.desconto ?? 0);
  const jurosCent = reaisParaCentavos(input.juros ?? 0);
  if (valorCent < 0 || descCent < 0 || jurosCent < 0) throw new Error('Valores inválidos.');
  if (valorCent <= 0 && descCent <= 0) throw new Error('Informe o valor pago e/ou o desconto.');

  const { data: parcelas, error: e0 } = await supabase
    .from('parcelas_venda')
    .select('*')
    .eq('venda_id', vendaId)
    .order('numero_parcela', { ascending: true });
  if (e0) throw new Error(e0.message);
  const plist = (parcelas as ParcelaVenda[] | null) ?? [];

  const abertas = plist.filter((p) => p.status !== 'cancelado' && saldoParcelaAbertoCent(p) > 0);

  const aloc: { parcela_id: string; centavos: number }[] = [];
  if (input.alocacao_manual?.length) {
    let sum = 0;
    for (const a of input.alocacao_manual) {
      const c = reaisParaCentavos(a.valor);
      if (c <= 0) continue;
      aloc.push({ parcela_id: a.parcela_id, centavos: c });
      sum += c;
    }
    if (valorCent > 0 && sum !== valorCent) {
      throw new Error('A soma da alocação manual deve ser igual ao valor pago.');
    }
    if (valorCent <= 0 && descCent > 0 && aloc.length === 0) {
      // Só desconto: aloca na parcela informada com valor 0 (só para identificar alvo).
      for (const a of input.alocacao_manual) {
        aloc.push({ parcela_id: a.parcela_id, centavos: 0 });
        break;
      }
    }
  } else {
    let rest = valorCent;
    for (const p of abertas) {
      if (rest <= 0) break;
      const open = saldoParcelaAbertoCent(p);
      if (open <= 0) continue;
      const apply = Math.min(open, rest);
      aloc.push({ parcela_id: p.id, centavos: apply });
      rest -= apply;
    }
    if (rest > 0) throw new Error('Valor excede o saldo em aberto das parcelas.');
    if (valorCent <= 0 && descCent > 0 && abertas[0]) {
      aloc.push({ parcela_id: abertas[0].id, centavos: 0 });
    }
  }

  if (!aloc.length) throw new Error('Nenhuma parcela para aplicar a baixa.');

  // Desconto/juros desta baixa vão para a primeira parcela da alocação (fluxo Contas a receber = 1 parcela).
  const descPorParcela = new Map<string, number>();
  const jurosPorParcela = new Map<string, number>();
  if (descCent > 0) {
    descPorParcela.set(aloc[0].parcela_id, descCent);
  }
  if (jurosCent > 0) {
    jurosPorParcela.set(aloc[0].parcela_id, jurosCent);
  }

  for (const a of aloc) {
    const p = plist.find((x) => x.id === a.parcela_id);
    if (!p) throw new Error('Parcela não encontrada na alocação.');
    const open = saldoParcelaAbertoCent(p);
    const d = descPorParcela.get(a.parcela_id) ?? 0;
    if (a.centavos + d > open) {
      throw new Error('Valor pago + desconto ultrapassa o saldo em aberto da parcela.');
    }
  }

  const bancoRec =
    input.banco_recebimento === 'c6' || input.banco_recebimento === 'sicoob'
      ? input.banco_recebimento
      : null;
  const bancoLabel = bancoRec === 'c6' ? 'C6 Bank' : bancoRec === 'sicoob' ? 'Sicoob' : null;
  const obsParts = [input.observacao.trim()].filter(Boolean);
  if (bancoLabel) obsParts.unshift(`Recebido no ${bancoLabel}`);
  if (descCent > 0) {
    obsParts.push(`Desconto na baixa: R$ ${(descCent / 100).toFixed(2).replace('.', ',')}`);
  }
  if (jurosCent > 0) {
    obsParts.push(`Juros na baixa: R$ ${(jurosCent / 100).toFixed(2).replace('.', ',')}`);
  }
  const obsFinal = obsParts.join(' · ') || null;

  let pagamentoId: string | null = null;
  if (valorCent > 0) {
    const basePay: Record<string, unknown> = {
      venda_id: vendaId,
      user_id: userId,
      data_pagamento: input.data_pagamento,
      valor_pago: input.valor_pago,
      observacao: obsFinal,
    };
    if (jurosCent > 0) basePay.juros = input.juros;
    let payIns: { id: string } | null = null;
    let e1: { message: string } | null = null;
    const withBanco = await supabase
      .from('pagamentos_venda')
      .insert({ ...basePay, banco_recebimento: bancoRec })
      .select('id')
      .single();
    if (
      withBanco.error &&
      /banco_recebimento|juros|column|schema cache/i.test(withBanco.error.message)
    ) {
      const slim = { ...basePay };
      delete slim.juros;
      if (/banco_recebimento/i.test(withBanco.error.message)) {
        const fallback = await supabase.from('pagamentos_venda').insert(slim).select('id').single();
        payIns = fallback.data as { id: string } | null;
        e1 = fallback.error;
      } else {
        const fallback = await supabase
          .from('pagamentos_venda')
          .insert({ ...slim, banco_recebimento: bancoRec })
          .select('id')
          .single();
        if (
          fallback.error &&
          /banco_recebimento|column|schema cache/i.test(fallback.error.message)
        ) {
          const fb2 = await supabase.from('pagamentos_venda').insert(slim).select('id').single();
          payIns = fb2.data as { id: string } | null;
          e1 = fb2.error;
        } else {
          payIns = fallback.data as { id: string } | null;
          e1 = fallback.error;
        }
      }
    } else {
      payIns = withBanco.data as { id: string } | null;
      e1 = withBanco.error;
    }
    if (e1 || !payIns) throw new Error(e1?.message ?? 'Erro ao registrar pagamento.');
    pagamentoId = payIns.id as string;

    const ppRows = aloc
      .filter((a) => a.centavos > 0)
      .map((a) => ({
        pagamento_id: pagamentoId!,
        parcela_id: a.parcela_id,
        valor_aplicado: centavosParaReais(a.centavos),
      }));
    if (ppRows.length) {
      const { error: e2 } = await supabase.from('pagamento_parcelas').insert(ppRows);
      if (e2) {
        await supabase.from('pagamentos_venda').delete().eq('id', pagamentoId);
        throw new Error(e2.message);
      }
    }
  }

  const touched = new Map<string, { payAdd: number; descAdd: number; jurosAdd: number }>();
  for (const a of aloc) {
    const cur = touched.get(a.parcela_id) ?? { payAdd: 0, descAdd: 0, jurosAdd: 0 };
    cur.payAdd += a.centavos;
    cur.descAdd += descPorParcela.get(a.parcela_id) ?? 0;
    cur.jurosAdd += jurosPorParcela.get(a.parcela_id) ?? 0;
    touched.set(a.parcela_id, cur);
  }

  for (const [parcelaId, delta] of touched) {
    const p = plist.find((x) => x.id === parcelaId);
    if (!p) continue;
    const novoPago = centavosParaReais(reaisParaCentavos(p.valor_pago) + delta.payAdd);
    const novoDesc = centavosParaReais(parcelaDescontoCent(p) + delta.descAdd);
    const novoJuros = centavosParaReais(reaisParaCentavos(p.juros ?? 0) + delta.jurosAdd);
    const st = nextParcelaDbStatus(p.valor, novoPago, novoDesc);
    const parcUpdate: Record<string, unknown> = {
      valor_pago: novoPago,
      desconto: novoDesc,
      status: st,
    };
    if (delta.jurosAdd > 0) parcUpdate.juros = novoJuros;
    let { error: eu } = await supabase
      .from('parcelas_venda')
      .update(parcUpdate)
      .eq('id', p.id)
      .eq('venda_id', vendaId);
    if (eu && delta.jurosAdd > 0 && /juros|column|schema cache/i.test(eu.message)) {
      delete parcUpdate.juros;
      ({ error: eu } = await supabase
        .from('parcelas_venda')
        .update(parcUpdate)
        .eq('id', p.id)
        .eq('venda_id', vendaId));
    }
    if (eu) throw new Error(eu.message);

    // Banco escolhido na baixa (PIX etc.) precisa refletir em Contas a receber (tipo_emissao),
    // senão continua aparecendo o banco do carnê antigo (ex.: C6) mesmo selecionando Sicoob.
    // Parcela quitada → carnê sempre "pago" + data (inclui baixado), senão some do relatório por data.
    const boletoPatch: Record<string, string> = {};
    if (bancoRec) boletoPatch.tipo_emissao = bancoRec;
    if (st === 'pago') {
      boletoPatch.status_registro = 'pago';
      boletoPatch.data_liquidacao_sicoob = input.data_pagamento;
    }
    if (Object.keys(boletoPatch).length) {
      const { error: eBol } = await supabase
        .from('boletos_parcela_venda')
        .update(boletoPatch)
        .eq('parcela_id', p.id)
        .eq('user_id', userId)
        .in('status_registro', ['registrado', 'pendente', 'informativo', 'erro', 'baixado', 'pago']);
      if (eBol) throw new Error(eBol.message);
    }
    if (st === 'pago') {
      const { data: vendaCab } = await supabase
        .from('vendas')
        .select('cliente_id, descricao')
        .eq('id', vendaId)
        .eq('user_id', userId)
        .maybeSingle();
      const clienteId = (vendaCab as { cliente_id?: string | null } | null)?.cliente_id;
      if (clienteId) {
        try {
          await garantirCarnePagoDaParcela(userId, {
            vendaId,
            parcelaId: p.id,
            clienteId,
            numeroParcela: p.numero_parcela,
            totalParcelas: plist.length,
            valor: p.valor,
            dataVencimento: p.data_vencimento,
            dataPagamento: input.data_pagamento,
            tipoEmissao: bancoRec ?? 'informativo',
            descricao: (vendaCab as { descricao?: string | null }).descricao ?? 'Venda',
          });
        } catch {
          /* a baixa da venda já foi gravada; o carnê não pode desfazer o recebimento */
        }
      }
    }
  }

  await atualizarStatusVenda(vendaId, userId);
  await supabase.from('vendas_financeiro_log').insert({
    venda_id: vendaId,
    user_id: userId,
    tipo: 'pagamento_registrado',
    detalhe: {
      pagamento_id: pagamentoId,
      valor: input.valor_pago,
      desconto: input.desconto ?? 0,
      juros: input.juros ?? 0,
      banco_recebimento: bancoRec,
      parcelas: aloc,
    },
  });
}

/**
 * Estorna o recebimento de uma parcela (volta para em aberto no sistema).
 * Remove alocações em pagamento_parcelas e ajusta/remove pagamentos_venda.
 */
export async function estornarPagamentoParcelaVenda(
  userId: string,
  parcelaId: string,
): Promise<void> {
  const { data: p, error: e0 } = await supabase
    .from('parcelas_venda')
    .select('*')
    .eq('id', parcelaId)
    .maybeSingle();
  if (e0 || !p) throw new Error(e0?.message ?? 'Parcela não encontrada.');
  const parc = p as ParcelaVenda;

  const { data: v, error: eV } = await supabase
    .from('vendas')
    .select('id')
    .eq('id', parc.venda_id)
    .eq('user_id', userId)
    .maybeSingle();
  if (eV || !v) throw new Error('Venda não encontrada ou sem permissão.');

  if (parc.status === 'cancelado') {
    throw new Error('Parcela cancelada — reative a cobrança antes, se for o caso.');
  }
  if (
    reaisParaCentavos(parc.valor_pago) <= 0 &&
    parcelaDescontoCent(parc) <= 0 &&
    parc.status !== 'pago'
  ) {
    throw new Error('Não há recebimento para estornar nesta parcela.');
  }

  const { data: alocs, error: eAloc } = await supabase
    .from('pagamento_parcelas')
    .select('id, pagamento_id, valor_aplicado')
    .eq('parcela_id', parcelaId);
  if (eAloc) throw new Error(eAloc.message);

  const porPagamento = new Map<string, number>();
  for (const a of (alocs ?? []) as { id: string; pagamento_id: string; valor_aplicado: number }[]) {
    porPagamento.set(
      a.pagamento_id,
      (porPagamento.get(a.pagamento_id) ?? 0) + reaisParaCentavos(a.valor_aplicado),
    );
  }

  if (alocs?.length) {
    const { error: eDelPp } = await supabase
      .from('pagamento_parcelas')
      .delete()
      .eq('parcela_id', parcelaId);
    if (eDelPp) throw new Error(eDelPp.message);
  }

  for (const [pagamentoId, centRemovidos] of porPagamento) {
    const { data: pay, error: ePay } = await supabase
      .from('pagamentos_venda')
      .select('id, valor_pago')
      .eq('id', pagamentoId)
      .maybeSingle();
    if (ePay || !pay) continue;
    const restoCent = Math.max(0, reaisParaCentavos(Number(pay.valor_pago)) - centRemovidos);
    if (restoCent <= 0) {
      await supabase.from('pagamentos_venda').delete().eq('id', pagamentoId);
    } else {
      await supabase
        .from('pagamentos_venda')
        .update({ valor_pago: centavosParaReais(restoCent) })
        .eq('id', pagamentoId);
    }
  }

  const hoje = toISODate(new Date());
  const stAberto: ParcelaVendaStatus =
    parc.data_vencimento < hoje ? 'atrasado' : 'pendente';

  let { error: eUp } = await supabase
    .from('parcelas_venda')
    .update({ valor_pago: 0, desconto: 0, juros: 0, status: stAberto })
    .eq('id', parcelaId)
    .eq('venda_id', parc.venda_id);
  if (eUp && /juros|column|schema cache/i.test(eUp.message)) {
    ({ error: eUp } = await supabase
      .from('parcelas_venda')
      .update({ valor_pago: 0, desconto: 0, status: stAberto })
      .eq('id', parcelaId)
      .eq('venda_id', parc.venda_id));
  }
  if (eUp) throw new Error(eUp.message);

  const { data: bols } = await supabase
    .from('boletos_parcela_venda')
    .select('id, linha_digitavel, pdf_url, nosso_numero_banco, c6_boleto_id, tipo_emissao, status_registro')
    .eq('parcela_id', parcelaId)
    .eq('user_id', userId);

  for (const bol of (bols ?? []) as {
    id: string;
    linha_digitavel: string | null;
    pdf_url: string | null;
    nosso_numero_banco: string | null;
    c6_boleto_id: string | null;
    tipo_emissao: string | null;
    status_registro: string;
  }[]) {
    if (bol.status_registro !== 'pago') continue;
    const registrado =
      Boolean(bol.linha_digitavel || bol.pdf_url || bol.nosso_numero_banco || bol.c6_boleto_id) &&
      (bol.tipo_emissao === 'sicoob' || bol.tipo_emissao === 'c6');
    await supabase
      .from('boletos_parcela_venda')
      .update({
        status_registro: registrado ? 'registrado' : 'pendente',
        data_liquidacao_sicoob: null,
      })
      .eq('id', bol.id)
      .eq('user_id', userId);

    await supabase.from('historico_boleto_sicoob').insert({
      boleto_id: bol.id,
      acao: 'ESTORNO_RECEBIMENTO',
      usuario_id: userId,
      detalhes:
        'Recebimento estornado no sistema. O boleto no banco não é alterado por esta ação (se já liquidou lá, trate no banco).',
      payload_resposta: null,
    });
  }

  await atualizarStatusVenda(parc.venda_id, userId);
  await supabase.from('vendas_financeiro_log').insert({
    venda_id: parc.venda_id,
    user_id: userId,
    tipo: 'pagamento_estornado',
    detalhe: { parcela_id: parcelaId },
  });
}

export function podeEstornarPagamentoParcelaVenda(
  p: Pick<ParcelaVenda, 'status' | 'valor_pago' | 'desconto'>,
): boolean {
  if (p.status === 'cancelado') return false;
  return (
    p.status === 'pago' ||
    reaisParaCentavos(p.valor_pago) > 0 ||
    reaisParaCentavos(p.desconto ?? 0) > 0
  );
}

export async function fetchVendaFinanceiroStats(
  userId: string,
  opts?: { empresaId?: string | null },
): Promise<VendaFinanceiroStats> {
  let clienteIds: string[] | null = null;
  if (opts?.empresaId) {
    const { data: cliEmp, error: eEmp } = await supabase
      .from('clientes')
      .select('id')
      .eq('emitente_nf_id', opts.empresaId);
    if (eEmp) throw new Error(eEmp.message);
    clienteIds = ((cliEmp ?? []) as { id: string }[]).map((c) => c.id);
    if (!clienteIds.length) {
      return {
        totalVendido: 0,
        totalRecebido: 0,
        totalPendente: 0,
        parcelasAtrasadas: 0,
        vendasAbertas: 0,
      };
    }
  }
  let q = supabase.from('vendas').select('id, valor_total, status, cliente_id').eq('user_id', userId).neq('status', 'cancelada');
  if (clienteIds) q = q.in('cliente_id', clienteIds);
  const { data: vendas, error: e1 } = await q;
  if (e1) throw new Error(e1.message);
  const vs = (vendas as Pick<Venda, 'id' | 'valor_total' | 'status'>[] | null) ?? [];
  const ids = vs.map((v) => v.id);
  let totalVendido = 0;
  let totalRecebido = 0;
  let totalPendente = 0;
  let parcelasAtrasadas = 0;
  const hoje = toISODate(new Date());

  for (const v of vs) {
    totalVendido += Number(v.valor_total) || 0;
  }

  if (ids.length) {
    const { data: parcs, error: e2 } = await supabase
      .from('parcelas_venda')
      .select('valor, valor_pago, desconto, juros, data_vencimento, status')
      .in('venda_id', ids);
    if (!e2 && parcs) {
      for (const p of parcs as {
        valor: number;
        valor_pago: number;
        desconto?: number;
        juros?: number;
        data_vencimento: string;
        status: string;
      }[]) {
        const openCent = saldoParcelaAbertoCent(p);
        totalRecebido += (Number(p.valor_pago) || 0) + (Number(p.juros) || 0);
        totalPendente += centavosParaReais(openCent);
        if (p.status !== 'cancelado' && p.status !== 'pago' && p.data_vencimento < hoje && openCent > 0) {
          parcelasAtrasadas += 1;
        }
      }
    }
  }

  const vendasAbertas = vs.filter((v) => v.status === 'pendente' || v.status === 'parcial').length;

  return {
    totalVendido,
    totalRecebido,
    totalPendente,
    parcelasAtrasadas,
    vendasAbertas,
  };
}

export async function cancelarVenda(userId: string, vendaId: string): Promise<void> {
  const { data: ps, error: ePs } = await supabase
    .from('parcelas_venda')
    .select('valor_pago')
    .eq('venda_id', vendaId);
  if (ePs) throw new Error(ePs.message);
  const any = (ps as { valor_pago: number }[] | null)?.some((p) => reaisParaCentavos(p.valor_pago) > 0);
  if (any) throw new Error('Não é possível cancelar venda com pagamentos registrados.');

  const { error: eParc } = await supabase
    .from('parcelas_venda')
    .update({ status: 'cancelado' })
    .eq('venda_id', vendaId);
  if (eParc) throw new Error(eParc.message);

  const { error: eVenda, count } = await supabase
    .from('vendas')
    .update({ status: 'cancelada' }, { count: 'exact' })
    .eq('id', vendaId)
    .eq('user_id', userId);
  if (eVenda) throw new Error(eVenda.message);
  if (!count) throw new Error('Venda não encontrada ou sem permissão para cancelar.');

  await supabase
    .from('boletos_parcela_venda')
    .update({ status_registro: 'baixado' })
    .eq('venda_id', vendaId)
    .eq('user_id', userId)
    .in('status_registro', ['registrado', 'pendente', 'informativo', 'erro']);

  const { error: eLog } = await supabase.from('vendas_financeiro_log').insert({
    venda_id: vendaId,
    user_id: userId,
    tipo: 'venda_cancelada',
    detalhe: {},
  });
  if (eLog) throw new Error(eLog.message);
}

/** Cancela uma parcela em aberto (boleto da venda) sem marcar como pago. Baixa no banco se registrado. */
export async function cancelarParcelaVenda(userId: string, parcelaId: string): Promise<void> {
  const { data: p, error: e0 } = await supabase
    .from('parcelas_venda')
    .select('id, venda_id, valor_pago, desconto, status')
    .eq('id', parcelaId)
    .maybeSingle();
  if (e0 || !p) throw new Error(e0?.message ?? 'Parcela não encontrada.');
  const parc = p as {
    id: string;
    venda_id: string;
    valor_pago: number;
    desconto?: number;
    status: string;
  };

  const { data: v, error: eV } = await supabase
    .from('vendas')
    .select('id')
    .eq('id', parc.venda_id)
    .eq('user_id', userId)
    .maybeSingle();
  if (eV || !v) throw new Error('Venda não encontrada ou sem permissão.');

  if (parc.status === 'cancelado') throw new Error('Parcela já está cancelada.');
  if (
    parc.status === 'pago' ||
    reaisParaCentavos(parc.valor_pago) > 0 ||
    reaisParaCentavos(parc.desconto ?? 0) > 0
  ) {
    throw new Error('Não é possível cancelar parcela com pagamento registrado.');
  }

  const { data: bols, error: eBol } = await supabase
    .from('boletos_parcela_venda')
    .select('id, status_registro, tipo_emissao, c6_boleto_id, nosso_numero_banco')
    .eq('parcela_id', parcelaId)
    .eq('user_id', userId);
  if (eBol) throw new Error(eBol.message);

  const paraBanco = ((bols ?? []) as {
    id: string;
    status_registro: string;
    c6_boleto_id: string | null;
    nosso_numero_banco: string | null;
  }[]).filter(
    (bol) =>
      bol.status_registro === 'registrado' ||
      Boolean(bol.c6_boleto_id) ||
      Boolean(bol.nosso_numero_banco),
  );

  if (paraBanco.length) {
    const { cancelarBoletosNoBanco } = await import('@/services/cancelarBoletoBancoService');
    const bancoRes = await cancelarBoletosNoBanco(paraBanco.map((x) => x.id));
    if (bancoRes.erros.length) {
      throw new Error(
        `Não foi possível cancelar no banco. O sistema não foi alterado.\n${bancoRes.erros.join('\n')}`,
      );
    }
  }

  const { error: e1 } = await supabase
    .from('parcelas_venda')
    .update({ status: 'cancelado' })
    .eq('id', parcelaId);
  if (e1) throw new Error(e1.message);

  await supabase
    .from('boletos_parcela_venda')
    .update({ status_registro: 'baixado' })
    .eq('parcela_id', parcelaId)
    .eq('user_id', userId)
    .in('status_registro', ['registrado', 'pendente', 'informativo', 'erro']);

  await atualizarStatusVenda(parc.venda_id, userId);

  if (bols?.length) {
    await supabase.from('historico_boleto_sicoob').insert(
      (bols as { id: string }[]).map((bol) => ({
        boleto_id: bol.id,
        acao: 'CANCELAMENTO_MANUAL',
        usuario_id: userId,
        detalhes: paraBanco.length
          ? 'Parcela cancelada no sistema após baixa/cancelamento no banco.'
          : 'Parcela/boleto cancelado no sistema (sem registro bancário).',
        payload_resposta: null,
      })),
    );
  }
}

/** Reabre parcela cancelada só no sistema (não altera o banco). */
export async function reativarParcelaVenda(userId: string, parcelaId: string): Promise<void> {
  const { data: p, error: e0 } = await supabase
    .from('parcelas_venda')
    .select('id, venda_id, valor_pago, desconto, status')
    .eq('id', parcelaId)
    .maybeSingle();
  if (e0 || !p) throw new Error(e0?.message ?? 'Parcela não encontrada.');
  const parc = p as {
    id: string;
    venda_id: string;
    valor_pago: number;
    desconto?: number;
    status: string;
  };

  const { data: v, error: eV } = await supabase
    .from('vendas')
    .select('id')
    .eq('id', parc.venda_id)
    .eq('user_id', userId)
    .maybeSingle();
  if (eV || !v) throw new Error('Venda não encontrada ou sem permissão.');

  if (parc.status !== 'cancelado') throw new Error('Parcela não está cancelada.');
  if (reaisParaCentavos(parc.valor_pago) > 0 || reaisParaCentavos(parc.desconto ?? 0) > 0) {
    throw new Error('Parcela tem pagamento — não reative por este fluxo.');
  }

  const { error: e1 } = await supabase
    .from('parcelas_venda')
    .update({ status: 'pendente' })
    .eq('id', parcelaId);
  if (e1) throw new Error(e1.message);

  const { data: bols } = await supabase
    .from('boletos_parcela_venda')
    .select('id, linha_digitavel, pdf_url, nosso_numero_banco, c6_boleto_id, tipo_emissao')
    .eq('parcela_id', parcelaId)
    .eq('user_id', userId);

  for (const bol of (bols ?? []) as {
    id: string;
    linha_digitavel: string | null;
    pdf_url: string | null;
    nosso_numero_banco: string | null;
    c6_boleto_id: string | null;
    tipo_emissao: string | null;
  }[]) {
    const registrado =
      Boolean(bol.linha_digitavel || bol.pdf_url || bol.nosso_numero_banco || bol.c6_boleto_id) &&
      (bol.tipo_emissao === 'sicoob' || bol.tipo_emissao === 'c6');
    await supabase
      .from('boletos_parcela_venda')
      .update({ status_registro: registrado ? 'registrado' : 'pendente' })
      .eq('id', bol.id)
      .eq('user_id', userId);

    await supabase.from('historico_boleto_sicoob').insert({
      boleto_id: bol.id,
      acao: 'REATIVACAO_MANUAL',
      usuario_id: userId,
      detalhes: 'Parcela reaberta no sistema (boleto permanece ativo no banco se não foi baixado lá).',
      payload_resposta: null,
    });
  }

  await atualizarStatusVenda(parc.venda_id, userId);
}

export function parcelaStatusVisual(p: ParcelaVenda): ParcelaVendaStatus {
  if (p.status === 'cancelado' || p.status === 'pago') return p.status;
  if (saldoParcelaAbertoCent(p) <= 0) return 'pago';
  const hoje = toISODate(new Date());
  if (p.data_vencimento < hoje && saldoParcelaAbertoCent(p) > 0) {
    return 'atrasado';
  }
  return p.status;
}

export async function fetchVendasFinanceiroLog(vendaId: string): Promise<
  { id: string; tipo: string; detalhe: unknown; created_at: string }[]
> {
  const { data, error } = await supabase
    .from('vendas_financeiro_log')
    .select('id, tipo, detalhe, created_at')
    .eq('venda_id', vendaId)
    .order('created_at', { ascending: false });
  if (error) throw new Error(error.message);
  return (data as { id: string; tipo: string; detalhe: unknown; created_at: string }[]) ?? [];
}
