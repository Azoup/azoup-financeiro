/**
 * Após autorizar a NFS-e: envia a DANFE (PDF) e o XML a todos os e-mails do cliente.
 * Mesmo remetente do boleto (Resend). Falha de e-mail não desfaz a nota.
 */
const { enviarEmailResend, fetchEmailsClienteAdmin } = require('../../boleto/_lib/enviarEmailBoleto');
const { resolveEmitenteContexto } = require('./nfseEmitenteResolve');
const {
  buildDanfsePdfBuffer,
  enriquecerMetaDoXml,
  extrairXmlDeRetorno,
  extrairXmlNfse,
  montarMetaDanfse,
  persistirXmlNfse,
} = require('./nfseDanfseArtifacts');

function safeTrim(v) {
  return typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim();
}

function formatBRL(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  return v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function isPdfBuffer(buf) {
  if (!buf || buf.length < 4) return false;
  return buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46; // %PDF
}

function chaveArquivo(valor) {
  const s = safeTrim(valor).replace(/[^\w.-]+/g, '_');
  return s;
}

/** Mesmas chaves usadas ao gravar o XML em nfe_xmls (código, chave, protocolo, série-número). */
function chavesArquivoNota(nota) {
  const serie = safeTrim(nota?.serie) || '1';
  const numero = safeTrim(nota?.numero) || '0';
  const brutos = [
    nota?.codigo_verificacao,
    nota?.chave_acesso,
    nota?.protocolo_autorizacao,
    `${serie}-${numero}`,
    numero,
  ];
  const vistos = new Set();
  const chaves = [];
  for (const bruto of brutos) {
    const chave = chaveArquivo(bruto);
    if (!chave || vistos.has(chave)) continue;
    vistos.add(chave);
    chaves.push(chave);
  }
  return chaves;
}

async function baixarStorageBuffer(admin, bucket, storagePath) {
  const path = safeTrim(storagePath);
  if (!path) return null;
  const { data, error } = await admin.storage.from(bucket).download(path);
  if (error || !data) return null;
  return Buffer.from(await data.arrayBuffer());
}

/**
 * DANFSe do e-mail sai do cadastro (emitente, cliente, itens) + XML autorizado.
 * O PDF antigo do Storage era gerado sem prestador/tomador ("Prestador" / "Tomador").
 */
async function metaCompletaParaEmail(admin, nota, clienteHint, xml) {
  let cliente = clienteHint || null;
  let itens = [];
  let prestador = null;
  let config = null;

  if (admin && nota?.user_id) {
    const clienteId = nota.cliente_id || clienteHint?.id;
    const [cliRes, itemRes, emitCtx] = await Promise.all([
      clienteId
        ? admin.from('clientes').select('*').eq('id', clienteId).maybeSingle()
        : Promise.resolve({ data: null }),
      nota.id
        ? admin
            .from('nota_fiscal_item')
            .select('descricao, numero_item')
            .eq('nota_fiscal_id', nota.id)
            .order('numero_item', { ascending: true })
        : Promise.resolve({ data: [] }),
      resolveEmitenteContexto(admin, nota.user_id, nota).catch((e) => {
        console.warn('[email-danfe] emitente:', e?.message || e);
        return null;
      }),
    ]);
    cliente = cliRes?.data || clienteHint || null;
    itens = itemRes?.data || [];
    if (emitCtx) {
      prestador = emitCtx.emitente || emitCtx.perfil || null;
      config = emitCtx.config || null;
    }
  }

  const xmlTexto = safeTrim(xml) || (typeof nota?.xml_autorizado === 'string' ? nota.xml_autorizado : '');
  const xmlLimpo = extrairXmlNfse(xmlTexto) || xmlTexto;
  return enriquecerMetaDoXml(montarMetaDanfse({ nota, cliente, prestador, config, itens }), xmlLimpo);
}

async function obterPdfDanfeAnexo(admin, { nota, danfeStoragePath, xml, cliente }) {
  try {
    const meta = await metaCompletaParaEmail(admin, nota, cliente, xml);
    const pdf = buildDanfsePdfBuffer(meta);
    if (pdf && isPdfBuffer(pdf)) {
      const path = safeTrim(danfeStoragePath);
      if (path && /\.pdf$/i.test(path)) {
        try {
          await admin.storage.from('nota_fiscal_danfe').upload(path, pdf, {
            contentType: 'application/pdf',
            upsert: true,
            cacheControl: '60',
          });
        } catch (upErr) {
          console.warn('[email-danfe] atualizar pdf storage:', upErr?.message || upErr);
        }
      }
      return pdf;
    }
  } catch (e) {
    console.warn('[email-danfe] pdf completo:', e?.message || e);
  }

  const path = safeTrim(danfeStoragePath);
  if (path) {
    const buf = await baixarStorageBuffer(admin, 'nota_fiscal_danfe', path);
    if (buf && isPdfBuffer(buf)) return buf;
  }
  return null;
}

function xmlDeTexto(raw) {
  if (raw == null) return '';
  if (typeof raw === 'object') {
    const doObj = extrairXmlDeRetorno(raw);
    if (doObj && /<[A-Za-z_]/.test(doObj)) return doObj;
  }
  let s = typeof raw === 'string' ? raw : String(raw);
  s = s.replace(/^\uFEFF/, '').trim();
  if (!s || s === '[object Object]') return '';
  if ((s.startsWith('{') || s.startsWith('[')) && s.includes('"')) {
    try {
      const obj = JSON.parse(s);
      const doJson = extrairXmlDeRetorno(obj);
      if (doJson && /<[A-Za-z_]/.test(doJson)) return doJson;
    } catch {
      /* segue com o texto original */
    }
  }
  const doRetorno = extrairXmlDeRetorno(s);
  if (doRetorno && /<[A-Za-z_]/.test(doRetorno)) return doRetorno;
  const limpo = extrairXmlNfse(s);
  if (limpo && /<[A-Za-z_]/.test(limpo)) return limpo;
  return '';
}

/**
 * Resolve o XML autorizado para anexo: parâmetro → coluna → Storage nfe_xmls.
 * O arquivo no storage usa a mesma chave da DANFE (código, chave de acesso ou protocolo).
 */
async function obterXmlAnexo(admin, { nota, xml, danfeStoragePath }) {
  const candidatos = [];
  const pushCand = (v) => {
    if (v == null) return;
    const s = typeof v === 'string' ? v : String(v);
    if (safeTrim(s)) candidatos.push(s);
  };
  pushCand(xml);
  pushCand(nota?.xml_autorizado);

  if (admin && nota?.id && !candidatos.some((c) => xmlDeTexto(c))) {
    try {
      const { data } = await admin
        .from('nota_fiscal')
        .select('xml_autorizado')
        .eq('id', nota.id)
        .maybeSingle();
      pushCand(data?.xml_autorizado);
    } catch (e) {
      console.warn('[email-danfe] xml coluna:', e?.message || e);
    }
  }

  for (const raw of candidatos) {
    const limpo = xmlDeTexto(raw);
    if (limpo) return limpo;
  }

  const uid = safeTrim(nota?.user_id);
  const paths = [];
  if (uid && nota?.id) paths.push(`${uid}/${nota.id}.xml`);
  if (uid) {
    for (const chave of chavesArquivoNota(nota)) paths.push(`${uid}/${chave}.xml`);
  }
  const danfePath = safeTrim(danfeStoragePath);
  if (danfePath) {
    const base = danfePath.replace(/\.(pdf|html)$/i, '');
    if (base) paths.push(`${base}.xml`);
  }

  const vistos = new Set();
  for (const path of paths) {
    if (!path || vistos.has(path)) continue;
    vistos.add(path);
    try {
      const buf = await baixarStorageBuffer(admin, 'nfe_xmls', path);
      if (!buf?.length) continue;
      const limpo = xmlDeTexto(buf.toString('utf8'));
      if (limpo) return limpo;
    } catch (e) {
      console.warn('[email-danfe] xml storage:', path, e?.message || e);
    }
  }

  const daPasta = await xmlNaPastaStorage(admin, nota);
  if (daPasta) return daPasta;

  const daConsulta = await consultarXmlNoAdn(admin, nota);
  if (daConsulta) return daConsulta;

  return null;
}

async function xmlNaPastaStorage(admin, nota) {
  const uid = safeTrim(nota?.user_id);
  if (!admin || !uid) return '';
  const numero = safeTrim(nota?.numero);
  const chaves = chavesArquivoNota(nota).map((c) => c.toLowerCase());
  const buckets = ['nfe_xmls', 'nota_fiscal_danfe'];

  for (const bucket of buckets) {
    let arquivos = [];
    try {
      const { data, error } = await admin.storage.from(bucket).list(uid, {
        limit: 100,
        sortBy: { column: 'created_at', order: 'desc' },
      });
      if (error || !Array.isArray(data)) continue;
      arquivos = data.filter((item) => item?.name && /\.xml$/i.test(item.name));
    } catch (e) {
      console.warn('[email-danfe] listar xml:', bucket, e?.message || e);
      continue;
    }

    const porNome = arquivos.filter((item) => {
      const stem = String(item.name).replace(/\.xml$/i, '').toLowerCase();
      return chaves.some((c) => c && (stem === c || stem.endsWith(`_${c}`) || stem.endsWith(`-${c}`)));
    });
    const fila = porNome.length ? porNome : arquivos.slice(0, 8);
    for (const item of fila) {
      try {
        const buf = await baixarStorageBuffer(admin, bucket, `${uid}/${item.name}`);
        if (!buf?.length) continue;
        const limpo = xmlDeTexto(buf.toString('utf8'));
        if (!limpo) continue;
        if (porNome.length) return limpo;
        const bateNumero =
          numero &&
          new RegExp(`<(?:Numero|nNFSe)>\\s*0*${numero}\\s*</(?:Numero|nNFSe)>`, 'i').test(limpo);
        const bateChave = chaves.some((c) => c.length >= 8 && limpo.toLowerCase().includes(c));
        if (bateNumero || bateChave) return limpo;
      } catch (e) {
        console.warn('[email-danfe] xml pasta:', item.name, e?.message || e);
      }
    }
  }
  return '';
}

/** Nota nacional antiga: a coluna ficou vazia porque o ADN manda o XML em gzip base64. */
async function consultarXmlNoAdn(admin, nota) {
  const chave = safeTrim(nota?.chave_acesso).replace(/\D/g, '');
  if (!admin || !nota?.user_id || chave.length < 44) return '';
  try {
    const ctx = await resolveEmitenteContexto(admin, nota.user_id, nota);
    const perfil = ctx?.perfil;
    const cert = ctx?.cert;
    const config = ctx?.config;
    if (!perfil?.documento || !cert?.id || !cert?.storage_path) return '';

    const { data: sec } = await admin
      .from('empresa_certificado_secreto')
      .select('senha_criptografada')
      .eq('certificado_id', cert.id)
      .maybeSingle();
    if (!sec?.senha_criptografada) return '';

    const { createNfseWizard, cleanupCert } = require('./nfseWizard');
    const { withHomologTlsRelaxed } = require('./tlsHomolog');
    let certPath = '';
    try {
      const xml = await withHomologTlsRelaxed(async () => {
        const criado = await createNfseWizard({
          admin,
          cert,
          senhaEnc: sec.senha_criptografada,
          perfil,
          ambiente: Number(nota.ambiente) === 2 ? 2 : 1,
          ibge: config?.codigo_ibge_emitente,
          gatewayOpts: { config, forceNacional: true, optanteSimples: true },
        });
        certPath = criado.certPath;
        const nfse = await criado.wizard.Consulta({ chaveAcesso: chave });
        return extrairXmlDeRetorno(nfse) || '';
      });
      return xml && /<[A-Za-z_]/.test(xml) ? xml : '';
    } finally {
      if (certPath) cleanupCert(certPath);
    }
  } catch (e) {
    console.warn('[email-danfe] consulta ADN xml:', e?.message || e);
    return '';
  }
}

async function gravarXmlNota(admin, nota, xmlTexto) {
  if (!admin || !xmlTexto) return;
  try {
    await persistirXmlNfse(admin, {
      userId: nota?.user_id,
      notaId: nota?.id,
      chave: chavesArquivoNota(nota)[0],
      xmlRaw: xmlTexto,
    });
  } catch (e) {
    console.warn('[email-danfe] gravar xml:', e?.message || e);
  }
}

async function tentarEnviarEmailDanfe(admin, { nota, cliente, danfeStoragePath, xml, danfeUrl }) {
  try {
    const clienteId = nota?.cliente_id || cliente?.id;
    const to = await fetchEmailsClienteAdmin(admin, clienteId);
    if (!to.length) return { skipped: true, reason: 'sem_email_cadastro' };

    const nome = safeTrim(cliente?.nome) || safeTrim(cliente?.nome_fantasia) || 'cliente';
    const serie = safeTrim(nota?.serie) || '1';
    const numero = safeTrim(nota?.numero) || 's_numero';

    const attachments = [];
    const pdfBuf = await obterPdfDanfeAnexo(admin, { nota, danfeStoragePath, xml, cliente });
    if (pdfBuf && pdfBuf.length) {
      attachments.push({
        filename: `DANFSe_${serie}_${numero}.pdf`,
        content: pdfBuf.toString('base64'),
      });
    }

    const xmlTexto = await obterXmlAnexo(admin, { nota, xml, danfeStoragePath });
    if (xmlTexto) {
      await gravarXmlNota(admin, nota, xmlTexto);
      attachments.push({
        filename: `NFSe_${serie}_${numero}.xml`,
        content: Buffer.from(xmlTexto, 'utf8').toString('base64'),
      });
    } else {
      console.warn('[email-danfe] XML ausente na nota', serie, numero, nota?.id, nota?.chave_acesso || '');
    }

    if (!attachments.length && !danfeUrl) {
      return { skipped: true, reason: 'sem_pdf', to: to.join(', ') };
    }

    const temPdf = attachments.some((a) => /\.pdf$/i.test(a.filename));
    const temXml = attachments.some((a) => /\.xml$/i.test(a.filename));
    const anexoLinha =
      temPdf && temXml
        ? 'A DANFE (PDF) e o XML da NFS-e seguem em anexo.'
        : temPdf
          ? 'A DANFE segue em anexo (PDF). O XML não estava disponível nesta nota.'
          : temXml
            ? 'O XML da NFS-e segue em anexo.'
            : 'Consulte a NFS-e pelo link/código de verificação quando disponível.';

    const linhas = [
      `Olá, ${nome}!`,
      '',
      'Segue a NFS-e referente ao serviço prestado:',
      `• Nota: ${serie}/${numero}`,
      `• Valor: ${formatBRL(nota?.valor_total)}`,
      nota?.competencia ? `• Competência: ${safeTrim(nota.competencia)}` : null,
      nota?.codigo_verificacao
        ? `• Código de verificação: ${safeTrim(nota.codigo_verificacao)}`
        : null,
      '',
      anexoLinha,
      '',
      'Qualquer dúvida, estamos à disposição.',
      'WhatsApp: (19) 98111-1724',
      '',
      'Atenciosamente.',
    ].filter((l) => l != null);

    const email = await enviarEmailResend({
      to,
      subject: `NFS-e ${serie}/${numero}`.slice(0, 200),
      text: linhas.join('\n'),
      attachments,
    });
    return { ...email, anexos: { pdf: temPdf, xml: temXml } };
  } catch (e) {
    console.warn('[email-danfe]', e?.message || e);
    return { skipped: false, enviado: false, error: e?.message || 'Falha ao enviar DANFE.' };
  }
}

/** Reenvio manual, o mesmo caminho do boleto: Resend, sem abrir o Outlook. */
async function reenviarEmailDanfe(admin, userId, notaFiscalId) {
  const { data: nota, error } = await admin
    .from('nota_fiscal')
    .select('*')
    .eq('id', notaFiscalId)
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!nota) throw new Error('Nota não encontrada.');
  if (nota.status !== 'autorizada') {
    throw new Error('Só é possível enviar por e-mail uma nota autorizada.');
  }

  const { data: cliente } = await admin
    .from('clientes')
    .select('id, nome, nome_fantasia')
    .eq('id', nota.cliente_id)
    .maybeSingle();

  const xml = typeof nota.xml_autorizado === 'string' ? nota.xml_autorizado : '';
  return tentarEnviarEmailDanfe(admin, {
    nota,
    cliente,
    danfeStoragePath: nota.danfe_storage_path,
    xml,
    danfeUrl: nota.danfe_url,
  });
}

/** Garante coluna + arquivo privado. Se a nota antiga não tem XML, consulta o ADN pela chave. */
async function arquivarXmlNota(admin, nota) {
  const xmlTexto = await obterXmlAnexo(admin, {
    nota,
    xml: nota?.xml_autorizado,
    danfeStoragePath: nota?.danfe_storage_path,
  });
  if (!xmlTexto) return '';
  await gravarXmlNota(admin, nota, xmlTexto);
  return xmlTexto;
}

module.exports = { tentarEnviarEmailDanfe, reenviarEmailDanfe, arquivarXmlNota };
