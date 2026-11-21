import type { EditalDocumento, SupabaseGateway } from "../infra/gateways.js";
import { openRouterChatMessages } from "../infra/openrouter.js";
import {
  GRANDES_AREAS_CNPQ,
  normalizePublicoAlvo,
  PUBLICOS_ESPECIFICOS,
  TIPOS_PROPONENTE,
  TITULACOES,
  type PublicoAlvo,
} from "../lib/perfilElegibilidade.js";
import { blocoFontes, editalChatModel, REGRAS_CITACAO } from "./editalChat.js";

/**
 * "Leitura dinâmica" do edital: os principais pontos no formato que o NotebookLM devolve para o prompt
 * da equipe (cronograma, valor por projeto, áreas, público-alvo, uso dos recursos, pontuação, demais pontos).
 * Na mesma chamada extrai o `publico_alvo` estruturado usado no match de indicações por perfil.
 * Resultado fica em cache nas colunas `leitura_dinamica` / `publico_alvo`.
 */

export const LEITURA_VERSAO = 1;

export const SECOES_LEITURA = [
  {
    chave: "cronograma",
    titulo: "Cronograma",
    instrucao:
      "Tabela markdown | Etapa | Data | com TODAS as datas: lançamento, submissão (início e fim, com horário se houver), habilitação, resultado preliminar, recursos, resultado final, contratação/assinatura, liberação dos recursos, início e duração da execução. Se alguma data não for informada, diga.",
  },
  {
    chave: "valores",
    titulo: "Valor por projeto e distribuição dos recursos",
    instrucao:
      "Valor global da chamada; valor mínimo/máximo POR PROJETO em cada faixa, linha ou modalidade (tabela se houver mais de uma); nº de projetos previstos; distribuição por região/faixa/cota; contrapartida exigida; nº de parcelas/desembolsos; bolsas incluídas.",
  },
  {
    chave: "areas",
    titulo: "Áreas de interesse",
    instrucao: "Linhas temáticas, áreas prioritárias, temas induzidos, tecnologias ou setores, com o que cada um abrange.",
  },
  {
    chave: "publico",
    titulo: "Público-alvo e requisitos de elegibilidade",
    instrucao:
      "Quem pode ser proponente (instituição) e quem pode ser coordenador (pessoa): natureza jurídica, titulação mínima, vínculo exigido, residência/sede na UF, tempo de doutorado, bolsa PQ, parcerias obrigatórias (ICT–empresa), número de propostas por proponente, e quem NÃO pode participar.",
  },
  {
    chave: "recursos",
    titulo: "Uso dos recursos (custeio, capital, fundação de apoio)",
    instrucao:
      "Itens financiáveis separados em custeio, capital e bolsas (com limites/percentuais); itens vedados; se permite pagamento de pessoal/CLT; se permite gestão por fundação de apoio e a taxa/despesas operacionais (DOA) aceita; regras de remanejamento; contrapartida; plataforma de execução/prestação de contas (ex.: TransfereGov) e regime de compras (ex.: Lei 14.133).",
  },
  {
    chave: "selecao",
    titulo: "Critérios de seleção e pontuação",
    instrucao:
      "Etapas de avaliação; tabela | Critério | Peso/Pontuação máxima | com todos os critérios; nota mínima de corte (geral e por critério); bônus/induções; critérios de desempate.",
  },
  {
    chave: "outros",
    titulo: "Demais pontos de atenção",
    instrucao:
      "Documentos exigidos na submissão, forma e sistema de submissão, limites de páginas, prestação de contas, propriedade intelectual, contatos, e pegadinhas que costumam eliminar propostas.",
  },
] as const;

export type SecaoLeitura = { chave: string; titulo: string; conteudo_md: string };
export type LeituraDinamica = {
  versao: number;
  secoes: SecaoLeitura[];
  destaques: {
    valor_por_projeto: string | null;
    prazo_submissao: string | null;
    duracao: string | null;
    publico: string | null;
  };
  /** Fontes na ordem usada nas citações [n, p. X]. */
  fontes: Array<{ id: number; nome: string; paginas: number | null }>;
  modelo: string;
  sem_pdf: boolean;
  gerado_em: string;
};

function enumList(obj: Record<string, string>): string {
  return Object.entries(obj)
    .map(([k, v]) => `"${k}" (${v})`)
    .join(", ");
}

