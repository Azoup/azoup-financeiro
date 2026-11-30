import { supabase } from '@/lib/supabase';
import { sincronizarEnderecoPagadorBoletos } from '@/services/boletoParcelaService';
import { removeClientePdf, uploadClientePdf } from '@/services/clientePdfStorage';
import { fetchAddressByCep } from '@/services/viacep';
import type {
  Cliente,
  ClienteFormValues,
  ClienteListItem,
  ContatoCliente,
  ContatoClienteInput,
  SortField,
  SortOrder,
} from '@/types/models';
import { getSegmentoNomePorCodigo } from '@/services/segmentoClienteService';
import { parseBRLMasked } from '@/utils/currency';
import { clienteEstaCongelado, clienteProntoParaGerarMensalidade, isoRangeMesCalendario, toISODate } from '@/utils/date';
import {
  CLIENTE_DETAIL_SELECT,
  CLIENTE_LIST_SELECT,
  isClienteCancelado,
  mapClienteFormToDbRow,
  mapDbRowToCliente,
  mapDbRowToClienteListItem,
  SORT_FIELD_DB,
  type ClienteDbRow,
} from '@/utils/clientesDbMapping';

export const PAGE_SIZE = 100;

function textoCidadeNorm(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

/** Se o CEP existir no ViaCEP e a cidade/UF do formulário divergirem, usa a do CEP. */
async function alinharCidadeComCep(values: ClienteFormValues): Promise<ClienteFormValues> {
  const cepDigits = values.cep.replace(/\D/g, '');
  if (cepDigits.length !== 8) return values;
  const r = await fetchAddressByCep(cepDigits);
  if (!r.ok || !r.localidade) return values;
  const cidadeAtual = values.cidade.trim();
  const ufAtual = values.uf.trim().toUpperCase().slice(0, 2);
  const cidadeDivergente =
    Boolean(cidadeAtual) && textoCidadeNorm(cidadeAtual) !== textoCidadeNorm(r.localidade);
  const cidadeVazia = !cidadeAtual;
  const ufDivergente = Boolean(r.uf) && Boolean(ufAtual) && ufAtual !== r.uf;
  const ufVazia = !ufAtual;
  if (!cidadeDivergente && !cidadeVazia && !ufDivergente && !ufVazia) return values;
  return {
    ...values,
    cidade: r.localidade,
    uf: r.uf || values.uf,
  };
}

export type ClienteSituacaoFiltro = 'todos' | 'ativos' | 'cancelados' | 'paralisados';

export type ClientesListQuery = {
  search: string;
  sortField: SortField;
  sortOrder: SortOrder;
  situacao?: ClienteSituacaoFiltro;
  emitenteNfId?: string | null;
};

function applyClientesListFilters<T extends { eq: Function; or: Function; not: Function; gte: Function }>(
  q: T,
  params: ClientesListQuery,
): T {
  const situacao = params.situacao ?? 'todos';
  let next = q;
  const hoje = toISODate(new Date());
  if (situacao === 'ativos') {
    next = next.eq('cancelado', false) as T;
  } else if (situacao === 'cancelados') {
    next = next.eq('cancelado', true) as T;
  } else if (situacao === 'paralisados') {
    // Paralisados ativos: cancelado=false e congelado_ate >= hoje (ainda no período).
    next = next.eq('cancelado', false).not('congelado_ate', 'is', null).gte('congelado_ate', hoje) as T;
  }

  if (params.emitenteNfId) {
    next = next.eq('emitente_nf_id', params.emitenteNfId) as T;
  }

  const term = params.search.trim().replace(/[%_,()]/g, '');
  if (term) {
    const esc = term.replace(/%/g, '\\%').replace(/,/g, '');
    next = next.or(
      `nome_fantasia.ilike.%${esc}%,nome.ilike.%${esc}%,documento.ilike.%${esc}%,cnpj.ilike.%${esc}%,cep.ilike.%${esc}%,cidade.ilike.%${esc}%,segmento_cliente_codigo.ilike.%${esc}%,tipo_cliente.ilike.%${esc}%`,
    ) as T;
  }
  return next;
}

function mapClienteDbError(message: string, code?: string): string {
  if (/emitente_nf_id/i.test(message) && /does not exist|column|schema cache/i.test(message)) {
    return 'Falta a coluna de empresa do cliente. Rode supabase/migrations/048_cliente_emitente_nf.sql no SQL Editor do Supabase.';
  }
  if (/proxima_geracao_mes|congelado_ate|notificacoes/i.test(message) || (/column|schema cache|relation/i.test(message) && /proxima|congelado|notificac/i.test(message))) {
    return 'Falta migration. Rode 042_cliente_proxima_geracao.sql, 043_cliente_congelado.sql e 044_notificacoes.sql no SQL Editor.';
  }
  if (code === '23505' || message.includes('duplicate') || message.includes('unique')) {
    if (message.includes('cnpj') || message.includes('ux_clientes_user_cnpj')) {
      return 'Este CNPJ já está cadastrado para outro cliente.';
    }
    return 'Este número de documento já está em uso. Escolha outro.';
  }
  return message;
}

async function resolveDocumento(
  userId: string,
  raw: string,
  opts: { mode: 'create' } | { mode: 'update'; previousDocumento: string },
): Promise<string> {
  const trimmed = raw.trim();
  if (trimmed) return trimmed;
  if (opts.mode === 'update' && opts.previousDocumento.trim()) {
    return opts.previousDocumento.trim();
  }
  const { data, error } = await supabase.rpc('alloc_zpf_documento', { p_user_id: userId });
  if (error) throw new Error(error.message);
  if (typeof data !== 'string' || !data) {
    throw new Error('Não foi possível gerar o documento automático (ZPF). Rode a migration 006 no Supabase.');
  }
  return data;
}


function mapContatoCount(row: unknown): number {
  const r = row as { contatos_cliente?: { count?: number }[] };
  const arr = r.contatos_cliente;
  if (Array.isArray(arr) && arr[0] && typeof arr[0].count === 'number') {
    return arr[0].count;
  }
  return 0;
}

async function fetchUltimaJustificativaCancelamentoCliente(clienteId: string): Promise<string | null> {
  const { data, error } = await supabase
    .from('justificativas_cancelamento_cliente')
    .select('texto')
    .eq('cliente_id', clienteId)
    .order('created_at', { ascending: false })
    .limit(1);
  if (error) return null;
  const first = (data as { texto: string }[] | null)?.[0];
  const t = first?.texto?.trim();
  return t || null;
}

/** Última justificativa por cliente (para listagem de cancelados). */
async function fetchUltimasJustificativasCancelamentoClientes(
  clienteIds: string[],
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const ids = [...new Set(clienteIds.filter(Boolean))];
  if (!ids.length) return map;

  const { data, error } = await supabase
    .from('justificativas_cancelamento_cliente')
    .select('cliente_id, texto, created_at')
    .in('cliente_id', ids)
    .order('created_at', { ascending: false });
  if (error) return map;

  for (const row of (data ?? []) as {
    cliente_id: string;
    texto: string;
    created_at: string;
  }[]) {
    if (map.has(row.cliente_id)) continue;
    const t = row.texto?.trim();
    if (t) map.set(row.cliente_id, t);
  }
  return map;
}

async function insertJustificativaCancelamentoCliente(
  userId: string,
  clienteId: string,
  texto: string,
): Promise<void> {
  const t = texto.trim();
  if (!t) throw new Error('Justificativa do cancelamento é obrigatória.');
  const { error } = await supabase.from('justificativas_cancelamento_cliente').insert({
    cliente_id: clienteId,
    user_id: userId,
    texto: t,
  });
  if (error) throw new Error(error.message);
}

function enrichClienteSegmento<T extends { segmento_cliente_codigo?: string }>(
  row: T,
  nomePorCodigo: Map<string, string>,
): T & { segmento_cliente?: { codigo: string; nome: string } } {
  const codigo = row.segmento_cliente_codigo?.trim();
  if (!codigo) return { ...row, segmento_cliente: undefined };
  const nome = nomePorCodigo.get(codigo) ?? codigo;
  return { ...row, segmento_cliente: { codigo, nome } };
}

const LIST_SELECT = `${CLIENTE_LIST_SELECT}, contatos_cliente(count)`;
const DETAIL_SELECT = CLIENTE_DETAIL_SELECT;

export async function fetchClientsPage(params: ClientesListQuery & {
  userId: string;
  page: number;
}): Promise<{ items: ClienteListItem[]; totalCount: number; hasMore: boolean }> {
  const from = params.page * PAGE_SIZE;
  const to = from + PAGE_SIZE - 1;

  let q = supabase
    .from('clientes')
    .select(LIST_SELECT, { count: 'exact' })
    .order(SORT_FIELD_DB[params.sortField], { ascending: params.sortOrder === 'asc' })
    .range(from, to);

  q = applyClientesListFilters(q, params);

  const { data, error, count } = await q;
  if (error) throw new Error(error.message);

  const rows = (data ?? []) as (ClienteDbRow & {
    contatos_cliente?: { count: number }[];
  })[];

  const nomeMap = await getSegmentoNomePorCodigo();
  const canceladosIds = rows.filter((r) => isClienteCancelado(r)).map((r) => r.id);
  const justifMap = await fetchUltimasJustificativasCancelamentoClientes(canceladosIds);

  const items: ClienteListItem[] = rows.map((row) => {
    const base = enrichClienteSegmento(mapDbRowToClienteListItem(row), nomeMap);
    return {
      ...base,
      contatos_count: mapContatoCount(row),
      ultima_justificativa_cancelamento: justifMap.get(row.id) ?? null,
    };
  });

  const totalCount = count ?? 0;
  const hasMore = from + items.length < totalCount;
  return { items, totalCount, hasMore };
}

/** Carrega todas as páginas para exportação (limite de segurança: 200 páginas × 100). */
export async function fetchClientsExportAll(params: {
  userId: string;
  search: string;
  sortField: SortField;
  sortOrder: SortOrder;
  situacao?: ClienteSituacaoFiltro;
  emitenteNfId?: string | null;
}): Promise<ClienteListItem[]> {
  const all: ClienteListItem[] = [];
  let page = 0;
  let hasMore = true;
  while (hasMore && page < 200) {
    const { items, hasMore: more } = await fetchClientsPage({ ...params, page });
    all.push(...items);
    hasMore = more;
    page += 1;
  }
  return all;
}

export async function fetchClienteDetail(
  userId: string,
  id: string,
): Promise<(Cliente & { contatos_cliente: ContatoCliente[] }) | null> {
  const { data, error } = await supabase
    .from('clientes')
    .select(DETAIL_SELECT)
    .eq('id', id)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!data) return null;

  const row = data as ClienteDbRow & { contatos_cliente: ContatoCliente[] | null };
  const contatos = [...(row.contatos_cliente ?? [])].sort((a, b) =>
    a.created_at.localeCompare(b.created_at),
  );
  const nomeMap = await getSegmentoNomePorCodigo();
  const base = enrichClienteSegmento(mapDbRowToCliente(row), nomeMap);
  const ultima_justificativa_cancelamento = await fetchUltimaJustificativaCancelamentoCliente(id);
  return { ...base, contatos_cliente: contatos, ultima_justificativa_cancelamento };
}

