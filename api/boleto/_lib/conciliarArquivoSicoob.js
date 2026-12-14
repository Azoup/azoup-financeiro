const liquidacoes = require('./liquidacoesSicoob20261214.json');

const MARCA = 'CONCILIACAO_CSV_20261214_V3';

function chaveSeuNumero(valor) {
  return String(valor ?? '').trim().toUpperCase().slice(0, 15);
}

function digitos(valor) {
  return String(valor ?? '').replace(/\D/g, '').replace(/^0+/, '');
}

function seuIgual(boleto, item) {
  const alvo = chaveSeuNumero(item.seu);
  if (!alvo) return false;
  return [boleto.sicoob_seu_numero, boleto.numero_documento].some((valor) => chaveSeuNumero(valor) === alvo);
}

function nossoBase(valor) {
  const bruto = String(valor ?? '').trim();
  const parte = bruto.includes('-') ? bruto.split('-')[0] : bruto;
  return parte.replace(/\D/g, '').replace(/^0+/, '');
}

function nossoIgual(boleto, item) {
  const armazenado = digitos(boleto.nosso_numero_banco);
  const completo = digitos(item.nosso);
  return Boolean(armazenado && completo && armazenado === completo);
}

function poolNosso(boletos, item) {
  const exatos = boletos.filter((boleto) => nossoIgual(boleto, item));
  if (exatos.length) return exatos;
  const base = nossoBase(item.nosso);
  if (!base) return [];
  return boletos.filter((boleto) => nossoBase(boleto.nosso_numero_banco) === base || digitos(boleto.nosso_numero_banco) === base);
}

function valorConfere(boleto, item) {
  const doc = Number(boleto.valor_documento);
  if (!Number.isFinite(doc) || !(Number(item.face) > 0)) return true;
  return Math.abs(Math.round(doc * 100) - Math.round(Number(item.face) * 100)) <= 100;
}

function emAberto(boleto) {
  return boleto && boleto.status_registro !== 'pago' && boleto.status_registro !== 'baixado';
}

function classificarLiquidacoes(itens, boletos) {
  const usados = new Set();
  const casados = [];
  const semConta = [];
  const ambiguos = [];
  const valorDiferente = [];

  for (const item of itens) {
    const porSeu = boletos.filter((boleto) => seuIgual(boleto, item));
    let escolhido = null;
    if (porSeu.length === 1) {
      escolhido = porSeu[0];
    } else if (porSeu.length > 1) {
      const finos = porSeu.filter((boleto) => nossoIgual(boleto, item) && valorConfere(boleto, item));
      const porValor = porSeu.filter((boleto) => valorConfere(boleto, item));
      if (finos.length === 1) escolhido = finos[0];
      else if (porValor.length === 1) escolhido = porValor[0];
      else {
        ambiguos.push(item);
        continue;
      }
    } else {
      const pool = poolNosso(boletos, item);
      const comValor = pool.filter((boleto) => valorConfere(boleto, item));
      if (comValor.length === 1) escolhido = comValor[0];
      else if (pool.length > 1) {
        ambiguos.push(item);
        continue;
      } else if (pool.length === 1) {
        valorDiferente.push(item);
        continue;
      } else {
        semConta.push(item);
        continue;
      }
    }

    if (!escolhido || usados.has(escolhido.id)) {
      ambiguos.push(item);
      continue;
    }
    usados.add(escolhido.id);
    casados.push({ item, boleto: escolhido });
  }

  return { casados, semConta, ambiguos, valorDiferente };
}

function resumoDe(classificacao, extra) {
  const lista = (itens) => itens.map((item) => item.nosso);
  return {
    arquivo: liquidacoes.length,
    casados: classificacao.casados.length,
    semConta: lista(classificacao.semConta),
    ambiguos: lista(classificacao.ambiguos),
    valorDiferente: lista(classificacao.valorDiferente),
    ...extra,
  };
}

async function listarBoletosSicoob(admin, userId) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await admin
      .from('boletos_parcela_venda')
      .select('id, user_id, nosso_numero_banco, sicoob_seu_numero, numero_documento, status_registro, valor_documento, data_liquidacao_sicoob, mensalidade_id, parcela_id, venda_id, emitente_id, tipo_emissao')
      .eq('user_id', userId)
      .eq('tipo_emissao', 'sicoob')
      .order('id', { ascending: true })
      .range(from, from + 999);
    if (error) throw new Error(error.message);
    rows.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  return rows;
}

async function gravarMarca(admin, userId, boletoId, marcaId, payload) {
  const detalhes = payload.concluido
    ? `Conciliação do arquivo Sicoob concluída: ${payload.casados} contas casadas de ${payload.arquivo}.`
    : 'Conciliação do arquivo Sicoob em andamento.';
  if (marcaId) {
    const { error } = await admin
      .from('historico_boleto_sicoob')
      .update({ detalhes, payload_resposta: payload })
      .eq('id', marcaId);
    if (error) throw new Error(error.message);
    return marcaId;
  }
  const { error } = await admin.from('historico_boleto_sicoob').insert({
    boleto_id: boletoId,
    acao: MARCA,
    usuario_id: userId,
    detalhes,
    payload_resposta: payload,
  });
  if (error) throw new Error(error.message);
  return null;
}

