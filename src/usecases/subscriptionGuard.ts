import type { Request } from "express";
import type { SupabaseGateway } from "../infra/gateways.js";
import type { AuthUseCases } from "./auth.js";
import {
  buildEntitlementsPayload,
  buildOpenAccessEntitlements,
  hasProFeatures,
  resolvePlanTier,
  subscriptionRequiredBody,
  type PlanTier,
} from "../lib/subscriptionEntitlements.js";
import { AUTH_UNAVAILABLE_PUBLIC_ERROR } from "../http/errors.js";

export type SubscriptionContext = {
  userId: string;
  profile: Record<string, any>;
  tier: PlanTier;
  entitlements: ReturnType<typeof buildEntitlementsPayload>;
};

type GuardDeps = {
  supabase: SupabaseGateway;
  auth: AuthUseCases;
  /** When false, unlock all Pro features (open beta / free testing). */
  enforce?: boolean;
};

export async function loadSubscriptionContext(
  req: Request,
  deps: GuardDeps,
): Promise<{ ok: true; ctx: SubscriptionContext } | { ok: false; status: number; body: any }> {
  let userId: string;
  try {
    userId = await deps.auth.requireSessionUserId(req);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg === "supabase_unreachable") {
      return {
        ok: false,
        status: 503,
        body: {
          error: "supabase_unreachable",
          message: AUTH_UNAVAILABLE_PUBLIC_ERROR,
        },
      };
    }
    return {
      ok: false,
      status: 401,
      body: { error: "unauthenticated", message: "Sua sessão expirou. Entre novamente." },
    };
  }

  // Assinatura vem só das colunas de `profiles` (gravadas pelo webhook do Stripe com
  // service role). Não usar user_metadata: o próprio usuário edita via supabase.auth.updateUser.
  const profile: Record<string, any> = (await deps.supabase.getProfile(userId)) || {};
  if (!profile.user_id && !profile.user_type) {
    // Sem linha em profiles (confirmou o e-mail em outro navegador e o stash local do
    // cadastro não existe): o tipo escolhido no cadastro só está no user_metadata.
    try {
      const authUser = await deps.supabase.getAuthUserById(userId);
      const t = String((authUser?.user_metadata as Record<string, unknown> | undefined)?.userType || "");
      if (t) profile.user_type = t === "consultor" || t === "pessoa-empresa" || t === "ambos" ? "consultor" : "pesquisador";
    } catch {
      // metadata opcional
    }
  }
  if (profile.is_blocked) {
    return { ok: false, status: 403, body: { error: "account_blocked", message: "Conta bloqueada." } };
  }

  const tier = resolvePlanTier(profile);

  // Open beta: ignore Stripe plan and grant full product access.
  if (deps.enforce === false) {
    return {
      ok: true,
      ctx: {
        userId,
        profile,
        tier,
        entitlements: buildOpenAccessEntitlements(tier),
      },
    };
  }

  let editaisViewsUsed = 0;
  let accessedEditalIds: string[] = [];
  if (tier === "free") {
    try {
      const usage = await deps.supabase.getEditalCatalogUsage(userId);
      editaisViewsUsed = usage.used;
      accessedEditalIds = usage.accessedIds;
    } catch (e) {
      console.warn(
        "[subscription_usage] Não foi possível carregar uso do catálogo; tratando como 0 views.",
        e instanceof Error ? e.message : e,
      );
    }
  }

  return {
    ok: true,
    ctx: {
      userId,
      profile,
      tier,
      entitlements: buildEntitlementsPayload(tier, { editaisViewsUsed, accessedEditalIds }),
    },
  };
}

export async function requireProSubscription(
  req: Request,
  deps: GuardDeps,
  feature: string,
): Promise<{ ok: true; ctx: SubscriptionContext } | { ok: false; status: number; body: any }> {
  const loaded = await loadSubscriptionContext(req, deps);
  if (!loaded.ok) return loaded;

  if (deps.enforce === false) return loaded;
  if (!hasProFeatures(loaded.ctx.tier)) {
    return {
      ok: false,
      status: 403,
      body: subscriptionRequiredBody(feature, loaded.ctx.tier),
    };
  }
  return loaded;
}
