const { onlyDigits } = require('./buildNFeFromDb');
const { isOptanteSimplesNacional, normalizeRegTribSefin } = require('./nfseGateways');

function parseCompetenciaIso(competencia, fallbackDate) {
  const raw = String(competencia ?? '').trim();
  const m1 = raw.match(/^(\d{2})\/(\d{4})$/);
  if (m1) return `${m1[2]}-${m1[1]}-01`;
  const m2 = raw.match(/^(\d{4})-(\d{2})$/);
  if (m2) return `${m2[1]}-${m2[2]}-01`;
  // YYYY-MM-DD (ou ISO com hora) — evita cair no fallback e mudar o mês.
  const m3 = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m3) return `${m3[1]}-${m3[2]}-${m3[3]}`;
  const d = fallbackDate ? new Date(fallbackDate) : new Date();
  if (Number.isNaN(d.getTime())) {
    const now = new Date();
    const y = now.getFullYear();
    const mo = String(now.getMonth() + 1).padStart(2, '0');
    return `${y}-${mo}-${String(now.getDate()).padStart(2, '0')}`;
  }
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  return `${y}-${mo}-${String(d.getDate()).padStart(2, '0')}`;
}

/** SEFIN E0039: optante ME/EPP/MEI só com competência ≥ 11/2026. */
function ensureCompetenciaSefinOptante(dCompet, config) {
  if (!isOptanteSimplesNacional(config)) return dCompet;
  const ym = String(dCompet ?? '').slice(0, 7);
  if (!ym || ym >= '2026-11') return dCompet;
  const day = String(dCompet).slice(8, 10);
  const dd = /^\d{2}$/.test(day) && day !== '00' ? day : '01';
  console.warn('[nfse] competência', ym, '< 2026-11 — ajustando para 2026-11 (E0039 SEFIN)');
  return `2026-11-${dd}`;
}

function dhEmiBr(isoDate) {
  const d = new Date(isoDate ?? Date.now());
  const pad = (n) => String(n).padStart(2, '0');
  const off = -3;
  const utc = d.getTime() + d.getTimezoneOffset() * 60000;
  const br = new Date(utc + off * 3600000);
  return `${br.getFullYear()}-${pad(br.getMonth() + 1)}-${pad(br.getDate())}T${pad(br.getHours())}:${pad(br.getMinutes())}:${pad(br.getSeconds())}-03:00`;
}

function nomeCliente(cliente) {
  return (cliente.nome || cliente.razao_social || cliente.nome_empresa || cliente.nome_fantasia || cliente.nome_cliente || '').trim();
}

function padTribNac(code) {
  return onlyDigits(code).padStart(6, '0').slice(0, 6);
}

function padTribMun(code) {
  const d = onlyDigits(code);
  if (!d) return '';
  return d.slice(0, 3);
}

function padNbs(code) {
  return onlyDigits(code).padStart(9, '0').slice(0, 9);
}

/** Valores monetários NFS-e (TSDec15V2): sempre 2 casas decimais, ex. "0.20". */
function money2(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '0.00';
  return (Math.round(v * 100) / 100).toFixed(2);
}

/**
 * IBGE do município a partir do CEP.
 * ViaCEP → BrasilAPI → AwesomeAPI → OpenCEP.
 * AwesomeAPI cobre CEP de município (ex.: 13190-000 Monte Mor), que o ViaCEP devolve como erro.
 */
const cacheCep = new Map();
const cacheMunicipiosUf = new Map();