export async function createCliente(
  userId: string,
  values: ClienteFormValues,
): Promise<{ id: string }> {
  const documento = await resolveDocumento(userId, values.documento, { mode: 'create' });

  if (values.cancelado && !values.cancelamento_justificativa.trim()) {
    throw new Error('Informe a justificativa do cancelamento.');
  }

  const valuesAlinhados = await alinharCidadeComCep(values);
  const row = mapClienteFormToDbRow(valuesAlinhados, documento, {
    user_id: userId,
    pdf_path: null,
    ultimo_reajuste: null,
    valor_mensalidade_anterior: null,
  });

  const { data: inserted, error } = await supabase
    .from('clientes')
    .insert(row)
    .select('id')
    .single();

  if (error) throw new Error(mapClienteDbError(error.message, error.code));
  const clienteId = inserted.id as string;

  const contatos = values.contatos
    .filter((c) => c.nome_contato.trim() && c.valor_contato.trim())
    .map((c) => ({
      cliente_id: clienteId,
      nome_contato: c.nome_contato.trim(),
      tipo_contato: c.tipo_contato,
      valor_contato: c.valor_contato.trim(),
    }));

  if (contatos.length) {
    const { error: e2 } = await supabase.from('contatos_cliente').insert(contatos);
    if (e2) throw new Error(e2.message);
  }

  if (values.cancelado) {
    await insertJustificativaCancelamentoCliente(
      userId,
      clienteId,
      values.cancelamento_justificativa,
    );
  }

  if (values.pdfLocalUri && values.pdfFileName) {
    const path = await uploadClientePdf({
      userId,
      clienteId,
      localUri: values.pdfLocalUri,
      originalFileName: values.pdfFileName,
    });
    const { error: e3 } = await supabase
      .from('clientes')
      .update({ pdf_path: path })
      .eq('id', clienteId);
    if (e3) throw new Error(e3.message);
  }

  return { id: clienteId };
}

