/**
 * Artefatos pós-autorização ABRASF: XML limpo + DANFSe HTML
 * no layout oficial “Nota da Cidade” — Município de Americana/SP.
 */
const zlib = require('zlib');

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function onlyDigits(s) {
  return String(s ?? '').replace(/\D/g, '');
}

function moneyBr(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '0,00';
  return v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatCpfCnpj(raw) {
  const d = onlyDigits(raw);
  if (d.length === 14) {
    return d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
  }
  if (d.length === 11) {
    return d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');
  }
  return String(raw ?? '').trim() || '—';
}

function formatCep(raw) {
  const d = onlyDigits(raw);
  if (d.length === 8) return d.replace(/^(\d{5})(\d{3})$/, '$1-$2');
  return String(raw ?? '').trim() || '';
}

function formatDataHoraBr(iso) {
  const raw = String(iso ?? '').trim();
  if (!raw) return '—';
  // Já no formato dd/mm/yyyy ...
  if (/^\d{1,2}\/\d{1,2}\/\d{4}/.test(raw)) return raw;
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})[T\s]?(\d{2})?:?(\d{2})?/);
  if (m) {
    const h = m[4] != null ? `${m[4]}:${m[5] || '00'}` : '';
    return h ? `${Number(m[3])}/${Number(m[2])}/${m[1]} ${h}` : `${Number(m[3])}/${Number(m[2])}/${m[1]}`;
  }
  try {
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime())) {
      return d.toLocaleString('pt-BR', {
        day: 'numeric',
        month: 'numeric',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    }
  } catch {
    /* ignore */
  }
  return raw;
}

function formatEndereco({ logradouro, numero, complemento, bairro, cep }) {
  const parts = [];
  const rua = [logradouro, numero, complemento]
    .map((p) => String(p ?? '').trim())
    .filter(Boolean)
    .join(' ')
    .trim();
  if (rua) parts.push(rua);
  const bairroStr = String(bairro ?? '').trim();
  if (bairroStr) parts.push(bairroStr);
  const cepF = formatCep(cep);
  if (cepF) parts.push(`Cep: ${cepF}`);
  return parts.join(' - ') || '—';
}

function decodeXml(s) {
  return String(s ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
}

function strCampo(v) {
  return String(v ?? '').trim();
}

/** Extrai CompNfse / Nfse do retorno SOAP TipLan (com ou sem prefixo e com tags escapadas). */
function extrairXmlNfse(xmlRaw) {
  let raw = String(xmlRaw ?? '').replace(/^\uFEFF/, '').trim();
  if (!raw) return null;
  if (!raw.includes('<') && raw.includes('&lt;')) raw = decodeXml(raw);
  const fonte = raw.includes('&lt;CompNfse') || raw.includes('&lt;Nfse') ? decodeXml(raw) : raw;

  const bloco = (name) =>
    fonte.match(
      new RegExp(`<(?:[\\w.-]+:)?${name}\\b[\\s\\S]*?</(?:[\\w.-]+:)?${name}>`, 'i'),
    )?.[0];

  const comp = bloco('CompNfse');
  if (comp) return `<?xml version="1.0" encoding="UTF-8"?>\n${comp}`;
  const nfse = bloco('Nfse') || bloco('NFSe');
  if (nfse) return `<?xml version="1.0" encoding="UTF-8"?>\n${nfse}`;
  const inf = bloco('InfNfse') || bloco('infNFSe');
  if (inf) return `<?xml version="1.0" encoding="UTF-8"?>\n${inf}`;
  if (/<[A-Za-z_]/.test(fonte) && /InfNfse|CodigoVerificacao|NFSe|CompNfse/i.test(fonte)) return fonte;
  if (/<[A-Za-z_]/.test(raw)) return raw;
  return null;
}

/** Base64 gzip do ADN (nfseXmlGZipB64) → XML. Texto que já é XML volta vazio. */
function gunzipSeXml(raw) {
  const s = String(raw ?? '').replace(/\s+/g, '');
  if (s.length < 24 || s.includes('<') || s.includes('&lt;')) return '';
  if (!/^[A-Za-z0-9+/=]+$/.test(s)) return '';
  try {
    const buf = Buffer.from(s, 'base64');
    if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
      const xml = zlib.gunzipSync(buf).toString('utf8');
      if (xml.includes('<')) return xml;
    }
    const texto = buf.toString('utf8');
    if (texto.includes('<') && /NFSe|CompNfse|InfNfse/i.test(texto)) return texto;
  } catch {
    /* não era gzip */
  }
  return '';
}

const CAMPOS_GZIP_XML = ['nfseXmlGZipB64', 'NFSeXmlGZipB64', 'xmlGZipB64', 'arquivoXml', 'ArquivoXml'];
const CAMPOS_TEXTO_XML = ['xml', 'xmlNFSe', 'nfseXml', 'NFSeXml', 'nfseProc'];

function buscarStringProfunda(obj, nomes, depth, vistos) {
  if (!obj || depth > 8 || typeof obj !== 'object') return '';
  if (vistos.has(obj)) return '';
  vistos.add(obj);
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const achou = buscarStringProfunda(item, nomes, depth + 1, vistos);
      if (achou) return achou;
    }
    return '';
  }
  for (const nome of nomes) {
    const valor = obj[nome];
    if (typeof valor === 'string' && valor.trim()) return valor;
  }
  for (const valor of Object.values(obj)) {
    if (valor && typeof valor === 'object') {
      const achou = buscarStringProfunda(valor, nomes, depth + 1, vistos);
      if (achou) return achou;
    }
  }
  return '';
}

/**
 * XML da NFS-e a partir do retorno do ADN/TipLan.
 * O emissor nacional devolve a nota em nfseXmlGZipB64, não em `xml`.
 */
function extrairXmlDeRetorno(ret) {
  if (ret == null) return null;
  if (typeof ret === 'string') {
    const texto = ret.replace(/^\uFEFF/, '').trim();
    if ((texto.startsWith('{') || texto.startsWith('[')) && texto.includes('"')) {
      try {
        return extrairXmlDeRetorno(JSON.parse(texto));
      } catch {
        /* segue como XML/texto */
      }
    }
    const gz = gunzipSeXml(texto);
    if (gz) return extrairXmlNfse(gz) || gz;
    return extrairXmlNfse(texto);
  }
  const gzip = buscarStringProfunda(ret, CAMPOS_GZIP_XML, 0, new Set());
  if (gzip) {
    const xml = gunzipSeXml(gzip);
    if (xml) return extrairXmlNfse(xml) || xml;
  }
  const cru = buscarStringProfunda(ret, CAMPOS_TEXTO_XML, 0, new Set());
  if (cru) {
    const gz = gunzipSeXml(cru);
    if (gz) return extrairXmlNfse(gz) || gz;
    const limpo = extrairXmlNfse(cru);
    if (limpo) return limpo;
  }
  return null;
}

function tagXml(xml, name) {
  const re = new RegExp(
    `<(?:[\\w.-]+:)?${name}\\b[^>]*>\\s*([^<]*?)\\s*</(?:[\\w.-]+:)?${name}>`,
    'i',
  );
  const m = String(xml ?? '').match(re);
  return m ? decodeXml(m[1]) : '';
}

