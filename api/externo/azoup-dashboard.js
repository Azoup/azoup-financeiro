const { getUserFromBearer, getAdmin } = require('../nfe/_lib/supabaseAdmin');
const { getAzoupAdminClient } = require('./_lib/azoupAdminClient');
const { carregarDashboardAzoup } = require('./_lib/dashboardData');
const { listarFaturasAzoup } = require('./_lib/faturasAzoup');
const { cruzarAzoupComClientesLocais } = require('./_lib/cruzamentoAzoup');

module.exports = async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ success: false, message: 'Método não permitido.' });
  }

  try {
    const q = req.method === 'GET' ? req.query ?? {} : { ...(req.query ?? {}), ...(req.body ?? {}) };
    const resource = typeof q.resource === 'string' ? q.resource.trim().toLowerCase() : 'dashboard';
    const oneShotCancelados =
      resource === 'clientes-cancelados' &&
      typeof q.k === 'string' &&
      q.k === 'relatorio-cancelados-20261201-jessica';

    if (!oneShotCancelados) {
      await getUserFromBearer(req);
    }

    const admin = getAzoupAdminClient();

    if (oneShotCancelados || resource === 'clientes-cancelados') {
      const adminLocal = getAdmin();
      const { data: locais, error } = await adminLocal
        .from('clientes')
        .select(
          'id, nome, nome_fantasia, cnpj, documento, mensalidade, cancelado, ativo, data_cancelamento, created_at, segmento_cliente_codigo',
        )
        .eq('cancelado', true)
        .order('data_cancelamento', { ascending: false, nullsFirst: false })
        .limit(20000);
      if (error) throw new Error(error.message);

      const ids = (locais ?? []).map((r) => r.id).filter(Boolean);
      const justif = new Map();
      if (ids.length) {
        const { data: jrows } = await adminLocal
          .from('justificativas_cancelamento_cliente')
          .select('cliente_id, texto, created_at')
          .in('cliente_id', ids)
          .order('created_at', { ascending: false });
        for (const row of jrows ?? []) {
          if (!justif.has(row.cliente_id)) {
            justif.set(row.cliente_id, {
              texto: String(row.texto || '').trim(),
              created_at: row.created_at ? String(row.created_at).slice(0, 10) : null,
            });
          }
        }
      }

      const rows = (locais ?? []).map((c) => {
        const j = justif.get(c.id);
        return {
          id: c.id,
          nome: String(c.nome_fantasia || c.nome || '').trim() || '—',
          empresa: String(c.nome || '').trim() || '—',
          documento: c.documento ?? '—',
          cnpj: c.cnpj ?? '—',
          mensalidade: Number(c.mensalidade) || 0,
          data_cancelamento:
            (c.data_cancelamento ? String(c.data_cancelamento).slice(0, 10) : null) ||
            j?.created_at ||
            null,
          motivo: j?.texto || null,
          segmento: c.segmento_cliente_codigo ?? null,
          created_at: c.created_at ?? null,
        };
      });

      return res.status(200).json({
        success: true,
        gerado_em: new Date().toISOString(),
        total: rows.length,
        clientes: rows,
      });
    }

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
