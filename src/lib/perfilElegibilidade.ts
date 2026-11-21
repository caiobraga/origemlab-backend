/**
 * Perfil de elegibilidade (pessoa) × público-alvo do edital.
 *
 * Perfil: colunas novas em `profiles` (uf, tipo_proponente, vinculo, instituicao, palavras_chave) +
 * o que já existe em `curriculum_data` (formacao → titulação/ano; areasAtuacaoCnpq → grandes áreas CNPq).
 * Edital: `publico_alvo` (jsonb) extraído junto com a leitura dinâmica (usecases/editalLeitura.ts).
 *
 * Regra geral: dado ausente no edital nunca exclui — vira alerta "confirme" ou fica neutro.
 * Os mesmos enums existem no front em `client/src/lib/perfilElegibilidade.ts`; mantenha os dois iguais.
 */

import { normalizeMatchText, normalizeProjetoUfs, type Uf } from "./projetoEditalMatch.js";

export const TIPOS_PROPONENTE = {
  ict_publica: "Universidade ou instituto de pesquisa público (ICT pública)",
  ict_privada: "Universidade ou ICT privada sem fins lucrativos",
  empresa: "Empresa",
  startup: "Startup",
  osc: "ONG, OSC, cooperativa ou associação",
  fundacao_apoio: "Fundação de apoio",
  sem_vinculo: "Pessoa física sem vínculo institucional",
} as const;
export type TipoProponente = keyof typeof TIPOS_PROPONENTE;

export const VINCULOS = {
  servidor_efetivo: "Servidor(a) efetivo(a) / docente do quadro",
  clt: "Empregado(a) CLT",
  temporario: "Contrato temporário / professor substituto / visitante",
  bolsista: "Bolsista (pós-doc, DTI, fixação etc.)",
  aposentado: "Aposentado(a) com vínculo (colaborador, emérito)",
  estudante: "Estudante de pós-graduação",
  socio: "Sócio(a) ou dirigente da empresa/entidade",
  sem_vinculo: "Sem vínculo",
} as const;
export type Vinculo = keyof typeof VINCULOS;

export const TITULACOES = ["graduacao", "especializacao", "mestrado", "doutorado", "pos_doutorado"] as const;
export type Titulacao = (typeof TITULACOES)[number];
export const TITULACAO_LABEL: Record<Titulacao, string> = {
  graduacao: "graduação",
  especializacao: "especialização",
  mestrado: "mestrado",
  doutorado: "doutorado",
  pos_doutorado: "pós-doutorado",
};

/** Grandes áreas do CNPq (códigos da tabela usada em CnpqAreasAtuacaoForm). */
export const GRANDES_AREAS_CNPQ: Record<string, string> = {
  "10000003": "Ciências Exatas e da Terra",
  "20000006": "Ciências Biológicas",
  "30000009": "Engenharias",
  "40000001": "Ciências da Saúde",
  "50000004": "Ciências Agrárias",
  "60000007": "Ciências Sociais Aplicadas",
  "70000000": "Ciências Humanas",
  "80000002": "Linguística, Letras e Artes",
};

export const PUBLICOS_ESPECIFICOS = {
  mulheres: "mulheres",
  pessoas_negras: "pessoas negras",
  indigenas: "indígenas",
  quilombolas: "quilombolas",
  pcd: "pessoas com deficiência",
  jovens_pesquisadores: "jovens pesquisadores",
  estudantes: "estudantes",
} as const;
export type PublicoEspecifico = keyof typeof PUBLICOS_ESPECIFICOS;

export type PerfilElegibilidade = {
  uf: Uf | null;
  tipo_proponente: TipoProponente | null;
  vinculo: Vinculo | null;
  instituicao: string | null;
  titulacao: Titulacao | null;
  /** Ano de conclusão da maior titulação concluída. */
  ano_titulacao: number | null;
  ano_doutorado: number | null;
  areas_cnpq: string[];
  palavras_chave: string[];
  sexo: string | null;
  user_type: "pesquisador" | "consultor";
};

export type PublicoAlvo = {
  tipos_proponente: TipoProponente[] | null;
  ufs: Uf[] | null;
  titulacao_minima: Titulacao | null;
  max_anos_doutorado: number | null;
  exige_vinculo_institucional: boolean | null;
  aceita_aposentado: boolean | null;
  aceita_bolsista: boolean | null;
  areas_cnpq: string[] | null;
  publico_especifico: PublicoEspecifico[];
  exige_bolsa_pq: boolean | null;
  resumo: string | null;
};

