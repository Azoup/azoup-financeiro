export function toISODate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function parseISODate(s: string | null): Date | null {
  if (!s) return null;
  const [y, m, d] = s.split('-').map(Number);
  if (!y || !m || !d) return null;
  return new Date(y, m - 1, d);
}

/** `MM/AAAA` → { year, month } (month 1–12) ou null. */
export function parseMesAnoBR(s: string): { year: number; month: number } | null {
  const m = s.trim().match(/^(\d{1,2})\/(\d{4})$/);
  if (!m) return null;
  const month = Number(m[1]);
  const year = Number(m[2]);
  if (month < 1 || month > 12 || year < 1900 || year > 2100) return null;
  return { year, month };
}

export function formatMesAnoBR(year: number, month: number): string {
  return `${String(month).padStart(2, '0')}/${year}`;
}

export function mesAnoAtualBR(): string {
  const d = new Date();
  return formatMesAnoBR(d.getFullYear(), d.getMonth() + 1);
}

const NOMES_MES = [
  'Janeiro',
  'Fevereiro',
  'Março',
  'Abril',
  'Maio',
  'Junho',
  'Julho',
  'Agosto',
  'Setembro',
  'Outubro',
  'Novembro',
  'Dezembro',
];

export function labelMesAnoBR(year: number, month: number): string {
  const nome = NOMES_MES[month - 1] ?? String(month);
  return `${nome}/${year}`;
}

/** Intervalo ISO (inclusive) do 1º ao último dia do mês civil. */
export function isoRangeMesCalendario(year: number, month: number): { de: string; ate: string } {
  const de = `${year}-${String(month).padStart(2, '0')}-01`;
  const ultimoDia = new Date(year, month, 0).getDate();
  const ate = `${year}-${String(month).padStart(2, '0')}-${String(ultimoDia).padStart(2, '0')}`;
  return { de, ate };
}

/** 1º dia do mês civil como ISO `yyyy-MM-dd`. */
export function primeiroDiaDoMes(year: number, month: number): string {
  return `${year}-${String(month).padStart(2, '0')}-01`;
}

export function addMonthsMesAno(
  year: number,
  month: number,
  add: number,
): { year: number; month: number } {
  const d = new Date(year, month - 1 + add, 1);
  return { year: d.getFullYear(), month: d.getMonth() + 1 };
}

export type MesAno = { year: number; month: number };

/** Máximo de meses civis numa geração de mensalidade por período. */
export const MAX_MESES_PERIODO_MENSALIDADE = 24;

/**
 * Meses civis de `de` até `ate`, inclusive.
 * `null` se o intervalo estiver invertido ou passar de `maxMeses`.
 */
export function listarMesesIntervalo(
  de: MesAno,
  ate: MesAno,
  maxMeses: number = MAX_MESES_PERIODO_MENSALIDADE,
): MesAno[] | null {
  if (de.month < 1 || de.month > 12 || ate.month < 1 || ate.month > 12) return null;
  const inicio = de.year * 12 + (de.month - 1);
  const fim = ate.year * 12 + (ate.month - 1);
  if (fim < inicio) return null;
  const quantidade = fim - inicio + 1;
  if (quantidade > maxMeses) return null;
  const meses: MesAno[] = [];
  for (let i = 0; i < quantidade; i += 1) {
    const absoluto = inicio + i;
    meses.push({ year: Math.floor(absoluto / 12), month: (absoluto % 12) + 1 });
  }
  return meses;
}

export function mesAnoFromISO(iso: string | null | undefined): { year: number; month: number } | null {
  if (!iso) return null;
  const [y, m] = String(iso).slice(0, 10).split('-').map(Number);
  if (!y || !m || m < 1 || m > 12) return null;
  return { year: y, month: m };
}

/**
 * Cliente aparece em Gerar mensalidades se não tem data ou se o mês agendado
 * já chegou (comparado pelo 1º dia do mês de referência).
 */
export function clienteProntoParaGerarMensalidade(
  proximaGeracaoMes: string | null | undefined,
  ref: Date = new Date(),
): boolean {
  if (!proximaGeracaoMes) return true;
  const limite = primeiroDiaDoMes(ref.getFullYear(), ref.getMonth() + 1);
  return String(proximaGeracaoMes).slice(0, 10) <= limite;
}

/** Paralisado enquanto hoje (calendário local) <= congelado_ate (inclusive). */
export function clienteEstaCongelado(
  congeladoAte: string | null | undefined,
  ref: Date = new Date(),
): boolean {
  if (!congeladoAte) return false;
  const ate = String(congeladoAte).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ate)) return false;
  return toISODate(ref) <= ate;
}

/** Alias preferido na UI (paralisado = congelado_ate). */
export const clienteEstaParalisado = clienteEstaCongelado;

/** Soma dias a uma data ISO `yyyy-MM-dd` (calendário local). */
export function addDaysToISODate(iso: string, days: number): string {
  const d = parseISODate(iso);
  if (!d) return iso;
  d.setDate(d.getDate() + days);
  return toISODate(d);
}

/** Soma meses a uma data ISO, clampando o dia ao último do mês destino. */
export function addMonthsToISODate(iso: string, months: number): string {
  const d = parseISODate(iso);
  if (!d) return iso;
  const day = d.getDate();
  const target = new Date(d.getFullYear(), d.getMonth() + months, 1);
  const last = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  target.setDate(Math.min(day, last));
  return toISODate(target);
}

export function formatBRDate(d: Date | null): string {
  if (!d) return '';
  return new Intl.DateTimeFormat('pt-BR').format(d);
}

/** `dd/MM/yyyy` completo; retorna `null` se o formato ou o calendário forem inválidos. */
export function parseBRDateDMY(s: string): Date | null {
  const m = s.trim().match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!m) return null;
  const day = Number(m[1]);
  const month = Number(m[2]);
  const year = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const d = new Date(year, month - 1, day);
  if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) return null;
  return d;
}

/** Formata instante ISO (ex.: created_at do Supabase) em pt-BR com data e hora. */
export function formatDateTimeBRFromISO(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(d);
}
