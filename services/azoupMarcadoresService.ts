import { supabase } from '@/lib/supabase';

/** IDs Azoup marcados como sistema antigo. */
export async function fetchAzoupSistemaAntigoIds(): Promise<Set<string>> {
  const { data, error } = await supabase
    .from('azoup_cliente_marcadores')
    .select('azoup_cliente_id, sistema_antigo')
    .eq('sistema_antigo', true);
  if (error) {
    if (/relation|does not exist|42P01|schema cache/i.test(error.message)) {
      return new Set();
    }
    throw new Error(error.message);
  }
  return new Set(
    ((data ?? []) as { azoup_cliente_id: string; sistema_antigo: boolean }[])
      .map((r) => String(r.azoup_cliente_id))
      .filter(Boolean),
  );
}

export async function setAzoupClienteSistemaAntigo(
  userId: string,
  azoupClienteId: string,
  sistemaAntigo: boolean,
): Promise<void> {
  const id = String(azoupClienteId ?? '').trim();
  if (!id) throw new Error('Cliente Azoup inválido.');

  const { error } = await supabase.from('azoup_cliente_marcadores').upsert(
    {
      azoup_cliente_id: id,
      sistema_antigo: sistemaAntigo,
      updated_by: userId,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'azoup_cliente_id' },
  );
  if (error) {
    if (/relation|does not exist|42P01|schema cache/i.test(error.message)) {
      throw new Error(
        'Tabela de marcadores não existe. Rode o SQL 060_azoup_cliente_sistema_antigo.sql no Supabase.',
      );
    }
    throw new Error(error.message);
  }
}