export async function updateCliente(
  userId: string,
  clienteId: string,
  values: ClienteFormValues,
): Promise<void> {
  const { data: cur, error: e0 } = await supabase
    .from('clientes')
    .select('pdf_path, data_reajuste, ultimo_reajuste, documento, mensalidade, cancelado, ativo, data_cancelamento')
    .eq('id', clienteId)
    .maybeSingle();

  if (e0) throw new Error(e0.message);
  type CurRow = {
    pdf_path: string | null;
    data_reajuste: string | null;
    ultimo_reajuste: string | null;
    documento: string;
    mensalidade: number | null;
    cancelado: boolean | null;
    ativo: string | null;
    data_cancelamento: string | null;
  };
  const curRow = cur as CurRow | null;
  if (!curRow) throw new Error('Cliente não encontrado.');
  const wasCanceled = isClienteCancelado(curRow);
  const becomingCanceled = values.cancelado && !wasCanceled;
  if (values.cancelado && !values.cancelamento_justificativa.trim()) {
    throw new Error('Informe a justificativa do cancelamento.');
  }
  const oldPdf = curRow.pdf_path ?? null;
  const oldDataReajuste = curRow.data_reajuste ?? null;
  const curUltimoReajuste = curRow.ultimo_reajuste ?? null;

  let nextPdf: string | null = oldPdf;

  if (values.pdfLocalUri && values.pdfFileName) {
    const path = await uploadClientePdf({
      userId,
      clienteId,
      localUri: values.pdfLocalUri,
      originalFileName: values.pdfFileName,
    });
    if (oldPdf && oldPdf !== path) {
      await removeClientePdf(oldPdf);
    }
    nextPdf = path;
  } else if (!values.pdfPath && oldPdf) {
    await removeClientePdf(oldPdf);
    nextPdf = null;
  } else if (values.pdfPath) {
    nextPdf = values.pdfPath;
  }

  const newDataReajuste = values.data_reajuste ? toISODate(values.data_reajuste) : null;
  let nextUltimoReajuste = curUltimoReajuste;
  if (oldDataReajuste !== newDataReajuste) {
    if (oldDataReajuste != null) {
      nextUltimoReajuste = oldDataReajuste;
    }
  }

  const documento = await resolveDocumento(userId, values.documento, {
    mode: 'update',
    previousDocumento: curRow.documento,
  });

  const novoValor = parseBRLMasked(values.valor_mensalidade);
  if (novoValor == null) throw new Error('Valor inválido');
  const oldVal = curRow.mensalidade == null ? null : Number(curRow.mensalidade);
  const valorMudou =
    oldVal == null
      ? true
      : Math.round(oldVal * 100) !== Math.round(novoValor * 100);

  const valuesAlinhados = await alinharCidadeComCep(values);
  const row = mapClienteFormToDbRow(valuesAlinhados, documento, {
    pdf_path: nextPdf,
    ultimo_reajuste: nextUltimoReajuste,
    ...(valorMudou && oldVal != null ? { valor_mensalidade_anterior: oldVal } : {}),
  });

  const { error } = await supabase
    .from('clientes')
    .update(row)
    .eq('id', clienteId);

  if (error) throw new Error(mapClienteDbError(error.message, error.code));

  const { error: delErr } = await supabase
    .from('contatos_cliente')
    .delete()
    .eq('cliente_id', clienteId);

  if (delErr) throw new Error(delErr.message);

  const contatos: ContatoClienteInput[] = values.contatos
    .filter((c) => c.nome_contato.trim() && c.valor_contato.trim())
    .map((c) => ({
      nome_contato: c.nome_contato.trim(),
      tipo_contato: c.tipo_contato,
      valor_contato: c.valor_contato.trim(),
    }));

  if (contatos.length) {
    const { error: insErr } = await supabase.from('contatos_cliente').insert(
      contatos.map((c) => ({
        cliente_id: clienteId,
        nome_contato: c.nome_contato,
        tipo_contato: c.tipo_contato,
        valor_contato: c.valor_contato,
      })),
    );
    if (insErr) throw new Error(insErr.message);
  }

  await sincronizarEnderecoPagadorBoletos(clienteId).catch(() => undefined);

  if (values.cancelado) {
    const texto = values.cancelamento_justificativa.trim();
    const ultima = await fetchUltimaJustificativaCancelamentoCliente(clienteId);
    if (becomingCanceled || texto !== (ultima ?? '').trim()) {
      await insertJustificativaCancelamentoCliente(userId, clienteId, texto);
    }
  }
}

