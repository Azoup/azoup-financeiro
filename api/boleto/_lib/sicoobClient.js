const dns = require('dns');
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');
const { decrypt } = require('../../nfe/_lib/crypto');
const { camposMultaJurosSicoob } = require('./boletoEncargos');

function onlyDigits(value) {
  return String(value ?? '').replace(/\D/g, '');
}

function textoSemAcento(value, fallback) {
  const base = String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    // Banco rejeita apóstrofo (ex.: Santa Barbara D'Oeste → DOeste).
    .replace(/[''`´’]/g, '')
    .replace(/[^A-Za-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return base || fallback;
}

function authUrl(ambiente) {
  if (ambiente === 'sandbox') {
    return 'https://sandbox.sicoob.com.br/auth/realms/cooperado/protocol/openid-connect/token';
  }
  return 'https://auth.sicoob.com.br/auth/realms/cooperado/protocol/openid-connect/token';
}

function apiBaseUrl(ambiente) {
  if (ambiente === 'sandbox') {
    return 'https://sandbox.sicoob.com.br/sicoob/sandbox/cobranca-bancaria/v3';
  }
  return 'https://api.sicoob.com.br/cobranca-bancaria/v3';
}

async function downloadCertToTemp(admin, storagePath) {
  const { data, error } = await admin.storage.from('empresa_certificados').download(storagePath);
  if (error || !data) throw new Error('Não foi possível baixar o certificado A1.');
  const tmp = path.join(os.tmpdir(), `cert-sicoob-${Date.now()}.pfx`);
  const buf = Buffer.from(await data.arrayBuffer());
  fs.writeFileSync(tmp, buf);
  return tmp;
}

function cleanupCert(certPath) {
  try {
    if (certPath) fs.unlinkSync(certPath);
  } catch {
    /* ignore */
  }
}

/** O portal do Sicoob lista IPv4. Sem isso o Node pode sair em IPv6 e o gateway responde 403. */
function lookupIpv4(hostname, options, callback) {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  dns.lookup(hostname, { ...options, family: 4 }, callback);
}

function httpsRequest(url, { method = 'GET', headers = {}, body, agent }) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = https.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || 443,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers,
        family: 4,
        lookup: lookupIpv4,
        agent,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch {
            json = { raw };
          }
          resolve({ status: res.statusCode ?? 0, json, raw });
        });
      },
    );
    req.setTimeout(20000, () => {
      req.destroy(new Error('Tempo esgotado ao falar com o Sicoob.'));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function createMtlsAgent(certPath, passphrase) {
  return new https.Agent({
    pfx: fs.readFileSync(certPath),
    passphrase,
    rejectUnauthorized: true,
    lookup: lookupIpv4,
  });
}

async function getSicoobAccessToken({ config, certPath, senha }) {
  const agent = createMtlsAgent(certPath, senha);
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: config.client_id,
    scope:
      'boletos_consulta boletos_inclusao boletos_alteracao',
  }).toString();

  const res = await httpsRequest(authUrl(config.ambiente), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': Buffer.byteLength(body),
    },
    body,
    agent,
  });

  if (res.status < 200 || res.status >= 300 || !res.json?.access_token) {
    const msg =
      res.json?.error_description ??
      res.json?.message ??
      res.json?.raw ??
      `Falha ao obter token Sicoob (${res.status}).`;
    throw new Error(msg);
  }

  return res.json.access_token;
}

function clipInstrucao(line) {
  return textoSemAcento(line, '').slice(0, 40);
}

function splitInstrucoes(instrucoes) {
  return String(instrucoes ?? '')
    .split('\n')
    .map(clipInstrucao)
    .filter(Boolean)
    .slice(0, 5);
}

function buildPagadorFromCliente(cliente) {
  const doc = onlyDigits(cliente.cnpj ?? cliente.cpf ?? cliente.documento ?? '');
  const nome = textoSemAcento(
    cliente.nome ?? cliente.razao_social ?? cliente.nome_empresa ?? cliente.nome_fantasia ?? cliente.nome_cliente,
    'Pagador',
  ).slice(0, 50);
  const logradouro = textoSemAcento(
    [cliente.logradouro, cliente.numero, cliente.complemento].filter(Boolean).join(' '),
    'Nao informado',
  );
  return {
    numeroCpfCnpj: doc,
    nome,
    endereco: logradouro,
    bairro: textoSemAcento(cliente.bairro, 'Centro'),
    cidade: textoSemAcento(cliente.cidade, 'Nao informado'),
    cep: onlyDigits(cliente.cep ?? '00000000').padStart(8, '0').slice(0, 8),
    uf: String(cliente.uf ?? cliente.estado ?? 'SP')
      .trim()
      .toUpperCase()
      .slice(0, 2),
    email: (cliente.email ?? cliente.email_contato ?? cliente.celular ?? '').trim() || undefined,
  };
}

function buildSicoobPayload({ boleto, config, cliente, notaFiscal, beneficiarioDocumento }) {
  const pagador = buildPagadorFromCliente(cliente);
  if (!pagador.numeroCpfCnpj) {
    throw new Error('Cliente sem CPF/CNPJ válido para emissão de boleto Sicoob.');
  }
  const benef = onlyDigits(beneficiarioDocumento ?? boleto.beneficiario_documento ?? '');
  if (benef && pagador.numeroCpfCnpj === benef) {
    throw new Error('O pagador não pode ser o mesmo CPF/CNPJ do beneficiário Sicoob.');
  }

  const instrucoes = splitInstrucoes(boleto.instrucoes);
  if (notaFiscal?.numero) {
    instrucoes.unshift(clipInstrucao(`NFSe ${notaFiscal.numero}`));
  }

  const emissaoPeloCliente = Number(config.identificacao_emissao_boleto ?? 1) === 2;
  const nossoNumero = Number(onlyDigits(boleto.nosso_numero).slice(-8) || '0');
  const seuNumero = (boleto.numero_documento ?? boleto.id.replace(/-/g, '')).slice(0, 15);

  return {
    numeroCliente: Number(config.numero_cliente),
    codigoModalidade: Number(config.codigo_modalidade ?? 1),
    numeroContaCorrente: Number(config.numero_conta_corrente ?? 0),
    codigoEspecieDocumento: config.codigo_especie_documento || 'DM',
    dataEmissao: boleto.data_documento,
    nossoNumero: emissaoPeloCliente && nossoNumero > 0 ? nossoNumero : undefined,
    seuNumero,
    identificacaoBoletoEmpresa: seuNumero,
    identificacaoEmissaoBoleto: Number(config.identificacao_emissao_boleto ?? 1),
    identificacaoDistribuicaoBoleto: Number(config.identificacao_distribuicao_boleto ?? 1),
    valor: Number(boleto.valor_documento),
    dataVencimento: boleto.data_vencimento,
    // Sem dataLimitePagamento: o Sicoob registra o boleto com a data limite em branco.
    tipoDesconto: 0,
    ...camposMultaJurosSicoob(boleto.data_vencimento),
    numeroParcela: 1,
    aceite: true,
    codigoNegativacao: 2,
    codigoProtesto: 3,
    pagador,
    mensagensInstrucao: instrucoes.length ? instrucoes : ['Pagamento de servicos prestados'],
    gerarPdf: true,
  };
}

function extractBoletoResponse(json) {
  const result = json?.resultado ?? json;
  return {
    linha_digitavel: result?.linhaDigitavel ?? result?.numeroLinhaDigitavel ?? null,
    codigo_barras: result?.codigoBarras ?? null,
    nosso_numero_banco: result?.nossoNumero != null ? String(result.nossoNumero) : null,
    pdf_base64: result?.pdfBoleto ?? result?.pdf ?? null,
    seu_numero: result?.seuNumero ?? null,
    raw: result,
  };
}

async function emitirBoletoSicoobApi({ config, certPath, senha, payload, ambiente }) {
  const token = await getSicoobAccessToken({ config, certPath, senha });
  const agent = createMtlsAgent(certPath, senha);
  const body = JSON.stringify(payload);
  const amb = ambiente ?? config.ambiente;

  const res = await httpsRequest(`${apiBaseUrl(amb)}/boletos`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      client_id: config.client_id,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
    },
    body,
    agent,
  });

  if (res.status < 200 || res.status >= 300) {
    const msg =
      res.json?.mensagens?.map((m) => m.mensagem).join(' · ') ??
      res.json?.message ??
      res.json?.error_description ??
      res.raw ??
      `Sicoob rejeitou a emissão (${res.status}).`;
    const err = new Error(msg);
    err.status = res.status;
    err.bancoRecusou = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
    throw err;
  }

  return extractBoletoResponse(res.json);
}

function historicoLiquidacao(resultado) {
  const hist = Array.isArray(resultado?.listaHistorico) ? resultado.listaHistorico : [];
  return (
    hist.find((h) => {
      const texto = `${h?.descricaoHistorico ?? ''} ${h?.tipoHistorico ?? ''}`.toLowerCase();
      return texto.includes('liquid') || texto.includes('pagamento');
    }) ?? null
  );
}

function isBoletoLiquidado(resultado) {
  if (!resultado || typeof resultado !== 'object') return false;
  const situacao = String(resultado.situacaoBoleto ?? resultado.situacao ?? '').toLowerCase();
  const codigo = String(resultado.codigoSituacao ?? '').trim();
  // Cobrança V3: 3 = liquidado. 2 = baixado (cancelamento), e isso não é pagamento.
  if (codigo === '3' || situacao === '3') return true;
  const valorPago = Number(resultado.valorPago ?? resultado.valorLiquidacao ?? 0);
  const temValor = Number.isFinite(valorPago) && valorPago > 0;
  const temData = Boolean(resultado.dataLiquidacao || resultado.dataPagamento);
  const textoPago = situacao.includes('liquid') || situacao.includes('pago');
  if (textoPago || temData || temValor || historicoLiquidacao(resultado)) return true;
  return false;
}

function extractDataPagamento(resultado) {
  const liq = historicoLiquidacao(resultado);
  const raw =
    resultado?.dataPagamento ??
    resultado?.dataLiquidacao ??
    liq?.dataHistorico ??
    new Date().toISOString().slice(0, 10);
  return String(raw).slice(0, 10);
}

function extractValorPago(resultado, fallback) {
  const v = Number(resultado?.valorPago ?? resultado?.valor ?? fallback);
  return Number.isFinite(v) && v > 0 ? v : Number(fallback);
}

async function consultarBoletoSicoobApi({ config, certPath, senha, boleto }) {
  const token = await getSicoobAccessToken({ config, certPath, senha });
  const agent = createMtlsAgent(certPath, senha);
  const params = new URLSearchParams({
    numeroCliente: String(config.numero_cliente),
    codigoModalidade: String(config.codigo_modalidade ?? 1),
  });

  if (boleto.nosso_numero_banco) {
    const bruto = String(boleto.nosso_numero_banco).trim();
    const parte = bruto.includes('-') ? bruto.split('-')[0] : bruto;
    const nn = parte.replace(/\D/g, '');
    params.set('nossoNumero', nn || bruto);
  } else if (boleto.linha_digitavel) {
    params.set('linhaDigitavel', String(boleto.linha_digitavel));
  } else if (boleto.codigo_barras) {
    params.set('codigoBarras', String(boleto.codigo_barras));
  } else {
    throw new Error('Boleto sem identificador para consulta no Sicoob.');
  }

  const res = await httpsRequest(`${apiBaseUrl(config.ambiente)}/boletos?${params.toString()}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      client_id: config.client_id,
      Accept: 'application/json',
    },
    agent,
  });

  if (res.status === 204) {
    return { liquidado: false, resultado: null };
  }
  if (res.status < 200 || res.status >= 300) {
    const msg =
      res.json?.mensagens?.map((m) => m.mensagem).join(' · ') ??
      res.json?.message ??
      res.raw ??
      `Consulta Sicoob falhou (${res.status}).`;
    throw new Error(msg);
  }

  const resultado = res.json?.resultado ?? res.json;
  const row = Array.isArray(resultado) ? resultado[0] : resultado;
  return {
    liquidado: isBoletoLiquidado(row),
    resultado: row,
    dataPagamento: extractDataPagamento(row),
    valorPago: extractValorPago(row, boleto.valor_documento),
  };
}

