import { apurarConsultorMes } from './mensal'
import {
  calcularBonusNivel,
  EQUIPES_SEM_BONUS_NIVEL,
  regrasEquipes,
  type BonusNivel,
} from './bonus-nivel'
import { totalPlacasAtivadasColegasEquipe } from './equipe'
import {
  calcularComissaoGerencialPlacas,
  COD_CONSULTOR_COMISSAO_GERENCIAL_PLACAS,
  comissaoGerencialVigente,
} from './comissao-gerencial'
import { calcularPremiacaoIndividual } from './premiacao-individual'
import { createSupabaseAdminClient } from '@/lib/supabase/admin'

export interface ResumoGeracao {
  nomeConsultor: string
  totalAdesao: number
  totalRecorrencia: number
  totalDescontoRastreador: number
  totalPremiacaoIndividual: number
  totalBonusNivel: number
  totalLiquido: number
}

// Núcleo compartilhado entre a geração individual e a geração em lote (painel Gestor → Gerar
// apuração) — mesma regra de negócio (calcular + salvar em apuracoes_mensais), um único lugar
// pra manter em vez de duplicar entre as duas Server Actions em
// web/src/app/gestor/gerar/actions.ts.
export async function gerarESalvarApuracao(
  geradoPorUserId: string,
  codConsultor: number,
  ano: number,
  mes: number
): Promise<ResumoGeracao> {
  const resultado = await apurarConsultorMes(codConsultor, ano, mes)

  const admin = createSupabaseAdminClient()

  // Exclusões manuais de desconto de rastreador (Gestor decide não cobrar de propósito, ver
  // gestor/consultor/[cod]/rastreadores/actions.ts) — aplicadas por cima do cálculo puro da
  // Ileva. mensal.ts nunca sabe dessa exceção (sempre recalcula o desconto completo), então isso
  // sobrevive a qualquer regeração futura.
  const { data: exclusoes } = await admin.from('rastreador_exclusoes').select('cod_veiculo')
  const codVeiculosExcluidos = new Set((exclusoes ?? []).map((e) => e.cod_veiculo))
  const descontosRastreador = resultado.descontosRastreador.filter((d) => !codVeiculosExcluidos.has(d.cod_veiculo))
  const totalDescontoRastreador = descontosRastreador.reduce((soma, item) => soma + item.valor, 0)

  // Só calcula pro consultor #302 (Thiago, gerente) e só até 10/2026 (ele foi desligado) — pra
  // todo mundo mais isso é uma query a menos no Supabase. Ver comissao-gerencial.ts.
  const comissaoGerencial =
    codConsultor === COD_CONSULTOR_COMISSAO_GERENCIAL_PLACAS && comissaoGerencialVigente(ano, mes)
      ? await calcularComissaoGerencialPlacas(ano, mes)
      : null

  // Bônus por Performance (R$50/placa a partir de 10 placas ativadas no mês — trocado de
  // "adesões pagas" pra "placas ativadas" em 07/08/2026, a pedido do cliente) — ver
  // premiacao-individual.ts pra regra completa e a fonte (PDF "Ganhos e Incentivos" do cliente).
  const premiacaoIndividual = calcularPremiacaoIndividual(resultado.placasAtivadas.length)

  const bonusNivel = await calcularBonusNivelConsultor(
    codConsultor,
    resultado.codEquipe,
    resultado.placasAtivadas.length,
    ano,
    mes
  )

  // Equipe salva antes desta geração (se o consultor trocou de equipe, o líder da equipe antiga
  // também precisa ser atualizado — ver atualizarBonusDosLideres).
  const { data: linhaAnterior } = await admin
    .from('apuracoes_mensais')
    .select('cod_equipe')
    .eq('cod_consultor', codConsultor)
    .eq('ano', ano)
    .eq('mes', mes)
    .maybeSingle()

  const totalLiquido =
    resultado.totalAdesao +
    resultado.totalRecorrencia -
    totalDescontoRastreador +
    premiacaoIndividual.valorTotal +
    bonusNivel.valor +
    (comissaoGerencial?.valorTotal ?? 0)

  const { error } = await admin.from('apuracoes_mensais').upsert(
    {
      cod_consultor: codConsultor,
      cod_equipe: resultado.codEquipe,
      ano,
      mes,
      total_adesao: resultado.totalAdesao,
      total_recorrencia: resultado.totalRecorrencia,
      total_desconto_rastreador: totalDescontoRastreador,
      total_premiacao_individual: premiacaoIndividual.valorTotal,
      total_premiacao_equipe: 0,
      total_bonus_nivel: bonusNivel.valor,
      total_comissao_gerencial: comissaoGerencial?.valorTotal ?? 0,
      total_liquido: totalLiquido,
      gerado_por: geradoPorUserId,
      gerado_em: new Date().toISOString(),
      detalhe: {
        nomeConsultor: resultado.nomeConsultor,
        adesoes: resultado.adesoes,
        recorrencias: resultado.recorrencias,
        veiculosComRastreador: resultado.veiculosComRastreador,
        descontosRastreador,
        placasAtivadas: resultado.placasAtivadas,
        inadimplentes: resultado.inadimplentes,
        totalRecorrenciaEstimadaInadimplentes: resultado.totalRecorrenciaEstimadaInadimplentes,
        premiacaoIndividual,
        bonusNivel,
        ...(comissaoGerencial ? { comissaoGerencialPlacas: comissaoGerencial } : {}),
      },
    },
    { onConflict: 'cod_consultor,ano,mes' }
  )

  if (error) {
    throw new Error(`Erro ao salvar no banco: ${error.message}`)
  }

  // A apuração deste consultor já está salva e correta: uma falha ao atualizar o líder não pode
  // marcar esta geração como erro. Fica no log da tarefa; regerar o líder resolve.
  try {
    await atualizarBonusDosLideres(codConsultor, [resultado.codEquipe, linhaAnterior?.cod_equipe ?? null], ano, mes)
  } catch (e) {
    console.error(`Falha ao atualizar o bônus por nível dos líderes do consultor #${codConsultor}:`, e)
  }

  return {
    nomeConsultor: resultado.nomeConsultor,
    totalAdesao: resultado.totalAdesao,
    totalRecorrencia: resultado.totalRecorrencia,
    totalDescontoRastreador,
    totalPremiacaoIndividual: premiacaoIndividual.valorTotal,
    totalBonusNivel: bonusNivel.valor,
    totalLiquido,
  }
}

