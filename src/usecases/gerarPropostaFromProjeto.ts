import type { AppConfig } from "../config.js";
import type { SupabaseGateway } from "../infra/gateways.js";
import { ollamaChatGenerate, resolveFieldLlmOptions } from "../infra/ollama.js";
import { isAiTimeoutError, isOllamaConnectionError } from "../infra/ollamaHealth.js";
import { AI_TIMEOUT_PUBLIC_ERROR, GENERIC_PUBLIC_ERROR, UNAVAILABLE_PUBLIC_ERROR } from "../http/errors.js";

type CampoPath = string; // dot path into campos_formulario

type AdaptField = {
  path: CampoPath;
  name: string;
  description: string;
  wordLimit: number | null;
  /** If true, parse numbered lines into objetivos_especificos array */
  asObjetivosEspecificos?: boolean;
  marker: string;
};

const ADAPT_FIELDS: AdaptField[] = [
  {
    path: "titulo_projeto",
    name: "Título do projeto",
    description: "Título claro e específico da proposta adaptada a este edital.",
    wordLimit: 25,
    marker: "TITULO",
  },
  {
    path: "detalhamento_projeto.resumo_publicavel",
    name: "Resumo publicável",
    description:
      "Resumo do projeto com objetivo geral, caminho de desenvolvimento e resultados esperados, alinhado ao edital.",
    wordLimit: 500,
    marker: "RESUMO",
  },
  {
    path: "detalhamento_projeto.caracterizacao_problema",
    name: "Caracterização do problema",
    description:
      "Problema científico/tecnológico, contexto e justificativa alinhados aos critérios e foco do edital.",
    wordLimit: 2500,
    marker: "PROBLEMA",
  },
  {
    path: "detalhamento_projeto.objetivo_geral",
    name: "Objetivo geral",
    description: "Uma formulação clara do objetivo geral, coerente com o edital e com o projeto-fonte.",
    wordLimit: 100,
    marker: "OBJETIVO_GERAL",
  },
  {
    path: "detalhamento_projeto.objetivos_especificos",
    name: "Objetivos específicos",
    description:
      "Liste 3 a 6 objetivos específicos numerados (um por linha), concretos e verificáveis, adaptados ao edital.",
    wordLimit: 400,
    asObjetivosEspecificos: true,
    marker: "OBJETIVOS_ESPECIFICOS",
  },
  {
    path: "detalhamento_projeto.detalhamento_projeto",
    name: "Detalhamento / metodologia",
    description:
      "Metodologia, etapas, entregas e gestão do projeto, adaptadas às exigências e linguagem do edital.",
    wordLimit: 3000,
    marker: "METODOLOGIA",
  },
  {
    path: "detalhamento_projeto.beneficios_resultados_esperados",
    name: "Benefícios e resultados esperados",
    description:
      "Benefícios, produtos, formação de RH e impactos socioeconômicos esperados, alinhados ao edital.",
    wordLimit: 1000,
    marker: "RESULTADOS",
  },
  {
    path: "detalhamento_projeto.impactos_esperados.impacto_cientifico",
    name: "Impacto científico",
    description: "Impacto científico esperado do projeto no contexto deste edital.",
    wordLimit: 300,
    marker: "IMPACTO_CIENTIFICO",
  },
  {
    path: "detalhamento_projeto.impactos_esperados.impacto_tecnologico",
    name: "Impacto tecnológico",
    description: "Impacto tecnológico / inovação esperado, alinhado ao edital.",
    wordLimit: 300,
    marker: "IMPACTO_TECNOLOGICO",
  },
  {
    path: "detalhamento_projeto.impactos_esperados.impacto_economico",
    name: "Impacto econômico",
    description: "Impacto econômico esperado, alinhado ao edital.",
    wordLimit: 300,
    marker: "IMPACTO_ECONOMICO",
  },
  {
    path: "detalhamento_projeto.impactos_esperados.impacto_social_ambiental",
    name: "Impacto social/ambiental",
    description: "Impacto social e/ou ambiental esperado, alinhado ao edital.",
    wordLimit: 300,
    marker: "IMPACTO_SOCIAL",
  },
  {
    path: "detalhamento_projeto.qualificacao_equipe",
    name: "Qualificação da equipe",
    description: "Experiência e qualificação da equipe com base no material do projeto, no tom do edital.",
    wordLimit: 2000,
    marker: "EQUIPE",
  },
  {
    path: "detalhamento_projeto.descricao_avancao_cti",
    name: "Avanço CTI / inovação",
    description: "Avanço científico, tecnológico ou de inovação proporcionado, alinhado ao edital.",
    wordLimit: 1000,
    marker: "AVANCO_CTI",
  },
  {
    path: "detalhamento_projeto.potencial_fortalecimento_linha_pesquisa",
    name: "Potencial de fortalecimento da linha de pesquisa",
    description: "Importância regional e potencial de fortalecer a linha de pesquisa, no contexto do edital.",
    wordLimit: 1000,
    marker: "FORTALECIMENTO",
  },
  {
    path: "detalhamento_projeto.caracterizacao_interdisciplinaridade",
    name: "Interdisciplinaridade",
    description: "Interdisciplinaridade, intercâmbio e parcerias possíveis, alinhados ao edital.",
    wordLimit: 1000,
    marker: "INTERDISCIPLINARIDADE",
  },
  {
    path: "detalhamento_projeto.caracterizacao_contribuicao_inovacao",
    name: "Contribuição / inovação",
    description: "Caracterize a contribuição ou inovação do projeto conforme o perfil do edital.",
    wordLimit: 1000,
    marker: "CONTRIBUICAO",
  },
  {
    path: "detalhamento_projeto.referencias",
    name: "Referências",
    description: "Referências bibliográficas relevantes a partir do material do projeto (não invente DOIs).",
    wordLimit: 800,
    marker: "REFERENCIAS",
  },
  {
    path: "detalhamento_projeto.promocao_popularizacao.publico_alvo",
    name: "Público-alvo (popularização)",
    description: "Público-alvo para promoção e divulgação científica, alinhado ao edital e ao projeto.",
    wordLimit: 300,
    marker: "PUBLICO_ALVO",
  },
  {
    path: "detalhamento_projeto.promocao_popularizacao.estrategias_traducao_conhecimento",
    name: "Estratégias de tradução do conhecimento",
    description: "Estratégias para comunicar resultados a públicos não especializados.",
    wordLimit: 1000,
    marker: "TRADUCAO",
  },
  {
    path: "detalhamento_projeto.promocao_popularizacao.estrategias_disseminacao_conhecimento",
    name: "Estratégias de disseminação",
    description: "Canais, eventos e parcerias para disseminar o conhecimento.",
    wordLimit: 1000,
    marker: "DISSEMINACAO",
  },
  {
    path: "detalhamento_projeto.infraestrutura_apoio_tecnico",
    name: "Infraestrutura e apoio técnico",
    description: "Infraestrutura disponível e apoio técnico para execução, com base no projeto.",
    wordLimit: 1000,
    marker: "INFRAESTRUTURA",
  },
  {
    path: "coordenador_projeto.resumo_experiencia_profissional",
    name: "Experiência do coordenador",
    description: "Resumo da experiência profissional do coordenador a partir da equipe/qualificação do projeto.",
    wordLimit: 500,
    marker: "COORD_EXPERIENCIA",
  },
];