/** Baixa/cancela título registrado no Sicoob (não é liquidação por pagamento). */
async function baixarBoletoSicoobApi({ config, certPath, senha, nossoNumero }) {
  const nn = Number(onlyDigits(nossoNumero));
  if (!nn) throw new Error('Nosso número inválido para baixa no Sicoob.');

  const token = await getSicoobAccessToken({ config, certPath, senha });
  const agent = createMtlsAgent(certPath, senha);
  const body = JSON.stringify({
    numeroCliente: Number(config.numero_cliente),
    codigoModalidade: Number(config.codigo_modalidade ?? 1),
  });

  const res = await httpsRequest(`${apiBaseUrl(config.ambiente)}/boletos/${nn}/baixar`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      client_id: config.client_id,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
    },
    body,
    agent,
  });

  if (res.status < 200 || res.status >= 300) {
    const msg =
      res.json?.mensagens?.map((m) => m.mensagem).join(' · ') ??
      res.json?.message ??
      res.json?.error_description ??
      res.raw ??
      `Sicoob rejeitou a baixa do boleto (${res.status}).`;
    throw new Error(msg);
  }

  return { success: true, status: res.status, raw: res.json ?? res.raw };
}

function nossoNumeroParaApi(valor) {
  const bruto = String(valor ?? '').trim();
  const parte = bruto.includes('-') ? bruto.split('-')[0] : bruto;
  const n = Number(onlyDigits(parte));
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error('Nosso número inválido para alterar o boleto no Sicoob.');
  }
  return n;
}

