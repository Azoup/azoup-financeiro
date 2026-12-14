const zlib = require('zlib');
const {
  consultarBoletoSicoobApi,
  cleanupCert,
  isBoletoLiquidado,
  extractDataPagamento,
  extractValorPago,
  solicitarMovimentacaoSicoobApi,
  consultarSolicitacaoMovimentacaoSicoobApi,
  baixarArquivoMovimentacaoSicoobApi,
} = require('./sicoobClient');
const { loadSicoobCredentials } = require('./sicoobCredentials');
const {
  cleanupTemp,
  consultarBoletoC6Api,
  consultarBoletoC6PorExternalId,
  consultarPixC6Api,
  externalIdDoBoleto,
  extractC6DataPagamento,
  extractC6ValorPago,
  getC6AccessToken,
  isC6BoletoLiquidado,
  listarBoletosC6Api,
  referenciasC6,
} = require('./c6Client');
const { loadC6Credentials, loadC6CredentialsForBoleto } = require('./c6Credentials');
const { conciliarArquivoSicoob } = require('./conciliarArquivoSicoob');

function reaisParaCentavos(n) {
  return Math.round(Number(n) * 100);
}

function centavosParaReais(c) {
  return c / 100;
}

function numeroBanco(valor) {
  if (typeof valor === 'number') return Number.isFinite(valor) ? valor : 0;
  const texto = String(valor ?? '').trim();
  if (!texto) return 0;
  const normal = texto.includes(',') ? texto.replace(/\./g, '').replace(',', '.') : texto;
  const n = Number(normal);
  return Number.isFinite(n) ? n : 0;
}

function primeiroPositivo(valores) {
  for (const valor of valores) {
    const n = numeroBanco(valor);
    if (n > 0) return n;
  }
  return 0;
}

/** Multa e juros que o pagador quitou, além do título. A tarifa do banco não entra. */
function encargosPagosPeloCliente(titulo, fallbackFace) {
  const mora = primeiroPositivo([
    titulo?.valorMoraAtual,
    titulo?.valorMora,
    titulo?.valorJurosMora,
    titulo?.valorJuros,
  ]);
  const multa = primeiroPositivo([
    titulo?.valorMultaAtual,
    titulo?.valorMulta,
    titulo?.valorMultaPago,
  ]);
  const outros = primeiroPositivo([titulo?.valorOutrosAcrescimos, titulo?.valorOutroAcrescimo]);
  const campos = mora + multa + outros;
  if (campos > 0) return Math.round(campos * 100) / 100;

  const face = numeroBanco(titulo?.valorTitulo) || numeroBanco(fallbackFace);
  const tarifa = numeroBanco(titulo?.valorTarifaMovimento);
  const liquido = numeroBanco(titulo?.valorLiquido);
  const creditado =
    liquido > 0
      ? tarifa > 0
        ? centavosParaReais(reaisParaCentavos(liquido) + reaisParaCentavos(tarifa))
        : liquido
      : 0;
  const informado = primeiroPositivo([
    titulo?.valorPago,
    titulo?.valorCobrado,
    titulo?.valorTituloAtualizado,
  ]);
  const acima = Math.max(creditado, informado);
  if (face > 0 && reaisParaCentavos(acima) > reaisParaCentavos(face)) {
    return centavosParaReais(reaisParaCentavos(acima) - reaisParaCentavos(face));
  }
  return 0;
}

/** Valor que o pagador quitou. Desconto e abatimento entram; a tarifa do banco não. */
function valorPagoPeloCliente(titulo, fallback) {
  const face = numeroBanco(titulo?.valorTitulo) || numeroBanco(fallback);
  const desconto = numeroBanco(titulo?.valorDesconto);
  const abatimento = numeroBanco(titulo?.valorAbatimento);
  const acrescimo = encargosPagosPeloCliente(titulo, face);
  if (desconto > 0 || abatimento > 0) {
    const pago = centavosParaReais(
      reaisParaCentavos(face) -
        reaisParaCentavos(desconto) -
        reaisParaCentavos(abatimento) +
        reaisParaCentavos(acrescimo),
    );
    if (pago > 0) return pago;
  }
  const tarifa = numeroBanco(titulo?.valorTarifaMovimento);
  const liquido = numeroBanco(titulo?.valorLiquido);
  const atualizado = numeroBanco(titulo?.valorTituloAtualizado);
  const cobrado = numeroBanco(titulo?.valorCobrado);
  if (cobrado > 0 && reaisParaCentavos(face) - reaisParaCentavos(cobrado) >= 500) return cobrado;
  const creditado =
    liquido > 0 ? (tarifa > 0 ? centavosParaReais(reaisParaCentavos(liquido) + reaisParaCentavos(tarifa)) : liquido) : 0;
  const opcoes = [atualizado, creditado].filter((v) => v > 0);
  // Diferença pequena é tarifa do banco. Desconto dado ao cliente fica acima disso.
  const candidato = opcoes
    .filter((v) => reaisParaCentavos(face) - reaisParaCentavos(v) >= 500)
    .sort((a, b) => b - a)[0];
  if (candidato) return candidato;
  if (acrescimo > 0 && face > 0) {
    return centavosParaReais(reaisParaCentavos(face) + reaisParaCentavos(acrescimo));
  }
  return face > 0 ? face : numeroBanco(fallback);
}

function tituloDoPayload(payload) {
  if (!payload || typeof payload !== 'object') return {};
  if (payload.resultado && typeof payload.resultado === 'object' && !Array.isArray(payload.resultado)) {
    return { ...payload, ...payload.resultado };
  }
  return payload;
}

function jurosDoPagamento(boleto, dados) {
  const titulo = tituloDoPayload(dados?.payload);
  const face = numeroBanco(titulo?.valorTitulo) || numeroBanco(boleto?.valor_documento);
  const dosCampos = encargosPagosPeloCliente(titulo, face);
  if (dosCampos > 0) return dosCampos;
  const pago = numeroBanco(dados?.valorPago);
  if (face > 0 && reaisParaCentavos(pago) > reaisParaCentavos(face)) {
    return centavosParaReais(reaisParaCentavos(pago) - reaisParaCentavos(face));
  }
  return 0;
}

function nextParcelaStatus(valor, valorPago) {
  const vc = reaisParaCentavos(valor);
  const pc = reaisParaCentavos(valorPago);
  if (pc <= 0) return 'pendente';
  if (pc >= vc) return 'pago';
  return 'parcial';
}

function nextMensalidadeStatus(valor, valorPago) {
  return nextParcelaStatus(valor, valorPago);
}

function formaPagamentoBanco(origemLabel) {
  const u = String(origemLabel).toUpperCase();
  if (u.includes('PIX')) return 'Pix C6';
  if (u.includes('C6')) return 'Boleto C6';
  return 'Boleto Sicoob';
}

async function atualizarStatusVenda(admin, vendaId, userId) {
  const { data: ps } = await admin.from('parcelas_venda').select('valor, valor_pago, status').eq('venda_id', vendaId);
  const rows = ps ?? [];
  if (!rows.length) return;
  const allPaid = rows.every((r) => reaisParaCentavos(r.valor_pago) >= reaisParaCentavos(r.valor));
  const anyPaid = rows.some((r) => reaisParaCentavos(r.valor_pago) > 0);
  const allCancelled = rows.every((r) => r.status === 'cancelado');
  let status = 'pendente';
  if (allCancelled) status = 'cancelada';
  else if (allPaid) status = 'quitada';
  else if (anyPaid) status = 'parcial';
  await admin.from('vendas').update({ status }).eq('id', vendaId).eq('user_id', userId);
}

async function jaQuitadoNoSistema(admin, boleto) {
  if (boleto.mensalidade_id) {
    const { data } = await admin.from('mensalidades').select('valor, valor_pago, status').eq('id', boleto.mensalidade_id).maybeSingle();
    if (!data) return false;
    return data.status === 'pago' || reaisParaCentavos(data.valor_pago) >= reaisParaCentavos(data.valor);
  }
  if (boleto.parcela_id) {
    const { data } = await admin.from('parcelas_venda').select('valor, valor_pago, status').eq('id', boleto.parcela_id).maybeSingle();
    if (!data) return false;
    return data.status === 'pago' || reaisParaCentavos(data.valor_pago) >= reaisParaCentavos(data.valor);
  }
  return false;
}

async function tituloCanceladoNoSistema(admin, boleto) {
  if (boleto.status_registro === 'baixado') return true;
  if (boleto.mensalidade_id) {
    const { data } = await admin.from('mensalidades').select('status').eq('id', boleto.mensalidade_id).maybeSingle();
    return data?.status === 'cancelado';
  }
  if (boleto.parcela_id) {
    const { data } = await admin.from('parcelas_venda').select('status').eq('id', boleto.parcela_id).maybeSingle();
    return data?.status === 'cancelado';
  }
  return false;
}