async function conciliarArquivoSicoob(admin, userId, aplicarBaixaBoleto) {
  const { data: marcas, error: marcaErro } = await admin
    .from('historico_boleto_sicoob')
    .select('id, payload_resposta')
    .eq('acao', MARCA)
    .eq('usuario_id', userId)
    .order('criado_em', { ascending: false })
    .limit(1);
  if (marcaErro) throw new Error(marcaErro.message);
  const marca = marcas?.[0];
  if (marca?.payload_resposta?.concluido) return { executado: false, pendente: false, resultados: [] };

  const limite = Date.now() + 38000;
  const boletos = await listarBoletosSicoob(admin, userId);
  const classificacao = classificarLiquidacoes(liquidacoes, boletos);
  const pulados = new Set(marca?.payload_resposta?.pulados ?? []);
  const falhas = { ...(marca?.payload_resposta?.falhas ?? {}) };
  const abertos = classificacao.casados.filter((par) => emAberto(par.boleto) && !pulados.has(par.boleto.id));
  const ajustarData = classificacao.casados.filter(
    (par) => par.boleto.status_registro === 'pago' && !par.boleto.data_liquidacao_sicoob && !pulados.has(par.boleto.id),
  );
  const fila = [...abertos, ...ajustarData];
  const resultados = [];
  let erros = 0;
  let processados = 0;

  for (const par of fila) {
    if (processados > 0 && Date.now() > limite) break;
    processados += 1;
    const { item, boleto } = par;
    if (boleto.status_registro === 'pago') {
      const { error } = await admin
        .from('boletos_parcela_venda')
        .update({ data_liquidacao_sicoob: item.data })
        .eq('id', boleto.id);
      if (error) {
        falhas[boleto.id] = (falhas[boleto.id] ?? 0) + 1;
        if (falhas[boleto.id] >= 3) pulados.add(boleto.id);
        else erros += 1;
        resultados.push({ boletoId: boleto.id, origem: 'arquivo', baixado: false, erro: error.message });
      } else {
        pulados.add(boleto.id);
        resultados.push({ boletoId: boleto.id, origem: 'arquivo', baixado: true, motivo: 'data_liquidacao' });
      }
      continue;
    }

    try {
      const baixa = await aplicarBaixaBoleto(admin, userId, boleto, {
        dataPagamento: item.data,
        valorPago: item.cobrado,
        origem: 'ARQUIVO_SICOOB',
        payload: {
          valorTitulo: item.face,
          valorMora: item.mora,
          valorCobrado: item.cobrado,
          dataLiquidacao: item.data,
          numeroTitulo: item.nosso,
          seuNumero: item.seu,
        },
      });
      resultados.push({ boletoId: boleto.id, origem: 'arquivo', ...baixa });
      if (!baixa.baixado && (baixa.motivo === 'titulo_cancelado' || baixa.motivo === 'boleto_ja_baixado' || baixa.motivo === 'titulo_ja_quitado')) {
        pulados.add(boleto.id);
      }
      if (baixa.baixado) pulados.add(boleto.id);
    } catch (e) {
      falhas[boleto.id] = (falhas[boleto.id] ?? 0) + 1;
      if (falhas[boleto.id] >= 3) pulados.add(boleto.id);
      else erros += 1;
      resultados.push({ boletoId: boleto.id, origem: 'arquivo', baixado: false, erro: e.message });
    }
  }

  const restantes = abertos.filter((par) => !pulados.has(par.boleto.id)).length
    + ajustarData.filter((par) => !pulados.has(par.boleto.id)).length;
  const concluido = restantes === 0 && erros === 0;
  const resumo = resumoDe(classificacao, {
    concluidos: pulados.size,
    restantes,
    pulados: [...pulados],
    falhas,
    concluido,
  });
  console.log(JSON.stringify({
    conciliacaoSicoob: true,
    arquivo: resumo.arquivo,
    casados: resumo.casados,
    semConta: resumo.semConta,
    ambiguos: resumo.ambiguos,
    valorDiferente: resumo.valorDiferente,
    restantes: resumo.restantes,
    concluido: resumo.concluido,
  }));

  const boletoId = classificacao.casados[0]?.boleto.id ?? boletos[0]?.id;
  if (boletoId) await gravarMarca(admin, userId, boletoId, marca?.id, resumo);

  return { executado: processados > 0 || concluido, pendente: !concluido, resultados };
}

module.exports = { conciliarArquivoSicoob, classificarLiquidacoes };
