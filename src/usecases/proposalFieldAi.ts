import type { Request } from "express";
import type { AppConfig } from "../config.js";
import type { SupabaseGateway } from "../infra/gateways.js";
import { ollamaChatGenerate, resolveFieldLlmOptions } from "../infra/ollama.js";
import { formatReferencesForPrompt, searchWeb, type WebSearchHit } from "../infra/webSearch.js";
import type { AuthUseCases } from "./auth.js";
import { requireProSubscription } from "./subscriptionGuard.js";
import { aiErrorResponse } from "../http/errors.js";
import { flattenProjetoForPrompt } from "./gerarPropostaFromProjeto.js";
import { perfilFromProfileRow, perfilParaPrompt } from "../lib/perfilElegibilidade.js";

export type ProposalFieldAiUseCases = {
  generateFieldText(req: Request): Promise<{ status: number; body: any }>;
  improveText(req: Request): Promise<{ status: number; body: any }>;
  analyzeField(req: Request): Promise<{ status: number; body: any }>;
  groundFieldWithReferences(req: Request): Promise<{ status: number; body: any }>;
};

type FieldBody = {
  edital_id: string;
  proposta_id: string;
  projeto_id: string;
  field_name: string;
  field_description: string;
  field_id: string;
  word_limit: number | null;
  char_limit: number | null;
  current_text: string;
  form_data: unknown;
  target_language: string;
};

function parseFieldBody(req: Request): { ok: true; body: FieldBody } | { ok: false; error: string } {
  const raw = (req as any).body || {};
  const editalId = String(raw.edital_id || raw.editalId || "").trim();
  const propostaId = String(raw.proposta_id || raw.propostaId || "").trim();
  const projetoId = String(raw.projeto_id || raw.projetoId || "").trim();
  if (!editalId && !propostaId && !projetoId) {
    return { ok: false, error: "É necessário edital_id, proposta_id ou projeto_id." };
  }
  const fieldName = String(raw.field_name || raw.fieldName || "").trim();
  if (!fieldName) return { ok: false, error: "field_name obrigatório" };

  return {
    ok: true,
    body: {
      edital_id: editalId,
      proposta_id: propostaId,
      projeto_id: projetoId,
      field_name: fieldName,
      field_description: String(raw.field_description || raw.fieldDescription || "").trim(),
      field_id: String(raw.field_id || raw.fieldId || "").trim(),
      word_limit: raw.word_limit != null ? Number(raw.word_limit) : raw.wordLimit != null ? Number(raw.wordLimit) : null,
      char_limit: raw.char_limit != null ? Number(raw.char_limit) : raw.charLimit != null ? Number(raw.charLimit) : null,
      current_text: String(raw.current_text || raw.currentText || "").trim(),
      form_data: raw.form_data ?? raw.formData ?? null,
      target_language: String(raw.target_language || raw.targetLanguage || "pt").trim() || "pt",
    },
  };
}

function enforceCharLimit(text: string, charLimit: number | null | undefined): string {
  if (!charLimit || !Number.isFinite(charLimit) || charLimit <= 0) return text;
  if (text.length <= charLimit) return text;
  const hard = text.slice(0, charLimit);
  const lastBreak = Math.max(
    hard.lastIndexOf("\n"),
    hard.lastIndexOf(". "),
    hard.lastIndexOf("! "),
    hard.lastIndexOf("? "),
    hard.lastIndexOf("; "),
    hard.lastIndexOf(", "),
    hard.lastIndexOf(" "),
  );
  const cutAt = lastBreak >= Math.max(0, charLimit - 120) ? lastBreak : charLimit;
  return hard.slice(0, cutAt).trim();
}

function linesFromLlmBlock(text: string, max = 6): string[] {
  return String(text || "")
    .split(/\n+/)
    .map((l) => l.replace(/^[-*•\d.)\s]+/, "").trim())
    .filter((l) => l.length >= 8)
    .slice(0, max);
}

