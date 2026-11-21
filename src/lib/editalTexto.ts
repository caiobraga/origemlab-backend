/**
 * Remonta o texto integral de cada PDF do edital a partir dos chunks em `documents`.
 *
 * O document-processor corta o texto (espaços colapsados) em janelas de ~800 caracteres com 200 de
 * sobreposição e, quando enriquece o chunk, grava `content = "<cabeçalho>\n<trecho>"` e o trecho puro em
 * `metadata.chunk_plain_preview` (até 1500 caracteres). Aqui juntamos os trechos puros na ordem de
 * `chunk_index`, removendo a sobreposição, para dar ao modelo o documento inteiro (como o NotebookLM).
 */

export type DocumentChunkRow = {
  content?: string | null;
  metadata?: Record<string, any> | null;
};

export type EditalArquivoTexto = {
  fileId: string;
  nome: string;
  texto: string;
  /** Nº de páginas, quando o texto traz os marcadores "-- N of M --" do extrator de PDF. */
  paginas: number | null;
};

const PREVIEW_MAX = 1500;

/** Trecho puro do chunk (sem o cabeçalho de enriquecimento). */
export function trechoPuro(row: DocumentChunkRow): string {
  const content = String(row.content ?? "");
  const preview = String(row.metadata?.chunk_plain_preview ?? "");
  if (!preview) return content.trim();
  if (preview.length < PREVIEW_MAX) return preview.trim();
  // Preview truncado: o trecho puro é o final de `content` a partir do início do preview.
  const idx = content.indexOf(preview.slice(0, 200));
  return (idx >= 0 ? content.slice(idx) : content).trim();
}

/** Junta `b` ao fim de `a` descontando a sobreposição entre o final de `a` e o começo de `b`. */
export function juntarSemSobreposicao(a: string, b: string, maxOverlap = 400): string {
  if (!a) return b;
  if (!b) return a;
  // Sonda curta: a confirmação abaixo (b começa com o sufixo de a) evita falso positivo.
  const probe = b.slice(0, Math.min(20, b.length));
  const janela = a.slice(-maxOverlap);
  const base = a.length - janela.length;
  // Procura do começo da janela para o fim: a maior sobreposição válida ganha.
  for (let from = 0; from < janela.length; ) {
    const i = janela.indexOf(probe, from);
    if (i < 0) break;
    const sufixo = a.slice(base + i);
    if (b.startsWith(sufixo) || b.startsWith(sufixo.trimEnd())) {
      return a + b.slice(sufixo.trimEnd().length);
    }
    from = i + 1;
  }
  return `${a} ${b}`;
}

function contarPaginas(texto: string): number | null {
  const m = [...texto.matchAll(/--\s*(\d{1,4})\s+of\s+(\d{1,4})\s*--/g)];
  if (!m.length) return null;
  return Math.max(...m.map((x) => Number(x[2]) || 0)) || null;
}

/**
 * Agrupa os chunks por arquivo (metadata.file_id), ordena por chunk_index e remonta o texto.
 * `nomes`: file_id (= edital_pdfs.id) → nome do arquivo.
 * Arquivos principais (edital/chamada) vêm primeiro; anexos/declarações depois.
 */
export function montarTextoEdital(
  rows: DocumentChunkRow[],
  nomes: Map<string, string> = new Map(),
): EditalArquivoTexto[] {
  const porArquivo = new Map<string, Array<{ idx: number; texto: string }>>();
  rows.forEach((row, ordem) => {
    const fileId = String(row.metadata?.file_id ?? "sem-arquivo");
    const idxRaw = Number(row.metadata?.chunk_index);
    const idx = Number.isFinite(idxRaw) ? idxRaw : ordem;
    const texto = trechoPuro(row);
    if (!texto) return;
    const list = porArquivo.get(fileId) ?? [];
    list.push({ idx, texto });
    porArquivo.set(fileId, list);
  });

  const arquivos: EditalArquivoTexto[] = [];
  for (const [fileId, list] of porArquivo) {
    list.sort((x, y) => x.idx - y.idx);
    let texto = "";
    let ultimoIdx = Number.NaN;
    for (const c of list) {
      if (c.idx === ultimoIdx) continue; // chunk duplicado (reprocessamento)
      texto = juntarSemSobreposicao(texto, c.texto);
      ultimoIdx = c.idx;
    }
    arquivos.push({
      fileId,
      nome: nomes.get(fileId) || (fileId === "sem-arquivo" ? "Documento do edital" : `Arquivo ${arquivos.length + 1}`),
      texto,
      paginas: contarPaginas(texto),
    });
  }

  const peso = (a: EditalArquivoTexto) => {
    const n = a.nome.toLowerCase();
    if (/edital|chamada|regulamento|programa/.test(n)) return 0;
    if (/anexo|roteiro|formul|modelo|declara/.test(n)) return 2;
    return 1;
  };
  arquivos.sort((a, b) => peso(a) - peso(b) || b.texto.length - a.texto.length);
  return arquivos;
}

/** Bloco de fontes para o prompt, com teto total de caracteres (corta os maiores anexos primeiro). */
export function formatarFontes(arquivos: EditalArquivoTexto[], maxChars: number): { bloco: string; truncado: boolean } {
  let restante = maxChars;
  let truncado = false;
  const partes: string[] = [];
  arquivos.forEach((a, i) => {
    const cab = `<fonte id="${i + 1}" nome="${a.nome.replace(/"/g, "'")}"${a.paginas ? ` paginas="${a.paginas}"` : ""}>`;
    let corpo = a.texto;
    if (corpo.length > restante) {
      corpo = corpo.slice(0, Math.max(0, restante));
      truncado = true;
    }
    restante -= corpo.length;
    if (corpo) partes.push(`${cab}\n${corpo}\n</fonte>`);
  });
  return { bloco: partes.join("\n\n"), truncado };
}