export async function setClienteCancelado(
  userId: string,
  clienteId: string,
  cancelado: boolean,
  justificativa?: string,
): Promise<void> {
  if (cancelado) {
    await insertJustificativaCancelamentoCliente(userId, clienteId, justificativa ?? '');
  }
  const { error } = await supabase
    .from('clientes')
    .update({
      cancelado,
      ativo: cancelado ? 'N' : 'S',
      data_cancelamento: cancelado ? toISODate(new Date()) : null,
    })
    .eq('id', clienteId);
  if (error) throw new Error(error.message);
}

export async function deleteCliente(userId: string, clienteId: string): Promise<void> {
  const { data: cur, error: e0 } = await supabase
    .from('clientes')
    .select('id, pdf_path')
    .eq('id', clienteId)
    .maybeSingle();

  if (e0) throw new Error(e0.message);
  if (!cur) throw new Error('Cliente não encontrado.');
  const pdfPath = (cur as { pdf_path: string | null }).pdf_path ?? null;

  // Dependências com ON DELETE RESTRICT — remove antes do cliente.
  // (Clientes são compartilhados: não filtrar por user_id.)
  const { error: nfErr } = await supabase.from('nota_fiscal').delete().eq('cliente_id', clienteId);
  if (nfErr) {
    throw new Error(
      `Não foi possível remover as NFS-e deste cliente: ${nfErr.message}`,
    );
  }

  const { error: vendasErr } = await supabase.from('vendas').delete().eq('cliente_id', clienteId);
  if (vendasErr) {
    throw new Error(`Não foi possível remover as vendas deste cliente: ${vendasErr.message}`);
  }

  const { error: mensErr } = await supabase.from('mensalidades').delete().eq('cliente_id', clienteId);
  if (mensErr) {
    throw new Error(
      `Não foi possível remover as mensalidades deste cliente: ${mensErr.message}`,
    );
  }

  const { error, count } = await supabase
    .from('clientes')
    .delete({ count: 'exact' })
    .eq('id', clienteId);

  if (error) {
    if (/foreign key|violates foreign key|23503/i.test(error.message)) {
      throw new Error(
        'Não é possível excluir: ainda há registros vinculados a este cliente (boletos, notas ou vendas). Remova-os antes ou tente novamente.',
      );
    }
    throw new Error(error.message);
  }
  if (!count) {
    throw new Error('Cliente não encontrado ou sem permissão para excluir.');
  }

  if (pdfPath) {
    await removeClientePdf(pdfPath);
  }
}