async function fetchJsonCep(url) {
  const res = await fetch(url, {
    headers: {
      Accept: 'application/json',
      'User-Agent': 'Mozilla/5.0 (compatible; SistemaJessica/1.0)',
    },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) return null;
  const text = await res.text();
  if (!text || text.trim().startsWith('<')) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function primeiroComIbge(tarefas) {
  return new Promise((resolve) => {
    let pendentes = tarefas.length;
    if (!pendentes) {
      resolve(null);
      return;
    }
    let resolvido = false;
    for (const tarefa of tarefas) {
      Promise.resolve()
        .then(tarefa)
        .then((hit) => {
          if (!resolvido && hit?.ibge) {
            resolvido = true;
            resolve(hit);
          }
        })
        .catch(() => {
          /* próxima fonte */
        })
        .finally(() => {
          pendentes -= 1;
          if (!resolvido && pendentes === 0) resolve(null);
        });
    }
  });
}

function normalizeCepResult({ ibge, logradouro, bairro, localidade, uf }) {
  const code = onlyDigits(ibge).slice(0, 7);
  if (code.length !== 7) return null;
  return {
    ibge: code,
    logradouro: String(logradouro ?? '').trim(),
    bairro: String(bairro ?? '').trim(),
    localidade: String(localidade ?? '').trim(),
    uf: String(uf ?? '')
      .trim()
      .toUpperCase()
      .slice(0, 2),
  };
}

async function ibgePorMunicipio(uf, cidade) {
  const estado = String(uf ?? '')
    .trim()
    .toUpperCase()
    .slice(0, 2);
  const nome = semAcento(cidade);
  if (estado.length !== 2 || nome.length < 2) return '';
  const chave = `${estado}|${nome}`;
  if (cacheMunicipiosUf.has(chave)) return cacheMunicipiosUf.get(chave);
  let lista = cacheMunicipiosUf.get(estado);
  if (!lista) {
    const data = await fetchJsonCep(
      `https://servicodados.ibge.gov.br/api/v1/localidades/estados/${estado}/municipios`,
    );
    lista = Array.isArray(data) ? data : [];
    if (lista.length) cacheMunicipiosUf.set(estado, lista);
  }
  const hit = lista.find((m) => semAcento(m?.nome) === nome);
  const code = onlyDigits(hit?.id).slice(0, 7);
  const ibge = code.length === 7 ? code : '';
  if (ibge) cacheMunicipiosUf.set(chave, ibge);
  return ibge;
}

async function resolveIbgeMunicipioPorCep(cep) {
  const digits = onlyDigits(cep).padStart(8, '0').slice(0, 8);
  if (digits.length !== 8) return null;
  if (cacheCep.has(digits)) return cacheCep.get(digits);

  const fromVia = (data) => {
    if (!data || data.erro) return null;
    return normalizeCepResult({
      ibge: data.ibge,
      logradouro: data.logradouro,
      bairro: data.bairro,
      localidade: data.localidade ?? data.city,
      uf: data.uf ?? data.state,
    });
  };

  const fromBrasil = (data) => {
    if (!data || data.message || data.errors) return null;
    return normalizeCepResult({
      ibge: data.ibge?.city ?? data.ibge,
      logradouro: data.street,
      bairro: data.neighborhood,
      localidade: data.city,
      uf: data.state,
    });
  };

  const fromOpenCep = (data) => {
    if (!data || data.error || data.erro) return null;
    return normalizeCepResult({
      ibge: data.ibge,
      logradouro: data.logradouro ?? data.street,
      bairro: data.bairro ?? data.neighborhood,
      localidade: data.localidade ?? data.city,
      uf: data.uf ?? data.state,
    });
  };

  const fromAwesome = (data) => {
    if (!data || data.status === 400 || data.code === 'not_found') return null;
    const tipo = String(data.address_type ?? '').trim();
    const nome = String(data.address_name ?? data.address ?? '').trim();
    return normalizeCepResult({
      ibge: data.city_ibge,
      logradouro: [tipo, nome].filter(Boolean).join(' '),
      bairro: data.district,
      localidade: data.city,
      uf: data.state,
    });
  };

  const fromApiCep = async (data) => {
    if (!data || data.ok === false || Number(data.status) >= 400) return null;
    const localidade = String(data.city ?? '').trim();
    const uf = String(data.state ?? '')
      .trim()
      .toUpperCase()
      .slice(0, 2);
    const ibge = onlyDigits(data.ibge).slice(0, 7) || (await ibgePorMunicipio(uf, localidade));
    return normalizeCepResult({
      ibge,
      logradouro: data.address,
      bairro: data.district,
      localidade,
      uf,
    });
  };

  const hifen = `${digits.slice(0, 5)}-${digits.slice(5)}`;
  const hit = await primeiroComIbge([
    () => fetchJsonCep(`https://viacep.com.br/ws/${digits}/json/`).then(fromVia),
    () => fetchJsonCep(`https://cep.awesomeapi.com.br/json/${digits}`).then(fromAwesome),
    () => fetchJsonCep(`https://opencep.com/v1/${digits}`).then(fromOpenCep),
    () => fetchJsonCep(`https://brasilapi.com.br/api/cep/v2/${digits}`).then(fromBrasil),
    () => fetchJsonCep(`https://cdn.apicep.com/file/apicep/${hifen}.json`).then(fromApiCep),
  ]);
  if (hit?.ibge) cacheCep.set(digits, hit);
  return hit;
}

function semAcento(s) {
  return String(s ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function nomeLogradouroBusca(logradouro) {
  const s = semAcento(logradouro)
    .replace(/^(rua|r|avenida|av|alameda|al|travessa|trav|praca|rodovia|rod|estrada|est|via)\.?\s+/, '')
    .replace(/\b\d+\b/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length >= 3 ? s : '';
}

function numeroCasa(raw) {
  const n = Number(String(raw ?? '').replace(/\D/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** ViaCEP: "de 51 ao fim - lado ímpar", "de 52 a 718 - lado par", "até 49/50". */
function faixaCombina(complemento, numero) {
  if (!numero) return false;
  const c = semAcento(complemento);
  const lado = numero % 2 === 0 ? 'par' : 'impar';
  const mLado = c.match(/lado\s*(par|impar)/);
  if (mLado && mLado[1] !== lado) return false;
  let min = null;
  let max = null;
  const deA = c.match(/de\s*(\d+)\s*(?:a|ao)\s*(\d+|fim)/);
  const ate = c.match(/\bate\s*(\d+)(?:\s*\/\s*(\d+))?/);
  if (deA) {
    min = Number(deA[1]);
    max = deA[2] === 'fim' ? Infinity : Number(deA[2]);
  } else if (ate) {
    min = 1;
    const a = Number(ate[1]);
    const b = ate[2] ? Number(ate[2]) : a;
    max = Math.max(a, b);
  }
  if (min != null && numero < min) return false;
  if (max != null && numero > max) return false;
  return min != null || max != null || Boolean(mLado);
}

function bairroCombina(a, b) {
  const x = semAcento(a);
  const y = semAcento(b);
  if (!x || !y) return false;
  return x === y || x.includes(y) || y.includes(x);
}

/**
 * CEP terminado em 000 sem logradouro é o CEP geral do município.
 * O ADN rejeita esse par (E0240). O CEP da rua, no mesmo IBGE, é aceito.
 */
async function cepDaRuaNoMunicipio(base, cliente) {
  const cidade = base?.localidade;
  const uf = base?.uf;
  const busca = nomeLogradouroBusca(cliente?.logradouro);
  if (!cidade || !uf || !busca) return null;
  let lista = null;
  try {
    lista = await fetchJsonCep(
      `https://viacep.com.br/ws/${encodeURIComponent(uf)}/${encodeURIComponent(cidade)}/${encodeURIComponent(busca)}/json/`,
    );
  } catch {
    return null;
  }
  if (!Array.isArray(lista) || !lista.length) return null;
  const numero = numeroCasa(cliente?.numero);
  const validos = lista.filter((item) => item?.cep);
  const naFaixa = validos.filter((item) => faixaCombina(item.complemento, numero));
  let pool = naFaixa;
  if (!pool.length) {
    // ViaCEP às vezes não manda faixa (ex.: Rua Bahia em Conchas). Uma rua só, ou o bairro, basta.
    const noBairro = validos.filter((item) => bairroCombina(item.bairro, cliente?.bairro));
    if (noBairro.length === 1) pool = noBairro;
    else if (validos.length === 1) pool = validos;
    else if (noBairro.length > 1) pool = [noBairro[0]];
  }
  if (!pool.length) return null;
  const noBairro = pool.filter((item) => bairroCombina(item.bairro, cliente?.bairro));
  const escolhido = (noBairro.length ? noBairro : pool)[0];
  const cep = onlyDigits(escolhido.cep).slice(0, 8);
  const ibge = onlyDigits(escolhido.ibge).slice(0, 7) || base.ibge;
  if (cep.length !== 8 || ibge.length !== 7) return null;
  return {
    cep,
    ibge,
    logradouro: String(escolhido.logradouro ?? '').trim(),
    bairro: String(escolhido.bairro ?? '').trim(),
    localidade: String(escolhido.localidade ?? cidade).trim(),
    uf: String(escolhido.uf ?? uf).trim().toUpperCase().slice(0, 2),
  };
}

async function enderecoPeloCnpj(cliente) {
  const doc = onlyDigits(cliente?.cnpj || cliente?.documento);
  if (doc.length !== 14) return null;
  const data = await fetchJsonCep(`https://minhareceita.org/${doc}`);
  if (!data?.logradouro) return null;
  const tipo = String(data.descricao_tipo_de_logradouro ?? '').trim();
  const nome = String(data.logradouro ?? '').trim();
  return {
    logradouro: [tipo, nome].filter(Boolean).join(' '),
    numero: String(data.numero ?? '').trim(),
    bairro: String(data.bairro ?? '').trim(),
    cidade: String(data.municipio ?? '').trim(),
    uf: String(data.uf ?? '')
      .trim()
      .toUpperCase()
      .slice(0, 2),
  };
}

async function alinharEnderecoTomador(cliente) {
  const digits = onlyDigits(cliente?.cep).padStart(8, '0').slice(0, 8);
  if (digits.length !== 8) return null;
  const base = await resolveIbgeMunicipioPorCep(digits);
  if (!base?.ibge) return null;
  const generico = digits.endsWith('000') && !String(base.logradouro ?? '').trim();
  if (!generico) {
    return { ...base, cep: digits, cepGenerico: false, cepAjustado: false };
  }
  let origem = cliente;
  let rua = await cepDaRuaNoMunicipio(base, origem);
  if (!rua) {
    const receita = await enderecoPeloCnpj(cliente);
    const mesmaCidade =
      receita &&
      (!base.localidade || semAcento(receita.cidade) === semAcento(base.localidade));
    if (mesmaCidade) {
      origem = {
        ...cliente,
        logradouro: cliente?.logradouro || receita.logradouro,
        numero: cliente?.numero || receita.numero,
        bairro: cliente?.bairro || receita.bairro,
      };
      rua = await cepDaRuaNoMunicipio(base, origem);
    }
  }
  if (!rua) {
    return { ...base, cep: digits, cepGenerico: true, cepAjustado: false };
  }
  console.info(
    '[nfse] CEP geral',
    digits,
    '→ CEP do logradouro',
    rua.cep,
    rua.localidade,
    rua.ibge,
  );
  return {
    ...rua,
    numero: String(origem?.numero ?? '').trim(),
    cepGenerico: true,
    cepAjustado: true,
  };
}

function formatCepDigitos(cep) {
  const d = onlyDigits(cep).padStart(8, '0').slice(0, 8);
  return d.length === 8 ? `${d.slice(0, 5)}-${d.slice(5)}` : '';
}

/** Grava o CEP da rua no cadastro quando o cliente estava com o CEP geral do município. */
async function persistirCepTomadorSeAjustado(admin, cliente) {
  if (!cliente) return null;
  const end = await alinharEnderecoTomador(cliente);
  if (!end?.cepAjustado) return end;
  const cepFmt = formatCepDigitos(end.cep);
  cliente.cep = cepFmt;
  if (end.localidade) cliente.cidade = end.localidade;
  if (end.uf) cliente.estado = end.uf;
  if (admin && cliente.id) {
    const patch = { cep: cepFmt };
    if (end.localidade) patch.cidade = end.localidade;
    if (end.uf) patch.estado = end.uf;
    if (!String(cliente.logradouro ?? '').trim() && end.logradouro) {
      cliente.logradouro = end.logradouro;
      patch.logradouro = end.logradouro;
    }
    if (!String(cliente.numero ?? '').trim() && end.numero) {
      cliente.numero = end.numero;
      patch.numero = end.numero;
    }
    if (!String(cliente.bairro ?? '').trim() && end.bairro) {
      cliente.bairro = end.bairro;
      patch.bairro = end.bairro;
    }
    const { error } = await admin.from('clientes').update(patch).eq('id', cliente.id);
    if (error) console.warn('[nfse] gravar cep tomador:', error.message);
  }
  return end;
}

/**
 * Monta DPS nacional (ADN/SEFIN) no leiaute de PRODUÇÃO (NT 004/007).
 *
 * - Sem finNFSe na raiz de infDPS (NT 009 ainda não é produção plena → E1235).
 * - Sem IBSCBS (opcional no ADN; omitido evita E1235 via nfewizard).
 * - Sem IM no prestador (E0120 no SEFIN quando o município não vincula IM).
 * - Simples MEI/ME-EPP: regApTribSN=1 ANTES de regEspTrib (TCRegTrib / E0039).
 * - endNac.cMun alinhado ao CEP do tomador via ViaCEP (E0240).
 */
async function buildNFSeLayout({ nota, itens, perfil, cliente, config }) {
  const ambiente = 1; // produção
  const ibge = onlyDigits(config.codigo_ibge_emitente).slice(0, 7);
  if (ibge.length < 7) {
    throw new Error('Código IBGE do município do prestador inválido (7 dígitos).');
  }

  const emitDoc = onlyDigits(perfil.documento);
  const destDoc = onlyDigits(cliente.cnpj) || onlyDigits(cliente.documento);
  if (emitDoc.length !== 11 && emitDoc.length !== 14) {
    throw new Error('Documento do beneficiário (emitente) inválido. Preencha CPF ou CNPJ em Configurações.');
  }
  if (destDoc.length !== 11 && destDoc.length !== 14) {
    throw new Error(
      `Cliente "${nomeCliente(cliente)}" sem CPF/CNPJ válido no cadastro. Informe o documento antes de emitir NFS-e.`,
    );
  }
  const isCnpjEmit = emitDoc.length === 14;
  const isCnpjDest = destDoc.length === 14;

  const cepTomador = onlyDigits(cliente.cep);
  if (cepTomador.length < 8) {
    throw new Error(
      `Cliente "${nomeCliente(cliente)}" sem CEP válido. Preencha o CEP no cadastro do cliente antes de emitir NFS-e.`,
    );
  }

  const descricaoBase = itens[0]?.descricao ?? config.descricao_servico_padrao;
  const xDescServ = descricaoBase;
  const tomadorNome = nomeCliente(cliente);
  const valor = Number(nota.valor_total);
  const tribMun = Number(config.trib_issqn ?? 1);
  const vMun = tribMun === 1 ? money2(valor * 0.04) : money2(0);

  const serieNum = Number(String(nota.serie || config.serie || '1').replace(/\D/g, '') || '1');
  if (!Number.isFinite(serieNum) || serieNum < 1 || serieNum >= 99999) {
    throw new Error(
      'Série do RPS inválida para Americana: use número entre 1 e 99998 (a série 99999 é reservada ao site da prefeitura).',
    );
  }

  let cTribMun = padTribMun(config.codigo_tributacao_municipal);
  if (!cTribMun && ibge === '3501608') {
    cTribMun = '001';
  }

  // E0240: cMun do tomador DEVE ser o município do CEP — sem fallback de cadastro
  // (cadastro antigo com Goiânia + CEP de SP gerava exatamente esse erro).
  // CEP geral (xxxxx-000) não entra na tabela do ADN; troca pelo CEP da rua.
  const viaCep = await alinharEnderecoTomador(cliente);
  const cMunToma = viaCep?.ibge || '';
  if (cMunToma.length !== 7) {
    throw new Error(
      `CEP ${cepTomador.slice(0, 5)}-${cepTomador.slice(5)} do cliente "${nomeCliente(cliente)}" não retornou município (IBGE). Confira o CEP no cadastro e tente de novo.`,
    );
  }
  if (viaCep.cepGenerico && !viaCep.cepAjustado) {
    const cidade = viaCep.localidade ? ` (${viaCep.localidade}/${viaCep.uf || 'UF'})` : '';
    throw new Error(
      `CEP ${cepTomador.slice(0, 5)}-${cepTomador.slice(5)} é o CEP geral do município${cidade} e a NFS-e não aceita esse CEP. Informe logradouro e número do cliente "${nomeCliente(cliente)}" para usar o CEP da rua.`,
    );
  }
  const cepDps = viaCep.cep;

  // xml2js preserva ordem das chaves; TCRegTrib exige opSimpNac → regApTribSN → regEspTrib.
  const norm = normalizeRegTribSefin(config);
  const regTrib = {
    opSimpNac: norm.opSimpNac,
    ...(norm.regApTribSN != null ? { regApTribSN: norm.regApTribSN } : {}),
    regEspTrib: norm.regEspTrib,
  };

  const dCompet = ensureCompetenciaSefinOptante(
    parseCompetenciaIso(nota.competencia, nota.data_emissao),
    config,
  );

  return {
    DPS: {
      infDps: {
        tpAmb: ambiente,
        dhEmi: dhEmiBr(nota.data_emissao),
        verAplic: 'SistemaJessica-1.0',
        serie: String(serieNum),
        nDPS: String(nota.numero),
        dCompet,
        tpEmit: 1,
        cLocEmi: ibge,
        // E0120: no SEFIN nacional a IM do prestador NÃO deve ir na DPS
        // (município TipLan / cadastro nacional sem IM vinculada).
        prest: {
          ...(isCnpjEmit ? { CNPJ: emitDoc } : { CPF: emitDoc }),
          regTrib,
        },
        toma: {
          ...(isCnpjDest ? { CNPJ: destDoc } : { CPF: destDoc }),
          xNome: tomadorNome,
          end: {
            // TCEnderNac (DPS_v1.01): cMun antes de CEP.
            endNac: {
              cMun: cMunToma,
              CEP: cepDps,
            },
            xLgr: cliente.logradouro || viaCep.logradouro || 'Nao informado',
            nro: cliente.numero || 'S/N',
            xBairro: cliente.bairro || viaCep.bairro || 'Centro',
          },
        },
        serv: {
          locPrest: { cLocPrestacao: ibge },
          cServ: {
            cTribNac: padTribNac(config.codigo_tributacao_nacional),
            ...(cTribMun ? { cTribMun } : {}),
            xDescServ,
            cNBS: padNbs(config.codigo_nbs),
          },
        },
        valores: {
          vServPrest: { vServ: money2(valor) },
          trib: {
            tribMun: {
              tribISSQN: tribMun,
              tpRetISSQN: Number(config.tp_ret_issqn ?? 1),
            },
            totTrib: {
              vTotTrib: {
                vTotTribFed: money2(0),
                vTotTribEst: money2(0),
                vTotTribMun: vMun,
              },
            },
          },
        },
      },
    },
  };
}

module.exports = {
  buildNFSeLayout,
  resolveIbgeMunicipioPorCep,
  alinharEnderecoTomador,
  persistirCepTomadorSeAjustado,
};