async function aplicarDescontoRecebido(admin, userId, boleto, valorRecebido, dataPagamento, origem) {
  const novoCent = reaisParaCentavos(valorRecebido);
  if (novoCent <= 0) return { aplicado: false };
  const valor = centavosParaReais(novoCent);
  const data = String(dataPagamento || '').slice(0, 10) || null;
  const forma = formaPagamentoBanco(origem);
  const texto = `Baixa automática ${forma} com desconto do banco (${origem}).`;

  if (boleto.mensalidade_id) {
    const { data: mens } = await admin
      .from('mensalidades')
      .select('id, valor, valor_pago, status, data_pagamento')
      .eq('id', boleto.mensalidade_id)
      .maybeSingle();
    if (!mens) return { aplicado: false };
    const faceCent = reaisParaCentavos(mens.valor);
    const pagoCent = reaisParaCentavos(mens.valor_pago);
    if (novoCent >= faceCent) return { aplicado: false };
    if (faceCent === novoCent && pagoCent === novoCent) return { aplicado: false };

    await admin
      .from('mensalidades')
      .update({
        valor,
        valor_pago: valor,
        status: 'pago',
        data_pagamento: data || mens.data_pagamento || null,
        forma_pagamento: forma,
        observacao_pagamento: texto,
      })
      .eq('id', mens.id);

    const { data: pags } = await admin
      .from('pagamentos_mensalidades')
      .select('id, valor_pago')
      .eq('mensalidade_id', mens.id);
    const lista = pags ?? [];
    const alvo = lista.find(
      (p) => reaisParaCentavos(p.valor_pago) === faceCent || reaisParaCentavos(p.valor_pago) === pagoCent,
    );
    if (alvo) {
      await admin.from('pagamentos_mensalidades').update({ valor_pago: valor }).eq('id', alvo.id);
    } else if (!lista.length) {
      await admin.from('pagamentos_mensalidades').insert({
        mensalidade_id: mens.id,
        valor_pago: valor,
        data_pagamento: data,
        forma_pagamento: forma,
        observacao: texto,
        usuario_id: userId,
      });
    }

    await admin
      .from('boletos_parcela_venda')
      .update({
        status_registro: 'pago',
        valor_documento: valor,
        data_liquidacao_sicoob: data,
        ultima_consulta_sicoob: new Date().toISOString(),
      })
      .eq('id', boleto.id);
    return { aplicado: true, tipo: 'mensalidade', valor };
  }

  if (boleto.parcela_id) {
    const { data: parcela } = await admin
      .from('parcelas_venda')
      .select('id, valor, valor_pago, status, venda_id')
      .eq('id', boleto.parcela_id)
      .maybeSingle();
    if (!parcela) return { aplicado: false };
    const faceCent = reaisParaCentavos(parcela.valor);
    const pagoCent = reaisParaCentavos(parcela.valor_pago);
    if (novoCent >= faceCent) return { aplicado: false };
    if (faceCent === novoCent && pagoCent === novoCent) return { aplicado: false };

    await admin.from('parcelas_venda').update({ valor, valor_pago: valor, status: 'pago' }).eq('id', parcela.id);
    if (parcela.venda_id) await atualizarStatusVenda(admin, parcela.venda_id, userId);
    await admin
      .from('boletos_parcela_venda')
      .update({
        status_registro: 'pago',
        valor_documento: valor,
        data_liquidacao_sicoob: data,
        ultima_consulta_sicoob: new Date().toISOString(),
      })
      .eq('id', boleto.id);
    return { aplicado: true, tipo: 'venda', valor };
  }

  return { aplicado: false };
}

async function aplicarJurosRecebido(admin, boleto, jurosReais) {
  const jurosCent = reaisParaCentavos(jurosReais);
  if (jurosCent <= 0) return { aplicado: false };
  const juros = centavosParaReais(jurosCent);

  if (boleto.mensalidade_id) {
    const { data: mens } = await admin
      .from('mensalidades')
      .select('id, juros')
      .eq('id', boleto.mensalidade_id)
      .maybeSingle();
    if (!mens || reaisParaCentavos(mens.juros) >= jurosCent) return { aplicado: false };
    const { error } = await admin.from('mensalidades').update({ juros }).eq('id', mens.id);
    if (error) {
      if (/juros|column|schema cache/i.test(error.message)) return { aplicado: false };
      throw new Error(error.message);
    }
    const { data: pags } = await admin
      .from('pagamentos_mensalidades')
      .select('id, juros')
      .eq('mensalidade_id', mens.id)
      .order('data_pagamento', { ascending: false })
      .limit(1);
    const alvo = pags?.[0];
    if (alvo && reaisParaCentavos(alvo.juros) < jurosCent) {
      await admin.from('pagamentos_mensalidades').update({ juros }).eq('id', alvo.id);
    }
    return { aplicado: true, juros };
  }

  if (boleto.parcela_id) {
    const { data: parcela } = await admin
      .from('parcelas_venda')
      .select('id, juros')
      .eq('id', boleto.parcela_id)
      .maybeSingle();
    if (!parcela || reaisParaCentavos(parcela.juros) >= jurosCent) return { aplicado: false };
    const { error } = await admin.from('parcelas_venda').update({ juros }).eq('id', parcela.id);
    if (error) {
      if (/juros|column|schema cache/i.test(error.message)) return { aplicado: false };
      throw new Error(error.message);
    }
    return { aplicado: true, juros };
  }

  return { aplicado: false };
}

function principalEJuros(valorPago, jurosInformado, valorTitulo) {
  let jurosCent = reaisParaCentavos(jurosInformado);
  let informado = reaisParaCentavos(valorPago);
  const faceCent = reaisParaCentavos(valorTitulo);
  if (jurosCent > 0 && faceCent > 0 && informado >= faceCent + jurosCent) {
    informado -= jurosCent;
  } else if (jurosCent === 0 && faceCent > 0 && informado > faceCent) {
    jurosCent = informado - faceCent;
    informado = faceCent;
  }
  return { principalCent: Math.max(0, informado), jurosCent };
}

async function registrarBaixaMensalidade(admin, userId, boleto, { dataPagamento, valorPago, juros, origem, payload }) {
  const { data: mens, error } = await admin.from('mensalidades').select('*').eq('id', boleto.mensalidade_id).eq('user_id', userId).single();
  if (error || !mens) throw new Error('Mensalidade não encontrada para baixa automática.');

  const forma = formaPagamentoBanco(origem);
  const partes = principalEJuros(valorPago, juros, mens.valor);
  const principalReais = centavosParaReais(partes.principalCent);
  if (partes.principalCent > 0 && partes.principalCent < reaisParaCentavos(mens.valor)) {
    const desconto = await aplicarDescontoRecebido(admin, userId, boleto, principalReais, dataPagamento, origem);
    if (desconto.aplicado) {
      await admin.from('historico_boleto_sicoob').insert({
        boleto_id: boleto.id,
        acao: 'BAIXA_AUTOMATICA',
        usuario_id: userId,
        detalhes: `Mensalidade quitada em ${desconto.valor} com desconto do banco (${origem}).`,
        payload_resposta: payload ?? null,
      });
      return { baixado: true, tipo: 'mensalidade', mensalidadeId: mens.id };
    }
  }
  const valorCent = reaisParaCentavos(mens.valor);
  const pagoCent = reaisParaCentavos(mens.valor_pago);
  if (mens.status === 'cancelado') {
    return { baixado: false, motivo: 'mensalidade_cancelada' };
  }
  if (pagoCent >= valorCent) {
    await admin.from('boletos_parcela_venda').update({ status_registro: 'pago', data_liquidacao_sicoob: dataPagamento }).eq('id', boleto.id);
    await marcarTituloPagoSeAberto(admin, boleto, dataPagamento);
    const jurosAplicados = await aplicarJurosRecebido(admin, boleto, centavosParaReais(partes.jurosCent));
    if (jurosAplicados.aplicado) return { baixado: true, motivo: 'juros_banco', juros: jurosAplicados.juros };
    return { baixado: false, motivo: 'mensalidade_ja_quitada' };
  }

  const aplicar = Math.min(valorCent - pagoCent, partes.principalCent);
  const valorAplicarReais = centavosParaReais(aplicar);
  const jurosReais = partes.jurosCent > 0 ? centavosParaReais(partes.jurosCent) : 0;
  const obs = jurosReais
    ? `Baixa automática ${forma} (${origem}). Juros/multa: R$ ${jurosReais.toFixed(2).replace('.', ',')}`
    : `Baixa automática ${forma} (${origem})`;

  const payRow = {
    mensalidade_id: mens.id,
    valor_pago: valorAplicarReais,
    data_pagamento: dataPagamento,
    forma_pagamento: forma,
    observacao: obs,
    usuario_id: userId,
  };
  if (jurosReais > 0) payRow.juros = jurosReais;
  let { error: payErr } = await admin.from('pagamentos_mensalidades').insert(payRow);
  if (payErr && jurosReais > 0 && /juros|column|schema cache/i.test(payErr.message)) {
    delete payRow.juros;
    ({ error: payErr } = await admin.from('pagamentos_mensalidades').insert(payRow));
  }
  if (payErr) throw new Error(payErr.message);

  const novoPago = centavosParaReais(pagoCent + aplicar);
  const status = nextMensalidadeStatus(mens.valor, novoPago);
  const novoJuros = centavosParaReais(reaisParaCentavos(mens.juros) + partes.jurosCent);

  const updateRow = {
    valor_pago: novoPago,
    data_pagamento: dataPagamento,
    forma_pagamento: forma,
    observacao_pagamento: obs,
    status,
  };
  if (partes.jurosCent > 0) updateRow.juros = novoJuros;
  let { error: upErr } = await admin.from('mensalidades').update(updateRow).eq('id', mens.id);
  if (upErr && partes.jurosCent > 0 && /juros|column|schema cache/i.test(upErr.message)) {
    delete updateRow.juros;
    ({ error: upErr } = await admin.from('mensalidades').update(updateRow).eq('id', mens.id));
  }
  if (upErr) throw new Error(upErr.message);

  await admin.from('boletos_parcela_venda').update({
    status_registro: 'pago',
    data_liquidacao_sicoob: dataPagamento,
    ultima_consulta_sicoob: new Date().toISOString(),
  }).eq('id', boleto.id);

  await admin.from('historico_boleto_sicoob').insert({
    boleto_id: boleto.id,
    acao: 'BAIXA_AUTOMATICA',
    usuario_id: userId,
    detalhes: `Mensalidade quitada via ${origem} (${forma}).`,
    payload_resposta: payload ?? null,
  });

  return { baixado: true, tipo: 'mensalidade', mensalidadeId: mens.id };
}