export async function fetchDashboardStats(userId: string): Promise<{
  totalClientes: number;
  somaMensalidades: number;
}> {
  const { data, error } = await supabase
    .from('clientes')
    .select('mensalidade, cancelado, ativo, data_cancelamento');

  if (error) throw new Error(error.message);
  const rows = (data ?? []) as Pick<ClienteDbRow, 'mensalidade' | 'cancelado' | 'ativo' | 'data_cancelamento'>[];
  const active = rows.filter((r) => !isClienteCancelado(r));
  const totalClientes = active.length;
  const somaMensalidades = active.reduce((acc, r) => acc + (Number(r.mensalidade) || 0), 0);
  return { totalClientes, somaMensalidades };
}

export type GerarMensalidadeFiltroNfse = 'todos' | 'com' | 'sem';

export type GerarMensalidadeFiltrosClientes = {
  search: string;
  segmentoCodigo: string | 'todos';
  incluirCancelados: boolean;
  /** Filtra por flag emite_nf do cadastro. */
  nfse: GerarMensalidadeFiltroNfse;
  /**
   * Quando informado, retorna clientes cuja `data_reajuste` cai no mês (inclusive entre de e ate).
   * Ex.: reajuste em junho/2026 → de 2026-06-01, ate 2026-06-30.
   */
  mesReajusteDe: string | null;
  mesReajusteAte: string | null;
  /**
   * Quando true (padrão), só clientes com `proxima_geracao_mes` nula ou já no mês atual/passado.
   */
  somenteProntosParaGerar: boolean;
  /** Quando false (padrão), omite clientes paralisados (congelado_ate >= hoje). */
  incluirCongelados: boolean;
  /**
   * Quando true, omite quem já tem mensalidade não cancelada com vencimento ou competência neste mês.
   */
  ocultarJaGeradasNoMes: boolean;
};

