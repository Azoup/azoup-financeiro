const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');
const { camposMultaJurosC6 } = require('./boletoEncargos');

function onlyDigits(value) {
  return String(value ?? '').replace(/\D/g, '');
}

/** C6 recusa acento, apóstrofo e pontuação. Produção também limita o tamanho de cada campo. */
function textoC6(value, fallback) {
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

function clipC6(value, max) {
  const text = String(value ?? '').trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max).trim();
  const space = cut.lastIndexOf(' ');
  if (space >= Math.floor(max * 0.6)) return cut.slice(0, space).trim();
  return cut;
}

function apiBaseUrl(ambiente) {
  if (ambiente === 'sandbox') {
    return 'https://baas-api-sandbox.c6bank.info';
  }
  return 'https://baas-api.c6bank.info';
}

function httpsRequest(url, { method = 'GET', headers = {}, body, agent, responseType = 'json' }) {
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
        agent,
        rejectUnauthorized: true,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          if (responseType === 'buffer') {
            resolve({ status: res.statusCode ?? 0, buffer: buf, headers: res.headers });
            return;
          }
          const raw = buf.toString('utf8');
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
    const timeoutMs = responseType === 'buffer' ? 40000 : 20000;
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('Tempo esgotado ao falar com o C6.'));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function createMtlsAgent(certPath, keyPath) {
  return new https.Agent({
    cert: fs.readFileSync(certPath),
    key: fs.readFileSync(keyPath),
    rejectUnauthorized: true,
  });
}

async function downloadC6FileToTemp(admin, storagePath, suffix) {
  const { data, error } = await admin.storage.from('c6_certs').download(storagePath);
  if (error || !data) throw new Error(`Não foi possível baixar o certificado C6 (${suffix}).`);
  const tmp = path.join(os.tmpdir(), `c6-${suffix}-${Date.now()}`);
  const buf = Buffer.from(await data.arrayBuffer());
  fs.writeFileSync(tmp, buf);
  return tmp;
}

function cleanupTemp(filePath) {
  try {
    if (filePath) fs.unlinkSync(filePath);
  } catch {
    /* ignore */
  }
}

async function getC6AccessToken({ config, certPath, keyPath }) {
  const agent = createMtlsAgent(certPath, keyPath);
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: config.client_id,
    client_secret: config.client_secret,
  }).toString();

  const res = await httpsRequest(`${apiBaseUrl(config.ambiente)}/v1/auth`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': Buffer.byteLength(body),
      'partner-software-name': 'SistemaJessica',
      'partner-software-version': '1.0.0',
    },
    body,
    agent,
  });

  const token = res.json?.access_token ?? res.json?.body?.access_token;
  if (res.status < 200 || res.status >= 300 || !token) {
    const msg =
      res.json?.error_description ??
      res.json?.message ??
      res.json?.error ??
      res.raw ??
      `Falha ao obter token C6 (${res.status}).`;
    throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
  }
  return token;
}

function splitInstrucoes(instrucoes) {
  return String(instrucoes ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 4);
}

/** C6: amount em reais (ex.: 150.50), mín. R$ 5,00, máx. R$ 500.000,00. */
const C6_AMOUNT_MIN = 5;
const C6_AMOUNT_MAX = 500000;

function normalizeC6Amount(raw) {
  if (raw == null || raw === '') return NaN;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? Math.round(raw * 100) / 100 : NaN;
  }
  let s = String(raw).trim();
  if (!s) return NaN;
  if (/^R\$\s*/i.test(s)) s = s.replace(/^R\$\s*/i, '').trim();
  if (/^\d{1,3}(\.\d{3})*,\d{1,2}$/.test(s) || /^\d+,\d{1,2}$/.test(s)) {
    s = s.replace(/\./g, '').replace(',', '.');
  }
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN;
}

function assertC6Amount(amount) {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error(
      'Valor do boleto inválido ou zerado. Confira o valor da mensalidade/parcela antes de registrar no C6.',
    );
  }
  if (amount < C6_AMOUNT_MIN) {
    throw new Error(
      `O C6 Bank exige valor mínimo de R$ 5,00 por boleto. Valor informado: R$ ${amount.toFixed(2).replace('.', ',')}.`,
    );
  }
  if (amount > C6_AMOUNT_MAX) {
    throw new Error(`Valor máximo do boleto C6: R$ ${C6_AMOUNT_MAX.toFixed(2).replace('.', ',')}.`);
  }
  return amount;
}

