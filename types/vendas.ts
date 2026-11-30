export type VendaStatus = 'pendente' | 'parcial' | 'quitada' | 'cancelada';

export type ParcelaVendaStatus = 'pendente' | 'pago' | 'parcial' | 'atrasado' | 'cancelado';

export interface FormaPagamento {
  id: string;
  nome: string;
  ativo: boolean;
  created_at: string;
}

export interface Venda {
  id: string;
  user_id: string;
  cliente_id: string;
  descricao: string;
  /** JSON no banco: 2+ itens; ausente/null = descrição única em `descricao`. */
  itens_descricao?: string[] | null;
  valor_total: number;
  status: VendaStatus;
  /** false = não criar/recriar carnê automático em Contas a receber. */
  gerar_boleto?: boolean;
  created_at: string;
  updated_at?: string;
}

export interface VendaListRow extends Venda {
  cliente?: { nome_cliente: string; nome_empresa: string | null } | null;
  qtd_parcelas?: number;
  valor_pago_sum?: number;
  valor_pendente?: number;
}

export interface ParcelaVenda {
  id: string;
  venda_id: string;
  grupo_index: number;
  numero_parcela: number;
  valor: number;
  valor_pago: number;
  /** Abatimento acumulado na baixa (quita com valor_pago + desconto >= valor). */
  desconto?: number;
  /** Juros/multa recebidos na baixa (além do valor da parcela). */
  juros?: number;
  data_vencimento: string;
  status: ParcelaVendaStatus;
  forma_pagamento_id: string;
  created_at: string;
  forma_pagamento?: { id: string; nome: string } | null;
}

export interface PagamentoVenda {
  id: string;
  venda_id: string;
  user_id: string;
  data_pagamento: string;
  valor_pago: number;
  observacao: string | null;
  /** Banco onde o valor foi recebido (PIX etc.), mesmo sem boleto. */
  banco_recebimento?: 'sicoob' | 'c6' | null;
  created_at: string;
}

export interface PagamentoParcelaRow {
  id: string;
  pagamento_id: string;
  parcela_id: string;
  valor_aplicado: number;
}

export interface VendaDetail extends Venda {
  cliente: {
    id: string;
    nome_cliente: string;
    nome_empresa: string | null;
    emite_nf: boolean;
    emitente_nf_id?: string | null;
  };
  parcelas: ParcelaVenda[];
  pagamentos: PagamentoVenda[];
  pagamento_parcelas: PagamentoParcelaRow[];
}

export interface NovaVendaParcelaInput {
  grupo_index: number;
  numero_parcela: number;
  valor: number;
  data_vencimento: string;
  forma_pagamento_id: string;
}

export interface NovaVendaInput {
  cliente_id: string;
  /** Uma ou mais linhas de descrição (strings por item). */
  descricao_itens: string[];
  valor_total: number;
  parcelas: NovaVendaParcelaInput[];
  /** false = não cria carnê/boleto em Contas a receber. Padrão: true. */
  gerar_boleto?: boolean;
  /** Banco do boleto em Contas a receber (quando gerar_boleto). */
  banco_cobranca?: 'sicoob' | 'c6' | null;
}

export interface VendaListFilters {
  search: string;
  status: VendaStatus | 'todos';
  formaPagamentoId: string | 'todos';
  /** Data de criação da venda (ISO yyyy-mm-dd). */
  dataDe: string | null;
  dataAte: string | null;
  /** Parcela com `data_vencimento` no intervalo (qualquer parcela da venda). */
  vencimentoDe: string | null;
  vencimentoAte: string | null;
  /** `pagamentos_venda.data_pagamento` no intervalo (qualquer pagamento da venda). */
  pagamentoDe: string | null;
  pagamentoAte: string | null;
  clienteId: string | 'todos';
  /** Filtra vendas dos clientes dessa empresa (emitente NFS-e). */
  empresaId?: string | null;
}

export interface VendaFinanceiroStats {
  totalVendido: number;
  totalRecebido: number;
  totalPendente: number;
  parcelasAtrasadas: number;
  vendasAbertas: number;
}

export interface RegistrarPagamentoInput {
  data_pagamento: string;
  valor_pago: number;
  /** Desconto concedido nesta baixa (opcional; aplicado nas parcelas alocadas). */
  desconto?: number;
  /** Juros/multa cobrados nesta baixa (somam ao valor recebido). */
  juros?: number;
  observacao: string;
  /** Banco do recebimento (obrigatório na UI de baixa — PIX/Sicoob/C6). */
  banco_recebimento?: 'sicoob' | 'c6' | null;
  alocacao_manual?: { parcela_id: string; valor: number }[];
}