export async function fetchClientesParaGerarMensalidades(
  userId: string,
  filters: GerarMensalidadeFiltrosClientes,
): Promise<ClienteListItem[]> {
  let rows = await fetchClientsExportAll({
    userId,
    search: filters.search,
    sortField: 'nome_cliente',
    sortOrder: 'asc',
    situacao: 'todos',
  });

  if (!filters.incluirCancelados) {
    rows = rows.filter((r) => !r.cancelado);
  }

  if (filters.segmentoCodigo !== 'todos') {
    rows = rows.filter(
      (r) => (r.segmento_cliente_codigo ?? '').trim() === filters.segmentoCodigo.trim(),
    );
  }

  if (filters.nfse === 'com') {
    rows = rows.filter((r) => Boolean(r.emite_nf));
  } else if (filters.nfse === 'sem') {
    rows = rows.filter((r) => !r.emite_nf);
  }

  if (filters.mesReajusteDe && filters.mesReajusteAte) {
    rows = rows.filter((r) => dataReajusteNoMes(r.data_reajuste, filters.mesReajusteDe!, filters.mesReajusteAte!));
  }

  if (filters.somenteProntosParaGerar) {
    rows = rows.filter((r) => clienteProntoParaGerarMensalidade(r.proxima_geracao_mes));
  }

  if (!filters.incluirCongelados) {
    rows = rows.filter((r) => !clienteEstaCongelado(r.congelado_ate));
  }

  if (filters.ocultarJaGeradasNoMes) {
    const agora = new Date();
    const comCobranca = await clienteIdsComMensalidadeNoMes(
      userId,
      agora.getFullYear(),
      agora.getMonth() + 1,
    );
    rows = rows.filter((r) => !comCobranca.has(r.id));
  }

  return rows;
}

async function clienteIdsComMensalidadeNoMes(
  userId: string,
  year: number,
  month: number,
): Promise<Set<string>> {
  const { de, ate } = isoRangeMesCalendario(year, month);
  const proximo = month === 12 ? { year: year + 1, month: 1 } : { year, month: month + 1 };
  const inicioGeracao = new Date(year, month - 1, 1).toISOString();
  const fimGeracao = new Date(proximo.year, proximo.month - 1, 1).toISOString();
  const ids = new Set<string>();

  const consultas = [
    () =>
      supabase
        .from('mensalidades')
        .select('cliente_id')
        .eq('user_id', userId)
        .neq('status', 'cancelado')
        .gte('data_vencimento', de)
        .lte('data_vencimento', ate),
    () =>
      supabase
        .from('mensalidades')
        .select('cliente_id')
        .eq('user_id', userId)
        .neq('status', 'cancelado')
        .gte('data_geracao', inicioGeracao)
        .lt('data_geracao', fimGeracao),
  ];

  for (const consulta of consultas) {
    for (let from = 0; ; from += 1000) {
      const { data, error } = await consulta().range(from, from + 999);
      if (error) throw new Error(error.message);
      for (const row of data ?? []) {
        const id = (row as { cliente_id: string }).cliente_id;
        if (id) ids.add(String(id));
      }
      if ((data?.length ?? 0) < 1000) break;
    }
  }
  return ids;
}