async function registrarBaixaVenda(admin, userId, boleto, { dataPagamento, valorPago, juros, origem, payload }) {
  if (!boleto.parcela_id || !boleto.venda_id) {
    throw new Error('Boleto de venda sem parcela vinculada.');
  }

  const forma = formaPagamentoBanco(origem);
  const { data: parcela, error: pErr } = await admin
    .from('parcelas_venda')
    .select('*')
    .eq('id', boleto.parcela_id)
    .eq('venda_id', boleto.venda_id)
    .single();
  if (pErr || !parcela) throw new Error('Parcela não encontrada para baixa automática.');

  const partes = principalEJuros(valorPago, juros, parcela.valor);
  const principalReais = centavosParaReais(partes.principalCent);
  if (partes.principalCent > 0 && partes.principalCent < reaisParaCentavos(parcela.valor)) {
    const desconto = await aplicarDescontoRecebido(admin, userId, boleto, principalReais, dataPagamento, origem);
    if (desconto.aplicado) {
      await admin.from('historico_boleto_sicoob').insert({
        boleto_id: boleto.id,
        acao: 'BAIXA_AUTOMATICA',
        usuario_id: userId,
        detalhes: `Parcela quitada em ${desconto.valor} com desconto do banco (${origem}).`,
        payload_resposta: payload ?? null,
      });
      return { baixado: true, tipo: 'venda', parcelaId: parcela.id };
    }
  }

  const valorCent = reaisParaCentavos(parcela.valor);
  const pagoCent = reaisParaCentavos(parcela.valor_pago);
  if (pagoCent >= valorCent) {
    await admin.from('boletos_parcela_venda').update({ status_registro: 'pago', data_liquidacao_sicoob: dataPagamento }).eq('id', boleto.id);
    await marcarTituloPagoSeAberto(admin, boleto, dataPagamento);
    const jurosAplicados = await aplicarJurosRecebido(admin, boleto, centavosParaReais(partes.jurosCent));
    if (jurosAplicados.aplicado) return { baixado: true, motivo: 'juros_banco', juros: jurosAplicados.juros };
    return { baixado: false, motivo: 'parcela_ja_quitada' };
  }

  const aplicar = Math.min(valorCent - pagoCent, partes.principalCent);
  const valorAplicarReais = centavosParaReais(aplicar);
  const jurosReais = partes.jurosCent > 0 ? centavosParaReais(partes.jurosCent) : 0;
  const obs = jurosReais
    ? `Baixa automática ${forma} (${origem}). Juros/multa: R$ ${jurosReais.toFixed(2).replace('.', ',')}`
    : `Baixa automática ${forma} (${origem})`;

  const payRow = {
    venda_id: boleto.venda_id,
    user_id: userId,
    data_pagamento: dataPagamento,
    valor_pago: valorAplicarReais,
    observacao: obs,
  };
  if (jurosReais > 0) payRow.juros = jurosReais;
  let payIns = null;
  let payErr = null;
  const inserido = await admin.from('pagamentos_venda').insert(payRow).select('id').single();
  payIns = inserido.data;
  payErr = inserido.error;
  if (payErr && jurosReais > 0 && /juros|column|schema cache/i.test(payErr.message)) {
    delete payRow.juros;
    const retry = await admin.from('pagamentos_venda').insert(payRow).select('id').single();
    payIns = retry.data;
    payErr = retry.error;
  }
  if (payErr || !payIns) throw new Error(payErr?.message ?? 'Erro ao registrar pagamento da venda.');

  const { error: linkErr } = await admin.from('pagamento_parcelas').insert({
    pagamento_id: payIns.id,
    parcela_id: boleto.parcela_id,
    valor_aplicado: valorAplicarReais,
  });
  if (linkErr) {
    await admin.from('pagamentos_venda').delete().eq('id', payIns.id);
    throw new Error(linkErr.message);
  }

  const novoPago = centavosParaReais(pagoCent + aplicar);
  const status = nextParcelaStatus(parcela.valor, novoPago);
  const novoJuros = centavosParaReais(reaisParaCentavos(parcela.juros) + partes.jurosCent);
  const parcUpdate = { valor_pago: novoPago, status };
  if (partes.jurosCent > 0) parcUpdate.juros = novoJuros;
  let { error: parcErr } = await admin.from('parcelas_venda').update(parcUpdate).eq('id', parcela.id);
  if (parcErr && partes.jurosCent > 0 && /juros|column|schema cache/i.test(parcErr.message)) {
    delete parcUpdate.juros;
    ({ error: parcErr } = await admin.from('parcelas_venda').update(parcUpdate).eq('id', parcela.id));
  }
  if (parcErr) throw new Error(parcErr.message);

  await atualizarStatusVenda(admin, boleto.venda_id, userId);
  await admin.from('vendas_financeiro_log').insert({
    venda_id: boleto.venda_id,
    user_id: userId,
    tipo: 'pagamento_registrado',
    detalhe: {
      pagamento_id: payIns.id,
      valor: valorAplicarReais,
      origem: String(origem).toLowerCase(),
      parcela_id: boleto.parcela_id,
    },
  });

  await admin.from('boletos_parcela_venda').update({
    status_registro: 'pago',
    data_liquidacao_sicoob: dataPagamento,
    ultima_consulta_sicoob: new Date().toISOString(),
  }).eq('id', boleto.id);

  await admin.from('historico_boleto_sicoob').insert({
    boleto_id: boleto.id,
    acao: 'BAIXA_AUTOMATICA',
    usuario_id: userId,
    detalhes: `Parcela de venda quitada via ${origem} (${forma}).`,
    payload_resposta: payload ?? null,
  });

  return { baixado: true, tipo: 'venda', parcelaId: parcela.id };
}

async function aplicarBaixaBoleto(admin, userId, boleto, dadosPagamento) {
  const juros = jurosDoPagamento(boleto, dadosPagamento);
  if (boleto.status_registro === 'pago' || boleto.status_registro === 'baixado') {
    if (boleto.status_registro === 'pago') {
      const desconto = await aplicarDescontoRecebido(
        admin,
        userId,
        boleto,
        dadosPagamento.valorPago,
        dadosPagamento.dataPagamento,
        dadosPagamento.origem ?? 'SICOOB',
      );
      if (desconto.aplicado) return { baixado: true, motivo: 'desconto_banco', valor: desconto.valor };
      const jurosAplicados = await aplicarJurosRecebido(admin, boleto, juros);
      if (jurosAplicados.aplicado) return { baixado: true, motivo: 'juros_banco', juros: jurosAplicados.juros };
    }
    return { baixado: false, motivo: 'boleto_ja_baixado' };
  }

  if (await tituloCanceladoNoSistema(admin, boleto)) {
    return { baixado: false, motivo: 'titulo_cancelado' };
  }

  const quitado = await jaQuitadoNoSistema(admin, boleto);
  if (quitado) {
    const desconto = await aplicarDescontoRecebido(
      admin,
      userId,
      boleto,
      dadosPagamento.valorPago,
      dadosPagamento.dataPagamento,
      dadosPagamento.origem ?? 'SICOOB',
    );
    if (desconto.aplicado) return { baixado: true, motivo: 'desconto_banco', valor: desconto.valor };
    const jurosAplicados = await aplicarJurosRecebido(admin, boleto, juros);
    await admin.from('boletos_parcela_venda').update({
      status_registro: 'pago',
      data_liquidacao_sicoob: dadosPagamento.dataPagamento,
    }).eq('id', boleto.id);
    await marcarTituloPagoSeAberto(admin, boleto, dadosPagamento.dataPagamento);
    if (jurosAplicados.aplicado) return { baixado: true, motivo: 'juros_banco', juros: jurosAplicados.juros };
    return { baixado: false, motivo: 'titulo_ja_quitado' };
  }

  const ctx = {
    dataPagamento: dadosPagamento.dataPagamento,
    valorPago: dadosPagamento.valorPago ?? boleto.valor_documento,
    juros,
    origem: dadosPagamento.origem ?? 'SICOOB',
    payload: dadosPagamento.payload ?? null,
  };

  if (boleto.mensalidade_id) {
    return registrarBaixaMensalidade(admin, userId, boleto, ctx);
  }
  return registrarBaixaVenda(admin, userId, boleto, ctx);
}

async function consultarEBaixarBoletoSicoob(admin, userId, boleto, origem = 'POLLING') {
  const creds = await loadSicoobCredentials(admin, userId, boleto.emitente_id);
  if (!creds) return { baixado: false, motivo: 'sicoob_inativo', boletoId: boleto.id };

  try {
    const consulta = await consultarBoletoSicoobApi({
      config: creds.config,
      certPath: creds.certPath,
      senha: creds.senha,
      boleto,
    });

    await admin
      .from('boletos_parcela_venda')
      .update({ ultima_consulta_sicoob: new Date().toISOString() })
      .eq('id', boleto.id);

    if (!consulta.liquidado) {
      return { baixado: false, motivo: 'em_aberto', boletoId: boleto.id, situacao: consulta.resultado?.situacaoBoleto ?? null };
    }

    return aplicarBaixaBoleto(admin, userId, boleto, {
      dataPagamento: consulta.dataPagamento,
      valorPago: consulta.valorPago,
      origem,
      payload: consulta.resultado,
    });
  } finally {
    cleanupCert(creds.certPath);
  }
}

function idC6Util(valor) {
  const id = String(valor || '').trim();
  return id.length >= 16 ? id : '';
}

async function idC6DoHistorico(admin, boletoId) {
  const { data, error } = await admin
    .from('historico_boleto_sicoob')
    .select('payload_resposta')
    .eq('boleto_id', boletoId)
    .not('payload_resposta', 'is', null)
    .order('criado_em', { ascending: false })
    .limit(8);
  if (error) return '';
  for (const row of data ?? []) {
    const id = idC6Util(referenciasC6(row.payload_resposta).id);
    if (id) return id;
  }
  return '';
}

async function gravarIdC6(admin, boleto, c6Id, externalId) {
  const patch = {};
  if (c6Id && c6Id !== boleto.c6_boleto_id) patch.c6_boleto_id = c6Id;
  if (externalId && externalId !== boleto.c6_external_id) patch.c6_external_id = externalId;
  if (!Object.keys(patch).length) return;
  await admin.from('boletos_parcela_venda').update(patch).eq('id', boleto.id);
}

