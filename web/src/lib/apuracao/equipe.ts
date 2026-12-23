import { createSupabaseAdminClient } from '@/lib/supabase/admin'

// "Total Equipe" (quantas adesões o time do consultor fez) só soma quem JÁ teve a apuração
// gerada nesse mês (mesma limitação de "sob demanda" do resto do sistema — ver
// CONTEXTO_E_CHECKLIST.md). Colegas sem apuração gerada não entram na conta.
// Placas ativadas no mês pelos COLEGAS da equipe (sem o consultor informado), usado no bônus por
// nível de líder de equipe (ver regrasEquipes em bonus-nivel.ts). `membrosDeOutraEquipe` são
// consultores cadastrados em outra equipe no Ileva cujas placas individuais também contam (ex.: a
// Sônia, que tem equipe própria, conta pro Marcos). Só soma quem já tem apuração gerada no mês;
// quem for gerado depois do líder atualiza o bônus dele (ver atualizarBonusDosLideres em gerar.ts).
export async function totalPlacasAtivadasColegasEquipe(
  codEquipe: number,
  codConsultorExcluir: number,
  ano: number,
  mes: number,
  membrosDeOutraEquipe: readonly number[] = []
): Promise<number> {
  const admin = createSupabaseAdminClient()
  let consulta = admin
    .from('apuracoes_mensais')
    .select('detalhe')
    .eq('ano', ano)
    .eq('mes', mes)
    .neq('cod_consultor', codConsultorExcluir)
  consulta =
    membrosDeOutraEquipe.length > 0
      ? consulta.or(`cod_equipe.eq.${codEquipe},cod_consultor.in.(${membrosDeOutraEquipe.join(',')})`)
      : consulta.eq('cod_equipe', codEquipe)
  const { data, error } = await consulta
  if (error) throw new Error(`Erro ao somar as placas da equipe ${codEquipe}: ${error.message}`)

  return (data ?? []).reduce((soma: number, row) => {
    const placas = (row.detalhe as { placasAtivadas?: unknown[] } | null)?.placasAtivadas ?? []
    return soma + placas.length
  }, 0)
}

export async function totalAdesoesEquipe(
  codEquipe: number,
  codConsultorExcluir: number,
  ano: number,
  mes: number
): Promise<number> {
  const admin = createSupabaseAdminClient()
  const { data } = await admin
    .from('apuracoes_mensais')
    .select('detalhe, cod_consultor')
    .eq('cod_equipe', codEquipe)
    .eq('ano', ano)
    .eq('mes', mes)
    .neq('cod_consultor', codConsultorExcluir)

  return (data ?? []).reduce((soma: number, row) => {
    const adesoes = (row.detalhe as { adesoes?: unknown[] } | null)?.adesoes ?? []
    return soma + adesoes.length
  }, 0)
}
