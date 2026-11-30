/**
 * Gera PDF do cruzamento Azoup Web × clientes locais (ativos + cancelados).
 * Uso (com env da Vercel ou .env local completo):
 *   node scripts/gerar-cruzamento-azoup-pdf.js
 *
 * Requer: EXPO_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
 *         AZOUP_ADMIN_SUPABASE_URL, AZOUP_ADMIN_SUPABASE_SERVICE_ROLE_KEY
 */
const fs = require('fs');
const path = require('path');

try {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  require('dotenv').config({ path: path.join(__dirname, '..', '.env.vercel.local') });
} catch {
  /* optional */
}

const { createClient } = require('@supabase/supabase-js');
const { carregarDashboardAzoup } = require('../api/externo/_lib/dashboardData');
const { cruzarAzoupComClientesLocais } = require('../api/externo/_lib/cruzamentoAzoup');

function brl(n) {
  return Number(n || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

async function main() {
  const url = process.env.EXPO_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const azUrl =
    process.env.AZOUP_ADMIN_SUPABASE_URL || process.env.SUPABASE_AZOUP_ADMIN_URL;
  const azKey =
    process.env.AZOUP_ADMIN_SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_AZOUP_ADMIN_SERVICE_ROLE_KEY;

  if (!url || !key) throw new Error('Falta SUPABASE local (URL + SERVICE_ROLE_KEY).');
  if (!azUrl || !azKey) throw new Error('Falta AZOUP_ADMIN_SUPABASE_URL + SERVICE_ROLE_KEY.');

  const adminLocal = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const adminAzoup = createClient(azUrl, azKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  console.log('Carregando Azoup Web…');
  const dash = await carregarDashboardAzoup(adminAzoup);
  console.log('Carregando clientes locais…');
  const { data: locais, error } = await adminLocal
    .from('clientes')
    .select(
      'id, nome, nome_fantasia, cnpj, email, mensalidade, cancelado, ativo, data_cancelamento',
    )
    .limit(10000);
  if (error) throw new Error(error.message);

  const matches = cruzarAzoupComClientesLocais(dash.clientes ?? [], locais ?? []);
  console.log(
    `Azoup=${(dash.clientes ?? []).length} · Local=${(locais ?? []).length} · Nos dois=${matches.length}`,
  );

  const { jsPDF } = require('jspdf');
  const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
  const gerado = new Date().toLocaleString('pt-BR');
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const margin = 10;
  let y = 12;

  const ensure = (need) => {
    if (y + need > pageH - 10) {
      doc.addPage();
      y = 12;
    }
  };

  doc.setFontSize(14);
  doc.text('Cruzamento Azoup Web x Sistema antigo', margin, y);
  y += 6;
  doc.setFontSize(9);
  doc.text(
    `Clientes presentes nos dois sistemas (ativos e cancelados). Gerado em ${gerado}`,
    margin,
    y,
  );
  y += 5;
  doc.text(
    `Azoup Web: ${(dash.clientes ?? []).length} | Locais: ${(locais ?? []).length} | Nos dois: ${matches.length}`,
    margin,
    y,
  );
  y += 8;

  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i];
    const match =
      m.criterio === 'cnpj' ? 'CNPJ' : m.criterio === 'email' ? 'E-mail' : 'Nome';
    ensure(22);
    doc.setDrawColor(200);
    doc.line(margin, y - 3, pageW - margin, y - 3);
    doc.setFontSize(10);
    doc.setFont(undefined, 'bold');
    doc.text(`${i + 1}. ${m.local_nome}`, margin, y);
    doc.setFont(undefined, 'normal');
    y += 4.5;
    doc.setFontSize(8);
    doc.text(
      `Local: ${m.local_situacao} | CNPJ ${m.local_cnpj} | Mensalidade ${brl(m.local_mensalidade)}`,
      margin,
      y,
    );
    y += 4;
    doc.text(
      `Azoup Web: ${m.azoup_nome} | ${m.azoup_status} | ${m.azoup_plano} | ${brl(m.azoup_valor_centavos / 100)}`,
      margin,
      y,
    );
    y += 4;
    doc.text(`Match: ${match} | CNPJ Web ${m.azoup_cnpj}`, margin, y);
    y += 7;
  }

  if (!matches.length) {
    doc.setFontSize(11);
    doc.text('Nenhum cliente em comum encontrado.', margin, y);
  }

  const outDir = path.join(__dirname, '..', 'tmp');
  fs.mkdirSync(outDir, { recursive: true });
  const out = path.join(
    outDir,
    `cruzamento-azoup-web-sistema-antigo-${new Date().toISOString().slice(0, 10)}.pdf`,
  );
  fs.writeFileSync(out, Buffer.from(doc.output('arraybuffer')));
  console.log('PDF:', out);

  const jsonOut = out.replace(/\.pdf$/, '.json');
  fs.writeFileSync(
    jsonOut,
    JSON.stringify(
      {
        gerado_em: new Date().toISOString(),
        total_azoup: (dash.clientes ?? []).length,
        total_local: (locais ?? []).length,
        total_matches: matches.length,
        matches,
      },
      null,
      2,
    ),
  );
  console.log('JSON:', jsonOut);
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
