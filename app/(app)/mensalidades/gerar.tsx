import { Card } from '@/components/Card';
import { FalhaEmissaoLista } from '@/components/FalhaEmissaoLista';
import { ExportReportButtons } from '@/components/ExportReportButtons';
import { buildGerarMensalidadeExport } from '@/utils/exportReportBuilders';
import { PrimaryButton } from '@/components/PrimaryButton';
import { useAuth } from '@/context/AuthContext';
import { useEmpresaFiltro } from '@/context/EmpresaFiltroContext';
import { useDebounce } from '@/hooks/useDebounce';
import {
  applyReajusteMensalidadePercentual,
  fetchClientesParaGerarMensalidades,
  type GerarMensalidadeFiltroNfse,
  type GerarMensalidadeFiltrosClientes,
} from '@/services/clientsService';
import {
  criarMensalidadesGeradasLote,
  fetchUltimoVencimentoMensalidadePorCliente,
} from '@/services/mensalidadeGeradaService';
import { sincronizarCarnesMensalidadesFaltantes } from '@/services/boletoParcelaService';
import { fetchCertificadoAtivoEmitente, ensureEmitentes } from '@/services/nfseEmitenteService';
import { fetchCertificadoAtivo } from '@/services/nfeConfigService';
import { fetchSegmentosCliente } from '@/services/segmentoClienteService';
import { colors, radius, spacing } from '@/theme/colors';
import type { FalhaEmissao } from '@/types/mensalidadeGerada';
import type { ClienteListItem, SegmentoClienteRow } from '@/types/models';
import { formatBRL } from '@/utils/currency';
import {
  addMonthsMesAno,
  clienteEstaCongelado,
  formatBRDate,
  formatMesAnoBR,
  isoRangeMesCalendario,
  labelMesAnoBR,
  listarMesesIntervalo,
  mesAnoAtualBR,
  mesAnoFromISO,
  parseISODate,
  parseMesAnoBR,
  primeiroDiaDoMes,
} from '@/utils/date';
import { calcProximoVencimentoMensalidade, labelDiaVencimento } from '@/utils/mensalidadeVencimento';
import {
  calcValoresParcelasAnuais,
  normalizeParcelasAnuais,
  normalizeTipoFaturamento,
} from '@/utils/faturamentoCliente';
import { CONSULTA, useHardwareBackToConsulta } from '@/utils/navigationConsulta';
import { Ionicons } from '@expo/vector-icons';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import Toast from 'react-native-toast-message';
import { EnviarMensalidadeModal } from '@/components/mensalidades/EnviarMensalidadeModal';

const CLIENTES_POR_PAGINA = 10;

/** IDs efetivos: seleção explícita tem prioridade e não depende do filtro atual. */
function targetsFromSelection(rows: ClienteListItem[], selected: Set<string>): string[] {
  if (selected.size > 0) return [...selected];
  return rows.map((r) => r.id);
}

