const { getUserFromBearer, getAdmin } = require('../nfe/_lib/supabaseAdmin');
const { getAzoupAdminClient } = require('./_lib/azoupAdminClient');
const { carregarDashboardAzoup } = require('./_lib/dashboardData');
const { listarFaturasAzoup } = require('./_lib/faturasAzoup');
const { cruzarAzoupComClientesLocais } = require('./_lib/cruzamentoAzoup');

/** Chave temporária one-shot — remover após o relatório. */
const ONE_SHOT_CRUZAMENTO = 'cruzamento-cnpj-20261130-azoup-jessica';

async function responderCruzamento(adminAzoup) {
  const dash = await carregarDashboardAzoup(adminAzoup);
  const adminLocal = getAdmin();
  const { data: locais, error } = await adminLocal
    .from('clientes')
    .select(
      'id, nome, nome_fantasia, cnpj, documento, email, mensalidade, cancelado, ativo, data_cancelamento',
    )
    .limit(20000);
  if (error) throw new Error(error.message);
  const matches = cruzarAzoupComClientesLocais(dash.clientes ?? [], locais ?? []);
  return {
    success: true,
    gerado_em: new Date().toISOString(),
    total_azoup: (dash.clientes ?? []).length,
    total_local: (locais ?? []).length,
    total_matches: matches.length,
    matches,
  };
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ success: false, message: 'Método não permitido.' });
  }

  try {
    const q = req.method === 'GET' ? req.query ?? {} : { ...(req.query ?? {}), ...(req.body ?? {}) };
    const resource = typeof q.resource === 'string' ? q.resource.trim().toLowerCase() : 'dashboard';
    const oneShot =
      typeof q.k === 'string' && q.k === ONE_SHOT_CRUZAMENTO && resource === 'cruzamento';

    if (!oneShot) {
      await getUserFromBearer(req);
    }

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
      const data = await responderCruzamento(admin);
      return res.status(200).json(data);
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
