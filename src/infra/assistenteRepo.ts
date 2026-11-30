import type { SupabaseClient } from "@supabase/supabase-js";
import type { AppConfig } from "../config.js";
import { createServerSupabaseClient } from "./supabaseClient.js";

/** Acesso às tabelas do assistente (sql/20261130_assistente_conversas.sql). Sempre filtra pelo dono. */

export type AssistenteConversa = {
  id: string;
  user_id: string;
  titulo: string;
  pesquisa_web: boolean;
  /** Rascunho do projeto em escrita (fluxo "Escrever projeto"); null fora do fluxo. */
  rascunho: Rascunho | null;
  criado_em: string;
  atualizado_em: string;
};

export type RascunhoSecao = {
  id: string;
  titulo: string;
  orientacao?: string | null;
  limite_caracteres?: number | null;
  /** Campo de Meus Projetos onde a seção entra ao salvar (ex.: resumo_executivo). */
  campo?: string | null;
  texto: string;
  status: "pendente" | "escrita" | "revisada";
};

export type Rascunho = {
  titulo: string;
  edital_id?: string | null;
  edital_titulo?: string | null;
  secoes: RascunhoSecao[];
  projeto_id?: string | null;
  proposta_id?: string | null;
};

export type AssistenteMemoria = {
  id: string;
  texto: string;
  origem: "ia" | "feedback" | "usuario";
  conversa_id: string | null;
  criado_em: string;
};

export type AssistenteMensagem = {
  id: string;
  conversa_id: string;
  role: "user" | "assistant";
  content: string;
  metadata: Record<string, any>;
  feedback?: number | null;
  criado_em: string;
};

export type FonteTipo = "upload" | "edital" | "nota" | "projeto" | "web";

export type AssistenteFonte = {
  id: string;
  conversa_id: string;
  user_id: string;
  tipo: FonteTipo;
  titulo: string;
  arquivo_nome: string | null;
  mime: string | null;
  edital_id: string | null;
  projeto_id: string | null;
  url: string | null;
  conteudo: string | null;
  caracteres: number;
  ativa: boolean;
  criado_em: string;
};

/** Fonte sem o texto (para listar no painel). */
export type AssistenteFonteResumo = Omit<AssistenteFonte, "conteudo" | "user_id">;

const FONTE_RESUMO_COLS = "id,conversa_id,tipo,titulo,arquivo_nome,mime,edital_id,projeto_id,url,caracteres,ativa,criado_em";

export type AssistenteRepo = {
  listConversas(userId: string, limit?: number): Promise<AssistenteConversa[]>;
  getConversa(userId: string, id: string): Promise<AssistenteConversa | null>;
  createConversa(userId: string, input: { titulo?: string; pesquisa_web?: boolean }): Promise<AssistenteConversa>;
  updateConversa(
    userId: string,
    id: string,
    patch: Partial<Pick<AssistenteConversa, "titulo" | "pesquisa_web" | "rascunho">> & { touch?: boolean },
  ): Promise<AssistenteConversa | null>;
  deleteConversa(userId: string, id: string): Promise<void>;
  listMensagens(conversaId: string, limit?: number): Promise<AssistenteMensagem[]>;
  insertMensagem(input: {
    conversa_id: string;
    role: "user" | "assistant";
    content: string;
    metadata?: Record<string, any>;
  }): Promise<AssistenteMensagem>;
  getMensagem(id: string): Promise<AssistenteMensagem | null>;
  setFeedback(id: string, feedback: number | null): Promise<void>;
  listMemoria(userId: string, limit?: number): Promise<AssistenteMemoria[]>;
  insertMemoria(input: {
    user_id: string;
    texto: string;
    origem: AssistenteMemoria["origem"];
    conversa_id?: string | null;
  }): Promise<AssistenteMemoria>;
  deleteMemoria(userId: string, id: string): Promise<void>;
  listFontes(userId: string, conversaId: string): Promise<AssistenteFonteResumo[]>;
  /** Fontes ativas com texto (uploads/notas) — editais vêm só com edital_id. */
  listFontesAtivasComTexto(userId: string, conversaId: string): Promise<AssistenteFonte[]>;
  insertFonte(input: {
    conversa_id: string;
    user_id: string;
    tipo: FonteTipo;
    titulo: string;
    arquivo_nome?: string | null;
    mime?: string | null;
    edital_id?: string | null;
    projeto_id?: string | null;
    url?: string | null;
    conteudo?: string | null;
  }): Promise<AssistenteFonteResumo>;
  updateFonte(
    userId: string,
    id: string,
    patch: Partial<Pick<AssistenteFonte, "ativa" | "titulo">>,
  ): Promise<AssistenteFonteResumo | null>;
  deleteFonte(userId: string, id: string): Promise<void>;
  /** Catálogo de editais publicados para a busca do assistente (cache de 10 min por instância). */
  catalogoEditais(): Promise<any[]>;
};