function asRecord(v: unknown): Record<string, any> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : {};
}

function joinLines(...parts: Array<string | null | undefined>): string {
  return parts
    .map((p) => (p == null ? "" : String(p).trim()))
    .filter(Boolean)
    .join("\n\n");
}

function getByPath(obj: Record<string, any>, path: string): unknown {
  return path.split(".").reduce<any>((acc, key) => (acc == null ? undefined : acc[key]), obj);
}

function setByPath(obj: Record<string, any>, path: string, value: unknown): void {
  const parts = path.split(".");
  let cur: any = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i]!;
    if (!cur[key] || typeof cur[key] !== "object") cur[key] = {};
    cur = cur[key];
  }
  cur[parts[parts.length - 1]!] = value;
}

function enforceWordLimit(text: string, wordLimit: number | null | undefined): string {
  if (!wordLimit || !Number.isFinite(wordLimit) || wordLimit <= 0) return text;
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length <= wordLimit) return text.trim();
  return words.slice(0, wordLimit).join(" ");
}

export function flattenProjetoForPrompt(projeto: any): string {
  const c = asRecord(projeto?.conteudo);
  const origem = asRecord(c.origem);
  const parts = [
    projeto?.titulo ? `Título: ${projeto.titulo}` : "",
    projeto?.resumo ? `Resumo (meta): ${projeto.resumo}` : "",
    projeto?.objetivos ? `Objetivos (meta): ${projeto.objetivos}` : "",
    projeto?.area ? `Área: ${projeto.area}` : "",
    origem.tipo || origem.descricao
      ? `Origem: ${[origem.tipo, origem.descricao, origem.ano].filter(Boolean).join(" — ")}`
      : "",
    c.titulo_ingles ? `Título (EN): ${c.titulo_ingles}` : "",
    Array.isArray(c.palavras_chave) && c.palavras_chave.length
      ? `Palavras-chave (PT): ${c.palavras_chave.join(", ")}`
      : "",
    Array.isArray(c.palavras_chave_ingles) && c.palavras_chave_ingles.length
      ? `Palavras-chave (EN): ${c.palavras_chave_ingles.join(", ")}`
      : "",
    c.inicio_previsto ? `Início previsto: ${c.inicio_previsto}` : "",
    c.duracao_meses ? `Duração (meses): ${c.duracao_meses}` : "",
    c.resumo_executivo ? `Resumo executivo:\n${c.resumo_executivo}` : "",
    c.caracterizacao_problema ? `Problema:\n${c.caracterizacao_problema}` : "",
    c.objetivo_geral ? `Objetivo geral:\n${c.objetivo_geral}` : "",
    c.objetivos_especificos ? `Objetivos específicos:\n${c.objetivos_especificos}` : "",
    c.metas ? `Metas:\n${c.metas}` : "",
    c.metodologia ? `Metodologia:\n${c.metodologia}` : "",
    c.gestao_execucao ? `Gestão da execução:\n${c.gestao_execucao}` : "",
    c.cronograma ? `Cronograma:\n${c.cronograma}` : "",
    c.relevancia_setor_produtivo
      ? `Relevância setor produtivo:\n${c.relevancia_setor_produtivo}`
      : "",
    c.atendimento_demandas_produtivas_sociais
      ? `Atendimento a demandas produtivas/sociais:\n${c.atendimento_demandas_produtivas_sociais}`
      : "",
    c.resultados_esperados ? `Resultados esperados:\n${c.resultados_esperados}` : "",
    c.impactos ? `Impactos:\n${c.impactos}` : "",
    c.instituicoes_colaboradoras
      ? `Instituições colaboradoras:\n${c.instituicoes_colaboradoras}`
      : "",
    c.financiamentos_anteriores
      ? `Financiamentos anteriores:\n${c.financiamentos_anteriores}`
      : "",
    c.maturidade_tecnologica ? `Maturidade tecnológica:\n${c.maturidade_tecnologica}` : "",
    c.resultados_ja_alcancados
      ? `Resultados já alcançados:\n${c.resultados_ja_alcancados}`
      : "",
    c.potencial_producao_tecnologica
      ? `Potencial produção tecnológica:\n${c.potencial_producao_tecnologica}`
      : "",
    c.potencial_empreendedorismo
      ? `Potencial empreendedorismo:\n${c.potencial_empreendedorismo}`
      : "",
    c.equipe ? `Equipe:\n${c.equipe}` : "",
    c.instituicoes ? `Instituições:\n${c.instituicoes}` : "",
    c.orcamento_estimado ? `Orçamento:\n${c.orcamento_estimado}` : "",
    c.referencias ? `Referências:\n${c.referencias}` : "",
    c.texto_completo ? `Texto integral do projeto:\n${String(c.texto_completo).slice(0, 12000)}` : "",
  ];
  const out = joinLines(...parts);
  return out.length > 14000 ? `${out.slice(0, 14000)}\n…` : out;
}

