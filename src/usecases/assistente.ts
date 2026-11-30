import type { Request } from "express";
import type { AppConfig } from "../config.js";
import type { SupabaseGateway } from "../infra/gateways.js";
import { editalIndicacaoDeadline } from "../infra/gateways.js";
import type { AssistenteFonte, AssistenteFonteResumo, AssistenteRepo } from "../infra/assistenteRepo.js";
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
const MAX_RODADAS_FERRAMENTAS = 5;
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
    } else {
      texto = String(textoPorId.get(f.id)?.conteudo || "");
    }
    if (texto.length > restante) texto = `${texto.slice(0, Math.max(0, restante))}\n(…cortado: limite de contexto)`;
    restante -= texto.length;
    const tipoLabel = f.tipo === "edital" ? "edital do catálogo" : f.tipo === "nota" ? "nota do usuário" : "documento enviado pelo usuário";
    partes.push(`<fonte id="${n}" tipo="${tipoLabel}" nome="${f.titulo.replace(/"/g, "'")}">\n${texto}\n</fonte>`);
    fontes.push({ id: n, nome: f.titulo, paginas });
    if (restante <= 0) break;
  }
  return { bloco: partes.join("\n\n"), fontes, numeroPorFonte };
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
  fontes: string;
  temFontes: boolean;
  pesquisaWeb: boolean;
}): string {
  return [
    "Você é o Assistente do Origem.Lab, plataforma brasileira de editais de fomento (FINEP, CNPq, CAPES, FAPs,",
    "BNDES, Sebrae, EMBRAPII etc.). Você trabalha como um analista de projetos sênior ao lado do usuário, com dois objetivos:",
    "(1) encontrar o edital certo para ele e (2) escrever com ele (propostas, resumos, justificativas, cartas, respostas a itens do formulário).",
    "",
    `Data de hoje: ${input.hoje}.`,
    "",
    "## Como encontrar editais",
    "- Use a ferramenta buscar_editais (catálogo do Origem.Lab) sempre que o usuário quiser oportunidades. Faça mais de uma busca",
    "  com termos diferentes (sinônimos, área, tipo de apoio) quando a primeira trouxer pouco. Use minhas_indicacoes e",
    "  editais_para_projeto quando fizer sentido.",
    "- Se faltar algo essencial para recomendar (tema do projeto, se é pessoa/ICT ou empresa, estado, valor necessário,",
    "  prazo), pergunte em no máximo 2–3 perguntas objetivas — mas, se der para buscar já, busque e pergunte depois.",
    "- OBRIGATÓRIO: antes de recomendar, chame ler_edital nos 1–3 editais mais promissores (pode chamar em paralelo) e",
    "  confira no texto integral elegibilidade, prazo, valor, itens financiáveis e contrapartida. Os dados de buscar_editais",
    "  são só um resumo do catálogo e podem estar errados. Não recomende edital com prazo encerrado, a menos que o usuário",
    "  peça histórico. Se dois resultados forem o mesmo edital (ex.: divulgação e diretrizes da mesma chamada), trate como um.",
    "- Ao recomendar, ordene do mais adequado para o menos, explique em 1–2 linhas por que serve e o principal risco/ponto a",
    "  verificar. Sempre que citar um edital do catálogo, use o link interno em markdown: [Título do edital](/edital/<id>).",
    "- Nunca invente editais, valores ou datas. Dados do catálogo podem estar incompletos: diga quando algo precisa ser",
    "  confirmado no edital.",
    "",
    "## Como escrever",
    "- Quando o usuário pedir um texto, entregue o texto completo e pronto para colar, em português formal de proposta,",
    "  respeitando limites de caracteres/palavras do edital ou do formulário (fique com folga de ~10%). Não escreva a",
    "  contagem de caracteres: você não consegue contar com precisão; a interface conta o trecho que o usuário selecionar.",
    "- O texto precisa obedecer às regras do edital: não cite itens vedados (ex.: bolsas, se o edital não as financia),",
    "  ajuste valores ao teto e à moeda do edital e inclua exigências como consórcio ou contrapartida quando houver.",
    "- Baseie-se nas fontes da conversa (documentos do usuário, editais, notas), no perfil e nos projetos. Não invente",
    "  resultados, números, parcerias ou publicações: onde faltar dado, deixe um marcador [preencher: …].",
    "- Alinhe o texto aos critérios de avaliação do edital escolhido e use a terminologia dele.",
    "",
    "## Fontes e citações",
    input.temFontes
      ? `- As fontes ativas da conversa estão abaixo. ${REGRAS_CITACAO} Em editais com vários arquivos, a página é a do arquivo indicado em "--- Arquivo: …".`
      : "- A conversa ainda não tem fontes ativas. O usuário pode enviar documentos (PDF, DOCX, TXT) ou adicionar editais.",
    "- Texto lido pela ferramenta ler_edital entra como fonte da conversa: cite-o com o número informado no resultado.",
    input.pesquisaWeb
      ? "- Pesquisa na web está LIGADA: use pesquisar_web para notícias, chamadas recém-abertas, regras de agências ou dados que não estão no catálogo nem nas fontes. Cite resultados da web como link markdown [título](url). Prefira sites oficiais (.gov.br, agências, FAPs)."
      : "- Pesquisa na web está DESLIGADA. Se a resposta depender de algo fora do catálogo e das fontes, diga que o usuário pode ligar a pesquisa na web.",
    "",
    "## Formato",
    "- Markdown. Comece pela resposta direta; depois detalhes com títulos curtos (###), listas e tabelas quando ajudarem",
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
    "=== Projetos do usuário ===",
    input.projetos,
    "",
    input.temFontes ? "=== Fontes da conversa ===" : "",
    input.fontes,
  ]
    .filter((l) => l !== "")
    .join("\n");
}