const CATALOGO_COLS =
  "id,numero,titulo,descricao,data_encerramento,status,valor,valor_projeto,prazo_inscricao,area,orgao,fonte,link,localizacao,is_researcher,is_company,sobre_programa,criterios_elegibilidade,timeline_estimada,validado_em";
const CATALOGO_TTL_MS = 10 * 60_000;
let catalogoCache: { at: number; rows: any[] } | null = null;

export function buildAssistenteRepo(config: AppConfig): AssistenteRepo {
  let client: SupabaseClient | null = null;
  const db = (): SupabaseClient => {
    if (client) return client;
    if (!config.supabase.url || !config.supabase.serviceRoleKey) {
      throw new Error("Servidor sem SUPABASE_SERVICE_ROLE_KEY.");
    }
    client = createServerSupabaseClient(config.supabase.url, config.supabase.serviceRoleKey);
    return client;
  };
  const fail = (error: { message: string } | null) => {
    if (error) throw new Error(error.message);
  };

  return {
    async listConversas(userId, limit = 50) {
      const { data, error } = await db()
        .from("assistente_conversas")
        .select("*")
        .eq("user_id", userId)
        .order("atualizado_em", { ascending: false })
        .limit(limit);
      fail(error);
      return (data || []) as AssistenteConversa[];
    },

    async getConversa(userId, id) {
      const { data, error } = await db()
        .from("assistente_conversas")
        .select("*")
        .eq("id", id)
        .eq("user_id", userId)
        .maybeSingle();
      fail(error);
      return (data as AssistenteConversa) || null;
    },

    async createConversa(userId, input) {
      const { data, error } = await db()
        .from("assistente_conversas")
        .insert({
          user_id: userId,
          titulo: (input.titulo || "Nova conversa").slice(0, 120),
          pesquisa_web: Boolean(input.pesquisa_web),
        })
        .select("*")
        .single();
      fail(error);
      return data as AssistenteConversa;
    },

    async updateConversa(userId, id, patch) {
      const row: Record<string, any> = {};
      if (patch.titulo !== undefined) row.titulo = String(patch.titulo).slice(0, 120);
      if (patch.pesquisa_web !== undefined) row.pesquisa_web = Boolean(patch.pesquisa_web);
      if (patch.rascunho !== undefined) row.rascunho = patch.rascunho;
      if (patch.touch || Object.keys(row).length) row.atualizado_em = new Date().toISOString();
      const { data, error } = await db()
        .from("assistente_conversas")
        .update(row)
        .eq("id", id)
        .eq("user_id", userId)
        .select("*")
        .maybeSingle();
      fail(error);
      return (data as AssistenteConversa) || null;
    },

    async deleteConversa(userId, id) {
      const { error } = await db().from("assistente_conversas").delete().eq("id", id).eq("user_id", userId);
      fail(error);
    },

    async listMensagens(conversaId, limit = 200) {
      // Últimas N, em ordem cronológica.
      const { data, error } = await db()
        .from("assistente_mensagens")
        .select("*")
        .eq("conversa_id", conversaId)
        .order("criado_em", { ascending: false })
        .limit(limit);
      fail(error);
      return ((data || []) as AssistenteMensagem[]).reverse();
    },

    async insertMensagem(input) {
      const { data, error } = await db()
        .from("assistente_mensagens")
        .insert({ ...input, metadata: input.metadata || {} })
        .select("*")
        .single();
      fail(error);
      return data as AssistenteMensagem;
    },

    async getMensagem(id) {
      const { data, error } = await db().from("assistente_mensagens").select("*").eq("id", id).maybeSingle();
      fail(error);
      return (data as AssistenteMensagem) || null;
    },

    async setFeedback(id, feedback) {
      const { error } = await db().from("assistente_mensagens").update({ feedback }).eq("id", id);
      fail(error);
    },

    async listMemoria(userId, limit = 60) {
      const { data, error } = await db()
        .from("assistente_memoria")
        .select("id,texto,origem,conversa_id,criado_em")
        .eq("user_id", userId)
        .order("criado_em", { ascending: false })
        .limit(limit);
      fail(error);
      return (data || []) as AssistenteMemoria[];
    },

    async insertMemoria(input) {
      const { data, error } = await db()
        .from("assistente_memoria")
        .insert({
          user_id: input.user_id,
          texto: input.texto.slice(0, 500),
          origem: input.origem,
          conversa_id: input.conversa_id ?? null,
        })
        .select("id,texto,origem,conversa_id,criado_em")
        .single();
      fail(error);
      return data as AssistenteMemoria;
    },

    async deleteMemoria(userId, id) {
      const { error } = await db().from("assistente_memoria").delete().eq("id", id).eq("user_id", userId);
      fail(error);
    },

    async listFontes(userId, conversaId) {
      const { data, error } = await db()
        .from("assistente_fontes")
        .select(FONTE_RESUMO_COLS)
        .eq("conversa_id", conversaId)
        .eq("user_id", userId)
        .order("criado_em", { ascending: true });
      fail(error);
      return (data || []) as AssistenteFonteResumo[];
    },

    async listFontesAtivasComTexto(userId, conversaId) {
      const { data, error } = await db()
        .from("assistente_fontes")
        .select("*")
        .eq("conversa_id", conversaId)
        .eq("user_id", userId)
        .eq("ativa", true)
        .order("criado_em", { ascending: true });
      fail(error);
      return (data || []) as AssistenteFonte[];
    },

    async insertFonte(input) {
      const conteudo = input.conteudo ?? null;
      const { data, error } = await db()
        .from("assistente_fontes")
        .insert({
          conversa_id: input.conversa_id,
          user_id: input.user_id,
          tipo: input.tipo,
          titulo: input.titulo.slice(0, 300),
          arquivo_nome: input.arquivo_nome ?? null,
          mime: input.mime ?? null,
          edital_id: input.edital_id ?? null,
          projeto_id: input.projeto_id ?? null,
          url: input.url ?? null,
          conteudo,
          caracteres: conteudo ? conteudo.length : 0,
        })
        .select(FONTE_RESUMO_COLS)
        .single();
      fail(error);
      return data as AssistenteFonteResumo;
    },

    async updateFonte(userId, id, patch) {
      const row: Record<string, any> = {};
      if (patch.ativa !== undefined) row.ativa = Boolean(patch.ativa);
      if (patch.titulo !== undefined) row.titulo = String(patch.titulo).slice(0, 300);
      if (!Object.keys(row).length) return null;
      const { data, error } = await db()
        .from("assistente_fontes")
        .update(row)
        .eq("id", id)
        .eq("user_id", userId)
        .select(FONTE_RESUMO_COLS)
        .maybeSingle();
      fail(error);
      return (data as AssistenteFonteResumo) || null;
    },

    async deleteFonte(userId, id) {
      const { error } = await db().from("assistente_fontes").delete().eq("id", id).eq("user_id", userId);
      fail(error);
    },

    async catalogoEditais() {
      if (catalogoCache && Date.now() - catalogoCache.at < CATALOGO_TTL_MS) return catalogoCache.rows;
      const fetchRows = (select: string) =>
        db().from("editais_corretos").select(select).order("validado_em", { ascending: false }).range(0, 999);
      let { data, error } = await fetchRows(`${CATALOGO_COLS},publico_alvo,perfil_execucao`);
      // Antes das migrations 20261110/20261121 as colunas podem não existir.
      if (error && /publico_alvo|perfil_execucao/.test(error.message)) ({ data, error } = await fetchRows(CATALOGO_COLS));
      fail(error);
      const rows = ((data as any[]) || []).filter((r) => r.is_researcher === true || r.is_company === true || r.publico_alvo);
      catalogoCache = { at: Date.now(), rows };
      return rows;
    },
  };
}