function resolveC6AmountFromBoleto(boleto) {
  return assertC6Amount(normalizeC6Amount(boleto?.valor_documento));
}

function extractC6ApiError(res) {
  const j = res.json;
  const type = String(j?.type || '');
  const title = typeof j?.title === 'string' ? j.title : '';
  const detail = typeof j?.detail === 'string' ? j.detail : '';
  const status = res.status ?? j?.status;

  if (
    status === 403 ||
    /acess_denied|access_denied|acesso negado/i.test(`${type} ${title} ${detail}`)
  ) {
    return (
      'C6 negou o acesso (403). Client ID, Client Secret e certificado mTLS precisam ser do mesmo ' +
      'aplicativo no portal C6, neste CNPJ. Abra Configurações › Boleto C6, selecione o CNPJ cobrador ' +
      'e confira as credenciais (não use as do outro CNPJ).'
    );
  }
  if (status === 401 || /unauthorized|invalid_client|invalid_grant/i.test(`${type} ${title} ${detail}`)) {
    return (
      'C6 não autenticou (401). Verifique Client ID/Secret e se o certificado .crt+.key é deste aplicativo.'
    );
  }
  if (detail && title) return `${title} ${detail}`;
  if (detail) return detail;
  if (j?.message) return j.message;
  if (j?.error_description) return j.error_description;
  if (j?.error) return typeof j.error === 'string' ? j.error : JSON.stringify(j.error);
  if (Array.isArray(j?.errors)) return JSON.stringify(j.errors);
  if (typeof j === 'string') return j;
  return res.raw ?? `C6 rejeitou a requisição (${res.status}).`;
}