/** Uma alteração por chamada. O Sicoob não aceita vencimento e limite no mesmo PATCH. */
async function alterarBoletoSicoobApi({ config, certPath, senha, nossoNumero, objeto }) {
  const nn = nossoNumeroParaApi(nossoNumero);
  const token = await getSicoobAccessToken({ config, certPath, senha });
  const agent = createMtlsAgent(certPath, senha);
  const body = JSON.stringify({
    numeroCliente: Number(config.numero_cliente),
    codigoModalidade: Number(config.codigo_modalidade ?? 1),
    ...objeto,
  });
  const res = await httpsRequest(`${apiBaseUrl(config.ambiente)}/boletos/${nn}`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      client_id: config.client_id,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
    },
    body,
    agent,
  });
  if (res.status < 200 || res.status >= 300) {
    const msg =
      res.json?.mensagens?.map((m) => m.mensagem).join(' · ') ??
      res.json?.message ??
      res.json?.error_description ??
      res.raw ??
      `Sicoob rejeitou a alteração do boleto (${res.status}).`;
    throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
  }
  return { success: true, status: res.status, raw: res.json ?? res.raw };
}

/**
 * Atualiza dados mestres do pagador (cidade/endereço).
 * Cobrança V3: PUT /pagadores — PATCH /boletos NÃO altera cidade.
 * HTTP 204 = sucesso.
 */