export function buildLeituraPrompt(): string {
  const secoes = SECOES_LEITURA.map((s) => `- "${s.chave}" — ${s.titulo}: ${s.instrucao}`).join("\n");
  return [
    "Favor indicar os principais pontos do edital: cronograma, valor por projeto, áreas de interesse, público alvo,",
    "possibilidades de uso dos recursos (custeio, capital, uso de fundação de apoio), pontuação exigida para seleção,",
    "e demais pontos necessários para uma leitura dinâmica do edital.",
    "",
    "Formato da resposta (exatamente estes blocos, nesta ordem, sem nada fora deles):",
    "<publico_alvo>",
    '{ "tipos_proponente": [..] | null, "ufs": [..] | null, "titulacao_minima": string | null, "max_anos_doutorado": number | null,',
    '  "exige_vinculo_institucional": boolean | null, "aceita_aposentado": boolean | null, "aceita_bolsista": boolean | null,',
    '  "areas_cnpq": [..] | null, "publico_especifico": [..], "exige_bolsa_pq": boolean | null, "resumo": string }',
    "</publico_alvo>",
    "<destaques>",
    '{ "valor_por_projeto": string | null, "prazo_submissao": string | null, "duracao": string | null, "publico": string | null }',
    "</destaques>",
    ...SECOES_LEITURA.map((s) => `<secao chave="${s.chave}">\n(markdown)\n</secao>`),
    "Os blocos <publico_alvo> e <destaques> são JSON válido. As seções são markdown puro (não JSON).",
    "",
    "destaques: frases curtíssimas (até ~80 caracteres) para cartões de resumo. Ex.: \"até R$ 300.000,00\",",
    '"30/01/2027 às 17h", "24 meses", "ICTs públicas e privadas do ES". null se o edital não informar.',
    "",
    "Seções: markdown objetivo e completo, para quem precisa decidir em 2 minutos se vale submeter. Não repita o",
    "título da seção no conteúdo (ele já é exibido); use no máximo subtítulos ####. Cada seção:",
    secoes,
    `Em todas as seções: ${REGRAS_CITACAO} Copie valores e datas exatamente. Se o edital não tratar do tema,`,
    'escreva "O edital não informa." (não invente).',
    "",
    "publico_alvo (estruturado, usado para cruzar com o perfil do usuário; use null quando o edital não disser):",
    `- "tipos_proponente": lista dentre ${enumList(TIPOS_PROPONENTE)}. Quem pode SUBMETER/ser instituição`,
    '  proponente ou executora. "ICTs" em geral = ict_publica e ict_privada. Empresa inclui startups; use "startup"',
    '  sozinho só se o edital for exclusivo para startups. Inclua "fundacao_apoio" quando o edital aceitar fundações de',
    "  apoio como proponentes/executoras. null se não for possível determinar.",
    '- "ufs": lista de siglas de UF onde o proponente precisa ter sede/residência; null se for nacional.',
    `- "titulacao_minima": um de ${TITULACOES.map((t) => `"${t}"`).join(", ")} exigido do coordenador; null se não houver.`,
    '- "max_anos_doutorado": número máximo de anos desde o doutorado (editais de jovem doutor); null se não houver.',
    '- "exige_vinculo_institucional": true se o coordenador precisa ter vínculo formal com a instituição proponente/executora.',
    '- "aceita_aposentado", "aceita_bolsista": true/false se o edital disser explicitamente; senão null.',
    `- "areas_cnpq": códigos das grandes áreas CNPq do edital dentre ${enumList(GRANDES_AREAS_CNPQ)}; null se aceita todas as áreas.`,
    `- "publico_especifico": lista (pode ser vazia) dentre ${enumList(PUBLICOS_ESPECIFICOS)} quando o edital for exclusivo ou tiver cota/linha específica para esse público.`,
    '- "exige_bolsa_pq": true se o coordenador precisa ser bolsista de produtividade CNPq (PQ/DT).',
    '- "resumo": 1 frase dizendo quem pode participar.',
  ].join("\n");
}