function enforceWordLimit(text: string, wordLimit: number | null | undefined): string {
  if (!wordLimit || !Number.isFinite(wordLimit) || wordLimit <= 0) return text;
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length <= wordLimit) return text;
  return words.slice(0, wordLimit).join(" ");
}

function normalizeForDedup(s: string): string {
  return s
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[.,;:!?…]+$/g, "")
    .trim();
}

/** Remove parágrafos e frases repetidos (comum em modelos pequenos com num_predict alto). */
function deduplicateRepeatedText(text: string): string {
  const trimmed = String(text || "").trim();
  if (!trimmed) return trimmed;

  const paragraphs = trimmed.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const seenParas = new Set<string>();
  const uniqueParas: string[] = [];
  for (const p of paragraphs) {
    const key = normalizeForDedup(p).slice(0, 320);
    if (key.length >= 40 && seenParas.has(key)) continue;
    if (key.length >= 40) seenParas.add(key);
    uniqueParas.push(p);
  }

  // Deduplica frases linha a linha, preservando parágrafos, listas e títulos em markdown.
  const seenSent = new Set<string>();
  const outParas: string[] = [];
  for (const para of uniqueParas) {
    const outLines: string[] = [];
    for (const line of para.split("\n")) {
      const sentences = line.split(/(?<=[.!?…])[ \t]+/).filter((x) => x.trim());
      const kept: string[] = [];
      for (const sent of sentences) {
        const key = normalizeForDedup(sent).slice(0, 220);
        if (key.length >= 35 && seenSent.has(key)) continue;
        if (key.length >= 35) seenSent.add(key);
        kept.push(sent.trim());
      }
      if (kept.length) outLines.push(`${line.match(/^\s*/)?.[0] ?? ""}${kept.join(" ")}`);
    }
    if (outLines.length) outParas.push(outLines.join("\n"));
  }
  return outParas.join("\n\n").trim();
}

function finalizeFieldText(
  text: string,
  body: Pick<FieldBody, "word_limit" | "char_limit">,
): string {
  let out = deduplicateRepeatedText(text);
  out = enforceCharLimit(out, body.char_limit);
  out = enforceWordLimit(out, body.word_limit);
  return out;
}

function trimPromptBlock(text: string, max: number): string {
  const s = String(text || "").trim();
  if (!s || s.length <= max) return s;
  return `${s.slice(0, max)}\n…`;
}

type FieldContext = {
  editalSummary: string;
  formSummary: string;
  projetoSummary: string;
  perfilSummary: string;
};

/**
 * Dados do proponente (perfil de elegibilidade + currículo Lattes importado).
 * É a base da redação quando a proposta não veio de um projeto.
 */
export function proponenteParaPrompt(profile: Record<string, any> | null | undefined): string {
  if (!profile) return "";
  const cv = (profile.curriculum_data && typeof profile.curriculum_data === "object"
    ? profile.curriculum_data
    : {}) as Record<string, any>;
  const nome = String(cv.nome || profile.full_name || profile.nome || "").trim();

  const areasDetalhe: string[] = [];
  for (const a of Array.isArray(cv.areasAtuacaoCnpq) ? cv.areasAtuacaoCnpq : []) {
    const label = a?.custom
      ? String(a?.customLabel || "").trim()
      : [a?.area?.nome, a?.subarea?.nome, a?.especialidade?.nome]
          .map((x: unknown) => String(x || "").trim())
          .filter(Boolean)
          .join(" › ");
    if (label) areasDetalhe.push(label);
  }
  if (!areasDetalhe.length && Array.isArray(cv.areasAtuacao)) {
    for (const a of cv.areasAtuacao) if (String(a || "").trim()) areasDetalhe.push(String(a).trim());
  }

  const formacao = (Array.isArray(cv.formacao) ? cv.formacao : [])
    .map((f: any) =>
      [f?.nivel, f?.curso, f?.instituicao, f?.emAndamento ? "em andamento" : f?.anoConclusao]
        .map((x: unknown) => String(x || "").trim())
        .filter(Boolean)
        .join(" — "),
    )
    .filter(Boolean)
    .slice(0, 6);

  const resumo = String(cv.resumo || "").trim();
  const linhas = [
    nome ? `Nome: ${nome}` : "",
    perfilParaPrompt(perfilFromProfileRow(profile)),
    profile.area ? `Área informada no cadastro: ${String(profile.area).trim()}` : "",
    areasDetalhe.length ? `Áreas de atuação: ${areasDetalhe.slice(0, 8).join("; ")}` : "",
    formacao.length ? `Formação:\n- ${formacao.join("\n- ")}` : "",
    resumo ? `Resumo do currículo (Lattes):\n${trimPromptBlock(resumo, 2500)}` : "",
  ].filter(Boolean);
  return linhas.join("\n");
}