async function consultarEBaixarBoletoC6(admin, userId, boleto, origem = 'POLLING_C6') {
  const creds = await loadC6CredentialsForBoleto(admin, boleto);
  if (!creds) return { baixado: false, motivo: 'c6_inativo', boletoId: boleto.id };

  try {
    if (boleto.pix_txid) {
      try {
        const pix = await consultarPixC6Api({
          config: creds.config,
          certPath: creds.certPath,
          keyPath: creds.keyPath,
          txid: boleto.pix_txid,
          comVencimento: true,
        });
        await admin
          .from('boletos_parcela_venda')
          .update({
            ultima_consulta_sicoob: new Date().toISOString(),
            pix_status: pix.resultado?.status ?? boleto.pix_status,
          })
          .eq('id', boleto.id);
        if (pix.liquidado) {
          const pago = Array.isArray(pix.resultado?.pix) ? pix.resultado.pix[0] : null;
          return aplicarBaixaBoleto(admin, userId, boleto, {
            dataPagamento: String(pago?.horario || new Date().toISOString()).slice(0, 10),
            valorPago: Number(pago?.valor || boleto.valor_documento),
            origem: `${origem}_PIX`,
            payload: pix.resultado,
          });
        }
      } catch (e) {
        console.warn('[c6] consulta pix:', e.message);
      }
    }

    let c6Id = idC6Util(boleto.c6_boleto_id);
    const externalId = externalIdDoBoleto(boleto);
    if (!c6Id) c6Id = await idC6DoHistorico(admin, boleto.id);
    if (!c6Id && externalId) {
      const achado = await consultarBoletoC6PorExternalId({
        config: creds.config,
        certPath: creds.certPath,
        keyPath: creds.keyPath,
        externalId,
      });
      if (achado?.id) c6Id = idC6Util(achado.id);
      if (achado?.liquidado && c6Id) {
        await gravarIdC6(admin, boleto, c6Id, externalId);
        return aplicarBaixaBoleto(admin, userId, boleto, {
          dataPagamento: achado.dataPagamento,
          valorPago: achado.valorPago ?? boleto.valor_documento,
          origem,
          payload: achado.resultado,
        });
      }
    }
    if (c6Id) await gravarIdC6(admin, boleto, c6Id, externalId);

    if (!c6Id) {
      await admin
        .from('boletos_parcela_venda')
        .update({ ultima_consulta_sicoob: new Date().toISOString() })
        .eq('id', boleto.id);
      return { baixado: false, motivo: 'sem_id_c6', boletoId: boleto.id };
    }

    const consulta = await consultarBoletoC6Api({
      config: creds.config,
      certPath: creds.certPath,
      keyPath: creds.keyPath,
      c6BoletoId: c6Id,
    });

    await admin
      .from('boletos_parcela_venda')
      .update({ ultima_consulta_sicoob: new Date().toISOString() })
      .eq('id', boleto.id);

    if (!consulta.liquidado) {
      return {
        baixado: false,
        motivo: 'em_aberto',
        boletoId: boleto.id,
        situacao: consulta.resultado?.status ?? null,
      };
    }

    return aplicarBaixaBoleto(admin, userId, boleto, {
      dataPagamento: consulta.dataPagamento,
      valorPago: consulta.valorPago ?? boleto.valor_documento,
      origem,
      payload: consulta.resultado,
    });
  } finally {
    if (!creds.bundled) {
      cleanupTemp(creds.certPath);
      cleanupTemp(creds.keyPath);
    }
  }
}

async function consultarEBaixarBoleto(admin, userId, boletoId, origem = 'POLLING') {
  const { data: boleto, error } = await admin
    .from('boletos_parcela_venda')
    .select('*')
    .eq('id', boletoId)
    .eq('user_id', userId)
    .single();
  if (error || !boleto) throw new Error('Boleto não encontrado.');

  if (boleto.tipo_emissao === 'c6') {
    const aberto = boleto.status_registro === 'registrado' || boleto.status_registro === 'pendente';
    if (!aberto) return { baixado: false, motivo: 'nao_elegivel', boletoId };
    return consultarEBaixarBoletoC6(admin, userId, boleto, origem.includes('C6') ? origem : 'POLLING_C6');
  }

  if (boleto.status_registro !== 'registrado') {
    return { baixado: false, motivo: 'nao_elegivel', boletoId };
  }
  if (boleto.tipo_emissao === 'sicoob') {
    return consultarEBaixarBoletoSicoob(admin, userId, boleto, origem);
  }
  return { baixado: false, motivo: 'nao_elegivel', boletoId };
}

async function baixarPorWebhookPayload(admin, payload) {
  const nossoNumero = String(payload?.nossoNumero ?? payload?.nosso_numero ?? '').trim();
  const numeroCliente = Number(payload?.numeroCliente ?? payload?.numero_cliente ?? 0);
  if (!nossoNumero || !numeroCliente) {
    throw new Error('Webhook sem nossoNumero ou numeroCliente.');
  }
  const fonteWebhook =
    payload?.resultado && typeof payload.resultado === 'object'
      ? { ...payload, ...payload.resultado }
      : payload;
  if (!isBoletoLiquidado(fonteWebhook)) {
    return { baixado: false, motivo: 'situacao_nao_liquidada' };
  }

  const { data: configs } = await admin.from('config_sicoob').select('user_id, webhook_token').eq('numero_cliente', numeroCliente).eq('ativo', true);
  const configRows = configs ?? [];
  if (!configRows.length) {
    throw new Error('Nenhuma configuração Sicoob para o convênio informado.');
  }

  const { data: boletos } = await admin
    .from('boletos_parcela_venda')
    .select('*')
    .eq('nosso_numero_banco', nossoNumero)
    .eq('tipo_emissao', 'sicoob')
    .in(
      'user_id',
      configRows.map((c) => c.user_id),
    )
    .limit(1);

  let boleto = boletos?.[0];
  if (!boleto) {
    const chave = chaveNossoNumero(nossoNumero);
    const { data: candidatos } = await admin
      .from('boletos_parcela_venda')
      .select('*')
      .eq('tipo_emissao', 'sicoob')
      .in(
        'user_id',
        configRows.map((c) => c.user_id),
      )
      .in('status_registro', ['registrado', 'erro'])
      .limit(1000);
    boleto = (candidatos ?? []).find((row) => chave && chaveNossoNumero(row.nosso_numero_banco) === chave);
  }
  if (!boleto) {
    return { baixado: false, motivo: 'boleto_nao_encontrado' };
  }

  const cfg = configRows.find((c) => c.user_id === boleto.user_id);
  if (cfg?.webhook_token && payload._webhookToken && cfg.webhook_token !== payload._webhookToken) {
    throw new Error('Token do webhook inválido.');
  }

  return aplicarBaixaBoleto(admin, boleto.user_id, boleto, {
    dataPagamento: extractDataPagamento(payload?.resultado ?? payload),
    valorPago: extractValorPago(payload?.resultado ?? payload, boleto.valor_documento),
    origem: 'WEBHOOK',
    payload,
  });
}

async function baixarPorWebhookPayloadC6(admin, payload) {
  const refs = referenciasC6(payload);
  const c6Id = refs.id;
  const externalId = refs.externalId;

  if (!c6Id && !externalId) {
    throw new Error('Webhook C6 sem id do boleto.');
  }

  const statusObj = payload?.data ?? payload;
  if (!isC6BoletoLiquidado(statusObj) && !isC6BoletoLiquidado(payload)) {
    const paidHint = Number(statusObj?.amount_paid ?? statusObj?.paid_amount ?? 0);
    if (!(paidHint > 0) && !String(payload?.event ?? payload?.type ?? '').toLowerCase().includes('paid')) {
      return { baixado: false, motivo: 'situacao_nao_liquidada' };
    }
  }

  let boleto = null;
  if (c6Id) {
    const { data, error } = await admin
      .from('boletos_parcela_venda')
      .select('*')
      .eq('tipo_emissao', 'c6')
      .eq('c6_boleto_id', c6Id)
      .limit(1);
    if (error) throw new Error(error.message);
    boleto = data?.[0] ?? null;
  }
  if (!boleto && externalId) {
    const { data, error } = await admin
      .from('boletos_parcela_venda')
      .select('*')
      .eq('tipo_emissao', 'c6')
      .eq('c6_external_id', externalId)
      .limit(1);
    if (error) throw new Error(error.message);
    boleto = data?.[0] ?? null;
  }
  if (!boleto && externalId) {
    boleto = await buscarBoletoC6PelaReferencia(admin, externalId);
  }
  if (!boleto) {
    return { baixado: false, motivo: 'boleto_nao_encontrado' };
  }

  if (payload._webhookToken) {
    const { data: cfg } = await admin
      .from('config_c6')
      .select('webhook_token')
      .eq('user_id', boleto.user_id)
      .eq('ativo', true)
      .maybeSingle();
    if (cfg?.webhook_token && cfg.webhook_token !== payload._webhookToken) {
      throw new Error('Token do webhook C6 inválido.');
    }
  }

  return aplicarBaixaBoleto(admin, boleto.user_id, boleto, {
    dataPagamento: extractC6DataPagamento(payload),
    valorPago: extractC6ValorPago(payload, boleto.valor_documento),
    origem: 'WEBHOOK_C6',
    payload,
  });
}

async function marcarTituloPagoSeAberto(admin, boleto, dataPagamento) {
  const data = String(dataPagamento || '').slice(0, 10) || null;
  const abertos = ['pendente', 'parcial', 'atrasado'];
  if (boleto.mensalidade_id) {
    const { data: mens } = await admin
      .from('mensalidades')
      .select('id, valor, status, data_pagamento')
      .eq('id', boleto.mensalidade_id)
      .maybeSingle();
    if (!mens || !abertos.includes(mens.status)) return;
    await admin
      .from('mensalidades')
      .update({
        status: 'pago',
        valor_pago: mens.valor,
        data_pagamento: mens.data_pagamento || data,
      })
      .eq('id', mens.id);
    return;
  }
  if (boleto.parcela_id) {
    const { data: parcela } = await admin
      .from('parcelas_venda')
      .select('id, valor, status')
      .eq('id', boleto.parcela_id)
      .maybeSingle();
    if (!parcela || !abertos.includes(parcela.status)) return;
    await admin.from('parcelas_venda').update({ status: 'pago', valor_pago: parcela.valor }).eq('id', parcela.id);
  }
}

