import type { Request } from "express";
import type { AppConfig } from "../config.js";
import type { EditalDocumento, SupabaseGateway } from "../infra/gateways.js";
import { ollamaChatGenerate } from "../infra/ollama.js";
import { getAiProvider, openRouterChatMessages, type ChatMessageInput } from "../infra/openrouter.js";
import { formatarFontes } from "../lib/editalTexto.js";
import { perfilFromProfileRow, perfilParaPrompt } from "../lib/perfilElegibilidade.js";

/**
 * Chat com o edital no estilo NotebookLM: o modelo recebe o TEXTO INTEGRAL do edital e anexos
 * (não só alguns trechos), responde apenas com base nele e cita fonte/página.
 * Editais têm ~15–40 mil tokens (máx. ~100 mil): cabem com folga no contexto de 1M do Gemini.
 */

export const EDITAL_CHAT_MODEL_DEFAULT = "google/gemini-3.5-flash-lite";
/** ~300 mil tokens. Acima disso cortamos os anexos maiores (raro: o maior edital tem ~385 mil caracteres). */
export const EDITAL_FONTES_MAX_CHARS = 1_200_000;

export function editalChatModel(): string {
  return String(process.env.OPENROUTER_EDITAL_CHAT_MODEL || "").trim() || EDITAL_CHAT_MODEL_DEFAULT;
}

/** Metadados do edital (catálogo) — ajudam quando o PDF não foi indexado. */
export function metadadosEdital(ed: Record<string, any>): string {
  const linhas = [
    ed.titulo ? `Título: ${ed.titulo}` : "",
    ed.numero ? `Número: ${ed.numero}` : "",
    ed.orgao || ed.fonte ? `Órgão/fonte: ${[ed.orgao, ed.fonte].filter(Boolean).join(" / ")}` : "",
    ed.link ? `Página oficial: ${ed.link}` : "",
    ed.prazo_inscricao ? `Prazo (catálogo): ${ed.prazo_inscricao}` : "",
    ed.valor_projeto ? `Valor (catálogo): ${typeof ed.valor_projeto === "string" ? ed.valor_projeto : JSON.stringify(ed.valor_projeto)}` : "",
  ].filter(Boolean);
  return linhas.join("\n");
}