function parseAddressNumber(raw) {
  const digits = onlyDigits(raw);
  if (digits) {
    const n = Number(digits.slice(0, 6));
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
}

/**
 * Schema produção C6 (v1/bank_slips):
 * - external_reference_id: ^[a-zA-Z0-9]{1,10}$
 * - our_number: até 10 dígitos
 * - payer.name: máx. 40
 * - payer.address.street: máx. 33
 * - payer.address.complement: máx. 24
 * - payer.address.city: máx. 40
 * - instructions: até 4 linhas
 */
function buildC6Payload({ boleto, config, cliente }) {
  const taxId = onlyDigits(cliente.cnpj ?? cliente.cpf ?? cliente.documento ?? '');
  if (!taxId) throw new Error('Cliente sem CPF/CNPJ válido para emissão de boleto C6.');

  const name = textoC6(
    cliente.nome ?? cliente.razao_social ?? cliente.nome_empresa ?? cliente.nome_fantasia ?? cliente.nome_cliente,
    'Pagador',
  );
  const street = textoC6(cliente.logradouro, 'Nao informado');
  let city = textoC6(cliente.cidade, 'Nao informado');
  if (city.length < 3) city = 'Nao informado';
  const state = String(cliente.uf ?? cliente.estado ?? 'SP')
    .trim()
    .toUpperCase()
    .slice(0, 2);
  const zip = onlyDigits(cliente.cep ?? '00000000').padStart(8, '0').slice(0, 8);

  const ourNumber = onlyDigits(boleto.nosso_numero || boleto.id).slice(-10) || '1';
  // Estável por carnê (id) — evita colisão SEM-COMP e permite idempotência no C6.
  const externalId = String(boleto.id || '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .slice(-10);
  if (!externalId) {
    throw new Error('Não foi possível montar external_reference_id do boleto C6.');
  }

  const billing =
    String(config.billing_scheme || '').trim() ||
    (config.ambiente === 'producao' ? '15' : '21');

  const instructions = splitInstrucoes(boleto.instrucoes)
    .map((line) => clipC6(textoC6(line, ''), 60))
    .filter(Boolean);
  if (!instructions.length) instructions.push('Pagamento referente a servicos prestados.');

  const address = {
    street: clipC6(street, 33),
    number: parseAddressNumber(cliente.numero),
    city: clipC6(city, 40),
    state,
    zip_code: zip,
  };
  const complement = clipC6(textoC6(cliente.complemento, ''), 24);
  if (complement) address.complement = complement;

  const payload = {
    external_reference_id: externalId,
    amount: resolveC6AmountFromBoleto(boleto),
    due_date: String(boleto.data_vencimento).slice(0, 10),
    instructions,
    ...camposMultaJurosC6(),
    billing_scheme: String(billing),
    our_number: String(ourNumber),
    payer: {
      name: clipC6(name, 40),
      tax_id: taxId,
      address,
    },
  };

  const email = (cliente.email ?? cliente.email_contato ?? '').trim();
  if (email) payload.payer.email = email;

  return payload;
}

function extractC6BoletoResponse(json) {
  const result = json?.body ?? json?.data ?? json;
  return {
    id: result?.id ?? result?.bank_slip_id ?? result?.uuid ?? null,
    linha_digitavel:
      result?.digitable_line ?? result?.linha_digitavel ?? result?.digitableLine ?? null,
    codigo_barras: result?.bar_code ?? result?.barcode ?? result?.barCode ?? result?.codigo_barras ?? null,
    nosso_numero_banco:
      result?.our_number != null
        ? String(result.our_number)
        : result?.ourNumber != null
          ? String(result.ourNumber)
          : null,
    status: result?.status ?? result?.situation ?? null,
    raw: result,
  };
}

function objetoC6(value) {
  if (!value) return null;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }
  return typeof value === 'object' ? value : null;
}

function statusPagoC6(status) {
  const s = String(status ?? '').toLowerCase().trim();
  if (!s || s.includes('cancel') || s.includes('unpaid') || s.includes('notpaid') || s.includes('not_paid')) {
    return false;
  }
  const compact = s.replace(/[\s_-]/g, '');
  if (
    compact === 'paid' ||
    compact === 'pago' ||
    compact === 'liquidado' ||
    compact === 'liquidada' ||
    compact === 'settled' ||
    compact === 'done' ||
    compact === 'compensated' ||
    compact === 'compensado' ||
    compact === 'received' ||
    compact === 'recebido' ||
    compact === 'finished' ||
    compact === 'completed' ||
    compact === 'quitado' ||
    compact === 'success' ||
    compact === 'waitingconfirmation'
  ) {
    return true;
  }
  return compact.includes('paid') || compact.includes('pago') || compact.includes('liquid') || compact.includes('settled') || compact.includes('receb');
}

/** O aviso de pago do C6 traz o boleto dentro de `information`, às vezes como JSON em string. */
function unwrapC6Fonte(resultado) {
  if (!resultado || typeof resultado !== 'object') return {};
  const aninhado = objetoC6(resultado.bank_slip) ?? objetoC6(resultado.boleto) ?? objetoC6(resultado.data) ?? {};
  const base = { ...aninhado, ...resultado };
  let info = objetoC6(base.information) ?? objetoC6(base.payment);
  if (info && typeof info.information === 'string') {
    const interno = objetoC6(info.information);
    if (interno) info = { ...info, ...interno };
  }
  const merged = info ? { ...base, ...info } : base;
  const candidatos = [
    info?.status,
    info?.situation,
    info?.payment_status,
    info?.bank_slip_status,
    info?.transaction_status,
    aninhado.status,
    aninhado.situation,
    aninhado.bank_slip_status,
    aninhado.transaction_status,
    resultado.status,
    resultado.payment_status,
    resultado.bank_slip_status,
    resultado.transaction_status,
  ];
  const pago = candidatos.find((status) => statusPagoC6(status));
  if (pago) merged.status = pago;
  return merged;
}

function encargosExplicitosC6(fonte) {
  const fine = Number(fonte.fine_amount ?? fonte.paid_fine_amount ?? fonte.fine_paid);
  const interest = Number(fonte.interest_amount ?? fonte.paid_interest_amount ?? fonte.interest_paid);
  const multa = Number.isFinite(fine) && fine > 0 ? fine : 0;
  const juros = Number.isFinite(interest) && interest > 0 ? interest : 0;
  return multa + juros;
}

function isC6BoletoLiquidado(resultado) {
  const fonte = unwrapC6Fonte(resultado);
  const status = String(
    fonte.status ??
      fonte.situation ??
      fonte.state ??
      fonte.payment_status ??
      fonte.bank_slip_status ??
      fonte.transaction_status ??
      '',
  ).toLowerCase();
  if (status.includes('cancel') || status.includes('unpaid')) return false;
  if (
    statusPagoC6(fonte.status) ||
    statusPagoC6(fonte.situation) ||
    statusPagoC6(fonte.payment_status) ||
    statusPagoC6(fonte.bank_slip_status) ||
    statusPagoC6(fonte.transaction_status)
  ) {
    return true;
  }
  const pago = Number(fonte.amount_paid ?? fonte.paid_amount ?? fonte.payment?.amount ?? 0);
  if (Number.isFinite(pago) && pago > 0) return true;
  if (fonte.payment_date || fonte.paid_at || fonte.settlement_date) return true;
  const payments = fonte.payments ?? fonte.payment_history;
  return (
    Array.isArray(payments) &&
    payments.some((item) => {
      if (!item || typeof item !== 'object') return false;
      const itemStatus = String(item.status ?? '').toLowerCase();
      if (itemStatus.includes('cancel') || itemStatus.includes('fail')) return false;
      const valor = Number(item.amount ?? item.paid_amount);
      return (
        statusPagoC6(itemStatus) ||
        Boolean(item.payment_date || item.paid_at || item.date || item.credit_date) ||
        (Number.isFinite(valor) && valor > 0)
      );
    })
  );
}

function primeiroPagamentoC6(fonte) {
  const lista = fonte?.payments ?? fonte?.payment_history;
  if (!Array.isArray(lista)) return null;
  return lista.find((item) => item && typeof item === 'object') ?? null;
}

function extractC6DataPagamento(resultado) {
  const fonte = unwrapC6Fonte(resultado);
  const pago = primeiroPagamentoC6(fonte);
  const raw =
    pago?.payment_date ??
    pago?.date ??
    pago?.credit_date ??
    fonte.payment_date ??
    fonte.paid_at ??
    fonte.settlement_date ??
    fonte.data_pagamento ??
    new Date().toISOString().slice(0, 10);
  return String(raw).slice(0, 10);
}

function extractC6ValorPago(resultado, fallback) {
  const fonte = unwrapC6Fonte(resultado);
  const face = Number(fonte.amount ?? fallback);
  const faceOk = Number.isFinite(face) && face > 0 ? face : null;
  const encargos = encargosExplicitosC6(fonte);
  const pago = primeiroPagamentoC6(fonte);
  const pagoDireto = Number(fonte.amount_paid ?? fonte.paid_amount ?? pago?.amount ?? fonte.payment_amount);
  if (Number.isFinite(pagoDireto) && pagoDireto > 0) {
    if (encargos > 0 && faceOk && pagoDireto <= faceOk + 0.009) return pagoDireto + encargos;
    return pagoDireto;
  }
  const avisoDePagamento = Boolean(fonte.payment_date || fonte.paid_at || fonte.settlement_date);
  if (avisoDePagamento && faceOk) {
    return encargos > 0 ? faceOk + encargos : faceOk;
  }
  if (encargos > 0 && faceOk) return faceOk + encargos;
  return faceOk;
}

function referenciasC6(payload) {
  const fonte = unwrapC6Fonte(payload);
  return {
    id: String(fonte.id ?? fonte.bank_slip_id ?? fonte.bankSlipId ?? fonte.boleto_id ?? '').trim(),
    externalId: String(fonte.external_reference_id ?? fonte.externalReferenceId ?? '').trim(),
  };
}

async function emitirBoletoC6Api({ config, certPath, keyPath, payload }) {
  const token = await getC6AccessToken({ config, certPath, keyPath });
  const agent = createMtlsAgent(certPath, keyPath);
  const body = JSON.stringify(payload);

  const res = await httpsRequest(`${apiBaseUrl(config.ambiente)}/v1/bank_slips`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      'partner-software-name': 'SistemaJessica',
      'partner-software-version': '1.0.0',
    },
    body,
    agent,
  });

  if (res.status < 200 || res.status >= 300) {
    const err = new Error(extractC6ApiError(res));
    err.status = res.status;
    err.bancoRecusou = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
    throw err;
  }

  return extractC6BoletoResponse(res.json);
}