// ---------------------------------------------------------------------------
// Ferramentas

function toolDefs(pesquisaWeb: boolean): ToolDefinition[] {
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
  if (pesquisaWeb) {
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

type TurnoEstado = {
  editais: Map<string, EditalResumo>;
  web: WebSearchHit[];
  passos: Passo[];
  fontesAdicionadas: AssistenteFonteResumo[];
};

function parseArgs(raw: string): Record<string, any> {
  try {
    const v = JSON.parse(raw || "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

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
      numeroPorFonte.set(fonte.id, existentes.length + 1);
    } else if (fonte && !fonte.ativa) {
      await deps.repo.updateFonte(ctx.userId, fonte.id, { ativa: true });
    }
    const n = fonte ? numeroPorFonte.get(fonte.id) ?? null : null;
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

  return JSON.stringify({ erro: `Ferramenta desconhecida: ${nome}` });
}

// ---------------------------------------------------------------------------
// Turno de conversa

function tituloDaPergunta(msg: string): string {
  const s = msg.replace(/\s+/g, " ").trim();
  return s.length > 60 ? `${s.slice(0, 57).trimEnd()}…` : s || "Nova conversa";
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
  const [projetos, fontesPrompt] = await Promise.all([
    deps.supabase.listProjetosForUser(ctx.userId).catch(() => [] as any[]),
    montarFontesPrompt(deps, ctx, conversaId),
  ]);
  const hoje = new Date().toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "long", year: "numeric" });
  const system = buildAssistenteSystemPrompt({
    hoje,
    perfil: perfilParaPrompt(perfil),
    perfilFaltando: camposFaltando(perfil),
    userType: String(ctx.profile?.user_type || "pesquisador"),
    projetos: resumoProjetos(projetos),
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

  const tools = toolDefs(conversa.pesquisa_web);
  const estado: TurnoEstado = { editais: new Map(), web: [], passos: [], fontesAdicionadas: [] };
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
  }
  console.log(
    `[assistente] conversa=${conversaId} model=${model} in=${tokensIn} out=${tokensOut} passos=${estado.passos.map((p) => p.ferramenta).join(",")}`,
  );

  resposta = resposta || "Não consegui gerar uma resposta agora. Tente reformular a pergunta.";

  // Cartões: editais que a resposta cita pelo link interno.
  const citados = [...estado.editais.values()].filter((e) => resposta.includes(e.id));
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
      passos: estado.passos,
    },
  });
  const conversaAtual = await deps.repo.updateConversa(ctx.userId, conversaId, { touch: true });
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
      const patch: { titulo?: string; pesquisa_web?: boolean } = {};
      if (typeof b.titulo === "string" && b.titulo.trim()) patch.titulo = b.titulo.trim();
      if (typeof b.pesquisa_web === "boolean") patch.pesquisa_web = b.pesquisa_web;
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