/** Boleto já pago no banco, mas a mensalidade/parcela ficou em aberto. */
async function reconciliarTitulosPagosPeloBanco(admin, userId) {
  const { data, error } = await admin
    .from('boletos_parcela_venda')
    .select('mensalidade_id, parcela_id, data_liquidacao_sicoob')
    .eq('user_id', userId)
    .eq('status_registro', 'pago')
    .limit(1000);
  if (error || !data?.length) return;

  const abertos = ['pendente', 'parcial', 'atrasado'];
  const dataPorMens = new Map();
  const dataPorParcela = new Map();
  for (const boleto of data) {
    if (boleto.mensalidade_id && !dataPorMens.has(boleto.mensalidade_id)) {
      dataPorMens.set(boleto.mensalidade_id, boleto.data_liquidacao_sicoob);
    }
    if (boleto.parcela_id && !dataPorParcela.has(boleto.parcela_id)) {
      dataPorParcela.set(boleto.parcela_id, boleto.data_liquidacao_sicoob);
    }
  }

  const mensIds = [...dataPorMens.keys()];
  if (mensIds.length) {
    const { data: mens } = await admin
      .from('mensalidades')
      .select('id, valor, status, data_pagamento')
      .in('id', mensIds)
      .in('status', abertos);
    for (const m of mens ?? []) {
      const data = String(dataPorMens.get(m.id) || m.data_pagamento || '').slice(0, 10) || null;
      await admin
        .from('mensalidades')
        .update({ status: 'pago', valor_pago: m.valor, data_pagamento: data })
        .eq('id', m.id);
    }
  }

  const parcelaIds = [...dataPorParcela.keys()];
  if (parcelaIds.length) {
    const { data: parcelas } = await admin
      .from('parcelas_venda')
      .select('id, valor, status')
      .in('id', parcelaIds)
      .in('status', abertos);
    for (const p of parcelas ?? []) {
      await admin.from('parcelas_venda').update({ status: 'pago', valor_pago: p.valor }).eq('id', p.id);
    }
  }
}

function esperar(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hojeIsoBrasil() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
}

function somarDiasIso(iso, dias) {
  const [y, m, d] = String(iso).split('-').map((n) => Number(n));
  const data = new Date(Date.UTC(y, m - 1, d));
  data.setUTCDate(data.getUTCDate() + dias);
  return data.toISOString().slice(0, 10);
}

function janelaLiquidacao(indice) {
  const fim = somarDiasIso(hojeIsoBrasil(), -indice * 2);
  const inicio = somarDiasIso(fim, -1);
  return { dataInicial: inicio, dataFinal: fim };
}

/** Os dois últimos dias já fechados. Em 10/12, 08/12 e 09/12, sem incluir hoje. */
function janelaDiasFechados() {
  const fim = somarDiasIso(hojeIsoBrasil(), -1);
  const inicio = somarDiasIso(fim, -1);
  return { dataInicial: inicio, dataFinal: fim };
}

function janelasDaConsulta(indiceInicial, quantidade) {
  const lista = [];
  for (let i = 0; i < quantidade; i += 1) lista.push(janelaLiquidacao(indiceInicial + i));
  if (indiceInicial === 0) {
    const fechada = janelaDiasFechados();
    const jaTem = lista.some(
      (janela) => janela.dataInicial === fechada.dataInicial && janela.dataFinal === fechada.dataFinal,
    );
    if (!jaTem) lista.unshift(fechada);
  }
  return lista;
}

function chaveNossoNumero(valor) {
  const bruto = String(valor ?? '').trim();
  const parte = bruto.includes('-') ? bruto.split('-')[0] : bruto;
  return parte.replace(/\D/g, '').replace(/^0+/, '');
}

function chavesNossoNumero(valor) {
  const bruto = String(valor ?? '').trim();
  const chaves = new Set();
  const base = chaveNossoNumero(bruto);
  if (base) chaves.add(base);
  if (bruto.includes('-')) {
    const comDigito = bruto.replace(/\D/g, '').replace(/^0+/, '');
    if (comDigito) chaves.add(comDigito);
  }
  return [...chaves];
}

function chaveSeuNumero(valor) {
  return String(valor ?? '').trim().toUpperCase().slice(0, 15);
}

function unzipPrimeiroJson(base64) {
  const buf = Buffer.from(String(base64).replace(/\s/g, ''), 'base64');
  const textoDireto = buf.toString('utf8').trim();
  if (textoDireto.startsWith('[') || textoDireto.startsWith('{')) return textoDireto;
  if (buf.length < 30 || buf.readUInt32LE(0) !== 0x04034b50) {
    throw new Error('Arquivo de liquidação do Sicoob em formato inesperado.');
  }
  const flags = buf.readUInt16LE(6);
  const method = buf.readUInt16LE(8);
  const nameLen = buf.readUInt16LE(26);
  const extraLen = buf.readUInt16LE(28);
  let compSize = buf.readUInt32LE(18);
  const dataStart = 30 + nameLen + extraLen;
  if (flags & 0x8 || !compSize) {
    const proximo = buf.indexOf(Buffer.from([0x50, 0x4b]), dataStart + 1);
    compSize = (proximo > dataStart ? proximo : buf.length) - dataStart;
  }
  const compressed = buf.subarray(dataStart, dataStart + compSize);
  const content = method === 0 ? compressed : method === 8 ? zlib.inflateRawSync(compressed) : null;
  if (!content) throw new Error('Não foi possível ler o arquivo de liquidação do Sicoob.');
  return content.toString('utf8');
}

function titulosDaLiquidacao(base64) {
  const texto = unzipPrimeiroJson(base64);
  const json = JSON.parse(texto);
  const lista = Array.isArray(json) ? json : Array.isArray(json?.resultado) ? json.resultado : [];
  return lista.filter((item) => {
    const sigla = String(item?.siglaMovimento ?? '').toUpperCase();
    const tipo = Number(item?.codigoTipoMovimento ?? 0);
    if (sigla.startsWith('BAIX') || tipo === 6) return false;
    return sigla.startsWith('LIQU') || tipo === 5 || Boolean(item?.dataLiquidacao);
  });
}

async function listarSicoobPorStatus(admin, userId, status) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await admin
      .from('boletos_parcela_venda')
      .select('*')
      .eq('user_id', userId)
      .eq('tipo_emissao', 'sicoob')
      .eq('status_registro', status)
      .order('id', { ascending: true })
      .range(from, from + 999);
    if (error) throw new Error(error.message);
    rows.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  return rows;
}

async function mapasSicoob(admin, userId) {
  const [abertos, pagos] = await Promise.all([
    listarSicoobPorStatus(admin, userId, 'registrado'),
    listarSicoobPorStatus(admin, userId, 'pago'),
  ]);
  const porNumero = new Map();
  const porSeu = new Map();
  for (const boleto of [...pagos, ...abertos]) {
    for (const chave of chavesNossoNumero(boleto.nosso_numero_banco)) porNumero.set(chave, boleto);
    for (const origem of [boleto.sicoob_seu_numero, boleto.numero_documento]) {
      const seu = chaveSeuNumero(origem);
      if (seu) porSeu.set(seu, boleto);
    }
  }
  return { porNumero, porSeu };
}

async function aplicarArquivoLiquidacao(admin, userId, creds, codigo, idArquivo, mapas) {
  const base64 = await baixarArquivoMovimentacaoSicoobApi({
    config: creds.config,
    certPath: creds.certPath,
    senha: creds.senha,
    codigoSolicitacao: codigo,
    idArquivo,
  });
  const aplicados = [];
  for (const titulo of titulosDaLiquidacao(base64)) {
    const boleto =
      chavesNossoNumero(titulo.numeroTitulo)
        .map((chave) => mapas.porNumero.get(chave))
        .find(Boolean) || mapas.porSeu.get(chaveSeuNumero(titulo.seuNumero));
    if (!boleto) continue;
    const dataPagamento = String(titulo.dataLiquidacao || titulo.dataMovimentoLiquidacao || hojeIsoBrasil()).slice(0, 10);
    const valorPago = valorPagoPeloCliente(titulo, boleto.valor_documento);
    const baixa = await aplicarBaixaBoleto(admin, userId, boleto, {
      dataPagamento,
      valorPago: valorPago > 0 ? valorPago : boleto.valor_documento,
      origem: 'LIQUIDACAO_SICOOB',
      payload: titulo,
    });
    for (const chave of chavesNossoNumero(boleto.nosso_numero_banco)) mapas.porNumero.delete(chave);
    const seuBoleto = chaveSeuNumero(boleto.sicoob_seu_numero || boleto.numero_documento);
    if (seuBoleto) mapas.porSeu.delete(seuBoleto);
    aplicados.push({ boletoId: boleto.id, origem: 'movimentacao', ...baixa });
  }
  return aplicados;
}

async function arquivosDaSolicitacao(creds, codigo, deadline) {
  let arquivos = [];
  for (let tentativa = 0; tentativa < 8; tentativa += 1) {
    if (Date.now() > deadline - 2000) break;
    if (tentativa > 0) await esperar(1000);
    const consulta = await consultarSolicitacaoMovimentacaoSicoobApi({
      config: creds.config,
      certPath: creds.certPath,
      senha: creds.senha,
      codigoSolicitacao: codigo,
    });
    if (consulta.pronto && consulta.idArquivos?.length) {
      arquivos = consulta.idArquivos;
      break;
    }
  }
  return arquivos;
}