function isProjetoOnly(body: FieldBody): boolean {
  return Boolean(body.projeto_id) && !body.edital_id && !body.proposta_id;
}

/** Estado atual da página do projeto (inclui o que ainda não foi salvo). */
function liveProjetoFromFormData(formData: unknown): Record<string, any> | null {
  if (!formData || typeof formData !== "object" || Array.isArray(formData)) return null;
  const fd = formData as Record<string, any>;
  if (!fd.conteudo || typeof fd.conteudo !== "object") return null;
  return {
    ...(fd.titulo ? { titulo: String(fd.titulo) } : {}),
    conteudo: fd.conteudo,
  };
}

async function resolveContext(
  deps: { supabase: SupabaseGateway },
  body: FieldBody,
  profile: Record<string, any> | null | undefined,
): Promise<FieldContext> {
  const ctx = await deps.supabase.fetchAiFieldContext({
    editalId: body.edital_id || undefined,
    propostaId: body.proposta_id || undefined,
    projetoId: body.projeto_id || undefined,
  });
  const live = isProjetoOnly(body) ? liveProjetoFromFormData(body.form_data) : null;
  const projeto = live ? { ...(ctx.projeto || {}), ...live } : ctx.projeto;
  let formSummary = ctx.formSummary;
  if (!formSummary && !projeto && body.form_data) {
    try {
      const raw = JSON.stringify(body.form_data);
      formSummary = raw.length > 2500 ? `${raw.slice(0, 2500)}\n…` : raw;
    } catch {
      formSummary = "";
    }
  }
  return {
    editalSummary: trimPromptBlock(ctx.editalSummary, 2500),
    formSummary: trimPromptBlock(formSummary, 2000),
    projetoSummary: projeto ? trimPromptBlock(flattenProjetoForPrompt(projeto), 9000) : "",
    perfilSummary: trimPromptBlock(proponenteParaPrompt(profile), 4000),
  };
}

