/**
 * OpenRouter chat + embeddings for origemlab-backend.
 * Embeddings asserted to EMBED_DIMENSIONS (default 1024) for pgvector.
 */

export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
export const DEFAULT_CHAT_MODEL = "google/gemini-3.5-flash-lite";
export const DEFAULT_EMBED_MODEL = "baai/bge-m3";
export const DEFAULT_EMBED_DIMENSIONS = 1024;

export type AiProvider = "openrouter" | "ollama";

export function getAiProvider(): AiProvider {
  const raw = String(process.env.AI_PROVIDER || "openrouter").trim().toLowerCase();
  return raw === "ollama" ? "ollama" : "openrouter";
}

export function getEmbedDimensions(): number {
  const raw = String(process.env.EMBED_DIMENSIONS || process.env.OLLAMA_EMBED_DIMENSIONS || "").trim();
  const n = raw ? parseInt(raw, 10) : DEFAULT_EMBED_DIMENSIONS;
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_EMBED_DIMENSIONS;
}

export type OpenRouterConfig = {
  apiKey: string;
  chatModel: string;
  embedModel: string;
  embedDimensions: number;
  timeoutMs: number;
  siteUrl?: string;
  siteName?: string;
};

export function loadOpenRouterConfig(overrides?: Partial<OpenRouterConfig>): OpenRouterConfig {
  const timeoutRaw = parseInt(
    process.env.OPENROUTER_TIMEOUT_MS || process.env.OLLAMA_TIMEOUT_MS || "120000",
    10,
  );
  const cfg: OpenRouterConfig = {
    apiKey: String(process.env.OPENROUTER_API_KEY || "").trim(),
    chatModel:
      String(process.env.OPENROUTER_CHAT_MODEL || process.env.OPENROUTER_MODEL || "").trim() ||
      DEFAULT_CHAT_MODEL,
    embedModel: String(process.env.OPENROUTER_EMBED_MODEL || "").trim() || DEFAULT_EMBED_MODEL,
    embedDimensions: getEmbedDimensions(),
    timeoutMs: Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? Math.min(timeoutRaw, 600_000) : 120_000,
    siteUrl:
      String(process.env.OPENROUTER_HTTP_REFERER || process.env.APP_BASE_URL || "").trim() || undefined,
    siteName: String(process.env.OPENROUTER_X_TITLE || "OrigemLab").trim() || "OrigemLab",
    ...overrides,
  };
  if (!cfg.apiKey && getAiProvider() === "openrouter") {
    throw new Error("Missing OPENROUTER_API_KEY (required when AI_PROVIDER=openrouter)");
  }
  return cfg;
}

