function onlyDigits(s) {
  return String(s ?? '').replace(/\D/g, '');
}

function normText(s) {
  return String(s ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\b(ltda|me|eireli|sa|ss|epp|comercio|tecnologia|sistemas?|automacao|informatica)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isCancelado(row) {
  if (row.cancelado === true) return true;
  if (row.cancelado === false) return false;
  if (row.data_cancelamento) return true;
  const a = String(row.ativo ?? 'S').trim().toUpperCase();
  return a !== '' && a !== 'S';
}

/**
 * Cruza clientes Azoup Web com cadastros locais (ativos + cancelados).
 * Prioridade: CNPJ → e-mail → nome.
 */
function cruzarAzoupComClientesLocais(azoupClientes, locais) {
  const usadosLocal = new Set();
  const usadosAzoup = new Set();
  const matches = [];

  const byCnpj = new Map();
  const byEmail = new Map();
  const byNome = new Map();

  for (const c of locais) {
    const cnpj = onlyDigits(c.cnpj);
    if (cnpj.length === 14) {
      const arr = byCnpj.get(cnpj) ?? [];
      arr.push(c);
      byCnpj.set(cnpj, arr);
    }
    const email = String(c.email ?? '')
      .trim()
      .toLowerCase();
    if (email.includes('@')) {
      const arr = byEmail.get(email) ?? [];
      arr.push(c);
      byEmail.set(email, arr);
    }
    const nome = normText(c.nome_fantasia || c.nome || '');
    if (nome.length >= 5) {
      const arr = byNome.get(nome) ?? [];
      arr.push(c);
      byNome.set(nome, arr);
    }
  }

  const pick = (cands) => (cands ?? []).find((c) => !usadosLocal.has(c.id)) ?? null;

  const push = (criterio, local, az) => {
    if (usadosLocal.has(local.id) || usadosAzoup.has(az.id)) return;
    usadosLocal.add(local.id);
    usadosAzoup.add(az.id);
    matches.push({
      criterio,
      local_nome: String(local.nome_fantasia || local.nome || '').trim() || '—',
      local_situacao: isCancelado(local) ? 'Cancelado' : 'Ativo',
      local_cnpj: onlyDigits(local.cnpj) || '—',
      local_mensalidade: Number(local.mensalidade) || 0,
      local_email: String(local.email ?? '').trim() || '—',
      azoup_nome: az.nome,
      azoup_status: az.status_label,
      azoup_plano: az.plano_nome ?? '—',
      azoup_valor_centavos: az.valor_centavos ?? 0,
      azoup_cnpj: onlyDigits(az.empresa_matriz_cnpj) || az.empresa_matriz_cnpj || '—',
      azoup_email: az.email ?? '—',
    });
  };

  for (const az of azoupClientes) {
    const cnpj = onlyDigits(az.empresa_matriz_cnpj);
    if (cnpj.length !== 14) continue;
    const local = pick(byCnpj.get(cnpj));
    if (local) push('cnpj', local, az);
  }
  for (const az of azoupClientes) {
    if (usadosAzoup.has(az.id)) continue;
    const email = String(az.email ?? '')
      .trim()
      .toLowerCase();
    if (!email.includes('@')) continue;
    const local = pick(byEmail.get(email));
    if (local) push('email', local, az);
  }
  for (const az of azoupClientes) {
    if (usadosAzoup.has(az.id)) continue;
    const nome = normText(az.nome);
    if (nome.length < 5) continue;
    let local = pick(byNome.get(nome));
    if (!local) {
      for (const [key, cands] of byNome) {
        if (key.includes(nome) || nome.includes(key)) {
          local = pick(cands);
          if (local) break;
        }
      }
    }
    if (local) push('nome', local, az);
  }

  matches.sort((a, b) => a.local_nome.localeCompare(b.local_nome, 'pt-BR'));
  return matches;
}

module.exports = { cruzarAzoupComClientesLocais };
