const { getAdmin, getUserFromBearer } = require('./_lib/supabaseAdmin');
const { emitirNfseSefaz, tentarRecuperarNfseDoAdn, isFilaProcessamentoAdn } = require('./_lib/nfseEmit');
const { isRpsChaveDuplicadaAdn, humanizeNfseRejection } = require('./_lib/nfseErrors');
const { prepareServerlessCryptoEnv } = require('./_lib/serverlessEnv');
const { resolveEmitenteContexto } = require('./_lib/nfseEmitenteResolve');
const { tentarEnviarEmailDanfe } = require('./_lib/enviarEmailDanfe');
const { persistirXmlNfse } = require('./_lib/nfseDanfseArtifacts');

/**
 * Próximo RPS livre deste CNPJ (não olha a sequência do outro emitente).
 * Usado quando o ADN rejeita "RPS/chave já existe".
 */
function falhaTransitoriaNfse(message) {
  return /E999|E1000|HttpClient\.Timeout|Erro n[aã]o catalogado|prefeitura demorou|erro genérico \(E999\)|ECONNRESET|ECONNREFUSED|socket hang up|ETIMEDOUT|\bL0\b|equipe t[eé]cnica detalhando/i.test(
    String(message ?? ''),
  );
}

function esperar(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function realocarNumeroRps(admin, { userId, nota, emitenteId }) {
  const serie = String(nota.serie ?? '1');
  let q = admin.from('nota_fiscal').select('numero').eq('user_id', userId).eq('serie', serie);
  if (emitenteId) q = q.eq('emitente_id', emitenteId);
  else q = q.is('emitente_id', null);
  const { data, error } = await q;
  if (error) throw new Error(error.message);

  let max = Number(nota.numero) || 0;
  for (const row of data ?? []) {
    const n = Number(row.numero) || 0;
    if (n > max) max = n;
  }
  const novo = max + 1;

  const { error: upErr } = await admin
    .from('nota_fiscal')
    .update({
      numero: novo,
      status: 'processando',
      motivo_rejeicao: null,
      chave_acesso: null,
      protocolo_autorizacao: null,
      codigo_verificacao: null,
      xml_autorizado: null,
    })
    .eq('id', nota.id)
    .eq('user_id', userId);
  if (upErr) throw new Error(upErr.message);

  if (emitenteId) {
    await admin
      .from('nfse_emitente')
      .update({ proximo_numero: novo + 1 })
      .eq('id', emitenteId)
      .eq('user_id', userId);
  }

  return { ...nota, numero: novo };
}

prepareServerlessCryptoEnv();

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, message: 'Método não permitido.' });
  }

  const notaFiscalId = req.body?.notaFiscalId;

  try {
    const user = await getUserFromBearer(req);
    if (!notaFiscalId) {
      return res.status(400).json({ success: false, message: 'notaFiscalId é obrigatório.' });
    }

    const admin = getAdmin();

    const { data: nota, error: nErr } = await admin
      .from('nota_fiscal')
      .select('*')
      .eq('id', notaFiscalId)
      .eq('user_id', user.id)
      .single();
    if (nErr || !nota) {
      return res.status(404).json({ success: false, message: 'Nota fiscal não encontrada.' });
    }
    if (nota.status === 'autorizada') {
      return res.status(200).json({
        success: true,
        status: nota.status_sefaz ?? '100',
        chave_acesso: nota.chave_acesso,
        danfe_url: nota.danfe_url,
        message: 'NFS-e já autorizada.',
      });
    }

    const somenteConsulta =
      req.body?.somenteConsulta === true ||
      req.body?.acao === 'consultar' ||
      String(req.body?.acao || '').toLowerCase() === 'consultar';

    const [{ data: itens }, { data: pagamentos }, { data: cliente }, emitCtx] = await Promise.all([
      admin.from('nota_fiscal_item').select('*').eq('nota_fiscal_id', notaFiscalId),
      admin.from('nota_fiscal_pagamento').select('*').eq('nota_fiscal_id', notaFiscalId),
      admin.from('clientes').select('*').eq('id', nota.cliente_id).single(),
      resolveEmitenteContexto(admin, user.id, nota),
    ]);

    const { perfil, config, cert } = emitCtx;

    if (!perfil?.razao_social) {
      throw new Error('Preencha o emitente (CNPJ) em Configurações › NFS-e.');
    }
    if (!config?.codigo_ibge_emitente) {
      throw new Error('Informe o código IBGE do município do prestador em Configurações › NFS-e.');
    }
    if (!cert) {
      throw new Error('Cadastre o certificado A1 do emitente escolhido em Configurações › NFS-e.');
    }
    if (!itens?.length) {
      throw new Error('Nota sem itens fiscais.');
    }

    const { data: sec } = await admin
      .from('empresa_certificado_secreto')
      .select('senha_criptografada')
      .eq('certificado_id', cert.id)
      .maybeSingle();
    if (!sec?.senha_criptografada) {
      throw new Error('Senha do certificado não encontrada. Reenvie o certificado A1.');
    }

    let notaAtual = nota;
    const argsEmit = () => ({
      admin,
      nota: notaAtual,
      itens,
      pagamentos: pagamentos ?? [],
      perfil,
      cliente,
      config,
      cert,
      senhaEnc: sec.senha_criptografada,
    });
    const emitir = () => emitirNfseSefaz(argsEmit());

    const gravarAutorizada = async (recuperada) => {
      await admin
        .from('nota_fiscal')
        .update({
          status: 'autorizada',
          status_sefaz: recuperada.status,
          chave_acesso: recuperada.chave_acesso,
          protocolo_autorizacao: recuperada.protocolo_autorizacao,
          xml_autorizado: recuperada.xml_autorizado,
          danfe_url: recuperada.danfe_url ?? null,
          danfe_storage_path: recuperada.danfe_storage_path ?? null,
          codigo_verificacao: recuperada.codigo_verificacao ?? null,
          tipo_documento: 'nfse',
          ambiente: 1,
          motivo_rejeicao: null,
          emitente_id: nota.emitente_id || emitCtx.emitente?.id || null,
        })
        .eq('id', notaFiscalId);
      try {
        const guardado = await persistirXmlNfse(admin, {
          userId: nota.user_id,
          notaId: notaFiscalId,
          chave:
            recuperada.codigo_verificacao ||
            recuperada.chave_acesso ||
            recuperada.protocolo_autorizacao ||
            `${nota.serie}-${nota.numero}`,
          xmlRaw: recuperada.xml_autorizado,
        });
        if (guardado.xml_autorizado) recuperada.xml_autorizado = guardado.xml_autorizado;
      } catch (xmlErr) {
        console.warn('[nfse] persistir xml recuperação:', xmlErr?.message ?? xmlErr);
      }
      try {
        recuperada.email = await tentarEnviarEmailDanfe(admin, {
          nota: {
            ...notaAtual,
            chave_acesso: recuperada.chave_acesso ?? notaAtual.chave_acesso,
            codigo_verificacao: recuperada.codigo_verificacao ?? notaAtual.codigo_verificacao,
            protocolo_autorizacao:
              recuperada.protocolo_autorizacao ?? notaAtual.protocolo_autorizacao,
            xml_autorizado: recuperada.xml_autorizado ?? notaAtual.xml_autorizado,
            danfe_storage_path: recuperada.danfe_storage_path ?? null,
            danfe_url: recuperada.danfe_url ?? null,
            status: 'autorizada',
          },
          cliente,
          danfeStoragePath: recuperada.danfe_storage_path ?? null,
          xml: recuperada.xml_autorizado,
          danfeUrl: recuperada.danfe_url ?? null,
        });
        console.info(
          '[nfse] e-mail automático após autorização',
          notaFiscalId,
          recuperada.email?.enviado ? 'enviado' : recuperada.email?.reason || recuperada.email?.error,
        );
      } catch (emailErr) {
        console.warn('[nfse] e-mail DANFSe após recuperação ADN:', emailErr?.message ?? emailErr);
        recuperada.email = { enviado: false, error: String(emailErr?.message ?? emailErr) };
      }
      return recuperada;
    };

    // Somente consulta ADN (sem reenviar DPS) — usado para sincronizar L985 já autorizadas.
    if (somenteConsulta) {
      console.info('[nfse] somente consulta ADN', nota.serie, nota.numero);
      const recuperada = await tentarRecuperarNfseDoAdn(argsEmit());
      if (recuperada.success) {
        await gravarAutorizada(recuperada);
        return res.status(200).json(recuperada);
      }
      // Corrige status antigo gravado errado como "rejeitada" por L985.
      if (
        nota.status === 'rejeitada' &&
        (isFilaProcessamentoAdn(nota.motivo_rejeicao) || isFilaProcessamentoAdn(nota.status_sefaz))
      ) {
        await admin
          .from('nota_fiscal')
          .update({
            status: 'processando',
            status_sefaz: 'L985',
            motivo_rejeicao:
              recuperada.message ||
              nota.motivo_rejeicao ||
              'Aguardando processamento no ADN (L985).',
          })
          .eq('id', notaFiscalId)
          .eq('user_id', user.id);
      }
      return res.status(202).json({
        success: false,
        pending: true,
        status: 'L985',
        message:
          recuperada.message ||
          'NFS-e ainda não encontrada no ADN. Aguarde e consulte de novo.',
      });
    }

    // Marca processando no servidor.
    await admin
      .from('nota_fiscal')
      .update({ status: 'processando', motivo_rejeicao: null })
      .eq('id', notaFiscalId)
      .eq('user_id', user.id);

    // Antes de reenviar: se L985/fila ou rejeitada sem chave, tenta só consultar o ADN
    // (evita segunda NFS-e do mesmo serviço).
    const motivoAntes = String(nota.motivo_rejeicao ?? '');
    const deveConsultarAntes =
      !nota.chave_acesso &&
      (nota.status === 'rejeitada' ||
        nota.status === 'processando' ||
        isFilaProcessamentoAdn(motivoAntes));
    if (deveConsultarAntes) {
      console.info('[nfse] consultando ADN antes de reemitir', nota.serie, nota.numero);
      const recuperada = await tentarRecuperarNfseDoAdn(argsEmit());
      if (recuperada.success) {
        await gravarAutorizada(recuperada);
        return res.status(200).json(recuperada);
      }
    }

    let result;
    for (let tentativa = 1; tentativa <= 3; tentativa += 1) {
      try {
        result = await emitir();
      } catch (e) {
        const msg = String(e?.message ?? e ?? '');
        if (tentativa < 3 && falhaTransitoriaNfse(msg)) {
          console.warn('[nfse] conexão caiu — tentando de novo', msg);
          await esperar(2000 * tentativa);
          continue;
        }
        throw e;
      }
      if (result.success || !falhaTransitoriaNfse(result.message) || tentativa === 3) break;
      console.warn('[nfse] falha transitória da prefeitura — tentando de novo', result.message);
      await esperar(2000 * tentativa);
    }

    // L1260/L1268: RPS já no ADN — primeiro recupera; só realoca se a consulta falhar.
    if (!result.success && isRpsChaveDuplicadaAdn(result.message)) {
      console.warn('[nfse] RPS/chave já existe — tentando recuperar do ADN', notaAtual.numero);
      const recuperada = await tentarRecuperarNfseDoAdn(argsEmit());
      if (recuperada.success) {
        result = recuperada;
      } else {
        console.warn(
          '[nfse] não achou DPS no ADN — realocando número',
          notaAtual.serie,
          notaAtual.numero,
        );
        notaAtual = await realocarNumeroRps(admin, {
          userId: user.id,
          nota: notaAtual,
          emitenteId: nota.emitente_id || emitCtx.emitente?.id || null,
        });
        result = await emitir();
        if (result.success) {
          result.message = `NFS-e autorizada com RPS ${notaAtual.numero} (o número anterior já existia no ADN).`;
        }
      }
    }

    if (!result.success) {
      // L985/AL986: lote na fila do ADN — não marcar como rejeitada.
      if (result.pending) {
        await admin
          .from('nota_fiscal')
          .update({
            status: 'processando',
            status_sefaz: result.status ?? 'L985',
            protocolo_autorizacao: result.protocolo_autorizacao ?? null,
            motivo_rejeicao: result.message ?? 'Aguardando processamento no ADN (L985).',
          })
          .eq('id', notaFiscalId);
        return res.status(202).json({
          ...result,
          message:
            result.message ||
            'NFS-e na fila do ADN (L985). Aguarde e consulte em Notas fiscais.',
        });
      }
      await admin
        .from('nota_fiscal')
        .update({
          status: 'rejeitada',
          status_sefaz: result.status ?? null,
          motivo_rejeicao: result.message ?? 'Rejeitada pela prefeitura/SEFIN',
        })
        .eq('id', notaFiscalId);
      return res.status(422).json(result);
    }

    // Grava autorizada ANTES de e-mail/DANFE extras — se a função estourar tempo
    // depois disso, a nota não fica presa em "processando".
    await admin
      .from('nota_fiscal')
      .update({
        status: 'autorizada',
        status_sefaz: result.status,
        chave_acesso: result.chave_acesso,
        protocolo_autorizacao: result.protocolo_autorizacao,
        xml_autorizado: result.xml_autorizado,
        danfe_url: result.danfe_url ?? null,
        danfe_storage_path: result.danfe_storage_path ?? null,
        codigo_verificacao: result.codigo_verificacao ?? null,
        tipo_documento: 'nfse',
        ambiente: 1,
        motivo_rejeicao: null,
        emitente_id: nota.emitente_id || emitCtx.emitente?.id || null,
      })
      .eq('id', notaFiscalId);

    try {
      const guardado = await persistirXmlNfse(admin, {
        userId: nota.user_id,
        notaId: notaFiscalId,
        chave:
          result.codigo_verificacao ||
          result.chave_acesso ||
          result.protocolo_autorizacao ||
          `${nota.serie}-${nota.numero}`,
        xmlRaw: result.xml_autorizado,
      });
      if (guardado.xml_autorizado) result.xml_autorizado = guardado.xml_autorizado;
    } catch (xmlErr) {
      console.warn('[nfse] persistir xml:', xmlErr?.message ?? xmlErr);
    }

    try {
      result.email = await tentarEnviarEmailDanfe(admin, {
        nota: {
          ...notaAtual,
          chave_acesso: result.chave_acesso ?? notaAtual.chave_acesso,
          codigo_verificacao: result.codigo_verificacao ?? notaAtual.codigo_verificacao,
          protocolo_autorizacao: result.protocolo_autorizacao ?? notaAtual.protocolo_autorizacao,
          xml_autorizado: result.xml_autorizado ?? notaAtual.xml_autorizado,
          danfe_storage_path: result.danfe_storage_path ?? null,
          danfe_url: result.danfe_url ?? null,
          status: 'autorizada',
        },
        cliente,
        danfeStoragePath: result.danfe_storage_path,
        xml: result.xml_autorizado,
        danfeUrl: result.danfe_url,
      });
      console.info(
        '[nfse] e-mail automático após autorização',
        notaFiscalId,
        result.email?.enviado ? 'enviado' : result.email?.reason || result.email?.error,
      );
    } catch (emailErr) {
      console.warn('[nfse] e-mail DANFSe após autorização:', emailErr?.message ?? emailErr);
      result.email = { enviado: false, error: String(emailErr?.message ?? emailErr) };
    }

    return res.status(200).json(result);
  } catch (e) {
    console.error('nfe/emitir', e);
    const raw =
      (e && typeof e === 'object' && 'message' in e && e.message) ||
      (typeof e === 'string' ? e : '') ||
      'Falha na emissão NFS-e.';
    const message = humanizeNfseRejection(String(raw));
    if (notaFiscalId) {
      try {
        const admin = getAdmin();
        const fila = isFilaProcessamentoAdn(message) || isFilaProcessamentoAdn(raw);
        await admin
          .from('nota_fiscal')
          .update({
            status: fila ? 'processando' : 'rejeitada',
            motivo_rejeicao: message,
            status_sefaz: fila ? 'L985' : 'ERR',
          })
          .eq('id', notaFiscalId)
          .eq('status', 'processando');
      } catch (upErr) {
        console.warn('[nfse] não gravou status após erro:', upErr?.message ?? upErr);
      }
    }
    if (isFilaProcessamentoAdn(message) || isFilaProcessamentoAdn(raw)) {
      return res.status(202).json({ success: false, pending: true, status: 'L985', message });
    }
    return res.status(500).json({ success: false, message });
  }
};