const isKey = <T extends object>(obj: T, k: unknown): k is keyof T =>
  typeof k === "string" && Object.prototype.hasOwnProperty.call(obj, k);

function titulacaoFromNivel(nivel: unknown): Titulacao | null {
  const n = normalizeMatchText(nivel);
  if (!n.trim()) return null;
  if (/pos.?dout/.test(n)) return "pos_doutorado";
  if (/doutor|phd/.test(n)) return "doutorado";
  if (/mestr/.test(n)) return "mestrado";
  if (/especial|mba/.test(n)) return "especializacao";
  if (/gradua|bacharel|licenc|tecnolog/.test(n)) return "graduacao";
  return null;
}

function ano(v: unknown): number | null {
  const m = String(v ?? "").match(/\b(19|20)\d{2}\b/);
  return m ? Number(m[0]) : null;
}

/** Lê o perfil de elegibilidade de uma linha de `profiles`. */
export function perfilFromProfileRow(row: Record<string, any> | null | undefined): PerfilElegibilidade {
  const p = row || {};
  const cv = (p.curriculum_data && typeof p.curriculum_data === "object" ? p.curriculum_data : {}) as Record<string, any>;

  let titulacao: Titulacao | null = null;
  let anoTitulacao: number | null = null;
  let anoDoutorado: number | null = null;
  for (const f of Array.isArray(cv.formacao) ? cv.formacao : []) {
    const t = titulacaoFromNivel(f?.nivel);
    if (!t || f?.emAndamento) continue;
    const a = ano(f?.anoConclusao);
    if (t === "doutorado" && a) anoDoutorado = a;
    if (!titulacao || TITULACOES.indexOf(t) > TITULACOES.indexOf(titulacao)) {
      titulacao = t;
      anoTitulacao = a;
    }
  }

  const areas = new Set<string>();
  for (const a of Array.isArray(cv.areasAtuacaoCnpq) ? cv.areasAtuacaoCnpq : []) {
    const cod = String(a?.grandeArea?.codigo ?? "");
    if (GRANDES_AREAS_CNPQ[cod]) areas.add(cod);
  }

  const palavras = (Array.isArray(p.palavras_chave) ? p.palavras_chave : [])
    .map((x: unknown) => String(x ?? "").trim())
    .filter(Boolean)
    .slice(0, 20);

  const rawType = String(p.user_type || "pesquisador");
  return {
    uf: normalizeProjetoUfs([p.uf])[0] ?? null,
    tipo_proponente: isKey(TIPOS_PROPONENTE, p.tipo_proponente) ? p.tipo_proponente : null,
    vinculo: isKey(VINCULOS, p.vinculo) ? p.vinculo : null,
    instituicao: String(p.instituicao ?? "").trim() || null,
    titulacao,
    ano_titulacao: anoTitulacao,
    ano_doutorado: anoDoutorado,
    areas_cnpq: [...areas],
    palavras_chave: palavras,
    sexo: p.sexo ? String(p.sexo) : null,
    user_type: rawType === "consultor" || rawType === "pessoa-empresa" || rawType === "ambos" ? "consultor" : "pesquisador",
  };
}

/** Campos obrigatórios que faltam (rótulos para a UI). Vazio = perfil completo. */
export function camposFaltando(perfil: PerfilElegibilidade): string[] {
  const out: string[] = [];
  if (!perfil.uf) out.push("UF de atuação");
  if (!perfil.tipo_proponente) out.push("Tipo de instituição/proponente");
  if (!perfil.vinculo) out.push("Tipo de vínculo");
  if (perfil.tipo_proponente && perfil.tipo_proponente !== "sem_vinculo" && !perfil.instituicao) {
    out.push("Instituição");
  }
  // Consultor atua por empresas: titulação não é obrigatória.
  if (perfil.user_type === "pesquisador") {
    if (!perfil.titulacao) out.push("Titulação (formação acadêmica)");
    else if (!perfil.ano_titulacao) out.push("Ano de conclusão da titulação");
  }
  if (!perfil.areas_cnpq.length) out.push("Áreas do conhecimento (CNPq)");
  if (!perfil.palavras_chave.length) out.push("Palavras-chave de atuação");
  return out;
}

function boolOrNull(v: unknown): boolean | null {
  return v === true ? true : v === false ? false : null;
}

