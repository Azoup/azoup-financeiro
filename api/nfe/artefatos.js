const { getAdmin, getUserFromBearer } = require('./_lib/supabaseAdmin');
const { salvarArtefatosNfseAbrasf, montarMetaDanfse } = require('./_lib/nfseDanfseArtifacts');
const { itemListaServico } = require('./_lib/nfseAbrasfAmericana');
const { resolveEmitenteContexto, onlyDigits } = require('./_lib/nfseEmitenteResolve');
const { reenviarEmailDanfe, arquivarXmlNota } = require('./_lib/enviarEmailDanfe');

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, message: 'Método não permitido.' });
  }

  try {
    const user = await getUserFromBearer(req);
    const notaFiscalId = req.body?.notaFiscalId;
    if (!notaFiscalId) {
      return res.status(400).json({ success: false, message: 'notaFiscalId é obrigatório.' });
    }

    const admin = getAdmin();
    const action = String(req.body?.action || '').trim();
    if (action === 'enviar-email') {
      const email = await reenviarEmailDanfe(admin, user.id, notaFiscalId);
      return res.status(200).json({ success: true, email });
    }

    const { data: nota, error } = await admin
      .from('nota_fiscal')
      .select('*')
      .eq('id', notaFiscalId)
      .eq('user_id', user.id)
      .single();
    if (error || !nota) {
      return res.status(404).json({ success: false, message: 'Nota não encontrada.' });
    }
    if (nota.status !== 'autorizada') {
      return res.status(400).json({ success: false, message: 'Só notas autorizadas geram DANFSe/XML.' });
    }

    const [{ data: cliente }, { data: itens }, emitCtx] = await Promise.all([
      admin.from('clientes').select('*').eq('id', nota.cliente_id).maybeSingle(),
      admin.from('nota_fiscal_item').select('*').eq('nota_fiscal_id', notaFiscalId),
      resolveEmitenteContexto(admin, user.id, nota),
    ]);

    const { perfil, config, emitente } = emitCtx;
    const prest = emitente || perfil || {};
    const str = (v) => String(v ?? '').trim();
    const meta = montarMetaDanfse({
      nota,
      cliente,
      prestador: prest,
      config,
      itens: itens || [],
    });
    meta.itemLista = itemListaServico(config?.codigo_tributacao_nacional || '010701');
    meta.numero = onlyDigits(nota.protocolo_autorizacao) || String(nota.numero ?? meta.numero);

    let xmlRaw = typeof nota.xml_autorizado === 'string' ? nota.xml_autorizado : String(nota.xml_autorizado ?? '');
    if (!xmlRaw.includes('<') && !xmlRaw.includes('&lt;')) {
      try {
        const arquivado = await arquivarXmlNota(admin, nota);
        if (arquivado) xmlRaw = arquivado;
      } catch (e) {
        console.warn('[nfse] arquivar xml:', e?.message || e);
      }
    }

    const artefatos = await salvarArtefatosNfseAbrasf({
      admin,
      userId: nota.user_id,
      notaId: nota.id,
      chave:
        str(nota.codigo_verificacao) ||
        str(nota.chave_acesso) ||
        str(nota.protocolo_autorizacao) ||
        `${nota.serie}-${nota.numero}`,
      xmlRaw,
      meta,
    });

    await admin
      .from('nota_fiscal')
      .update({
        xml_autorizado: artefatos.xml_autorizado || nota.xml_autorizado,
        danfe_url: artefatos.danfe_url,
        danfe_storage_path: artefatos.danfe_storage_path,
      })
      .eq('id', notaFiscalId);

    return res.status(200).json({
      success: true,
      danfe_url: artefatos.danfe_url,
      html: artefatos.html,
      xml_autorizado: Boolean(artefatos.xml_autorizado || nota.xml_autorizado),
      message: 'DANFSe gerada.',
    });
  } catch (e) {
    console.error('nfe/artefatos', e);
    return res.status(500).json({
      success: false,
      message: e?.message ?? 'Falha ao gerar DANFSe/XML.',
    });
  }
};
