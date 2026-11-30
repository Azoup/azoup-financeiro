function onlyDigits(s) {
  return String(s ?? '').replace(/\D/g, '');
}

function docKey(s) {
  const d = onlyDigits(s);
  if (d.length === 14 || d.length === 11) return d;
  return null;
}

function isCancelado(row) {
  if (row.cancelado === true) return true;
  if (row.cancelado === false) return false;
  if (row.data_cancelamento) return true;
  const a = String(row.ativo ?? 'S').trim().toUpperCase();
  return a !== '' && a !== 'S';
}

/**
 * Pares com o mesmo CNPJ/CPF entre Azoup Web e cadastro Jessica (ativos + cancelados).
 */
function cruzarAzoupComClientesLocais(azoupClientes, locais) {
  const byDoc = new Map();

  for (const c of locais) {
    const key = docKey(c.cnpj) || docKey(c.documento);
    if (!key) continue;
    const arr = byDoc.get(key) ?? [];
    arr.push(c);
    byDoc.set(key, arr);
  }

  const matches = [];
  const seenPair = new Set();

  for (const az of azoupClientes) {
    const key = docKey(az.empresa_matriz_cnpj);
    if (!key) continue;
    for (const local of byDoc.get(key) ?? []) {
      const pairId = `${az.id}:${local.id}`;
      if (seenPair.has(pairId)) continue;
      seenPair.add(pairId);
      matches.push({
        criterio: 'cnpj',
        local_nome: String(local.nome_fantasia || local.nome || '').trim() || '—',
        local_situacao: isCancelado(local) ? 'Cancelado' : 'Ativo',
        local_cnpj: key,
        local_mensalidade: Number(local.mensalidade) || 0,
        local_email: String(local.email ?? '').trim() || '—',
        azoup_nome: az.nome,
        azoup_status: az.status_label,
        azoup_plano: az.plano_nome ?? '—',
        azoup_valor_centavos: az.valor_centavos ?? 0,
        azoup_cnpj: key,
        azoup_email: az.email ?? '—',
      });
    }
  }

  matches.sort((a, b) => {
    const c = a.local_cnpj.localeCompare(b.local_cnpj);
    if (c) return c;
    return a.local_nome.localeCompare(b.local_nome, 'pt-BR');
  });
  return matches;
}

module.exports = { cruzarAzoupComClientesLocais };