function buildHeaders(cfg: OpenRouterConfig): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${cfg.apiKey}`,
    "Content-Type": "application/json",
  };
  if (cfg.siteUrl) headers["HTTP-Referer"] = cfg.siteUrl;
  if (cfg.siteName) headers["X-Title"] = cfg.siteName;
  return headers;
}

export type OpenRouterChatOptions = {
  model?: string;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
};

export async function openRouterChat(
  prompt: string,
  options: OpenRouterChatOptions = {},
  config?: Partial<OpenRouterConfig>,
): Promise<string> {
  const out = await openRouterChatMessages([{ role: "user", content: prompt }], options, config);
  return out.content;
}

export type ChatMessageInput = { role: "system" | "user" | "assistant"; content: string };

export type OpenRouterChatResult = {
  content: string;
  model: string;
  usage: { promptTokens: number; completionTokens: number; cachedTokens: number } | null;
  finishReason: string | null;
};

/** Chat com mensagens (system/histórico) e, opcionalmente, saída JSON. */
export async function openRouterChatMessages(
  messages: ChatMessageInput[],
  options: OpenRouterChatOptions & { json?: boolean } = {},
  config?: Partial<OpenRouterConfig>,
): Promise<OpenRouterChatResult> {
  const cfg = loadOpenRouterConfig(config);
  const timeoutMs = options.timeoutMs ?? cfg.timeoutMs;
  const model = options.model ?? cfg.chatModel;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${OPENROUTER_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: buildHeaders(cfg),
      body: JSON.stringify({
        model,
        messages,
        temperature: options.temperature ?? 0.2,
        max_tokens: options.maxTokens ?? 700,
        ...(options.json ? { response_format: { type: "json_object" } } : {}),
        usage: { include: true },
      }),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`OpenRouter chat ${res.status}: ${text.slice(0, 800)}`);
    }
    const json = JSON.parse(text) as {
      model?: string;
      choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      };
    };
    const u = json.usage;
    return {
      content: String(json.choices?.[0]?.message?.content || "").trim(),
      model: String(json.model || model),
      usage: u
        ? {
            promptTokens: Number(u.prompt_tokens) || 0,
            completionTokens: Number(u.completion_tokens) || 0,
            cachedTokens: Number(u.prompt_tokens_details?.cached_tokens) || 0,
          }
        : null,
      finishReason: json.choices?.[0]?.finish_reason ?? null,
    };
  } catch (e) {
    const name = e instanceof Error ? e.name : "";
    if (name === "AbortError") {
      throw new Error(`OpenRouter chat timeout após ${Math.round(timeoutMs / 1000)}s`);
    }
    throw e instanceof Error ? e : new Error(String(e));
  } finally {
    clearTimeout(t);
  }
}

function assertEmbeddingDims(emb: number[], expected: number, model: string): number[] {
  if (!Array.isArray(emb) || emb.length === 0) {
    throw new Error(`OpenRouter embed (${model}): empty embedding`);
  }
  if (emb.length !== expected) {
    throw new Error(
      `OpenRouter embed (${model}): expected ${expected} dims, got ${emb.length}. Use baai/bge-m3 (1024-d).`,
    );
  }
  return emb.map((x) => Number(x));
}

export async function openRouterEmbed(
  input: string | string[],
  config?: Partial<OpenRouterConfig>,
): Promise<number[][]> {
  const cfg = loadOpenRouterConfig(config);
  const texts = Array.isArray(input) ? input : [input];
  if (texts.length === 0) return [];

  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), cfg.timeoutMs);
  try {
    const res = await fetch(`${OPENROUTER_BASE_URL}/embeddings`, {
      method: "POST",
      headers: buildHeaders(cfg),
      body: JSON.stringify({
        model: cfg.embedModel,
        input: texts.length === 1 ? texts[0] : texts,
        dimensions: cfg.embedDimensions,
      }),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`OpenRouter embed ${res.status}: ${text.slice(0, 800)}`);
    }
    const json = JSON.parse(text) as {
      data?: Array<{ embedding?: number[]; index?: number }>;
    };
    const data = Array.isArray(json.data) ? json.data : [];
    if (data.length === 0) {
      throw new Error(`OpenRouter embed (${cfg.embedModel}): no data in response`);
    }
    const sorted = [...data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    return sorted.map((row) =>
      assertEmbeddingDims(row.embedding || [], cfg.embedDimensions, cfg.embedModel),
    );
  } catch (e) {
    const name = e instanceof Error ? e.name : "";
    if (name === "AbortError") {
      throw new Error(`OpenRouter embed timeout após ${Math.round(cfg.timeoutMs / 1000)}s`);
    }
    throw e instanceof Error ? e : new Error(String(e));
  } finally {
    clearTimeout(t);
  }
}

export async function openRouterEmbedOne(
  input: string,
  config?: Partial<OpenRouterConfig>,
): Promise<number[]> {
  const rows = await openRouterEmbed(input, config);
  return rows[0] || [];
}

// ---------------------------------------------------------------------------
// Tool calling (assistente): o modelo pede ferramentas, o backend executa e devolve.

export type ToolDefinition = {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
};

export type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

export type ToolChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export type ToolChatResult = OpenRouterChatResult & { toolCalls: ToolCall[] };

/** Uma rodada de chat com ferramentas disponíveis. Quem chama executa `toolCalls` e chama de novo. */
export async function openRouterChatTools(
  messages: ToolChatMessage[],
  tools: ToolDefinition[],
  options: OpenRouterChatOptions & { toolChoice?: "auto" | "none" } = {},
  config?: Partial<OpenRouterConfig>,
): Promise<ToolChatResult> {
  const cfg = loadOpenRouterConfig(config);
  const timeoutMs = options.timeoutMs ?? cfg.timeoutMs;
  const model = options.model ?? cfg.chatModel;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${OPENROUTER_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: buildHeaders(cfg),
      body: JSON.stringify({
        model,
        messages,
        temperature: options.temperature ?? 0.3,
        max_tokens: options.maxTokens ?? 4000,
        ...(tools.length ? { tools, tool_choice: options.toolChoice ?? "auto" } : {}),
        usage: { include: true },
      }),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`OpenRouter chat ${res.status}: ${text.slice(0, 800)}`);
    }
    const json = JSON.parse(text) as {
      model?: string;
      choices?: Array<{
        message?: { content?: string | null; tool_calls?: ToolCall[] };
        finish_reason?: string;
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      };
    };
    const msg = json.choices?.[0]?.message;
    const u = json.usage;
    return {
      content: String(msg?.content || "").trim(),
      toolCalls: Array.isArray(msg?.tool_calls) ? msg!.tool_calls!.filter((c) => c?.function?.name) : [],
      model: String(json.model || model),
      usage: u
        ? {
            promptTokens: Number(u.prompt_tokens) || 0,
            completionTokens: Number(u.completion_tokens) || 0,
            cachedTokens: Number(u.prompt_tokens_details?.cached_tokens) || 0,
          }
        : null,
      finishReason: json.choices?.[0]?.finish_reason ?? null,
    };
  } catch (e) {
    const name = e instanceof Error ? e.name : "";
    if (name === "AbortError") {
      throw new Error(`OpenRouter chat timeout após ${Math.round(timeoutMs / 1000)}s`);
    }
    throw e instanceof Error ? e : new Error(String(e));
  } finally {
    clearTimeout(t);
  }
}