function externalIdDoBoleto(boleto) {
  const salvo = String(boleto?.c6_external_id || '').trim();
  if (salvo) return salvo;
  return String(boleto?.id || '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .slice(-10);
}

function listaBankSlipsC6(json) {
  if (Array.isArray(json)) return json;
  if (Array.isArray(json?.content)) return json.content;
  if (Array.isArray(json?.items)) return json.items;
  if (Array.isArray(json?.data)) return json.data;
  if (Array.isArray(json?.bank_slips)) return json.bank_slips;
  if (Array.isArray(json?.results)) return json.results;
  if (json && typeof json === 'object' && (json.id || json.external_reference_id)) return [json];
  return [];
}

/** Acha o boleto pelo external_reference_id quando o id do C6 não foi gravado. */
async function consultarBoletoC6PorExternalId({ config, certPath, keyPath, externalId }) {
  const ref = String(externalId || '').trim();
  if (!ref) return null;
  const token = await getC6AccessToken({ config, certPath, keyPath });
  const agent = createMtlsAgent(certPath, keyPath);
  const res = await httpsRequest(
    `${apiBaseUrl(config.ambiente)}/v1/bank_slips?external_reference_id=${encodeURIComponent(ref)}`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'partner-software-name': 'SistemaJessica',
        'partner-software-version': '1.0.0',
      },
      agent,
    },
  );
  if (res.status < 200 || res.status >= 300) return null;
  const item = listaBankSlipsC6(res.json).find(
    (row) => String(row?.external_reference_id || row?.externalReferenceId || '') === ref,
  );
  if (!item) return null;
  const id = String(item.id || item.bank_slip_id || '').trim();
  return {
    id: id || null,
    liquidado: isC6BoletoLiquidado(item),
    resultado: item,
    dataPagamento: extractC6DataPagamento(item),
    valorPago: extractC6ValorPago(item, null),
  };
}