async function baixarLiquidacoesSicoob(admin, userId, indiceInicial, janelas, deadline) {
  const creds = await loadSicoobCredentials(admin, userId);
  if (!creds) return { baixados: 0, resultados: [], pendentes: [], processadas: 0 };

  const resultados = [];
  const falhas = [];
  const pendentes = [];
  let baixados = 0;
  let processadas = 0;
  let ipBloqueado = false;
  try {
    const mapas = await mapasSicoob(admin, userId);
    const pedidos = [];
    for (const janela of janelasDaConsulta(indiceInicial, janelas)) {
      if (Date.now() > deadline || ipBloqueado) break;
      processadas += 1;
      try {
        const codigo = await solicitarMovimentacaoSicoobApi({
          config: creds.config,
          certPath: creds.certPath,
          senha: creds.senha,
          tipoMovimento: 5,
          dataInicial: janela.dataInicial,
          dataFinal: janela.dataFinal,
        });
        pedidos.push({ janela, codigo });
      } catch (e) {
        if (erroIpSicoob(e.message)) ipBloqueado = true;
        falhas.push({
          boletoId: null,
          origem: 'movimentacao',
          baixado: false,
          erro: e.message,
          periodo: `${janela.dataInicial} a ${janela.dataFinal}`,
        });
      }
    }

    for (const pedido of pedidos) {
      if (Date.now() > deadline) {
        pendentes.push(pedido);
        continue;
      }
      try {
        const arquivos = await arquivosDaSolicitacao(creds, pedido.codigo, deadline);
        if (!arquivos.length) {
          pendentes.push(pedido);
          continue;
        }
        for (const idArquivo of arquivos) {
          if (Date.now() > deadline) break;
          const aplicados = await aplicarArquivoLiquidacao(
            admin,
            userId,
            creds,
            pedido.codigo,
            idArquivo,
            mapas,
          );
          resultados.push(...aplicados);
          baixados += aplicados.filter((item) => item.baixado).length;
        }
      } catch (e) {
        if (erroIpSicoob(e.message)) ipBloqueado = true;
        falhas.push({
          boletoId: null,
          origem: 'movimentacao',
          baixado: false,
          erro: e.message,
          periodo: `${pedido.janela.dataInicial} a ${pedido.janela.dataFinal}`,
        });
        if (ipBloqueado) break;
      }
    }
  } finally {
    cleanupCert(creds.certPath);
  }

  const semBaixa = resultados.every((item) => !item.baixado);
  if (ipBloqueado || (semBaixa && pendentes.length === 0)) {
    resultados.push(...falhas);
  }
  return { baixados, resultados, ipBloqueado, pendentes, processadas };
}

async function baixarLiquidacoesPendentesSicoob(admin, userId, pendentes, deadline) {
  if (!pendentes?.length) return { baixados: 0, resultados: [], ipBloqueado: false };
  const creds = await loadSicoobCredentials(admin, userId);
  if (!creds) return { baixados: 0, resultados: [], ipBloqueado: false };
  const resultados = [];
  let baixados = 0;
  let ipBloqueado = false;
  try {
    const mapas = await mapasSicoob(admin, userId);
    for (const pedido of pendentes) {
      if (Date.now() > deadline || ipBloqueado) break;
      try {
        const arquivos = await arquivosDaSolicitacao(creds, pedido.codigo, deadline);
        for (const idArquivo of arquivos) {
          const aplicados = await aplicarArquivoLiquidacao(
            admin,
            userId,
            creds,
            pedido.codigo,
            idArquivo,
            mapas,
          );
          resultados.push(...aplicados);
          baixados += aplicados.filter((item) => item.baixado).length;
        }
      } catch (e) {
        if (erroIpSicoob(e.message)) ipBloqueado = true;
        resultados.push({
          boletoId: null,
          origem: 'movimentacao',
          baixado: false,
          erro: e.message,
          periodo: `${pedido.janela.dataInicial} a ${pedido.janela.dataFinal}`,
        });
      }
    }
  } finally {
    cleanupCert(creds.certPath);
  }
  return { baixados, resultados, ipBloqueado };
}

async function listarC6RegistradoSemId(admin, userId, limit) {
  const base = () =>
    admin
      .from('boletos_parcela_venda')
      .select('id')
      .eq('user_id', userId)
      .eq('tipo_emissao', 'c6')
      .eq('status_registro', 'registrado')
      .order('ultima_consulta_sicoob', { ascending: true, nullsFirst: true })
      .limit(limit);

  const [{ data: nulos, error: erroNulos }, { data: vazios, error: erroVazios }] = await Promise.all([
    base().is('c6_boleto_id', null),
    base().eq('c6_boleto_id', ''),
  ]);
  if (erroNulos) throw new Error(erroNulos.message);
  if (erroVazios) throw new Error(erroVazios.message);
  const vistos = new Set();
  const rows = [];
  for (const row of [...(nulos ?? []), ...(vazios ?? [])]) {
    if (vistos.has(row.id)) continue;
    vistos.add(row.id);
    rows.push(row);
    if (rows.length >= limit) break;
  }
  return rows;
}

async function listarBoletosParaConsulta(admin, userId, limit, tipo) {
  const hoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
  const base = () => {
    let query = admin.from('boletos_parcela_venda').select('id').eq('user_id', userId);
    if (tipo === 'c6') {
      query = query
        .eq('tipo_emissao', 'c6')
        .in('status_registro', ['registrado', 'pendente'])
        .not('c6_boleto_id', 'is', null)
        .neq('c6_boleto_id', '');
    } else if (tipo) {
      query = query.eq('tipo_emissao', tipo).eq('status_registro', 'registrado');
    } else {
      query = query.in('tipo_emissao', ['sicoob', 'c6']).eq('status_registro', 'registrado');
    }
    return query;
  };

  const { data: vencidos, error } = await base()
    .lte('data_vencimento', hoje)
    .order('ultima_consulta_sicoob', { ascending: true, nullsFirst: true })
    .order('data_vencimento', { ascending: true })
    .limit(limit);
  if (error) throw new Error(error.message);

  const escolhidos = vencidos ?? [];
  if (escolhidos.length >= limit) return escolhidos;

  const { data: futuros, error: erroFuturos } = await base()
    .gt('data_vencimento', hoje)
    .order('ultima_consulta_sicoob', { ascending: true, nullsFirst: true })
    .order('data_vencimento', { ascending: true })
    .limit(limit - escolhidos.length);
  if (erroFuturos) throw new Error(erroFuturos.message);
  return [...escolhidos, ...(futuros ?? [])];
}

function erroIpSicoob(mensagem) {
  return /IPs autorizados|bloqueou o IP/i.test(String(mensagem ?? ''));
}

async function consultarFila(admin, userId, fila, origem, deadline) {
  const resultados = [];
  for (const row of fila) {
    if (Date.now() > deadline) break;
    try {
      const r = await consultarEBaixarBoleto(admin, userId, row.id, origem);
      resultados.push({ boletoId: row.id, origem, ...r });
    } catch (e) {
      await admin
        .from('boletos_parcela_venda')
        .update({ ultima_consulta_sicoob: new Date().toISOString() })
        .eq('id', row.id);
      resultados.push({ boletoId: row.id, origem, baixado: false, erro: e.message });
    }
  }
  return resultados;
}

function valorPagoDoPayload(boleto, payload) {
  if (boleto?.tipo_emissao === 'c6') return extractC6ValorPago(payload, boleto.valor_documento);
  return valorPagoPeloCliente(tituloDoPayload(payload), boleto?.valor_documento);
}

async function completarJurosDasBaixasAnteriores(admin, userId, pagina, deadline) {
  const tamanho = 80;
  const from = Math.max(0, pagina) * tamanho;
  const { data, error } = await admin
    .from('historico_boleto_sicoob')
    .select('boleto_id, payload_resposta')
    .eq('usuario_id', userId)
    .eq('acao', 'BAIXA_AUTOMATICA')
    .order('criado_em', { ascending: false })
    .range(from, from + tamanho - 1);
  if (error) throw new Error(error.message);
  const linhas = data ?? [];
  if (!linhas.length) return { resultados: [], esgotado: true };

  const porBoleto = new Map();
  for (const row of linhas) {
    if (row.boleto_id && row.payload_resposta && !porBoleto.has(row.boleto_id)) {
      porBoleto.set(row.boleto_id, row.payload_resposta);
    }
  }
  const ids = [...porBoleto.keys()];
  const resultados = [];
  if (ids.length) {
    const { data: boletos, error: erroBoletos } = await admin
      .from('boletos_parcela_venda')
      .select('*')
      .in('id', ids)
      .eq('user_id', userId);
    if (erroBoletos) throw new Error(erroBoletos.message);
    for (const boleto of boletos ?? []) {
      if (Date.now() > deadline) break;
      const payload = porBoleto.get(boleto.id);
      const valorPago = valorPagoDoPayload(boleto, payload);
      const juros = jurosDoPagamento(boleto, { payload, valorPago });
      if (!(juros > 0)) continue;
      const aplicado = await aplicarJurosRecebido(admin, boleto, juros);
      if (aplicado.aplicado) {
        resultados.push({
          boletoId: boleto.id,
          origem: 'juros_anterior',
          baixado: true,
          juros: aplicado.juros,
        });
      }
    }
  }
  return { resultados, esgotado: linhas.length < tamanho };
}

