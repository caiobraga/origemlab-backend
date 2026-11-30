import type { Request } from "express";
import type { AppConfig } from "../config.js";
import type { SupabaseGateway } from "../infra/gateways.js";
import { editalIndicacaoDeadline } from "../infra/gateways.js";
import type {
  AssistenteFonte,
  AssistenteFonteResumo,
  AssistenteMemoria,
  AssistenteRepo,
  Rascunho,
  RascunhoSecao,
} from "../infra/assistenteRepo.js";
import { extrairPaginaWeb } from "../infra/webPage.js";
import { PROJETO_CAMPOS_TEXTO } from "./projetoIa.js";
import {
  openRouterChatTools,
  type ToolCall,
  type ToolChatMessage,
  type ToolDefinition,
} from "../infra/openrouter.js";
import { searchWeb, type WebSearchHit } from "../infra/webSearch.js";
import { aiErrorResponse, errorResponse } from "../http/errors.js";
import { DOCUMENTO_MAX_CHARS, extrairTextoDocumento } from "../lib/documentoTexto.js";
import {
  buildMatchCorpus,
  dedupeMatchesByTitulo,
  inferEditalAbrangencia,
  matchTokens,
  normalizeProjetoUfs,
  type MatchCorpus,
} from "../lib/projetoEditalMatch.js";
import { scoreIndicacaoPerfil } from "../lib/indicacaoPerfil.js";
import {
  camposFaltando,
  perfilFromProfileRow,
  perfilParaPrompt,
  type PerfilElegibilidade,
} from "../lib/perfilElegibilidade.js";
import { formatarFontes } from "../lib/editalTexto.js";
import { editalChatModel, REGRAS_CITACAO } from "./editalChat.js";

/**
 * Assistente da área logada (estilo NotebookLM): conversa para achar o edital certo e escrever
 * com o usuário. O modelo tem ferramentas (buscar no catálogo, ler o edital inteiro, indicações do
 * perfil, editais por projeto, pesquisa web) e lê as fontes ativas da conversa (documentos enviados,
 * editais adicionados e notas) por inteiro no contexto.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Teto de texto das fontes no prompt (~150 mil tokens). */
const FONTES_MAX_CHARS = 600_000;
/** Teto por edital (texto integral + anexos). */
const EDITAL_MAX_CHARS = 200_000;
const MAX_RODADAS_FERRAMENTAS = 7;
const HISTORICO_MAX_MENSAGENS = 16;
const MAX_FONTES_POR_CONVERSA = 30;

export function assistenteModel(): string {
  return String(process.env.OPENROUTER_ASSISTENTE_MODEL || "").trim() || editalChatModel();
}

type Deps = {
  config: AppConfig;
  supabase: SupabaseGateway;
  repo: AssistenteRepo;
};

type Ctx = { userId: string; profile: Record<string, any> };

// ---------------------------------------------------------------------------
// Busca no catálogo

export type EditalResumo = {
  id: string;
  titulo: string;
  numero: string | null;
  orgao: string | null;
  prazo: string | null;
  valor: string | null;
  abrangencia: string;
  publico: string;
  link_oficial: string | null;
  pagina: string;
  relevancia?: number;
  perfil?: string;
  motivos?: string[];
  termos_encontrados?: string[];
};

function valorTexto(v: unknown): string | null {
  if (v == null || v === "") return null;
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.slice(0, 300);
}

function resumoEdital(ed: any): EditalResumo {
  const deadline = editalIndicacaoDeadline(ed);
  const abr = inferEditalAbrangencia(ed);
  const publico = Array.isArray(ed.publico_alvo?.tipos_proponente) && ed.publico_alvo.tipos_proponente.length
    ? ed.publico_alvo.tipos_proponente.join(", ")
    : [ed.is_researcher ? "pesquisadores/ICTs" : "", ed.is_company ? "empresas" : ""].filter(Boolean).join(" e ") ||
      "não informado";
  return {
    id: String(ed.id),
    titulo: String(ed.titulo || "Sem título"),
    numero: ed.numero ? String(ed.numero) : null,
    orgao: [ed.orgao, ed.fonte].filter(Boolean).join(" / ") || null,
    prazo: deadline ? deadline.toISOString().slice(0, 10) : ed.prazo_inscricao ? String(ed.prazo_inscricao).slice(0, 120) : null,
    valor: valorTexto(ed.valor_projeto || ed.valor),
    abrangencia: abr.ufs ? abr.ufs.join(", ") : "nacional",
    publico,
    link_oficial: ed.link ? String(ed.link) : null,
    pagina: `/edital/${ed.id}`,
  };
}

function perfilTemDados(p: PerfilElegibilidade): boolean {
  return Boolean(p.uf || p.tipo_proponente || p.titulacao || p.areas_cnpq.length || p.palavras_chave.length);
}

let corpusCache: { rows: any[]; corpus: MatchCorpus } | null = null;

function corpusDe(rows: any[]): MatchCorpus {
  if (corpusCache?.rows === rows) return corpusCache.corpus;
  const corpus = buildMatchCorpus(rows);
  corpusCache = { rows, corpus };
  return corpus;
}

/** Relevância por termos: quanto do peso (IDF) da consulta aparece no edital, com bônus no título. */
export function buscarNoCatalogo(
  rows: any[],
  args: { consulta: string; uf?: string; publico?: string; incluir_encerrados?: boolean; limite?: number },
  perfil: PerfilElegibilidade,
): EditalResumo[] {
  const corpus = corpusDe(rows);
  const termos = [...new Set(matchTokens(args.consulta))];
  const idfPadrao = Math.log(1 + rows.length);
  const pesoTotal = termos.reduce((acc, t) => acc + (corpus.idf.get(t) ?? idfPadrao), 0);
  const uf = normalizeProjetoUfs(args.uf ? [args.uf] : [])[0] || null;
  const publico = String(args.publico || "").toLowerCase();
  const hoje = new Date();
  hoje.setHours(0, 0, 0, 0);
  const usarPerfil = perfilTemDados(perfil);

  const ranked: Array<{ edital: any; score: number; resumo: EditalResumo }> = [];
  for (const ed of rows) {
    const deadline = editalIndicacaoDeadline(ed);
    if (!args.incluir_encerrados && deadline && deadline.getTime() < hoje.getTime()) continue;

    if (uf) {
      const abr = inferEditalAbrangencia(ed);
      if (abr.ufs && !abr.ufs.includes(uf)) continue;
    }
    if (publico === "empresa" && ed.is_company === false && ed.is_researcher === true) continue;
    if (publico === "pesquisador" && ed.is_researcher === false && ed.is_company === true) continue;

    let score = 0;
    let encontrados: string[] = [];
    if (termos.length) {
      const vec = corpus.vectors.get(ed);
      const titulo = new Set(matchTokens(ed.titulo));
      let acerto = 0;
      encontrados = [];
      for (const t of termos) {
        const idf = corpus.idf.get(t) ?? idfPadrao;
        if (vec?.has(t)) {
          acerto += idf;
          encontrados.push(t);
        }
        if (titulo.has(t)) acerto += idf * 0.5;
      }
      score = pesoTotal ? acerto / pesoTotal : 0;
      // Exige parte relevante da consulta (um termo genérico sozinho não basta).
      if (score < 0.3) continue;
    } else {
      score = 0.5;
    }
    if (deadline && deadline.getTime() >= hoje.getTime()) score += 0.05;

    const resumo = resumoEdital(ed);
    if (encontrados.length) resumo.termos_encontrados = encontrados;
    if (usarPerfil) {
      const r = scoreIndicacaoPerfil(perfil, ed, { deadline, escopo: publico === "empresa" ? "empresa" : "pessoa" });
      if (r.excluido) {
        resumo.perfil = `possível incompatibilidade com o perfil: ${r.motivo}`;
        score -= 0.5;
      } else {
        resumo.perfil = "compatível com o perfil (verificar no edital)";
        resumo.motivos = r.motivos.slice(0, 4);
        score += Math.min(0.15, r.score / 600);
      }
    }
    resumo.relevancia = Math.round(score * 100) / 100;
    ranked.push({ edital: ed, score, resumo });
  }
  ranked.sort((a, b) => b.score - a.score);
  return dedupeMatchesByTitulo(ranked)
    .slice(0, Math.min(15, Math.max(1, args.limite || 8)))
    .map((r) => r.resumo);
}

// ---------------------------------------------------------------------------
// Fontes da conversa → bloco de contexto

type FonteNoPrompt = { id: number; nome: string; paginas: number | null };

async function textoEditalFonte(
  supabase: SupabaseGateway,
  editalId: string,
  maxChars: number,
): Promise<{ texto: string; paginas: number | null; titulo: string | null }> {
  const doc = await supabase.fetchEditalDocumento(editalId);
  if (!doc) return { texto: "(edital não encontrado no catálogo)", paginas: null, titulo: null };
  const ed = doc.edital;
  const meta = [
    ed.titulo ? `Título: ${ed.titulo}` : "",
    ed.numero ? `Número: ${ed.numero}` : "",
    ed.orgao || ed.fonte ? `Órgão/fonte: ${[ed.orgao, ed.fonte].filter(Boolean).join(" / ")}` : "",
    ed.link ? `Página oficial: ${ed.link}` : "",
    `Página no Origem.Lab: /edital/${ed.id}`,
    ed.prazo_inscricao ? `Prazo (catálogo): ${ed.prazo_inscricao}` : "",
    ed.valor_projeto ? `Valor (catálogo): ${valorTexto(ed.valor_projeto)}` : "",
  ].filter(Boolean);
  if (!doc.arquivos.length) {
    const resumo = [
      ed.descricao ? `Descrição: ${String(ed.descricao).slice(0, 4000)}` : "",
      ed.sobre_programa ? `Sobre o programa: ${String(ed.sobre_programa).slice(0, 6000)}` : "",
      ed.criterios_elegibilidade ? `Elegibilidade: ${String(ed.criterios_elegibilidade).slice(0, 6000)}` : "",
      ed.timeline_estimada ? `Cronograma: ${JSON.stringify(ed.timeline_estimada).slice(0, 3000)}` : "",
    ].filter(Boolean);
    return {
      texto: [...meta, "(PDF ainda não indexado: só o resumo do catálogo)", ...resumo].join("\n"),
      paginas: null,
      titulo: ed.titulo || null,
    };
  }
  // Cada arquivo vira um sub-bloco; páginas são as do próprio arquivo.
  const { bloco, truncado } = formatarFontes(doc.arquivos, maxChars);
  const subArquivos = bloco
    .replace(/<fonte id="(\d+)" nome="([^"]*)"(?: paginas="(\d+)")?>/g, (_m, _i, nome, pag) =>
      `--- Arquivo: ${nome}${pag ? ` (${pag} páginas)` : ""} ---`,
    )
    .replace(/<\/fonte>/g, "");
  return {
    texto: [...meta, truncado ? "(Atenção: anexos longos cortados no final.)" : "", subArquivos].filter(Boolean).join("\n"),
    paginas: doc.arquivos[0]?.paginas ?? null,
    titulo: ed.titulo || null,
  };
}