function normalizarSlipListaC6(item) {
  if (!item || typeof item !== 'object') return item;
  const bank =
    item.payment_method?.bank_slip && typeof item.payment_method.bank_slip === 'object'
      ? item.payment_method.bank_slip
      : {};
  const pago = primeiroPagamentoC6(item);
  return {
    ...bank,
    ...item,
    our_number: item.our_number ?? bank.our_number ?? null,
    bar_code: item.bar_code ?? bank.bar_code ?? null,
    digitable_line: item.digitable_line ?? bank.digitable_line ?? null,
    payment_date: item.payment_date ?? pago?.payment_date ?? pago?.date ?? pago?.credit_date ?? null,
    amount_paid: item.amount_paid ?? (Number(pago?.amount) > 0 ? Number(pago.amount) : undefined),
  };
}

function textosErroC6(res) {
  const j = res.json && typeof res.json === 'object' && !Array.isArray(res.json) ? res.json : {};
  return [j.detail, j.message, j.title, j.error_description, typeof j.error === 'string' ? j.error : '', res.raw]
    .filter((p) => typeof p === 'string' && p.trim())
    .map((p) => p.trim());
}

function avisoGenericoListaC6(texto) {
  return /^(?:consulte a documenta(?:cao|ção)|acesso negado)\.?$/i.test(String(texto || '').trim());
}

function listaC6Inexistente(res) {
  if (res.status === 404 || res.status === 405 || res.status === 403) return true;
  const texto = `${JSON.stringify(res.json ?? '')} ${res.raw ?? ''}`;
  if (/id' is required|parameter 'id'|unexpected on path/i.test(texto)) return true;
  // Gateway do C6, quando o aplicativo não tem a lista v2.
  const j = res.json && typeof res.json === 'object' && !Array.isArray(res.json) ? res.json : {};
  const campos = [j.detail, j.message, j.title, j.error_description, typeof j.error === 'string' ? j.error : '']
    .filter((p) => typeof p === 'string' && p.trim())
    .map((p) => p.trim());
  if (campos.length > 0 && campos.every((p) => avisoGenericoListaC6(p))) return true;
  return avisoGenericoListaC6(res.raw);
}

/**
 * Lista boletos pagos do Bolepix (/v2/bank_slips). O boleto comum (/v1) não tem
 * essa lista: o banco responde que o id é obrigatório. Nesse caso a chamada
 * devolve suportado:false, sem erro, e a baixa segue pela consulta de cada id.
 */
async function listarBoletosC6Api({
  config,
  certPath,
  keyPath,
  status = 'PAID',
  page = 0,
  size = 20,
  paymentDateFrom,
  paymentDateTo,
}) {
  const token = await getC6AccessToken({ config, certPath, keyPath });
  const agent = createMtlsAgent(certPath, keyPath);
  const qs = new URLSearchParams({
    status: String(status),
    page: String(page),
    size: String(size),
  });
  if (paymentDateFrom) qs.set('payment_date_from', paymentDateFrom);
  if (paymentDateTo) qs.set('payment_date_to', paymentDateTo);
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'partner-software-name': 'SistemaJessica',
    'partner-software-version': '1.0.0',
  };
  const base = apiBaseUrl(config.ambiente);
  const res = await httpsRequest(`${base}/v2/bank_slips?${qs}`, {
    method: 'GET',
    headers,
    agent,
  });
  if (listaC6Inexistente(res)) {
    return { itens: [], suportado: false, recebidos: 0, totalPages: 0, page: 0 };
  }
  if (res.status < 200 || res.status >= 300) {
    const especifico = textosErroC6(res).find((p) => !/^consulte a documenta/i.test(p));
    const msg = especifico || textosErroC6(res)[0] || `Lista C6 falhou (${res.status}).`;
    const err = new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
    err.status = res.status;
    throw err;
  }
  const json = res.json ?? {};
  const itens = [];
  const vistos = new Set();
  for (const item of listaBankSlipsC6(json).map(normalizarSlipListaC6)) {
    const chave = String(item?.id || item?.external_reference_id || item?.bar_code || '').trim();
    if (!chave || vistos.has(chave)) continue;
    vistos.add(chave);
    itens.push(item);
  }
  return {
    itens,
    suportado: true,
    recebidos: itens.length,
    totalPages: Number(json.total_pages ?? json.totalPages ?? 0) || 0,
    page: Number(json.page ?? page) || 0,
  };
}

