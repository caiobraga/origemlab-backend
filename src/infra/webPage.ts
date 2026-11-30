import type { AppConfig } from "../config.js";
import { extractTextFromPdfBuffer } from "../lib/lattesPdfParser.js";

/** Texto de uma página web para virar fonte do assistente (Tavily Extract ou fetch direto). */

export const PAGINA_MAX_CHARS = 200_000;
const FETCH_TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 3;

/** Só http(s) em host público: bloqueia localhost, IPs privados e metadados de nuvem. */
export function urlPublicaValida(raw: string): URL | null {
  let u: URL;
  try {
    u = new URL(String(raw || "").trim());
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return null;
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a, b] = host.split(".").map(Number);
    if (a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) {
      return null;
    }
  }
  if (host.includes(":")) {
    // IPv6 literal: só aceita endereços globais óbvios.
    if (host === "::1" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80") || host.startsWith("::")) return null;
  }
  if (u.port && !["80", "443"].includes(u.port)) return null;
  return u;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, d) => {
      const n = Number(d);
      return n > 0 && n < 0x10ffff ? String.fromCodePoint(n) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => {
      const n = parseInt(h, 16);
      return n > 0 && n < 0x10ffff ? String.fromCodePoint(n) : "";
    })
    .replace(/&amp;/g, "&");
}

export function htmlParaTexto(html: string): { titulo: string; texto: string } {
  const titulo = decodeEntities((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "").replace(/\s+/g, " ").trim());
  let corpo = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|nav|footer|header|form|iframe)[\s\S]*?<\/\1>/gi, " ");
  const main = corpo.match(/<(main|article)[\s\S]*?<\/\1>/i)?.[0];
  if (main && main.length > 2000) corpo = main;
  const texto = decodeEntities(
    corpo
      .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section)[^>]*>/gi, "\n")
      .replace(/<li[^>]*>/gi, "\n- ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\n\s*\n\s*(\n\s*)+/g, "\n\n")
    .trim();
  return { titulo, texto };
}

async function extrairTavily(apiKey: string, url: string): Promise<{ titulo: string; texto: string } | null> {
  const res = await fetch("https://api.tavily.com/extract", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ api_key: apiKey, urls: [url] }),
  });
  if (!res.ok) return null;
  const json = (await res.json()) as { results?: Array<{ url?: string; raw_content?: string; title?: string }> };
  const r = json.results?.[0];
  const texto = String(r?.raw_content || "").trim();
  return texto ? { titulo: String(r?.title || ""), texto } : null;
}

async function extrairDireto(url: URL): Promise<{ titulo: string; texto: string }> {
  let atual = url;
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(atual.toString(), {
        redirect: "manual",
        signal: controller.signal,
        headers: { "user-agent": "Mozilla/5.0 (compatible; OrigemLabAssistente/1.0)", accept: "text/html,application/pdf,text/plain;q=0.9,*/*;q=0.5" },
      });
    } finally {
      clearTimeout(t);
    }
    if (res.status >= 300 && res.status < 400) {
      const prox = urlPublicaValida(new URL(res.headers.get("location") || "", atual).toString());
      if (!prox) throw new Error("A página redirecionou para um endereço não permitido.");
      atual = prox;
      continue;
    }
    if (!res.ok) throw new Error(`A página respondeu ${res.status}.`);
    const ct = String(res.headers.get("content-type") || "").toLowerCase();
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > 20 * 1024 * 1024) throw new Error("Página grande demais.");
    if (ct.includes("pdf") || atual.pathname.toLowerCase().endsWith(".pdf")) {
      const texto = await extractTextFromPdfBuffer(Buffer.from(buf));
      return { titulo: decodeURIComponent(atual.pathname.split("/").pop() || atual.hostname), texto };
    }
    const html = new TextDecoder("utf-8").decode(buf);
    if (ct.includes("text/plain")) return { titulo: atual.hostname, texto: html };
    return htmlParaTexto(html);
  }
  throw new Error("Redirecionamentos demais.");
}

export async function extrairPaginaWeb(
  config: AppConfig,
  rawUrl: string,
): Promise<{ url: string; titulo: string; texto: string; truncado: boolean }> {
  const url = urlPublicaValida(rawUrl);
  if (!url) throw new Error("Endereço inválido. Use um link http(s) público.");
  let out: { titulo: string; texto: string } | null = null;
  const isPdf = url.pathname.toLowerCase().endsWith(".pdf");
  if (config.webSearch.tavilyApiKey && !isPdf) {
    out = await extrairTavily(config.webSearch.tavilyApiKey, url.toString()).catch(() => null);
  }
  if (!out || out.texto.length < 200) out = await extrairDireto(url);
  const texto = out.texto.replace(/\u0000/g, "").trim();
  if (texto.length < 100) throw new Error("Não encontramos texto legível nesta página.");
  const truncado = texto.length > PAGINA_MAX_CHARS;
  return {
    url: url.toString(),
    titulo: (out.titulo || url.hostname).slice(0, 300),
    texto: truncado ? texto.slice(0, PAGINA_MAX_CHARS) : texto,
    truncado,
  };
}
