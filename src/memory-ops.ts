/**
 * memory-ops — the town's memory maintenance + persistence toolbox.
 *
 *  • dreamCycle():  one full offline pass per corpus via the sidecar's /memory/dream
 *    (consolidate + reconcile; deep adds compact/curate/reflect/plan). The model steps
 *    run only when a backend is configured — on 0G (Router or the broker shim), never
 *    Ollama. Without a model the light pass is model-free (safe on a schedule).
 *
 *  • exportMemoryBundle()/importMemoryBundle(): the aigg-memory corpus is a git repo;
 *    `bundle export` commits pending changes and packs the WHOLE history into one
 *    binary git bundle — versioned memory as a single blob. Shelled out to the
 *    aigg-memory CLI (same host as the sidecar's --root).
 *
 *  • anchorMemory(): bundle → 0G Storage (base64, the storage client is string-typed)
 *    → rootHash. Restore path: download rootHash → importMemoryBundle (see
 *    src/memory-restore.ts). Memory survives redeploys, tamper-evident.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const run = promisify(execFile);
const CLI = () => process.env.MEMORY_CLI || 'aigg-memory';

export interface DreamResult { corpus: string; ok: boolean; detail?: string }

export async function dreamCycle(opts: {
  baseUrl: string; token?: string; corpora: string[];
  deep?: boolean; aiggUrl?: string; model?: string; backend?: string;
  fetchImpl?: typeof fetch;
}): Promise<DreamResult[]> {
  const f = opts.fetchImpl ?? fetch;
  const headers = { 'Content-Type': 'application/json', ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}) };
  const out: DreamResult[] = [];
  for (const corpus of opts.corpora) {
    try {
      const resp = await f(`${opts.baseUrl.replace(/\/$/, '')}/memory/dream`, {
        method: 'POST', headers,
        body: JSON.stringify({
          corpus, evidence: `${corpus}/evidence.jsonl`, write: true,
          ...(opts.deep ? { deep: true, now: new Date().toISOString() } : {}),
          ...(opts.aiggUrl ? { aigg_url: opts.aiggUrl, ...(opts.model ? { model: opts.model } : {}), backend: opts.backend ?? 'http' } : {}),
        }),
      });
      const env: any = await resp.json();
      out.push({ corpus, ok: !!env.ok, detail: env.ok ? undefined : env.diagnostics?.map((d: any) => d.message).join('; ') });
    } catch (e: any) { out.push({ corpus, ok: false, detail: e?.message }); }
  }
  return out;
}

/** git-version + export one corpus (root/<corpus>) as a binary git bundle (history + tree). */
export async function exportMemoryBundle(root: string, corpus: string): Promise<Buffer> {
  const dir = await mkdtemp(path.join(tmpdir(), '0gtown-mem-'));
  const file = path.join(dir, 'corpus.bundle');
  try {
    await run(CLI(), ['bundle', 'export', '--root', root, '--corpus', corpus, '--file', file]);
    return await readFile(file);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

/** Reconstruct a corpus (history + working tree) from an exported bundle under root/<corpus>. */
export async function importMemoryBundle(root: string, corpus: string, data: Buffer): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), '0gtown-mem-'));
  const file = path.join(dir, 'corpus.bundle');
  try {
    await writeFile(file, data);
    await run(CLI(), ['bundle', 'import', '--root', root, '--corpus', corpus, '--file', file]);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

/** Anchor a corpus's versioned memory to 0G Storage: bundle → upload → rootHash. */
export async function anchorMemory(
  zg: { upload(data: string, name: string): Promise<string> },
  root: string, corpus: string,
): Promise<{ rootHash: string; bytes: number }> {
  const buf = await exportMemoryBundle(root, corpus);
  const name = `memory-${corpus.replace(/[^a-zA-Z0-9_-]/g, '_')}.bundle.b64`;
  const rootHash = await zg.upload(buf.toString('base64'), name);
  return { rootHash, bytes: buf.length };
}
