import type { Request, Response } from "express";
import type { AppConfig } from "../config.js";
import type { SupabaseGateway } from "../infra/gateways.js";
import type { AuthUseCases } from "./auth.js";
import { handleEditalChat } from "./editalChat.js";
import { buildAssistenteUseCases, type AssistenteUseCases } from "./assistente.js";
import { buildAssistenteRepo } from "../infra/assistenteRepo.js";
import { obterLeituraDinamica } from "./editalLeitura.js";
import { camposFaltando, perfilFromProfileRow } from "../lib/perfilElegibilidade.js";
import {
  FREE_EDITAIS_PER_MONTH,
} from "../lib/subscriptionEntitlements.js";
import { loadSubscriptionContext, requireProSubscription } from "./subscriptionGuard.js";
import {
  adaptCamposWithAi,
  getAdaptFieldsTotal,
  seedCamposFromProjeto,
} from "./gerarPropostaFromProjeto.js";
import {
  conceberProjetoDoPerfil,
  preencherIdentificacao,
  referenciasComoTexto,
} from "./gerarPropostaFromPerfil.js";
import { aiErrorResponse, errorResponse } from "../http/errors.js";
import { CRITERIOS_SELECAO_RESUMO } from "../lib/editalCriterios.js";
import { extractTextFromPdfBuffer } from "../lib/lattesPdfParser.js";
import { ollamaChatGenerate } from "../infra/ollama.js";
import {
  buildDraftPrompt,
  buildExtractPrompt,
  countFilledCampos,
  EXTRACT_INPUT_MAX_CHARS,
  normalizeArea,
  normalizeOrigemTipo,
  parseJsonObject,
  sanitizeConteudo,
  TEXTO_COMPLETO_MAX_CHARS,
} from "./projetoIa.js";


const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PROPOSTA_STATUS = new Set(["rascunho", "em_redacao", "revisao", "submetida", "aprovada", "rejeitada"]);

/** Colunas de `propostas` que o dono pode alterar via PATCH /api/propostas/:id. */
const PROPOSTA_USER_WRITABLE_FIELDS = [
  "campos_formulario",
  "observacoes",
  "progresso",
  "proxima_etapa",
  "status",
  "projeto_id",
] as const;

/** Colunas de `profiles` que o próprio usuário pode alterar via PATCH /api/profile. */
const PROFILE_USER_WRITABLE_FIELDS = [
  "area",
  "cnpj",
  "consent_date",
  "consent_version",
  "cpf",
  "curriculum_data",
  "data_collection_consent",
  "has_cnpj",
  "instituicao",
  "lattes_id",
  "onboarding_completed",
  "palavras_chave",
  "phone",
  "sexo",
  "tipo_proponente",
  "uf",
  "user_type",
  "vinculo",
] as const;

export type AppDataUseCases = {
  listEditais(req: Request): Promise<{ status: number; body: any }>;
  getEdital(req: Request): Promise<{ status: number; body: any }>;
  listPropostas(req: Request): Promise<{ status: number; body: any }>;
  getProposta(req: Request): Promise<{ status: number; body: any }>;
  createProposta(req: Request): Promise<{ status: number; body: any }>;
  patchProposta(req: Request): Promise<{ status: number; body: any }>;
  deleteProposta(req: Request): Promise<{ status: number; body: any }>;
  refreshIndicacoes(req: Request): Promise<{ status: number; body: any }>;
  fetchIndicacoes(req: Request): Promise<{ status: number; body: any }>;
  getProfile(req: Request): Promise<{ status: number; body: any }>;
  patchProfile(req: Request): Promise<{ status: number; body: any }>;
  referralStats(req: Request): Promise<{ status: number; body: any }>;
  editalChat(req: Request): Promise<{ status: number; body: any }>;
  /** Leitura dinâmica (principais pontos) do edital — cache em leitura_dinamica, gera sob demanda. */
  leituraEdital(req: Request): Promise<{ status: number; body: any }>;
  publicCatalogStats(): Promise<{ status: number; body: any }>;
  listEmpresas(req: Request): Promise<{ status: number; body: any }>;
  getEmpresa(req: Request): Promise<{ status: number; body: any }>;
  createEmpresa(req: Request): Promise<{ status: number; body: any }>;
  patchEmpresa(req: Request): Promise<{ status: number; body: any }>;
  deleteEmpresa(req: Request): Promise<{ status: number; body: any }>;
  listProjetos(req: Request): Promise<{ status: number; body: any }>;
  getProjeto(req: Request): Promise<{ status: number; body: any }>;
  createProjeto(req: Request): Promise<{ status: number; body: any }>;
  patchProjeto(req: Request): Promise<{ status: number; body: any }>;
  deleteProjeto(req: Request): Promise<{ status: number; body: any }>;
  matchProjetoEditais(req: Request): Promise<{ status: number; body: any }>;
  /** status 0 = resposta já enviada via stream NDJSON */
  gerarPropostaFromProjeto(req: Request, res?: Response): Promise<{ status: number; body: any }>;
  gerarPropostaFromPerfil(req: Request, res?: Response): Promise<{ status: number; body: any }>;
  extractProjetoFromPdf(req: Request): Promise<{ status: number; body: any }>;
  draftProjetoConteudo(req: Request): Promise<{ status: number; body: any }>;
  /** Assistente IA (aba própria, estilo NotebookLM): conversas, mensagens e fontes. */
  assistente: { [K in keyof AssistenteUseCases]: (req: Request) => Promise<{ status: number; body: any }> };
};