/** Valida/normaliza o jsonb `publico_alvo` (vindo do LLM ou do banco). */
export function normalizePublicoAlvo(raw: unknown): PublicoAlvo | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, any>;
  const tipos = Array.isArray(r.tipos_proponente)
    ? [...new Set(r.tipos_proponente.filter((t: unknown) => isKey(TIPOS_PROPONENTE, t)))] as TipoProponente[]
    : [];
  const ufs = normalizeProjetoUfs(r.ufs);
  const areas = Array.isArray(r.areas_cnpq)
    ? r.areas_cnpq.map(String).filter((c: string) => GRANDES_AREAS_CNPQ[c])
    : [];
  const maxAnos = Number(r.max_anos_doutorado);
  return {
    tipos_proponente: tipos.length ? tipos : null,
    ufs: ufs.length ? ufs : null,
    titulacao_minima: (TITULACOES as readonly string[]).includes(r.titulacao_minima) ? r.titulacao_minima : null,
    max_anos_doutorado: Number.isFinite(maxAnos) && maxAnos > 0 && maxAnos < 40 ? Math.round(maxAnos) : null,
    exige_vinculo_institucional: boolOrNull(r.exige_vinculo_institucional),
    aceita_aposentado: boolOrNull(r.aceita_aposentado),
    aceita_bolsista: boolOrNull(r.aceita_bolsista),
    areas_cnpq: areas.length ? [...new Set<string>(areas)] : null,
    publico_especifico: Array.isArray(r.publico_especifico)
      ? ([...new Set(r.publico_especifico.filter((x: unknown) => isKey(PUBLICOS_ESPECIFICOS, x)))] as PublicoEspecifico[])
      : [],
    exige_bolsa_pq: boolOrNull(r.exige_bolsa_pq),
    resumo: typeof r.resumo === "string" && r.resumo.trim() ? r.resumo.trim().slice(0, 600) : null,
  };
}

/** O proponente do perfil é aceito pela lista do edital? startup também é empresa; fundação de apoio também é OSC. */
function proponenteAceito(perfil: TipoProponente, aceitos: TipoProponente[]): boolean {
  if (aceitos.includes(perfil)) return true;
  if (perfil === "startup" && aceitos.includes("empresa")) return true;
  // Fundação de apoio é entidade privada sem fins lucrativos.
  if (perfil === "fundacao_apoio" && aceitos.includes("osc")) return true;
  return false;
}

export type AvaliacaoPublico =
  | { excluido: true; motivo: string }
  | { excluido: false; pontos: number; motivos: string[]; alertas: string[] };

/**
 * Compara perfil × público-alvo do edital.
 * escopo "empresa": indicações de um workspace de empresa — o proponente é a empresa, então
 * titulação/vínculo da pessoa não contam.
 */