function createEmptyCampos(): Record<string, any> {
  return {
    titulo_projeto: "",
    versao: "1.3",
    eixo_estrategico: { selecionado: null, eixo1_temas: [], eixo2_temas: [], eixo3_temas: [] },
    instituicao_executora: { nome: "", sigla: "", municipio: "", cnpj: "" },
    representante_legal: { nome: "", cargo_ato_nomeacao: "", emails: [""], telefones: [""] },
    coordenador_projeto: {
      nome: "",
      instituicao_vinculo: "",
      departamento: "",
      cargo_exercido: "",
      emails: [""],
      telefones: [""],
      participa_grupo_pesquisa_cnpq: null,
      grupo_pesquisa_cnpq: "",
      cv_lattes: "",
      orcid: "",
      resumo_experiencia_profissional: "",
    },
    detalhamento_projeto: {
      titulo: "",
      modalidade: null,
      duracao_meses: null,
      valor_projeto: "",
      possui_outras_fontes_fomento: null,
      outras_fontes_fomento: "",
      ods_selecionados: [],
      grande_area_conhecimento: null,
      subareas_conhecimento: [],
      tipo_contribuicao_inovacao: [],
      caracterizacao_contribuicao_inovacao: "",
      resumo_publicavel: "",
      palavras_chave: [],
      caracterizacao_problema: "",
      potencial_fortalecimento_linha_pesquisa: "",
      descricao_avancao_cti: "",
      qualificacao_equipe: "",
      objetivo_geral: "",
      objetivos_especificos: [],
      detalhamento_projeto: "",
      caracterizacao_interdisciplinaridade: "",
      promocao_popularizacao: {
        publico_alvo: "",
        estrategias_traducao_conhecimento: "",
        estrategias_disseminacao_conhecimento: "",
      },
      beneficios_resultados_esperados: "",
      impactos_esperados: {
        impacto_cientifico: "",
        impacto_tecnologico: "",
        impacto_economico: "",
        impacto_social_ambiental: "",
      },
      indicadores_acompanhamento: [],
      riscos_mitigacao: [],
      infraestrutura_apoio_tecnico: "",
      referencias: "",
      declaracao_proponente: false,
    },
    equipe_projeto: [],
    recursos_financeiros: {
      materiais_permanentes: [],
      materiais_consumo: [],
      passagens_diarias: [],
      servicos_terceiros: [],
      bolsas: [],
    },
  };
}