// Bônus por Nível do plano de carreira (placas ativadas no mês, não adesões pagas) — ver
// bonus-nivel.ts pra regra completa e a fonte (PDF "Plano de Carreira Protegeclub", 05/08/2026).
// Líder de equipe (ver regrasEquipes): o patamar conta as placas próprias + as da equipe (+ as
// individuais de quem está ligado à equipe dele vindo de outra equipe do Ileva).
export async function calcularBonusNivelConsultor(
  codConsultor: number,
  codEquipe: number | null,
  qtdPlacasProprias: number,
  ano: number,
  mes: number
): Promise<BonusNivel> {
  const regras = regrasEquipes(ano, mes)
  const equipeDoLider = regras.lideres[codConsultor]
  const lideraEstaEquipe = equipeDoLider !== undefined && codEquipe === equipeDoLider
  const bonusCalculado: BonusNivel = lideraEstaEquipe
    ? {
        ...calcularBonusNivel(
          qtdPlacasProprias +
            (await totalPlacasAtivadasColegasEquipe(
              equipeDoLider,
              codConsultor,
              ano,
              mes,
              regras.membrosDeOutraEquipe[equipeDoLider] ?? []
            ))
        ),
        baseEquipe: true,
        qtdPlacasIndividuais: qtdPlacasProprias,
      }
    : calcularBonusNivel(qtdPlacasProprias)
  // Equipes que não recebem o bônus em R$ (hoje só a "Marcos Cabral - Senador Canedo") — ver
  // bonus-nivel.ts.
  const semBonusNivel = codEquipe != null && EQUIPES_SEM_BONUS_NIVEL.includes(codEquipe)
  return semBonusNivel ? { ...bonusCalculado, patamarAtingido: null, valor: 0, semBonus: true } : bonusCalculado
}