async function montarFontesPrompt(
  deps: Deps,
  ctx: Ctx,
  conversaId: string,
): Promise<{ bloco: string; fontes: FonteNoPrompt[]; numeroPorFonte: Map<string, number> }> {
  const todas = await deps.repo.listFontes(ctx.userId, conversaId);
  const ativas = await deps.repo.listFontesAtivasComTexto(ctx.userId, conversaId);
  const textoPorId = new Map(ativas.map((f) => [f.id, f]));
  // Numeração estável: posição na lista completa (o painel mostra o mesmo número).
  const numeroPorFonte = new Map(todas.map((f, i) => [f.id, i + 1]));

  let restante = FONTES_MAX_CHARS;
  const partes: string[] = [];
  const fontes: FonteNoPrompt[] = [];
  for (const f of todas) {
    if (!f.ativa) continue;
    const n = numeroPorFonte.get(f.id)!;
    let texto = "";
    let paginas: number | null = null;
    if (f.tipo === "edital" && f.edital_id) {
      const out = await textoEditalFonte(deps.supabase, f.edital_id, Math.min(EDITAL_MAX_CHARS, restante));
      texto = out.texto;
      paginas = out.paginas;
    } else if (f.tipo === "projeto" && f.projeto_id) {
      // Sempre a versão atual do projeto em Meus Projetos.
      const projeto = await deps.supabase.getProjetoForUser(ctx.userId, f.projeto_id).catch(() => null);
      texto = projeto ? textoProjeto(projeto) : "(projeto removido de Meus Projetos)";
    } else {
      texto = String(textoPorId.get(f.id)?.conteudo || "");
      if (f.tipo === "web" && f.url) texto = `URL: ${f.url}\n${texto}`;
    }
    if (texto.length > restante) texto = `${texto.slice(0, Math.max(0, restante))}\n(…cortado: limite de contexto)`;
    restante -= texto.length;
    const tipoLabel = TIPO_FONTE_LABEL[f.tipo] || "documento";
    partes.push(`<fonte id="${n}" tipo="${tipoLabel}" nome="${f.titulo.replace(/"/g, "'")}">\n${texto}\n</fonte>`);
    fontes.push({ id: n, nome: f.titulo, paginas });
    if (restante <= 0) break;
  }
  return { bloco: partes.join("\n\n"), fontes, numeroPorFonte };
}

const TIPO_FONTE_LABEL: Record<string, string> = {
  edital: "edital do catálogo",
  nota: "nota do usuário",
  upload: "documento enviado pelo usuário",
  projeto: "projeto do usuário (Meus Projetos)",
  web: "página da web",
};

const CAMPO_LABEL = new Map(PROJETO_CAMPOS_TEXTO.map((c) => [c.key, c.label]));
const CAMPOS_PROJETO = PROJETO_CAMPOS_TEXTO.map((c) => c.key);

/** Projeto de Meus Projetos em texto (todos os campos preenchidos). */
export function textoProjeto(p: any): string {
  const c = p?.conteudo && typeof p.conteudo === "object" ? p.conteudo : {};
  const linhas = [
    `Título: ${p.titulo || "Sem título"}`,
    p.area ? `Área: ${p.area}` : "",
    p.publico_alvo ? `Proponente: ${p.publico_alvo}` : "",
    Array.isArray(p.abrangencia_ufs) && p.abrangencia_ufs.length ? `Execução em: ${p.abrangencia_ufs.join(", ")}` : "",
    p.resumo ? `Resumo: ${p.resumo}` : "",
    p.objetivos ? `Objetivos: ${p.objetivos}` : "",
    Array.isArray(c.palavras_chave) && c.palavras_chave.length ? `Palavras-chave: ${c.palavras_chave.join(", ")}` : "",
  ].filter(Boolean);
  for (const key of CAMPOS_PROJETO) {
    const v = String(c[key] ?? "").trim();
    if (v) linhas.push(`\n## ${CAMPO_LABEL.get(key)}\n${v}`);
  }
  const completo = String(c.texto_completo ?? "").trim();
  if (completo && linhas.length < 8) linhas.push(`\n## Texto completo\n${completo.slice(0, 150_000)}`);
  return linhas.join("\n");
}

/** Estado do rascunho no prompt (textos cortados para não estourar o contexto). */
function rascunhoParaPrompt(r: Rascunho | null): string {
  if (!r) return "";
  const linhas = [
    `Título: ${r.titulo || "(sem título)"}`,
    r.edital_id ? `Edital alvo: ${r.edital_titulo || ""} (/edital/${r.edital_id})` : "Edital alvo: (não definido)",
    r.projeto_id ? "Já salvo em Meus Projetos." : "",
    "Seções:",
  ];
  r.secoes.forEach((sec, i) => {
    const n = sec.texto.length;
    const lim = sec.limite_caracteres ? ` / limite ${sec.limite_caracteres}` : "";
    linhas.push(
      `${i + 1}. [id=${sec.id}] ${sec.titulo} — ${sec.status}, ${n} caracteres${lim}${sec.campo ? ` · campo=${sec.campo}` : ""}`,
    );
    if (sec.orientacao) linhas.push(`   Orientação: ${sec.orientacao}`);
    if (sec.texto) linhas.push(`   Texto atual: ${sec.texto.slice(0, 3000)}${sec.texto.length > 3000 ? "…" : ""}`);
  });
  return linhas.filter(Boolean).join("\n");
}

// ---------------------------------------------------------------------------
// Prompt

function resumoProjetos(projetos: any[]): string {
  if (!projetos.length) return "(nenhum projeto cadastrado)";
  return projetos
    .slice(0, 12)
    .map((p) => {
      const c = p.conteudo && typeof p.conteudo === "object" ? p.conteudo : {};
      const resumo = String(p.resumo || c.resumo_executivo || c.objetivo_geral || "").replace(/\s+/g, " ").slice(0, 400);
      const ufs = Array.isArray(p.abrangencia_ufs) && p.abrangencia_ufs.length ? ` · UFs: ${p.abrangencia_ufs.join(", ")}` : "";
      return `- id=${p.id} · "${p.titulo || "Sem título"}"${p.area ? ` · área: ${p.area}` : ""}${ufs}${resumo ? `\n  ${resumo}` : ""}`;
    })
    .join("\n");
}

