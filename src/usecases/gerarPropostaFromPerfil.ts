/**
 * Proposta "do zero" (sem projeto de origem): a IA concebe um projeto que encaixe no edital e no
 * perfil do proponente — currículo, áreas, instituição, projetos já cadastrados e referências da
 * internet — e depois escreve cada seção do formulário com o mesmo redator usado para projetos.
 */
import type { AppConfig } from "../config.js";
import type { EditalDocumento, SupabaseGateway } from "../infra/gateways.js";
import { ollamaChatGenerate } from "../infra/ollama.js";
import { searchWeb, type WebSearchHit } from "../infra/webSearch.js";
import { PROJETO_CAMPOS_TEXTO, normalizeArea, parseJsonObject, sanitizeConteudo } from "./projetoIa.js";
import { proponenteParaPrompt } from "./proposalFieldAi.js";

const EDITAL_TEXTO_MAX = 30_000;
const EDITAL_BLOCO_SECOES_MAX = 4_500;

function trim(text: unknown, max: number): string {
  const s = String(text ?? "").trim();
  return s.length > max ? `${s.slice(0, max)}\n…` : s;
}

function asRecord(v: unknown): Record<string, any> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : {};
}

/** Cabeçalho do edital: dados cadastrais + leitura dinâmica (cronograma, valores, critérios). */
export function editalCabecalho(doc: EditalDocumento | null, resumoEstruturado: string): string {
  const e = asRecord(doc?.edital);
  const leitura = e.leitura_dinamica ? trim(JSON.stringify(e.leitura_dinamica), 6000) : "";
  return [
    resumoEstruturado ? trim(resumoEstruturado, 3500) : "",
    leitura ? `Pontos principais do edital (extraídos do texto):\n${leitura}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Texto integral dos PDFs do edital, cortado no limite do prompt. */
export function editalTextoIntegral(doc: EditalDocumento | null): string {
  if (!doc?.arquivos?.length) return "";
  let restante = EDITAL_TEXTO_MAX;
  const partes: string[] = [];
  for (const a of doc.arquivos) {
    if (restante <= 0) break;
    const texto = String(a.texto || "").trim();
    if (!texto) continue;
    const corte = texto.slice(0, restante);
    partes.push(`--- ${a.nome || "documento"} ---\n${corte}`);
    restante -= corte.length;
  }
  return partes.join("\n\n");
}

export function projetosParaPrompt(projetos: any[]): string {
  return projetos
    .slice(0, 5)
    .map((p) => {
      const c = asRecord(p?.conteudo);
      const resumo = String(c.resumo_executivo || p?.resumo || c.objetivo_geral || "").trim();
      return `- ${String(p?.titulo || "").trim()}${resumo ? `: ${trim(resumo, 500)}` : ""}`;
    })
    .filter((l) => l.length > 3)
    .join("\n");
}

export function empresaParaPrompt(empresa: any): string {
  const e = asRecord(empresa);
  if (!Object.keys(e).length) return "";
  const d = asRecord(e.dados);
  const linhas = [
    e.nome_fantasia || e.razao_social ? `Empresa: ${e.nome_fantasia || e.razao_social}` : "",
    e.razao_social && e.nome_fantasia ? `Razão social: ${e.razao_social}` : "",
    e.area ? `Área: ${e.area}` : "",
    d.porte ? `Porte: ${d.porte}` : "",
    d.uf || d.municipio ? `Local: ${[d.municipio, d.uf].filter(Boolean).join("/")}` : "",
    d.cnae_principal || d.atividade_principal ? `Atividade principal: ${d.cnae_principal || d.atividade_principal}` : "",
    d.descricao ? `Descrição: ${trim(d.descricao, 1500)}` : "",
  ].filter(Boolean);
  return linhas.join("\n");
}

/** Consultas de busca a partir do projeto concebido (palavras-chave em inglês rendem artigos). */
export function consultasReferencias(projeto: Record<string, any>): string[] {
  const c = asRecord(projeto?.conteudo);
  const kwEn = (Array.isArray(c.palavras_chave_ingles) ? c.palavras_chave_ingles : [])
    .map((t: unknown) => String(t || "").trim())
    .filter(Boolean);
  const kwPt = (Array.isArray(c.palavras_chave) ? c.palavras_chave : [])
    .map((t: unknown) => String(t || "").trim())
    .filter(Boolean);
  const out = [
    kwEn.length ? `${kwEn.slice(0, 4).join(" ")} review` : "",
    kwPt.length ? `${kwPt.slice(0, 3).join(" ")} artigo científico` : "",
  ].filter(Boolean);
  return [...new Set(out)];
}

/** Cursos, vídeos, redes sociais e notícias não servem de referência bibliográfica. */
const DOMINIOS_FORA = /(^|\.)(udemy|coursera|youtube|youtu|facebook|instagram|linkedin|tiktok|twitter|x|pinterest|medium|reddit|quora|estadao|globo|uol|folha|alura|hotmart)\.(com|com\.br|be|org)$/i;

function referenciaValida(h: WebSearchHit): boolean {
  try {
    return !DOMINIOS_FORA.test(new URL(h.url).hostname);
  } catch {
    return false;
  }
}

async function buscarReferencias(config: AppConfig, consultas: string[]): Promise<WebSearchHit[]> {
  const { tavilyApiKey, serperApiKey } = config.webSearch;
  if (!tavilyApiKey && !serperApiKey) return [];
  const all: WebSearchHit[] = [];
  const seen = new Set<string>();
  for (const q of consultas.slice(0, 2)) {
    try {
      for (const h of await searchWeb(config, q)) {
        const key = h.url.toLowerCase();
        if (seen.has(key) || !referenciaValida(h)) continue;
        seen.add(key);
        all.push(h);
      }
    } catch (e) {
      console.warn("[gerarPropostaFromPerfil] busca web:", e instanceof Error ? e.message : e);
    }
  }
  return all.slice(0, 8);
}

export function buildConceitoPrompt(input: {
  perfil: string;
  empresa: string;
  projetos: string;
  editalCabecalho: string;
  editalTexto: string;
}): string {
  const campos = PROJETO_CAMPOS_TEXTO.map((c) => `- "${c.key}": ${c.label} (${c.hint})`).join("\n");
  return [
    "Você é um consultor sênior em captação de recursos para pesquisa e inovação.",
    "Tarefa: conceber UM projeto que (1) atenda ao escopo, às prioridades e aos critérios deste EDITAL e (2) seja",
    "plausível para ESTE proponente, dadas a formação, as áreas de atuação, a instituição e os projetos que ele já tem.",
    "Escolha o recorte temático que melhor une o edital à experiência do proponente. Se o proponente já tem um projeto",
    "aderente ao edital, use-o como base.",
    "",
    "Responda SOMENTE com um objeto JSON válido, sem comentários e sem markdown.",
    "",
    "Campos de topo:",
    '- "titulo": título do projeto (string)',
    '- "resumo": resumo curto de até 3 frases (string)',
    '- "area": uma de "tech", "health", "agro", "energy", "bio", "other"',
    '- "palavras_chave": array de 3 a 6 palavras-chave em português',
    '- "palavras_chave_ingles": array com as mesmas palavras-chave em inglês',
    "",
    "Campos de texto (string), em português formal e objetivo, redigidos já no foco do edital:",
    campos,
    "",
    "Regras:",
    "- Respeite o que o edital exige: elegibilidade, duração, faixa de valor, temas prioritários, consórcios ou parcerias.",
    "- Use os dados reais do proponente (nome, instituição, formação, áreas) em equipe, instituições e súmula curricular.",
    "- NÃO invente números, resultados já obtidos, parceiros, nomes de pessoas, valores ou financiamentos anteriores.",
    "  Onde faltar um dado concreto, escreva um marcador entre colchetes, por exemplo [inserir parceiro internacional].",
    "- Deixe \"referencias\" como \"\" (as referências são buscadas depois, na internet).",
    "",
    "=== PROPONENTE ===",
    input.perfil || "(perfil não preenchido)",
    input.empresa ? `\n=== EMPRESA PROPONENTE ===\n${input.empresa}` : "",
    input.projetos ? `\n=== PROJETOS JÁ CADASTRADOS PELO PROPONENTE ===\n${input.projetos}` : "",
    "",
    "=== EDITAL (resumo) ===",
    input.editalCabecalho || "(sem resumo)",
    input.editalTexto ? `\n=== EDITAL (texto integral) ===\n${input.editalTexto}` : "",
  ]
    .filter((l) => l !== "")
    .join("\n");
}

export type ConceitoProjeto = {
  /** Objeto no formato de `projetos` (titulo, resumo, area, conteudo) para o redator de seções. */
  projeto: Record<string, any>;
  referencias: WebSearchHit[];
  editalBlock: string;
  perfilBlock: string;
};

/** Concebe o projeto-base da proposta a partir do perfil + edital (+ referências da internet). */
export async function conceberProjetoDoPerfil(deps: {
  config: AppConfig;
  supabase: SupabaseGateway;
  userId: string;
  editalId: string;
  profile: Record<string, any> | null;
  empresa: any | null;
}): Promise<ConceitoProjeto> {
  const [doc, ctx, projetos] = await Promise.all([
    deps.supabase.fetchEditalDocumento(deps.editalId).catch(() => null),
    deps.supabase.fetchAiFieldContext({ editalId: deps.editalId }),
    deps.supabase
      .listProjetosForUser(deps.userId, deps.empresa?.id ? String(deps.empresa.id) : undefined)
      .catch(() => [] as any[]),
  ]);
  const cabecalho = editalCabecalho(doc, ctx.editalSummary);
  const perfilBlock = trim(proponenteParaPrompt(deps.profile), 4000);
  const empresaBlock = empresaParaPrompt(deps.empresa);
  const prompt = buildConceitoPrompt({
    perfil: perfilBlock,
    empresa: empresaBlock,
    projetos: projetosParaPrompt((projetos || []).filter((p: any) => p?.status !== "arquivado")),
    editalCabecalho: cabecalho,
    editalTexto: editalTextoIntegral(doc),
  });
  const raw = await ollamaChatGenerate(deps.config, prompt, { numPredict: 8000, timeoutMs: 180_000 });
  const parsed = parseJsonObject(raw);
  if (!parsed) throw new Error("A IA não conseguiu montar a proposta agora. Tente de novo.");

  const conteudo = sanitizeConteudo(parsed);
  delete (conteudo as Record<string, unknown>).referencias;
  const projeto = {
    titulo: String(parsed.titulo || "").trim().slice(0, 300),
    resumo: String(parsed.resumo || "").trim().slice(0, 2000) || null,
    area: normalizeArea(parsed.area) || null,
    conteudo,
  };
  const referencias = await buscarReferencias(deps.config, consultasReferencias(projeto));

  // O redator de seções recebe o edital resumido + leitura dinâmica (o texto integral já orientou o conceito).
  const editalBlock = trim(cabecalho, EDITAL_BLOCO_SECOES_MAX);
  const perfilComEmpresa = [perfilBlock, empresaBlock].filter(Boolean).join("\n\n");
  return { projeto, referencias, editalBlock, perfilBlock: perfilComEmpresa };
}

/** Dados cadastrais do formulário que vêm direto do perfil (sem IA). */
export function preencherIdentificacao(
  campos: Record<string, any>,
  input: { profile: Record<string, any> | null; email: string | null; empresa: any | null },
): Record<string, any> {
  const p = asRecord(input.profile);
  const cv = asRecord(p.curriculum_data);
  const nome = String(cv.nome || p.full_name || p.nome || "").trim();
  const instituicao = String(p.instituicao || "").trim();
  const coord = asRecord(campos.coordenador_projeto);
  if (nome && !coord.nome) coord.nome = nome;
  if (instituicao && !coord.instituicao_vinculo) coord.instituicao_vinculo = instituicao;
  if (input.email && !(coord.emails || []).some((x: string) => String(x || "").trim())) {
    coord.emails = [input.email];
  }
  const phone = String(p.phone || "").trim();
  if (phone && !(coord.telefones || []).some((x: string) => String(x || "").trim())) {
    coord.telefones = [phone];
  }
  const lattes = String(p.lattes_id || "").trim();
  if (lattes && !coord.cv_lattes) {
    coord.cv_lattes = /^https?:\/\//i.test(lattes) ? lattes : `http://lattes.cnpq.br/${lattes.replace(/\D/g, "")}`;
  }
  campos.coordenador_projeto = coord;

  const exec = asRecord(campos.instituicao_executora);
  const empresa = asRecord(input.empresa);
  const nomeExec = String(empresa.razao_social || empresa.nome_fantasia || instituicao || "").trim();
  if (nomeExec) exec.nome = nomeExec;
  const municipio = asRecord(empresa.dados).municipio;
  if (municipio && !exec.municipio) exec.municipio = String(municipio);
  if (empresa.cnpj && !exec.cnpj) exec.cnpj = String(empresa.cnpj);
  campos.instituicao_executora = exec;
  return campos;
}

/** Referências achadas na internet entram no campo de referências se a IA não as usou. */
export function referenciasComoTexto(refs: WebSearchHit[], hoje = new Date()): string {
  const acesso = hoje.toLocaleDateString("pt-BR", { day: "2-digit", month: "short", year: "numeric" });
  return refs
    .map((r) => {
      const titulo = r.title.replace(/\s*\.{3,}\s*$/, "").trim();
      const cabeca = titulo && !/^https?:\/\//i.test(titulo) ? `${titulo}. ` : "";
      return `${cabeca}Disponível em: ${r.url}. Acesso em: ${acesso}.`;
    })
    .join("\n");
}