async function listarPagosAtrasadosSemJuros(admin, userId, tipo, limit) {
  const { data, error } = await admin
    .from('boletos_parcela_venda')
    .select('*')
    .eq('user_id', userId)
    .eq('tipo_emissao', tipo)
    .eq('status_registro', 'pago')
    .order('ultima_consulta_sicoob', { ascending: true, nullsFirst: true })
    .limit(100);
  if (error) throw new Error(error.message);
  const atrasados = (data ?? []).filter((boleto) => {
    const venc = String(boleto.data_vencimento || '').slice(0, 10);
    const liq = String(boleto.data_liquidacao_sicoob || '').slice(0, 10);
    return Boolean(venc && liq && liq > venc);
  });
  if (!atrasados.length) return [];

  const mensIds = [...new Set(atrasados.map((boleto) => boleto.mensalidade_id).filter(Boolean))];
  const parcIds = [...new Set(atrasados.map((boleto) => boleto.parcela_id).filter(Boolean))];
  const semJurosMens = new Set();
  const semJurosParc = new Set();
  if (mensIds.length) {
    const { data: mens, error: erroMens } = await admin.from('mensalidades').select('id, juros').in('id', mensIds);
    if (erroMens) throw new Error(erroMens.message);
    for (const mensalidade of mens ?? []) {
      if (reaisParaCentavos(mensalidade.juros) <= 0) semJurosMens.add(mensalidade.id);
    }
  }
  if (parcIds.length) {
    const { data: parcelas, error: erroParcelas } = await admin
      .from('parcelas_venda')
      .select('id, juros')
      .in('id', parcIds);
    if (erroParcelas) throw new Error(erroParcelas.message);
    for (const parcela of parcelas ?? []) {
      if (reaisParaCentavos(parcela.juros) <= 0) semJurosParc.add(parcela.id);
    }
  }
  return atrasados
    .filter(
      (boleto) =>
        (boleto.mensalidade_id && semJurosMens.has(boleto.mensalidade_id)) ||
        (boleto.parcela_id && semJurosParc.has(boleto.parcela_id)),
    )
    .slice(0, limit);
}

async function reconsultarJurosDePagos(admin, userId, boletos, origem, deadline) {
  const resultados = [];
  for (const boleto of boletos) {
    if (Date.now() > deadline) break;
    try {
      const r =
        boleto.tipo_emissao === 'c6'
          ? await consultarEBaixarBoletoC6(admin, userId, boleto, origem)
          : await consultarEBaixarBoletoSicoob(admin, userId, boleto, origem);
      resultados.push({ boletoId: boleto.id, origem, ...r });
    } catch (e) {
      await admin
        .from('boletos_parcela_venda')
        .update({ ultima_consulta_sicoob: new Date().toISOString() })
        .eq('id', boleto.id);
      resultados.push({ boletoId: boleto.id, origem, baixado: false, erro: e.message });
      if (erroIpSicoob(e.message)) break;
    }
  }
  return resultados;
}

function chaveNumeroC6(valor) {
  const digitos = String(valor ?? '').replace(/\D/g, '');
  if (!digitos || /^0+$/.test(digitos)) return '';
  return digitos;
}

async function listarBoletosC6Abertos(admin, userId) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await admin
      .from('boletos_parcela_venda')
      .select('*')
      .eq('user_id', userId)
      .eq('tipo_emissao', 'c6')
      .in('status_registro', ['registrado', 'pendente'])
      .order('id', { ascending: true })
      .range(from, from + 999);
    if (error) throw new Error(error.message);
    rows.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  return rows;
}

function indexarBoletosC6(boletos) {
  const porId = new Map();
  const porExt = new Map();
  const porNosso = new Map();
  const porBarra = new Map();
  for (const boleto of boletos) {
    const id = String(boleto.c6_boleto_id || '').trim();
    if (id) porId.set(id, boleto);
    const ext = externalIdDoBoleto(boleto);
    if (ext) porExt.set(ext, boleto);
    const nosso = chaveNumeroC6(boleto.nosso_numero_banco);
    if (nosso) porNosso.set(nosso, boleto);
    const barra = chaveNumeroC6(boleto.codigo_barras);
    if (barra.length >= 44) porBarra.set(barra, boleto);
    const linha = chaveNumeroC6(boleto.linha_digitavel);
    if (linha.length >= 47) porBarra.set(linha, boleto);
  }
  return { porId, porExt, porNosso, porBarra };
}

function acharBoletoNaListaC6(mapas, slip) {
  if (!slip || typeof slip !== 'object') return null;
  const bank = slip.payment_method?.bank_slip && typeof slip.payment_method.bank_slip === 'object' ? slip.payment_method.bank_slip : {};
  const id = String(slip.id || slip.bank_slip_id || '').trim();
  if (id && mapas.porId.get(id)) return mapas.porId.get(id);
  const ext = String(slip.external_reference_id || slip.externalReferenceId || bank.your_number || '').trim();
  if (ext && mapas.porExt.get(ext)) return mapas.porExt.get(ext);
  const nosso = chaveNumeroC6(slip.our_number ?? slip.ourNumber ?? bank.our_number);
  if (nosso && mapas.porNosso.get(nosso)) return mapas.porNosso.get(nosso);
  const barra = chaveNumeroC6(slip.bar_code || slip.barcode || bank.bar_code);
  if (barra.length >= 44 && mapas.porBarra.get(barra)) return mapas.porBarra.get(barra);
  const linha = chaveNumeroC6(slip.digitable_line || slip.digitableLine || bank.digitable_line);
  if (linha.length >= 47 && mapas.porBarra.get(linha)) return mapas.porBarra.get(linha);
  return null;
}

function somarDiasIso(iso, dias) {
  const [ano, mes, dia] = String(iso).slice(0, 10).split('-').map(Number);
  const data = new Date(Date.UTC(ano, mes - 1, dia));
  data.setUTCDate(data.getUTCDate() + dias);
  return data.toISOString().slice(0, 10);
}

function periodoPagamentoC6(indice) {
  const hoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
  const fim = somarDiasIso(hoje, -Math.max(0, indice) * 31);
  const inicio = somarDiasIso(fim, -30);
  return { paymentDateFrom: inicio, paymentDateTo: fim };
}

function filaConsultaC6(abertos, emitenteId) {
  const hoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
  const comDono = abertos.some((boleto) => boleto.emitente_id);
  const doEmitente = !emitenteId
    ? comDono
      ? abertos.filter((boleto) => !boleto.emitente_id)
      : abertos
    : abertos.filter((boleto) => boleto.emitente_id === emitenteId);
  return doEmitente
    .filter((boleto) => idC6Util(boleto.c6_boleto_id))
    .sort((a, b) => {
      const aVencido = String(a.data_vencimento || '9999-99-99').slice(0, 10) <= hoje ? 0 : 1;
      const bVencido = String(b.data_vencimento || '9999-99-99').slice(0, 10) <= hoje ? 0 : 1;
      if (aVencido !== bVencido) return aVencido - bVencido;
      const aConsulta = a.ultima_consulta_sicoob || '';
      const bConsulta = b.ultima_consulta_sicoob || '';
      if (aConsulta < bConsulta) return -1;
      if (aConsulta > bConsulta) return 1;
      return 0;
    });
}

async function buscarBoletoC6PelaReferencia(admin, externalId) {
  const ref = String(externalId || '').trim();
  if (!ref) return null;
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await admin
      .from('boletos_parcela_venda')
      .select('*')
      .eq('tipo_emissao', 'c6')
      .in('status_registro', ['registrado', 'pendente'])
      .order('id', { ascending: true })
      .range(from, from + 999);
    if (error) throw new Error(error.message);
    rows.push(...(data ?? []));
    if (!data || data.length < 1000) break;
    if (rows.length >= 5000) break;
  }
  return rows.find((boleto) => externalIdDoBoleto(boleto) === ref) ?? null;
}

async function baixarPagosListadosC6(admin, userId, pagina, deadline) {
  const resultados = [];
  if (Date.now() > deadline) return { resultados, esgotado: false };
  const { data: cfgs, error } = await admin.from('config_c6').select('emitente_id, ativo').eq('user_id', userId);
  if (error) throw new Error(error.message);
  const emitentes = [...new Set((cfgs ?? []).filter((cfg) => cfg.ativo !== false).map((cfg) => cfg.emitente_id || null))];
  if (!emitentes.length) emitentes.push(null);

  const abertos = await listarBoletosC6Abertos(admin, userId);
  if (!abertos.length) return { resultados, esgotado: true };
  const mapas = indexarBoletosC6(abertos);
  const periodo = periodoPagamentoC6(pagina);
  const quitados = new Set();
  let esgotado = true;

  for (const emitenteId of emitentes) {
    if (Date.now() > deadline) {
      esgotado = false;
      break;
    }
    let creds = null;
    try {
      creds = await loadC6Credentials(admin, userId, emitenteId);
      try {
      for (let page = 0; page < 8; page += 1) {
        if (Date.now() > deadline) {
          esgotado = false;
          break;
        }
        const lista = await listarBoletosC6Api({
          config: creds.config,
          certPath: creds.certPath,
          keyPath: creds.keyPath,
          status: 'PAID',
          page,
          size: 20,
          paymentDateFrom: periodo.paymentDateFrom,
          paymentDateTo: periodo.paymentDateTo,
        });
        if (!lista.suportado) break;
        for (const slip of lista.itens ?? []) {
          if (!isC6BoletoLiquidado(slip) && !statusParecePagoC6(slip)) continue;
          const boleto = acharBoletoNaListaC6(mapas, slip);
          if (!boleto || quitados.has(boleto.id)) continue;
          quitados.add(boleto.id);
          const bank = slip.payment_method?.bank_slip && typeof slip.payment_method.bank_slip === 'object' ? slip.payment_method.bank_slip : {};
          const id = String(slip.id || slip.bank_slip_id || '').trim();
          const ext = String(slip.external_reference_id || slip.externalReferenceId || bank.your_number || '').trim();
          await gravarIdC6(admin, boleto, idC6Util(id) || id, ext || externalIdDoBoleto(boleto));
          const baixa = await aplicarBaixaBoleto(admin, userId, boleto, {
            dataPagamento: extractC6DataPagamento(slip),
            valorPago: extractC6ValorPago(slip, boleto.valor_documento),
            origem: 'LISTA_PAGA_C6',
            payload: slip,
          });
          resultados.push({ boletoId: boleto.id, origem: 'LISTA_PAGA_C6', ...baixa });
        }
        const total = Number(lista.totalPages) || 0;
        const atual = Number(lista.page ?? page) || 0;
        if (total > 0) {
          if (atual + 1 >= total) break;
        } else if ((lista.recebidos ?? 0) < 20) break;
      }
      } catch (e) {
        const msg = String(e.message || '');
        if (!/id' is required|unexpected on path|Tempo esgotado|consulte a documenta|acesso negado/i.test(msg)) {
          resultados.push({ boletoId: null, origem: 'LISTA_PAGA_C6', baixado: false, erro: e.message });
        }
      }

      const token = await getC6AccessToken({
        config: creds.config,
        certPath: creds.certPath,
        keyPath: creds.keyPath,
      });
      const fila = filaConsultaC6(abertos, emitenteId);
      const lote = fila.slice(0, 20);
      if (fila.length > lote.length) esgotado = false;
      for (const boleto of lote) {
        if (Date.now() > deadline) {
          esgotado = false;
          break;
        }
        if (quitados.has(boleto.id)) continue;
        try {
          const consulta = await consultarBoletoC6Api({
            config: creds.config,
            certPath: creds.certPath,
            keyPath: creds.keyPath,
            c6BoletoId: boleto.c6_boleto_id,
            token,
          });
          await admin
            .from('boletos_parcela_venda')
            .update({ ultima_consulta_sicoob: new Date().toISOString() })
            .eq('id', boleto.id);
          if (!consulta.liquidado) continue;
          quitados.add(boleto.id);
          const baixa = await aplicarBaixaBoleto(admin, userId, boleto, {
            dataPagamento: consulta.dataPagamento,
            valorPago: consulta.valorPago ?? boleto.valor_documento,
            origem: 'POLLING_C6',
            payload: consulta.resultado,
          });
          resultados.push({ boletoId: boleto.id, origem: 'POLLING_C6', ...baixa });
        } catch (e) {
          await admin
            .from('boletos_parcela_venda')
            .update({ ultima_consulta_sicoob: new Date().toISOString() })
            .eq('id', boleto.id);
          resultados.push({ boletoId: boleto.id, origem: 'POLLING_C6', baixado: false, erro: e.message });
        }
      }
    } catch (e) {
      resultados.push({ boletoId: null, origem: 'LISTA_PAGA_C6', baixado: false, erro: e.message });
    } finally {
      if (creds && !creds.bundled) {
        cleanupTemp(creds.certPath);
        cleanupTemp(creds.keyPath);
      }
    }
  }

  return { resultados, esgotado };
}