/** Texto usado quando o edital não tem PDF indexado: campos estruturados do catálogo. */
function resumoCatalogo(ed: Record<string, any>): string {
  return [
    ed.descricao ? `Descrição: ${String(ed.descricao).slice(0, 4000)}` : "",
    ed.sobre_programa ? `Sobre o programa: ${String(ed.sobre_programa).slice(0, 6000)}` : "",
    ed.criterios_elegibilidade ? `Elegibilidade: ${String(ed.criterios_elegibilidade).slice(0, 6000)}` : "",
    ed.timeline_estimada ? `Cronograma: ${JSON.stringify(ed.timeline_estimada).slice(0, 3000)}` : "",
    ed.localizacao ? `Local: ${ed.localizacao}` : "",
    ed.vagas ? `Vagas: ${ed.vagas}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export const REGRAS_CITACAO = [
  "Cite a origem logo após cada informação, no formato [n, p. X], em que n é o id da <fonte> e X a página.",
  'O texto de uma página termina no marcador "-- X of Y --": o conteúdo entre o marcador anterior e "-- X of Y --" está na página X.',
  "Se a fonte não tiver marcadores de página, cite só [n]. Nunca invente página.",
].join(" ");

/** Bloco de contexto (system) comum ao chat e à leitura dinâmica. */
export function blocoFontes(doc: EditalDocumento): { texto: string; temPdf: boolean; truncado: boolean } {
  const meta = metadadosEdital(doc.edital);
  if (!doc.arquivos.length) {
    return {
      texto: [
        "=== Dados do edital (catálogo) ===",
        meta,
        "",
        "O PDF deste edital ainda não foi indexado. Fonte disponível: apenas o resumo do catálogo abaixo.",
        '<fonte id="1" nome="Resumo do catálogo Origem.Lab">',
        resumoCatalogo(doc.edital) || "(sem resumo)",
        "</fonte>",
      ].join("\n"),
      temPdf: false,
      truncado: false,
    };
  }
  const { bloco, truncado } = formatarFontes(doc.arquivos, EDITAL_FONTES_MAX_CHARS);
  return {
    texto: [
      "=== Dados do edital (catálogo) ===",
      meta,
      "",
      "=== Fontes: texto integral do edital e anexos ===",
      truncado ? "(Atenção: anexos muito longos foram cortados no final.)" : "",
      bloco,
    ]
      .filter((l) => l !== "")
      .join("\n"),
    temPdf: true,
    truncado,
  };
}

export function buildChatSystemPrompt(input: { fontes: string; perfil: string }): string {
  return [
    "Você é o assistente de leitura de editais do Origem.Lab. Responde perguntas sobre UM edital de fomento",
    "usando exclusivamente as fontes abaixo (texto integral do edital e anexos), com a precisão de um analista",
    "de projetos experiente.",
    "",
    "Como responder:",
    "1. Baseie toda afirmação nas fontes. Não use conhecimento externo sobre o edital, a agência ou chamadas de anos",
    '   anteriores. Se a informação não estiver nas fontes, diga claramente "O edital não informa …" e, quando fizer',
    "   sentido, indique onde costuma estar (anexo não disponível, chamada complementar, sistema de submissão).",
    `2. ${REGRAS_CITACAO}`,
    "3. Copie números, datas, valores em R$, percentuais, prazos e nomes exatamente como no texto. Não arredonde nem",
    "   estime. Se houver valores diferentes por faixa, linha ou modalidade, mostre todos.",
    "4. Se as fontes se contradizem (edital × retificação × anexo), mostre as versões e diga qual parece prevalecer.",
    '5. Separe o que o edital diz da sua interpretação; interpretações começam com "Interpretação:".',
    "6. Formato: markdown. Comece pela resposta direta (1–2 frases) e depois os detalhes. Use títulos curtos (###),",
    "   listas e tabelas quando houver cronograma, faixas de valor ou critérios com pesos. Sem preâmbulos",
    '   ("Claro!", "Ótima pergunta") e sem repetir a pergunta.',
    "7. Responda em português do Brasil, a menos que o usuário escreva em outro idioma.",
    "8. Se o usuário perguntar se ele ou o projeto é elegível: comece pela conclusão (elegível / não elegível /",
    "   depende de X) e depois compare item a item os requisitos do edital com o perfil do usuário (abaixo), marcando",
    "   ✅ atende, ❌ não atende ou ⚠️ verificar. Só marque ✅ quando o perfil comprovar; se o perfil não informar,",
    "   marque ⚠️ e diga o que confirmar. Agrupe os ⚠️ simples (declarações, cadastros) numa linha só.",
    "",
    "=== Perfil do usuário ===",
    input.perfil || "(perfil não preenchido)",
    "",
    input.fontes,
  ].join("\n");
}

type HistoryItem = { role: "user" | "assistant"; content: string };

function parseHistory(raw: unknown): HistoryItem[] {
  if (!Array.isArray(raw)) return [];
  const items = raw
    .slice(-12)
    .map((m: any) => ({
      role: m?.role === "assistant" ? ("assistant" as const) : ("user" as const),
      content: String(m?.content || "").slice(0, 8000),
    }))
    .filter((m) => m.content.trim());
  // A API espera alternância começando por "user".
  while (items.length && items[0].role !== "user") items.shift();
  return items;
}

function buildOllamaPrompt(input: {
  message: string;
  editalSummary: string;
  excerpts: string[];
  history: HistoryItem[];
}): string {
  const excerptBlock = input.excerpts.length
    ? input.excerpts.map((e, i) => `[Trecho ${i + 1}]\n${e}`).join("\n\n")
    : "Nenhum trecho indexado do PDF disponível.";
  const historyBlock = input.history
    .slice(-8)
    .map((m) => `${m.role}: ${m.content}`)
    .join("\n");
  return [
    "Você é o Assistente de Edital do Origem.Lab. Responda em português, de forma clara e objetiva.",
    "Use apenas as informações abaixo. Se a resposta não estiver no contexto, diga que não encontrou no edital.",
    "",
    "=== Dados do edital ===",
    input.editalSummary || "Sem resumo estruturado.",
    "",
    "=== Trechos do documento ===",
    excerptBlock,
    "",
    historyBlock ? `=== Histórico ===\n${historyBlock}\n` : "",
    `=== Pergunta ===\n${input.message}`,
  ]
    .filter(Boolean)
    .join("\n");
}

export async function handleEditalChat(
  req: Request,
  deps: { config: AppConfig; supabase: SupabaseGateway; profile?: Record<string, any> | null },
): Promise<{ status: number; body: any }> {
  const raw = (req as any).body || {};
  const editalId = String(raw.edital_id || "").trim();
  const message = String(raw.message || "").trim().slice(0, 4000);
  if (!editalId) return { status: 400, body: { error: "edital_id obrigatório" } };
  if (!message) return { status: 400, body: { error: "message obrigatório" } };
  const history = parseHistory(raw.chatHistory);

  // Ollama (emergência/local): contexto curto por trechos, como antes.
  if (getAiProvider() === "ollama") {
    const ctx = await deps.supabase.fetchEditalChatContext({ editalId, query: message, maxChunks: 4 });
    const reply = await ollamaChatGenerate(
      deps.config,
      buildOllamaPrompt({ message, editalSummary: ctx.editalSummary, excerpts: ctx.excerpts, history }),
    );
    return { status: 200, body: { reply } };
  }

  const doc = await deps.supabase.fetchEditalDocumento(editalId);
  if (!doc) return { status: 404, body: { error: "Edital não encontrado" } };

  const fontes = blocoFontes(doc);
  const perfil = perfilParaPrompt(perfilFromProfileRow(deps.profile));
  const messages: ChatMessageInput[] = [
    { role: "system", content: buildChatSystemPrompt({ fontes: fontes.texto, perfil }) },
    ...history,
    { role: "user", content: message },
  ];

  const out = await openRouterChatMessages(messages, {
    model: editalChatModel(),
    maxTokens: 4000,
    temperature: 0.2,
    timeoutMs: 120_000,
  });
  if (out.usage) {
    console.log(
      `[editalChat] edital=${editalId} model=${out.model} in=${out.usage.promptTokens} cached=${out.usage.cachedTokens} out=${out.usage.completionTokens}`,
    );
  }

  return {
    status: 200,
    body: {
      reply: out.content || "Não foi possível gerar uma resposta.",
      fontes: fontes.temPdf
        ? doc.arquivos.map((a, i) => ({ id: i + 1, nome: a.nome, paginas: a.paginas }))
        : [{ id: 1, nome: "Resumo do catálogo Origem.Lab", paginas: null }],
      sem_pdf: !fontes.temPdf,
      truncado: fontes.truncado,
    },
  };
}
