import { supabase } from '@/lib/supabase';
import type { AzoupClienteResumo } from '@/types/azoupAdmin';
import type { ClienteListItem } from '@/types/models';
import { isClienteCancelado, mapDbRowToClienteListItem, type ClienteDbRow } from '@/utils/clientesDbMapping';

export type AzoupCruzamentoMatch = {
  criterio: 'cnpj';
  local: {
    id: string;
    nome: string;
    empresa: string;
    cnpj: string;
    email: string;
    situacao: 'Ativo' | 'Cancelado';
    mensalidade: number;
  };
  azoup: {
    id: string;
    nome: string;
    email: string;
    telefone: string;
    cnpj: string;
    plano: string;
    status: string;
    status_grupo: string;
    valor_centavos: number;
    sistema_antigo: boolean;
  };
};

function onlyDigits(s: string): string {
  return String(s ?? '').replace(/\D/g, '');
}

/** CNPJ (14) ou CPF (11) — o painel Azoup às vezes traz CPF no campo da matriz. */
function docKey(s: string): string | null {
  const d = onlyDigits(s);
  if (d.length === 14 || d.length === 11) return d;
  return null;
}

function localNome(c: ClienteListItem): string {
  return String(c.nome_cliente || c.nome_empresa || '').trim();
}

function localDoc(c: ClienteListItem): string | null {
  return docKey(c.cnpj ?? '') || docKey(c.documento ?? '');
}

/**
 * Lista pares com o mesmo CNPJ/CPF entre Azoup Web e cadastro Jessica
 * (ativos e cancelados).
 */
export function cruzarAzoupComLocais(
  azoupClientes: AzoupClienteResumo[],
  locais: ClienteListItem[],
): AzoupCruzamentoMatch[] {
  const byDoc = new Map<string, ClienteListItem[]>();

  for (const c of locais) {
    const key = localDoc(c);
    if (!key) continue;
    const arr = byDoc.get(key) ?? [];
    arr.push(c);
    byDoc.set(key, arr);
  }

  const matches: AzoupCruzamentoMatch[] = [];
  const seenPair = new Set<string>();

  for (const az of azoupClientes) {
    const key = docKey(az.empresa_matriz_cnpj ?? '');
    if (!key) continue;
    const cands = byDoc.get(key) ?? [];
    for (const local of cands) {
      const pairId = `${az.id}:${local.id}`;
      if (seenPair.has(pairId)) continue;
      seenPair.add(pairId);
      matches.push({
        criterio: 'cnpj',
        local: {
          id: local.id,
          nome: localNome(local) || '—',
          empresa: String(local.nome_empresa || '').trim() || '—',
          cnpj: key,
          email: String(local.email ?? '').trim() || '—',
          situacao: local.cancelado ? 'Cancelado' : 'Ativo',
          mensalidade: Number(local.valor_mensalidade) || 0,
        },
        azoup: {
          id: az.id,
          nome: az.nome,
          email: az.email ?? '—',
          telefone: az.telefone ?? '—',
          cnpj: key,
          plano: az.plano_nome ?? '—',
          status: az.status_label,
          status_grupo: az.status_grupo,
          valor_centavos: az.valor_centavos ?? 0,
          sistema_antigo: Boolean(az.sistema_antigo),
        },
      });
    }
  }

  matches.sort((a, b) => {
    const cnpj = a.local.cnpj.localeCompare(b.local.cnpj);
    if (cnpj) return cnpj;
    return a.local.nome.localeCompare(b.local.nome, 'pt-BR');
  });
  return matches;
}

/** Todos os clientes Jessica ativos + cancelados (com documento). */
export async function carregarLocaisAtivosECancelados(_userId: string): Promise<ClienteListItem[]> {
  const { data, error } = await supabase
    .from('clientes')
    .select(
      'id, user_id, created_at, updated_at, documento, cnpj, nome, nome_fantasia, mensalidade, email, cancelado, ativo, data_cancelamento, segmento_cliente_codigo, tipo_cliente, tipo_faturamento, parcelas_anuais, proxima_geracao_mes, congelado_ate, emite_nf, emitente_nf_id, valor_mensalidade_anterior, data_inicio, dia_vencimento, data_reajuste, ultimo_reajuste, mes_entrada, observacao, cep, logradouro, numero, complemento, bairro, cidade, estado, inscricao_estadual, pdf_path, celular',
    )
    .limit(20000);
  if (error) throw new Error(error.message);

  const items: ClienteListItem[] = [];
  for (const row of (data ?? []) as ClienteDbRow[]) {
    const mapped = mapDbRowToClienteListItem(row);
    // Inclui ativos e cancelados; ignora só se não for nenhum dos dois (não deve ocorrer).
    const cancelado = isClienteCancelado(row);
    items.push({ ...mapped, cancelado });
  }
  return items;
}