function statusParecePagoC6(slip) {
  const status = String(slip?.status ?? slip?.bank_slip_status ?? slip?.transaction_status ?? '').toLowerCase();
  return status.includes('paid') || status.includes('pago') || status.includes('liquid');
}

async function sincronizarBoletosPendentesUsuario(admin, userId, limit = 8, opts = {}) {
  const rodada = Number(opts.rodada) || 0;
  const janelas = Math.max(1, Number(opts.janelas) || 1);
  const inicio = Date.now();
  const deadline = inicio + 45000;
  const resultados = [];
  let ipBloqueado = false;
  let pendentesSicoob = [];
  const blocosSicoob = rodada === 0 ? Math.max(janelas, 2) : janelas;
  const indiceSicoob = rodada === 0 ? 0 : Math.max(janelas, 2) + (rodada - 1) * janelas;
  if (rodada === 0) {
    try {
      const arquivo = await conciliarArquivoSicoob(admin, userId, aplicarBaixaBoleto);
      if (arquivo.resultados.length) resultados.push(...arquivo.resultados);
      if (arquivo.executado) {
        return {
          consultados: arquivo.resultados.filter((r) => r.boletoId).length,
          baixados: resultados.filter((r) => r.baixado).length,
          temMais: true,
          resultados,
        };
      }
    } catch (e) {
      resultados.push({ boletoId: null, origem: 'arquivo', baixado: false, erro: e.message });
    }
  }
  try {
    const liquidacoes = await baixarLiquidacoesSicoob(
      admin,
      userId,
      indiceSicoob,
      blocosSicoob,
      Math.min(deadline, inicio + 18000),
    );
    resultados.push(...liquidacoes.resultados);
    ipBloqueado = Boolean(liquidacoes.ipBloqueado);
    pendentesSicoob = liquidacoes.pendentes ?? [];
  } catch (e) {
    ipBloqueado = erroIpSicoob(e.message);
    resultados.push({ boletoId: null, origem: 'movimentacao', baixado: false, erro: e.message });
  }

  if (rodada === 0) {
    try {
      await reconciliarTitulosPagosPeloBanco(admin, userId);
    } catch (e) {
      resultados.push({ boletoId: null, origem: 'reconciliar', baixado: false, erro: e.message });
    }
  }

  // A leitura do Sicoob já rodou. A baixa do C6 segue por boleto.
  const paginasPagas = janelas > 1 ? 3 : 1;
  let listaPagaEsgotada = false;
  for (let pagina = 0; pagina < paginasPagas; pagina += 1) {
    if (Date.now() > deadline) break;
    try {
      const pagos = await baixarPagosListadosC6(admin, userId, rodada * paginasPagas + pagina, deadline);
      resultados.push(...pagos.resultados);
      listaPagaEsgotada = pagos.esgotado;
      if (listaPagaEsgotada) break;
    } catch (e) {
      resultados.push({ boletoId: null, origem: 'LISTA_PAGA_C6', baixado: false, erro: e.message });
      break;
    }
  }

  // Quem já tem id do banco vem na frente. Sem id fica no fim, para não travar a fila.
  const [filaC6, filaC6SemId] = await Promise.all([
    listarBoletosParaConsulta(admin, userId, limit, 'c6'),
    listarC6RegistradoSemId(admin, userId, 4),
  ]);
  const consultadosC6 = await consultarFila(
    admin,
    userId,
    [...filaC6, ...filaC6SemId],
    'POLLING_C6',
    deadline,
  );
  resultados.push(...consultadosC6);

  const paginasHistorico = janelas > 1 ? 8 : 1;
  let historicoEsgotado = false;
  for (let pagina = 0; pagina < paginasHistorico; pagina += 1) {
    if (Date.now() > deadline) break;
    try {
      const jurosHist = await completarJurosDasBaixasAnteriores(
        admin,
        userId,
        rodada * paginasHistorico + pagina,
        deadline,
      );
      resultados.push(...jurosHist.resultados);
      historicoEsgotado = jurosHist.esgotado;
      if (historicoEsgotado) break;
    } catch (e) {
      resultados.push({ boletoId: null, origem: 'juros_anterior', baixado: false, erro: e.message });
      break;
    }
  }

  try {
    const atrasadosC6 = await listarPagosAtrasadosSemJuros(admin, userId, 'c6', 4);
    resultados.push(...(await reconsultarJurosDePagos(admin, userId, atrasadosC6, 'JUROS_C6', deadline)));
  } catch (e) {
    resultados.push({ boletoId: null, origem: 'JUROS_C6', baixado: false, erro: e.message });
  }

  if (!ipBloqueado && pendentesSicoob.length && Date.now() < deadline) {
    try {
      const resto = await baixarLiquidacoesPendentesSicoob(admin, userId, pendentesSicoob, deadline);
      resultados.push(...resto.resultados);
      if (resto.ipBloqueado) ipBloqueado = true;
    } catch (e) {
      ipBloqueado = erroIpSicoob(e.message);
      resultados.push({ boletoId: null, origem: 'movimentacao', baixado: false, erro: e.message });
    }
  }

  let filaSicoob = [];
  let consultadosSicoob = [];
  if (!ipBloqueado) {
    filaSicoob = await listarBoletosParaConsulta(admin, userId, limit, 'sicoob');
    consultadosSicoob = await consultarFila(admin, userId, filaSicoob, 'POLLING', deadline);
    resultados.push(...consultadosSicoob);
    try {
      const atrasadosSicoob = await listarPagosAtrasadosSemJuros(admin, userId, 'sicoob', 4);
      const reconsulta = await reconsultarJurosDePagos(admin, userId, atrasadosSicoob, 'JUROS_SICOOB', deadline);
      resultados.push(...reconsulta);
      if (reconsulta.some((item) => erroIpSicoob(item.erro))) ipBloqueado = true;
    } catch (e) {
      resultados.push({ boletoId: null, origem: 'JUROS_SICOOB', baixado: false, erro: e.message });
    }
  }

  const baixados = resultados.filter((r) => r.baixado).length;
  const consultadosBoleto = resultados.filter((r) => r.boletoId && r.origem !== 'movimentacao').length;
  return {
    consultados: consultadosBoleto,
    baixados,
    temMais:
      rodada + 1 < 20 ||
      !listaPagaEsgotada ||
      consultadosC6.length < filaC6.length + filaC6SemId.length ||
      consultadosSicoob.length < filaSicoob.length ||
      filaC6.length === limit ||
      filaSicoob.length === limit ||
      !historicoEsgotado,
    resultados,
  };
}

async function sincronizarBoletosPendentesGlobal(admin, limitPorUsuario = 20) {
  const userIds = new Set();
  const { data: sicoobCfgs } = await admin.from('config_sicoob').select('user_id').eq('ativo', true);
  for (const c of sicoobCfgs ?? []) userIds.add(c.user_id);
  const { data: c6Cfgs } = await admin.from('config_c6').select('user_id').eq('ativo', true);
  for (const c of c6Cfgs ?? []) userIds.add(c.user_id);

  let consultados = 0;
  let baixados = 0;
  const erros = [];

  for (const userId of userIds) {
    try {
      const r = await sincronizarBoletosPendentesUsuario(admin, userId, limitPorUsuario, {
        rodada: 0,
        janelas: 15,
      });
      consultados += r.consultados;
      baixados += r.baixados;
    } catch (e) {
      erros.push(`${userId}: ${e.message}`);
    }
  }

  return { consultados, baixados, erros };
}

module.exports = {
  aplicarBaixaBoleto,
  baixarPorWebhookPayload,
  baixarPorWebhookPayloadC6,
  consultarEBaixarBoleto,
  sincronizarBoletosPendentesGlobal,
  sincronizarBoletosPendentesUsuario,
};