export function avaliarPublicoAlvo(
  perfil: PerfilElegibilidade,
  publico: PublicoAlvo | null,
  opts: { escopo?: "pessoa" | "empresa"; anoAtual?: number; proponenteEmpresa?: TipoProponente } = {},
): AvaliacaoPublico {
  const motivos: string[] = [];
  const alertas: string[] = [];
  let pontos = 0;
  if (!publico) return { excluido: false, pontos, motivos, alertas };

  const escopoEmpresa = opts.escopo === "empresa";
  const proponente: TipoProponente | null = escopoEmpresa
    ? opts.proponenteEmpresa ?? "empresa"
    : perfil.tipo_proponente;

  // Tipo de proponente
  if (proponente && publico.tipos_proponente) {
    if (!proponenteAceito(proponente, publico.tipos_proponente)) {
      if (proponente === "empresa" && publico.tipos_proponente.includes("startup")) {
        alertas.push("Edital voltado a startups — confirme se a empresa se enquadra");
      } else {
        const aceitos = publico.tipos_proponente.map((t) => TIPOS_PROPONENTE[t].split(" (")[0]).join(", ");
        return { excluido: true, motivo: `Proponentes aceitos: ${aceitos}` };
      }
    } else {
      pontos += 15;
      motivos.push(`Aceita ${TIPOS_PROPONENTE[proponente].split(" (")[0].toLowerCase()}`);
    }
  }

  if (!escopoEmpresa) {
    // Titulação mínima
    if (publico.titulacao_minima && perfil.titulacao) {
      if (TITULACOES.indexOf(perfil.titulacao) < TITULACOES.indexOf(publico.titulacao_minima)) {
        return { excluido: true, motivo: `Exige ${TITULACAO_LABEL[publico.titulacao_minima]}` };
      }
      pontos += 5;
      motivos.push(`Sua titulação atende (${TITULACAO_LABEL[publico.titulacao_minima]} ou mais)`);
    }

    // Jovem doutor: até N anos do doutorado
    if (publico.max_anos_doutorado) {
      const anoAtual = opts.anoAtual ?? new Date().getFullYear();
      const anoDout = perfil.ano_doutorado;
      if (anoDout) {
        if (anoAtual - anoDout > publico.max_anos_doutorado) {
          return { excluido: true, motivo: `Doutorado concluído há até ${publico.max_anos_doutorado} anos` };
        }
        pontos += 10;
        motivos.push(`Dentro do limite de ${publico.max_anos_doutorado} anos do doutorado`);
      } else {
        alertas.push(`Exige doutorado concluído há até ${publico.max_anos_doutorado} anos — confirme`);
      }
    }

    // Vínculo institucional
    if (perfil.vinculo && publico.exige_vinculo_institucional === true) {
      if (perfil.vinculo === "sem_vinculo") {
        return { excluido: true, motivo: "Exige vínculo com instituição" };
      }
      if (perfil.vinculo === "aposentado" && publico.aceita_aposentado === false) {
        return { excluido: true, motivo: "Não aceita aposentados como coordenadores" };
      }
      if (perfil.vinculo === "bolsista" && publico.aceita_bolsista === false) {
        return { excluido: true, motivo: "Não aceita bolsistas como coordenadores" };
      }
      if (perfil.vinculo === "estudante") {
        alertas.push("Exige vínculo institucional — estudantes normalmente não coordenam");
      } else if (
        (perfil.vinculo === "aposentado" && publico.aceita_aposentado == null) ||
        (perfil.vinculo === "bolsista" && publico.aceita_bolsista == null) ||
        perfil.vinculo === "temporario"
      ) {
        alertas.push("Exige vínculo com a instituição — confirme se o seu tipo de vínculo é aceito");
      }
    }

    if (publico.exige_bolsa_pq === true) {
      alertas.push("Exige bolsa de produtividade do CNPq (PQ/DT) — confirme");
    }
  }

  // Áreas
  if (publico.areas_cnpq?.length && perfil.areas_cnpq.length) {
    const comum = publico.areas_cnpq.filter((a) => perfil.areas_cnpq.includes(a));
    if (comum.length) {
      pontos += 15;
      motivos.push(`Área: ${comum.map((c) => GRANDES_AREAS_CNPQ[c]).join(", ")}`);
    } else {
      pontos -= 20;
    }
  }

  // Públicos específicos (cotas/editais exclusivos)
  for (const pe of publico.publico_especifico) {
    if (pe === "mulheres") {
      if (perfil.sexo === "masculino") return { excluido: true, motivo: "Edital exclusivo para mulheres" };
      if (perfil.sexo === "feminino") {
        pontos += 10;
        motivos.push("Edital voltado a mulheres");
        continue;
      }
    }
    if (pe === "jovens_pesquisadores" && publico.max_anos_doutorado) continue; // já avaliado
    alertas.push(`Voltado a ${PUBLICOS_ESPECIFICOS[pe]} — confirme se você se enquadra`);
  }

  return { excluido: false, pontos, motivos, alertas };
}

/** Resumo do perfil em texto, para o chat responder "sou elegível?". */
export function perfilParaPrompt(perfil: PerfilElegibilidade): string {
  const linhas = [
    perfil.uf ? `UF de atuação: ${perfil.uf}` : "",
    perfil.tipo_proponente ? `Instituição/proponente: ${TIPOS_PROPONENTE[perfil.tipo_proponente]}` : "",
    perfil.instituicao ? `Instituição: ${perfil.instituicao}` : "",
    perfil.vinculo ? `Vínculo: ${VINCULOS[perfil.vinculo]}` : "",
    perfil.titulacao
      ? `Maior titulação: ${TITULACAO_LABEL[perfil.titulacao]}${perfil.ano_titulacao ? ` (${perfil.ano_titulacao})` : ""}`
      : "",
    perfil.ano_doutorado ? `Doutorado concluído em ${perfil.ano_doutorado}` : "",
    perfil.areas_cnpq.length ? `Áreas CNPq: ${perfil.areas_cnpq.map((c) => GRANDES_AREAS_CNPQ[c]).join(", ")}` : "",
    perfil.palavras_chave.length ? `Temas: ${perfil.palavras_chave.join(", ")}` : "",
  ].filter(Boolean);
  return linhas.join("\n");
}
