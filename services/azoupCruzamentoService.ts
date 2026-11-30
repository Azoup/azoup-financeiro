import { fetchClientsExportAll } from '@/services/clientsService';
import type { AzoupClienteResumo } from '@/types/azoupAdmin';
import type { ClienteListItem } from '@/types/models';

export type MatchCriterio = 'cnpj' | 'email' | 'nome';

export type AzoupCruzamentoMatch = {
  criterio: MatchCriterio;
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

function normText(s: string): string {
  return String(s ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\b(ltda|me|eireli|sa|ss|epp|comercio|comercio|tecnologia|sistemas?|automacao|informatica)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function localEmail(c: ClienteListItem): string {
  return String(c.email ?? '')
    .trim()
    .toLowerCase();
}

function localNome(c: ClienteListItem): string {
  return String(c.nome_cliente || c.nome_empresa || '').trim();
}

/**
 * Cruza clientes Azoup Web com cadastros locais (ativos + cancelados).
 * Prioridade: CNPJ → e-mail → nome normalizado.
 */
export function cruzarAzoupComLocais(
  azoupClientes: AzoupClienteResumo[],
  locais: ClienteListItem[],
): AzoupCruzamentoMatch[] {
  const usadosLocal = new Set<string>();
  const usadosAzoup = new Set<string>();
  const matches: AzoupCruzamentoMatch[] = [];

  const byCnpj = new Map<string, ClienteListItem[]>();
  const byEmail = new Map<string, ClienteListItem[]>();
  const byNome = new Map<string, ClienteListItem[]>();

  for (const c of locais) {
    const cnpj = onlyDigits(c.cnpj ?? '');
    if (cnpj.length === 14) {
      const arr = byCnpj.get(cnpj) ?? [];
      arr.push(c);
      byCnpj.set(cnpj, arr);
    }
    const email = localEmail(c);
    if (email.includes('@')) {
      const arr = byEmail.get(email) ?? [];
      arr.push(c);
      byEmail.set(email, arr);
    }
    const nome = normText(localNome(c));
    if (nome.length >= 5) {
      const arr = byNome.get(nome) ?? [];
      arr.push(c);
      byNome.set(nome, arr);
    }
  }

  const pickLocal = (cands: ClienteListItem[] | undefined): ClienteListItem | null => {
    if (!cands?.length) return null;
    return cands.find((c) => !usadosLocal.has(c.id)) ?? null;
  };

  const pushMatch = (
    criterio: MatchCriterio,
    local: ClienteListItem,
    az: AzoupClienteResumo,
  ) => {
    if (usadosLocal.has(local.id) || usadosAzoup.has(az.id)) return;
    usadosLocal.add(local.id);
    usadosAzoup.add(az.id);
    matches.push({
      criterio,
      local: {
        id: local.id,
        nome: localNome(local) || '—',
        empresa: String(local.nome_empresa || '').trim() || '—',
        cnpj: onlyDigits(local.cnpj ?? '') || String(local.cnpj ?? '').trim() || '—',
        email: localEmail(local) || '—',
        situacao: local.cancelado ? 'Cancelado' : 'Ativo',
        mensalidade: Number(local.valor_mensalidade) || 0,
      },
      azoup: {
        id: az.id,
        nome: az.nome,
        email: az.email ?? '—',
        telefone: az.telefone ?? '—',
        cnpj: onlyDigits(az.empresa_matriz_cnpj ?? '') || az.empresa_matriz_cnpj || '—',
        plano: az.plano_nome ?? '—',
        status: az.status_label,
        status_grupo: az.status_grupo,
        valor_centavos: az.valor_centavos ?? 0,
        sistema_antigo: Boolean(az.sistema_antigo),
      },
    });
  };

  // 1) CNPJ
  for (const az of azoupClientes) {
    const cnpj = onlyDigits(az.empresa_matriz_cnpj ?? '');
    if (cnpj.length !== 14) continue;
    const local = pickLocal(byCnpj.get(cnpj));
    if (local) pushMatch('cnpj', local, az);
  }

  // 2) E-mail
  for (const az of azoupClientes) {
    if (usadosAzoup.has(az.id)) continue;
    const email = String(az.email ?? '')
      .trim()
      .toLowerCase();
    if (!email.includes('@')) continue;
    const local = pickLocal(byEmail.get(email));
    if (local) pushMatch('email', local, az);
  }

  // 3) Nome
  for (const az of azoupClientes) {
    if (usadosAzoup.has(az.id)) continue;
    const nome = normText(az.nome);
    if (nome.length < 5) continue;
    let local = pickLocal(byNome.get(nome));
    if (!local) {
      // fallback: nome Azoup contido no local ou vice-versa
      for (const [key, cands] of byNome) {
        if (usadosLocal.has(cands[0]?.id ?? '')) continue;
        if (key.includes(nome) || nome.includes(key)) {
          local = pickLocal(cands);
          if (local) break;
        }
      }
    }
    if (local) pushMatch('nome', local, az);
  }

  matches.sort((a, b) => a.local.nome.localeCompare(b.local.nome, 'pt-BR'));
  return matches;
}

export async function carregarLocaisAtivosECancelados(userId: string): Promise<ClienteListItem[]> {
  const [ativos, cancelados] = await Promise.all([
    fetchClientsExportAll({
      userId,
      search: '',
      sortField: 'nome_cliente',
      sortOrder: 'asc',
      situacao: 'ativos',
    }),
    fetchClientsExportAll({
      userId,
      search: '',
      sortField: 'nome_cliente',
      sortOrder: 'asc',
      situacao: 'cancelados',
    }),
  ]);
  const map = new Map<string, ClienteListItem>();
  for (const c of [...ativos, ...cancelados]) map.set(c.id, c);
  return [...map.values()];
}