interface LinhaLider {
  id: string
  cod_equipe: number | null
  total_bonus_nivel: number
  total_liquido: number
  detalhe: { placasAtivadas?: unknown[]; bonusNivel?: BonusNivel } & Record<string, unknown>
}

// O total da equipe só soma quem já tem apuração salva, e o lote gera em ordem alfabética — o
// líder gerado antes de um colega ficava com o bônus subestimado (em 11/2026 o Marcos foi gerado
// com 6 placas dos colegas, e depois a equipe chegou a 10; e "Marcos" vem antes de "Sônia", então
// as placas dela nunca entrariam). Agora, ao salvar um consultor, o bônus de cada líder que conta
// as placas dele é recalculado a partir do que já está no banco (sem chamar o Ileva).
// Apuração de líder já enviada à Omie NÃO é alterada: o valor pago fica congelado.
export async function atualizarBonusDosLideres(
  codConsultor: number,
  equipesDoConsultor: (number | null)[],
  ano: number,
  mes: number
): Promise<void> {
  const regras = regrasEquipes(ano, mes)
  const lideresAfetados = Object.entries(regras.lideres)
    .map(([cod, equipe]) => ({ codLider: Number(cod), equipe }))
    .filter(
      ({ codLider, equipe }) =>
        codLider !== codConsultor &&
        (equipesDoConsultor.includes(equipe) || (regras.membrosDeOutraEquipe[equipe] ?? []).includes(codConsultor))
    )
  if (lideresAfetados.length === 0) return

  const admin = createSupabaseAdminClient()
  for (const { codLider, equipe } of lideresAfetados) {
    const { data, error: erroBusca } = await admin
      .from('apuracoes_mensais')
      .select('id, cod_equipe, total_bonus_nivel, total_liquido, detalhe')
      .eq('cod_consultor', codLider)
      .eq('ano', ano)
      .eq('mes', mes)
      .maybeSingle()
    if (erroBusca) throw new Error(`Erro ao buscar a apuração do líder #${codLider}: ${erroBusca.message}`)
    const linha = data as LinhaLider | null
    // Líder ainda não gerado (vai somar a equipe toda quando for) ou que não lidera mais a equipe.
    if (!linha || linha.cod_equipe !== equipe) continue

    const { data: envios, error: erroOmie } = await admin
      .from('auditoria_omie')
      .select('id')
      .eq('apuracao_id', linha.id)
      .eq('status', 'enviado')
      .limit(1)
    if (erroOmie) throw new Error(`Erro ao conferir o envio à Omie do líder #${codLider}: ${erroOmie.message}`)
    if ((envios ?? []).length > 0) continue

    const novo = await calcularBonusNivelConsultor(
      codLider,
      linha.cod_equipe,
      linha.detalhe.placasAtivadas?.length ?? 0,
      ano,
      mes
    )
    const atual = linha.detalhe.bonusNivel
    if (atual && atual.qtdPlacasAtivadas === novo.qtdPlacasAtivadas && atual.valor === novo.valor) continue

    const bonusAnterior = Number(linha.total_bonus_nivel)
    const { error: erroUpdate } = await admin
      .from('apuracoes_mensais')
      .update({
        total_bonus_nivel: novo.valor,
        total_liquido: Math.round((Number(linha.total_liquido) - bonusAnterior + novo.valor) * 100) / 100,
        detalhe: { ...linha.detalhe, bonusNivel: novo },
      })
      .eq('id', linha.id)
    if (erroUpdate) throw new Error(`Erro ao atualizar o bônus do líder #${codLider}: ${erroUpdate.message}`)
  }
}
