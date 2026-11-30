import { unzipSync, strFromU8 } from "fflate";
import { extractTextFromPdfBuffer } from "./lattesPdfParser.js";

/** Extração de texto de documentos enviados ao assistente (PDF, DOCX, TXT/MD/CSV). Roda no Node e no Worker. */

export const DOCUMENTO_MAX_BYTES = 20 * 1024 * 1024;
/** ~100 mil tokens por documento. */
export const DOCUMENTO_MAX_CHARS = 400_000;

export const EXTENSOES_ACEITAS = [".pdf", ".docx", ".txt", ".md", ".csv"] as const;

export type DocumentoTipo = "pdf" | "docx" | "texto";

export function tipoDocumento(nome: string, mime: string): DocumentoTipo | null {
  const n = String(nome || "").toLowerCase();
  if (n.endsWith(".pdf")) return "pdf";
  if (n.endsWith(".docx")) return "docx";
  if (/\.(txt|md|markdown|csv)$/.test(n)) return "texto";
  // Sem extensão reconhecida: só confia no mime se for inequívoco.
  if (mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") return "docx";
  if (mime === "text/plain" || mime === "text/markdown" || mime === "text/csv") return "texto";
  if (mime === "application/pdf") return "pdf";
  return null;
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, "&");
}

/** DOCX = zip; o texto está em word/document.xml (parágrafos <w:p>, texto em <w:t>). */
export function extractTextFromDocx(buffer: Uint8Array): string {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(buffer, { filter: (f) => f.name === "word/document.xml" });
  } catch {
    throw new Error("Não conseguimos abrir este arquivo .docx.");
  }
  const xml = files["word/document.xml"];
  if (!xml) throw new Error("Arquivo .docx sem conteúdo de texto.");
  const doc = strFromU8(xml);
  const paragrafos = doc.split(/<\/w:p>/);
  const linhas: string[] = [];
  for (const p of paragrafos) {
    const partes: string[] = [];
    const re = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\/>|<w:br\/>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(p))) {
      if (m[0] === "<w:tab/>") partes.push("\t");
      else if (m[0] === "<w:br/>") partes.push("\n");
      else partes.push(decodeXmlEntities(m[1]));
    }
    linhas.push(partes.join(""));
  }
  return linhas
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export async function extrairTextoDocumento(input: {
  buffer: Uint8Array;
  nome: string;
  mime: string;
}): Promise<{ texto: string; truncado: boolean; tipo: DocumentoTipo }> {
  const tipo = tipoDocumento(input.nome, input.mime);
  if (!tipo) throw new Error("Formato não suportado. Envie PDF, DOCX, TXT, MD ou CSV.");
  if (input.buffer.byteLength > DOCUMENTO_MAX_BYTES) throw new Error("Arquivo maior que 20 MB.");

  let texto: string;
  if (tipo === "pdf") {
    texto = await extractTextFromPdfBuffer(Buffer.from(input.buffer));
  } else if (tipo === "docx") {
    texto = extractTextFromDocx(input.buffer);
  } else {
    texto = new TextDecoder("utf-8").decode(input.buffer);
  }
  texto = texto.replace(/\u0000/g, "").trim();
  const truncado = texto.length > DOCUMENTO_MAX_CHARS;
  return { texto: truncado ? texto.slice(0, DOCUMENTO_MAX_CHARS) : texto, truncado, tipo };
}
