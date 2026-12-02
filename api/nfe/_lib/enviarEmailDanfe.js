/**
 * Após autorizar a NFS-e: envia a DANFE (PDF) e o XML a todos os e-mails do cliente.
 * Mesmo remetente do boleto (Resend). Falha de e-mail não desfaz a nota.
 */
const { enviarEmailResend, fetchEmailsClienteAdmin } = require('../../boleto/_lib/enviarEmailBoleto');
const { resolveEmitenteContexto } = require('./nfseEmitenteResolve');
const {
  buildDanfsePdfBuffer,
  enriquecerMetaDoXml,
  extrairXmlNfse,
  montarMetaDanfse,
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
  let s = typeof raw === 'string' ? raw : String(raw);
  s = s.replace(/^\uFEFF/, '').trim();
  if (!s || s === '[object Object]') return '';
  if ((s.startsWith('{') || s.startsWith('[')) && s.includes('"')) {
    try {
      const obj = JSON.parse(s);
      const aninhado =
        (typeof obj?.xml === 'string' && obj.xml) ||
        (typeof obj?.xmlNFSe === 'string' && obj.xmlNFSe) ||
        (typeof obj?.nfseProc === 'string' && obj.nfseProc) ||
        (typeof obj?.response?.xml === 'string' && obj.response.xml) ||
        '';
      if (aninhado) s = aninhado;
    } catch {
      /* segue com o texto original */
    }
  }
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

  return null;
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
      attachments.push({
        filename: `NFSe_${serie}_${numero}.xml`,
        content: Buffer.from(xmlTexto, 'utf8').toString('base64'),
        content_type: 'application/xml',
      });
    } else {
      console.warn('[email-danfe] XML ausente na nota', serie, numero, nota?.id);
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

module.exports = { tentarEnviarEmailDanfe, reenviarEmailDanfe };
