/**
 * Indicações por perfil: perfil de elegibilidade da pessoa (ou do workspace de empresa) × edital.
 * Ordem: prazo → UF → público-alvo (proponente, titulação, vínculo, públicos específicos) → tema.
 * Exclusões só acontecem com dado explícito no edital; o resto vira alerta "confirme".
 */

import {
  avaliarPublicoAlvo,
  GRANDES_AREAS_CNPQ,
  normalizePublicoAlvo,
  type PerfilElegibilidade,
  type TipoProponente,
} from "./perfilElegibilidade.js";
import { inferEditalAbrangencia, matchTokens, normalizeMatchText, type Uf } from "./projetoEditalMatch.js";

export const MIN_SCORE_INDICACAO = 35;

export type IndicacaoResultado =
  | { excluido: true; motivo: string }
  | { excluido: false; score: number; motivos: string[]; alertas: string[] };

export type IndicacaoOpts = {
  deadline: Date | null;
  today?: Date;
  escopo?: "pessoa" | "empresa";
  /** UF do workspace de empresa (sobrepõe a UF do perfil). */
  uf?: Uf | null;
  proponenteEmpresa?: TipoProponente;
};

const PESQUISA: TipoProponente[] = ["ict_publica", "ict_privada", "sem_vinculo"];

function haystackEdital(edital: any): string {
  return normalizeMatchText(
    [edital.titulo, edital.area, edital.descricao, edital.sobre_programa, String(edital.criterios_elegibilidade ?? "").slice(0, 4000)].join(
      " ",
    ),
  );
}

/** Palavra-chave casa quando todos os seus termos (com stem simples) aparecem no texto do edital. */
export function palavrasEncontradas(palavras: string[], edital: any): string[] {
  const hay = haystackEdital(edital);
  const hayTokens = new Set(matchTokens(hay));
  const out: string[] = [];
  for (const p of palavras) {
    const norm = normalizeMatchText(p).trim();
    if (!norm) continue;
    if (norm.length >= 4 && hay.includes(norm)) {
      out.push(p);
      continue;
    }
    const toks = matchTokens(norm);
    if (toks.length && toks.every((t) => hayTokens.has(t))) out.push(p);
  }
  return out;
}

export function scoreIndicacaoPerfil(perfil: PerfilElegibilidade, edital: any, opts: IndicacaoOpts): IndicacaoResultado {
  const motivos: string[] = [];
  const alertas: string[] = [];
  let score = 10;

  // 1) Prazo
  if (opts.deadline) {
    const today = opts.today ? new Date(opts.today) : new Date();
    today.setHours(0, 0, 0, 0);
    const end = new Date(opts.deadline);
    end.setHours(23, 59, 59, 999);
    if (end.getTime() < today.getTime()) return { excluido: true, motivo: "Prazo encerrado" };
    score += 10;
    motivos.push("Inscrições abertas");
  }

  // 2) UF
  const publico = normalizePublicoAlvo(edital.publico_alvo);
  const uf = opts.uf ?? perfil.uf;
  const ufsEdital = publico?.ufs ?? inferEditalAbrangencia(edital).ufs;
  if (uf && ufsEdital) {
    if (!ufsEdital.includes(uf)) return { excluido: true, motivo: `Só para proponentes de ${ufsEdital.join(", ")}` };
    score += 15;
    motivos.push(`Edital para ${uf}`);
  } else if (!ufsEdital) {
    score += 5;
    motivos.push("Abrangência nacional");
  }

  // 3) Público-alvo
  const escopo = opts.escopo ?? "pessoa";
  const proponente = escopo === "empresa" ? opts.proponenteEmpresa ?? "empresa" : perfil.tipo_proponente;
  if (!publico?.tipos_proponente && proponente) {
    // Sem público-alvo extraído: usa as flags antigas do catálogo.
    const ehPesquisa = PESQUISA.includes(proponente);
    const ehEmpresa = proponente === "empresa" || proponente === "startup";
    if (ehPesquisa && edital.is_researcher === false && edital.is_company === true) {
      return { excluido: true, motivo: "Edital voltado a empresas" };
    }
    if (ehEmpresa && edital.is_company === false && edital.is_researcher === true) {
      return { excluido: true, motivo: "Edital voltado a pesquisadores/ICTs" };
    }
    if ((ehPesquisa && edital.is_researcher === true) || (ehEmpresa && edital.is_company === true)) {
      score += 10;
      motivos.push(ehEmpresa ? "Aceita empresas" : "Aceita pesquisadores/ICTs");
    }
  }
  const pub = avaliarPublicoAlvo(perfil, publico, {
    escopo,
    anoAtual: (opts.today ?? new Date()).getFullYear(),
    proponenteEmpresa: opts.proponenteEmpresa,
  });
  if (pub.excluido) return { excluido: true, motivo: pub.motivo };
  score += pub.pontos;
  motivos.push(...pub.motivos);
  alertas.push(...pub.alertas);

  // 4) Tema: palavras-chave do perfil + grandes áreas
  const achadas = palavrasEncontradas(perfil.palavras_chave, edital);
  let temaHit = pub.motivos.some((m) => m.startsWith("Área:"));
  if (achadas.length) {
    temaHit = true;
    score += Math.min(30, 12 + (achadas.length - 1) * 8);
    motivos.unshift(`Temas em comum: ${achadas.slice(0, 4).join(", ")}`);
  }
  if (!publico?.areas_cnpq && perfil.areas_cnpq.length) {
    // Edital sem áreas extraídas: procura o nome da grande área no texto (ex.: "saúde", "engenharia").
    const hay = haystackEdital(edital);
    const hit = perfil.areas_cnpq.find((c) => {
      const nome = normalizeMatchText(GRANDES_AREAS_CNPQ[c]).replace(/^ciencias? (da |de |)?/, "");
      return nome.split(/[ ,]+/).some((w) => w.length >= 5 && hay.includes(w.slice(0, 7)));
    });
    if (hit) {
      temaHit = true;
      score += 8;
      motivos.push(`Área: ${GRANDES_AREAS_CNPQ[hit]}`);
    }
  }
  // Nada do tema casou: só sobe se o resto (UF + público) for muito forte, ex.: chamada universal da FAP do estado.
  if (!temaHit) score -= 15;

  return {
    excluido: false,
    score: Math.max(0, Math.min(100, Math.round(score))),
    motivos: [...new Set(motivos)].slice(0, 5),
    alertas: [...new Set(alertas)].slice(0, 3),
  };
}
