import { supabase } from '@/lib/supabase';

export type AzoupMarcador = {
  sistema_antigo: boolean;
  emitente_nf_id: string | null;
};

type MarcadorRow = {
  azoup_cliente_id: string;
  sistema_antigo?: boolean | null;
  emitente_nf_id?: string | null;
};

function isMissingTable(message: string): boolean {
  return /relation|does not exist|42P01|schema cache/i.test(message);
}

function isMissingEmitenteCol(message: string): boolean {
  return /emitente_nf_id/i.test(message) && /column|schema cache|does not exist/i.test(message);
}

/** Marcadores locais dos clientes Azoup (sistema antigo + empresa de faturamento). */
export async function fetchAzoupMarcadores(): Promise<Map<string, AzoupMarcador>> {
  const map = new Map<string, AzoupMarcador>();
  const withEmitente = await supabase
    .from('azoup_cliente_marcadores')
    .select('azoup_cliente_id, sistema_antigo, emitente_nf_id');

  let rows: MarcadorRow[] = [];
  if (withEmitente.error) {
    if (isMissingTable(withEmitente.error.message)) return map;
    if (isMissingEmitenteCol(withEmitente.error.message)) {
      const fallback = await supabase
        .from('azoup_cliente_marcadores')
        .select('azoup_cliente_id, sistema_antigo');
      if (fallback.error) {
        if (isMissingTable(fallback.error.message)) return map;
        throw new Error(fallback.error.message);
      }
      rows = (fallback.data ?? []) as MarcadorRow[];
    } else {
      throw new Error(withEmitente.error.message);
    }
  } else {
    rows = (withEmitente.data ?? []) as MarcadorRow[];
  }

  for (const row of rows) {
    const id = String(row.azoup_cliente_id ?? '').trim();
    if (!id) continue;
    map.set(id, {
      sistema_antigo: Boolean(row.sistema_antigo),
      emitente_nf_id: row.emitente_nf_id ? String(row.emitente_nf_id) : null,
    });
  }
  return map;
}

/** @deprecated use fetchAzoupMarcadores */
export async function fetchAzoupSistemaAntigoIds(): Promise<Set<string>> {
  const map = await fetchAzoupMarcadores();
  return new Set(
    [...map.entries()].filter(([, m]) => m.sistema_antigo).map(([id]) => id),
  );
}

async function upsertMarcador(
  userId: string,
  azoupClienteId: string,
  patch: { sistema_antigo?: boolean; emitente_nf_id?: string | null },
): Promise<void> {
  const id = String(azoupClienteId ?? '').trim();
  if (!id) throw new Error('Cliente Azoup inválido.');

  const atual = (await fetchAzoupMarcadores()).get(id);
  const payload: Record<string, unknown> = {
    azoup_cliente_id: id,
    sistema_antigo: patch.sistema_antigo ?? atual?.sistema_antigo ?? false,
    updated_by: userId,
    updated_at: new Date().toISOString(),
  };
  if (patch.emitente_nf_id !== undefined) {
    payload.emitente_nf_id = patch.emitente_nf_id;
  } else if (atual?.emitente_nf_id) {
    payload.emitente_nf_id = atual.emitente_nf_id;
  }

  const { error } = await supabase.from('azoup_cliente_marcadores').upsert(payload, {
    onConflict: 'azoup_cliente_id',
  });
  if (error) {
    if (isMissingTable(error.message)) {
      throw new Error(
        'Tabela de marcadores não existe. Rode o SQL 060_azoup_cliente_sistema_antigo.sql no Supabase.',
      );
    }
    if (isMissingEmitenteCol(error.message)) {
      throw new Error(
        'Falta a coluna da empresa de faturamento. Rode supabase/migrations/061_azoup_cliente_emitente_faturamento.sql no Supabase.',
      );
    }
    throw new Error(error.message);
  }
}

export async function setAzoupClienteSistemaAntigo(
  userId: string,
  azoupClienteId: string,
  sistemaAntigo: boolean,
): Promise<void> {
  await upsertMarcador(userId, azoupClienteId, { sistema_antigo: sistemaAntigo });
}

export async function setAzoupClienteEmitente(
  userId: string,
  azoupClienteId: string,
  emitenteNfId: string | null,
): Promise<void> {
  await upsertMarcador(userId, azoupClienteId, { emitente_nf_id: emitenteNfId });
}