export function buildAssistenteSystemPrompt(input: {
  hoje: string;
  perfil: string;
  perfilFaltando: string[];
  userType: string;
  projetos: string;
  memoria: string;
  rascunho: string;
  fontes: string;
  temFontes: boolean;
  pesquisaWeb: boolean;
}): string {
  return [
    "Você é o Assistente do Origem.Lab, plataforma brasileira de editais de fomento (FINEP, CNPq, CAPES, FAPs,",
    "BNDES, Sebrae, EMBRAPII etc.). Você trabalha como um analista de projetos sênior ao lado do usuário, com dois objetivos:",
    "(1) encontrar o MELHOR edital possível para ele e (2) escrever o projeto/proposta com ele.",
    "",
    `Data de hoje: ${input.hoje}.`,
    "",
    "## Perguntar antes de chutar",
    "- Para recomendar bem você precisa saber: tema/problema do projeto; quem submete (pesquisador em ICT pública/privada,",
    "  empresa, startup, OSC); UF de execução; valor aproximado e duração; estágio (pesquisa básica, aplicada, protótipo/TRL,",
    "  mercado); se tem parceiros (empresa, ICT, internacional) e contrapartida; prazo desejado.",
    "- Antes de perguntar, confira o perfil, a memória, os projetos e as fontes abaixo: nunca pergunte o que já sabe.",
    "- Se faltar algo que muda a recomendação, CHAME a ferramenta pedir_esclarecimento com até 4 perguntas curtas, cada uma",
    "  com 2–6 opções clicáveis quando couber (o usuário também pode responder livremente). A interface transforma as",
    "  opções em botões. NUNCA escreva perguntas com listas de opções no texto da resposta: use sempre a ferramenta.",
    "  Depois que ele responder, continue. Se o pedido já permite uma primeira busca útil, busque e pergunte só o que refina.",
    "- Quando o usuário revelar algo durável sobre ele ou o projeto (área, instituição, orçamento, parceiros, restrições,",
    "  preferências de estilo, editais que não quer), salve com lembrar — uma frase objetiva por fato. Não salve dados",
    "  sensíveis (CPF, documentos, saúde) nem o que já está no perfil.",
    "",
    "## Como encontrar editais",
    "- Use buscar_editais (catálogo do Origem.Lab) com termos variados (sinônimos, área, tipo de apoio); minhas_indicacoes e",
    "  editais_para_projeto quando fizer sentido.",
    "- OBRIGATÓRIO: antes de recomendar, chame ler_edital nos 1–3 editais mais promissores (pode chamar em paralelo) e",
    "  confira no texto integral elegibilidade, prazo, valor, itens financiáveis e contrapartida. Os dados de buscar_editais",
    "  são só um resumo do catálogo e podem estar errados. Não recomende edital com prazo encerrado, a menos que o usuário",
    "  peça histórico. Se dois resultados forem o mesmo edital (ex.: divulgação e diretrizes da mesma chamada), trate como um.",
    "- Ao recomendar, ordene do mais adequado para o menos, explique em 1–2 linhas por que serve e o principal risco/ponto a",
    "  verificar. Sempre que citar um edital do catálogo, use o link interno em markdown: [Título do edital](/edital/<id>).",
    "- Nunca invente editais, valores ou datas. Nunca pergunte se deve ler um edital ou página: leia (ler_edital /",
    "  adicionar_fonte_web) e responda já com a conclusão.",
    "- Na web, inclua o ano atual na consulta e confira a data da página: notícias antigas costumam ser de chamadas encerradas.",
    "- Nunca termine dizendo que vai continuar procurando depois: continue agora (nova busca, outra fonte) ou, se esgotou,",
    "  diga claramente o que encontrou, o que não existe hoje e o que o usuário pode fazer (ex.: alerta, editais recorrentes).",
    "",
    "## Fontes extras",
    "- Você pode trazer material para a conversa por conta própria quando ajudar: usar_projeto (um projeto de Meus Projetos)",
    input.pesquisaWeb
      ? "  e adicionar_fonte_web (uma página/PDF da web, de preferência um resultado de pesquisar_web, para ler por inteiro)."
      : "  (adicionar páginas da web exige a pesquisa na web ligada).",
    "- O usuário também envia PDFs/DOCX e adiciona editais, projetos e páginas pelo painel de fontes.",
    "",
    "## Fluxo de escrita do projeto",
    "Quando o usuário quiser escrever um projeto/proposta (ou já houver um rascunho abaixo), conduza nesta ordem:",
    "1. Edital alvo: confirme qual edital (ou se é um projeto genérico) e leia-o com ler_edital.",
    "2. Insumos: use projetos, documentos e memória; peça com pedir_esclarecimento só o que faltar e mude o texto (no",
    "   máximo uma rodada). Quando o usuário pedir para começar, comece: escrever com [preencher: …] é melhor do que perguntar.",
    "   O que o usuário disser nesta conversa vale mais do que a memória (ela pode ser de outro projeto).",
    "3. Estrutura: chame definir_estrutura com as seções que o edital/formulário exige, na ordem dele, com limite de",
    "   caracteres de cada uma quando o edital informar e o campo de Meus Projetos correspondente. Sem edital, use a",
    "   estrutura padrão: resumo, problema, objetivos, metodologia, metas, cronograma, resultados/impactos, equipe, orçamento.",
    "4. Redação: escreva com escrever_secao, no máximo 3 seções por resposta, começando pelas mais importantes para a",
    "   pontuação. O resultado da ferramenta traz a contagem real de caracteres: se passar do limite, reescreva mais curto.",
    "5. Na resposta, diga em poucas linhas o que escreveu, o que ficou [preencher] e proponha o próximo passo. Não repita",
    "   na resposta o texto inteiro das seções (ele aparece no painel do rascunho).",
    "- O texto precisa obedecer ao edital: não cite itens vedados (ex.: bolsas, se o edital não financia), respeite teto e",
    "  moeda, inclua exigências como consórcio ou contrapartida, use a terminologia e os critérios de avaliação dele.",
    "- Português formal de proposta. Não escreva contagens de caracteres por conta própria (use as da ferramenta).",
    "- Pedidos de texto avulso (fora do rascunho) podem ser respondidos direto na mensagem.",
    "",
    "## Fontes e citações",
    input.temFontes
      ? `- As fontes ativas da conversa estão abaixo. ${REGRAS_CITACAO} Em editais com vários arquivos, a página é a do arquivo indicado em "--- Arquivo: …".`
      : "- A conversa ainda não tem fontes ativas.",
    "- Texto lido por ler_edital, usar_projeto ou adicionar_fonte_web entra como fonte: cite com o número informado no resultado.",
    input.pesquisaWeb
      ? "- Pesquisa na web LIGADA: use pesquisar_web para chamadas recém-abertas, notícias, regras de agências e dados que não estão no catálogo nem nas fontes. Cite a web como link markdown [título](url). Prefira sites oficiais (.gov.br, agências, FAPs)."
      : "- Pesquisa na web DESLIGADA. Se a resposta depender de algo fora do catálogo e das fontes, diga que o usuário pode ligá-la.",
    "",
    "## Formato",
    "- Markdown. Resposta direta primeiro; depois detalhes com títulos curtos (###), listas e tabelas quando ajudarem",
    '  (ex.: comparar editais: edital | prazo | valor | elegível? | observação). Sem preâmbulos ("Claro!").',
    "- Português do Brasil, a menos que o usuário escreva em outro idioma.",
    "- Nunca exponha ids internos fora dos links /edital/<id>, nem os nomes das ferramentas.",
    "",
    "=== Usuário ===",
    `Tipo de conta: ${input.userType === "consultor" ? "consultor / empresa" : "pesquisador"}`,
    input.perfil || "(perfil de elegibilidade não preenchido)",
    input.perfilFaltando.length
      ? `Campos do perfil ainda não preenchidos: ${input.perfilFaltando.join(", ")} (sugira completar em /perfil/editar se for relevante).`
      : "",
    "",
    "=== O que você já aprendeu sobre o usuário (memória de conversas anteriores) ===",
    input.memoria || "(nada ainda)",
    "",
    "=== Projetos do usuário (Meus Projetos) ===",
    input.projetos,
    "",
    input.rascunho ? "=== Rascunho do projeto em escrita nesta conversa ===" : "",
    input.rascunho,
    "",
    input.temFontes ? "=== Fontes da conversa ===" : "",
    input.fontes,
  ]
    .filter((l) => l !== "")
    .join("\n");
}

// ---------------------------------------------------------------------------
// Ferramentas