/** Seed estrutural (sem IA) a partir do projeto. */
export function seedCamposFromProjeto(projeto: any): Record<string, any> {
  const campos = createEmptyCampos();
  const c = asRecord(projeto?.conteudo);
  const titulo = String(projeto?.titulo || "").trim();
  campos.titulo_projeto = titulo;
  campos.detalhamento_projeto.titulo = titulo;
  campos.detalhamento_projeto.resumo_publicavel = String(c.resumo_executivo || projeto?.resumo || "").trim();
  campos.detalhamento_projeto.palavras_chave = Array.isArray(c.palavras_chave)
    ? c.palavras_chave.map(String).filter(Boolean).slice(0, 6)
    : [];
  campos.detalhamento_projeto.caracterizacao_problema = String(c.caracterizacao_problema || "").trim();
  campos.detalhamento_projeto.objetivo_geral = String(c.objetivo_geral || projeto?.objetivos || "").trim();
  const objText = String(c.objetivos_especificos || "").trim();
  if (objText) {
    campos.detalhamento_projeto.objetivos_especificos = objText
      .split(/\n+/)
      .map((l) => l.replace(/^\s*\d+[\).\-\s]+/, "").trim())
      .filter(Boolean)
      .map((descricao) => ({
        descricao,
        entregas: [],
        criterios_aceitacao: "",
        responsaveis: [],
        cronograma: {},
      }));
  }
  campos.detalhamento_projeto.detalhamento_projeto = joinLines(
    c.metodologia,
    c.gestao_execucao,
    c.metas ? `Metas:\n${c.metas}` : "",
    c.texto_completo,
  );
  campos.detalhamento_projeto.beneficios_resultados_esperados = joinLines(
    c.resultados_esperados,
    c.resultados_ja_alcancados ? `Já alcançados:\n${c.resultados_ja_alcancados}` : "",
  );
  campos.detalhamento_projeto.impactos_esperados.impacto_cientifico = String(c.impactos || "").trim();
  campos.detalhamento_projeto.impactos_esperados.impacto_tecnologico = String(
    c.potencial_producao_tecnologica || "",
  ).trim();
  campos.detalhamento_projeto.impactos_esperados.impacto_economico = String(
    c.relevancia_setor_produtivo || "",
  ).trim();
  campos.detalhamento_projeto.impactos_esperados.impacto_social_ambiental = String(
    c.atendimento_demandas_produtivas_sociais || "",
  ).trim();
  campos.detalhamento_projeto.caracterizacao_contribuicao_inovacao = joinLines(
    c.maturidade_tecnologica,
    c.potencial_empreendedorismo,
  );
  campos.detalhamento_projeto.potencial_fortalecimento_linha_pesquisa = String(
    c.relevancia_setor_produtivo || "",
  ).trim();
  campos.detalhamento_projeto.qualificacao_equipe = String(c.equipe || "").trim();
  campos.detalhamento_projeto.referencias = String(c.referencias || "").trim();
  campos.detalhamento_projeto.valor_projeto = String(c.orcamento_estimado || "").trim();
  const duracao = parseInt(String(c.duracao_meses || "").replace(/\D/g, ""), 10);
  if (Number.isFinite(duracao) && duracao > 0) {
    campos.detalhamento_projeto.duracao_meses = duracao;
  }
  if (c.financiamentos_anteriores) {
    campos.detalhamento_projeto.possui_outras_fontes_fomento = true;
    campos.detalhamento_projeto.outras_fontes_fomento = String(c.financiamentos_anteriores).trim();
  }
  campos.detalhamento_projeto.infraestrutura_apoio_tecnico = joinLines(
    c.instituicoes,
    c.instituicoes_colaboradoras,
    c.cronograma,
  );
  campos.detalhamento_projeto.promocao_popularizacao.publico_alvo = String(c.impactos || "")
    .trim()
    .slice(0, 800);
  campos.coordenador_projeto.resumo_experiencia_profissional = String(c.equipe || "")
    .trim()
    .slice(0, 2000);
  if (c.instituicoes) {
    campos.instituicao_executora.nome =
      String(c.instituicoes).split("—")[0]?.trim() || String(c.instituicoes);
  }
  return campos;
}

