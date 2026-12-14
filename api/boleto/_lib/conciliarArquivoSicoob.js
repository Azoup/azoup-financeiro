const liquidacoes = require('./liquidacoesSicoob20261214.json');

const MARCA = 'CONCILIACAO_CSV_20261214';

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

function emAberto(boleto) {
  return boleto && boleto.status_registro !== 'pago' && boleto.status_registro !== 'baixado';
}

function guardar(mapa, chave, boleto) {
  if (!chave) return;
  const atual = mapa.get(chave);
  if (!atual || (emAberto(boleto) && !emAberto(atual))) mapa.set(chave, boleto);
}

async function listarBoletosSicoob(admin, userId) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await admin
      .from('boletos_parcela_venda')
      .select('*')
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

async function conciliarArquivoSicoob(admin, userId, aplicarBaixaBoleto) {
  const { data: marca, error: marcaErro } = await admin
    .from('historico_boleto_sicoob')
    .select('id')
    .eq('acao', MARCA)
    .eq('usuario_id', userId)
    .limit(1);
  if (marcaErro) throw new Error(marcaErro.message);
  if (marca?.length) return { executado: false, resultados: [] };

  const boletos = await listarBoletosSicoob(admin, userId);
  const porNumero = new Map();
  const porSeu = new Map();
  const ordenados = [...boletos].sort((a, b) => Number(emAberto(a)) - Number(emAberto(b)));
  for (const boleto of ordenados) {
    for (const chave of chavesNossoNumero(boleto.nosso_numero_banco)) guardar(porNumero, chave, boleto);
    for (const origem of [boleto.sicoob_seu_numero, boleto.numero_documento]) {
      guardar(porSeu, chaveSeuNumero(origem), boleto);
    }
  }

  const resultados = [];
  let encontrados = 0;
  let erros = 0;
  let primeiroId = null;

  for (const item of liquidacoes) {
    const boleto =
      porSeu.get(chaveSeuNumero(item.seu)) ||
      chavesNossoNumero(item.nosso)
        .map((chave) => porNumero.get(chave))
        .find(Boolean);
    if (!boleto) continue;
    encontrados += 1;
    if (!primeiroId) primeiroId = boleto.id;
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
      if (baixa.baixado || boleto.status_registro === 'pago') {
        boleto.status_registro = 'pago';
      }
    } catch (e) {
      erros += 1;
      resultados.push({ boletoId: boleto.id, origem: 'arquivo', baixado: false, erro: e.message });
    }
  }

  if (erros === 0 && encontrados > 0 && primeiroId) {
    const { error } = await admin.from('historico_boleto_sicoob').insert({
      boleto_id: primeiroId,
      acao: MARCA,
      usuario_id: userId,
      detalhes: `Conciliação do arquivo Sicoob 08/12 a 14/12: ${encontrados} de ${liquidacoes.length} liquidações encontradas.`,
      payload_resposta: {
        encontrados,
        arquivo: liquidacoes.length,
        naoEncontrados: liquidacoes.length - encontrados,
      },
    });
    if (error) throw new Error(error.message);
  }

  return { executado: encontrados > 0, resultados };
}

module.exports = { conciliarArquivoSicoob };
