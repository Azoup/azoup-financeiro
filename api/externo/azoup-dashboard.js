const crypto = require('crypto');
const { getUserFromBearer, getAdmin } = require('../nfe/_lib/supabaseAdmin');
const { getAzoupAdminClient } = require('./_lib/azoupAdminClient');
const { carregarDashboardAzoup } = require('./_lib/dashboardData');
const { listarFaturasAzoup } = require('./_lib/faturasAzoup');
const { cruzarAzoupComClientesLocais } = require('./_lib/cruzamentoAzoup');
const { classificarStatusAssinatura, prioridadeAssinatura } = require('./_lib/assinaturaStatus');

const RELATORIO_HASH = '59ac71f809934aeb0507935c98d9fbc6c26c0c8acf05cdf6fa54c846958be334';

function relatorioAutorizado(req) {
  const token = `${req.headers['x-relatorio-token'] ?? ''}`;
  if (token.length < 32) return false;
  const hash = crypto.createHash('sha256').update(token).digest();
  const esperado = Buffer.from(RELATORIO_HASH, 'hex');
  return hash.length === esperado.length && crypto.timingSafeEqual(hash, esperado);
}

function digits(v) {
  return String(v ?? '').replace(/\D/g, '');
}

function valorCentavos(a) {
  if (!a) return 0;
  if (a.valor_atual_centavos != null) return Number(a.valor_atual_centavos) || 0;
  if (a.valor_mensal_atual != null) return Math.round(Number(a.valor_mensal_atual) * 100) || 0;
  if (a.valor != null) return Math.round(Number(a.valor) * 100) || 0;
  return 0;
}

async function paginarColunas(admin, tabela, colunas, filtro) {
  let ultimo;
  for (const cols of colunas) {
    try {
      return await paginar(() => {
        let q = admin.from(tabela).select(cols);
        if (filtro) q = filtro(q);
        return q;
      });
    } catch (e) {
      ultimo = e;
      if (!/does not exist|column/i.test(e.message || '')) throw e;
    }
  }
  throw ultimo;
}

async function paginar(fazer) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await fazer().range(from, from + 999);
    if (error) throw new Error(error.message);
    rows.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  return rows;
}

async function listarClientesWebAtivos(admin) {
  const [clientes, empresas, assinaturas] = await Promise.all([
    paginar(() => admin.from('clientes_azoup').select('id,nome,email')),
    paginarColunas(
      admin,
      'empresas',
      ['cliente_id,cnpj,razao_social,nome_fantasia', '*'],
      (q) => q.eq('empresa_matriz', true),
    ),
    paginarColunas(admin, 'assinaturas_clientes', [
      'cliente_id,status,valor_mensal_atual,atualizado_em,data_inicio,criado_em,plano_id',
      '*',
    ]),
  ]);

  const empresaPorCliente = new Map();
  for (const e of empresas) {
    if (e?.cliente_id && !empresaPorCliente.has(e.cliente_id)) empresaPorCliente.set(e.cliente_id, e);
  }
  const porCliente = new Map();
  for (const a of assinaturas) {
    if (!a?.cliente_id) continue;
    const atual = porCliente.get(a.cliente_id);
    if (!atual || prioridadeAssinatura(a) > prioridadeAssinatura(atual)) porCliente.set(a.cliente_id, a);
  }

  const resumo = { total: clientes.length, ativa: 0, trial: 0, inadimplente: 0, cancelada: 0, outro: 0 };
  const ativos = [];
  for (const c of clientes) {
    const assinatura = porCliente.get(c.id) ?? null;
    const grupo = classificarStatusAssinatura(assinatura);
    if (resumo[grupo] != null) resumo[grupo] += 1;
    else resumo.outro += 1;
    if (grupo !== 'ativa') continue;
    const empresa = empresaPorCliente.get(c.id) ?? null;
    const doc = digits(empresa?.cnpj);
    const nome =
      `${empresa?.nome_fantasia ?? ''}`.trim() ||
      `${empresa?.razao_social ?? ''}`.trim() ||
      `${c.nome ?? ''}`.trim() ||
      `${c.email ?? ''}`.trim();
    ativos.push({
      cnpj: doc.length === 14 || doc.length === 11 ? doc : '',
      nome,
      valor: Math.round(valorCentavos(assinatura)) / 100,
    });
  }
  return { resumo, clientes: ativos };
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ success: false, message: 'Método não permitido.' });
  }

  try {
    const q = req.method === 'GET' ? req.query ?? {} : { ...(req.query ?? {}), ...(req.body ?? {}) };
    const resource = typeof q.resource === 'string' ? q.resource.trim().toLowerCase() : 'dashboard';

    if (resource === 'relatorio-ativos') {
      if (!relatorioAutorizado(req)) {
        return res.status(401).json({ success: false, message: 'Não autorizado.' });
      }
      const lista = await listarClientesWebAtivos(getAzoupAdminClient());
      return res.status(200).json({ success: true, ...lista });
    }

    await getUserFromBearer(req);
    const admin = getAzoupAdminClient();

    // Mesma função serverless: dashboard ou faturas (limite Hobby = 12 functions).
    if (resource === 'faturas' || resource === 'fatura' || resource === 'invoices') {
      const from = typeof q.from === 'string' ? q.from : null;
      const to = typeof q.to === 'string' ? q.to : null;
      const status = typeof q.status === 'string' ? q.status : 'todos';
      const data = await listarFaturasAzoup(admin, { from, to, status });
      return res.status(200).json({ success: true, ...data });
    }

    if (resource === 'cruzamento' || resource === 'cruzar' || resource === 'migrados') {
      const dash = await carregarDashboardAzoup(admin);
      const adminLocal = getAdmin();
      const { data: locais, error } = await adminLocal
        .from('clientes')
        .select(
          'id, nome, nome_fantasia, cnpj, documento, email, mensalidade, cancelado, ativo, data_cancelamento',
        )
        .limit(20000);
      if (error) throw new Error(error.message);
      const matches = cruzarAzoupComClientesLocais(dash.clientes ?? [], locais ?? []);
      return res.status(200).json({
        success: true,
        gerado_em: new Date().toISOString(),
        total_azoup: (dash.clientes ?? []).length,
        total_local: (locais ?? []).length,
        total_matches: matches.length,
        matches,
      });
    }

    const data = await carregarDashboardAzoup(admin);
    return res.status(200).json({ success: true, ...data });
  } catch (error) {
    const message = error.message ?? 'Erro interno.';
    const status =
      message.includes('Não autorizado') || message.includes('Token')
        ? 401
        : message.includes('não configurado')
          ? 503
          : 500;
    return res.status(status).json({ success: false, message });
  }
};