function parseObjetivosEspecificos(text: string): Array<Record<string, any>> {
  const lines = text
    .split(/\n+/)
    .map((l) => l.replace(/^\s*[-*•]?\s*\d+[\).\-\s]+/, "").replace(/^\s*[-*•]\s+/, "").trim())
    .filter(Boolean);
  if (!lines.length && text.trim()) {
    return [
      {
        descricao: text.trim(),
        entregas: [],
        criterios_aceitacao: "",
        responsaveis: [],
        cronograma: {},
      },
    ];
  }
  return lines.map((descricao) => ({
    descricao,
    entregas: [],
    criterios_aceitacao: "",
    responsaveis: [],
    cronograma: {},
  }));
}

function buildAdaptPrompt(input: {
  field: AdaptField;
  projetoBlock: string;
  editalBlock: string;
  seedText: string;
  perfilBlock?: string;
}): string {
  const limits = input.field.wordLimit
    ? `Limite: no máximo ${input.field.wordLimit} palavras.`
    : "";
  return [
    "Você é um redator especializado em propostas de fomento.",
    "Tarefa: ADAPTAR o material do PROJETO-FONTE para ESTE campo da proposta deste EDITAL.",
    "Use os fatos, objetivos e conteúdo do projeto. NÃO invente dados, números, parceiros ou resultados inexistentes.",
    "Reescreva no tom e foco do edital (elegibilidade, prioridade temática, linguagem institucional).",
    "Não copie descrição genérica do programa de fomento.",
    "Responda APENAS com o texto final do campo, sem markdown de título e sem explicações.",
    "",
    `Campo: ${input.field.name}`,
    `Instrução do campo: ${input.field.description}`,
    limits,
    "",
    "=== PROJETO-FONTE (fonte da verdade do conteúdo) ===",
    input.projetoBlock || "(vazio)",
    "",
    "=== EDITAL (referência de adaptação) ===",
    input.editalBlock || "(sem resumo estruturado)",
    "",
    input.perfilBlock
      ? `=== PROPONENTE (perfil e currículo — use para dados da equipe, instituição e experiência) ===\n${input.perfilBlock}\n`
      : "",
    input.seedText
      ? `=== RASCUNHO INICIAL (opcional — melhore/adapte; não ignore o edital) ===\n${input.seedText}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function applyFieldValue(
  campos: Record<string, any>,
  field: AdaptField,
  rawText: string,
): void {
  let text = enforceWordLimit(String(rawText || "").trim(), field.wordLimit);
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("“") && text.endsWith("”"))) {
    text = text.slice(1, -1).trim();
  }
  if (!text) return;
  if (field.asObjetivosEspecificos) {
    setByPath(campos, field.path, parseObjetivosEspecificos(text));
  } else {
    setByPath(campos, field.path, text);
    if (field.path === "titulo_projeto") {
      setByPath(campos, "detalhamento_projeto.titulo", text);
    }
  }
}

export type AdaptProgress = {
  current: number;
  total: number;
  field: string;
};

export type GerarPropostaFromProjetoResult = {
  campos: Record<string, any>;
  fieldsAdapted: string[];
  fieldsFailed: Array<{ field: string; error: string }>;
};

export function getAdaptFieldsTotal(): number {
  return ADAPT_FIELDS.length;
}

/** Seções escritas em paralelo (cada uma é uma chamada independente ao modelo). */
const ADAPT_CONCURRENCY = 4;

/** Adapta campos narrativos do formulário com IA (projeto + edital), campo a campo. */
export async function adaptCamposWithAi(deps: {
  config: AppConfig;
  supabase: SupabaseGateway;
  projeto: any;
  editalId: string;
  seed: Record<string, any>;
  /** Resumo do edital já montado (senão usa o resumo estruturado do banco). */
  editalBlock?: string;
  /** Dados do proponente, quando a proposta é escrita a partir do perfil. */
  perfilBlock?: string;
  /** Campos que o chamador preenche sem IA (ex.: referências vindas da busca na internet). */
  skipPaths?: string[];
  onProgress?: (p: AdaptProgress) => void | Promise<void>;
}): Promise<GerarPropostaFromProjetoResult> {
  const projetoBlock = flattenProjetoForPrompt(deps.projeto);
  let editalBlock = String(deps.editalBlock || "").trim();
  if (!editalBlock) {
    const ctx = await deps.supabase.fetchAiFieldContext({ editalId: deps.editalId });
    editalBlock = String(ctx.editalSummary || "").slice(0, 3500);
  }

  const campos = JSON.parse(JSON.stringify(deps.seed)) as Record<string, any>;
  const resultados = new Map<string, string>();
  const fieldsFailed: Array<{ field: string; error: string }> = [];
  const fields = ADAPT_FIELDS.filter((f) => !deps.skipPaths?.includes(f.path));
  const total = fields.length;
  let next = 0;
  let done = 0;
  let stop = false;

  const worker = async () => {
    while (!stop && next < fields.length) {
      const field = fields[next++]!;
      const seedVal = getByPath(deps.seed, field.path);
      const seedText =
        field.asObjetivosEspecificos && Array.isArray(seedVal)
          ? seedVal.map((o: any, idx: number) => `${idx + 1}. ${o?.descricao || ""}`).join("\n")
          : String(seedVal || "").trim();
      try {
        const llmOpts = await resolveFieldLlmOptions(deps.config, {
          word_limit: field.wordLimit,
          char_limit: null,
        });
        const raw = await ollamaChatGenerate(
          deps.config,
          buildAdaptPrompt({ field, projetoBlock, editalBlock, seedText, perfilBlock: deps.perfilBlock }),
          llmOpts,
        );
        if (String(raw || "").trim()) resultados.set(field.path, raw);
        else fieldsFailed.push({ field: field.name, error: "IA retornou vazio" });
      } catch (e) {
        // `fields_failed` vai para o cliente: só mensagens públicas (detalhe técnico fica no log).
        console.warn(`[gerarPropostaFromProjeto] campo "${field.name}":`, e instanceof Error ? e.message : e);
        const publicError = isAiTimeoutError(e)
          ? AI_TIMEOUT_PUBLIC_ERROR
          : isOllamaConnectionError(e)
            ? UNAVAILABLE_PUBLIC_ERROR
            : GENERIC_PUBLIC_ERROR;
        fieldsFailed.push({ field: field.name, error: publicError });
        // Conexão caiu ou o provedor recusou (modelo indisponível, chave, cota): os demais
        // campos falhariam igual — não gastar dezenas de chamadas.
        const msg = e instanceof Error ? e.message : String(e);
        if (isOllamaConnectionError(e) || /OpenRouter chat 4\d\d/.test(msg)) stop = true;
      }
      done += 1;
      await deps.onProgress?.({ current: done, total, field: field.name });
    }
  };
  await Promise.all(Array.from({ length: ADAPT_CONCURRENCY }, () => worker()));

  // Aplica na ordem do formulário (o título também alimenta detalhamento_projeto.titulo).
  const fieldsAdapted: string[] = [];
  for (const field of ADAPT_FIELDS) {
    const raw = resultados.get(field.path);
    if (raw == null) continue;
    applyFieldValue(campos, field, raw);
    fieldsAdapted.push(field.name);
  }

  return { campos, fieldsAdapted, fieldsFailed };
}