/** Prompt “antigo” / base da tarefa de redação do campo (gerar ou melhorar). */
function buildOriginalTaskPrompt(
  body: FieldBody,
  ctx: FieldContext,
  mode: "generate" | "improve",
): string {
  const lang = body.target_language === "en" ? "inglês (en)" : "português (pt-BR)";
  const limits = [
    body.word_limit ? `Limite: no máximo ${Math.round(body.word_limit)} palavras.` : "",
    body.char_limit ? `Limite: no máximo ${Math.round(body.char_limit)} caracteres (com espaços).` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const isProjeto = isProjetoOnly(body);
  const parts = [
    isProjeto
      ? "Você é um assistente especializado em redigir textos de projetos de pesquisa/inovação para fomento."
      : "Você é um assistente especializado em redigir textos de propostas para editais de fomento.",
    `Idioma de saída: ${lang}.`,
    "",
    `Campo: ${body.field_name}`,
    body.field_description ? `Descrição do campo: ${body.field_description}` : "",
    limits,
    "",
    ctx.projetoSummary
      ? isProjeto
        ? `Dados do projeto (base principal — use estes fatos e não invente dados que não estejam aqui):\n${ctx.projetoSummary}`
        : `Dados do projeto de origem desta proposta (base principal — use estes fatos e não invente dados que não estejam aqui):\n${ctx.projetoSummary}`
      : "",
    ctx.perfilSummary
      ? ctx.projetoSummary
        ? `Dados do proponente/coordenador (complementar — use para equipe, experiência e instituição):\n${ctx.perfilSummary}`
        : `Dados do proponente (base principal — o projeto deve ser coerente com a área, os temas, a formação e a experiência abaixo; não invente dados pessoais, números ou parcerias que não estejam aqui):\n${ctx.perfilSummary}`
      : "",
    ctx.formSummary
      ? isProjeto
        ? `Contexto do projeto (prioridade — baseie o texto nestes dados):\n${ctx.formSummary}`
        : `Contexto do formulário da proposta (prioridade — baseie o texto nestes dados):\n${ctx.formSummary}`
      : "",
    ctx.editalSummary
      ? `Contexto do edital (referência apenas — não copie descrição genérica do programa):\n${ctx.editalSummary}`
      : "",
    "",
  ];

  if (mode === "generate") {
    parts.push(
      "Tarefa: Gere um texto completo e bem estruturado para este campo.",
      isProjeto
        ? "Descreva O PROJETO ESPECÍFICO (objetivos, método, resultados esperados, inovação), usando o contexto do projeto como base."
        : ctx.projetoSummary
          ? "Descreva O PROJETO ESPECÍFICO da proposta (objetivos, método, resultados esperados, inovação), usando os dados do projeto e o formulário como base."
          : ctx.perfilSummary
            ? "Descreva O PROJETO ESPECÍFICO da proposta (objetivos, método, resultados esperados, inovação), usando o formulário já preenchido e, onde ele estiver vazio, um projeto coerente com o perfil do proponente e com o edital."
            : "Descreva O PROJETO ESPECÍFICO da proposta (objetivos, método, resultados esperados, inovação), usando o formulário como base.",
      "Não repita a descrição genérica do edital/programa de fomento nem copie trechos do contexto do edital.",
      "Não repita parágrafos, frases ou ideias — cada parágrafo deve trazer informação nova.",
      body.word_limit && body.word_limit >= 400
        ? "Seja completo e objetivo; respeite rigorosamente o limite de palavras (não ultrapasse). Não preencha com texto genérico ou repetido para atingir o limite."
        : "",
      "Responda APENAS com o texto final, sem explicações.",
    );
  } else {
    parts.push(
      "Tarefa: Reescreva o texto melhorando clareza, coesão e profissionalismo, sem inventar fatos.",
      "Responda APENAS com o texto melhorado.",
    );
  }

  return parts.filter(Boolean).join("\n");
}

async function stepIdentifyClaims(config: AppConfig, currentText: string, fieldName: string): Promise<string> {
  const prompt = [
    "Liste afirmações do texto abaixo que precisam de embasamento científico ou referência bibliográfica.",
    "Uma afirmação por linha, sem numeração, máximo 6 linhas.",
    "Se não houver nenhuma, responda: NENHUMA",
    "",
    `Campo: ${fieldName}`,
    "",
    "TEXTO:",
    currentText,
  ].join("\n");
  return ollamaChatGenerate(config, prompt);
}

async function stepBuildSearchQueries(
  config: AppConfig,
  claimsBlock: string,
  fieldName: string,
): Promise<string[]> {
  const prompt = [
    "Com base nas afirmações abaixo, gere consultas de busca para artigos científicos, revisões, relatórios técnicos ou páginas institucionais confiáveis.",
    "Prefira termos que funcionem em Google Scholar, PubMed, SciELO ou sites .gov/.edu.",
    "Uma consulta por linha, 3 a 5 consultas, em português ou inglês, sem numeração.",
    "",
    `Campo da proposta: ${fieldName}`,
    "",
    "AFIRMAÇÕES:",
    claimsBlock,
  ].join("\n");
  const out = await ollamaChatGenerate(config, prompt);
  return linesFromLlmBlock(out, config.webSearch.maxQueries);
}

async function stepSearchReferences(
  config: AppConfig,
  queries: string[],
): Promise<WebSearchHit[]> {
  const all: WebSearchHit[] = [];
  const seen = new Set<string>();
  for (const q of queries.slice(0, config.webSearch.maxQueries)) {
    const hits = await searchWeb(config, q);
    for (const h of hits) {
      const key = h.url.toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      all.push(h);
    }
  }
  return all.slice(0, config.webSearch.maxResults * config.webSearch.maxQueries);
}

async function stepRewriteWithReferences(
  config: AppConfig,
  originalTaskPrompt: string,
  currentText: string,
  refs: WebSearchHit[],
  mode: "generate" | "improve",
  llmOpts: Awaited<ReturnType<typeof resolveFieldLlmOptions>>,
): Promise<string> {
  const refsBlock = formatReferencesForPrompt(refs);
  const prompt = [
    originalTaskPrompt,
    "",
    "=== EMBASAMENTO COM REFERÊNCIAS (pesquisa na internet) ===",
    "Use SOMENTE as fontes listadas abaixo para embasar afirmações factuais ou científicas.",
    "Cite no texto como (Autor/instituição, ano) ou [n] conforme a lista.",
    "Não invente referências que não estejam na lista.",
    "",
    refsBlock,
    "",
    mode === "improve" ? "TEXTO ATUAL A REESCREVER:" : "RASCUNHO / NOTAS (se houver):",
    '"""',
    currentText || "(vazio — redija do zero seguindo a tarefa acima)",
    '"""',
    "",
    "Tarefa final: Reescreva o texto do campo incorporando embasamento científico onde couber.",
    "Mantenha o tom de proposta de fomento. Responda APENAS com o texto final.",
  ].join("\n");
  return ollamaChatGenerate(config, prompt, llmOpts);
}

export function buildProposalFieldAiUseCases(deps: {
  config: AppConfig;
  supabase: SupabaseGateway;
  auth: AuthUseCases;
}): ProposalFieldAiUseCases {
  const guardDeps = {
    supabase: deps.supabase,
    auth: deps.auth,
    enforce: deps.config.subscriptionEnforce,
  };

  async function guardAi(req: Request) {
    return requireProSubscription(req, guardDeps, "ai_proposal");
  }

  return {
    async generateFieldText(req) {
      const loaded = await guardAi(req);
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };
      const parsed = parseFieldBody(req);
      if (!parsed.ok) return { status: 400, body: { error: parsed.error } };

      const ctx = await resolveContext(deps, parsed.body, loaded.ctx.profile);
      const prompt = buildOriginalTaskPrompt(parsed.body, ctx, "generate");

      try {
        const llmOpts = await resolveFieldLlmOptions(deps.config, parsed.body);
        const generated = await ollamaChatGenerate(deps.config, prompt, llmOpts);
        const trimmed = finalizeFieldText(generated, parsed.body);
        return { status: 200, body: { generated_text: trimmed } };
      } catch (e) {
        return aiErrorResponse(e, "proposalFieldAi.generateFieldText");
      }
    },

    async improveText(req) {
      const loaded = await guardAi(req);
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };
      const parsed = parseFieldBody(req);
      if (!parsed.ok) return { status: 400, body: { error: parsed.error } };
      if (!parsed.body.current_text) {
        return { status: 400, body: { error: "current_text obrigatório" } };
      }

      const ctx = await resolveContext(deps, parsed.body, loaded.ctx.profile);
      const base = buildOriginalTaskPrompt(parsed.body, ctx, "improve");
      const prompt = [
        base,
        "",
        "Texto atual:",
        '"""',
        parsed.body.current_text,
        '"""',
      ].join("\n");

      try {
        const llmOpts = await resolveFieldLlmOptions(deps.config, parsed.body);
        const improved = await ollamaChatGenerate(deps.config, prompt, llmOpts);
        const trimmed = finalizeFieldText(improved, parsed.body);
        return { status: 200, body: { improved_text: trimmed } };
      } catch (e) {
        return aiErrorResponse(e, "proposalFieldAi.improveText");
      }
    },

    async analyzeField(req) {
      const loaded = await guardAi(req);
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };
      const parsed = parseFieldBody(req);
      if (!parsed.ok) return { status: 400, body: { error: parsed.error } };

      const ctx = await resolveContext(deps, parsed.body, loaded.ctx.profile);
      const text = parsed.body.current_text;

      const prompt = [
        "Você analisa campos de propostas de editais de fomento.",
        "Responda em Markdown (pt-BR).",
        "",
        `Campo: ${parsed.body.field_name}`,
        parsed.body.field_description ? `Descrição: ${parsed.body.field_description}` : "",
        ctx.editalSummary ? `\nEdital:\n${ctx.editalSummary}` : "",
        "",
        "TEXTO ATUAL:",
        text ? `"""\n${text}\n"""` : "(vazio)",
        "",
        "Inclua:",
        "## Resumo",
        "## Pontos fortes",
        "## Lacunas / riscos",
        "## Precisa de embasamento científico?",
        "Responda **sim** ou **não** e explique quais trechos precisariam de referência.",
        "## Checklist de melhorias",
        "- itens acionáveis",
      ].join("\n");

      try {
        const analysis = await ollamaChatGenerate(deps.config, prompt);
        const needs =
          /\*\*sim\*\*|precisa de embasamento[^\n]*sim|embasamento científico[^\n]*sim/i.test(analysis) &&
          !/\*\*n[aã]o\*\*/i.test(analysis.split("Precisa de embasamento")[1] || "");
        return {
          status: 200,
          body: {
            analysis_markdown: analysis,
            needs_scientific_grounding: needs,
          },
        };
      } catch (e) {
        return aiErrorResponse(e, "proposalFieldAi.analyzeField");
      }
    },

    async groundFieldWithReferences(req) {
      const loaded = await guardAi(req);
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };
      const parsed = parseFieldBody(req);
      if (!parsed.ok) return { status: 400, body: { error: parsed.error } };

      const ctx = await resolveContext(deps, parsed.body, loaded.ctx.profile);
      const currentText = parsed.body.current_text;
      const mode: "generate" | "improve" = currentText ? "improve" : "generate";
      const originalPrompt = buildOriginalTaskPrompt(parsed.body, ctx, mode);

      const steps: Array<{ step: string; detail: string }> = [];
      const llmOpts = await resolveFieldLlmOptions(deps.config, parsed.body);

      try {
        steps.push({ step: "identificar_afirmacoes", detail: "Analisando trechos que precisam de referência…" });
        const claimsBlock = await stepIdentifyClaims(deps.config, currentText || parsed.body.field_description, parsed.body.field_name);
        if (/^NENHUMA$/im.test(claimsBlock.trim())) {
          steps.push({ step: "pesquisa", detail: "Nenhuma afirmação exige referência; reescrevendo com prompt base." });
          const out = await ollamaChatGenerate(deps.config, [
            originalPrompt,
            "",
            currentText ? `Texto atual:\n"""\n${currentText}\n"""` : "",
          ].join("\n"), llmOpts);
          return {
            status: 200,
            body: {
              grounded_text: finalizeFieldText(out, parsed.body),
              references: [],
              steps,
            },
          };
        }

        steps.push({ step: "consultas", detail: "Gerando consultas de busca…" });
        const queries = await stepBuildSearchQueries(deps.config, claimsBlock, parsed.body.field_name);
        steps.push({
          step: "pesquisa_web",
          detail: queries.length ? `Buscando: ${queries.join(" | ")}` : "Sem consultas geradas",
        });

        const references = queries.length ? await stepSearchReferences(deps.config, queries) : [];

        steps.push({
          step: "reescrita",
          detail: `Reescrevendo com ${references.length} referência(s) e prompt original…`,
        });
        const grounded = await stepRewriteWithReferences(
          deps.config,
          originalPrompt,
          currentText,
          references,
          mode,
          llmOpts,
        );

        return {
          status: 200,
          body: {
            grounded_text: finalizeFieldText(grounded, parsed.body),
            references,
            steps,
            search_queries: queries,
          },
        };
      } catch (e) {
        const out = aiErrorResponse(e, "proposalFieldAi.groundFieldWithReferences");
        return { status: out.status, body: { ...out.body, steps } };
      }
    },
  };
}