async function alterarPagadorSicoobApi({ config, certPath, senha, pagador }) {
  const doc = onlyDigits(pagador?.numeroCpfCnpj);
  if (doc.length !== 11 && doc.length !== 14) {
    throw new Error('CPF/CNPJ do pagador inválido para atualizar no Sicoob.');
  }
  const cidade = String(pagador?.cidade ?? '').trim();
  if (!cidade) throw new Error('Cidade do pagador vazia — não atualizei no Sicoob.');

  const token = await getSicoobAccessToken({ config, certPath, senha });
  const agent = createMtlsAgent(certPath, senha);
  const payload = {
    numeroCliente: Number(config.numero_cliente),
    numeroCpfCnpj: doc,
    nome: String(pagador.nome ?? '').trim().slice(0, 50) || 'Pagador',
    endereco: String(pagador.endereco ?? '').trim() || 'Nao informado',
    bairro: String(pagador.bairro ?? '').trim() || 'Centro',
    cidade,
    cep: onlyDigits(pagador.cep).padStart(8, '0').slice(0, 8),
    uf: String(pagador.uf ?? 'SP')
      .trim()
      .toUpperCase()
      .slice(0, 2),
  };
  if (pagador.email) payload.email = String(pagador.email).trim();

  const body = JSON.stringify(payload);
  const res = await httpsRequest(`${apiBaseUrl(config.ambiente)}/pagadores`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      client_id: config.client_id,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
    },
    body,
    agent,
  });
  if (res.status !== 204 && (res.status < 200 || res.status >= 300)) {
    const msg =
      res.json?.mensagens?.map((m) => m.mensagem).join(' · ') ??
      res.json?.message ??
      res.json?.error_description ??
      res.raw ??
      `Sicoob rejeitou a atualização do pagador (${res.status}).`;
    throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
  }
  return { success: true, status: res.status, raw: res.json ?? res.raw };
}