async function consultarBoletoC6Api({ config, certPath, keyPath, c6BoletoId, token: tokenPronto }) {
  if (!c6BoletoId) throw new Error('Boleto sem ID C6 para consulta.');
  const token = tokenPronto || (await getC6AccessToken({ config, certPath, keyPath }));
  const agent = createMtlsAgent(certPath, keyPath);

  const res = await httpsRequest(`${apiBaseUrl(config.ambiente)}/v1/bank_slips/${encodeURIComponent(c6BoletoId)}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'partner-software-name': 'SistemaJessica',
      'partner-software-version': '1.0.0',
    },
    agent,
  });

  if (res.status < 200 || res.status >= 300) {
    const especifico = textosErroC6(res).find((p) => p !== res.raw && !/^consulte a documenta/i.test(p));
    const msg = especifico || textosErroC6(res).find((p) => p !== res.raw) || `Consulta C6 falhou (${res.status}).`;
    throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
  }

  let resultado = extractC6BoletoResponse(res.json).raw ?? res.json;
  if (Array.isArray(resultado)) resultado = resultado[0] ?? {};
  return {
    liquidado: isC6BoletoLiquidado(res.json) || isC6BoletoLiquidado(resultado),
    resultado,
    dataPagamento: extractC6DataPagamento(resultado),
    valorPago: extractC6ValorPago(resultado, null),
  };
}

/** Altera só o vencimento de um boleto já emitido. */
async function alterarVencimentoBoletoC6Api({ config, certPath, keyPath, c6BoletoId, dueDate }) {
  if (!c6BoletoId) throw new Error('Boleto sem ID C6 para alterar o vencimento.');
  const token = await getC6AccessToken({ config, certPath, keyPath });
  const agent = createMtlsAgent(certPath, keyPath);
  const body = JSON.stringify({ due_date: String(dueDate).slice(0, 10) });

  const res = await httpsRequest(`${apiBaseUrl(config.ambiente)}/v1/bank_slips/${c6BoletoId}`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      Accept: 'application/json',
      'partner-software-name': 'SistemaJessica',
      'partner-software-version': '1.0.0',
    },
    body,
    agent,
  });

  if (res.status < 200 || res.status >= 300) {
    throw new Error(extractC6ApiError(res) || `C6 rejeitou a alteração do vencimento (${res.status}).`);
  }

  return extractC6BoletoResponse(res.json);
}

/** Cancela/baixa boleto no C6 (PUT …/cancel). HTTP 204 = sucesso. */
async function cancelarBoletoC6Api({ config, certPath, keyPath, c6BoletoId }) {
  if (!c6BoletoId) throw new Error('Boleto sem ID C6 para cancelamento.');
  const token = await getC6AccessToken({ config, certPath, keyPath });
  const agent = createMtlsAgent(certPath, keyPath);

  const res = await httpsRequest(`${apiBaseUrl(config.ambiente)}/v1/bank_slips/${c6BoletoId}/cancel`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      'partner-software-name': 'SistemaJessica',
      'partner-software-version': '1.0.0',
      Accept: 'application/json',
    },
    agent,
  });

  if (res.status === 204 || (res.status >= 200 && res.status < 300)) {
    return { success: true, status: res.status, raw: res.json ?? null };
  }

  const msg =
    extractC6ApiError(res) ||
    res.json?.message ||
    res.raw ||
    `C6 rejeitou o cancelamento (${res.status}).`;
  throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
}

async function obterPdfBoletoC6Api({ config, certPath, keyPath, c6BoletoId }) {
  if (!c6BoletoId) throw new Error('Boleto sem ID C6 para PDF.');
  const token = await getC6AccessToken({ config, certPath, keyPath });
  const agent = createMtlsAgent(certPath, keyPath);

  const res = await httpsRequest(`${apiBaseUrl(config.ambiente)}/v1/bank_slips/${c6BoletoId}/pdf`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      'partner-software-name': 'SistemaJessica',
      'partner-software-version': '1.0.0',
    },
    agent,
    responseType: 'buffer',
  });

  if (res.status < 200 || res.status >= 300 || !res.buffer?.length) {
    throw new Error(`PDF C6 indisponível (${res.status}).`);
  }
  return res.buffer;
}

function partnerHeaders(token, withJson = false) {
  const h = {
    Authorization: `Bearer ${token}`,
    'partner-software-name': 'SistemaJessica',
    'partner-software-version': '1.0.0',
  };
  if (withJson) h['Content-Type'] = 'application/json';
  return h;
}

/** Txid Pix BACEN: 26–35 alfanuméricos. */
function makePixTxid(seed) {
  const raw = `SJ${String(seed || '')}${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`
    .replace(/[^a-zA-Z0-9]/g, '');
  return (raw + 'XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX').slice(0, 26);
}

function formatPixValor(valor) {
  return Number(Number(valor).toFixed(2)).toFixed(2);
}

function buildPixDevedor(cliente) {
  const taxId = onlyDigits(cliente?.cnpj ?? cliente?.cpf ?? cliente?.documento ?? '');
  const nome = (
    cliente?.nome ??
    cliente?.razao_social ??
    cliente?.nome_empresa ??
    cliente?.nome_fantasia ??
    cliente?.nome_cliente ??
    'Pagador'
  ).trim();
  if (!taxId) return { nome };
  if (taxId.length > 11) return { nome, cnpj: taxId };
  return { nome, cpf: taxId.padStart(11, '0').slice(0, 11) };
}

async function c6PixRequest({ config, certPath, keyPath, method, path, body }) {
  const token = await getC6AccessToken({ config, certPath, keyPath });
  const agent = createMtlsAgent(certPath, keyPath);
  const payload = body != null ? JSON.stringify(body) : undefined;
  const headers = partnerHeaders(token, Boolean(payload));
  if (payload) headers['Content-Length'] = Buffer.byteLength(payload);

  const res = await httpsRequest(`${apiBaseUrl(config.ambiente)}${path}`, {
    method,
    headers,
    body: payload,
    agent,
  });
  return res;
}

/** Cobrança Pix imediata (POST /v2/pix/cob ou PUT /v2/pix/cob/{txid}). */
async function criarPixCobC6Api({ config, certPath, keyPath, valor, chave, txid, expiracao = 3600, cliente, solicitacao }) {
  const pixChave = (chave || config.pix_chave || '').trim();
  if (!pixChave) throw new Error('Chave Pix C6 ausente.');

  const body = {
    calendario: { expiracao },
    valor: { original: formatPixValor(valor) },
    chave: pixChave,
    solicitacaoPagador: (solicitacao || 'Pagamento via Pix').slice(0, 140),
  };
  const devedor = buildPixDevedor(cliente || {});
  if (devedor.cpf || devedor.cnpj) body.devedor = devedor;

  const id = txid || makePixTxid(valor);
  const res = await c6PixRequest({
    config,
    certPath,
    keyPath,
    method: 'PUT',
    path: `/v2/pix/cob/${id}`,
    body,
  });

  // Fallback POST sem txid
  if (res.status >= 400) {
    const res2 = await c6PixRequest({
      config,
      certPath,
      keyPath,
      method: 'POST',
      path: '/v2/pix/cob',
      body,
    });
    if (res2.status < 200 || res2.status >= 300) {
      const msg = res2.json?.detail || res2.json?.title || res2.raw || `Pix cob falhou (${res2.status}).`;
      throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
    }
    return { ...res2.json, httpStatus: res2.status, txid: res2.json?.txid || id };
  }

  if (res.status < 200 || res.status >= 300) {
    const msg = res.json?.detail || res.json?.title || res.raw || `Pix cob falhou (${res.status}).`;
    throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
  }
  return { ...res.json, httpStatus: res.status, txid: res.json?.txid || id };
}

/** Cobrança Pix com vencimento (PUT /v2/pix/cobv/{txid}). */
async function criarPixCobvC6Api({
  config,
  certPath,
  keyPath,
  valor,
  chave,
  dataVencimento,
  cliente,
  solicitacao,
  txid,
  validadeAposVencimento = 30,
}) {
  const pixChave = (chave || config.pix_chave || '').trim();
  if (!pixChave) throw new Error('Chave Pix C6 ausente.');
  const id = txid || makePixTxid(dataVencimento);
  const body = {
    calendario: {
      dataDeVencimento: String(dataVencimento).slice(0, 10),
      validadeAposVencimento,
    },
    valor: { original: formatPixValor(valor) },
    chave: pixChave,
    solicitacaoPagador: (solicitacao || 'Pagamento via Pix').slice(0, 140),
    devedor: buildPixDevedor(cliente || {}),
  };

  const res = await c6PixRequest({
    config,
    certPath,
    keyPath,
    method: 'PUT',
    path: `/v2/pix/cobv/${id}`,
    body,
  });
  if (res.status < 200 || res.status >= 300) {
    const msg = res.json?.detail || res.json?.title || res.raw || `Pix cobv falhou (${res.status}).`;
    throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
  }
  return { ...res.json, httpStatus: res.status, txid: res.json?.txid || id };
}

async function consultarPixC6Api({ config, certPath, keyPath, txid, comVencimento = false }) {
  if (!txid) throw new Error('txid Pix obrigatório.');
  const path = comVencimento ? `/v2/pix/cobv/${txid}` : `/v2/pix/cob/${txid}`;
  const res = await c6PixRequest({ config, certPath, keyPath, method: 'GET', path });
  if (res.status < 200 || res.status >= 300) {
    const msg = res.json?.detail || res.raw || `Consulta Pix falhou (${res.status}).`;
    throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
  }
  const status = String(res.json?.status || '').toUpperCase();
  return {
    resultado: res.json,
    liquidado: status === 'CONCLUIDA',
    txid,
  };
}

async function revisarPixCobC6Api({ config, certPath, keyPath, txid, patchBody }) {
  const res = await c6PixRequest({
    config,
    certPath,
    keyPath,
    method: 'PATCH',
    path: `/v2/pix/cob/${txid}`,
    body: patchBody,
  });
  if (res.status < 200 || res.status >= 300) {
    const msg = res.json?.detail || res.raw || `Revisão Pix falhou (${res.status}).`;
    throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
  }
  return res.json;
}

async function listarRecebiveisC6Api({ config, certPath, keyPath, startDate, endDate, page = 1, size = 50 }) {
  const qs = new URLSearchParams({
    start_date: startDate,
    end_date: endDate,
    page: String(page),
    size: String(size),
  });
  const res = await c6PixRequest({
    config,
    certPath,
    keyPath,
    method: 'GET',
    path: `/v1/c6pay/statement/receivables?${qs}`,
  });
  if (res.status < 200 || res.status >= 300) {
    const msg = res.json?.detail || res.raw || `Recebíveis C6 falhou (${res.status}).`;
    throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
  }
  return res.json;
}

async function listarTransacoesC6Api({ config, certPath, keyPath, startDate, endDate, page = 1, size = 50 }) {
  const qs = new URLSearchParams({
    start_date: startDate,
    end_date: endDate,
    page: String(page),
    size: String(size),
  });
  const res = await c6PixRequest({
    config,
    certPath,
    keyPath,
    method: 'GET',
    path: `/v1/c6pay/statement/transactions?${qs}`,
  });
  if (res.status < 200 || res.status >= 300) {
    const msg = res.json?.detail || res.raw || `Transações C6 falhou (${res.status}).`;
    throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
  }
  return res.json;
}

module.exports = {
  apiBaseUrl,
  assertC6Amount,
  buildC6Payload,
  C6_AMOUNT_MIN,
  C6_AMOUNT_MAX,
  alterarVencimentoBoletoC6Api,
  cancelarBoletoC6Api,
  cleanupTemp,
  consultarBoletoC6Api,
  consultarBoletoC6PorExternalId,
  consultarPixC6Api,
  externalIdDoBoleto,
  createMtlsAgent,
  criarPixCobC6Api,
  criarPixCobvC6Api,
  downloadC6FileToTemp,
  emitirBoletoC6Api,
  extractC6ApiError,
  extractC6DataPagamento,
  extractC6ValorPago,
  getC6AccessToken,
  isC6BoletoLiquidado,
  referenciasC6,
  listaC6Inexistente,
  listarBoletosC6Api,
  listarRecebiveisC6Api,
  listarTransacoesC6Api,
  makePixTxid,
  normalizeC6Amount,
  obterPdfBoletoC6Api,
  onlyDigits,
  revisarPixCobC6Api,
};
