/**
 * Endpoint temporário one-shot para gerar cruzamento CNPJ fora da UI.
 * Remover após uso.
 */
const { getAdmin } = require('../nfe/_lib/supabaseAdmin');
const { getAzoupAdminClient } = require('./_lib/azoupAdminClient');
const { carregarDashboardAzoup } = require('./_lib/dashboardData');
const { cruzarAzoupComClientesLocais } = require('./_lib/cruzamentoAzoup');

const ONE_SHOT_KEY = 'cruzamento-cnpj-20261130-azoup-jessica';

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ success: false, message: 'Método não permitido.' });
  }

  const key = typeof req.query?.k === 'string' ? req.query.k : '';
  if (key !== ONE_SHOT_KEY) {
    return res.status(401).json({ success: false, message: 'Não autorizado.' });
  }

  try {
    const adminAzoup = getAzoupAdminClient();
    const adminLocal = getAdmin();
    const dash = await carregarDashboardAzoup(adminAzoup);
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
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message ?? 'Erro interno.',
    });
  }
};