/** JSON curto de um bloco; tolera cercas ``` e texto em volta. */
export function parseJsonBloco(text: string | undefined): Record<string, any> | null {
  if (!text) return null;
  const t = text.replace(/```(?:json)?/gi, "");
  const i = t.indexOf("{");
  const j = t.lastIndexOf("}");
  if (i < 0 || j <= i) return null;
  try {
    return JSON.parse(t.slice(i, j + 1));
  } catch {
    return null;
  }
}

/** Separa a resposta em blocos <publico_alvo>, <destaques> e <secao chave="…">. */
export function parseBlocosLeitura(text: string): {
  publicoAlvo: Record<string, any> | null;
  destaques: Record<string, any> | null;
  secoes: Record<string, string>;
} {
  const bloco = (tag: string) => text.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "i"))?.[1];
  const secoes: Record<string, string> = {};
  for (const m of text.matchAll(/<secao\s+chave="([a-z_]+)"\s*>([\s\S]*?)<\/secao>/gi)) {
    secoes[m[1]] = m[2].trim();
  }
  return { publicoAlvo: parseJsonBloco(bloco("publico_alvo")), destaques: parseJsonBloco(bloco("destaques")), secoes };
}

/** Remove um "## Título" inicial igual ao título da seção (o modelo às vezes repete). */
export function semTituloRepetido(md: string, titulo: string): string {
  const t = md.trim();
  const m = t.match(/^#{1,6}\s*(.+)\n+/);
  if (!m) return t;
  const norm = (x: string) => x.toLowerCase().replace(/[^a-zà-ú0-9]+/g, "");
  const a = norm(m[1]);
  const b = norm(titulo);
  return a && (b.startsWith(a) || a.startsWith(b)) ? t.slice(m[0].length).trim() : t;
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 200) : null);

export async function gerarLeituraDinamica(
  doc: EditalDocumento,
): Promise<{ leitura: LeituraDinamica; publicoAlvo: PublicoAlvo | null; usage: unknown }> {
  const fontes = blocoFontes(doc);
  const system = [
    "Você é um analista de projetos de fomento à pesquisa e inovação. Lê editais e extrai os pontos que importam",
    "para decidir se vale submeter uma proposta. Use exclusivamente as fontes abaixo.",
    "",
    fontes.texto,
  ].join("\n");

  let lastErr = "";
  for (let tentativa = 0; tentativa < 3; tentativa++) {
    const out = await openRouterChatMessages(
      [
        { role: "system", content: system },
        { role: "user", content: buildLeituraPrompt() },
      ],
      { model: editalChatModel(), maxTokens: 12000, temperature: tentativa === 0 ? 0.1 : 0.3, timeoutMs: 180_000 },
    ).catch((e: unknown) => {
      lastErr = e instanceof Error ? e.message : String(e);
      return null;
    });
    if (!out) continue;
    const blocos = parseBlocosLeitura(out.content);
    const encontradas = SECOES_LEITURA.filter((s) => blocos.secoes[s.chave]).length;
    if (encontradas < 5) {
      lastErr = `resposta fora do formato (finish=${out.finishReason}, ${encontradas}/7 seções, ${out.content.length} chars)`;
      continue;
    }
    const secoes: SecaoLeitura[] = SECOES_LEITURA.map((s) => ({
      chave: s.chave,
      titulo: s.titulo,
      conteudo_md: semTituloRepetido(blocos.secoes[s.chave] ?? "", s.titulo) || "O edital não informa.",
    }));
    const d = blocos.destaques || {};
    return {
      leitura: {
        versao: LEITURA_VERSAO,
        secoes,
        destaques: {
          valor_por_projeto: str(d.valor_por_projeto),
          prazo_submissao: str(d.prazo_submissao),
          duracao: str(d.duracao),
          publico: str(d.publico),
        },
        fontes: fontes.temPdf
          ? doc.arquivos.map((a, i) => ({ id: i + 1, nome: a.nome, paginas: a.paginas }))
          : [{ id: 1, nome: "Resumo do catálogo Origem.Lab", paginas: null }],
        modelo: out.model,
        sem_pdf: !fontes.temPdf,
        gerado_em: new Date().toISOString(),
      },
      publicoAlvo: fontes.temPdf ? normalizePublicoAlvo(blocos.publicoAlvo) : null,
      usage: out.usage,
    };
  }
  throw new Error(`Leitura dinâmica: falha ao gerar (${lastErr})`);
}

export function leituraValida(raw: unknown): raw is LeituraDinamica {
  const r = raw as LeituraDinamica | null;
  return Boolean(r && Array.isArray(r.secoes) && r.secoes.length && (r.versao ?? 0) >= LEITURA_VERSAO);
}

/** Pedidos em andamento por edital: evita gerar duas vezes se dois usuários abrirem juntos. */
const emAndamento = new Map<string, Promise<LeituraDinamica | null>>();

/**
 * Retorna a leitura em cache ou gera (e grava). null = edital inexistente.
 * Edital sem PDF indexado: gera a partir do catálogo, mas NÃO grava (o PDF pode chegar depois).
 */
export async function obterLeituraDinamica(
  supabase: SupabaseGateway,
  editalId: string,
  opts: { force?: boolean } = {},
): Promise<LeituraDinamica | null> {
  const key = editalId;
  const pending = emAndamento.get(key);
  if (pending && !opts.force) return pending;

  const run = (async () => {
    const doc = await supabase.fetchEditalDocumento(editalId);
    if (!doc) return null;
    if (!opts.force && leituraValida(doc.edital.leitura_dinamica)) return doc.edital.leitura_dinamica;
    const { leitura, publicoAlvo } = await gerarLeituraDinamica(doc);
    if (!leitura.sem_pdf) {
      // Falha ao gravar o cache (ex.: migration 20261121 ainda não aplicada) não impede de mostrar a leitura.
      await supabase
        .saveEditalLeitura({
          editalId,
          tabela: doc.tabela,
          leitura: leitura as unknown as Record<string, unknown>,
          publicoAlvo: publicoAlvo as unknown as Record<string, unknown> | null,
        })
        .catch((e: unknown) => console.warn(`[leitura] cache não gravado para ${editalId}: ${e instanceof Error ? e.message : e}`));
    }
    return leitura;
  })();
  emAndamento.set(key, run);
  try {
    return await run;
  } finally {
    emAndamento.delete(key);
  }
}