function tagXmlUltimo(xml, name) {
  const re = new RegExp(
    `<(?:[\\w.-]+:)?${name}\\b[^>]*>\\s*([^<]*?)\\s*</(?:[\\w.-]+:)?${name}>`,
    'gi',
  );
  let found = '';
  let m;
  const src = String(xml ?? '');
  while ((m = re.exec(src))) {
    const t = decodeXml(m[1]);
    if (t) found = t;
  }
  return found;
}

function blocoXmlProfundo(xml, name) {
  const src = String(xml ?? '');
  const openRe = new RegExp(`<(?:[\\w.-]+:)?${name}\\b[^>]*>`, 'i');
  const open = openRe.exec(src);
  if (!open) return '';
  const tagRe = new RegExp(`<(/?)(?:[\\w.-]+:)?${name}\\b[^>]*>`, 'gi');
  tagRe.lastIndex = open.index;
  let depth = 0;
  let m;
  while ((m = tagRe.exec(src))) {
    depth += m[1] === '/' ? -1 : 1;
    if (depth === 0) return src.slice(open.index + open[0].length, m.index);
  }
  return '';
}

function blocoXml(xml, names) {
  for (const name of names) {
    const bloco = blocoXmlProfundo(xml, name);
    if (bloco) return bloco;
  }
  return '';
}