function normalizeUserType(raw: unknown): "pesquisador" | "consultor" {
  const t = String(raw || "pesquisador");
  if (t === "consultor" || t === "pessoa-empresa" || t === "ambos") return "consultor";
  return "pesquisador";
}

export function buildAppDataUseCases(deps: {
  config: AppConfig;
  supabase: SupabaseGateway;
  auth: AuthUseCases;
}): AppDataUseCases {
  const guardDeps = {
    supabase: deps.supabase,
    auth: deps.auth,
    enforce: deps.config.subscriptionEnforce,
  };

  const assistenteUc = buildAssistenteUseCases({
    config: deps.config,
    supabase: deps.supabase,
    repo: buildAssistenteRepo(deps.config),
  });
  const assistente = Object.fromEntries(
    (Object.keys(assistenteUc) as Array<keyof AssistenteUseCases>).map((k) => [
      k,
      async (req: Request) => {
        const loaded = await requireProSubscription(req, guardDeps, "edital_chat");
        if (!loaded.ok) return { status: loaded.status, body: loaded.body };
        return assistenteUc[k](req, { userId: loaded.ctx.userId, profile: loaded.ctx.profile });
      },
    ]),
  ) as AppDataUseCases["assistente"];

  return {
    assistente,

    async listEditais(req) {
      const loaded = await loadSubscriptionContext(req, guardDeps);
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };

      const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit || "50"), 10) || 50));
      const offset = Math.max(0, parseInt(String(req.query.offset || "0"), 10) || 0);
      const q = String(req.query.q || "").trim();
      const fonte = String(req.query.fonte || "").trim();
      const status = String(req.query.status || "").trim();
      const ativo = String(req.query.ativo || "").trim();

      try {
        const { count, rows } = await deps.supabase.adminListEditais({
          limit,
          offset,
          q: q || undefined,
          fonte: fonte || undefined,
          status: status || undefined,
          ativo: ativo || undefined,
        });

        const catalogTotal = count ?? rows.length;
        const previewEditalIds =
          loaded.ctx.tier === "free" && guardDeps.enforce !== false
            ? rows.slice(0, FREE_EDITAIS_PER_MONTH).map((r: { id: string }) => String(r.id))
            : [];

        return {
          status: 200,
          body: {
            count: catalogTotal,
            limit,
            offset,
            rows,
            preview_edital_ids: previewEditalIds,
            catalog_locked_count:
              loaded.ctx.tier === "free" && guardDeps.enforce !== false
                ? Math.max(0, catalogTotal - FREE_EDITAIS_PER_MONTH)
                : 0,
            entitlements: loaded.ctx.entitlements,
          },
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : "Erro ao carregar editais";
        const status = msg.includes("SUPABASE_SERVICE_ROLE_KEY") ? 503 : 500;
        return errorResponse(e, "appData.listEditais", status);
      }
    },

    async getEdital(req) {
      const loaded = await loadSubscriptionContext(req, guardDeps);
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };

      const id = String(req.params.id || "").trim();
      if (!id) return { status: 400, body: { error: "id inválido" } };

      // Plano gratuito: detalhes liberados (upsell fica no dashboard); Pro segue normal.
      const row = await deps.supabase.adminGetEditalById(id);
      return row
        ? { status: 200, body: { row, entitlements: loaded.ctx.entitlements } }
        : { status: 404, body: { error: "Não encontrado" } };
    },

    async listPropostas(req) {
      const loaded = await requireProSubscription(req, guardDeps, "propostas");
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };
      const editalId = String(req.query.edital_id || "").trim() || undefined;
      const empresaId = String(req.query.empresa_id || "").trim() || undefined;
      if (empresaId) {
        const owned = await deps.supabase.getEmpresaForUser(loaded.ctx.userId, empresaId);
        if (!owned) return { status: 400, body: { error: "empresa_id inválido ou sem permissão" } };
      }
      const { count, rows } = await deps.supabase.adminListPropostas({
        limit: editalId ? 1 : 200,
        offset: 0,
        userId: loaded.ctx.userId,
        editalId,
        empresaId,
      });
      return { status: 200, body: { count, rows } };
    },

    async getProposta(req) {
      const loaded = await requireProSubscription(req, guardDeps, "propostas");
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };
      const id = String(req.params.id || "").trim();
      if (!id) return { status: 400, body: { error: "id inválido" } };
      const row = await deps.supabase.getPropostaForUser(loaded.ctx.userId, id);
      return row ? { status: 200, body: { row } } : { status: 404, body: { error: "Não encontrado" } };
    },

    async createProposta(req) {
      const loaded = await requireProSubscription(req, guardDeps, "propostas");
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };
      const editalId = String((req as any).body?.edital_id || (req as any).body?.editalId || "").trim();
      if (!editalId) return { status: 400, body: { error: "edital_id obrigatório" } };
      const campos = (req as any).body?.campos_formulario ?? (req as any).body?.camposIniciais ?? {};
      const gerado = Boolean((req as any).body?.gerado_com_ia ?? false);
      const projetoIdRaw = (req as any).body?.projeto_id ?? (req as any).body?.projetoId ?? null;
      const projetoId = projetoIdRaw ? String(projetoIdRaw).trim() : null;
      let empresaIdRaw = (req as any).body?.empresa_id ?? (req as any).body?.empresaId ?? null;
      let empresaId = empresaIdRaw ? String(empresaIdRaw).trim() : null;
      const userType = normalizeUserType(loaded.ctx.profile?.user_type);

      if (gerado && guardDeps.enforce !== false) {
        const ai = await requireProSubscription(req, guardDeps, "ai_proposal");
        if (!ai.ok) return { status: ai.status, body: ai.body };
      }
      if (projetoId) {
        const projeto = await deps.supabase.getProjetoForUser(loaded.ctx.userId, projetoId);
        if (!projeto) return { status: 400, body: { error: "projeto_id inválido ou sem permissão" } };
        if (!empresaId && projeto.empresa_id) empresaId = String(projeto.empresa_id);
      }
      if (userType === "consultor" && !empresaId) {
        return { status: 400, body: { error: "empresa_id obrigatório para consultor" } };
      }
      if (userType === "pesquisador") empresaId = null;
      if (empresaId) {
        const owned = await deps.supabase.getEmpresaForUser(loaded.ctx.userId, empresaId);
        if (!owned) return { status: 400, body: { error: "empresa_id inválido ou sem permissão" } };
      }
      try {
        const row = await deps.supabase.createProposta({
          userId: loaded.ctx.userId,
          editalId,
          campos_formulario: campos,
          gerado_com_ia: gerado,
          projetoId,
          empresaId,
        });
        return { status: 200, body: { row } };
      } catch (e) {
        const msg = e instanceof Error ? e.message : "Erro ao criar proposta";
        const status = /empresa_id|projeto_id/i.test(msg) ? 400 : 500;
        return errorResponse(e, "appData.createProposta", status);
      }
    },

    async patchProposta(req) {
      const loaded = await requireProSubscription(req, guardDeps, "propostas");
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };
      const id = String(req.params.id || "").trim();
      if (!id) return { status: 400, body: { error: "id inválido" } };
      if (!UUID_RE.test(id)) return { status: 404, body: { error: "Proposta não encontrada." } };
      const body = (req as any).body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return { status: 400, body: { error: "Corpo inválido." } };
      }
      // Allowlist: user_id/edital_id/empresa_id/gerado_com_ia não podem vir do cliente
      // (dava para mover a proposta para a conta de outra pessoa ou para empresa alheia).
      const patch: Record<string, any> = {};
      for (const key of PROPOSTA_USER_WRITABLE_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(body, key)) patch[key] = body[key];
      }
      if (patch.status !== undefined && !PROPOSTA_STATUS.has(String(patch.status))) {
        return { status: 400, body: { error: "status inválido" } };
      }
      if (patch.projeto_id) {
        const projetoId = String(patch.projeto_id);
        const owned = UUID_RE.test(projetoId)
          ? await deps.supabase.getProjetoForUser(loaded.ctx.userId, projetoId)
          : null;
        if (!owned) return { status: 400, body: { error: "projeto_id inválido ou sem permissão" } };
      }
      if (Object.keys(patch).length === 0) {
        return { status: 400, body: { error: "Nenhum campo editável informado." } };
      }
      try {
        const existing = await deps.supabase.getPropostaForUser(loaded.ctx.userId, id);
        if (!existing) return { status: 404, body: { error: "Proposta não encontrada." } };
        const row = await deps.supabase.updatePropostaForUser(loaded.ctx.userId, id, patch);
        return { status: 200, body: { row } };
      } catch (e) {
        return errorResponse(e, "appData.patchProposta");
      }
    },

    async deleteProposta(req) {
      const loaded = await requireProSubscription(req, guardDeps, "propostas");
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };
      const id = String(req.params.id || "").trim();
      if (!id) return { status: 400, body: { error: "id inválido" } };
      await deps.supabase.deletePropostaForUser(loaded.ctx.userId, id);
      return { status: 200, body: { ok: true } };
    },

    async refreshIndicacoes(req) {
      const loaded = await requireProSubscription(req, guardDeps, "indicacoes");
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };
      const limit = Math.min(50, Math.max(1, Number((req as any).body?.limit ?? 20)));
      const empresaIdRaw = (req as any).body?.empresa_id ?? (req as any).body?.empresaId ?? null;
      const empresaId = empresaIdRaw ? String(empresaIdRaw).trim() : null;
      const userType = normalizeUserType(loaded.ctx.profile?.user_type);
      if (userType === "consultor" && !empresaId) {
        return { status: 400, body: { error: "empresa_id obrigatório para consultor" } };
      }
      const faltando = camposFaltando(perfilFromProfileRow(loaded.ctx.profile));
      if (faltando.length) {
        return { status: 200, body: { refreshed: 0, perfil_incompleto: true, faltando } };
      }
      try {
        const n = await deps.supabase.refreshMyIndicacoes(
          loaded.ctx.userId,
          limit,
          userType === "pesquisador" ? null : empresaId,
        );
        return { status: 200, body: { refreshed: n } };
      } catch (e) {
        const msg = e instanceof Error ? e.message : "Erro ao atualizar indicações";
        const status = /empresa_id/i.test(msg) ? 400 : 500;
        return errorResponse(e, "appData.refreshIndicacoes", status);
      }
    },

    async fetchIndicacoes(req) {
      const loaded = await requireProSubscription(req, guardDeps, "indicacoes");
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };
      const limit = Math.min(50, Math.max(1, parseInt(String(req.query.limit || "20"), 10) || 20));
      const empresaId = String(req.query.empresa_id || "").trim() || null;
      const userType = normalizeUserType(loaded.ctx.profile?.user_type);
      if (userType === "consultor" && !empresaId) {
        return { status: 400, body: { error: "empresa_id obrigatório para consultor" } };
      }
      // Indicações dependem do perfil de elegibilidade: sem ele, não mostra (nem as antigas).
      const faltando = camposFaltando(perfilFromProfileRow(loaded.ctx.profile));
      if (faltando.length) {
        return { status: 200, body: { rows: [], perfil_incompleto: true, faltando } };
      }
      try {
        const rows = await deps.supabase.fetchMyIndicacoes(
          loaded.ctx.userId,
          limit,
          userType === "pesquisador" ? null : empresaId,
        );
        return { status: 200, body: { rows } };
      } catch (e) {
        return errorResponse(e, "appData.fetchIndicacoes");
      }
    },

    async getProfile(req) {
      const loaded = await loadSubscriptionContext(req, guardDeps);
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };
      return {
        status: 200,
        body: { row: loaded.ctx.profile, entitlements: loaded.ctx.entitlements },
      };
    },

    async patchProfile(req) {
      const loaded = await loadSubscriptionContext(req, guardDeps);
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };
      const body = (req as any).body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return { status: 400, body: { error: "Corpo inválido." } };
      }
      // Allowlist: nunca deixar o usuário gravar is_admin, is_blocked, assinatura/Stripe,
      // referral_code ou user_id (que apontaria o upsert para o perfil de outra pessoa).
      const patch: Record<string, any> = {};
      for (const key of PROFILE_USER_WRITABLE_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(body, key)) patch[key] = body[key];
      }
      if (patch.user_type !== undefined) {
        patch.user_type = normalizeUserType(patch.user_type);
        if (patch.user_type === "pesquisador") {
          patch.has_cnpj = false;
          patch.cnpj = null;
        }
      }
      if (Object.keys(patch).length === 0) {
        return { status: 400, body: { error: "Nenhum campo editável informado." } };
      }
      const current = loaded.ctx.profile || {};
      if (!current.user_id && patch.data_collection_consent === undefined) {
        // Linha nascendo agora (ex.: confirmou o e-mail em outro navegador): o consentimento
        // LGPD do cadastro só existe no user_metadata — sem isso ficava false para sempre.
        try {
          const authUser = await deps.supabase.getAuthUserById(loaded.ctx.userId);
          const meta = (authUser?.user_metadata || {}) as Record<string, unknown>;
          if (meta.dataCollectionConsent === true) {
            patch.data_collection_consent = true;
            patch.consent_version = String(meta.consentVersion || "1.0");
          }
        } catch {
          // metadata opcional
        }
      }
      if (patch.data_collection_consent === true && !current.consent_date && !patch.consent_date) {
        patch.consent_date = new Date().toISOString();
      }
      try {
        const row = await deps.supabase.updateProfile(loaded.ctx.userId, patch);
        return { status: 200, body: { row } };
      } catch (e) {
        return errorResponse(e, "appData.patchProfile");
      }
    },

    async referralStats(req) {
      const loaded = await loadSubscriptionContext(req, guardDeps);
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };
      const row = await deps.supabase.getReferralStats(loaded.ctx.userId);
      return { status: 200, body: row };
    },

    async editalChat(req) {
      const loaded = await requireProSubscription(req, guardDeps, "edital_chat");
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };
      try {
        return await handleEditalChat(req, { ...deps, profile: loaded.ctx.profile });
      } catch (e) {
        return aiErrorResponse(e, "appData.editalChat", 502);
      }
    },

    async leituraEdital(req) {
      const loaded = await loadSubscriptionContext(req, guardDeps);
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };
      const id = String(req.params.id || "").trim();
      if (!id) return { status: 400, body: { error: "id inválido" } };
      // Regerar (custa uma chamada de IA) só para admin.
      const force = String(req.query.force || "") === "1" && loaded.ctx.profile?.is_admin === true;
      try {
        const leitura = await obterLeituraDinamica(deps.supabase, id, { force });
        return leitura ? { status: 200, body: { leitura } } : { status: 404, body: { error: "Não encontrado" } };
      } catch (e) {
        return aiErrorResponse(e, "appData.leituraEdital", 502);
      }
    },

    async publicCatalogStats() {
      try {
        const stats = await deps.supabase.getPublicCatalogStats();
        return { status: 200, body: stats };
      } catch (e) {
        const msg = e instanceof Error ? e.message : "Erro ao carregar estatísticas do catálogo";
        const status = msg.includes("SUPABASE_SERVICE_ROLE_KEY") ? 503 : 500;
        return errorResponse(e, "appData.publicCatalogStats", status);
      }
    },

    async listEmpresas(req) {
      const loaded = await loadSubscriptionContext(req, guardDeps);
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };
      if (normalizeUserType(loaded.ctx.profile?.user_type) !== "consultor") {
        return { status: 403, body: { error: "Apenas consultores gerenciam empresas" } };
      }
      try {
        const rows = await deps.supabase.listEmpresasForUser(loaded.ctx.userId);
        return { status: 200, body: { rows } };
      } catch (e) {
        return errorResponse(e, "appData.listEmpresas");
      }
    },

    async getEmpresa(req) {
      const loaded = await loadSubscriptionContext(req, guardDeps);
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };
      if (normalizeUserType(loaded.ctx.profile?.user_type) !== "consultor") {
        return { status: 403, body: { error: "Apenas consultores gerenciam empresas" } };
      }
      const id = String(req.params.id || "").trim();
      if (!id) return { status: 400, body: { error: "id inválido" } };
      const row = await deps.supabase.getEmpresaForUser(loaded.ctx.userId, id);
      return row ? { status: 200, body: { row } } : { status: 404, body: { error: "Não encontrado" } };
    },

    async createEmpresa(req) {
      const loaded = await loadSubscriptionContext(req, guardDeps);
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };
      if (normalizeUserType(loaded.ctx.profile?.user_type) !== "consultor") {
        return { status: 403, body: { error: "Apenas consultores gerenciam empresas" } };
      }
      const body = (req as any).body || {};
      const razao = String(body.razao_social || body.razaoSocial || "").trim();
      if (!razao) return { status: 400, body: { error: "razao_social obrigatória" } };
      try {
        const row = await deps.supabase.createEmpresa({
          userId: loaded.ctx.userId,
          razao_social: razao,
          nome_fantasia: body.nome_fantasia ?? body.nomeFantasia ?? null,
          cnpj: body.cnpj ?? null,
          area: body.area ?? null,
          dados: body.dados && typeof body.dados === "object" ? body.dados : {},
        });
        return { status: 200, body: { row } };
      } catch (e) {
        return errorResponse(e, "appData.createEmpresa");
      }
    },

    async patchEmpresa(req) {
      const loaded = await loadSubscriptionContext(req, guardDeps);
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };
      if (normalizeUserType(loaded.ctx.profile?.user_type) !== "consultor") {
        return { status: 403, body: { error: "Apenas consultores gerenciam empresas" } };
      }
      const id = String(req.params.id || "").trim();
      if (!id) return { status: 400, body: { error: "id inválido" } };
      try {
        const row = await deps.supabase.updateEmpresaForUser(loaded.ctx.userId, id, (req as any).body || {});
        return { status: 200, body: { row } };
      } catch (e) {
        return errorResponse(e, "appData.patchEmpresa");
      }
    },

    async deleteEmpresa(req) {
      const loaded = await loadSubscriptionContext(req, guardDeps);
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };
      if (normalizeUserType(loaded.ctx.profile?.user_type) !== "consultor") {
        return { status: 403, body: { error: "Apenas consultores gerenciam empresas" } };
      }
      const id = String(req.params.id || "").trim();
      if (!id) return { status: 400, body: { error: "id inválido" } };
      try {
        await deps.supabase.deleteEmpresaForUser(loaded.ctx.userId, id);
        return { status: 200, body: { ok: true } };
      } catch (e) {
        return errorResponse(e, "appData.deleteEmpresa");
      }
    },

    async listProjetos(req) {
      const loaded = await loadSubscriptionContext(req, guardDeps);
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };
      const empresaId = String(req.query.empresa_id || "").trim() || undefined;
      try {
        const rows = await deps.supabase.listProjetosForUser(loaded.ctx.userId, empresaId);
        return { status: 200, body: { rows } };
      } catch (e) {
        return errorResponse(e, "appData.listProjetos");
      }
    },

    async getProjeto(req) {
      const loaded = await loadSubscriptionContext(req, guardDeps);
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };
      const id = String(req.params.id || "").trim();
      if (!id) return { status: 400, body: { error: "id inválido" } };
      const row = await deps.supabase.getProjetoForUser(loaded.ctx.userId, id);
      return row ? { status: 200, body: { row } } : { status: 404, body: { error: "Não encontrado" } };
    },

    async createProjeto(req) {
      const loaded = await loadSubscriptionContext(req, guardDeps);
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };
      const body = (req as any).body || {};
      const titulo = String(body.titulo || "").trim();
      if (!titulo) return { status: 400, body: { error: "titulo obrigatório" } };

      const userType = normalizeUserType(loaded.ctx.profile?.user_type);
      let empresaId = body.empresa_id ?? body.empresaId ?? null;
      if (userType === "pesquisador") {
        empresaId = null;
      } else if (userType === "consultor") {
        empresaId = empresaId ? String(empresaId).trim() : "";
        if (!empresaId) {
          return { status: 400, body: { error: "empresa_id obrigatório para consultor" } };
        }
      } else if (empresaId) {
        empresaId = String(empresaId).trim();
      }

      try {
        const row = await deps.supabase.createProjeto({
          userId: loaded.ctx.userId,
          titulo,
          resumo: body.resumo ?? null,
          objetivos: body.objetivos ?? null,
          area: body.area ?? null,
          publico_alvo: body.publico_alvo ?? body.publicoAlvo ?? (userType === "pesquisador" ? "pesquisador" : "empresa"),
          status: body.status ?? "rascunho",
          empresa_id: empresaId,
          conteudo: body.conteudo && typeof body.conteudo === "object" ? body.conteudo : {},
          abrangencia_ufs: body.abrangencia_ufs,
        });
        return { status: 200, body: { row } };
      } catch (e) {
        const msg = e instanceof Error ? e.message : "Erro ao criar projeto";
        const status = /empresa_id/i.test(msg) ? 400 : 500;
        return errorResponse(e, "appData.createProjeto", status);
      }
    },

    async patchProjeto(req) {
      const loaded = await loadSubscriptionContext(req, guardDeps);
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };
      const id = String(req.params.id || "").trim();
      if (!id) return { status: 400, body: { error: "id inválido" } };
      const patch = { ...((req as any).body || {}) };
      if (normalizeUserType(loaded.ctx.profile?.user_type) === "pesquisador") {
        patch.empresa_id = null;
      }
      try {
        const row = await deps.supabase.updateProjetoForUser(loaded.ctx.userId, id, patch);
        return { status: 200, body: { row } };
      } catch (e) {
        const msg = e instanceof Error ? e.message : "Erro ao atualizar projeto";
        const status = /inválido|permissão/i.test(msg) ? 400 : 500;
        return errorResponse(e, "appData.patchProjeto", status);
      }
    },

    async deleteProjeto(req) {
      const loaded = await loadSubscriptionContext(req, guardDeps);
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };
      const id = String(req.params.id || "").trim();
      if (!id) return { status: 400, body: { error: "id inválido" } };
      try {
        await deps.supabase.deleteProjetoForUser(loaded.ctx.userId, id);
        return { status: 200, body: { ok: true } };
      } catch (e) {
        return errorResponse(e, "appData.deleteProjeto");
      }
    },

    async extractProjetoFromPdf(req) {
      const loaded = await requireProSubscription(req, guardDeps, "ai_proposal");
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };

      const uploaded = (req as any).file as { buffer?: Buffer } | undefined;
      if (!uploaded?.buffer?.length) {
        return { status: 400, body: { error: "Envie o PDF do projeto." } };
      }

      let fullText: string;
      try {
        fullText = await extractTextFromPdfBuffer(uploaded.buffer);
      } catch (e) {
        return errorResponse(e, "appData.extractProjetoFromPdf", 400);
      }
      if (fullText.length < 200) {
        return {
          status: 422,
          body: { error: "Não conseguimos ler texto neste PDF. Se for uma digitalização, envie a versão com texto selecionável." },
        };
      }

      try {
        const raw = await ollamaChatGenerate(deps.config, buildExtractPrompt(fullText.slice(0, EXTRACT_INPUT_MAX_CHARS)), {
          numPredict: 4000,
          timeoutMs: 180_000,
          temperature: 0,
        });
        const parsed = parseJsonObject(raw);
        if (!parsed) {
          return { status: 502, body: { error: "A IA não devolveu os campos em formato válido. Tente novamente." } };
        }
        const conteudo = sanitizeConteudo(parsed);
        conteudo.texto_completo = fullText.slice(0, TEXTO_COMPLETO_MAX_CHARS);
        const titulo = String(parsed.titulo || "").trim().slice(0, 300);
        return {
          status: 200,
          body: {
            titulo,
            resumo: String(parsed.resumo || "").trim(),
            area: normalizeArea(parsed.area),
            conteudo,
            campos_preenchidos: countFilledCampos(conteudo),
          },
        };
      } catch (e) {
        return aiErrorResponse(e, "appData.extractProjetoFromPdf");
      }
    },

    async draftProjetoConteudo(req) {
      const loaded = await requireProSubscription(req, guardDeps, "ai_proposal");
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };

      const raw = ((req as any).body || {}) as Record<string, unknown>;
      const input = {
        titulo: String(raw.titulo || "").trim().slice(0, 300),
        area: normalizeArea(raw.area),
        origemTipo: normalizeOrigemTipo(raw.origem_tipo ?? raw.origemTipo),
        origemDescricao: String(raw.origem_descricao ?? raw.origemDescricao ?? "").trim().slice(0, 300),
        descricao: String(raw.descricao || "").trim().slice(0, 4000),
        publicoAlvo: String(raw.publico_alvo ?? raw.publicoAlvo ?? "").trim().slice(0, 40),
      };
      if (!input.titulo && !input.descricao) {
        return { status: 400, body: { error: "Informe ao menos o título ou uma descrição do projeto." } };
      }

      try {
        const text = await ollamaChatGenerate(deps.config, buildDraftPrompt(input), {
          numPredict: 4000,
          timeoutMs: 180_000,
          temperature: 0.3,
        });
        const parsed = parseJsonObject(text);
        if (!parsed) {
          return { status: 502, body: { error: "A IA não devolveu o rascunho em formato válido. Tente novamente." } };
        }
        const conteudo = sanitizeConteudo(parsed);
        return { status: 200, body: { conteudo, campos_preenchidos: countFilledCampos(conteudo) } };
      } catch (e) {
        return aiErrorResponse(e, "appData.draftProjetoConteudo");
      }
    },

    async matchProjetoEditais(req) {
      const loaded = await loadSubscriptionContext(req, guardDeps);
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };
      const id = String(req.params.id || "").trim();
      if (!id) return { status: 400, body: { error: "id inválido" } };
      const limit = Math.min(50, Math.max(1, parseInt(String(req.query.limit || "20"), 10) || 20));
      try {
        // Critérios de seleção da fundação são o filtro padrão; ?criterios=0 desliga.
        const criterios = !/^(0|false|nao|não|off)$/i.test(String(req.query.criterios ?? "").trim());
        const result = await deps.supabase.matchEditaisForProjeto(loaded.ctx.userId, id, limit, { criterios });
        return {
          status: 200,
          body: { ...result, criterios_resumo: result.criterios ? CRITERIOS_SELECAO_RESUMO : [] },
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : "Erro ao buscar editais";
        const status = /não encontrado/i.test(msg) ? 404 : 500;
        return errorResponse(e, "appData.matchProjetoEditais", status);
      }
    },

    /** Proposta do zero: perfil + edital (+ projetos e referências da internet) → todas as seções. */
    async gerarPropostaFromPerfil(req, res) {
      const loaded = await requireProSubscription(req, guardDeps, "propostas");
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };
      const ai = await requireProSubscription(req, guardDeps, "ai_proposal");
      if (!ai.ok) return { status: ai.status, body: ai.body };

      const body = (req as any).body || {};
      const editalId = String(body.edital_id || body.editalId || "").trim();
      const force = Boolean(body.force);
      const stream = Boolean(body.stream) && !!res;
      if (!UUID_RE.test(editalId)) return { status: 400, body: { error: "edital_id inválido" } };

      const userType = normalizeUserType(loaded.ctx.profile?.user_type);
      let empresaId: string | null = String(body.empresa_id || body.empresaId || "").trim() || null;
      if (userType === "pesquisador") empresaId = null;
      let empresa: any = null;
      if (empresaId) {
        empresa = await deps.supabase.getEmpresaForUser(loaded.ctx.userId, empresaId);
        if (!empresa) return { status: 400, body: { error: "empresa_id inválido ou sem permissão" } };
      }

      const existing = await deps.supabase.adminListPropostas({
        limit: 1,
        offset: 0,
        userId: loaded.ctx.userId,
        editalId,
      });
      const existingMeta = existing.rows?.[0] || null;
      const existingRow: any = existingMeta
        ? await deps.supabase.getPropostaForUser(loaded.ctx.userId, String(existingMeta.id))
        : null;
      if (existingRow && !force) {
        const d = existingRow.campos_formulario?.detalhamento_projeto || {};
        const preenchidos = [
          d.resumo_publicavel,
          d.caracterizacao_problema,
          d.objetivo_geral,
          d.detalhamento_projeto,
          d.beneficios_resultados_esperados,
        ].filter((t) => String(t || "").trim().length > 40).length;
        if (preenchidos >= 2) {
          return {
            status: 200,
            body: {
              row: existingRow,
              created: false,
              adapted: false,
              message: "Você já tem uma proposta para este edital — abrindo para revisar.",
            },
          };
        }
      }

      const writeNdjson = (obj: Record<string, unknown>) => {
        if (!res || res.writableEnded) return;
        res.write(`${JSON.stringify(obj)}\n`);
      };
      const pularIa = ["detalhamento_projeto.referencias"];
      const total = getAdaptFieldsTotal() - pularIa.length + 1;
      if (stream && res) {
        res.status(200);
        res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("X-Accel-Buffering", "no");
        if (typeof (res as any).flushHeaders === "function") (res as any).flushHeaders();
        writeNdjson({ type: "start", total });
        writeNdjson({ type: "progress", current: 0, total, field: "Lendo o edital e o seu perfil" });
      }

      try {
        const conceito = await conceberProjetoDoPerfil({
          config: deps.config,
          supabase: deps.supabase,
          userId: loaded.ctx.userId,
          editalId,
          profile: loaded.ctx.profile,
          empresa,
        });
        if (stream) writeNdjson({ type: "progress", current: 1, total, field: "Ideia do projeto definida" });

        const authUser = await deps.supabase.getAuthUserById(loaded.ctx.userId).catch(() => null);
        const seed = preencherIdentificacao(seedCamposFromProjeto(conceito.projeto), {
          profile: loaded.ctx.profile,
          email: authUser?.email ?? null,
          empresa,
        });
        const adapted = await adaptCamposWithAi({
          config: deps.config,
          supabase: deps.supabase,
          projeto: conceito.projeto,
          editalId,
          seed,
          editalBlock: conceito.editalBlock,
          perfilBlock: conceito.perfilBlock,
          skipPaths: pularIa,
          onProgress: stream
            ? async (p) => {
                writeNdjson({ type: "progress", current: p.current + 1, total, field: p.field });
              }
            : undefined,
        });
        const campos = adapted.campos;
        campos.detalhamento_projeto.referencias = referenciasComoTexto(conceito.referencias);

        const algumaAdaptada = adapted.fieldsAdapted.length > 0;
        const meta = {
          status: "em_redacao",
          progresso: Math.min(85, 20 + adapted.fieldsAdapted.length * 3),
          proxima_etapa: "Revisar a proposta escrita pela IA e completar os marcadores [inserir …]",
        };
        let row: any;
        let created = false;
        if (existingRow) {
          row = await deps.supabase.updatePropostaForUser(loaded.ctx.userId, String(existingRow.id), {
            campos_formulario: campos,
            gerado_com_ia: algumaAdaptada,
            ...meta,
          });
        } else {
          row = await deps.supabase.createProposta({
            userId: loaded.ctx.userId,
            editalId,
            campos_formulario: campos,
            gerado_com_ia: algumaAdaptada,
            projetoId: null,
            empresaId,
          });
          created = true;
          row = await deps.supabase.updatePropostaForUser(loaded.ctx.userId, String(row.id), meta);
        }
        const full = await deps.supabase.getPropostaForUser(loaded.ctx.userId, String(row.id));
        const out = {
          row: full || row,
          created,
          adapted: true,
          fields_adapted: adapted.fieldsAdapted,
          fields_failed: adapted.fieldsFailed,
          referencias: conceito.referencias.length,
        };
        if (stream) {
          writeNdjson({ type: "done", ...out });
          res!.end();
          return { status: 0, body: null };
        }
        return { status: 200, body: out };
      } catch (e) {
        const out = aiErrorResponse(e, "appData.gerarPropostaFromPerfil");
        if (stream) {
          const { error, message } = out.body;
          writeNdjson({ type: "error", error: message ?? error, ...(message ? { code: error } : {}) });
          res!.end();
          return { status: 0, body: null };
        }
        return out;
      }
    },

    async gerarPropostaFromProjeto(req, res) {
      const loaded = await requireProSubscription(req, guardDeps, "propostas");
      if (!loaded.ok) return { status: loaded.status, body: loaded.body };
      const ai = await requireProSubscription(req, guardDeps, "ai_proposal");
      if (!ai.ok) return { status: ai.status, body: ai.body };

      const projetoId = String(req.params.id || "").trim();
      const editalId = String((req as any).body?.edital_id || (req as any).body?.editalId || "").trim();
      const force = Boolean((req as any).body?.force);
      const stream = Boolean((req as any).body?.stream) && !!res;
      if (!projetoId) return { status: 400, body: { error: "id do projeto inválido" } };
      if (!editalId) return { status: 400, body: { error: "edital_id obrigatório" } };

      const writeNdjson = (obj: Record<string, unknown>) => {
        if (!res || res.writableEnded) return;
        res.write(`${JSON.stringify(obj)}\n`);
      };

      if (stream && res) {
        res.status(200);
        res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("X-Accel-Buffering", "no");
        if (typeof (res as any).flushHeaders === "function") (res as any).flushHeaders();
        writeNdjson({ type: "start", total: getAdaptFieldsTotal() });
      }

      const projeto = await deps.supabase.getProjetoForUser(loaded.ctx.userId, projetoId);
      if (!projeto) {
        if (stream) {
          writeNdjson({ type: "error", error: "Projeto não encontrado" });
          res!.end();
          return { status: 0, body: null };
        }
        return { status: 404, body: { error: "Projeto não encontrado" } };
      }

      const existing = await deps.supabase.adminListPropostas({
        limit: 1,
        offset: 0,
        userId: loaded.ctx.userId,
        editalId,
      });
      const existingMeta = existing.rows?.[0] || null;
      const existingRow = existingMeta
        ? await deps.supabase.getPropostaForUser(loaded.ctx.userId, String(existingMeta.id))
        : null;

      if (existingRow && !force) {
        const campos = (existingRow as any).campos_formulario || {};
        const d = campos?.detalhamento_projeto || {};
        const narrativeFilled = [
          d.resumo_publicavel,
          d.caracterizacao_problema,
          d.objetivo_geral,
          d.detalhamento_projeto,
          d.beneficios_resultados_esperados,
        ].filter((t) => String(t || "").trim().length > 40).length;
        if (narrativeFilled >= 3 && (existingRow as any).gerado_com_ia) {
          const body = {
            row: existingRow,
            created: false,
            adapted: false,
            message: "Já existe proposta adaptada para este edital; abra para revisar.",
          };
          if (stream) {
            writeNdjson({ type: "done", ...body });
            res!.end();
            return { status: 0, body: null };
          }
          return { status: 200, body };
        }
      }

      try {
        const seed = seedCamposFromProjeto(projeto);
        const adapted = await adaptCamposWithAi({
          config: deps.config,
          supabase: deps.supabase,
          projeto,
          editalId,
          seed,
          onProgress: stream
            ? async (p) => {
                writeNdjson({
                  type: "progress",
                  current: p.current,
                  total: p.total,
                  field: p.field,
                });
              }
            : undefined,
        });

        // Nenhuma seção adaptada (IA fora do ar): não marcar como gerada por IA, senão a
        // próxima tentativa só reabre a proposta em vez de gerar de novo.
        const algumaAdaptada = adapted.fieldsAdapted.length > 0;
        let row: any;
        let created = false;
        if (existingRow) {
          row = await deps.supabase.updatePropostaForUser(loaded.ctx.userId, String(existingRow.id), {
            campos_formulario: adapted.campos,
            projeto_id: projetoId,
            gerado_com_ia: algumaAdaptada,
            status: "em_redacao",
            progresso: Math.min(85, 20 + adapted.fieldsAdapted.length * 4),
            proxima_etapa: "Revisar seções adaptadas pela IA ao edital",
          });
        } else {
          row = await deps.supabase.createProposta({
            userId: loaded.ctx.userId,
            editalId,
            campos_formulario: adapted.campos,
            gerado_com_ia: algumaAdaptada,
            projetoId,
            empresaId: projeto.empresa_id ? String(projeto.empresa_id) : null,
          });
          created = true;
          row = await deps.supabase.updatePropostaForUser(loaded.ctx.userId, String(row.id), {
            status: "em_redacao",
            progresso: Math.min(85, 20 + adapted.fieldsAdapted.length * 4),
            proxima_etapa: "Revisar seções adaptadas pela IA ao edital",
          });
        }

        const full = await deps.supabase.getPropostaForUser(loaded.ctx.userId, String(row.id));
        const body = {
          row: full || row,
          created,
          adapted: true,
          fields_adapted: adapted.fieldsAdapted,
          fields_failed: adapted.fieldsFailed,
        };
        if (stream) {
          writeNdjson({ type: "done", ...body });
          res!.end();
          return { status: 0, body: null };
        }
        return { status: 200, body };
      } catch (e) {
        const out = aiErrorResponse(e, "appData.gerarPropostaFromProjeto");
        if (stream) {
          // NDJSON: `error` é sempre o texto para o usuário; `code` identifica timeout da IA.
          const { error, message } = out.body;
          writeNdjson({ type: "error", error: message ?? error, ...(message ? { code: error } : {}) });
          res!.end();
          return { status: 0, body: null };
        }
        return out;
      }
    },
  };
}