/** Segunda via com PDF. A linha digitável nova só aparece depois que o Sicoob processa a alteração. */
async function obterSegundaViaSicoobApi({ config, certPath, senha, nossoNumero }) {
  const nn = nossoNumeroParaApi(nossoNumero);
  const token = await getSicoobAccessToken({ config, certPath, senha });
  const agent = createMtlsAgent(certPath, senha);
  const params = new URLSearchParams({
    numeroCliente: String(config.numero_cliente),
    codigoModalidade: String(config.codigo_modalidade ?? 1),
    nossoNumero: String(nn),
    gerarPdf: 'true',
  });
  const res = await httpsRequest(`${apiBaseUrl(config.ambiente)}/boletos/segunda-via?${params.toString()}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      client_id: config.client_id,
      Accept: 'application/json',
    },
    agent,
  });
  if (res.status < 200 || res.status >= 300) {
    const msg =
      res.json?.mensagens?.map((m) => m.mensagem).join(' · ') ??
      res.json?.message ??
      res.raw ??
      `Segunda via Sicoob falhou (${res.status}).`;
    throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
  }
  const row = res.json?.resultado ?? res.json;
  return {
    pdf_base64: row?.pdfBoleto ?? row?.pdf ?? null,
    linha_digitavel: row?.linhaDigitavel ?? null,
    codigo_barras: row?.codigoBarras ?? null,
    data_vencimento: row?.dataVencimento ?? null,
    data_limite: row?.dataLimitePagamento ?? null,
    raw: row,
  };
}

/** Boletos em aberto do pagador. dataInicio/dataFim são vencimento (yyyy-MM-dd). */
async function listarBoletosPagadorSicoobApi({
  config,
  certPath,
  senha,
  numeroCpfCnpj,
  dataInicio,
  dataFim,
  codigoSituacao,
}) {
  const doc = onlyDigits(numeroCpfCnpj);
  if (doc.length !== 11 && doc.length !== 14) return [];

  const token = await getSicoobAccessToken({ config, certPath, senha });
  const agent = createMtlsAgent(certPath, senha);
  const params = new URLSearchParams({
    numeroCliente: String(config.numero_cliente),
    codigoModalidade: String(config.codigo_modalidade ?? 1),
    dataInicio,
    dataFim,
  });
  // 1 = em aberto. Se omitido, a API devolve mais situações (ajuda a achar título já gerado).
  if (codigoSituacao != null && String(codigoSituacao).trim() !== '') {
    params.set('codigoSituacao', String(codigoSituacao));
  }
  const res = await httpsRequest(
    `${apiBaseUrl(config.ambiente)}/pagadores/${doc}/boletos?${params.toString()}`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        client_id: config.client_id,
        Accept: 'application/json',
      },
      agent,
    },
  );

  if (res.status === 204 || res.status === 404) return [];
  if (res.status < 200 || res.status >= 300) {
    const msg =
      res.json?.mensagens?.map((m) => m.mensagem).join(' · ') ??
      res.json?.message ??
      `Consulta de boletos do pagador falhou (${res.status}).`;
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }

  const resultado = res.json?.resultado ?? res.json;
  if (Array.isArray(resultado)) return resultado;
  if (Array.isArray(resultado?.boletos)) return resultado.boletos;
  return resultado ? [resultado] : [];
}

function erroRespostaSicoob(res, fallback) {
  const more =
    typeof res.json?.moreInformation === 'string' ? res.json.moreInformation.trim() : '';
  const msg =
    res.json?.mensagens?.map((m) => m.mensagem).join(' · ') ??
    res.json?.message ??
    (more || null) ??
    (typeof res.raw === 'string' && res.raw.trim() ? res.raw.trim().slice(0, 400) : null) ??
    fallback;
  const err = new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
  err.status = res.status;
  return err;
}

let ipSaidaCache = '';

function ipPublicoSaida() {
  if (ipSaidaCache) return Promise.resolve(ipSaidaCache);
  return httpsRequest('https://api.ipify.org?format=json', {
    method: 'GET',
    headers: { Accept: 'application/json' },
  })
    .then((res) => {
      const ip = String(res.json?.ip ?? '').trim();
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) ipSaidaCache = ip;
      return ipSaidaCache;
    })
    .catch(() => '');
}

async function erroRespostaSicoobAsync(res, fallback) {
  const err = erroRespostaSicoob(res, fallback);
  if (!/IPs autorizados/i.test(err.message)) return err;
  const ip = await ipPublicoSaida();
  err.message = ip
    ? `O Sicoob bloqueou o IP do servidor (${ip}). Inclua esse IPv4 na lista de IPs autorizados do aplicativo, no Portal Developers.`
    : 'O Sicoob bloqueou o IP do servidor. Inclua o IPv4 de saída na lista de IPs autorizados do aplicativo, no Portal Developers.';
  return err;
}

/** tipoMovimento 5 = liquidação. O período máximo do Sicoob é de 2 dias. */
async function solicitarMovimentacaoSicoobApi({ config, certPath, senha, tipoMovimento, dataInicial, dataFinal }) {
  const token = await getSicoobAccessToken({ config, certPath, senha });
  const agent = createMtlsAgent(certPath, senha);
  const body = JSON.stringify({
    numeroCliente: Number(config.numero_cliente),
    tipoMovimento: Number(tipoMovimento),
    dataInicial,
    dataFinal,
  });
  const res = await httpsRequest(`${apiBaseUrl(config.ambiente)}/boletos/movimentacoes`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      client_id: config.client_id,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
    },
    body,
    agent,
  });
  if (res.status < 200 || res.status >= 300) {
    throw await erroRespostaSicoobAsync(res, `Solicitação de liquidação falhou (${res.status}).`);
  }
  const codigo = Number(res.json?.resultado?.codigoSolicitacao);
  if (!Number.isFinite(codigo) || codigo <= 0) {
    throw new Error('Sicoob não devolveu o código da solicitação de liquidação.');
  }
  return codigo;
}

async function consultarSolicitacaoMovimentacaoSicoobApi({ config, certPath, senha, codigoSolicitacao }) {
  const token = await getSicoobAccessToken({ config, certPath, senha });
  const agent = createMtlsAgent(certPath, senha);
  const params = new URLSearchParams({
    numeroCliente: String(config.numero_cliente),
    codigoSolicitacao: String(codigoSolicitacao),
  });
  const res = await httpsRequest(`${apiBaseUrl(config.ambiente)}/boletos/movimentacoes?${params.toString()}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      client_id: config.client_id,
      Accept: 'application/json',
    },
    agent,
  });
  if (res.status === 204) return { pronto: false, idArquivos: [] };
  if (res.status < 200 || res.status >= 300) {
    throw await erroRespostaSicoobAsync(res, `Consulta da liquidação falhou (${res.status}).`);
  }
  const ids = res.json?.resultado?.idArquivos;
  return { pronto: true, idArquivos: Array.isArray(ids) ? ids.map((id) => Number(id)).filter((id) => id > 0) : [] };
}