export default function GerarMensalidadeScreen() {
  const { user, loading: authLoading, session } = useAuth();
  const { empresaId, emitenteInicial } = useEmpresaFiltro();
  const router = useRouter();
  useHardwareBackToConsulta(CONSULTA.mensalidades);
  const { cliente: clienteParam } = useLocalSearchParams<{ cliente?: string | string[] }>();
  const clientePre = Array.isArray(clienteParam) ? clienteParam[0] : clienteParam;
  const clientePreAplicado = useRef(false);

  const [search, setSearch] = useState('');
  const debouncedSearch = useDebounce(search, 320);
  const [segmento, setSegmento] = useState<string | 'todos'>('todos');
  const [filtroNfse, setFiltroNfse] = useState<GerarMensalidadeFiltroNfse>('todos');
  const [incluirCancelados, setIncluirCancelados] = useState(false);
  const [mesReajusteStr, setMesReajusteStr] = useState(mesAnoAtualBR);
  const [filtrarPorMesReajuste, setFiltrarPorMesReajuste] = useState(false);
  /** Só clientes cujo mês de próxima geração já chegou (ou sem data). */
  const [somenteProntosParaGerar, setSomenteProntosParaGerar] = useState(true);
  const [ocultarJaGeradasNoMes, setOcultarJaGeradasNoMes] = useState(true);
  const [incluirCongelados, setIncluirCongelados] = useState(false);
  const [proximaGeracaoStr, setProximaGeracaoStr] = useState(() => {
    const n = addMonthsMesAno(new Date().getFullYear(), new Date().getMonth() + 1, 1);
    return formatMesAnoBR(n.year, n.month);
  });
  const [segmentos, setSegmentos] = useState<SegmentoClienteRow[]>([]);
  const [rows, setRows] = useState<ClienteListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [enviarModalOpen, setEnviarModalOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [gerandoFaltantes, setGerandoFaltantes] = useState(false);
  const [falhasTela, setFalhasTela] = useState<FalhaEmissao[]>([]);
  const envioEmAndamento = useRef(false);
  const scrollRef = useRef<ScrollView>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  /** Mantém dados dos clientes selecionados mesmo se saírem do filtro. */
  const [selectedCache, setSelectedCache] = useState<Map<string, ClienteListItem>>(new Map());
  const [percentStr, setPercentStr] = useState('');
  const [competencia, setCompetencia] = useState('');
  const [gerarPeriodo, setGerarPeriodo] = useState(false);
  const [periodoDeStr, setPeriodoDeStr] = useState('');
  const [periodoAteStr, setPeriodoAteStr] = useState('');
  const [ultimosVencimento, setUltimosVencimento] = useState<Map<string, string>>(new Map());
  const [pagina, setPagina] = useState(1);
  const [valoresTemporarios, setValoresTemporarios] = useState<Record<string, number>>({});
  const [editandoValorId, setEditandoValorId] = useState<string | null>(null);
  const [valorEdicao, setValorEdicao] = useState('');

  const mesReajusteRange = useMemo(() => {
    if (!filtrarPorMesReajuste) return null;
    const parsed = parseMesAnoBR(mesReajusteStr);
    if (!parsed) return null;
    return isoRangeMesCalendario(parsed.year, parsed.month);
  }, [filtrarPorMesReajuste, mesReajusteStr]);

  const mesReajusteLabel = useMemo(() => {
    const parsed = parseMesAnoBR(mesReajusteStr);
    return parsed ? labelMesAnoBR(parsed.year, parsed.month) : null;
  }, [mesReajusteStr]);

  const filters: GerarMensalidadeFiltrosClientes = useMemo(
    () => ({
      search: debouncedSearch,
      segmentoCodigo: segmento,
      incluirCancelados,
      nfse: filtroNfse,
      mesReajusteDe: mesReajusteRange?.de ?? null,
      mesReajusteAte: mesReajusteRange?.ate ?? null,
      somenteProntosParaGerar,
      incluirCongelados,
      ocultarJaGeradasNoMes,
    }),
    [
      debouncedSearch,
      segmento,
      incluirCancelados,
      filtroNfse,
      mesReajusteRange,
      somenteProntosParaGerar,
      incluirCongelados,
      ocultarJaGeradasNoMes,
    ],
  );

  const load = useCallback(async () => {
    if (authLoading) return;
    if (!session?.user?.id) {
      setRows([]);
      setFetchError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setFetchError(null);
    try {
      const list = await fetchClientesParaGerarMensalidades(session.user.id, filters);
      setRows(
        empresaId === 'todos' ? list : list.filter((c) => c.emitente_nf_id === empresaId),
      );
    } catch (e) {
      const message = (e as Error).message;
      setFetchError(message);
      Toast.show({ type: 'error', text1: message });
      setRows([]);
    } finally {
      setLoading(false);
    }
  }, [authLoading, session?.user?.id, filters, empresaId]);

  useEffect(() => {
    fetchSegmentosCliente().then(setSegmentos);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!user?.id || !rows.length) {
      setUltimosVencimento(new Map());
      return;
    }
    let alive = true;
    (async () => {
      try {
        const map = await fetchUltimoVencimentoMensalidadePorCliente(
          user.id,
          rows.map((r) => r.id),
        );
        if (alive) setUltimosVencimento(map);
      } catch {
        if (alive) setUltimosVencimento(new Map());
      }
    })();
    return () => {
      alive = false;
    };
  }, [user?.id, rows]);

  const vencimentoPorCliente = useCallback(
    (clienteId: string, diaVencimento: number | null, dataInicio: string | null) =>
      calcProximoVencimentoMensalidade({
        diaVencimento,
        dataInicio,
        ultimoVencimento: ultimosVencimento.get(clienteId) ?? null,
      }),
    [ultimosVencimento],
  );

  const targetIds = useMemo(
    () => targetsFromSelection(rows, selected),
    [rows, selected],
  );

  const clienteUnicoSelecionado = useMemo(() => {
    if (selected.size !== 1) return null;
    const id = [...selected][0];
    return rows.find((r) => r.id === id) ?? selectedCache.get(id) ?? null;
  }, [rows, selected, selectedCache]);

  const periodoDisponivel =
    clienteUnicoSelecionado != null &&
    normalizeTipoFaturamento(clienteUnicoSelecionado.tipo_faturamento) !== 'anual';

  const periodoLigado = gerarPeriodo && periodoDisponivel;

  const mesesDoPeriodo = useMemo(() => {
    if (!periodoLigado) return null;
    const de = parseMesAnoBR(periodoDeStr);
    const ate = parseMesAnoBR(periodoAteStr);
    if (!de || !ate) return null;
    return listarMesesIntervalo(de, ate);
  }, [periodoLigado, periodoDeStr, periodoAteStr]);

  const selecionadosForaDoFiltro = useMemo(() => {
    if (selected.size === 0) return 0;
    const rowSet = new Set(rows.map((r) => r.id));
    let n = 0;
    for (const id of selected) {
      if (!rowSet.has(id)) n += 1;
    }
    return n;
  }, [rows, selected]);

  const clientesSelecionadosResolvidos = useCallback(
    (ids: string[]) => {
      const byId = new Map<string, ClienteListItem>();
      for (const r of rows) byId.set(r.id, r);
      for (const [id, r] of selectedCache) byId.set(id, r);
      return ids.map((id) => byId.get(id)).filter((r): r is ClienteListItem => Boolean(r));
    },
    [rows, selectedCache],
  );

  const totalPaginas = Math.max(1, Math.ceil(rows.length / CLIENTES_POR_PAGINA));
  const rowsPagina = useMemo(() => {
    const inicio = (pagina - 1) * CLIENTES_POR_PAGINA;
    return rows.slice(inicio, inicio + CLIENTES_POR_PAGINA);
  }, [pagina, rows]);
  const totalMensalidadesSelecionadas = useMemo(() => {
    const ids = selected.size > 0 ? [...selected] : targetIds;
    const resolvidos = (() => {
      const byId = new Map<string, ClienteListItem>();
      for (const r of rows) byId.set(r.id, r);
      for (const [id, r] of selectedCache) byId.set(id, r);
      return ids.map((id) => byId.get(id)).filter((r): r is ClienteListItem => Boolean(r));
    })();
    if (periodoLigado && clienteUnicoSelecionado) {
      const base =
        (valoresTemporarios[clienteUnicoSelecionado.id] ??
          Number(clienteUnicoSelecionado.valor_mensalidade)) ||
        0;
      return base * (mesesDoPeriodo?.length ?? 0);
    }
    return resolvidos.reduce((total, row) => {
      const base = (valoresTemporarios[row.id] ?? Number(row.valor_mensalidade)) || 0;
      if (normalizeTipoFaturamento(row.tipo_faturamento) === 'anual') {
        const n = normalizeParcelasAnuais(row.parcelas_anuais) ?? 12;
        const { totalAnual } = calcValoresParcelasAnuais(base, n);
        return total + totalAnual;
      }
      return total + base;
    }, 0);
  }, [
    rows,
    selected,
    selectedCache,
    targetIds,
    valoresTemporarios,
    periodoLigado,
    clienteUnicoSelecionado,
    mesesDoPeriodo,
  ]);

  const qtdCobrancasPrevistas = useMemo(() => {
    if (periodoLigado) return mesesDoPeriodo?.length ?? 0;
    const ids = selected.size > 0 ? [...selected] : targetIds;
    const byId = new Map<string, ClienteListItem>();
    for (const r of rows) byId.set(r.id, r);
    for (const [id, r] of selectedCache) byId.set(id, r);
    return ids.reduce((acc, id) => {
      const row = byId.get(id);
      if (!row) return acc;
      if (normalizeTipoFaturamento(row.tipo_faturamento) === 'anual') {
        return acc + (normalizeParcelasAnuais(row.parcelas_anuais) ?? 12);
      }
      return acc + 1;
    }, 0);
  }, [rows, selected, selectedCache, targetIds, periodoLigado, mesesDoPeriodo]);

  useEffect(() => {
    if (!periodoDisponivel) setGerarPeriodo(false);
  }, [periodoDisponivel]);

  useEffect(() => {
    setPagina(1);
  }, [filters]);

  useEffect(() => {
    setPagina((atual) => Math.min(atual, totalPaginas));
  }, [totalPaginas]);

  // Pré-seleção via query ?cliente= só uma vez — não limpa ao mudar filtro.
  useEffect(() => {
    if (!clientePre || clientePreAplicado.current) return;
    const row = rows.find((r) => r.id === clientePre);
    if (!row) return;
    clientePreAplicado.current = true;
    setSelected(new Set([String(clientePre)]));
    setSelectedCache(new Map([[row.id, row]]));
  }, [clientePre, rows]);

  // Atualiza cache se o cliente selecionado voltar na lista com dados novos.
  useEffect(() => {
    if (selected.size === 0) return;
    setSelectedCache((prev) => {
      let changed = false;
      const next = new Map(prev);
      for (const r of rows) {
        if (selected.has(r.id) && next.get(r.id) !== r) {
          next.set(r.id, r);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [rows, selected]);

  const allSelected = rows.length > 0 && rows.every((r) => selected.has(r.id));
  const toggleRow = (row: ClienteListItem) => {
    setSelected((prev) => {
      const n = new Set(prev);
      if (n.has(row.id)) n.delete(row.id);
      else n.add(row.id);
      return n;
    });
    setSelectedCache((prev) => {
      const n = new Map(prev);
      if (n.has(row.id)) n.delete(row.id);
      else n.set(row.id, row);
      return n;
    });
  };
  const toggleTodos = () => {
    if (allSelected) {
      // Remove só os da lista filtrada; mantém seleção fora do filtro.
      setSelected((prev) => {
        const n = new Set(prev);
        for (const r of rows) n.delete(r.id);
        return n;
      });
      setSelectedCache((prev) => {
        const n = new Map(prev);
        for (const r of rows) n.delete(r.id);
        return n;
      });
    } else {
      setSelected((prev) => {
        const n = new Set(prev);
        for (const r of rows) n.add(r.id);
        return n;
      });
      setSelectedCache((prev) => {
        const n = new Map(prev);
        for (const r of rows) n.set(r.id, r);
        return n;
      });
    }
  };

  const selecionarTodosLista = () => {
    setSelected(new Set(rows.map((r) => r.id)));
    setSelectedCache(new Map(rows.map((r) => [r.id, r])));
  };

  const idsReajusteDaLista = () => {
    const naLista = new Set(rows.map((r) => r.id));
    if (selected.size === 0) return [...naLista];
    return [...selected].filter((id) => naLista.has(id));
  };

  const limparSelecao = () => {
    setSelected(new Set());
    setSelectedCache(new Map());
  };

  const abrirEdicaoValor = (row: ClienteListItem) => {
    const atual = (valoresTemporarios[row.id] ?? Number(row.valor_mensalidade)) || 0;
    setEditandoValorId(row.id);
    setValorEdicao(atual.toFixed(2).replace('.', ','));
  };

  const salvarValorTemporario = (clienteId: string) => {
    const valor = Number(valorEdicao.trim().replace(/\./g, '').replace(',', '.'));
    if (!Number.isFinite(valor) || valor <= 0) {
      Toast.show({ type: 'error', text1: 'Informe um valor de mensalidade válido.' });
      return;
    }
    setValoresTemporarios((atuais) => ({ ...atuais, [clienteId]: valor }));
    setEditandoValorId(null);
    setValorEdicao('');
  };

  const onAdicionarReajuste = async () => {
    if (!user?.id) return;
    if (!filtrarPorMesReajuste || !mesReajusteRange) {
      Toast.show({
        type: 'error',
        text1: 'Ative o filtro do mês de reajuste.',
        text2: 'O percentual só altera quem aparece nessa lista.',
      });
      return;
    }
    const pct = parseFloat(percentStr.replace(',', '.'));
    const ids = idsReajusteDaLista();
    if (!ids.length) {
      Toast.show({
        type: 'error',
        text1: 'Nenhum cliente desta lista de reajuste está selecionado.',
      });
      return;
    }
    if (!Number.isFinite(pct) || pct === 0) {
      Toast.show({ type: 'error', text1: 'Informe um percentual de reajuste válido (ex.: 5 para +5%).' });
      return;
    }
    const fora = selected.size > 0 ? selecionadosForaDoFiltro : 0;
    setBusy(true);
    try {
      const resultado = await applyReajusteMensalidadePercentual(user.id, ids, pct, mesReajusteRange);
      Toast.show({
        type: 'success',
        text1: `Reajuste aplicado a ${resultado.aplicados} cliente(s) da lista.`,
        text2:
          fora > 0
            ? `${fora} selecionado(s) fora da lista não foram alterados.`
            : undefined,
      });
      setPercentStr('');
      await load();
    } catch (e) {
      Toast.show({ type: 'error', text1: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const gerarBoletosQueFaltaram = async () => {
    if (!user?.id || gerandoFaltantes || busy || envioEmAndamento.current) return;
    setGerandoFaltantes(true);
    try {
      const r = await sincronizarCarnesMensalidadesFaltantes(user.id);
      if (!r.gerados) {
        Toast.show({
          type: 'info',
          text1: 'Não há mensalidade recente sem boleto.',
          text2: 'Só entra mensalidade dos últimos 15 dias que ainda não tem carnê.',
        });
        return;
      }
      if (r.falhas.length) {
        Toast.show({
          type: 'error',
          text1: 'Alguns boletos não saíram',
          text2: r.falhas[0]?.erro,
          visibilityTime: 12000,
        });
        return;
      }
      Toast.show({
        type: 'success',
        text1: `${r.gerados} boleto(s) gerado(s).`,
        text2: 'A mensalidade e a nota que já existiam não foram geradas de novo.',
      });
      setFalhasTela([]);
    } catch (e) {
      Toast.show({
        type: 'error',
        text1: 'Boleto não gerado',
        text2: (e as Error).message,
        visibilityTime: 12000,
      });
    } finally {
      setGerandoFaltantes(false);
    }
  };

  const executarEnvio = async (
    gerarNotaFiscal: boolean,
    opts?: {
      emitenteId?: string;
      banco?: 'sicoob' | 'c6';
      discriminacao?: string;
      usarEmitenteDoCliente?: boolean;
      /** true = mensalidade em A receber, sem registro no banco e sem NFS-e. */
      somenteAReceber?: boolean;
    },
  ) => {
    if (!user?.id) return;
    if (envioEmAndamento.current || busy) {
      Toast.show({
        type: 'info',
        text1: 'Geração já em andamento',
        text2: 'Aguarde terminar para evitar boletos duplicados no banco.',
      });
      return;
    }
    const ids = targetIds;
    if (!ids.length) {
      Toast.show({ type: 'error', text1: 'Não há clientes na lista para gerar mensalidade.' });
      return;
    }

    const proxParsed = parseMesAnoBR(proximaGeracaoStr);
    if (!proxParsed) {
      Toast.show({
        type: 'error',
        text1: 'Informe a próxima geração (MM/AAAA)',
        text2: 'Ex.: 07/2027 — quando o cliente volta a aparecer nesta tela.',
      });
      return;
    }
    const proximaGeracaoMes = primeiroDiaDoMes(proxParsed.year, proxParsed.month);

    const emitenteId = opts?.emitenteId;
    const discriminacao = opts?.discriminacao;
    const banco = opts?.banco;
    const usarEmitenteDoCliente = opts?.usarEmitenteDoCliente !== false;
    const somenteAReceber = opts?.somenteAReceber === true;
    const emitirNota = gerarNotaFiscal && !somenteAReceber;

    const clientesSelecionados = clientesSelecionadosResolvidos(ids);
    if (emitirNota) {
      const semNf = clientesSelecionados.filter((r) => !r.emite_nf);
      if (semNf.length === clientesSelecionados.length) {
        Toast.show({
          type: 'error',
          text1: 'Nenhum cliente selecionado emite NFS-e',
          text2: `Marque "Com NF" no cadastro: ${semNf.map((c) => c.nome_cliente).join(', ')}`,
          visibilityTime: 10000,
        });
        return;
      }
      try {
        if (!usarEmitenteDoCliente) {
          const emitentes = await ensureEmitentes(user.id);
          const eid = emitenteId || emitentes.find((e) => e.padrao)?.id || emitentes[0]?.id;
          const cert = eid
            ? await fetchCertificadoAtivoEmitente(user.id, eid)
            : await fetchCertificadoAtivo(user.id);
          if (!cert) {
            Toast.show({
              type: 'error',
              text1: 'Certificado A1 não cadastrado',
              text2: 'Vá em Configurações › NFS-e e envie o certificado do CNPJ escolhido.',
              visibilityTime: 10000,
            });
            return;
          }
        } else {
          const cert = await fetchCertificadoAtivo(user.id);
          if (!cert) {
            Toast.show({
              type: 'error',
              text1: 'Certificado A1 não cadastrado',
              text2: 'Cadastre o certificado A1 de cada CNPJ em Configurações › NFS-e.',
              visibilityTime: 10000,
            });
            return;
          }
        }
      } catch (e) {
        Toast.show({ type: 'error', text1: (e as Error).message, visibilityTime: 9000 });
        return;
      }
      if (semNf.length > 0) {
        Toast.show({
          type: 'info',
          text1: `${semNf.length} cliente(s) sem NF no cadastro`,
          text2: 'Serão ignorados na NFS-e; a mensalidade será gerada normalmente.',
          visibilityTime: 8000,
        });
      }
    }

    setBusy(true);
    envioEmAndamento.current = true;
    setEnviarModalOpen(false);
    try {
      const pctRaw = percentStr.trim().replace(',', '.');
      if (pctRaw && filtrarPorMesReajuste && mesReajusteRange) {
        const pct = parseFloat(pctRaw);
        if (!Number.isFinite(pct) || pct === 0) {
          Toast.show({ type: 'error', text1: 'Percentual de reajuste inválido.' });
          setBusy(false);
          envioEmAndamento.current = false;
          return;
        }
        const naLista = new Set(rows.map((r) => r.id));
        const idsReajuste = ids.filter((id) => naLista.has(id));
        if (idsReajuste.length) {
          await applyReajusteMensalidadePercentual(user.id, idsReajuste, pct, mesReajusteRange);
          setPercentStr('');
          await load();
        }
      } else if (pctRaw) {
        Toast.show({
          type: 'info',
          text1: 'Percentual não aplicado',
          text2: 'O reajuste só altera quem está na lista do mês filtrado.',
          visibilityTime: 8000,
        });
      }
      const dePeriodo = periodoLigado ? parseMesAnoBR(periodoDeStr) : null;
      const atePeriodo = periodoLigado ? parseMesAnoBR(periodoAteStr) : null;
      const { criados, ignorados, semVencimento, duplicados, avisoBoleto, avisoEmail, nf, falhas } =
        await criarMensalidadesGeradasLote({
        userId: user.id,
        clienteIds: ids,
        valoresPorCliente: valoresTemporarios,
        dataVencimentoOverride: null,
        competencia: periodoLigado ? null : competencia.trim() || null,
        gerarNotaFiscal: emitirNota,
        gerarBoleto: !somenteAReceber,
        emitenteId: emitenteId || null,
        banco: banco || null,
        usarEmitenteDoCliente,
        descricaoServico: discriminacao?.trim() || null,
        proximaGeracaoMes,
        periodo:
          periodoLigado && dePeriodo && atePeriodo ? { de: dePeriodo, ate: atePeriodo } : null,
      });
      const extras: string[] = [];
      if (ignorados > 0) extras.push(`${ignorados} sem valor de mensalidade`);
      if (semVencimento > 0) extras.push(`${semVencimento} sem dia de vencimento no cadastro`);
      if (duplicados > 0) {
        extras.push(
          periodoLigado
            ? `${duplicados} já tinham cobrança neste mês (não duplicado)`
            : `${duplicados} já tinham cobrança neste vencimento (não duplicado)`,
        );
      }
      if (emitirNota && nf) {
        extras.push(`${nf.emitidas} NFS-e autorizada(s)`);
        if (nf.emails_enviados > 0) {
          extras.push(
            nf.emails_enviados === 1
              ? 'DANFE enviada por e-mail'
              : `${nf.emails_enviados} DANFEs enviadas por e-mail`,
          );
        }
        if (nf.rejeitadas > 0) extras.push(`${nf.rejeitadas} NF rejeitada(s) — veja em Notas fiscais`);
        if (nf.ignoradas > 0) extras.push(`${nf.ignoradas} sem NF no cadastro`);
      }
      if (avisoBoleto) {
        Toast.show({
          type: 'info',
          text1: 'Boleto bancário pendente',
          text2: avisoBoleto,
          visibilityTime: 9000,
        });
      }
      if (avisoEmail) {
        Toast.show({
          type: 'info',
          text1: 'E-mail do boleto',
          text2: avisoEmail,
          visibilityTime: 8000,
        });
      }
      if (!somenteAReceber) {
        await sincronizarCarnesMensalidadesFaltantes(user.id).catch(() => undefined);
      }

      const nfFalhou = emitirNota && nf && nf.emitidas === 0;
      const nfDetalhe =
        nf?.erros?.[0] ??
        (nf && nf.ignoradas > 0
          ? 'Cliente marcado como Sem NF no cadastro — edite o cliente e marque Com NF.'
          : null) ??
        (nf && nf.rejeitadas > 0
          ? 'Abra Notas fiscais para ver o motivo da rejeição.'
          : null);

      Toast.show({
        type: falhas.length || nfFalhou ? 'error' : 'success',
        text1: `${criados} mensalidade(s) gerada(s).${extras.length ? ` ${extras.join('; ')}.` : ''}`,
        text2: falhas.length
          ? 'A lista do que não gerou ficou nesta tela.'
          : nfFalhou
            ? (nf?.erros?.slice(0, 2).join(' · ') ||
                nfDetalhe ||
                'Nenhuma NFS-e foi autorizada. Verifique certificado e configurações.')
            : emitirNota
              ? 'Veja as notas em Notas fiscais.'
              : somenteAReceber
                ? 'Entrou em A receber, sem boleto e sem nota.'
                : 'Confira em A receber.',
        visibilityTime: falhas.length || nfFalhou ? 12000 : 5000,
      });
      setEnviarModalOpen(false);
      if (falhas.length) {
        setFalhasTela(falhas);
        requestAnimationFrame(() => scrollRef.current?.scrollTo({ y: 0, animated: true }));
      } else {
        setFalhasTela([]);
        router.replace(emitirNota ? '/(app)/notas-fiscais' : '/(app)/contas-receber');
      }
    } catch (e) {
      Toast.show({ type: 'error', text1: (e as Error).message });
    } finally {
      setBusy(false);
      envioEmAndamento.current = false;
    }
  };

  const sugerirProximaGeracao = () => {
    if (periodoLigado) {
      const ate = parseMesAnoBR(periodoAteStr);
      if (ate) {
        const prox = addMonthsMesAno(ate.year, ate.month, 1);
        setProximaGeracaoStr(formatMesAnoBR(prox.year, prox.month));
        return;
      }
    }
    const ids = selected.size > 0 ? [...selected] : targetIds;
    const byId = new Map<string, ClienteListItem>();
    for (const r of rows) byId.set(r.id, r);
    for (const [id, r] of selectedCache) byId.set(id, r);
    const tipos = ids
      .map((id) => byId.get(id))
      .filter((r): r is ClienteListItem => Boolean(r))
      .map((r) => normalizeTipoFaturamento(r.tipo_faturamento));
    const soAnual = tipos.length > 0 && tipos.every((t) => t === 'anual');
    const agora = new Date();
    const sug = addMonthsMesAno(agora.getFullYear(), agora.getMonth() + 1, soAnual ? 12 : 1);
    setProximaGeracaoStr(formatMesAnoBR(sug.year, sug.month));
  };

  const prontoParaGerar = () => {
    if (!targetIds.length) {
      Toast.show({ type: 'error', text1: 'Não há clientes na lista para gerar mensalidade.' });
      return false;
    }
    if (!parseMesAnoBR(proximaGeracaoStr)) {
      Toast.show({
        type: 'error',
        text1: 'Informe a próxima geração (MM/AAAA)',
        text2: 'Ex.: 07/2027 — quando o cliente volta a aparecer nesta tela.',
      });
      return false;
    }
    if (periodoLigado) {
      const de = parseMesAnoBR(periodoDeStr);
      const ate = parseMesAnoBR(periodoAteStr);
      if (!de || !ate || !listarMesesIntervalo(de, ate)) {
        Toast.show({
          type: 'error',
          text1: 'Informe o período (MM/AAAA)',
          text2: 'Do mês inicial ao final, no máximo 24 meses. Ex.: 03/2027 a 12/2027.',
        });
        return false;
      }
    }
    return true;
  };

  const mascararMesAno = (t: string) => t.replace(/[^\d/]/g, '').slice(0, 7);

  const aoMudarPeriodoAte = (t: string) => {
    const valor = mascararMesAno(t);
    setPeriodoAteStr(valor);
    const parsed = parseMesAnoBR(valor);
    if (!parsed) return;
    const prox = addMonthsMesAno(parsed.year, parsed.month, 1);
    setProximaGeracaoStr(formatMesAnoBR(prox.year, prox.month));
  };

  const aoLigarPeriodo = (ligado: boolean) => {
    setGerarPeriodo(ligado);
    if (!ligado || !clienteUnicoSelecionado || periodoDeStr.trim()) return;
    const prox = vencimentoPorCliente(
      clienteUnicoSelecionado.id,
      clienteUnicoSelecionado.dia_vencimento ?? null,
      clienteUnicoSelecionado.data_inicio ?? null,
    );
    if (!prox) return;
    setPeriodoDeStr(formatMesAnoBR(prox.getFullYear(), prox.getMonth() + 1));
  };

  const onAbrirEnviar = () => {
    if (!prontoParaGerar()) return;
    setEnviarModalOpen(true);
  };

  return (
    <View style={styles.root}>
      <ScrollView
        ref={scrollRef}
        contentContainerStyle={styles.scroll}
        keyboardShouldPersistTaps="always"
      >
        <ExportReportButtons
          compact
          disabled={loading}
          getReport={() =>
            buildGerarMensalidadeExport(rows, {
              competencia: competencia.trim(),
              vencimento: 'Automático (dia do cadastro)',
              segmento: segmento === 'todos' ? 'Todos' : segmento,
              incluirCancelados,
              mesReajuste:
                filtrarPorMesReajuste && mesReajusteLabel
                  ? mesReajusteLabel
                  : 'Sem filtro por mês',
            })
          }
        />
        <FalhaEmissaoLista falhas={falhasTela} onFechar={() => setFalhasTela([])} />
        <Pressable
          disabled={gerandoFaltantes || busy}
          onPress={() => void gerarBoletosQueFaltaram()}
          style={styles.falhaAcoes}
        >
          <Text style={styles.falhaLink}>
            {gerandoFaltantes
              ? 'Gerando boletos que faltaram…'
              : 'Gerar boletos que faltaram (sem nova mensalidade)'}
          </Text>
        </Pressable>
        {falhasTela.length > 0 ? (
          <View style={styles.falhaAcoes}>
            <Pressable onPress={() => router.push('/(app)/mensalidades')}>
              <Text style={styles.falhaLink}>Abrir histórico</Text>
            </Pressable>
            <Pressable onPress={() => router.push('/(app)/notas-fiscais')}>
              <Text style={styles.falhaLink}>Abrir notas fiscais</Text>
            </Pressable>
          </View>
        ) : null}
        <Text style={styles.lead}>
          Filtre por mês de reajuste, selecione os clientes, aplique o percentual e gere as mensalidades.
        </Text>

        <Card style={styles.card} padded={false}>
          <Text style={styles.h}>Reajuste do mês</Text>
          <Text style={styles.hint}>
            O percentual só altera quem está nesta lista do mês. Cliente de fora, mesmo selecionado antes, não muda.
          </Text>
          <View style={styles.switchRow}>
            <Text style={styles.label}>Filtrar por mês de reajuste</Text>
            <View style={styles.switchScale}>
              <Switch value={filtrarPorMesReajuste} onValueChange={setFiltrarPorMesReajuste} />
            </View>
          </View>
          <Text style={styles.label}>Mês do reajuste</Text>
          <TextInput
            style={styles.input}
            value={mesReajusteStr}
            onChangeText={(t) => setMesReajusteStr(t.replace(/[^\d/]/g, '').slice(0, 7))}
            placeholder="MM/AAAA (ex.: 06/2026)"
            placeholderTextColor={colors.gray400}
            keyboardType="number-pad"
            editable={filtrarPorMesReajuste}
          />
          {filtrarPorMesReajuste && !parseMesAnoBR(mesReajusteStr) ? (
            <Text style={styles.warnTxt}>Informe o mês no formato MM/AAAA.</Text>
          ) : null}
          {filtrarPorMesReajuste && mesReajusteLabel ? (
            <Text style={styles.mesResumo}>
              {loading ? 'Carregando…' : `${rows.length} cliente(s) com reajuste em ${mesReajusteLabel}`}
            </Text>
          ) : null}
          <Pressable
            onPress={() => {
              setMesReajusteStr(mesAnoAtualBR());
              setFiltrarPorMesReajuste(true);
            }}
            style={styles.linkBtnInline}
          >
            <Text style={styles.linkTxt}>Usar mês atual</Text>
          </Pressable>
          <Text style={styles.label}>Percentual de reajuste (%)</Text>
          <TextInput
            style={styles.input}
            value={percentStr}
            onChangeText={(t) => setPercentStr(t.replace(/[^\d.,-]/g, ''))}
            placeholder="Ex.: 5 para +5%"
            placeholderTextColor={colors.gray400}
            keyboardType="decimal-pad"
          />
          <View style={styles.reajusteBtnRow}>
            <PrimaryButton
              title="Selec. todos"
              variant="secondary"
              size="compact"
              onPress={selecionarTodosLista}
              disabled={!rows.length || loading}
              style={styles.reajusteBtnFlex}
            />
            <PrimaryButton
              title="Aplicar reajuste"
              size="compact"
              loading={busy}
              onPress={onAdicionarReajuste}
              disabled={!filtrarPorMesReajuste || !rows.length}
              style={styles.reajusteBtnFlex}
            />
          </View>
        </Card>

        <Card style={styles.card} padded={false}>
          <Text style={styles.h}>Filtros</Text>
          <View style={styles.searchRow}>
            <Ionicons name="search" size={15} color={colors.gray400} />
            <TextInput
              style={styles.searchIn}
              placeholder="Nome, empresa ou documento"
              placeholderTextColor={colors.gray400}
              value={search}
              onChangeText={setSearch}
            />
          </View>
          <Text style={styles.label}>Segmento</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.chips}>
            <Pressable
              style={[styles.chip, segmento === 'todos' && styles.chipOn]}
              onPress={() => setSegmento('todos')}
            >
              <Text style={[styles.chipTxt, segmento === 'todos' && styles.chipTxtOn]}>Todos</Text>
            </Pressable>
            {segmentos.map((s) => {
              const on = segmento === s.codigo;
              return (
                <Pressable
                  key={s.codigo}
                  style={[styles.chip, on && styles.chipOn]}
                  onPress={() => setSegmento(s.codigo)}
                >
                  <Text style={[styles.chipTxt, on && styles.chipTxtOn]} numberOfLines={1}>
                    {s.nome}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
          <Text style={styles.label}>NFS-e</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.chips}>
            {(
              [
                { value: 'todos', label: 'Todos' },
                { value: 'com', label: 'Com NFS-e' },
                { value: 'sem', label: 'Sem NFS-e' },
              ] as const
            ).map((opt) => {
              const on = filtroNfse === opt.value;
              return (
                <Pressable
                  key={opt.value}
                  style={[styles.chip, on && styles.chipOn]}
                  onPress={() => setFiltroNfse(opt.value)}
                >
                  <Text style={[styles.chipTxt, on && styles.chipTxtOn]}>{opt.label}</Text>
                </Pressable>
              );
            })}
          </ScrollView>
          <View style={styles.switchRow}>
            <Text style={styles.label}>Incluir cancelados</Text>
            <View style={styles.switchScale}>
              <Switch value={incluirCancelados} onValueChange={setIncluirCancelados} />
            </View>
          </View>
          <View style={styles.switchRow}>
            <Text style={[styles.label, { flex: 1 }]}>
              Só quem está na data de gerar
            </Text>
            <View style={styles.switchScale}>
              <Switch value={somenteProntosParaGerar} onValueChange={setSomenteProntosParaGerar} />
            </View>
          </View>
          <Text style={styles.hint}>
            Com o filtro ligado, clientes com próxima geração no futuro ficam ocultos até o mês
            chegar. Desligue para antecipar.
          </Text>
          <View style={styles.switchRow}>
            <Text style={[styles.label, { flex: 1 }]}>
              Ocultar quem já tem mensalidade neste mês
            </Text>
            <View style={styles.switchScale}>
              <Switch
                value={ocultarJaGeradasNoMes}
                onValueChange={setOcultarJaGeradasNoMes}
              />
            </View>
          </View>
          <Text style={styles.hint}>
            Quem já tem cobrança gerada no mês atual sai da lista. Desligue para ver esses clientes.
          </Text>
          <View style={styles.switchRow}>
            <Text style={[styles.label, { flex: 1 }]}>Incluir paralisados</Text>
            <View style={styles.switchScale}>
              <Switch value={incluirCongelados} onValueChange={setIncluirCongelados} />
            </View>
          </View>
          <Text style={styles.hint}>
            Paralisados (cadastro › Paralisado até) ficam fora da lista até a data passar.
          </Text>
          <View style={styles.switchRow}>
            <Text style={[styles.label, { flex: 1 }]}>Gerar vários meses</Text>
            <View style={styles.switchScale}>
              <Switch
                value={gerarPeriodo}
                onValueChange={aoLigarPeriodo}
                disabled={!periodoDisponivel}
              />
            </View>
          </View>
          {periodoDisponivel ? (
            <Text style={styles.hint}>
              Liga para este cliente, do mês inicial ao final. Cada mês usa o dia de vencimento do
              cadastro.
            </Text>
          ) : clienteUnicoSelecionado &&
            normalizeTipoFaturamento(clienteUnicoSelecionado.tipo_faturamento) === 'anual' ? (
            <Text style={styles.hint}>
              Período é só para faturamento mensal. Este cliente gera as parcelas anuais.
            </Text>
          ) : (
            <Text style={styles.hint}>
              Marque um único cliente mensal na lista. Aí este interruptor libera o período.
            </Text>
          )}
          {periodoLigado ? (
            <>
              <Text style={styles.label}>De (MM/AAAA)</Text>
              <TextInput
                style={styles.input}
                value={periodoDeStr}
                onChangeText={(t) => setPeriodoDeStr(mascararMesAno(t))}
                placeholder="03/2027"
                placeholderTextColor={colors.gray400}
                keyboardType="number-pad"
              />
              <Text style={styles.label}>Até (MM/AAAA)</Text>
              <TextInput
                style={styles.input}
                value={periodoAteStr}
                onChangeText={aoMudarPeriodoAte}
                placeholder="12/2027"
                placeholderTextColor={colors.gray400}
                keyboardType="number-pad"
              />
              {periodoDeStr.trim() && periodoAteStr.trim() && !mesesDoPeriodo ? (
                <Text style={styles.warnTxt}>
                  Use MM/AAAA, do mês inicial ao final, no máximo 24 meses.
                </Text>
              ) : null}
              {mesesDoPeriodo ? (
                <Text style={styles.mesResumo}>
                  {mesesDoPeriodo.length}{' '}
                  {mesesDoPeriodo.length === 1 ? 'mês' : 'meses'}:{' '}
                  {formatMesAnoBR(mesesDoPeriodo[0].year, mesesDoPeriodo[0].month)} a{' '}
                  {formatMesAnoBR(
                    mesesDoPeriodo[mesesDoPeriodo.length - 1].year,
                    mesesDoPeriodo[mesesDoPeriodo.length - 1].month,
                  )}
                </Text>
              ) : null}
            </>
          ) : null}
          {filtrarPorMesReajuste ? (
            <Pressable
              onPress={() => setFiltrarPorMesReajuste(false)}
              style={styles.clearDate}
            >
              <Text style={styles.clearDateTxt}>Mostrar todos os clientes (sem filtro de mês)</Text>
            </Pressable>
          ) : null}
        </Card>

        <View style={styles.listHead}>
          <View style={{ flex: 1 }}>
            <Text style={styles.h}>Clientes ({rows.length})</Text>
            {selected.size > 0 ? (
              <Text style={styles.selHint}>
                {selected.size} selecionado(s)
                {selecionadosForaDoFiltro > 0
                  ? ` · ${selecionadosForaDoFiltro} fora do filtro atual`
                  : ''}
              </Text>
            ) : null}
          </View>
          <View style={styles.listHeadActions}>
            {selected.size > 0 ? (
              <Pressable onPress={limparSelecao} style={styles.linkBtn}>
                <Text style={styles.linkTxt}>Limpar seleção</Text>
              </Pressable>
            ) : null}
            <Pressable onPress={toggleTodos} style={styles.linkBtn}>
              <Text style={styles.linkTxt}>
                {allSelected ? 'Desmarcar lista' : 'Selecionar todos'}
              </Text>
            </Pressable>
          </View>
        </View>

        {fetchError ? <Text style={styles.fetchError}>{fetchError}</Text> : null}

        {!loading && rows.length === 0 && filtrarPorMesReajuste ? (
          <Pressable
            style={styles.emptyAction}
            onPress={() => setFiltrarPorMesReajuste(false)}
          >
            <Text style={styles.emptyActionTxt}>
              Nenhum cliente com reajuste em {mesReajusteLabel ?? mesReajusteStr}. Toque aqui para listar
              todos os clientes.
            </Text>
          </Pressable>
        ) : null}

        {loading ? (
          <ActivityIndicator color={colors.orange} style={{ marginVertical: spacing.lg }} />
        ) : rows.length === 0 ? (
          <Text style={styles.empty}>
            {filtrarPorMesReajuste
              ? 'Nenhum cliente com reajuste neste mês. Desative o filtro por mês ou altere MM/AAAA.'
              : ocultarJaGeradasNoMes
                ? 'Nenhum cliente sem mensalidade neste mês. Desligue “Ocultar quem já tem mensalidade neste mês” para ver quem já foi gerado.'
                : somenteProntosParaGerar
                  ? 'Nenhum cliente na data de gerar. Desligue “Só quem está na data de gerar” para ver todos, ou aguarde o mês agendado.'
                  : 'Nenhum cliente com os filtros atuais.'}
          </Text>
        ) : (
          rowsPagina.map((r) => {
            const seg = r.segmento_cliente?.nome ?? r.segmento_cliente_codigo ?? '—';
            const on = selected.has(r.id);
            const valorTemporario = valoresTemporarios[r.id];
            const valorExibido = (valorTemporario ?? Number(r.valor_mensalidade)) || 0;
            const proxVenc = vencimentoPorCliente(
              r.id,
              r.dia_vencimento ?? null,
              r.data_inicio ?? null,
            );
            const proxLabel = proxVenc
              ? formatBRDate(proxVenc)
              : r.dia_vencimento != null || r.data_inicio
                ? '—'
                : 'Cadastre dia de vencimento';
            return (
              <Pressable key={r.id} style={[styles.rowCard, on && styles.rowCardOn]} onPress={() => toggleRow(r)}>
                <View style={styles.check}>
                  <Ionicons
                    name={on ? 'checkbox' : 'square-outline'}
                    size={20}
                    color={on ? colors.orange : colors.gray400}
                  />
                </View>
                <View style={styles.rowBody}>
                  <Text style={styles.nome} numberOfLines={2}>{r.nome_cliente}</Text>
                  {r.nome_empresa ? <Text style={styles.emp} numberOfLines={1}>{r.nome_empresa}</Text> : null}
                  <Text style={styles.meta} numberOfLines={1}>Seg. {seg}</Text>
                  <Text style={styles.metaReaj} numberOfLines={2}>
                    Reaj. {r.data_reajuste ? formatBRDate(parseISODate(r.data_reajuste)) || r.data_reajuste : '—'}
                    {' · '}Venc. {labelDiaVencimento(r.dia_vencimento)}
                  </Text>
                  <Text style={styles.metaProx} numberOfLines={1}>Próx. venc. {proxLabel}</Text>
                  {(() => {
                    const pg = mesAnoFromISO(r.proxima_geracao_mes);
                    return (
                      <Text style={styles.metaProx} numberOfLines={1}>
                        Próx. geração{' '}
                        {pg ? labelMesAnoBR(pg.year, pg.month) : '— (sempre na lista)'}
                      </Text>
                    );
                  })()}
                  {normalizeTipoFaturamento(r.tipo_faturamento) === 'anual' ? (
                    <Text style={styles.metaAnual} numberOfLines={1}>
                      Anual · {normalizeParcelasAnuais(r.parcelas_anuais) ?? 12} parcelas
                      {valorExibido > 0
                        ? ` · ${formatBRL(
                            calcValoresParcelasAnuais(
                              valorExibido,
                              normalizeParcelasAnuais(r.parcelas_anuais) ?? 12,
                            ).valores[0] ?? 0,
                          )}/parc.`
                        : ''}
                    </Text>
                  ) : (
                    <Text style={styles.metaMensal} numberOfLines={1}>
                      Faturamento mensal
                    </Text>
                  )}
                  <Text style={[styles.metaNf, !r.emite_nf && styles.metaNfOff]} numberOfLines={1}>
                    {r.emite_nf ? 'Com NFS-e' : 'Sem NFS-e'}
                  </Text>
                  {r.cancelado ? <Text style={styles.cancel}>Cancelado</Text> : null}
                  {clienteEstaCongelado(r.congelado_ate) ? (
                    <Text style={styles.cancel}>
                      Paralisado até{' '}
                      {formatBRDate(parseISODate(r.congelado_ate)) || r.congelado_ate}
                    </Text>
                  ) : r.congelado_ate ? (
                    <Text style={styles.meta} numberOfLines={1}>
                      Paralisação até {formatBRDate(parseISODate(r.congelado_ate)) || r.congelado_ate}{' '}
                      (já liberado)
                    </Text>
                  ) : null}
                  <Text style={styles.val}>{formatBRL(valorExibido)}</Text>
                  {valorTemporario != null ? (
                    <Text style={styles.valorOriginal} numberOfLines={1}>
                      {periodoLigado && on
                        ? `Em cada mês do período · cadastro ${formatBRL(r.valor_mensalidade)}`
                        : `Só este mês · cadastro ${formatBRL(r.valor_mensalidade)}`}
                    </Text>
                  ) : null}
                  {on ? (
                    editandoValorId === r.id ? (
                      <View style={styles.valorEdicaoBox}>
                        <TextInput
                          style={styles.valorEdicaoInput}
                          value={valorEdicao}
                          onChangeText={(texto) =>
                            setValorEdicao(texto.replace(/[^\d.,]/g, ''))
                          }
                          keyboardType="decimal-pad"
                          placeholder="0,00"
                          placeholderTextColor={colors.gray400}
                          autoFocus
                          onPressIn={(evento) => evento.stopPropagation()}
                        />
                        <Pressable
                          style={styles.valorSalvarBtn}
                          onPress={(evento) => {
                            evento.stopPropagation();
                            salvarValorTemporario(r.id);
                          }}
                        >
                          <Ionicons name="checkmark" size={14} color={colors.white} />
                        </Pressable>
                        <Pressable
                          style={styles.valorCancelarBtn}
                          onPress={(evento) => {
                            evento.stopPropagation();
                            setEditandoValorId(null);
                            setValorEdicao('');
                          }}
                        >
                          <Ionicons name="close" size={15} color={colors.gray600} />
                        </Pressable>
                      </View>
                    ) : (
                      <Pressable
                        style={styles.alterarValorBtn}
                        onPress={(evento) => {
                          evento.stopPropagation();
                          abrirEdicaoValor(r);
                        }}
                      >
                        <Ionicons name="create-outline" size={12} color={colors.orangeDark} />
                        <Text style={styles.alterarValorTxt}>Alterar valor</Text>
                      </Pressable>
                    )
                  ) : null}
                </View>
              </Pressable>
            );
          })
        )}

        {!loading && rows.length > 0 ? (
          <>
            <View style={styles.paginacao}>
              <Pressable
                style={[styles.paginaBtn, pagina === 1 && styles.paginaBtnDisabled]}
                onPress={() => setPagina((p) => Math.max(1, p - 1))}
                disabled={pagina === 1}
              >
                <Ionicons
                  name="chevron-back"
                  size={14}
                  color={pagina === 1 ? colors.gray400 : colors.petroleum}
                />
                <Text style={[styles.paginaBtnTxt, pagina === 1 && styles.paginaBtnTxtDisabled]}>
                  Anterior
                </Text>
              </Pressable>
              <Text style={styles.paginaInfo}>
                Página {pagina} de {totalPaginas}
              </Text>
              <Pressable
                style={[styles.paginaBtn, pagina === totalPaginas && styles.paginaBtnDisabled]}
                onPress={() => setPagina((p) => Math.min(totalPaginas, p + 1))}
                disabled={pagina === totalPaginas}
              >
                <Text
                  style={[
                    styles.paginaBtnTxt,
                    pagina === totalPaginas && styles.paginaBtnTxtDisabled,
                  ]}
                >
                  Próxima
                </Text>
                <Ionicons
                  name="chevron-forward"
                  size={14}
                  color={pagina === totalPaginas ? colors.gray400 : colors.petroleum}
                />
              </Pressable>
            </View>

            <View style={styles.totalSelecionado}>
              <Text style={styles.totalSelecionadoLabel}>
                Total previsto ({qtdCobrancasPrevistas} cobrança
                {qtdCobrancasPrevistas === 1 ? '' : 's'} · {targetIds.length} cliente
                {targetIds.length === 1 ? '' : 's'})
              </Text>
              <Text style={styles.totalSelecionadoValor}>
                {formatBRL(totalMensalidadesSelecionadas)}
              </Text>
            </View>
          </>
        ) : null}

        <Card style={styles.card} padded={false}>
          <Text style={styles.h}>Dados da mensalidade</Text>
          {periodoLigado ? (
            <Text style={styles.hint}>
              {`Um boleto por mês, no dia de vencimento do cadastro${
                clienteUnicoSelecionado
                  ? ` (${labelDiaVencimento(clienteUnicoSelecionado.dia_vencimento)})`
                  : ''
              }. Mês que já tem cobrança é pulado.`}
            </Text>
          ) : (
            <Text style={styles.hint}>
              Vencimento automático pelo dia cadastrado em cada cliente (ex.: dia 10). Se já houver
              mensalidade, avança para o mês seguinte no mesmo dia.
            </Text>
          )}
          {targetIds.length > 1 ? (
            <Text style={styles.autoHint}>
              {targetIds.length} clientes — cada um com o próprio dia de vencimento.
            </Text>
          ) : null}
          {periodoLigado ? null : (
            <>
              <Text style={styles.label}>Competência (opcional)</Text>
              <TextInput
                style={styles.input}
                value={competencia}
                onChangeText={setCompetencia}
                placeholder="Ex.: 05/2026"
                placeholderTextColor={colors.gray400}
              />
            </>
          )}
          <Text style={styles.label}>Próxima geração (obrigatório)</Text>
          <Text style={styles.hint}>
            {periodoLigado
              ? 'Depois do período, o cliente só volta a esta tela no mês informado. O campo é preenchido com o mês seguinte ao Até.'
              : 'Após gerar (1 mensalidade ou as 12 parcelas), o cliente só volta a esta tela no mês informado. Ex.: gerou agora → 07/2027.'}
          </Text>
          <TextInput
            style={styles.input}
            value={proximaGeracaoStr}
            onChangeText={(t) => setProximaGeracaoStr(t.replace(/[^\d/]/g, '').slice(0, 7))}
            placeholder="MM/AAAA (ex.: 07/2027)"
            placeholderTextColor={colors.gray400}
            keyboardType="number-pad"
          />
          {!parseMesAnoBR(proximaGeracaoStr) ? (
            <Text style={styles.warnTxt}>Informe o mês no formato MM/AAAA.</Text>
          ) : null}
          <Pressable onPress={sugerirProximaGeracao} style={styles.linkBtnInline}>
            <Text style={styles.linkTxt}>
              {periodoLigado
                ? 'Sugerir (mês seguinte ao Até)'
                : 'Sugerir (+1 mês mensal / +12 se só anual na seleção)'}
            </Text>
          </Pressable>
        </Card>

        <Text style={styles.hintGerar}>
          Percentual preenchido será reaplicado antes de gerar.
        </Text>
        <PrimaryButton title="Enviar" size="compact" loading={busy} onPress={onAbrirEnviar} style={styles.enviar} />
        <PrimaryButton
          title="Gerar só a receber"
          variant="secondary"
          size="compact"
          loading={busy}
          disabled={busy}
          onPress={() => {
            if (!prontoParaGerar()) return;
            void executarEnvio(false, { somenteAReceber: true });
          }}
          style={styles.enviar}
        />
        <Text style={styles.footerHint}>
          Enviar gera mensalidade + boleto, com ou sem NFS-e. Gerar só a receber grava a cobrança em A receber, sem boleto e sem nota.
        </Text>
      </ScrollView>
      <EnviarMensalidadeModal
        visible={enviarModalOpen}
        loading={busy}
        onClose={() => setEnviarModalOpen(false)}
        onMensalidadeComBoleto={(opts) => void executarEnvio(false, opts)}
        onMensalidadeComBoletoENf={(opts) => void executarEnvio(true, opts)}
        emitenteIdInicial={emitenteInicial()}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.gray50 },
  scroll: { padding: spacing.sm, paddingBottom: spacing.xl },
  lead: {
    fontSize: 12,
    color: colors.gray600,
    lineHeight: 17,
    marginBottom: spacing.sm,
  },
  falhaAcoes: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.md,
    marginTop: -spacing.sm,
    marginBottom: spacing.md,
  },
  falhaLink: {
    color: colors.petroleum,
    fontWeight: '700',
    fontSize: 13,
  },
  card: {
    marginBottom: spacing.sm,
    padding: spacing.sm,
  },
  h: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.petroleum,
    marginBottom: 4,
  },
  hint: {
    fontSize: 11,
    color: colors.gray600,
    marginBottom: spacing.xs,
    lineHeight: 15,
  },
  autoHint: {
    fontSize: 11,
    fontWeight: '600',
    color: colors.petroleum,
    marginBottom: spacing.xs,
    lineHeight: 14,
  },
  label: { fontSize: 11, fontWeight: '600', color: colors.gray600, marginBottom: 2 },
  searchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    borderWidth: 1,
    borderColor: colors.gray100,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.sm,
    marginBottom: spacing.sm,
    minHeight: 34,
  },
  searchIn: { flex: 1, paddingVertical: 6, fontSize: 13, color: colors.petroleum },
  chips: { marginBottom: spacing.sm, flexGrow: 0 },
  chip: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 4,
    borderRadius: radius.full,
    borderWidth: 1,
    borderColor: colors.gray200,
    marginRight: spacing.xs,
  },
  chipOn: { backgroundColor: colors.petroleum, borderColor: colors.petroleum },
  chipTxt: { fontSize: 11, color: colors.gray800 },
  chipTxtOn: { color: colors.white, fontWeight: '600' },
  switchRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: spacing.xs,
    marginBottom: spacing.xs,
  },
  switchScale: {
    transform: [{ scale: 0.82 }],
  },
  mesResumo: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.petroleum,
    marginBottom: spacing.xs,
  },
  warnTxt: { fontSize: 10, color: colors.danger, marginBottom: spacing.xs },
  linkBtnInline: { alignSelf: 'flex-start', marginBottom: spacing.sm },
  reajusteBtnRow: { flexDirection: 'row', gap: spacing.xs },
  reajusteBtnFlex: { flex: 1 },
  clearDate: { marginTop: spacing.xs, marginBottom: 2 },
  clearDateTxt: { color: colors.orange, fontWeight: '700', fontSize: 12 },
  input: {
    borderWidth: 1,
    borderColor: colors.gray100,
    borderRadius: radius.sm,
    paddingVertical: 8,
    paddingHorizontal: spacing.sm,
    fontSize: 13,
    color: colors.petroleum,
    marginBottom: spacing.xs,
  },
  hintGerar: {
    fontSize: 11,
    color: colors.gray600,
    marginBottom: spacing.xs,
    lineHeight: 15,
  },
  listHead: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    gap: spacing.sm,
    marginBottom: spacing.xs,
  },
  listHeadActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    gap: spacing.xs,
  },
  selHint: {
    fontSize: 12,
    color: colors.orangeDark,
    fontWeight: '600',
    marginTop: 2,
  },
  linkBtn: { padding: spacing.xs },
  linkTxt: { color: colors.orange, fontWeight: '700', fontSize: 12 },
  empty: { textAlign: 'center', color: colors.gray400, marginVertical: spacing.md, fontSize: 12 },
  fetchError: {
    marginBottom: spacing.xs,
    color: colors.danger,
    fontSize: 11,
    lineHeight: 15,
  },
  emptyAction: {
    marginBottom: spacing.sm,
    padding: spacing.sm,
    borderRadius: radius.sm,
    backgroundColor: colors.orangeSoft,
    borderWidth: 1,
    borderColor: colors.orangeMuted,
  },
  emptyActionTxt: {
    color: colors.petroleum,
    fontSize: 12,
    fontWeight: '600',
    textAlign: 'center',
    lineHeight: 16,
  },
  rowCard: {
    flexDirection: 'row',
    backgroundColor: colors.white,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.gray100,
    padding: spacing.sm,
    marginBottom: spacing.xs,
  },
  rowCardOn: { borderColor: colors.orangeMuted, backgroundColor: '#fffaf7' },
  check: { marginRight: spacing.xs, justifyContent: 'flex-start', paddingTop: 1 },
  rowBody: { flex: 1, minWidth: 0 },
  nome: { fontSize: 13, fontWeight: '700', color: colors.petroleum, lineHeight: 16 },
  emp: { fontSize: 10, color: colors.gray600, marginTop: 1 },
  meta: { fontSize: 10, color: colors.gray600, marginTop: 2 },
  metaReaj: { fontSize: 10, color: colors.gray800, marginTop: 1, lineHeight: 13 },
  metaProx: { fontSize: 10, color: colors.gray600, marginTop: 1 },
  metaNf: { fontSize: 10, fontWeight: '700', color: colors.success, marginTop: 1 },
  metaNfOff: { color: colors.orangeDark },
  metaAnual: { fontSize: 10, fontWeight: '700', color: colors.petroleum, marginTop: 1 },
  metaMensal: { fontSize: 10, fontWeight: '600', color: colors.gray600, marginTop: 1 },
  cancel: { fontSize: 10, fontWeight: '700', color: colors.danger, marginTop: 2 },
  val: { fontSize: 14, fontWeight: '800', color: colors.orange, marginTop: 4 },
  valorOriginal: { fontSize: 10, color: colors.gray600, marginTop: 1 },
  alterarValorBtn: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    marginTop: spacing.xs,
    paddingVertical: 3,
    paddingHorizontal: 6,
    borderRadius: radius.sm,
    backgroundColor: colors.orangeSoft,
  },
  alterarValorTxt: { color: colors.orangeDark, fontSize: 10, fontWeight: '700' },
  valorEdicaoBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    marginTop: spacing.xs,
  },
  valorEdicaoInput: {
    flex: 1,
    minHeight: 30,
    borderWidth: 1,
    borderColor: colors.orangeMuted,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.xs,
    color: colors.petroleum,
    backgroundColor: colors.white,
    fontSize: 12,
  },
  valorSalvarBtn: {
    width: 30,
    height: 30,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.sm,
    backgroundColor: colors.orange,
  },
  valorCancelarBtn: {
    width: 30,
    height: 30,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.gray200,
    backgroundColor: colors.white,
  },
  paginacao: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.xs,
    marginTop: spacing.xs,
    marginBottom: spacing.sm,
  },
  paginaBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
    minHeight: 30,
    paddingHorizontal: spacing.xs,
    borderWidth: 1,
    borderColor: colors.gray200,
    borderRadius: radius.sm,
    backgroundColor: colors.white,
  },
  paginaBtnDisabled: {
    backgroundColor: colors.gray50,
    borderColor: colors.gray100,
  },
  paginaBtnTxt: { color: colors.petroleum, fontSize: 11, fontWeight: '700' },
  paginaBtnTxtDisabled: { color: colors.gray400 },
  paginaInfo: { color: colors.gray600, fontSize: 11, fontWeight: '600' },
  totalSelecionado: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    backgroundColor: colors.orangeSoft,
    borderWidth: 1,
    borderColor: colors.orangeMuted,
    borderRadius: radius.sm,
    padding: spacing.sm,
    marginBottom: spacing.sm,
  },
  totalSelecionadoLabel: {
    flex: 1,
    color: colors.petroleum,
    fontSize: 11,
    fontWeight: '700',
  },
  totalSelecionadoValor: {
    color: colors.orangeDark,
    fontSize: 15,
    fontWeight: '800',
  },
  enviar: { marginTop: spacing.sm },
  footerHint: { fontSize: 11, color: colors.gray600, marginTop: spacing.xs, lineHeight: 15 },
});