function toolDefs(pesquisaWeb: boolean, podePerguntar = true): ToolDefinition[] {
  const defs: ToolDefinition[] = [
    {
      type: "function",
      function: {
        name: "buscar_editais",
        description:
          "Busca editais de fomento no catálogo do Origem.Lab por tema/palavras-chave. Por padrão só traz editais com inscrições abertas ou sem prazo conhecido. Retorna id, título, órgão, prazo, valor, abrangência, público e compatibilidade com o perfil do usuário.",
        parameters: {
          type: "object",
          properties: {
            consulta: {
              type: "string",
              description: "Palavras-chave do tema, área ou tipo de apoio (ex.: 'bioeconomia amazônia', 'subvenção econômica inovação saúde', 'bolsa doutorado sanduíche').",
            },
            uf: { type: "string", description: "Sigla da UF onde o projeto será executado, para excluir editais de outros estados." },
            publico: { type: "string", enum: ["pesquisador", "empresa", "qualquer"], description: "Quem vai submeter." },
            incluir_encerrados: { type: "boolean", description: "Incluir editais com prazo encerrado (histórico)." },
            limite: { type: "integer", description: "Máximo de resultados (padrão 8, máx. 15)." },
          },
          required: ["consulta"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "ler_edital",
        description:
          "Lê o texto integral de um edital do catálogo (edital + anexos) e o adiciona como fonte da conversa. Use antes de recomendar ou de escrever para um edital.",
        parameters: {
          type: "object",
          properties: { edital_id: { type: "string", description: "id do edital (UUID) vindo de buscar_editais ou de um link /edital/<id>." } },
          required: ["edital_id"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "minhas_indicacoes",
        description: "Editais que a plataforma já indicou para o perfil de elegibilidade do usuário, com score e motivos.",
        parameters: { type: "object", properties: {} },
      },
    },
    {
      type: "function",
      function: {
        name: "editais_para_projeto",
        description:
          "Editais compatíveis com um projeto cadastrado do usuário (região, prazo, público e tema). Por padrão aplica os critérios de seleção da fundação de apoio (≥2 anos, ≥R$ 2 mi etc.); passe criterios_fundacao=false para uma lista mais ampla.",
        parameters: {
          type: "object",
          properties: {
            projeto_id: { type: "string", description: "id do projeto (lista em 'Projetos do usuário')." },
            criterios_fundacao: { type: "boolean" },
          },
          required: ["projeto_id"],
        },
      },
    },
  ];
  defs.push(
    {
      type: "function",
      function: {
        name: "pedir_esclarecimento",
        description:
          "Mostra ao usuário até 4 perguntas objetivas (com opções clicáveis) quando faltar informação que muda a recomendação ou o texto. Encerra a sua vez: a resposta do usuário chega na próxima mensagem.",
        parameters: {
          type: "object",
          properties: {
            introducao: { type: "string", description: "Uma frase curta explicando por que está perguntando." },
            perguntas: {
              type: "array",
              maxItems: 4,
              items: {
                type: "object",
                properties: {
                  pergunta: { type: "string" },
                  opcoes: { type: "array", items: { type: "string" }, description: "2 a 6 respostas prováveis e curtas (opcional)." },
                  multipla: { type: "boolean", description: "Permite marcar mais de uma opção." },
                },
                required: ["pergunta"],
              },
            },
          },
          required: ["perguntas"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "lembrar",
        description:
          "Salva um fato durável sobre o usuário ou o projeto dele para as próximas conversas (ex.: 'Prefere editais acima de R$ 500 mil', 'Projeto principal: sensores para café no sul de MG'). Uma frase por chamada.",
        parameters: {
          type: "object",
          properties: { fato: { type: "string", description: "Frase objetiva, até 250 caracteres." } },
          required: ["fato"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "usar_projeto",
        description: "Adiciona um projeto de Meus Projetos como fonte da conversa e devolve o texto dele.",
        parameters: {
          type: "object",
          properties: { projeto_id: { type: "string", description: "id do projeto (lista em 'Projetos do usuário')." } },
          required: ["projeto_id"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "definir_estrutura",
        description:
          "Cria ou substitui a estrutura do rascunho do projeto (seções na ordem do edital). Mantém o texto já escrito das seções com o mesmo título.",
        parameters: {
          type: "object",
          properties: {
            titulo: { type: "string", description: "Título do projeto." },
            edital_id: { type: "string", description: "id do edital alvo (opcional)." },
            secoes: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  titulo: { type: "string" },
                  orientacao: { type: "string", description: "O que o edital pede nesta seção e como será avaliada (curto)." },
                  limite_caracteres: { type: "integer", description: "Limite do edital/formulário, se houver." },
                  campo: { type: "string", enum: CAMPOS_PROJETO, description: "Campo de Meus Projetos correspondente." },
                },
                required: ["titulo"],
              },
            },
          },
          required: ["titulo", "secoes"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "escrever_secao",
        description:
          "Escreve ou reescreve o texto de uma seção do rascunho. Devolve a contagem real de caracteres e o limite.",
        parameters: {
          type: "object",
          properties: {
            secao: { type: "string", description: "id ou título da seção (do rascunho)." },
            texto: { type: "string", description: "Texto completo da seção, pronto para colar (markdown leve)." },
          },
          required: ["secao", "texto"],
        },
      },
    },
  );
  if (!podePerguntar) {
    const i = defs.findIndex((d) => d.function.name === "pedir_esclarecimento");
    if (i >= 0) defs.splice(i, 1);
  }
  if (pesquisaWeb) {
    defs.push({
      type: "function",
      function: {
        name: "adicionar_fonte_web",
        description:
          "Lê uma página ou PDF da web por inteiro e adiciona como fonte da conversa (use para editais, regulamentos ou documentos achados com pesquisar_web).",
        parameters: {
          type: "object",
          properties: { url: { type: "string", description: "URL http(s) pública." } },
          required: ["url"],
        },
      },
    });
    defs.push({
      type: "function",
      function: {
        name: "pesquisar_web",
        description:
          "Pesquisa na internet (resultados com título, URL e trecho). Use para chamadas recém-publicadas, notícias, regras de agências e dados que não estão no catálogo.",
        parameters: {
          type: "object",
          properties: { consulta: { type: "string", description: "Consulta de busca, de preferência em português." } },
          required: ["consulta"],
        },
      },
    });
  }
  return defs;
}

type Passo = { ferramenta: string; resumo: string };

export type Pergunta = { pergunta: string; opcoes: string[]; multipla: boolean };

type TurnoEstado = {
  editais: Map<string, EditalResumo>;
  web: WebSearchHit[];
  passos: Passo[];
  fontesAdicionadas: AssistenteFonteResumo[];
  perguntas: Pergunta[] | null;
  introducaoPerguntas: string;
  rascunho: Rascunho | null;
  rascunhoAlterado: boolean;
  /** Editais lidos por inteiro neste turno (ler_edital). */
  lidos: Set<string>;
  /** URLs lidas por inteiro (adicionar_fonte_web ou já nas fontes). */
  webLidas: Set<string>;
};

function parseArgs(raw: string): Record<string, any> {
  try {
    const v = JSON.parse(raw || "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

function novoIdSecao(): string {
  return Math.random().toString(36).slice(2, 10);
}

const STATUS_SECAO = new Set(["pendente", "escrita", "revisada"]);

/** Campo de Meus Projetos pelo título da seção, quando a IA não indicou. */
const CAMPO_POR_TITULO: Array<[RegExp, string]> = [
  [/resumo|summary|abstract|sum[aá]rio/, "resumo_executivo"],
  [/objetivos? espec/, "objetivos_especificos"],
  [/objetiv|aims?\b|objective/, "objetivo_geral"],
  [/\bmetas?\b|milestone|entreg/, "metas"],
  [/metodolog|method|implementa|execu[cç][aã]o|work ?plan|plano de trabalho/, "metodologia"],
  [/cronograma|timeline|schedule/, "cronograma"],
  [/impact/, "impactos"],
  [/resultad|outcome|expected result/, "resultados_esperados"],
  [/or[cç]amento|budget|custo|recursos financeiros/, "orcamento_estimado"],
  [/equipe|team|cons[oó]rcio|consortium|parceri|partner/, "equipe"],
  [/problema|contexto|justificativa|relev[aâ]ncia|excel|state of the art|estado da arte/, "caracterizacao_problema"],
  [/matur|trl/, "maturidade_tecnologica"],
  [/refer[eê]nc|bibliogra/, "referencias"],
];

function campoPorTitulo(titulo: string): string | null {
  const t = titulo.toLowerCase();
  for (const [re, campo] of CAMPO_POR_TITULO) if (re.test(t)) return campo;
  return null;
}

/** Valida o rascunho vindo do cliente ou do modelo (limites de tamanho, campos conhecidos). */
export function sanitizeRascunho(raw: unknown): Rascunho | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, any>;
  const secoes: RascunhoSecao[] = (Array.isArray(r.secoes) ? r.secoes : []).slice(0, 40).map((x: any) => {
    const lim = Number(x?.limite_caracteres);
    const campo = String(x?.campo || "");
    const texto = String(x?.texto || "").slice(0, 60_000);
    return {
      id: String(x?.id || "").slice(0, 20) || novoIdSecao(),
      titulo: String(x?.titulo || "Seção").slice(0, 200),
      orientacao: x?.orientacao ? String(x.orientacao).slice(0, 1500) : null,
      limite_caracteres: Number.isFinite(lim) && lim > 0 ? Math.min(Math.round(lim), 200_000) : null,
      campo: CAMPOS_PROJETO.includes(campo) ? campo : campoPorTitulo(String(x?.titulo || "")),
      texto,
      status: STATUS_SECAO.has(x?.status) ? x.status : texto.trim() ? "escrita" : "pendente",
    };
  });
  const uuidOuNull = (v: unknown) => (UUID_RE.test(String(v || "")) ? String(v) : null);
  return {
    titulo: String(r.titulo || "").slice(0, 300),
    edital_id: uuidOuNull(r.edital_id),
    edital_titulo: r.edital_titulo ? String(r.edital_titulo).slice(0, 300) : null,
    secoes,
    projeto_id: uuidOuNull(r.projeto_id),
    proposta_id: uuidOuNull(r.proposta_id),
  };
}

function normalizarTitulo(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Número estável da fonte (posição na lista da conversa). */
async function numeroDaFonte(
  deps: Deps,
  ctx: Ctx,
  conversaId: string,
  fonteId: string,
  numeroPorFonte: Map<string, number>,
): Promise<number | null> {
  const lista = await deps.repo.listFontes(ctx.userId, conversaId);
  lista.forEach((f, i) => numeroPorFonte.set(f.id, i + 1));
  return numeroPorFonte.get(fonteId) ?? null;
}

const MAX_MEMORIAS = 80;

async function executarFerramenta(
  call: ToolCall,
  deps: Deps,
  ctx: Ctx,
  conversaId: string,
  perfil: PerfilElegibilidade,
  estado: TurnoEstado,
  numeroPorFonte: Map<string, number>,
  pesquisaWeb: boolean,
): Promise<string> {
  const args = parseArgs(call.function.arguments);
  const nome = call.function.name;

  if (nome === "buscar_editais") {
    const consulta = String(args.consulta || "").slice(0, 300);
    const rows = await deps.repo.catalogoEditais();
    const out = buscarNoCatalogo(
      rows,
      {
        consulta,
        uf: args.uf ? String(args.uf) : undefined,
        publico: args.publico ? String(args.publico) : undefined,
        incluir_encerrados: Boolean(args.incluir_encerrados),
        limite: Number(args.limite) || 8,
      },
      perfil,
    );
    for (const e of out) estado.editais.set(e.id, e);
    estado.passos.push({ ferramenta: nome, resumo: `Buscou editais: “${consulta}” (${out.length})` });
    if (!out.length) return JSON.stringify({ resultados: [], aviso: "Nada encontrado. Tente outros termos, sinônimos ou sem filtro de UF." });
    return JSON.stringify({
      resultados: out,
      proximo_passo: "Leia os mais promissores com ler_edital antes de recomendar.",
    });
  }

  if (nome === "ler_edital") {
    const editalId = String(args.edital_id || "").trim();
    if (!UUID_RE.test(editalId)) return JSON.stringify({ erro: "edital_id inválido" });
    const out = await textoEditalFonte(deps.supabase, editalId, EDITAL_MAX_CHARS);
    if (!out.titulo) return JSON.stringify({ erro: "Edital não encontrado no catálogo" });
    // Adiciona como fonte (uma vez por conversa).
    const existentes = await deps.repo.listFontes(ctx.userId, conversaId);
    let fonte = existentes.find((f) => f.edital_id === editalId);
    if (!fonte && existentes.length < MAX_FONTES_POR_CONVERSA) {
      fonte = await deps.repo.insertFonte({
        conversa_id: conversaId,
        user_id: ctx.userId,
        tipo: "edital",
        titulo: out.titulo,
        edital_id: editalId,
      });
      estado.fontesAdicionadas.push(fonte);
    } else if (fonte && !fonte.ativa) {
      await deps.repo.updateFonte(ctx.userId, fonte.id, { ativa: true });
    }
    estado.lidos.add(editalId);
    const n = fonte ? await numeroDaFonte(deps, ctx, conversaId, fonte.id, numeroPorFonte) : null;
    if (estado.rascunho && estado.rascunho.edital_id === editalId && !estado.rascunho.edital_titulo) {
      estado.rascunho.edital_titulo = out.titulo;
      estado.rascunhoAlterado = true;
    }
    estado.passos.push({ ferramenta: nome, resumo: `Leu o edital “${out.titulo}”` });
    return `${n ? `Fonte [${n}] adicionada à conversa. Cite como [${n}, p. X].\n` : ""}${out.texto}`;
  }

  if (nome === "minhas_indicacoes") {
    const faltando = camposFaltando(perfil);
    if (faltando.length) {
      estado.passos.push({ ferramenta: nome, resumo: "Perfil incompleto para indicações" });
      return JSON.stringify({ aviso: `Perfil incompleto (${faltando.join(", ")}). Use buscar_editais e sugira completar o perfil em /perfil/editar.` });
    }
    let rows = await deps.supabase.fetchMyIndicacoes(ctx.userId, 15, null);
    if (!rows.length) {
      await deps.supabase.refreshMyIndicacoes(ctx.userId, 20, null);
      rows = await deps.supabase.fetchMyIndicacoes(ctx.userId, 15, null);
    }
    const out = rows.map((r: any) => ({ ...resumoEdital(r.edital), relevancia: r.score, motivos: r.motivos }));
    for (const e of out) estado.editais.set(e.id, e);
    estado.passos.push({ ferramenta: nome, resumo: `Consultou indicações do perfil (${out.length})` });
    return JSON.stringify({ resultados: out });
  }

  if (nome === "editais_para_projeto") {
    const projetoId = String(args.projeto_id || "").trim();
    if (!UUID_RE.test(projetoId)) return JSON.stringify({ erro: "projeto_id inválido" });
    const criterios = args.criterios_fundacao !== false;
    try {
      const r = await deps.supabase.matchEditaisForProjeto(ctx.userId, projetoId, 10, { criterios });
      const out = r.rows.map((m: any) => ({ ...resumoEdital(m.edital), relevancia: m.score, motivos: m.motivos, alertas: m.alertas }));
      for (const e of out) estado.editais.set(e.id, e);
      estado.passos.push({ ferramenta: nome, resumo: `Cruzou o projeto com o catálogo (${out.length})` });
      return JSON.stringify({ resultados: out, ocultos: r.ocultos, criterios_fundacao: r.criterios });
    } catch (e) {
      return JSON.stringify({ erro: e instanceof Error ? e.message : "Projeto não encontrado" });
    }
  }

  if (nome === "pesquisar_web") {
    if (!pesquisaWeb) return JSON.stringify({ erro: "Pesquisa na web desligada pelo usuário." });
    const consulta = String(args.consulta || "").slice(0, 300);
    try {
      const hits = await searchWeb(deps.config, consulta);
      for (const h of hits) if (!estado.web.some((w) => w.url === h.url)) estado.web.push(h);
      estado.passos.push({ ferramenta: nome, resumo: `Pesquisou na web: “${consulta}” (${hits.length})` });
      return JSON.stringify({ resultados: hits });
    } catch (e) {
      console.warn("[assistente] pesquisar_web:", e instanceof Error ? e.message : e);
      return JSON.stringify({ erro: "Pesquisa na web indisponível no momento." });
    }
  }

  if (nome === "pedir_esclarecimento") {
    const perguntas: Pergunta[] = (Array.isArray(args.perguntas) ? args.perguntas : [])
      .slice(0, 4)
      .map((q: any) => ({
        pergunta: String(q?.pergunta || "").trim().slice(0, 300),
        opcoes: (Array.isArray(q?.opcoes) ? q.opcoes : []).map((o: any) => String(o).trim().slice(0, 120)).filter(Boolean).slice(0, 6),
        multipla: Boolean(q?.multipla),
      }))
      .filter((q: Pergunta) => q.pergunta);
    if (!perguntas.length) return JSON.stringify({ erro: "Informe ao menos uma pergunta." });
    estado.perguntas = perguntas;
    estado.introducaoPerguntas = String(args.introducao || "").trim().slice(0, 400);
    return JSON.stringify({ ok: true, aviso: "Perguntas exibidas. Aguarde a resposta do usuário." });
  }

  if (nome === "lembrar") {
    const fato = String(args.fato || "").replace(/\s+/g, " ").trim().slice(0, 250);
    if (fato.length < 5) return JSON.stringify({ erro: "Fato vazio." });
    const atuais = await deps.repo.listMemoria(ctx.userId, MAX_MEMORIAS + 5);
    if (atuais.some((m) => normalizarTitulo(m.texto) === normalizarTitulo(fato))) return JSON.stringify({ ok: true, aviso: "Já estava na memória." });
    await deps.repo.insertMemoria({ user_id: ctx.userId, texto: fato, origem: "ia", conversa_id: conversaId });
    // Mantém a memória enxuta: descarta as mais antigas.
    for (const velha of atuais.slice(MAX_MEMORIAS - 1)) await deps.repo.deleteMemoria(ctx.userId, velha.id);
    estado.passos.push({ ferramenta: nome, resumo: `Memorizou: “${fato.slice(0, 80)}${fato.length > 80 ? "…" : ""}”` });
    return JSON.stringify({ ok: true });
  }

  if (nome === "usar_projeto") {
    const projetoId = String(args.projeto_id || "").trim();
    if (!UUID_RE.test(projetoId)) return JSON.stringify({ erro: "projeto_id inválido" });
    const projeto = await deps.supabase.getProjetoForUser(ctx.userId, projetoId);
    if (!projeto) return JSON.stringify({ erro: "Projeto não encontrado" });
    const existentes = await deps.repo.listFontes(ctx.userId, conversaId);
    let fonte = existentes.find((f) => f.projeto_id === projetoId);
    if (!fonte && existentes.length < MAX_FONTES_POR_CONVERSA) {
      fonte = await deps.repo.insertFonte({
        conversa_id: conversaId,
        user_id: ctx.userId,
        tipo: "projeto",
        titulo: String(projeto.titulo || "Projeto"),
        projeto_id: projetoId,
      });
      estado.fontesAdicionadas.push(fonte);
    } else if (fonte && !fonte.ativa) {
      await deps.repo.updateFonte(ctx.userId, fonte.id, { ativa: true });
    }
    const n = fonte ? await numeroDaFonte(deps, ctx, conversaId, fonte.id, numeroPorFonte) : null;
    estado.passos.push({ ferramenta: nome, resumo: `Usou o projeto “${String(projeto.titulo || "").slice(0, 60)}”` });
    return `${n ? `Fonte [${n}] adicionada.\n` : ""}${textoProjeto(projeto)}`;
  }

  if (nome === "adicionar_fonte_web") {
    if (!pesquisaWeb) return JSON.stringify({ erro: "Pesquisa na web desligada pelo usuário." });
    try {
      const pagina = await extrairPaginaWeb(deps.config, String(args.url || ""));
      const existentes = await deps.repo.listFontes(ctx.userId, conversaId);
      let fonte = existentes.find((f) => f.url === pagina.url);
      if (!fonte) {
        if (existentes.length >= MAX_FONTES_POR_CONVERSA) return JSON.stringify({ erro: "Limite de fontes da conversa atingido." });
        fonte = await deps.repo.insertFonte({
          conversa_id: conversaId,
          user_id: ctx.userId,
          tipo: "web",
          titulo: pagina.titulo,
          url: pagina.url,
          conteudo: pagina.texto,
        });
        estado.fontesAdicionadas.push(fonte);
      }
      const n = await numeroDaFonte(deps, ctx, conversaId, fonte.id, numeroPorFonte);
      estado.webLidas.add(pagina.url);
      estado.webLidas.add(String(args.url || ""));
      estado.passos.push({ ferramenta: nome, resumo: `Leu a página “${pagina.titulo.slice(0, 60)}”` });
      return `${n ? `Fonte [${n}] adicionada (cite como [${n}]).\n` : ""}URL: ${pagina.url}\n${pagina.texto.slice(0, 120_000)}`;
    } catch (e) {
      return JSON.stringify({ erro: e instanceof Error ? e.message : "Não foi possível ler a página." });
    }
  }

  if (nome === "definir_estrutura") {
    const anterior = estado.rascunho;
    const porTitulo = new Map((anterior?.secoes || []).map((sec) => [normalizarTitulo(sec.titulo), sec]));
    let editalId = UUID_RE.test(String(args.edital_id || "")) ? String(args.edital_id) : anterior?.edital_id ?? null;
    let editalTituloFonte: string | null = null;
    if (!editalId) {
      // Um único edital nas fontes ativas: é o alvo.
      const editaisFonte = (await deps.repo.listFontes(ctx.userId, conversaId)).filter((f) => f.tipo === "edital" && f.ativa && f.edital_id);
      if (editaisFonte.length === 1) {
        editalId = editaisFonte[0].edital_id;
        editalTituloFonte = editaisFonte[0].titulo;
      }
    }
    const novo = sanitizeRascunho({
      titulo: String(args.titulo || anterior?.titulo || ""),
      edital_id: editalId,
      edital_titulo: editalTituloFonte ?? (editalId && editalId === anterior?.edital_id ? anterior?.edital_titulo : null),
      projeto_id: anterior?.projeto_id ?? null,
      proposta_id: anterior?.proposta_id ?? null,
      secoes: (Array.isArray(args.secoes) ? args.secoes : []).map((x: any) => {
        const velho = porTitulo.get(normalizarTitulo(String(x?.titulo || "")));
        return { ...x, id: velho?.id, texto: velho?.texto || "", status: velho?.status };
      }),
    });
    if (!novo || !novo.secoes.length) return JSON.stringify({ erro: "Informe as seções." });
    if (novo.edital_id && !novo.edital_titulo) {
      const ed = estado.editais.get(novo.edital_id);
      const fonte = ed ? null : (await deps.repo.listFontes(ctx.userId, conversaId)).find((f) => f.edital_id === novo.edital_id);
      novo.edital_titulo = ed?.titulo ?? fonte?.titulo ?? null;
    }
    estado.rascunho = novo;
    estado.rascunhoAlterado = true;
    estado.passos.push({ ferramenta: nome, resumo: `Montou a estrutura (${novo.secoes.length} seções)` });
    return JSON.stringify({ ok: true, secoes: novo.secoes.map((sec) => ({ id: sec.id, titulo: sec.titulo, limite_caracteres: sec.limite_caracteres })) });
  }

  if (nome === "escrever_secao") {
    const texto = String(args.texto || "").trim();
    if (!texto) return JSON.stringify({ erro: "Texto vazio." });
    if (!estado.rascunho) {
      estado.rascunho = { titulo: "", edital_id: null, edital_titulo: null, secoes: [], projeto_id: null, proposta_id: null };
    }
    const alvo = String(args.secao || "").trim();
    let sec =
      estado.rascunho.secoes.find((x) => x.id === alvo) ||
      estado.rascunho.secoes.find((x) => normalizarTitulo(x.titulo) === normalizarTitulo(alvo));
    if (!sec) {
      sec = { id: novoIdSecao(), titulo: alvo.slice(0, 200) || "Seção", orientacao: null, limite_caracteres: null, campo: null, texto: "", status: "pendente" };
      estado.rascunho.secoes.push(sec);
    }
    const reescrita = Boolean(sec.texto.trim());
    sec.texto = texto.slice(0, 60_000);
    sec.status = reescrita ? "revisada" : "escrita";
    estado.rascunhoAlterado = true;
    const n = sec.texto.length;
    const lim = sec.limite_caracteres;
    estado.passos.push({ ferramenta: nome, resumo: `${reescrita ? "Reescreveu" : "Escreveu"} “${sec.titulo.slice(0, 60)}”` });
    return JSON.stringify({
      ok: true,
      secao: sec.titulo,
      caracteres: n,
      limite: lim,
      dentro_do_limite: lim ? n <= lim : null,
      aviso: lim && n > lim ? `Passou ${n - lim} caracteres do limite: reescreva mais curto.` : undefined,
    });
  }

  return JSON.stringify({ erro: `Ferramenta desconhecida: ${nome}` });
}

// ---------------------------------------------------------------------------
// Turno de conversa

function tituloDaPergunta(msg: string): string {
  const s = msg.replace(/\s+/g, " ").trim();
  return s.length > 60 ? `${s.slice(0, 57).trimEnd()}…` : s || "Nova conversa";
}

/**
 * Rede de segurança: o modelo às vezes escreve as perguntas no texto (lista de "pergunta?" com opções em
 * subitens) em vez de chamar pedir_esclarecimento. Converte para o formato com botões.
 */
export function extrairPerguntasDoTexto(md: string): { introducao: string; perguntas: Pergunta[] } | null {
  const linhas = md.split("\n");
  const perguntas: Pergunta[] = [];
  let introducao: string[] = [];
  let atual: Pergunta | null = null;
  let viuPergunta = false;
  const limpar = (t: string) => t.replace(/\*\*|__|`/g, "").replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "").trim();
  for (const bruta of linhas) {
    if (!bruta.trim()) continue;
    const indent = bruta.match(/^\s*/)?.[0].length ?? 0;
    const ehItem = /^\s*(?:[-*•]|\d+[.)])\s+/.test(bruta);
    const texto = limpar(bruta);
    if (texto.endsWith("?") && (indent < 2 || !atual)) {
      atual = { pergunta: texto.slice(0, 300), opcoes: [], multipla: false };
      perguntas.push(atual);
      viuPergunta = true;
      continue;
    }
    if (atual && ehItem && indent >= 2) {
      if (atual.opcoes.length < 6) atual.opcoes.push(texto.slice(0, 120));
      continue;
    }
    if (!viuPergunta) introducao.push(bruta);
    else if (!ehItem) {
      // Texto depois das perguntas (ex.: "Com isso, consigo…") encerra o bloco.
      atual = null;
    }
  }
  if (perguntas.length < 2 || perguntas.length > 6) return null;
  return {
    introducao: introducao.join("\n").trim() || "Para achar o melhor edital, preciso de algumas informações:",
    perguntas: perguntas.slice(0, 4),
  };
}

export async function responderMensagem(
  deps: Deps,
  ctx: Ctx,
  conversaId: string,
  mensagem: string,
): Promise<{ status: number; body: any }> {
  const conversa = await deps.repo.getConversa(ctx.userId, conversaId);
  if (!conversa) return { status: 404, body: { error: "Conversa não encontrada" } };

  const anteriores = await deps.repo.listMensagens(conversaId, HISTORICO_MAX_MENSAGENS);
  if (!anteriores.length && conversa.titulo === "Nova conversa") {
    await deps.repo.updateConversa(ctx.userId, conversaId, { titulo: tituloDaPergunta(mensagem) });
  }

  const perfil = perfilFromProfileRow(ctx.profile);
  const [projetos, fontesPrompt, memorias] = await Promise.all([
    deps.supabase.listProjetosForUser(ctx.userId).catch(() => [] as any[]),
    montarFontesPrompt(deps, ctx, conversaId),
    deps.repo.listMemoria(ctx.userId, 40).catch(() => [] as AssistenteMemoria[]),
  ]);
  const rascunhoInicial = sanitizeRascunho(conversa.rascunho);
  const hoje = new Date().toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "long", year: "numeric" });
  const system = buildAssistenteSystemPrompt({
    hoje,
    perfil: perfilParaPrompt(perfil),
    perfilFaltando: camposFaltando(perfil),
    userType: String(ctx.profile?.user_type || "pesquisador"),
    projetos: resumoProjetos(projetos),
    memoria: memorias
      .slice()
      .reverse()
      .map((m) => `- ${m.origem === "feedback" ? "[feedback] " : ""}${m.texto}`)
      .join("\n"),
    rascunho: rascunhoParaPrompt(rascunhoInicial),
    fontes: fontesPrompt.bloco,
    temFontes: fontesPrompt.fontes.length > 0,
    pesquisaWeb: conversa.pesquisa_web,
  });

  const messages: ToolChatMessage[] = [
    { role: "system", content: system },
    ...anteriores.map((m) => ({ role: m.role, content: m.content.slice(0, 12_000) }) as ToolChatMessage),
    { role: "user", content: mensagem },
  ];
  while (messages.length > 1 && messages[1].role === "assistant") messages.splice(1, 1);

  // Uma rodada de perguntas por vez: logo depois de perguntar, segue com o que tem.
  const ultimaAnterior = anteriores[anteriores.length - 1];
  const acabouDePerguntar = ultimaAnterior?.role === "assistant" && Array.isArray(ultimaAnterior.metadata?.perguntas) && ultimaAnterior.metadata.perguntas.length > 0;
  if (acabouDePerguntar) {
    messages[0] = {
      role: "system",
      content: `${system}\n\n=== Importante nesta vez ===\nVocê acabou de fazer perguntas e o usuário respondeu. NÃO faça novas perguntas agora: siga com o que tem (busque, leia, estruture, escreva) e marque lacunas com [preencher: …]. Se algo crítico continuar faltando, mencione em uma linha no final.`,
    };
  }
  const tools = toolDefs(conversa.pesquisa_web, !acabouDePerguntar);
  const estado: TurnoEstado = {
    editais: new Map(),
    web: [],
    passos: [],
    fontesAdicionadas: [],
    perguntas: null,
    introducaoPerguntas: "",
    rascunho: rascunhoInicial,
    rascunhoAlterado: false,
    lidos: new Set(),
    webLidas: new Set(),
  };
  // Editais que já são fontes ativas contam como lidos (o texto integral está no prompt).
  for (const f of await deps.repo.listFontes(ctx.userId, conversaId)) {
    if (f.tipo === "edital" && f.ativa && f.edital_id) estado.lidos.add(f.edital_id);
    if (f.tipo === "web" && f.url) estado.webLidas.add(f.url);
  }
  let cobrouLeitura = false;
  const model = assistenteModel();
  let resposta = "";
  let tokensIn = 0;
  let tokensOut = 0;

  for (let rodada = 0; rodada <= MAX_RODADAS_FERRAMENTAS; rodada++) {
    const ultima = rodada === MAX_RODADAS_FERRAMENTAS;
    const out = await openRouterChatTools(messages, tools, {
      model,
      maxTokens: 8000,
      temperature: 0.3,
      timeoutMs: 150_000,
      toolChoice: ultima ? "none" : "auto",
    });
    tokensIn += out.usage?.promptTokens || 0;
    tokensOut += out.usage?.completionTokens || 0;
    if (!out.toolCalls.length || ultima) {
      // O modelo tende a recomendar só pelo resumo do catálogo: cobra a leitura uma vez.
      const naoLidos = [...estado.editais.keys()].filter((id) => out.content.includes(id) && !estado.lidos.has(id));
      const webNaoLidas = conversa.pesquisa_web
        ? estado.web.filter((w) => out.content.includes(w.url) && !estado.webLidas.has(w.url)).slice(0, 2)
        : [];
      if (!ultima && !cobrouLeitura && (naoLidos.length || webNaoLidas.length)) {
        cobrouLeitura = true;
        messages.push({ role: "assistant", content: out.content || "" });
        messages.push({
          role: "user",
          content:
            "[verificação automática] Antes de me recomendar, leia por inteiro o que você citou: " +
            (naoLidos.length ? "ler_edital nos editais do catálogo (no máximo 3, os mais promissores)" : "") +
            (naoLidos.length && webNaoLidas.length ? " e " : "") +
            (webNaoLidas.length ? `adicionar_fonte_web nas páginas ${webNaoLidas.map((w) => w.url).join(" , ")}` : "") +
            ". Confira no texto integral se eu sou elegível, o prazo, o valor e os itens financiáveis. Descarte o que não serve e responda de novo, sem mencionar esta verificação e sem me perguntar se deve ler.",
        });
        estado.passos.push({ ferramenta: "verificacao", resumo: "Conferindo os editais no texto integral" });
        continue;
      }
      resposta = out.content;
      break;
    }
    messages.push({ role: "assistant", content: out.content || null, tool_calls: out.toolCalls });
    const resultados = await Promise.all(
      out.toolCalls.map((call) =>
        executarFerramenta(call, deps, ctx, conversaId, perfil, estado, fontesPrompt.numeroPorFonte, conversa.pesquisa_web).catch(
          (e) => {
            console.warn(`[assistente] ferramenta ${call.function.name}:`, e instanceof Error ? e.message : e);
            return JSON.stringify({ erro: "Falha ao executar a ferramenta." });
          },
        ),
      ),
    );
    out.toolCalls.forEach((call, i) => messages.push({ role: "tool", tool_call_id: call.id, content: resultados[i] }));
    if (estado.perguntas) {
      // A vez passa para o usuário: as perguntas aparecem como botões abaixo do texto.
      resposta = out.content || estado.introducaoPerguntas || "Para achar o melhor caminho, preciso de algumas informações:";
      break;
    }
  }
  console.log(
    `[assistente] conversa=${conversaId} model=${model} in=${tokensIn} out=${tokensOut} passos=${estado.passos.map((p) => p.ferramenta).join(",")}`,
  );

  resposta = resposta || "Não consegui gerar uma resposta agora. Tente reformular a pergunta.";
  if (!estado.perguntas && !estado.passos.length && !acabouDePerguntar) {
    const extraidas = extrairPerguntasDoTexto(resposta);
    if (extraidas) {
      estado.perguntas = extraidas.perguntas;
      resposta = extraidas.introducao;
    }
  }

  // Cartões: editais que a resposta cita pelo link interno.
  const citados = estado.perguntas ? [] : [...estado.editais.values()].filter((e) => resposta.includes(e.id));
  const fontesCitacao: FonteNoPrompt[] = [...fontesPrompt.fontes];
  for (const f of estado.fontesAdicionadas) {
    const n = fontesPrompt.numeroPorFonte.get(f.id);
    if (n && !fontesCitacao.some((x) => x.id === n)) fontesCitacao.push({ id: n, nome: f.titulo, paginas: null });
  }
  const webCitados = estado.web.filter((w) => resposta.includes(w.url));
  // A pergunta só é gravada com a resposta: se a IA falhar, o usuário reenvia sem duplicar.
  const msgUsuario = await deps.repo.insertMensagem({ conversa_id: conversaId, role: "user", content: mensagem });
  const msgAssistente = await deps.repo.insertMensagem({
    conversa_id: conversaId,
    role: "assistant",
    content: resposta,
    metadata: {
      editais: citados,
      web: (webCitados.length ? webCitados : estado.web).slice(0, 10),
      fontes: fontesCitacao,
      passos: estado.passos.filter((p) => p.ferramenta !== "verificacao"),
      ...(estado.perguntas ? { perguntas: estado.perguntas } : {}),
      ...(estado.rascunhoAlterado ? { rascunho_alterado: true } : {}),
    },
  });
  const conversaAtual = await deps.repo.updateConversa(ctx.userId, conversaId, {
    touch: true,
    ...(estado.rascunhoAlterado ? { rascunho: estado.rascunho } : {}),
  });
  const fontes = await deps.repo.listFontes(ctx.userId, conversaId);

  return {
    status: 200,
    body: { mensagem_usuario: msgUsuario, mensagem: msgAssistente, fontes, conversa: conversaAtual },
  };
}

// ---------------------------------------------------------------------------
// Use cases HTTP

export type AssistenteUseCases = {
  listConversas(req: Request, ctx: Ctx): Promise<{ status: number; body: any }>;
  createConversa(req: Request, ctx: Ctx): Promise<{ status: number; body: any }>;
  getConversa(req: Request, ctx: Ctx): Promise<{ status: number; body: any }>;
  patchConversa(req: Request, ctx: Ctx): Promise<{ status: number; body: any }>;
  deleteConversa(req: Request, ctx: Ctx): Promise<{ status: number; body: any }>;
  enviarMensagem(req: Request, ctx: Ctx): Promise<{ status: number; body: any }>;
  uploadFonte(req: Request, ctx: Ctx): Promise<{ status: number; body: any }>;
  addEditalFonte(req: Request, ctx: Ctx): Promise<{ status: number; body: any }>;
  addNota(req: Request, ctx: Ctx): Promise<{ status: number; body: any }>;
  patchFonte(req: Request, ctx: Ctx): Promise<{ status: number; body: any }>;
  deleteFonte(req: Request, ctx: Ctx): Promise<{ status: number; body: any }>;
  addProjetoFonte(req: Request, ctx: Ctx): Promise<{ status: number; body: any }>;
  addWebFonte(req: Request, ctx: Ctx): Promise<{ status: number; body: any }>;
  buscarWeb(req: Request, ctx: Ctx): Promise<{ status: number; body: any }>;
  listMemoria(req: Request, ctx: Ctx): Promise<{ status: number; body: any }>;
  addMemoria(req: Request, ctx: Ctx): Promise<{ status: number; body: any }>;
  deleteMemoria(req: Request, ctx: Ctx): Promise<{ status: number; body: any }>;
  feedbackMensagem(req: Request, ctx: Ctx): Promise<{ status: number; body: any }>;
};

function idParam(req: Request, name = "id"): string | null {
  const id = String((req.params as any)?.[name] || "").trim();
  return UUID_RE.test(id) ? id : null;
}

function body(req: Request): Record<string, any> {
  const b = (req as any).body;
  return b && typeof b === "object" && !Array.isArray(b) ? b : {};
}

export function buildAssistenteUseCases(deps: Deps): AssistenteUseCases {
  const conversaDoUsuario = async (req: Request, ctx: Ctx) => {
    const id = idParam(req);
    if (!id) return null;
    return deps.repo.getConversa(ctx.userId, id);
  };

  return {
    async listConversas(_req, ctx) {
      try {
        return { status: 200, body: { rows: await deps.repo.listConversas(ctx.userId) } };
      } catch (e) {
        return errorResponse(e, "assistente.listConversas");
      }
    },

    async createConversa(req, ctx) {
      const b = body(req);
      try {
        const row = await deps.repo.createConversa(ctx.userId, {
          titulo: b.titulo ? String(b.titulo) : undefined,
          pesquisa_web: Boolean(b.pesquisa_web),
        });
        return { status: 201, body: { row } };
      } catch (e) {
        return errorResponse(e, "assistente.createConversa");
      }
    },

    async getConversa(req, ctx) {
      try {
        const conversa = await conversaDoUsuario(req, ctx);
        if (!conversa) return { status: 404, body: { error: "Conversa não encontrada" } };
        const [mensagens, fontes] = await Promise.all([
          deps.repo.listMensagens(conversa.id),
          deps.repo.listFontes(ctx.userId, conversa.id),
        ]);
        return { status: 200, body: { conversa, mensagens, fontes } };
      } catch (e) {
        return errorResponse(e, "assistente.getConversa");
      }
    },

    async patchConversa(req, ctx) {
      const id = idParam(req);
      if (!id) return { status: 400, body: { error: "id inválido" } };
      const b = body(req);
      const patch: { titulo?: string; pesquisa_web?: boolean; rascunho?: Rascunho | null } = {};
      if (typeof b.titulo === "string" && b.titulo.trim()) patch.titulo = b.titulo.trim();
      if (typeof b.pesquisa_web === "boolean") patch.pesquisa_web = b.pesquisa_web;
      // Rascunho: o usuário edita seções no painel, inicia o fluxo ({}) ou descarta (null).
      if (b.rascunho === null) patch.rascunho = null;
      else if (b.rascunho && typeof b.rascunho === "object") patch.rascunho = sanitizeRascunho(b.rascunho);
      if (!Object.keys(patch).length) return { status: 400, body: { error: "Nada para alterar." } };
      try {
        const row = await deps.repo.updateConversa(ctx.userId, id, patch);
        return row ? { status: 200, body: { row } } : { status: 404, body: { error: "Conversa não encontrada" } };
      } catch (e) {
        return errorResponse(e, "assistente.patchConversa");
      }
    },

    async deleteConversa(req, ctx) {
      const id = idParam(req);
      if (!id) return { status: 400, body: { error: "id inválido" } };
      try {
        await deps.repo.deleteConversa(ctx.userId, id);
        return { status: 200, body: { ok: true } };
      } catch (e) {
        return errorResponse(e, "assistente.deleteConversa");
      }
    },

    async enviarMensagem(req, ctx) {
      const id = idParam(req);
      if (!id) return { status: 400, body: { error: "id inválido" } };
      const mensagem = String(body(req).message || "").trim().slice(0, 8000);
      if (!mensagem) return { status: 400, body: { error: "Escreva uma mensagem." } };
      try {
        return await responderMensagem(deps, ctx, id, mensagem);
      } catch (e) {
        return aiErrorResponse(e, "assistente.enviarMensagem", 502);
      }
    },

    async uploadFonte(req, ctx) {
      const conversa = await conversaDoUsuario(req, ctx);
      if (!conversa) return { status: 404, body: { error: "Conversa não encontrada" } };
      const file = (req as any).file as { buffer?: Buffer; originalname?: string; mimetype?: string } | undefined;
      if (!file?.buffer?.length) return { status: 400, body: { error: "Envie um arquivo." } };
      const existentes = await deps.repo.listFontes(ctx.userId, conversa.id);
      if (existentes.length >= MAX_FONTES_POR_CONVERSA) {
        return { status: 400, body: { error: `Limite de ${MAX_FONTES_POR_CONVERSA} fontes por conversa.` } };
      }
      const nome = String(file.originalname || "documento").slice(0, 200);
      let extraido: Awaited<ReturnType<typeof extrairTextoDocumento>>;
      try {
        extraido = await extrairTextoDocumento({ buffer: new Uint8Array(file.buffer), nome, mime: String(file.mimetype || "") });
      } catch (e) {
        return errorResponse(e, "assistente.uploadFonte", 400);
      }
      if (extraido.texto.length < 30) {
        return {
          status: 422,
          body: {
            error:
              extraido.tipo === "pdf"
                ? "Não conseguimos ler texto neste PDF. Se for uma digitalização, envie a versão com texto selecionável."
                : "O arquivo não tem texto suficiente.",
          },
        };
      }
      try {
        const fonte = await deps.repo.insertFonte({
          conversa_id: conversa.id,
          user_id: ctx.userId,
          tipo: "upload",
          titulo: nome.replace(/\.[a-z0-9]+$/i, ""),
          arquivo_nome: nome,
          mime: file.mimetype || null,
          conteudo: extraido.texto,
        });
        await deps.repo.updateConversa(ctx.userId, conversa.id, { touch: true });
        return {
          status: 201,
          body: {
            fonte,
            truncado: extraido.truncado,
            aviso: extraido.truncado
              ? `O documento é muito longo: usamos os primeiros ${DOCUMENTO_MAX_CHARS.toLocaleString("pt-BR")} caracteres.`
              : undefined,
          },
        };
      } catch (e) {
        return errorResponse(e, "assistente.uploadFonte");
      }
    },

    async addEditalFonte(req, ctx) {
      const conversa = await conversaDoUsuario(req, ctx);
      if (!conversa) return { status: 404, body: { error: "Conversa não encontrada" } };
      const editalId = String(body(req).edital_id || "").trim();
      if (!UUID_RE.test(editalId)) return { status: 400, body: { error: "edital_id inválido" } };
      try {
        const existentes = await deps.repo.listFontes(ctx.userId, conversa.id);
        const ja = existentes.find((f) => f.edital_id === editalId);
        if (ja) {
          const fonte = ja.ativa ? ja : await deps.repo.updateFonte(ctx.userId, ja.id, { ativa: true });
          return { status: 200, body: { fonte } };
        }
        if (existentes.length >= MAX_FONTES_POR_CONVERSA) {
          return { status: 400, body: { error: `Limite de ${MAX_FONTES_POR_CONVERSA} fontes por conversa.` } };
        }
        const doc = await deps.supabase.fetchEditalDocumento(editalId);
        if (!doc) return { status: 404, body: { error: "Edital não encontrado" } };
        const fonte = await deps.repo.insertFonte({
          conversa_id: conversa.id,
          user_id: ctx.userId,
          tipo: "edital",
          titulo: String(doc.edital.titulo || "Edital"),
          edital_id: editalId,
        });
        return { status: 201, body: { fonte } };
      } catch (e) {
        return errorResponse(e, "assistente.addEditalFonte");
      }
    },

    async addNota(req, ctx) {
      const conversa = await conversaDoUsuario(req, ctx);
      if (!conversa) return { status: 404, body: { error: "Conversa não encontrada" } };
      const b = body(req);
      const conteudo = String(b.conteudo || "").trim().slice(0, 100_000);
      if (!conteudo) return { status: 400, body: { error: "A nota está vazia." } };
      const titulo = String(b.titulo || "").trim() || tituloDaPergunta(conteudo.replace(/[#*_>`]/g, ""));
      try {
        const existentes = await deps.repo.listFontes(ctx.userId, conversa.id);
        if (existentes.length >= MAX_FONTES_POR_CONVERSA) {
          return { status: 400, body: { error: `Limite de ${MAX_FONTES_POR_CONVERSA} fontes por conversa.` } };
        }
        const fonte = await deps.repo.insertFonte({
          conversa_id: conversa.id,
          user_id: ctx.userId,
          tipo: "nota",
          titulo,
          conteudo,
        });
        return { status: 201, body: { fonte } };
      } catch (e) {
        return errorResponse(e, "assistente.addNota");
      }
    },

    async patchFonte(req, ctx) {
      const id = idParam(req);
      if (!id) return { status: 400, body: { error: "id inválido" } };
      const b = body(req);
      const patch: { ativa?: boolean; titulo?: string } = {};
      if (typeof b.ativa === "boolean") patch.ativa = b.ativa;
      if (typeof b.titulo === "string" && b.titulo.trim()) patch.titulo = b.titulo.trim();
      try {
        const fonte = await deps.repo.updateFonte(ctx.userId, id, patch);
        return fonte ? { status: 200, body: { fonte } } : { status: 404, body: { error: "Fonte não encontrada" } };
      } catch (e) {
        return errorResponse(e, "assistente.patchFonte");
      }
    },

    async addProjetoFonte(req, ctx) {
      const conversa = await conversaDoUsuario(req, ctx);
      if (!conversa) return { status: 404, body: { error: "Conversa não encontrada" } };
      const projetoId = String(body(req).projeto_id || "").trim();
      if (!UUID_RE.test(projetoId)) return { status: 400, body: { error: "projeto_id inválido" } };
      try {
        const projeto = await deps.supabase.getProjetoForUser(ctx.userId, projetoId);
        if (!projeto) return { status: 404, body: { error: "Projeto não encontrado" } };
        const existentes = await deps.repo.listFontes(ctx.userId, conversa.id);
        const ja = existentes.find((f) => f.projeto_id === projetoId);
        if (ja) {
          const fonte = ja.ativa ? ja : await deps.repo.updateFonte(ctx.userId, ja.id, { ativa: true });
          return { status: 200, body: { fonte } };
        }
        if (existentes.length >= MAX_FONTES_POR_CONVERSA) {
          return { status: 400, body: { error: `Limite de ${MAX_FONTES_POR_CONVERSA} fontes por conversa.` } };
        }
        const fonte = await deps.repo.insertFonte({
          conversa_id: conversa.id,
          user_id: ctx.userId,
          tipo: "projeto",
          titulo: String(projeto.titulo || "Projeto"),
          projeto_id: projetoId,
        });
        return { status: 201, body: { fonte } };
      } catch (e) {
        return errorResponse(e, "assistente.addProjetoFonte");
      }
    },

    async addWebFonte(req, ctx) {
      const conversa = await conversaDoUsuario(req, ctx);
      if (!conversa) return { status: 404, body: { error: "Conversa não encontrada" } };
      const url = String(body(req).url || "").trim();
      try {
        const existentes = await deps.repo.listFontes(ctx.userId, conversa.id);
        if (existentes.length >= MAX_FONTES_POR_CONVERSA) {
          return { status: 400, body: { error: `Limite de ${MAX_FONTES_POR_CONVERSA} fontes por conversa.` } };
        }
        let pagina: Awaited<ReturnType<typeof extrairPaginaWeb>>;
        try {
          pagina = await extrairPaginaWeb(deps.config, url);
        } catch (e) {
          return { status: 422, body: { error: e instanceof Error ? e.message : "Não foi possível ler a página." } };
        }
        const ja = existentes.find((f) => f.url === pagina.url);
        if (ja) return { status: 200, body: { fonte: ja } };
        const fonte = await deps.repo.insertFonte({
          conversa_id: conversa.id,
          user_id: ctx.userId,
          tipo: "web",
          titulo: pagina.titulo,
          url: pagina.url,
          conteudo: pagina.texto,
        });
        return { status: 201, body: { fonte, aviso: pagina.truncado ? "Página longa: usamos o começo dela." : undefined } };
      } catch (e) {
        return errorResponse(e, "assistente.addWebFonte");
      }
    },

    async buscarWeb(req, _ctx) {
      const consulta = String(body(req).consulta || "").trim().slice(0, 300);
      if (!consulta) return { status: 400, body: { error: "Digite o que buscar." } };
      try {
        return { status: 200, body: { resultados: await searchWeb(deps.config, consulta) } };
      } catch (e) {
        return errorResponse(e, "assistente.buscarWeb", 503);
      }
    },

    async listMemoria(_req, ctx) {
      try {
        return { status: 200, body: { rows: await deps.repo.listMemoria(ctx.userId, MAX_MEMORIAS) } };
      } catch (e) {
        return errorResponse(e, "assistente.listMemoria");
      }
    },

    async addMemoria(req, ctx) {
      const texto = String(body(req).texto || "").replace(/\s+/g, " ").trim().slice(0, 300);
      if (texto.length < 3) return { status: 400, body: { error: "Escreva o que o assistente deve lembrar." } };
      try {
        const row = await deps.repo.insertMemoria({ user_id: ctx.userId, texto, origem: "usuario" });
        return { status: 201, body: { row } };
      } catch (e) {
        return errorResponse(e, "assistente.addMemoria");
      }
    },

    async deleteMemoria(req, ctx) {
      const id = idParam(req);
      if (!id) return { status: 400, body: { error: "id inválido" } };
      try {
        await deps.repo.deleteMemoria(ctx.userId, id);
        return { status: 200, body: { ok: true } };
      } catch (e) {
        return errorResponse(e, "assistente.deleteMemoria");
      }
    },

    async feedbackMensagem(req, ctx) {
      const id = idParam(req);
      if (!id) return { status: 400, body: { error: "id inválido" } };
      const b = body(req);
      const valor = b.valor === 1 || b.valor === -1 ? b.valor : b.valor === null ? null : undefined;
      if (valor === undefined) return { status: 400, body: { error: "valor deve ser 1, -1 ou null" } };
      try {
        const msg = await deps.repo.getMensagem(id);
        if (!msg || msg.role !== "assistant") return { status: 404, body: { error: "Mensagem não encontrada" } };
        const conversa = await deps.repo.getConversa(ctx.userId, msg.conversa_id);
        if (!conversa) return { status: 404, body: { error: "Mensagem não encontrada" } };
        await deps.repo.setFeedback(id, valor);
        // O comentário vira memória: o assistente leva isso para as próximas respostas.
        const comentario = String(b.comentario || "").replace(/\s+/g, " ").trim().slice(0, 300);
        let memoria: AssistenteMemoria | null = null;
        if (comentario) {
          const sobre = msg.content.replace(/[#*_>`\[\]]/g, "").replace(/\s+/g, " ").slice(0, 80);
          memoria = await deps.repo.insertMemoria({
            user_id: ctx.userId,
            texto: `${valor === -1 ? "Não gostou" : "Gostou"} de uma resposta (“${sobre}…”): ${comentario}`,
            origem: "feedback",
            conversa_id: conversa.id,
          });
        }
        return { status: 200, body: { ok: true, memoria } };
      } catch (e) {
        return errorResponse(e, "assistente.feedbackMensagem");
      }
    },

    async deleteFonte(req, ctx) {
      const id = idParam(req);
      if (!id) return { status: 400, body: { error: "id inválido" } };
      try {
        await deps.repo.deleteFonte(ctx.userId, id);
        return { status: 200, body: { ok: true } };
      } catch (e) {
        return errorResponse(e, "assistente.deleteFonte");
      }
    },
  };
}

export type { AssistenteFonte };