async function baixarArquivoMovimentacaoSicoobApi({ config, certPath, senha, codigoSolicitacao, idArquivo }) {
  const token = await getSicoobAccessToken({ config, certPath, senha });
  const agent = createMtlsAgent(certPath, senha);
  const params = new URLSearchParams({
    numeroCliente: String(config.numero_cliente),
    codigoSolicitacao: String(codigoSolicitacao),
    idArquivo: String(idArquivo),
  });
  const res = await httpsRequest(
    `${apiBaseUrl(config.ambiente)}/boletos/movimentacoes/download?${params.toString()}`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        client_id: config.client_id,
        Accept: 'application/json',
      },
      agent,
    },
  );
  if (res.status < 200 || res.status >= 300) {
    throw await erroRespostaSicoobAsync(res, `Download da liquidação falhou (${res.status}).`);
  }
  const arquivo = res.json?.resultado?.arquivo;
  if (!arquivo) throw new Error('Sicoob não devolveu o arquivo de liquidação.');
  return String(arquivo);
}

module.exports = {
  apiBaseUrl,
  authUrl,
  baixarBoletoSicoobApi,
  alterarBoletoSicoobApi,
  alterarPagadorSicoobApi,
  obterSegundaViaSicoobApi,
  buildPagadorFromCliente,
  buildSicoobPayload,
  cleanupCert,
  consultarBoletoSicoobApi,
  solicitarMovimentacaoSicoobApi,
  consultarSolicitacaoMovimentacaoSicoobApi,
  baixarArquivoMovimentacaoSicoobApi,
  downloadCertToTemp,
  emitirBoletoSicoobApi,
  extractDataPagamento,
  extractValorPago,
  isBoletoLiquidado,
  listarBoletosPagadorSicoobApi,
  onlyDigits,
  textoSemAcento,
};
