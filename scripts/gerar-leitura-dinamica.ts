/**
 * Gera a leitura dinâmica (principais pontos) + publico_alvo dos editais publicados (editais_corretos)
 * usando o texto integral dos PDFs. É o mesmo código do endpoint GET /api/editais/:id/leitura.
 *
 * Uso (de origemlab-backend/, Node ≥ 20.12):
 *   npx tsx scripts/gerar-leitura-dinamica.ts --limit 5 --out /tmp/leituras.json   # dry-run
 *   npx tsx scripts/gerar-leitura-dinamica.ts --write                              # grava no banco
 * Flags: --write grava; --force refaz quem já tem; --limit N; --only <edital_id>; --concurrency N (padrão 4).
 * Precisa de SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY e OPENROUTER_API_KEY (.env / .env.local).
 * Editais sem PDF indexado são pulados (geram sob demanda quando o PDF chegar).
 */
import { writeFileSync } from "node:fs";
import "../src/env.js";
import { loadConfig } from "../src/config.js";
import { buildGateways } from "../src/infra/gateways.js";
import { createServerSupabaseClient } from "../src/infra/supabaseClient.js";
import { gerarLeituraDinamica, leituraValida } from "../src/usecases/editalLeitura.js";

const argv = process.argv.slice(2);
const flag = (n: string) => argv.includes(n);
const opt = (n: string) => {
  const i = argv.indexOf(n);
  return i > -1 ? argv[i + 1] : null;
};
const WRITE = flag("--write");
const FORCE = flag("--force");
const LIMIT = Number(opt("--limit") || 0) || Infinity;
const ONLY = opt("--only");
const OUT = opt("--out");
const CONCURRENCY = Math.max(1, Number(opt("--concurrency") || 4));
// gemini-3.5-flash-lite (US$ por token)
const PRICE_IN = 0.3 / 1e6;
const PRICE_OUT = 2.5 / 1e6;

const config = loadConfig();
const { supabase: gw } = buildGateways(config);
const sb = createServerSupabaseClient(config.supabase.url!, config.supabase.serviceRoleKey!);

async function candidatos(): Promise<string[]> {
  if (ONLY) return [ONLY];
  const ids: string[] = [];
  let comLeitura = true;
  for (let offset = 0; ; offset += 500) {
    let { data, error } = await sb
      .from("editais_corretos")
      .select("id,leitura_dinamica")
      .order("validado_em", { ascending: false })
      .range(offset, offset + 499);
    if (error && /leitura_dinamica/.test(error.message)) {
      if (WRITE) throw new Error("Aplique origemlab-services/sql/20261121_perfil_elegibilidade_leitura_dinamica.sql antes de --write");
      comLeitura = false;
      ({ data, error } = (await sb
        .from("editais_corretos")
        .select("id")
        .order("validado_em", { ascending: false })
        .range(offset, offset + 499)) as any);
    }
    if (error) throw new Error(error.message);
    for (const r of (data as any[]) || []) {
      if (FORCE || !comLeitura || !leituraValida(r.leitura_dinamica)) ids.push(String(r.id));
    }
    if (!data || data.length < 500) break;
  }
  return ids.slice(0, LIMIT);
}

const ids = await candidatos();
console.log(`${ids.length} editais para processar (write=${WRITE}, force=${FORCE}, concorrência=${CONCURRENCY})`);

let custo = 0;
let ok = 0;
let semPdf = 0;
let falhas = 0;
const saida: Record<string, unknown>[] = [];

async function processar(id: string) {
  const doc = await gw.fetchEditalDocumento(id);
  if (!doc) return;
  if (!doc.arquivos.length) {
    semPdf++;
    console.log(`  - ${id} sem PDF indexado, pulando`);
    return;
  }
  const t0 = Date.now();
  const { leitura, publicoAlvo, usage } = await gerarLeituraDinamica(doc);
  const u = usage as { promptTokens: number; completionTokens: number } | null;
  const c = u ? u.promptTokens * PRICE_IN + u.completionTokens * PRICE_OUT : 0;
  custo += c;
  if (WRITE) {
    await gw.saveEditalLeitura({
      editalId: id,
      tabela: doc.tabela,
      leitura: leitura as unknown as Record<string, unknown>,
      publicoAlvo: publicoAlvo as unknown as Record<string, unknown> | null,
    });
  }
  ok++;
  saida.push({ id, titulo: doc.edital.titulo, destaques: leitura.destaques, publico_alvo: publicoAlvo, leitura });
  console.log(
    `  ✓ ${id} ${String(doc.edital.titulo || "").slice(0, 60)} (${Math.round((Date.now() - t0) / 1000)}s, US$ ${c.toFixed(3)}) proponentes=${publicoAlvo?.tipos_proponente?.join(",") ?? "?"}`,
  );
}

const fila = [...ids];
await Promise.all(
  Array.from({ length: CONCURRENCY }, async () => {
    for (let id = fila.shift(); id; id = fila.shift()) {
      try {
        await processar(id);
      } catch (e) {
        falhas++;
        console.error(`  ✗ ${id}: ${e instanceof Error ? e.message : e}`);
      }
    }
  }),
);

if (OUT) writeFileSync(OUT, JSON.stringify(saida, null, 2));
console.log(`\nok=${ok} sem_pdf=${semPdf} falhas=${falhas} custo≈US$ ${custo.toFixed(2)}${WRITE ? "" : " (dry-run: nada gravado)"}`);