function numeroXml(raw) {
  const n = Number(String(raw ?? '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

function cidadeExibicao(raw) {
  const s = strCampo(raw);
  if (!s) return '';
  const digits = onlyDigits(s);
  if (digits.length >= 6 && digits.length <= 7 && digits === s) return '';
  return s;
}

function parteDeBloco(bloco) {
  if (!bloco) return null;
  const endBloco = blocoXml(bloco, ['Endereco', 'end', 'enderNac']) || '';
  const log =
    tagXmlUltimo(endBloco, 'Endereco') ||
    tagXml(endBloco, 'xLgr') ||
    tagXml(bloco, 'xLgr') ||
    tagXml(bloco, 'Logradouro');
  const nro = tagXml(endBloco, 'Numero') || tagXml(endBloco, 'nro') || tagXml(bloco, 'nro');
  const comp = tagXml(endBloco, 'Complemento') || tagXml(bloco, 'xCpl');
  const bairro = tagXml(endBloco, 'Bairro') || tagXml(endBloco, 'xBairro') || tagXml(bloco, 'xBairro');
  const cep = tagXml(endBloco, 'Cep') || tagXml(endBloco, 'CEP') || tagXml(bloco, 'CEP');
  const uf = tagXml(endBloco, 'Uf') || tagXml(endBloco, 'UF') || tagXml(bloco, 'UF');
  const mun = cidadeExibicao(tagXml(endBloco, 'xMun') || tagXml(bloco, 'xMun') || tagXml(endBloco, 'Municipio'));
  const endereco = formatEndereco({
    logradouro: log,
    numero: nro,
    complemento: comp,
    bairro,
    cep,
  });
  return {
    nome: tagXml(bloco, 'RazaoSocial') || tagXml(bloco, 'xNome') || tagXml(bloco, 'NomeFantasia'),
    fantasia: tagXml(bloco, 'NomeFantasia'),
    doc: tagXml(bloco, 'Cnpj') || tagXml(bloco, 'CNPJ') || tagXml(bloco, 'Cpf') || tagXml(bloco, 'CPF'),
    im: tagXml(bloco, 'InscricaoMunicipal') || tagXml(bloco, 'IM'),
    ie: tagXml(bloco, 'InscricaoEstadual'),
    tel: tagXml(bloco, 'Telefone') || tagXml(bloco, 'fone') || tagXml(bloco, 'Fone'),
    email: tagXml(bloco, 'Email'),
    endereco: endereco === '—' ? '' : endereco,
    mun,
    uf,
  };
}

function aplicarParte(meta, prefix, parte) {
  if (!parte) return;
  const put = (sufixo, val) => {
    const texto = strCampo(val);
    if (!texto || texto === '—') return;
    meta[prefix + sufixo] = texto;
  };
  put('Nome', parte.nome);
  put('Fantasia', parte.fantasia);
  put('Doc', parte.doc);
  put('Im', parte.im);
  put('Ie', parte.ie);
  put('Tel', parte.tel);
  put('Email', parte.email);
  put('Endereco', parte.endereco);
  if (parte.mun) meta[`${prefix}Municipio`] = parte.mun.toUpperCase();
  if (parte.uf) meta[`${prefix}Uf`] = parte.uf.toUpperCase();
}

function normalizarItemLista(raw) {
  const s = strCampo(raw);
  if (!s) return '';
  if (/^\d{2}\.\d{2}$/.test(s)) return s;
  const d = onlyDigits(s);
  if (d.length >= 4) {
    const item = `${d.padStart(6, '0').slice(0, 2)}.${d.padStart(6, '0').slice(2, 4)}`;
    if (!item.startsWith('00.')) return item;
  }
  return s;
}

/**
 * Meta da DANFSe a partir do cadastro (emitente, cliente, itens).
 * O XML autorizado completa o que faltar em enriquecerMetaDoXml.
 */
function montarMetaDanfse({ nota, cliente, prestador, config, itens } = {}) {
  const prest = prestador || {};
  const cli = cliente || {};
  const cfg = config || {};
  const notaRow = nota || {};
  const nomeFantasia = strCampo(prest.nome_fantasia) || strCampo(prest.nome);
  const fantasiaOk =
    nomeFantasia && nomeFantasia.toLowerCase() !== 'emitente' ? nomeFantasia : strCampo(prest.razao_social);
  const aliq = Number(cfg.aliquota_iss);
  const valor = Number(notaRow.valor_total);
  const valorIss =
    Number.isFinite(aliq) && aliq > 0 && Number.isFinite(valor) ? (valor * aliq) / 100 : null;
  return {
    prestadorNome: strCampo(prest.razao_social) || fantasiaOk,
    prestadorFantasia: fantasiaOk || strCampo(prest.razao_social),
    prestadorDoc: onlyDigits(prest.documento || prest.cnpj),
    prestadorIm: onlyDigits(cfg.inscricao_municipal || prest.inscricao_municipal),
    prestadorIe: strCampo(prest.inscricao_estadual || cfg.inscricao_estadual),
    prestadorTel: strCampo(prest.telefone_suporte || prest.telefone || prest.celular),
    prestadorEmail: strCampo(prest.email),
    prestadorEndereco: formatEndereco(prest),
    prestadorMunicipio: strCampo(prest.cidade || 'AMERICANA').toUpperCase(),
    prestadorUf: strCampo(prest.uf || prest.estado || 'SP').toUpperCase(),
    tomadorNome: strCampo(
      cli.nome || cli.razao_social || cli.nome_empresa || cli.nome_fantasia || cli.nome_cliente,
    ),
    tomadorDoc: onlyDigits(cli.cnpj) || onlyDigits(cli.documento) || onlyDigits(cli.cpf),
    tomadorIm: strCampo(cli.inscricao_municipal),
    tomadorIe: strCampo(cli.inscricao_estadual),
    tomadorTel: strCampo(cli.celular || cli.telefone),
    tomadorEmail: strCampo(cli.email),
    tomadorEndereco: formatEndereco(cli),
    tomadorMunicipio: strCampo(cli.cidade).toUpperCase(),
    tomadorUf: strCampo(cli.estado || cli.uf).toUpperCase(),
    numero: onlyDigits(notaRow.protocolo_autorizacao) || strCampo(notaRow.numero),
    serie: strCampo(notaRow.serie || cfg.serie || '1'),
    rpsNumero: strCampo(notaRow.numero),
    rpsSerie: strCampo(notaRow.serie || cfg.serie || '1'),
    rpsDataEmissao: notaRow.data_emissao,
    codigoVerificacao: strCampo(notaRow.codigo_verificacao),
    chaveAcesso: strCampo(notaRow.chave_acesso),
    discriminacao:
      strCampo(itens?.[0]?.descricao) || strCampo(cfg.descricao_servico_padrao) || 'Prestação de serviços',
    valor: notaRow.valor_total,
    aliquota: Number.isFinite(aliq) && aliq > 0 ? aliq : null,
    valorIss,
    baseCalculo: Number.isFinite(valor) ? valor : null,
    itemLista: normalizarItemLista(cfg.codigo_tributacao_nacional) || '01.07',
    competencia: strCampo(notaRow.competencia),
    dataEmissao: notaRow.data_emissao || strCampo(notaRow.data_emissao).slice(0, 10),
    documentoCobranca: strCampo(notaRow.numero) || onlyDigits(notaRow.protocolo_autorizacao),
    regimeTributario: Number(cfg.regime_tributario ?? 0) || null,
    opSimpNac: Number(cfg.op_simp_nac ?? 0) || null,
  };
}

/**
 * Enriquece meta com dados do XML autorizado (quando disponíveis).
 * Preenche prestador, tomador, serviço e tributos — não apaga cadastro com tag vazia.
 */
function enriquecerMetaDoXml(meta, xmlRaw) {
  const base = { ...(meta || {}) };
  const xml = String(xmlRaw ?? '');
  if (!xml.trim()) return base;

  const nInf = xml.match(
    /<(?:[\w.-]+:)?InfNfse[\s\S]*?<(?:[\w.-]+:)?Numero>\s*([^<]+)\s*<\/(?:[\w.-]+:)?Numero>/i,
  )?.[1];
  const nNac = tagXml(xml, 'nNFSe');
  // Não usar o primeiro <Numero> do XML: no RPS ele é o número do lote/endereço, não o da NFS-e.
  const numero = decodeXml(nInf || '') || nNac;
  if (numero) base.numero = numero;

  const codVerif =
    tagXml(xml, 'CodigoVerificacao') || tagXml(xml, 'cVerif') || tagXml(xml, 'codigoVerificacao');
  if (codVerif) base.codigoVerificacao = codVerif;

  const dataEmissao = tagXml(xml, 'DataEmissao') || tagXml(xml, 'dhEmi') || tagXml(xml, 'dhProc');
  if (dataEmissao) base.dataEmissao = dataEmissao;

  const discriminacao = tagXml(xml, 'Discriminacao') || tagXml(xml, 'xDescServ');
  if (discriminacao) base.discriminacao = discriminacao;

  const itemLista = normalizarItemLista(
    tagXml(xml, 'ItemListaServico') || tagXml(xml, 'cTribNac'),
  );
  if (itemLista) base.itemLista = itemLista;

  const valorServicos = tagXml(xml, 'ValorServicos') || tagXml(xml, 'vServ') || tagXml(xml, 'vLiq');
  const valorNum = numeroXml(valorServicos);
  if (valorNum != null) base.valor = valorNum;

  const baseCalc = numeroXml(tagXml(xml, 'BaseCalculo') || tagXml(xml, 'ValorBaseCalculo'));
  if (baseCalc != null) base.baseCalculo = baseCalc;
  else if (valorNum != null) base.baseCalculo = valorNum;

  const aliq = numeroXml(tagXml(xml, 'Aliquota') || tagXml(xml, 'pAliqAplic'));
  if (aliq != null && aliq > 0) base.aliquota = aliq;

  const vIss = numeroXml(tagXml(xml, 'ValorIss') || tagXml(xml, 'vISSQN') || tagXml(xml, 'vTotTribMun'));
  if (vIss != null) base.valorIss = vIss;

  const optanteXml = tagXml(xml, 'OptanteSimplesNacional') || tagXml(xml, 'opSimpNac');
  if (optanteXml) base.optanteSimplesNacional = optanteXml;

  aplicarParte(base, 'prestador', parteDeBloco(blocoXml(xml, ['PrestadorServico', 'emit'])));
  aplicarParte(base, 'tomador', parteDeBloco(blocoXml(xml, ['TomadorServico', 'Tomador', 'toma'])));
  return base;
}

function celulaDinheiro(v) {
  if (v == null || v === '' || v === '—') return '—';
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return moneyBr(n);
}

function celulaAliquota(v) {
  if (v == null || v === '' || v === '—') return '—';
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return '—';
  const pct = n > 0 && n < 1 ? n * 100 : n;
  return pct.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** Textos de "Outras informações" conforme regime / OptanteSimplesNacional do XML. */
function linhasOutrasInformacoesRegime(m) {
  const optante = String(m.optanteSimplesNacional ?? '').trim();
  const regime = Number(m.regimeTributario ?? 0);
  const opSimp = Number(m.opSimpNac ?? 0);
  // Prioriza XML autorizado; senão CRT/op_simp do emitente
  const isSimples =
    optante === '1' ||
    (!optante && (regime === 1 || regime === 2 || opSimp === 2 || opSimp === 3 || opSimp === 4));

  if (isSimples) {
    return [
      'O ISS desta NFS-e deverá ser recolhido através do Documento de Arrecadação do Simples Nacional.',
      '(*) Documento emitido por ME ou EPP optante pelo SIMPLES NACIONAL.',
      'Esta NFS-e não gera crédito.',
    ];
  }
  return [
    'Documento emitido por contribuinte do Regime Normal (não optante pelo Simples Nacional).',
    'O ISS, quando devido, deve ser recolhido conforme legislação municipal aplicável.',
    'Esta NFS-e não gera crédito de ISS ao tomador por esta via.',
  ];
}

const DESCRICAO_ITEM_LISTA = {
  '01.07':
    '01.07 - Suporte técnico em informática, inclusive instalação, configuração e manutenção de programas de computação e de bancos de dados.',
  '01.01': '01.01 - Análise e desenvolvimento de sistemas.',
  '01.02': '01.02 - Programação.',
  '01.03': '01.03 - Processamento, armazenamento ou hospedagem de dados, textos, imagens, vídeos, páginas eletrônicas, aplicativos e sistemas de informação, entre outros formatos, e congêneres.',
  '01.04': '01.04 - Elaboração de programas de computadores, inclusive de jogos eletrônicos, independentemente da arquitetura construtiva da máquina em que o programa será executado, incluindo tablets, smartphones e congêneres.',
  '01.05': '01.05 - Licenciamento ou cessão de direito de uso de programas de computação.',
  '01.06': '01.06 - Assessoria e consultoria em informática.',
};

function descricaoItemLista(codigo) {
  const c = String(codigo ?? '').trim();
  if (DESCRICAO_ITEM_LISTA[c]) return DESCRICAO_ITEM_LISTA[c];
  return c ? `${c} - Serviço municipal` : '—';
}

/**
 * Layout tipográfico alinhado à NFS-e impressa do portal Americana (Nota da Cidade).
 */
function buildDanfseHtml(metaIn) {
  const m = metaIn || {};
  const numero = m.numero || '—';
  const dataHora = formatDataHoraBr(m.dataEmissao);
  const codVerif = m.codigoVerificacao || '—';
  const valor = moneyBr(m.valor);
  const disc = m.discriminacao || 'Prestação de serviços';
  const itemCod = m.itemLista || '01.07';
  const itemDesc = m.itemListaDescricao || descricaoItemLista(itemCod);
  const rpsNum = m.rpsNumero || '';
  const rpsSerie = m.rpsSerie || m.serie || '1';
  const rpsData = m.rpsDataEmissao ? formatDataHoraBr(m.rpsDataEmissao) : dataHora;

  const prestEnd = m.prestadorEndereco || formatEndereco(m.prestador || {});
  const tomEnd = m.tomadorEndereco || formatEndereco(m.tomador || {});

  const outras = [
    'Esta NFS-e foi emitida com respaldo da Lei nº 4.930/2009 e no Decreto nº 8.250/2009.',
    ...linhasOutrasInformacoesRegime(m),
  ];
  if (rpsNum) {
    outras.push(
      `Esta NFS-e substitui o RPS Nº ${rpsNum} Série ${rpsSerie}, emitido em ${rpsData}.`,
    );
  }
  if (m.outrasInformacoes) {
    outras.push(String(m.outrasInformacoes));
  }

  let logoSrc = '';
  try {
    logoSrc = require('../../../utils/azoupLogoDataUri');
  } catch {
    logoSrc = '';
  }
  const logoCell = logoSrc
    ? `<td class="pad2 br" style="width:52px;vertical-align:middle"><img src="${logoSrc}" alt="Azoup" width="44" height="44" style="display:block;width:44px;height:44px;border-radius:50%;object-fit:cover"/></td>`
    : '';

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8"/>
<meta http-equiv="Content-Type" content="text/html; charset=utf-8"/>
<title>NFS-e ${escapeHtml(numero)} — Americana</title>
<style>
  @page { size: A4; margin: 10mm; }
  * { box-sizing: border-box; }
  body {
    font-family: Arial, Helvetica, sans-serif;
    color: #000;
    margin: 0;
    padding: 8px;
    font-size: 10px;
    line-height: 1.25;
    background: #fff;
  }
  .page { max-width: 190mm; margin: 0 auto; border: 1.5px solid #000; }
  table { width: 100%; border-collapse: collapse; }
  td, th { vertical-align: top; }
  .b { border: 1px solid #000; }
  .bb { border-bottom: 1px solid #000; }
  .br { border-right: 1px solid #000; }
  .pad { padding: 4px 6px; }
  .pad2 { padding: 6px 8px; }
  .center { text-align: center; }
  .right { text-align: right; }
  .bold { font-weight: 700; }
  .tiny { font-size: 8px; }
  .small { font-size: 9px; }
  .lbl { font-size: 8px; color: #222; font-weight: 700; text-transform: uppercase; letter-spacing: 0.02em; }
  .val { font-size: 11px; font-weight: 700; }
  .header-title { font-size: 13px; font-weight: 800; letter-spacing: 0.04em; }
  .header-sub { font-size: 11px; font-weight: 700; }
  .section {
    background: #e8e8e8;
    font-size: 10px;
    font-weight: 800;
    text-align: center;
    padding: 3px 6px;
    border-top: 1px solid #000;
    border-bottom: 1px solid #000;
    letter-spacing: 0.06em;
  }
  .grid-2 td { width: 50%; }
  .muted { color: #333; font-weight: 400; }
  .total-bar {
    font-size: 13px;
    font-weight: 800;
    text-align: right;
    padding: 8px 10px;
    border-top: 2px solid #000;
  }
  .noprint { margin-top: 12px; text-align: center; }
  button {
    padding: 10px 18px;
    font-size: 14px;
    cursor: pointer;
    background: #1a3a4a;
    color: #fff;
    border: 0;
    border-radius: 4px;
  }
  @media print {
    body { padding: 0; }
    .noprint { display: none !important; }
    .page { border: 1.5px solid #000; }
  }
</style>
</head>
<body>
<div class="page">
  <!-- Cabeçalho -->
  <table>
    <tr>
      ${logoCell}
      <td class="pad2 br" style="width:62%">
        <div class="tiny">SECRETARIA MUNICIPAL DE FAZENDA</div>
        <div class="header-title">NOTA FISCAL DE SERVIÇOS ELETRÔNICA - NFS-e</div>
        <div class="header-sub">- NOTA DA CIDADE -</div>
        <div class="bold" style="margin-top:4px">MUNICÍPIO DE AMERICANA</div>
      </td>
      <td class="pad2" style="width:38%">
        <table>
          <tr>
            <td class="lbl">Número da Nota</td>
            <td class="val right">${escapeHtml(numero)}</td>
          </tr>
          <tr>
            <td class="lbl">Data e Hora de Emissão</td>
            <td class="val right">${escapeHtml(dataHora)}</td>
          </tr>
          <tr>
            <td class="lbl">Código de Verificação</td>
            <td class="val right">${escapeHtml(codVerif)}</td>
          </tr>
        </table>
      </td>
    </tr>
  </table>

  <div class="section">PRESTADOR DE SERVIÇOS</div>
  <table>
    <tr>
      <td class="pad br bb" style="width:34%">
        <div class="lbl">CPF/CNPJ</div>
        <div class="val">${escapeHtml(formatCpfCnpj(m.prestadorDoc))}</div>
      </td>
      <td class="pad br bb" style="width:22%">
        <div class="lbl">Inscrição Municipal</div>
        <div class="val">${escapeHtml(m.prestadorIm || '—')}</div>
      </td>
      <td class="pad bb" style="width:44%">
        <div class="lbl">Inscrição Estadual</div>
        <div class="val">${escapeHtml(m.prestadorIe || '—')}</div>
      </td>
    </tr>
    <tr>
      <td class="pad bb" colspan="3">
        <div class="lbl">Nome/Razão Social</div>
        <div class="val">${escapeHtml(m.prestadorNome || '—')}</div>
      </td>
    </tr>
    <tr>
      <td class="pad br bb" colspan="2">
        <div class="lbl">Nome Fantasia</div>
        <div class="val">${escapeHtml(m.prestadorFantasia || m.prestadorNome || '—')}</div>
      </td>
      <td class="pad bb">
        <div class="lbl">Tel.</div>
        <div class="val">${escapeHtml(m.prestadorTel || '—')}</div>
      </td>
    </tr>
    <tr>
      <td class="pad bb" colspan="3">
        <div class="lbl">Endereço</div>
        <div class="val">${escapeHtml(prestEnd)}</div>
      </td>
    </tr>
    <tr>
      <td class="pad br" style="width:40%">
        <div class="lbl">Município</div>
        <div class="val">${escapeHtml(m.prestadorMunicipio || 'AMERICANA')}</div>
      </td>
      <td class="pad br" style="width:12%">
        <div class="lbl">UF</div>
        <div class="val">${escapeHtml(m.prestadorUf || 'SP')}</div>
      </td>
      <td class="pad">
        <div class="lbl">E-mail</div>
        <div class="val">${escapeHtml(m.prestadorEmail || '—')}</div>
      </td>
    </tr>
  </table>

  <div class="section">TOMADOR DE SERVIÇOS</div>
  <table>
    <tr>
      <td class="pad br bb" style="width:34%">
        <div class="lbl">CPF/CNPJ</div>
        <div class="val">${escapeHtml(formatCpfCnpj(m.tomadorDoc))}</div>
      </td>
      <td class="pad br bb" style="width:22%">
        <div class="lbl">Inscrição Municipal</div>
        <div class="val">${escapeHtml(m.tomadorIm || '—')}</div>
      </td>
      <td class="pad bb" style="width:44%">
        <div class="lbl">Inscrição Estadual</div>
        <div class="val">${escapeHtml(m.tomadorIe || '—')}</div>
      </td>
    </tr>
    <tr>
      <td class="pad bb" colspan="3">
        <div class="lbl">Nome/Razão Social</div>
        <div class="val">${escapeHtml(m.tomadorNome || '—')}</div>
      </td>
    </tr>
    <tr>
      <td class="pad bb" colspan="2">
        <div class="lbl">Endereço</div>
        <div class="val">${escapeHtml(tomEnd)}</div>
      </td>
      <td class="pad bb">
        <div class="lbl">Tel.</div>
        <div class="val">${escapeHtml(m.tomadorTel || '—')}</div>
      </td>
    </tr>
    <tr>
      <td class="pad br" style="width:40%">
        <div class="lbl">Município</div>
        <div class="val">${escapeHtml(m.tomadorMunicipio || '—')}</div>
      </td>
      <td class="pad br" style="width:12%">
        <div class="lbl">UF</div>
        <div class="val">${escapeHtml(m.tomadorUf || '—')}</div>
      </td>
      <td class="pad">
        <div class="lbl">E-mail</div>
        <div class="val">${escapeHtml(m.tomadorEmail || '—')}</div>
      </td>
    </tr>
  </table>

  <div class="section">DISCRIMINAÇÃO DOS SERVIÇOS</div>
  <div class="pad2" style="min-height:48px;white-space:pre-wrap">${escapeHtml(disc)}</div>
  <div class="pad2 right bold" style="border-top:1px solid #000">
    Líquido a Receber R$ ${escapeHtml(valor)}
  </div>

  <table>
    <tr>
      <th class="pad bb br tiny">Documento</th>
      <th class="pad bb br tiny">Parcela</th>
      <th class="pad bb br tiny">Valor</th>
      <th class="pad bb tiny">Vencimento</th>
    </tr>
    <tr>
      <td class="pad br">${escapeHtml(m.documentoCobranca || rpsNum || numero)}</td>
      <td class="pad br center">1</td>
      <td class="pad br">R$ ${escapeHtml(valor)}</td>
      <td class="pad">${escapeHtml(m.vencimento || dataHora.split(' ')[0] || '—')}</td>
    </tr>
  </table>

  <div class="pad2 tiny muted" style="border-top:1px solid #000">
    Valor aproximado dos Tributos — Lei nº 12.741/12 (quando informado pela fonte IBPT).
  </div>

  <div class="section">CÓDIGO DO SERVIÇO</div>
  <div class="pad2 bold">${escapeHtml(itemDesc)}</div>
  <table>
    <tr>
      <th class="pad bb br tiny">Deduções (R$)</th>
      <th class="pad bb br tiny">Desconto Incond. (R$)</th>
      <th class="pad bb br tiny">Base de Cálculo (R$)</th>
      <th class="pad bb br tiny">Alíquota (%)</th>
      <th class="pad bb br tiny">Valor do ISS (R$)</th>
      <th class="pad bb tiny">Crédito p/ IPTU (R$)</th>
    </tr>
    <tr>
      <td class="pad br center">${escapeHtml(celulaDinheiro(m.valorDeducoes ?? 0))}</td>
      <td class="pad br center">${escapeHtml(celulaDinheiro(m.valorDesconto ?? 0))}</td>
      <td class="pad br center">${escapeHtml(celulaDinheiro(m.baseCalculo))}</td>
      <td class="pad br center">${escapeHtml(celulaAliquota(m.aliquota))}</td>
      <td class="pad br center">${escapeHtml(celulaDinheiro(m.valorIss))}</td>
      <td class="pad center">${escapeHtml(celulaDinheiro(m.creditoIptu ?? 0))}</td>
    </tr>
  </table>

  <div class="section">OUTRAS INFORMAÇÕES</div>
  <div class="pad2 small">
    ${outras.map((l) => `- ${escapeHtml(l)}`).join('<br/>')}
  </div>

  <div class="total-bar">VALOR TOTAL DA NOTA = R$ ${escapeHtml(valor)}</div>
</div>

<p class="noprint tiny muted" style="max-width:190mm;margin:8px auto;text-align:center">
  Autenticidade: nfse.americana.sp.gov.br › Verifique a Autenticidade
  (CNPJ do prestador, número da NFS-e e código de verificação).
</p>
<p class="noprint"><button type="button" onclick="window.print()">Imprimir / Salvar PDF</button></p>
</body>
</html>`;
}

/**
 * DANFSe em PDF no layout "Nota da Cidade" (Americana) — mesmo desenho do HTML/foto.
 */
function buildDanfsePdfBuffer(metaIn) {
  const { jsPDF } = require('jspdf');
  const m = metaIn || {};
  const numero = String(m.numero || '—');
  const dataHora = formatDataHoraBr(m.dataEmissao);
  const codVerif = String(m.codigoVerificacao || '—');
  const valor = moneyBr(m.valor);
  const disc = String(m.discriminacao || 'Prestação de serviços');
  const itemCod = m.itemLista || '01.07';
  const itemDesc = m.itemListaDescricao || descricaoItemLista(itemCod);
  const rpsNum = m.rpsNumero || '';
  const rpsSerie = m.rpsSerie || m.serie || '1';
  const rpsData = m.rpsDataEmissao ? formatDataHoraBr(m.rpsDataEmissao) : dataHora;
  const prestEnd = m.prestadorEndereco || formatEndereco(m.prestador || {});
  const tomEnd = m.tomadorEndereco || formatEndereco(m.tomador || {});
  const venc =
    m.vencimento ||
    (dataHora.includes(' ') ? dataHora.split(' ')[0] : dataHora) ||
    '—';

  const outras = [
    'Esta NFS-e foi emitida com respaldo da Lei nº 4.930/2009 e no Decreto nº 8.250/2009.',
    ...linhasOutrasInformacoesRegime(m),
  ];
  if (rpsNum) {
    outras.push(`Esta NFS-e substitui o RPS Nº ${rpsNum} Série ${rpsSerie}, emitido em ${rpsData}.`);
  }
  if (m.outrasInformacoes) outras.push(String(m.outrasInformacoes));

  const pdf = new jsPDF({ unit: 'mm', format: 'a4', orientation: 'portrait' });
  const pageW = pdf.internal.pageSize.getWidth();
  const pageH = pdf.internal.pageSize.getHeight();
  const outer = 8;
  const x0 = outer;
  const x1 = pageW - outer;
  const w = x1 - x0;
  let y = outer;

  const stroke = () => {
    pdf.setDrawColor(0);
    pdf.setLineWidth(0.25);
  };
  const box = (x, yy, ww, hh, style = 'S') => {
    stroke();
    pdf.rect(x, yy, ww, hh, style);
  };
  const fillGray = (x, yy, ww, hh) => {
    pdf.setFillColor(232, 232, 232);
    stroke();
    pdf.rect(x, yy, ww, hh, 'FD');
  };
  const lbl = (txt, x, yy, maxWidth) => {
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(6.5);
    pdf.setTextColor(34, 34, 34);
    const lines = pdf.splitTextToSize(String(txt || '').toUpperCase(), maxWidth);
    pdf.text(lines, x, yy);
    return lines.length * 2.2;
  };
  const val = (txt, x, yy, maxWidth, opts = {}) => {
    pdf.setFont('helvetica', opts.bold === false ? 'normal' : 'bold');
    pdf.setFontSize(opts.size || 9);
    pdf.setTextColor(0, 0, 0);
    const lines = pdf.splitTextToSize(String(txt ?? '—'), maxWidth);
    pdf.text(lines, x, yy);
    return lines.length * ((opts.size || 9) * 0.4 + 0.6);
  };
  const sectionBar = (title) => {
    const h = 6;
    fillGray(x0, y, w, h);
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(8.5);
    pdf.setTextColor(0, 0, 0);
    pdf.text(String(title), pageW / 2, y + 4.1, { align: 'center' });
    y += h;
  };
  const cellPad = 1.6;
  const fieldCell = (label, value, x, yy, ww, hh) => {
    box(x, yy, ww, hh);
    lbl(label, x + cellPad, yy + 3, ww - cellPad * 2);
    val(value, x + cellPad, yy + 6.2, ww - cellPad * 2, { size: 9 });
  };
  const textHeight = (txt, maxWidth, size = 9) => {
    pdf.setFontSize(size);
    const lines = pdf.splitTextToSize(String(txt ?? ''), maxWidth);
    return Math.max(1, lines.length) * (size * 0.4 + 0.6);
  };

  // —— Cabeçalho ——
  const headerH = 22;
  const logoW = 16;
  let logoOk = false;
  try {
    const logoSrc = require('../../../utils/azoupLogoDataUri');
    if (typeof logoSrc === 'string' && logoSrc.startsWith('data:image')) {
      const b64 = logoSrc.replace(/^data:image\/\w+;base64,/, '');
      pdf.addImage(b64, 'PNG', x0 + 1.5, y + 3, 13, 13);
      logoOk = true;
    }
  } catch {
    /* sem logo */
  }
  box(x0, y, logoW, headerH);
  const midW = w * 0.55;
  const rightW = w - logoW - midW;
  box(x0 + logoW, y, midW, headerH);
  box(x0 + logoW + midW, y, rightW, headerH);

  pdf.setFont('helvetica', 'normal');
  pdf.setFontSize(6.5);
  pdf.text('SECRETARIA MUNICIPAL DE FAZENDA', x0 + logoW + 2.5, y + 4.5);
  pdf.setFont('helvetica', 'bold');
  pdf.setFontSize(9.5);
  const titleLines = pdf.splitTextToSize('NOTA FISCAL DE SERVIÇOS ELETRÔNICA - NFS-e', midW - 5);
  pdf.text(titleLines, x0 + logoW + 2.5, y + 8.5);
  pdf.setFontSize(8.5);
  pdf.text('- NOTA DA CIDADE -', x0 + logoW + 2.5, y + 14.5);
  pdf.setFontSize(8);
  pdf.text('MUNICÍPIO DE AMERICANA', x0 + logoW + 2.5, y + 18.5);

  const rx = x0 + logoW + midW;
  const metaRows = [
    ['NÚMERO DA NOTA', numero],
    ['DATA E HORA DE EMISSÃO', dataHora],
    ['CÓDIGO DE VERIFICAÇÃO', codVerif],
  ];
  const rh = headerH / 3;
  metaRows.forEach((row, i) => {
    const yy = y + i * rh;
    if (i > 0) {
      stroke();
      pdf.line(rx, yy, rx + rightW, yy);
    }
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(5.8);
    pdf.text(row[0], rx + 1.5, yy + 2.6);
    pdf.setFontSize(8);
    pdf.text(String(row[1]), rx + rightW - 1.5, yy + 5.4, { align: 'right' });
  });
  y += headerH;

  // —— Prestador ——
  sectionBar('PRESTADOR DE SERVIÇOS');
  const pRow1 = 10;
  const c1 = w * 0.34;
  const c2 = w * 0.22;
  const c3 = w - c1 - c2;
  fieldCell('CPF/CNPJ', formatCpfCnpj(m.prestadorDoc), x0, y, c1, pRow1);
  fieldCell('Inscrição Municipal', m.prestadorIm || '—', x0 + c1, y, c2, pRow1);
  fieldCell('Inscrição Estadual', m.prestadorIe || '—', x0 + c1 + c2, y, c3, pRow1);
  y += pRow1;

  const pNomeH = Math.max(9, 5 + textHeight(m.prestadorNome || '—', w - 4, 9));
  box(x0, y, w, pNomeH);
  lbl('Nome/Razão Social', x0 + cellPad, y + 3, w - 4);
  val(m.prestadorNome || '—', x0 + cellPad, y + 6.2, w - 4);
  y += pNomeH;

  const fantW = w * 0.66;
  const telW = w - fantW;
  const pFantH = Math.max(9, 5 + textHeight(m.prestadorFantasia || m.prestadorNome || '—', fantW - 4, 9));
  fieldCell('Nome Fantasia', m.prestadorFantasia || m.prestadorNome || '—', x0, y, fantW, pFantH);
  fieldCell('Tel.', m.prestadorTel || '—', x0 + fantW, y, telW, pFantH);
  y += pFantH;

  const pEndH = Math.max(9, 5 + textHeight(prestEnd, w - 4, 9));
  box(x0, y, w, pEndH);
  lbl('Endereço', x0 + cellPad, y + 3, w - 4);
  val(prestEnd, x0 + cellPad, y + 6.2, w - 4);
  y += pEndH;

  const munW = w * 0.4;
  const ufW = w * 0.12;
  const emW = w - munW - ufW;
  const pMunH = 10;
  fieldCell('Município', m.prestadorMunicipio || 'AMERICANA', x0, y, munW, pMunH);
  fieldCell('UF', m.prestadorUf || 'SP', x0 + munW, y, ufW, pMunH);
  fieldCell('E-mail', m.prestadorEmail || '—', x0 + munW + ufW, y, emW, pMunH);
  y += pMunH;

  // —— Tomador ——
  sectionBar('TOMADOR DE SERVIÇOS');
  fieldCell('CPF/CNPJ', formatCpfCnpj(m.tomadorDoc), x0, y, c1, pRow1);
  fieldCell('Inscrição Municipal', m.tomadorIm || '—', x0 + c1, y, c2, pRow1);
  fieldCell('Inscrição Estadual', m.tomadorIe || '—', x0 + c1 + c2, y, c3, pRow1);
  y += pRow1;

  const tNomeH = Math.max(9, 5 + textHeight(m.tomadorNome || '—', w - 4, 9));
  box(x0, y, w, tNomeH);
  lbl('Nome/Razão Social', x0 + cellPad, y + 3, w - 4);
  val(m.tomadorNome || '—', x0 + cellPad, y + 6.2, w - 4);
  y += tNomeH;

  const tomEndW = w * 0.72;
  const tomTelW = w - tomEndW;
  const tEndH = Math.max(9, 5 + textHeight(tomEnd, tomEndW - 4, 9));
  box(x0, y, tomEndW, tEndH);
  lbl('Endereço', x0 + cellPad, y + 3, tomEndW - 4);
  val(tomEnd, x0 + cellPad, y + 6.2, tomEndW - 4);
  fieldCell('Tel.', m.tomadorTel || '—', x0 + tomEndW, y, tomTelW, tEndH);
  y += tEndH;

  fieldCell('Município', m.tomadorMunicipio || '—', x0, y, munW, pMunH);
  fieldCell('UF', m.tomadorUf || '—', x0 + munW, y, ufW, pMunH);
  fieldCell('E-mail', m.tomadorEmail || '—', x0 + munW + ufW, y, emW, pMunH);
  y += pMunH;

  // —— Discriminação ——
  sectionBar('DISCRIMINAÇÃO DOS SERVIÇOS');
  const discH = Math.max(14, 6 + textHeight(disc, w - 4, 9));
  box(x0, y, w, discH);
  val(disc, x0 + cellPad, y + 4.5, w - 4, { bold: false, size: 9 });
  y += discH;
  const liqH = 7;
  box(x0, y, w, liqH);
  pdf.setFont('helvetica', 'bold');
  pdf.setFontSize(9);
  pdf.text(`Líquido a Receber R$ ${valor}`, x1 - cellPad, y + 4.6, { align: 'right' });
  y += liqH;

  // Tabela cobrança
  const th = 6;
  const td = 7;
  const cols = [w * 0.28, w * 0.18, w * 0.27, w * 0.27];
  const headers = ['Documento', 'Parcela', 'Valor', 'Vencimento'];
  const values = [
    String(m.documentoCobranca || rpsNum || numero),
    '1',
    `R$ ${valor}`,
    String(venc),
  ];
  let cx = x0;
  headers.forEach((h, i) => {
    box(cx, y, cols[i], th);
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(6.5);
    pdf.text(h, cx + cols[i] / 2, y + 4, { align: 'center' });
    cx += cols[i];
  });
  y += th;
  cx = x0;
  values.forEach((v, i) => {
    box(cx, y, cols[i], td);
    pdf.setFont('helvetica', i === 1 ? 'bold' : 'normal');
    pdf.setFontSize(8.5);
    pdf.text(v, cx + cols[i] / 2, y + 4.6, { align: 'center' });
    cx += cols[i];
  });
  y += td;

  const tipH = 6;
  box(x0, y, w, tipH);
  pdf.setFont('helvetica', 'normal');
  pdf.setFontSize(6);
  pdf.setTextColor(51, 51, 51);
  pdf.text(
    'Valor aproximado dos Tributos — Lei nº 12.741/12 (quando informado pela fonte IBPT).',
    x0 + cellPad,
    y + 3.8,
  );
  pdf.setTextColor(0, 0, 0);
  y += tipH;

  // —— Código do serviço ——
  sectionBar('CÓDIGO DO SERVIÇO');
  const codH = Math.max(8, 4 + textHeight(itemDesc, w - 4, 8.5));
  box(x0, y, w, codH);
  val(itemDesc, x0 + cellPad, y + 4, w - 4, { size: 8.5 });
  y += codH;

  const taxHeaders = [
    'Deduções (R$)',
    'Desconto Incond. (R$)',
    'Base de Cálculo (R$)',
    'Alíquota (%)',
    'Valor do ISS (R$)',
    'Crédito p/ IPTU (R$)',
  ];
  const taxVals = [
    celulaDinheiro(m.valorDeducoes ?? 0),
    celulaDinheiro(m.valorDesconto ?? 0),
    celulaDinheiro(m.baseCalculo),
    celulaAliquota(m.aliquota),
    celulaDinheiro(m.valorIss),
    celulaDinheiro(m.creditoIptu ?? 0),
  ];
  const tw = w / 6;
  const taxTh = 7;
  const taxTd = 6.5;
  cx = x0;
  taxHeaders.forEach((h, i) => {
    box(cx, y, tw, taxTh);
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(5.5);
    const hl = pdf.splitTextToSize(h, tw - 1.5);
    pdf.text(hl, cx + tw / 2, y + (hl.length > 1 ? 2.4 : 4.2), { align: 'center' });
    cx += tw;
  });
  y += taxTh;
  cx = x0;
  taxVals.forEach((v) => {
    box(cx, y, tw, taxTd);
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(8);
    pdf.text(v, cx + tw / 2, y + 4.2, { align: 'center' });
    cx += tw;
  });
  y += taxTd;

  // —— Outras informações ——
  sectionBar('OUTRAS INFORMAÇÕES');
  const outrasTxt = outras.map((l) => `- ${l}`).join('\n');
  const outH = Math.max(16, 5 + textHeight(outrasTxt, w - 4, 7.5));
  box(x0, y, w, outH);
  pdf.setFont('helvetica', 'normal');
  pdf.setFontSize(7.5);
  pdf.text(pdf.splitTextToSize(outrasTxt, w - 4), x0 + cellPad, y + 4);
  y += outH;

  const totH = 8;
  box(x0, y, w, totH);
  pdf.setFont('helvetica', 'bold');
  pdf.setFontSize(11);
  pdf.text(`VALOR TOTAL DA NOTA = R$ ${valor}`, x1 - cellPad, y + 5.3, { align: 'right' });
  y += totH;

  // Moldura externa envolvendo todo o conteúdo
  stroke();
  pdf.setLineWidth(0.55);
  pdf.rect(x0, outer, w, y - outer);

  y += 4;
  pdf.setFont('helvetica', 'normal');
  pdf.setFontSize(6.5);
  pdf.setTextColor(80, 80, 80);
  const auth =
    'Autenticidade: nfse.americana.sp.gov.br › Verifique a Autenticidade (CNPJ do prestador, número da NFS-e e código de verificação).';
  pdf.text(pdf.splitTextToSize(auth, w), pageW / 2, y, { align: 'center' });

  void logoOk;
  void pageH;

  return Buffer.from(pdf.output('arraybuffer'));
}

function xmlParaGuardar(xmlRaw) {
  const limpo = extrairXmlDeRetorno(xmlRaw) || (typeof xmlRaw === 'string' ? extrairXmlNfse(xmlRaw) : null);
  if (limpo && /<[A-Za-z_]/.test(limpo)) return limpo;
  return '';
}

/** O upload do Storage devolve { error } e não lança. Sem essa checagem o arquivo “some”. */
async function enviarXmlBucket(admin, path, body) {
  const opts = { contentType: 'application/xml', upsert: true };
  try {
    const res = await admin.storage.from('nfe_xmls').upload(path, body, opts);
    if (!res?.error) return true;
    console.warn('[nfse] upload xml', path, res.error.message);
  } catch (e) {
    console.warn('[nfse] upload xml', path, e?.message || e);
  }
  try {
    await admin.storage.from('nfe_xmls').remove([path]);
  } catch {
    /* tenta de novo em seguida */
  }
  try {
    const res = await admin.storage.from('nfe_xmls').upload(path, body, opts);
    if (!res?.error) return true;
    console.warn('[nfse] upload xml retry', path, res.error.message);
  } catch (e) {
    console.warn('[nfse] upload xml retry', path, e?.message || e);
  }
  return false;
}

/**
 * Cópia de segurança do XML autorizado: coluna da nota + arquivo privado em nfe_xmls.
 * O caminho estável é {userId}/{notaId}.xml; a chave fiscal fica como segundo arquivo.
 */
async function persistirXmlNfse(admin, { userId, notaId, chave, xmlRaw }) {
  const xml = xmlParaGuardar(xmlRaw);
  if (!xml || !admin) return { xml_autorizado: xml || null, xml_storage_path: null };

  const uid = String(userId || '').trim();
  const paths = [];
  if (uid && notaId) paths.push(`${uid}/${notaId}.xml`);
  const fileKey = String(chave || '').replace(/[^\w.-]+/g, '_');
  if (uid && fileKey) {
    const porChave = `${uid}/${fileKey}.xml`;
    if (!paths.includes(porChave)) paths.push(porChave);
  }

  const body = Buffer.from(xml, 'utf8');
  let xmlPath = null;
  for (const path of paths) {
    const ok = await enviarXmlBucket(admin, path, body);
    if (ok && !xmlPath) xmlPath = path;
  }
  if (!xmlPath && paths.length) {
    console.warn('[nfse] XML não entrou no storage', notaId || fileKey);
  }

  if (notaId) {
    const { error } = await admin.from('nota_fiscal').update({ xml_autorizado: xml }).eq('id', notaId);
    if (error) console.warn('[nfse] gravar xml_autorizado:', error.message);
  }

  return { xml_autorizado: xml, xml_storage_path: xmlPath };
}

/**
 * Grava XML + DANFSe PDF no Storage e devolve URLs/paths.
 * Mantém HTML só para preview interno (não é o artefato principal).
 */
async function salvarArtefatosNfseAbrasf({ admin, userId, notaId, chave, xmlRaw, meta }) {
  const guardado = await persistirXmlNfse(admin, { userId, notaId, chave, xmlRaw });
  const xmlLimpo = guardado.xml_autorizado;
  const fileKey = String(chave || `nfse-${Date.now()}`).replace(/[^\w.-]+/g, '_');
  let danfeUrl = null;
  let danfePath = null;
  const xmlPath = guardado.xml_storage_path;

  const metaFull = enriquecerMetaDoXml(meta, xmlLimpo || xmlRaw);
  const html = buildDanfseHtml(metaFull);
  let pdfBuf = null;
  try {
    pdfBuf = buildDanfsePdfBuffer(metaFull);
  } catch (e) {
    console.warn('[nfse] build danfe pdf:', e?.message || e);
  }

  danfePath = `${userId}/${fileKey}.pdf`;
  const legacyHtmlPath = `${userId}/${fileKey}.html`;
  try {
    try {
      await admin.storage.from('nota_fiscal_danfe').remove([danfePath, legacyHtmlPath]);
    } catch {
      /* ignore */
    }
    if (pdfBuf && pdfBuf.length) {
      const { error } = await admin.storage
        .from('nota_fiscal_danfe')
        .upload(danfePath, pdfBuf, {
          contentType: 'application/pdf',
          upsert: true,
          cacheControl: '60',
        });
      if (!error) {
        const { data: pub } = admin.storage.from('nota_fiscal_danfe').getPublicUrl(danfePath);
        danfeUrl = pub?.publicUrl || null;
        if (danfeUrl) {
          danfeUrl = `${danfeUrl}${danfeUrl.includes('?') ? '&' : '?'}v=${Date.now()}`;
        }
      } else {
        console.warn('[nfse] upload danfe pdf:', error.message);
        danfePath = null;
      }
    } else {
      danfePath = null;
    }
  } catch (e) {
    console.warn('[nfse] upload danfe pdf:', e?.message || e);
    danfePath = null;
  }

  // Fallback: se PDF falhar, grava HTML (e-mail ainda tenta gerar PDF na hora do envio).
  if (!danfePath) {
    danfePath = legacyHtmlPath;
    try {
      const { error } = await admin.storage
        .from('nota_fiscal_danfe')
        .upload(danfePath, Buffer.from(html, 'utf8'), {
          contentType: 'text/html;charset=utf-8',
          upsert: true,
          cacheControl: '60',
        });
      if (!error) {
        const { data: pub } = admin.storage.from('nota_fiscal_danfe').getPublicUrl(danfePath);
        danfeUrl = pub?.publicUrl || null;
        if (danfeUrl) {
          danfeUrl = `${danfeUrl}${danfeUrl.includes('?') ? '&' : '?'}v=${Date.now()}`;
        }
      } else {
        console.warn('[nfse] upload danfe html fallback:', error.message);
        danfePath = null;
      }
    } catch (e) {
      console.warn('[nfse] upload danfe html fallback:', e?.message || e);
      danfePath = null;
    }
  }

  return {
    xml_autorizado: xmlLimpo,
    danfe_url: danfeUrl,
    danfe_storage_path: danfePath,
    xml_storage_path: xmlPath,
    html,
    pdf: pdfBuf,
  };
}

module.exports = {
  extrairXmlNfse,
  extrairXmlDeRetorno,
  gunzipSeXml,
  buildDanfseHtml,
  buildDanfsePdfBuffer,
  enriquecerMetaDoXml,
  montarMetaDanfse,
  formatCpfCnpj,
  formatEndereco,
  salvarArtefatosNfseAbrasf,
  persistirXmlNfse,
};