function dataReajusteNoMes(
  dataReajuste: string | null | undefined,
  de: string,
  ate: string,
): boolean {
  if (!dataReajuste) return false;
  const data = String(dataReajuste).slice(0, 10);
  return data >= de && data <= ate;
}

export async function applyReajusteMensalidadePercentual(
  userId: string,
  clienteIds: string[],
  percent: number,
  mes: { de: string; ate: string },
): Promise<{ aplicados: number; ignoradosForaDoMes: number }> {
  if (!clienteIds.length) {
    throw new Error('Nenhum cliente da lista de reajuste deste mês.');
  }
  if (!mes?.de || !mes?.ate) {
    throw new Error('Ative o filtro do mês de reajuste antes de aplicar o percentual.');
  }
  if (!Number.isFinite(percent) || percent === 0) {
    throw new Error('Informe um percentual de reajuste diferente de zero (ex.: 5 para +5%).');
  }
  const factor = 1 + percent / 100;
  let aplicados = 0;
  let ignoradosForaDoMes = 0;

  for (const clienteId of [...new Set(clienteIds)]) {
    const { data: cur, error: e0 } = await supabase
      .from('clientes')
      .select('mensalidade, data_reajuste')
      .eq('user_id', userId)
      .eq('id', clienteId)
      .maybeSingle();
    if (e0) throw new Error(e0.message);
    const row = cur as { mensalidade: number | null; data_reajuste: string | null } | null;
    if (!dataReajusteNoMes(row?.data_reajuste, mes.de, mes.ate)) {
      ignoradosForaDoMes += 1;
      continue;
    }
    const old = Number(row?.mensalidade);
    if (old == null || Number.isNaN(old) || old <= 0) continue;
    const novo = Math.round(old * factor * 100) / 100;
    const hoje = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Sao_Paulo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
    const { error: e1 } = await supabase
      .from('clientes')
      .update({
        valor_mensalidade_anterior: old,
        mensalidade: novo,
        ultimo_reajuste: hoje,
      })
      .eq('user_id', userId)
      .eq('id', clienteId);
    if (e1) throw new Error(e1.message);
    aplicados += 1;
  }

  if (aplicados === 0) {
    throw new Error('Nenhum cliente desta lista de reajuste foi alterado.');
  }
  return { aplicados, ignoradosForaDoMes };
}

export type ClienteReajusteConsulta = {
  id: string;
  nome_cliente: string;
  nome_empresa: string;
  valor_atual: number;
  valor_anterior: number;
  data_reajuste: string | null;
  aplicado_em: string | null;
  emitente_nf_id: string | null;
};

/** Clientes cujo valor de mensalidade já foi reajustado. */
export async function fetchClientesComReajuste(userId: string): Promise<ClienteReajusteConsulta[]> {
  const { data, error } = await supabase
    .from('clientes')
    .select(
      'id, nome, nome_fantasia, mensalidade, valor_mensalidade_anterior, data_reajuste, ultimo_reajuste, emitente_nf_id',
    )
    .eq('user_id', userId)
    .not('valor_mensalidade_anterior', 'is', null)
    .order('ultimo_reajuste', { ascending: false, nullsFirst: false });
  if (error) throw new Error(error.message);
  return ((data ?? []) as {
    id: string;
    nome: string | null;
    nome_fantasia: string | null;
    mensalidade: number | null;
    valor_mensalidade_anterior: number | null;
    data_reajuste: string | null;
    ultimo_reajuste: string | null;
    emitente_nf_id: string | null;
  }[])
    .filter((r) => r.valor_mensalidade_anterior != null)
    .map((r) => ({
      id: String(r.id),
      nome_cliente: String(r.nome_fantasia || r.nome || 'Cliente').trim(),
      nome_empresa: String(r.nome || '').trim(),
      valor_atual: Number(r.mensalidade) || 0,
      valor_anterior: Number(r.valor_mensalidade_anterior) || 0,
      data_reajuste: r.data_reajuste ? String(r.data_reajuste).slice(0, 10) : null,
      aplicado_em: r.ultimo_reajuste ? String(r.ultimo_reajuste).slice(0, 10) : null,
      emitente_nf_id: r.emitente_nf_id,
    }));
}

export { getClientePdfSignedUrl } from '@/services/clientePdfStorage';
