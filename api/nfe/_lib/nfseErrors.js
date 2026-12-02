const { onlyDigits } = require('./nfseWizard');

function humanizeNfseRejection(message, ibge) {
  const raw = String(message ?? '').trim();
  if (!raw) return 'NFS-e rejeitada pela SEFIN.';

  if (/E1000|HttpClient\.Timeout|request was canceled due to the configured HttpClient/i.test(raw)) {
    return 'A prefeitura demorou para calcular a NFS-e e cancelou a tentativa. Emita de novo só esta nota.';
  }

  if (/ECONNRESET|ECONNREFUSED|socket hang up|ETIMEDOUT/i.test(raw)) {
    return 'A conexão com a prefeitura caiu no meio da emissão (ECONNRESET). A mensalidade ficou gravada. Emita de novo só esta nota, sem gerar a mensalidade outra vez.';
  }

  if (/\bL0\b|equipe t[eé]cnica detalhando o ocorrido/i.test(raw)) {
    return 'A prefeitura teve uma falha interna (L0) e não autorizou a nota. A mensalidade ficou gravada. Espere alguns minutos e emita de novo só esta nota.';
  }

  if (/E999|Erro não catalogado|Erro nao catalogado/i.test(raw)) {
    return 'A prefeitura devolveu um erro genérico (E999) ao calcular o imposto. Emita de novo só esta nota.';
  }

  if (/L928/i.test(raw)) {
    return [
      'L928 — Alíquota de ISS fora da faixa do código de serviço (em Americana, 01.05 exige entre 2% e 5%; o valor típico é 2%).',
      'Em Configurações › NFS-e, no emitente usado na emissão: Alíquota ISS = 2 → Salvar.',
      'Depois reemita a nota (a rejeitada antiga não se corrige sozinha).',
      'Se já estava 2% e ainda falhou: faça deploy da correção do XML (Aliquota em percentual 2.00, não 0.02).',
    ].join(' ');
  }

  if (/L327|X327/i.test(raw)) {
    const optMatch = raw.match(/OptanteSimplesNacional\s*=\s*(\d)/i);
    const optInfo = optMatch
      ? `Enviado OptanteSimplesNacional=${optMatch[1]} (1=Simples, 2=Não).`
      : '';
    const retryFail = /já tentou invertido|retry Optante/i.test(raw);
    return [
      'X327 — Optante Simples no XML ≠ cadastro deste CNPJ na TipLan/prefeitura.',
      optInfo,
      retryFail
        ? 'O Azoup já tentou o valor invertido e TipLan rejeitou de novo — atualize o regime deste CNPJ em nfse.americana.sp.gov.br (Tributação Normal vs Simples).'
        : 'Após redeploy o sistema tenta 1x o Optante invertido. Se ainda falhar: alinhe o portal Americana ou use "Optante ME/EPP" no Emitente 2.',
    ]
      .filter(Boolean)
      .join(' ');
  }

  if (/X345|Inscrição Municipal.*não está vinculada|Inscricao Municipal.*nao esta vinculada/i.test(raw)) {
    const imMatch = raw.match(/InscricaoMunicipal[=:>\s]*(\d+)/i) || raw.match(/\bIM[=:\s]+(\d+)/i);
    const imInfo = imMatch ? ` IM enviada=${imMatch[1]}.` : '';
    return [
      'X345 — A Inscrição Municipal do XML não está vinculada a este CNPJ na TipLan.',
      imInfo,
      'Cada CNPJ tem a própria IM em Americana. No Emitente 2 use a IM do 66.639.480/0001-43 (não a 69842 do outro CNPJ/Simples, se for o caso).',
      'No portal nfse.americana.sp.gov.br → login com esse CNPJ → anote o CCM/IM e cole em Configurações › NFS-e › Emitente 2 › Inscrição municipal → Salvar → Reemitir.',
    ]
      .filter(Boolean)
      .join(' ');
  }

  if (/X138|não autorizado a realizar o serviço|nao autorizado a realizar o serviço/i.test(raw)) {
    return [
      'X138 — Certificado/usuário sem autorização para emitir esse serviço neste CNPJ.',
      'No portal da NFS-e de Americana: Autorização para Emissão / WebService para o CNPJ do Emitente 2.',
      'O .pfx usado na emissão deve ser do mesmo CNPJ 66.639.480/0001-43.',
    ].join(' ');
  }

  if (/X52|tomador.*próprio prestador|tomador.*proprio prestador/i.test(raw)) {
    return [
      'X52 — O tomador (cliente) tem o mesmo CNPJ do prestador (emitente).',
      'Não emita NFS-e para a própria empresa. Use um cliente com outro CPF/CNPJ na mensalidade/teste.',
    ].join(' ');
  }

  if (/L2103|TSDec15V2|vTotTribMun/i.test(raw)) {
    return [
      'L2103 — Valor monetário inválido na DPS (deve ter 2 casas decimais, ex.: 0.20).',
      'Reemitir após o último deploy; se persistir, verifique o valor da nota.',
    ].join(' ');
  }

  if (/E0314|E314/i.test(raw)) {
    return [
      'E314 — Código de tributação municipal (cTribMun) inválido ou inexistente.',
      'Em Configurações › NFS-e, informe o código municipal conforme a lista da prefeitura.',
      'Para São Paulo (Paulistana), use o código de serviço de 4–5 dígitos da lista municipal.',
    ].join(' ');
  }

  if (/A14|ValorISS informado indevidamente/i.test(raw)) {
    return [
      'A14 — Em Americana (TipLan/Simples) o ValorISS não deve ser enviado: a prefeitura calcula o ISS.',
      'Faça redeploy da versão que omite ValorIss e reemitir.',
    ].join(' ');
  }

  if (/X30|E30|Item da lista de serviço/i.test(raw)) {
    return [
      'X30 — Item da lista de serviço inválido ou inexistente no cadastro municipal.',
      'Em Configurações › NFS-e, confira o código de tributação nacional (ex.: 010701 → ItemListaServico 01.07).',
      'Compare com o ItemListaServico de uma nota autorizada no Delphi.',
      'No ABRASF de Americana, o sistema converte o cTribMun antigo 001 para o subitem 01.07.',
    ].join(' ');
  }

  if (/X160/i.test(raw)) {
    const detail = raw.replace(/\s+/g, ' ').trim().slice(0, 500);
    if (/ItemListaServico|00\.01|tsItemListaServico/i.test(detail)) {
      return [
        'X160 — ItemListaServico inválido no schema TipLan.',
        `Detalhe TipLan: ${detail}`,
        'Em Configurações › NFS-e do emitente, o código de tributação nacional deve ser o da LC 116 (ex.: 010701 → 01.07), não o municipal ADN (001) nem o cClassTrib (000001).',
        'Faça redeploy e reemitir.',
      ].join(' ');
    }
    return [
      'X160 — XML rejeitado pelo schema ABRASF TipLan de Americana (estrutura inválida).',
      `Detalhe TipLan: ${detail}`,
      'No Regime Normal, Situação PIS/COFINS não deve ser 00 (use 01). Confira também IndOp/CST/cClassTrib.',
      'Faça redeploy, reemitir, e se falhar copie o texto completo em Notas fiscais › Rejeição.',
    ].join(' ');
  }

  if (/X206|E206/i.test(raw)) {
    return [
      'X206 — Motivo "erro na emissão" (código 1) não pode ser usado no CancelarNfse.',
      'Nesse caso a prefeitura exige substituição da NFS-e (SubstituirNfse) ou o portal.',
      'No Azoup o cancelamento envia código 2 (serviço não prestado). Faça redeploy e tente de novo.',
    ].join(' ');
  }

  if (/E79|E80|E86|não encontrada|nao encontrada|inexistente/i.test(raw)) {
    return [
      raw.split('|')[0]?.trim() || raw,
      'O número enviado no cancelamento deve ser o da NFS-e (InfNfse/Numero), não o RPS.',
      'Confira no portal nfse.americana.sp.gov.br o número da nota e se o prazo de cancelamento ainda vale.',
    ].join(' ');
  }

  if (/L979|número do lote.*já existe|numero do lote.*ja existe/i.test(raw)) {
    return [
      'L979 — Número do lote já usado neste CNPJ.',
      'Faça redeploy da versão com NumeroLote único e reemitir (não reutilize a mesma tentativa).',
    ].join(' ');
  }

  if (/L985|AL986|fila de processamento no ADN|aguardando processamento no ADN/i.test(raw)) {
    return [
      'L985/AL986 — O ADN recebeu a DPS e processou em fila (não é rejeição fiscal).',
      'O Azoup consulta a DPS automaticamente; se ainda estiver pendente, a nota fica em Processando.',
      'Aguarde alguns minutos e abra Notas fiscais / Reemitir para buscar a autorização.',
      raw.length < 280 ? raw : '',
    ]
      .filter(Boolean)
      .join(' ');
  }

  if (isRpsChaveDuplicadaAdn(raw)) {
    return [
      'L1260/L1268 — Este RPS/chave já existe no Ambiente Nacional (ADN).',
      'A emissão anterior pode ter sido aceita mesmo com alerta. Confira em nfse.americana.sp.gov.br.',
      'O Azoup tenta de novo com um número de RPS novo. Se continuar rejeitada, use "Reemitir".',
    ].join(' ');
  }

  if (/L906/i.test(raw)) {
    return [
      'L906 — A prefeitura rejeitou a atividade/serviço deste envio para o CNPJ.',
      '1) No Delphi, anote ItemListaServico / CódigoTributacaoMunicipio / CNAE da nota que autoriza.',
      '2) Em Configurações › NFS-e, use os mesmos códigos (cTribNac 6 dígitos → ItemListaServico; cTribMun).',
      '3) Em nfse.americana.sp.gov.br › Autorização para Emissão, confirme liberação do WebService.',
    ].join(' ');
  }

  if (/1202/i.test(raw)) {
    return [
      '1202 — Prestador não encontrado no Cadastro Municipal de São Paulo (CCM).',
      'A Paulistana só aceita CNPJ com CCM válido na capital. Confira em Configurações › NFS-e:',
      '(1) código IBGE 3550308; (2) Inscrição Municipal = CCM de São Paulo (não a IM de Americana);',
      '(3) CNPJ do certificado A1 igual ao cadastrado em nfpaulistana.prefeitura.sp.gov.br.',
      'Sem CCM em São Paulo, use Americana (IBGE 3501608) e a API municipal — a API de SP não substitui cadastro na capital.',
    ].join(' ');
  }

  if (/1203|1204/i.test(raw) && /1202/i.test(raw) === false) {
    return [
      raw.split('|')[0]?.trim() || raw,
      'Os totais do lote não bateram com os RPS lidos pela Paulistana.',
      'Confira CCM (máx. 8 dígitos), valor da nota e código de serviço SP (4–5 dígitos).',
    ].join(' ');
  }

  if (/L999|exclusivamente pelo Ambiente de Dados Nac|Emissor Nacional da NFS-e/i.test(raw)) {
    return [
      'L999 — Optante do Simples Nacional deve emitir pelo Emissor Nacional (ADN), não pelo webservice municipal.',
      'Após o deploy, o Azoup envia ME/EPP/MEI pelo ADN automaticamente.',
      'Em Configurações › NFS-e, confira Regime = Simples Nacional e Situação no Simples = ME/EPP (ou MEI).',
      'Reemitir as notas rejeitadas; as autorizadas pelo ADN continuam válidas na prefeitura.',
    ].join(' ');
  }

  if (/E0240|CEP informado.*não existe|CEP informado.*nao existe|não pertence ao município|nao pertence ao municipio/i.test(raw)) {
    return [
      'E0240 — O CEP do tomador não confere com o município (IBGE) enviado na DPS.',
      'CEP geral do município (terminado em 000) não é aceito: informe logradouro e número para a emissão usar o CEP da rua.',
      'Confira também cidade e CEP no cadastro do cliente e reemitir.',
    ].join(' ');
  }

  if (/E0120|IM do prestador não deve ser informado|IM do prestador nao deve ser informado/i.test(raw)) {
    return [
      'E0120 — No Emissor Nacional (SEFIN) a Inscrição Municipal do prestador não deve ser enviada.',
      'A emissão omite a IM na DPS. Faça redeploy e reemitir.',
      'A IM continua no cadastro para o webservice municipal (TipLan), quando for o caso.',
    ].join(' ');
  }

  if (/E1235|Falha no esquema XML do DF-e/i.test(raw)) {
    const detail = raw.replace(/\s+/g, ' ').trim().slice(0, 500);
    let hint =
      'Produção oficial usa NT 004/007 (sem finNFSe na raiz do infDPS). Reemitir após o deploy.';
    if (/invalid child element ['"]finNFSe/i.test(detail)) {
      hint =
        'O ADN de produção rejeitou finNFSe na raiz do infDPS (leiaute NT 009 ainda não está em produção). Reemitir após o deploy.';
    } else if (/expected:.*finNFSe|cMotivoEmisTI,\s*finNFSe/i.test(detail)) {
      hint =
        'O ambiente está exigindo finNFSe antes de cLocEmi (NT 009 / produção restrita). Confira se a emissão não está apontando para homologação.';
    } else if (/IBSCBS|indOp|cIndOp|indFinal/i.test(detail)) {
      hint =
        'Grupo IBSCBS inválido no XML do ADN. A emissão omite IBSCBS no leiaute de produção (grupo opcional). Reemitir após o deploy.';
    } else if (/regApTribSN|regEspTrib|TCRegTrib/i.test(detail)) {
      hint =
        'Ordem inválida em prest/regTrib: deve ser opSimpNac → regApTribSN → regEspTrib. Reemitir após o deploy.';
    } else if (/endNac|TCEnderNac|cMun.*CEP|CEP.*cMun/i.test(detail)) {
      hint =
        'Ordem inválida em endNac: deve ser cMun → CEP. Reemitir após o deploy.';
    }
    return ['E1235 — O XML da DPS não bate com o schema do ADN.', hint, `Detalhe: ${detail}`].join(' ');
  }

  if (/E0039|parametrizado para utilizar os emissores públicos nacionais/i.test(raw)) {
    const cod = onlyDigits(ibge).padStart(7, '0').slice(0, 7) || 'informado';
    if (cod === '3501608') {
      return [
        `E0039 — Americana (IBGE ${cod}): SEFIN exige ME/EPP (opSimpNac=3) ou MEI (2) com regApTribSN=1 e competência ≥ 11/2026.`,
        'Confira em Configurações › NFS-e: Situação no Simples = ME/EPP (ou MEI) e faça redeploy.',
        'O CNPJ do certificado A1 precisa estar habilitado no portal nacional (gov.br/nfse).',
        'Reemitir após o deploy.',
      ].join(' ');
    }
    return [
      `E0039 — O município IBGE ${cod} não está parametrizado para os emissores públicos nacionais.`,
      'Confira o código IBGE (7 dígitos) e a adesão em https://www.gov.br/nfse/pt-br/municipios',
      'Optantes do Simples (ME/EPP/MEI + regApTribSN=1, competência ≥ 11/2026) emitem pelo SEFIN mesmo sem parametrização antiga — reemitir após o deploy.',
    ].join(' ');
  }

  return raw.replace(/^NFSE_Autorizacao:\s*/i, '');
}

/** Interpreta retorno de ConsultarConvenio (nfewizard / ADN). */
function parseConvenioResponse(ret) {
  const body = ret?.response ?? ret?.data ?? ret;
  const params = body?.parametrosConvenio ?? body?.parametros ?? body;
  const aderente = params?.aderenteAmbienteNacional ?? params?.aderente_ambiente_nacional;
  const tipo = params?.tipoConvenio ?? params?.tipo_convenio;
  const situacao = params?.situacaoEmissaoPadraoContribuintesRFB ?? params?.situacao;

  const ok =
    ret?.success === true ||
    body?.success === true ||
    aderente === '1' ||
    aderente === 1 ||
    Boolean(tipo);

  return {
    ok,
    aderente: aderente != null ? String(aderente) : null,
    tipoConvenio: tipo != null ? String(tipo) : null,
    situacao: situacao != null ? String(situacao) : null,
    raw: body,
  };
}

async function validarConvenioMunicipio(wizard, ibge) {
  const cod = onlyDigits(ibge).padStart(7, '0').slice(0, 7);
  if (cod.length < 7) {
    return {
      ok: false,
      message: 'Código IBGE do município inválido (informe 7 dígitos).',
    };
  }

  try {
    const ret = await wizard.ConsultarConvenio({ codigoMunicipio: cod });
    const parsed = parseConvenioResponse(ret);
    if (parsed.ok) {
      return { ok: true, ibge: cod, ...parsed };
    }
    return {
      ok: false,
      ibge: cod,
      message: humanizeNfseRejection('E0039', cod),
      ...parsed,
    };
  } catch (e) {
    const msg = e?.message ?? String(e);
    if (/E0039|parametrizado|convenio|404|not found/i.test(msg)) {
      return { ok: false, ibge: cod, message: humanizeNfseRejection('E0039', cod) };
    }
    return {
      ok: false,
      ibge: cod,
      message: `Não foi possível consultar o convênio do município ${cod}: ${msg}`,
    };
  }
}

/** RPS/chave já gravado no ADN (emissão anterior aceita ou reenvio do mesmo número). */
function isRpsChaveDuplicadaAdn(message) {
  const raw = String(message ?? '');
  return /L1260|L1268|Chave de acesso da NFS-e enviada já existe|já existe no Ambiente Nacional/i.test(
    raw,
  );
}

module.exports = {
  humanizeNfseRejection,
  parseConvenioResponse,
  validarConvenioMunicipio,
  isRpsChaveDuplicadaAdn,
};
