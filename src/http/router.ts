import express from "express";
import type { AppConfig } from "../config.js";
import { probeOllama } from "../infra/ollamaHealth.js";
import { ensureOllamaFromConfig, getResolvedOllamaFastModel, getResolvedOllamaModel } from "../infra/ollamaResolve.js";
import { asyncRoute } from "./errors.js";
import { assistenteDocUpload, curriculumPdfUpload } from "./pdfUpload.js";

import type { StripeBillingUseCases } from "../usecases/stripeBilling.js";
import type { StripeWebhookUseCase } from "../usecases/stripeWebhook.js";
import type { AdminUseCases } from "../usecases/admin.js";
import type { AiTextUseCases } from "../usecases/aiText.js";
import type { AuthUseCases } from "../usecases/auth.js";
import type { AppDataUseCases } from "../usecases/appData.js";
import type { LattesUseCases } from "../usecases/lattes.js";

export function buildRouter(deps: {
  config: AppConfig;
  auth: AuthUseCases;
  app: AppDataUseCases;
  lattes: LattesUseCases;
  stripeBilling: StripeBillingUseCases;
  stripeWebhook: StripeWebhookUseCase;
  admin: AdminUseCases;
  aiText: AiTextUseCases;
}) {
  const router = express.Router();

  router.get("/health", async (_req, res) => {
    await ensureOllamaFromConfig(deps.config);
    const ollama = await probeOllama(deps.config);
    const fastModel = getResolvedOllamaFastModel(deps.config);
    const qualityModel = getResolvedOllamaModel(deps.config);
    res.status(ollama.ok ? 200 : 503).json({
      ok: ollama.ok,
      ollama: {
        ok: ollama.ok,
        baseUrl: ollama.baseUrl,
        model: qualityModel,
        fastModel,
        fastModelAvailable: fastModel !== qualityModel,
        latencyMs: ollama.latencyMs,
        modelsInstalled: ollama.modelsInstalled,
        installedModels: ollama.installedModels,
        error: ollama.error,
      },
    });
  });

  // Stripe webhook MUST receive raw body
  router.post(
    "/api/stripe/webhook",
    express.raw({ type: "application/json" }),
    asyncRoute(async (req, res) => {
      const result = await deps.stripeWebhook.handle(req);
      res.status(result.status).send(result.body);
    }),
  );

  router.post(
    "/api/lattes/parse-pdf",
    curriculumPdfUpload.single("file"),
    express.json({ limit: "64mb" }),
    asyncRoute(async (req, res) => {
      const out = await deps.lattes.parsePdf(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.post(
    "/api/assistente/conversas/:id/fontes",
    assistenteDocUpload.single("file"),
    asyncRoute(async (req, res) => {
      const out = await deps.app.assistente.uploadFonte(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.use(express.json({ limit: "2mb" }));

  // Assistente IA (aba própria)
  const assistenteRotas: Array<["get" | "post" | "patch" | "delete", string, keyof AppDataUseCases["assistente"]]> = [
    ["get", "/api/assistente/conversas", "listConversas"],
    ["post", "/api/assistente/conversas", "createConversa"],
    ["get", "/api/assistente/conversas/:id", "getConversa"],
    ["patch", "/api/assistente/conversas/:id", "patchConversa"],
    ["delete", "/api/assistente/conversas/:id", "deleteConversa"],
    ["post", "/api/assistente/conversas/:id/mensagens", "enviarMensagem"],
    ["post", "/api/assistente/conversas/:id/fontes/edital", "addEditalFonte"],
    ["post", "/api/assistente/conversas/:id/notas", "addNota"],
    ["patch", "/api/assistente/fontes/:id", "patchFonte"],
    ["delete", "/api/assistente/fontes/:id", "deleteFonte"],
    ["post", "/api/assistente/conversas/:id/fontes/projeto", "addProjetoFonte"],
    ["post", "/api/assistente/conversas/:id/fontes/web", "addWebFonte"],
    ["post", "/api/assistente/web/buscar", "buscarWeb"],
    ["get", "/api/assistente/memoria", "listMemoria"],
    ["post", "/api/assistente/memoria", "addMemoria"],
    ["delete", "/api/assistente/memoria/:id", "deleteMemoria"],
    ["post", "/api/assistente/mensagens/:id/feedback", "feedbackMensagem"],
  ];
  for (const [method, path, action] of assistenteRotas) {
    router[method](
      path,
      asyncRoute(async (req, res) => {
        const out = await deps.app.assistente[action](req);
        res.status(out.status).json(out.body);
      }),
    );
  }

  router.get(
    "/api/lattes/:id",
    asyncRoute(async (req, res) => {
      const out = await deps.lattes.getById(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.post(
    "/api/auth/sign-in",
    asyncRoute(async (req, res) => {
      const out = await deps.auth.signIn(req, res);
      res.status(out.status).json(out.body);
    }),
  );

  router.post(
    "/api/auth/sign-up",
    asyncRoute(async (req, res) => {
      const out = await deps.auth.signUp(req, res);
      res.status(out.status).json(out.body);
    }),
  );

  router.post(
    "/api/auth/sign-out",
    asyncRoute(async (req, res) => {
      const out = await deps.auth.signOut(req, res);
      res.status(out.status).json(out.body);
    }),
  );

  router.post(
    "/api/auth/sync-supabase",
    asyncRoute(async (req, res) => {
      const out = await deps.auth.syncSupabase(req, res);
      res.status(out.status).json(out.body);
    }),
  );

  router.get(
    "/api/auth/me",
    asyncRoute(async (req, res) => {
      const out = await deps.auth.me(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.get(
    "/api/public/catalog-stats",
    asyncRoute(async (_req, res) => {
      const out = await deps.app.publicCatalogStats();
      res.status(out.status).json(out.body);
    }),
  );

  router.get(
    "/api/editais",
    asyncRoute(async (req, res) => {
      const out = await deps.app.listEditais(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.get(
    "/api/editais/:id",
    asyncRoute(async (req, res) => {
      const out = await deps.app.getEdital(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.get(
    "/api/propostas",
    asyncRoute(async (req, res) => {
      const out = await deps.app.listPropostas(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.get(
    "/api/propostas/:id",
    asyncRoute(async (req, res) => {
      const out = await deps.app.getProposta(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.post(
    "/api/propostas",
    asyncRoute(async (req, res) => {
      const out = await deps.app.createProposta(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.patch(
    "/api/propostas/:id",
    asyncRoute(async (req, res) => {
      const out = await deps.app.patchProposta(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.delete(
    "/api/propostas/:id",
    asyncRoute(async (req, res) => {
      const out = await deps.app.deleteProposta(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.post(
    "/api/indicacoes/refresh",
    asyncRoute(async (req, res) => {
      const out = await deps.app.refreshIndicacoes(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.get(
    "/api/indicacoes",
    asyncRoute(async (req, res) => {
      const out = await deps.app.fetchIndicacoes(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.get(
    "/api/profile",
    asyncRoute(async (req, res) => {
      const out = await deps.app.getProfile(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.patch(
    "/api/profile",
    asyncRoute(async (req, res) => {
      const out = await deps.app.patchProfile(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.get(
    "/api/empresas",
    asyncRoute(async (req, res) => {
      const out = await deps.app.listEmpresas(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.get(
    "/api/empresas/:id",
    asyncRoute(async (req, res) => {
      const out = await deps.app.getEmpresa(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.post(
    "/api/empresas",
    asyncRoute(async (req, res) => {
      const out = await deps.app.createEmpresa(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.patch(
    "/api/empresas/:id",
    asyncRoute(async (req, res) => {
      const out = await deps.app.patchEmpresa(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.delete(
    "/api/empresas/:id",
    asyncRoute(async (req, res) => {
      const out = await deps.app.deleteEmpresa(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.get(
    "/api/projetos",
    asyncRoute(async (req, res) => {
      const out = await deps.app.listProjetos(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.get(
    "/api/projetos/:id/editais",
    asyncRoute(async (req, res) => {
      const out = await deps.app.matchProjetoEditais(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.post(
    "/api/projetos/:id/gerar-proposta",
    asyncRoute(async (req, res) => {
      const out = await deps.app.gerarPropostaFromProjeto(req, res);
      if (out.status === 0) return; // NDJSON já enviado
      res.status(out.status).json(out.body);
    }),
  );

  router.post(
    "/api/propostas/gerar-do-perfil",
    asyncRoute(async (req, res) => {
      const out = await deps.app.gerarPropostaFromPerfil(req, res);
      if (out.status === 0) return; // NDJSON já enviado
      res.status(out.status).json(out.body);
    }),
  );

  router.post(
    "/api/projetos/extrair-pdf",
    curriculumPdfUpload.single("file"),
    asyncRoute(async (req, res) => {
      const out = await deps.app.extractProjetoFromPdf(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.post(
    "/api/projetos/rascunho",
    asyncRoute(async (req, res) => {
      const out = await deps.app.draftProjetoConteudo(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.get(
    "/api/projetos/:id",
    asyncRoute(async (req, res) => {
      const out = await deps.app.getProjeto(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.post(
    "/api/projetos",
    asyncRoute(async (req, res) => {
      const out = await deps.app.createProjeto(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.patch(
    "/api/projetos/:id",
    asyncRoute(async (req, res) => {
      const out = await deps.app.patchProjeto(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.delete(
    "/api/projetos/:id",
    asyncRoute(async (req, res) => {
      const out = await deps.app.deleteProjeto(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.get(
    "/api/referrals/stats",
    asyncRoute(async (req, res) => {
      const out = await deps.app.referralStats(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.post(
    "/api/stripe/create-checkout-session",
    asyncRoute(async (req, res) => {
      const out = await deps.stripeBilling.createCheckoutSession(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.post(
    "/api/stripe/create-portal-session",
    asyncRoute(async (req, res) => {
      const out = await deps.stripeBilling.createPortalSession(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.post(
    "/api/stripe/sync-subscription",
    asyncRoute(async (req, res) => {
      const out = await deps.stripeBilling.syncSubscription(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.get(
    "/api/editais/:id/leitura",
    asyncRoute(async (req, res) => {
      const out = await deps.app.leituraEdital(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.post(
    "/api/edital-chat",
    asyncRoute(async (req, res) => {
      const out = await deps.app.editalChat(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.post(
    "/api/generate-field-text",
    asyncRoute(async (req, res) => {
      const out = await deps.aiText.generateFieldText(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.post(
    "/api/improve-text",
    asyncRoute(async (req, res) => {
      const out = await deps.aiText.improveText(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.post(
    "/api/analyze-field",
    asyncRoute(async (req, res) => {
      const out = await deps.aiText.analyzeField(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.post(
    "/api/ground-field-with-references",
    asyncRoute(async (req, res) => {
      const out = await deps.aiText.groundFieldWithReferences(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.get(
    "/api/admin/users",
    asyncRoute(async (req, res) => {
      const out = await deps.admin.listUsers(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.patch(
    "/api/admin/users/:userId",
    asyncRoute(async (req, res) => {
      const out = await deps.admin.patchUser(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.get(
    "/api/admin/billing/plans",
    asyncRoute(async (req, res) => {
      const out = await deps.admin.listBillingPlans(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.put(
    "/api/admin/billing/plans/:planKey",
    asyncRoute(async (req, res) => {
      const out = await deps.admin.upsertBillingPlan(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.get(
    "/api/admin/propostas",
    asyncRoute(async (req, res) => {
      const out = await deps.admin.listPropostas(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.patch(
    "/api/admin/propostas/:id",
    asyncRoute(async (req, res) => {
      const out = await deps.admin.updateProposta(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.get(
    "/api/admin/editais",
    asyncRoute(async (req, res) => {
      const out = await deps.admin.listEditais(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.patch(
    "/api/admin/editais/:id",
    asyncRoute(async (req, res) => {
      const out = await deps.admin.updateEdital(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.get(
    "/api/admin/editais/:id/documents",
    asyncRoute(async (req, res) => {
      const out = await deps.admin.getEditalDocuments(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.get(
    "/api/admin/redacoes",
    asyncRoute(async (req, res) => {
      const out = await deps.admin.listRedacoes(req);
      res.status(out.status).json(out.body);
    }),
  );

  router.patch(
    "/api/admin/redacoes/:id",
    asyncRoute(async (req, res) => {
      const out = await deps.admin.updateRedacaoStatus(req);
      res.status(out.status).json(out.body);
    }),
  );

  return router;
}

