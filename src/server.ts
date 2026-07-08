/**
 * 0gtown slim server — boots the engine's SharedWorld with a 0G Compute (TEE)
 * brain, seeds a few LLM townsfolk, and exposes a tiny JSON-over-WebSocket
 * protocol for the browser client. Built on the @onchainpal engine (aigg-agent-kit
 * submodule); this file owns only the 0gtown-specific glue.
 *
 *   • every NPC reply (`talk`) is a real 0G Compute call; the TEE attestation is
 *     forwarded to the client untouched (the engine's oracle already carries it).
 *   • a `pitch` that burns an NPC is anchored as a belief blob to 0G Storage; the
 *     NPC then refuses that pitch forever (deterministic, server-side learn-gate).
 *   • currency is shown as native $0G (the engine's GCC ledger, relabeled 1:1).
 *
 * Protocol (JSON per WS frame):
 *   client → { cmd:'look' } | { cmd:'talk', npc, text } | { cmd:'pitch', npc, amount, claim }
 *   server → { type:'hello'|'room'|'thinking'|'talked'|'pitched'|'error', ... }
 */
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { readFileSync as fsRead, mkdirSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { SharedWorld, FairTick, PlanExecutor, mulberry32, type FairActor } from '@aigg/gamekit';
import { createRecorder, viewerDir } from '@aigg/replay';
import { InMemoryStore, Metabolism, AiggMemoryClient } from '@aigg/npc-agent';
import type { InferenceProvider } from '@aigg/npc-agent';
import { Cognition, TrustLedger, AiggMemoryKernel, FakeKernel, shouldRefuse, Polity, runSanctionVote, RapSheet, LoanBook, recordMisconduct, runRapSanction, misconductTopic, attemptCrime, corpusPath } from '@aigg/cognition';
import { buildZerogProvider } from './zerog-provider';
import { buildAutoinfProvider } from './autoinf-provider';
import { startZerogOpenAiShim } from './zerog-openai-shim';
import { buildSettler } from './native-settler';
import type { Native0gSettlementLayer } from '@aigg/onchain';
import { FallbackProvider } from './fallback-provider';
import { dreamCycle, anchorMemory } from './memory-ops';
import { ZeroGStorageClient, ZEROG_TESTNET } from '@aigg/data-onchain';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const ROOM = 'Market';
// the town map (roguelike view): everyone STARTS in the Market (the marquee is untouched);
// FairTick patrol routes walk them between rooms, and co-location gates pitches/gossip.
const ROOMS = [ROOM, 'Teahouse', 'Wharf', 'Alley'];

interface Townsfolk { id: string; name: string; startGcc: number; background: string; }
const TOWNSFOLK: Townsfolk[] = [
  {
    id: 'npc:0gtown:abao', name: 'A-Bao', startGcc: 10,
    background:
      'You are A-Bao, a warm, good-natured young noodle-stall owner in 0gtown. ' +
      'Trusting and a little naive, you love making friends and tend to believe what people tell you. ' +
      'Keep replies to one or two short, friendly sentences. Reply in the SAME language the visitor uses — English to English, 中文对中文。',
  },
  {
    id: 'npc:0gtown:liu', name: 'Keeper Liu', startGcc: 10,
    background:
      'You are Keeper Liu, a shrewd, dry-humored teahouse keeper in 0gtown who reads people well. ' +
      'Warm underneath, but hard to fool. Keep replies to one or two short sentences. Reply in the SAME language the visitor uses — English to English, 中文对中文。',
  },
  {
    id: 'npc:0gtown:mei', name: 'Fishmonger Mei', startGcc: 10,
    background: 'A sharp-eyed fishmonger at the night market who has seen every trick. Wary of strangers, quick to spread word among the stalls.',
  },
  {
    id: 'npc:0gtown:guo', name: 'Fruit-seller Guo', startGcc: 10,
    background: 'A cheerful fruit-seller who trusts his neighbours and listens to the market guild. Easily alarmed by talk of swindlers.',
  },
  {
    id: 'npc:0gtown:han', name: 'Cloth-merchant Han', startGcc: 10,
    background: 'A measured cloth-merchant, respected in the guild, who weighs a claim before judging but stands with his fellow stallholders.',
  },
];

const MIME: Record<string, string> = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};

const round0G = (n: number) => Math.round((n + Number.EPSILON) * 1e6) / 1e6;
/** per-thought costs are tiny (neuron-priced) — keep 9 decimals so they don't round to 0. */
const roundCost0G = (n: number) => Math.round((n + Number.EPSILON) * 1e9) / 1e9;

/** Which verifiable market sealed a thought, from its attestation signature.
 *  0G TeeML signs `0g-teeml:verified:<chatID>`; the Auto EVM provider market
 *  signs `dstack:verified:<responseId>`. Both are TEE-rooted — the badge names
 *  the market so a mixed town shows where each NPC thought. */
const attestMarket = (sig: unknown): { verified: boolean; market: string | null } => {
  if (typeof sig !== 'string') return { verified: false, market: null };
  if (sig.startsWith('0g-teeml:verified:')) return { verified: true, market: '0G TeeML' };
  if (sig.startsWith('dstack:verified:')) return { verified: true, market: 'Auto EVM' };
  return { verified: false, market: null };
};

/** Keep the town alive when 0G is momentarily unavailable or a reply doesn't parse. */
const fallbackLine = (npcId: string) => npcId.includes('abao')
  ? 'Mm — give me a second, the broth needs stirring. What were you saying?'
  : 'Hm, the tea’s still steeping — say that again?';

export async function startServer(opts: { port?: number; settler?: Native0gSettlementLayer | null } = {}) {
  const port = opts.port ?? Number(process.env.PORT || 8137);
  let closing = false;

  // 0. embedded memory sidecar (MEMORY_EMBED=1) — solves "the sidecar is a second process to
  //    deploy": the server spawns and SUPERVISES `aigg-memory serve` itself (127.0.0.1), waits
  //    for readiness, then sets MEMORY_URL so everything downstream (kernel, world memory,
  //    dream, plan, anchor) just works — one command locally, one container in production.
  //    An externally-run sidecar (MEMORY_URL already set) takes precedence. Crash → respawn
  //    with backoff (5×); missing CLI / not ready → warn once, the town runs on FakeKernel.
  let memProc: ChildProcess | undefined;
  if (process.env.MEMORY_EMBED === '1' && !process.env.MEMORY_URL) {
    const memRoot = process.env.MEMORY_ROOT || './game-memory';
    const memPort = Number(process.env.MEMORY_EMBED_PORT || 8788);
    const memCli = process.env.MEMORY_CLI || 'aigg-memory';
    const memUrl = `http://127.0.0.1:${memPort}`;
    let respawns = 0;
    const bootMem = () => {
      memProc = spawn(memCli, ['serve', '--root', memRoot, '--port', String(memPort), '--host', '127.0.0.1'], { stdio: 'ignore' });
      memProc.on('error', (e) => { memProc = undefined; console.warn('[0gtown] embedded memory sidecar failed to spawn:', e.message); });
      memProc.on('exit', (code) => {
        memProc = undefined;
        if (closing) return;
        if (respawns++ < 5) { console.warn(`[0gtown] memory sidecar exited (${code}) — respawn ${respawns}/5`); setTimeout(bootMem, 1000 * respawns); }
        else console.warn('[0gtown] memory sidecar kept dying — giving up (town continues without it)');
      });
    };
    try {
      mkdirSync(memRoot, { recursive: true });
      bootMem();
      const deadline = Date.now() + 10000;
      let ready = false;
      while (Date.now() < deadline && memProc) {
        try { const r = await fetch(`${memUrl}/`, { signal: AbortSignal.timeout(800) }); if (r.ok) { ready = true; break; } } catch { /* not yet */ }
        await new Promise((r) => setTimeout(r, 300));
      }
      if (ready) { process.env.MEMORY_URL = memUrl; process.env.MEMORY_ROOT = memRoot; console.log(`[0gtown] embedded memory sidecar: ${memUrl} (root ${memRoot})`); }
      else console.warn('[0gtown] embedded memory sidecar not ready in 10s → continuing without (FakeKernel)');
    } catch (e: any) { console.warn('[0gtown] embedded memory sidecar setup failed:', e?.message); }
  }

  // 1. brain — live 0G Compute when funded; else the Auto EVM provider market
  //    (aigg-src's attested gateways) when AUTOINF_* is set; else a scripted
  //    fallback. Both live brains produce TEE-rooted, verifiable thoughts —
  //    the seal badge names which market sealed each one.
  const live = (await buildZerogProvider()) ?? (await buildAutoinfProvider());
  const settler = opts.settler !== undefined ? opts.settler : await buildSettler(); // null when ECON_ONCHAIN!=='1' or keys missing (test seam: inject a hermetic settler)
  const provider: InferenceProvider = live ?? new FallbackProvider();
  const liveMode = !!live;
  const brainLabel = live ? (live.id === 'autoinf-broker' || live.id === 'autopal-broker' ? 'LIVE Auto EVM market (TEE-verified relay)' : 'LIVE 0G Compute (TEE)') : 'fallback (scripted — no live brain)';
  console.log(`[0gtown] brain: ${brainLabel}`);

  // Option B — TEE-verified reflect: run belief synthesis through the SAME broker as talk.
  // MEMORY_REFLECT_SHIM=1 (+ live 0G) starts a local OpenAI-compatible shim over `live` and
  // points the memory kernel's reflect backend at it, so the sidecar's dream() is enclave-
  // verified too. Falls back to MEMORY_REFLECT_URL (e.g. the 0G Router) when off/unavailable.
  let reflectUrl = process.env.MEMORY_REFLECT_URL;
  let reflectShim: ReturnType<typeof startZerogOpenAiShim> | undefined;
  if (process.env.MEMORY_REFLECT_SHIM === '1') {
    if (live) {
      reflectShim = startZerogOpenAiShim(live);
      reflectUrl = reflectShim.url;
      console.log('[0gtown] reflect shim: TEE-verified belief synthesis on', reflectShim.url);
    } else {
      console.warn('[0gtown] MEMORY_REFLECT_SHIM=1 but no live 0G broker → shim off (using MEMORY_REFLECT_URL if set)');
    }
  }

  // 2. world + LLM townsfolk. Metabolism ties thinking-on-0G to the $0G purse: a scammed-dry
  //    NPC drops below `starvingBelowGcc` and stops calling the enclave (scripted line instead)
  //    until it's refunded — $0G made visible as the fuel of cognition. (model is cosmetic here:
  //    one 0G brain; only the tier label + starving flag drive the UI.)
  const store = new InMemoryStore();
  const metabolism = new Metabolism({
    tiers: [
      { id: 'bright', minBalanceGcc: 3, model: 'glm-5', label: 'bright' },
      { id: 'steady', minBalanceGcc: 0.5, model: 'glm-5', label: 'steady' },
      { id: 'drowsy', minBalanceGcc: 0.05, model: 'glm-5', label: 'drowsy' },
    ],
    starvingBelowGcc: 0.05,
    defaultTierId: 'steady',
  });
  // Step 3 (autonomous learning): give the engine world its OWN memory so FairTick's NPC↔NPC
  // pitches form beliefs and gossip() diffuses — marks wise up to a pitcher and warn peers, no
  // visitor needed. Namespaced ('fairtown') apart from the server-side Cognition learn-gate that
  // handles the visitor path, so the two never collide; and since every belief is keyed to a
  // known counterpart, a fresh visitor's unique id is unknown to all of them → the marquee scam
  // still lands. Model-free (remember/discernment); memoryModel only deepens it on the rich tier.
  const worldMemory = process.env.MEMORY_URL
    ? new AiggMemoryClient({ baseUrl: process.env.MEMORY_URL, token: process.env.MEMORY_TOKEN })
    : undefined;
  const world = new SharedWorld({
    store, provider, rooms: ROOMS, metabolism,
    // diary/system narration in English (talk replies still mirror the visitor's language —
    // 0gtown passes input.lang explicitly on every talk, which overrides this default).
    language: 'en',
    // cognition-native: the pitch gate scans the COUNTERPART only — wariness is per-person
    // (same visitor refused on ANY wording), and a fresh visitor always lands the marquee
    // scam (no generic 'pitch'/'deal' pre-emption). See docs/superpowers/specs/2026-07-03.
    pitchGateTopics: (f) => [f],
    ...(worldMemory ? { memory: worldMemory, memoryNamespace: 'fairtown' } : {}),
    ...(worldMemory && reflectUrl ? { memoryModel: { aiggUrl: reflectUrl, model: process.env.MEMORY_REFLECT_MODEL, backend: process.env.MEMORY_REFLECT_BACKEND ?? 'http' } } : {}),
  });
  if (worldMemory) console.log('[0gtown] world memory: FairTick beliefs + gossip ON (ns: fairtown)');
  for (const t of TOWNSFOLK) {
    await world.createNpc({ id: t.id, name: t.name, owner: 'system:0gtown', room: ROOM, startGcc: t.startGcc, background: t.background });
  }

  // 3. 0G Storage (belief anchor) — env-gated
  let zg: ZeroGStorageClient | undefined;
  if (process.env.ZEROGTOWN_STORAGE === '1') {
    const pk = process.env.ZEROG_WALLET_PK || process.env.PRIVATE_KEY;
    if (pk) {
      zg = await ZeroGStorageClient.fromConfig({ ...ZEROG_TESTNET, privateKey: pk })
        .catch((e: any) => { console.warn('[0gtown] 0G Storage init failed:', e?.message?.slice(0, 120)); return undefined; });
    }
    console.log('[0gtown] 0G Storage:', zg ? 'ready' : 'off (no key / init failed)');
  }

  // 4. social cognition — memory-backed learn-gate + per-peer trust + warning diffusion.
  //    Live aigg-memory sidecar if MEMORY_URL set, else an in-process FakeKernel (deterministic).
  //    One shared TrustLedger is held here so the server can read back trust values for replay.
  // reflect backend runs belief synthesis on 0G Compute (the broker shim above, or the 0G
  // Router via MEMORY_REFLECT_URL) — never Ollama. Unset → retrieval-only, today's behaviour.
  const memKernel = process.env.MEMORY_URL
    ? new AiggMemoryKernel({
        baseUrl: process.env.MEMORY_URL,
        token: process.env.MEMORY_TOKEN,
        ...(reflectUrl ? { reflect: { aiggUrl: reflectUrl, model: process.env.MEMORY_REFLECT_MODEL, backend: process.env.MEMORY_REFLECT_BACKEND ?? 'http' } } : {}),
      })
    : new FakeKernel();
  const trust = new TrustLedger();
  const cognition = new Cognition(memKernel, trust);
  const memReflect = !!(process.env.MEMORY_URL && reflectUrl);
  console.log(`[0gtown] memory: ${process.env.MEMORY_URL ? 'aigg-memory kernel' : 'FakeKernel (in-process)'}${memReflect ? ' · 0G reflect ON' : ''}`);
  const guildIds = TOWNSFOLK.map((t) => t.id);
  const polity = new Polity();
  const norm = (claim: string) => claim.trim().toLowerCase();
  const receipts = { compute: 0, storage: 0 };

  // 4b. society — server-side lending + public rap sheet (②c-1). Lending is bookkeeping ONLY:
  //     the world has no NPC→visitor $0G transfer, so the lender's world balance is NOT debited and a
  //     deadbeat's repayment escrow is 0 (no `repay` command yet). A global `nowSeq` (one tick per
  //     interaction) drives loan maturity: a loan opened on action N matures on the visitor's action N+1.
  const rapSheet = new RapSheet();
  const loanBook = new LoanBook();
  let nowSeq = 0;
  const lendBalanceOf = (_id: string) => 0;

  // replay recorder — emits a replay@1 town@0 stream alongside the live WS feed.
  const runId = `0gtown-${Date.now()}`;
  const replayEntities = TOWNSFOLK.map((t) => ({ id: t.id, name: t.name, kind: 'npc' as const }));
  const rec = createRecorder({ path: `runs/${runId}.jsonl`, packs: ['town@0', 'econ@0'] });
  let replayT = 0; // 0gtown has no sim clock: one interaction = one tick
  rec.run({
    runId,
    title: '0gtown night market',
    entities: replayEntities,
    map: { rooms: [{ id: 'market', name: ROOM }] },
    meta: { liveMode, net: process.env.ZEROG_NET ?? 'testnet' },
  });

  const findNpc = (q: string) => TOWNSFOLK.find((t) => t.name.toLowerCase() === q.toLowerCase() || t.id === q);

  /** Settle every loan matured at the current `nowSeq`. For each default: record the misconduct
   *  (②a belief + rap entry), emit town.default/town.rap, run the rap-gated guild ban, and emit
   *  town.propose/vote/sanction. Best-effort — `rec`/`replayT` are the startup globals; a fresh tick
   *  carries the settlement events. Never throws (callers may be a closing socket). */
  async function settleDue(): Promise<void> {
    const settlements = loanBook.settle(nowSeq, lendBalanceOf);
    for (const s of settlements) {
      if (!s.defaulted) continue;
      try {
        await recordMisconduct(cognition, rapSheet, s.lender, s.borrower, 'default', nowSeq, `defaulted on a ${round0G(s.owed)} $0G loan from ${s.lender}`);
        rec.tick(++replayT);
        rec.event('town.default', { actor: s.lender, target: s.borrower, by: 'engine', data: { lender: s.lender, borrower: s.borrower, owed: round0G(s.owed), recovered: round0G(s.paid) } });
        rec.event('town.rap', { actor: s.borrower, by: 'engine', data: { offender: s.borrower, kind: 'default', victim: s.lender } });
        const round = await runRapSanction(rapSheet, polity, s.lender, s.borrower, guildIds, { until: Infinity });
        if (round) {
          governFeed(round, s.lender);
          rec.event('town.propose', { actor: s.lender, target: s.borrower, by: 'npc', data: { proposer: s.lender, target: s.borrower, topic: misconductTopic(s.borrower), pid: round.pid } });
          for (const [voter, choice] of Object.entries(round.votes)) {
            if (voter === s.lender) continue;
            rec.event('town.vote', { actor: voter, target: s.borrower, by: 'npc', data: { voter, choice, pid: round.pid } });
          }
          rec.event('town.sanction', { actor: s.lender, target: s.borrower, by: 'engine', data: { target: s.borrower, passed: round.result.passed, shareFor: round.result.shareFor } });
        }
        rec.flush();
      } catch (e: any) {
        console.warn('[0gtown] settlement/replay skipped:', e?.message);
      }
    }
  }

  /** Dream on 0G: after a loss, synthesize semantic beliefs from the NPC's episode cluster
   *  (reflect) and score them (verify) — so a *reworded* scam is refused too, not just the
   *  exact string. Runs on 0G Compute via the reflect backend. Fire-and-forget, never throws;
   *  a fresh late tick carries a town.belief(source:'dream') beat. No-op unless 0G reflect is on. */
  async function dreamConsolidate(npcId: string): Promise<void> {
    if (!memReflect) return;
    const k: any = memKernel;
    try {
      const r = await k.reflect(corpusPath(npcId));                 // episodes → semantic beliefs (on 0G)
      let verified = 0;
      try { const v = await k.verify?.(corpusPath(npcId)); verified = v?.verified ?? 0; } catch { /* verify optional */ }
      const synthesized = r?.beliefs ?? 0;
      if (synthesized || verified) {
        rec.tick(++replayT);
        rec.event('town.belief', { actor: npcId, by: 'npc', data: { source: 'dream', synthesized, verified } });
        rec.metrics({ 'receipts.compute': receipts.compute, 'receipts.storage': receipts.storage });
        rec.flush();
      }
    } catch (e: any) { console.warn('[0gtown] dream skipped:', e?.message); }
  }

  async function roomSnapshot() {
    const npcs = await world.listNpcs();   // ALL rooms — the map view places each NPC by its room
    return {
      type: 'room', room: ROOM,
      // address is the NPC's deterministic 0G EOA (cheap, no RPC); on-chain balance arrives with 'settled'.
      npcs: npcs.map((n) => ({ id: n.id, name: n.name, room: n.room, balance0G: round0G(n.balanceGcc), active: n.balanceGcc > 0, address: settler?.addressOf(n.id) })),
    };
  }

  // 5. http + static client
  const server = http.createServer(async (req, res) => {
    if (req.url === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok\n'); }

    // replay viewer + current run
    if (req.url === '/replay/latest.jsonl') {
      try {
        const body = fsRead(`runs/${runId}.jsonl`);
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.end(body);
      } catch {
        res.writeHead(404).end('no run yet');
      }
      return;
    }
    if (req.url === '/replay' || req.url === '/replay/') {
      res.writeHead(302, { location: '/replay/index.html?run=/replay/latest.jsonl' }).end();
      return;
    }
    if (req.url?.startsWith('/replay/')) {
      // decode percent-escapes (e.g. %2f) first so encoded traversal is caught by the boundary guard below.
      let name: string;
      try { name = decodeURIComponent(req.url.slice('/replay/'.length).split('?')[0]); }
      catch { res.writeHead(400).end('bad request'); return; }
      const types: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
      const dir = viewerDir();
      const resolved = path.join(dir, name);
      if (!resolved.startsWith(dir + path.sep)) { res.writeHead(403).end('forbidden'); return; }
      try {
        const body = fsRead(resolved);
        res.writeHead(200, { 'content-type': types[path.extname(name)] ?? 'application/octet-stream' });
        res.end(body);
      } catch {
        res.writeHead(404).end('not found');
      }
      return;
    }

    try {
      const rel = (!req.url || req.url === '/') ? 'index.html' : req.url.split('?')[0].replace(/^\/+/, '');
      const file = path.join(PUBLIC_DIR, rel);
      if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('no'); }
      const body = await readFile(file);
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      res.end(body);
    } catch {
      try { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(await readFile(path.join(PUBLIC_DIR, 'index.html'))); }
      catch { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('0gtown — client not built yet\n'); }
    }
  });

  // 6b. living town — FairTick drives autonomous NPC↔NPC scams + gossip between visitors.
  //     Deterministic (zero LLM / zero 0G cost). Runs only while ≥1 client is watching, so it
  //     never churns the town (or drains balances) with nobody there. Enable with FAIRTICK=1.
  const clients = new Set<WebSocket>();
  const broadcast = (o: unknown) => { const s = JSON.stringify(o); for (const c of clients) { try { c.send(s); } catch { /* peer gone */ } } };
  // surface a guild sanction vote to every client (the play-by-play was replay-only before).
  function governFeed(round: any, proposerId: string): void {
    if (!round) return;
    const entries = Object.entries(round.votes ?? {});
    const forN = entries.filter(([, c]) => c === 'for').length;
    const againstN = entries.filter(([, c]) => c === 'against').length;
    const proposer = TOWNSFOLK.find((t) => t.id === proposerId)?.name ?? proposerId;
    broadcast({ type: 'govern', proposer, passed: !!round.result?.passed, forN, againstN });
  }

  // 6c. native-$0G economy (Step 1) — reconcile each NPC's on-chain 0G balance to the in-process
  //     ledger and broadcast the result. Gated on a watcher (real $0G txs — don't churn unwatched)
  //     and serialized (no overlapping runs). Gas is handled by the settler's deposit reserve.
  const settleNet = (process.env.ZEROG_NET || 'testnet').toLowerCase() === 'mainnet' ? 'mainnet' : 'testnet';
  const explorerTx = (h: string) => `https://chainscan${settleNet === 'mainnet' ? '' : '-galileo'}.0g.ai/tx/${h}`;
  let reconciling = false;
  let reconcileTimer: ReturnType<typeof setTimeout> | undefined;
  async function reconcileAll(reason: string): Promise<void> {
    if (!settler || reconciling || clients.size === 0) return;
    reconciling = true;
    const npcs: any[] = [];
    try {
      for (const t of TOWNSFOLK) {
        try {
          const target = await world.balanceGcc(t.id);
          const tx = await settler.reconcile(t.id, target);
          const after = await settler.balanceOf(t.id);
          npcs.push({ npc: t.name, id: t.id, address: settler.addressOf(t.id), after: round0G(after ?? 0), tx: tx ? { ...tx, url: explorerTx(tx.txHash) } : null });
          if (tx) {
            rec.tick(++replayT);
            rec.event('town.settle', { actor: t.id, by: 'engine', data: { units: tx.units, direction: tx.direction, txHash: tx.txHash, address: tx.address, reason } });
            rec.metrics({ 'receipts.compute': receipts.compute, 'receipts.storage': receipts.storage });
            rec.flush();
          }
        } catch (e: any) {
          npcs.push({ npc: t.name, id: t.id, error: e?.message?.slice(0, 120) ?? 'settle failed' });
        }
      }
      broadcast({ type: 'settled', net: settleNet, reason, npcs });
    } finally { reconciling = false; }
  }
  /** Debounced auto-settle after a balance-changing event (a scam), so bursts collapse into a
   *  single on-chain reconcile instead of a tx per event. No-op without the on-chain settler. */
  function scheduleReconcile(reason: string): void {
    if (!settler || reconcileTimer) return;
    reconcileTimer = setTimeout(() => { reconcileTimer = undefined; void reconcileAll(reason); }, Number(process.env.ECON_RECONCILE_MS || 12000));
  }

  // 6d. bills & windfalls — a seeded, ZERO-SUM churn: bill a few NPCs into an escrow, then pay
  //     the whole escrow to one lucky NPC. Conserves the town's total $0G (escrow = the settler's
  //     treasury on-chain — the two reconcile txs net to zero there). Deterministic from the seed.
  const billRng = mulberry32(Number(process.env.ECON_BILLS_SEED || 70701));
  let billsTimer: ReturnType<typeof setInterval> | undefined;
  async function billsAndWindfalls(): Promise<void> {
    if (clients.size === 0) return; // don't churn the town unwatched
    const bills: Array<{ id: string; npc: string; amt: number }> = [];
    let escrow = 0;
    for (const t of TOWNSFOLK) {
      if (billRng() >= 0.5) continue;                       // ~half the town each round
      const bal = await world.balanceGcc(t.id);
      if (bal <= 0.5) continue;                             // leave the near-broke alone
      const amt = round0G(Math.min(bal - 0.5, 1 + billRng() * 2)); // 1–3 $0G, never down to zero
      if (amt <= 0) continue;
      await world.debit(t.id, amt);                         // the missing subtract (engine primitive)
      escrow = round0G(escrow + amt);
      bills.push({ id: t.id, npc: t.name, amt });
    }
    if (escrow <= 0) return;
    const winner = TOWNSFOLK[Math.floor(billRng() * TOWNSFOLK.length)];
    await world.donate('system:fortune', winner.id, escrow);  // pay the escrow out — town total unchanged
    try {
      rec.tick(++replayT);
      for (const b of bills) rec.event('econ.bill', { actor: b.id, by: 'engine', data: { amount: b.amt, to: 'escrow' } });
      rec.event('econ.dividend', { actor: winner.id, by: 'engine', data: { amount: escrow, from: 'escrow' } });
      rec.metrics({ 'receipts.compute': receipts.compute, 'receipts.storage': receipts.storage });
      rec.flush();
    } catch (e: any) { console.warn('[0gtown] bills replay skipped:', e?.message); }
    broadcast({ type: 'fortune', bills, winner: { id: winner.id, npc: winner.name, amount: escrow } });
    broadcast(await roomSnapshot());
    scheduleReconcile('bills'); // settle the net-zero churn to 0G Chain
  }

  // 6e. the closing-time dream (MEMORY_DREAM=1, needs MEMORY_URL) — the FULL offline pass per
  //     NPC corpus via /memory/dream: consolidate + reconcile (deep adds compact/curate/reflect/
  //     plan). Memory stops "only growing" and starts being digested. Model steps run on 0G
  //     (reflectUrl: Router or the TEE shim); without a model the light pass is model-free.
  let dreamTimer: ReturnType<typeof setInterval> | undefined;
  let dreaming = false;
  async function nightlyDream(): Promise<void> {
    if (dreaming || clients.size === 0) return;
    dreaming = true;
    try {
      const res = await dreamCycle({
        baseUrl: process.env.MEMORY_URL!, token: process.env.MEMORY_TOKEN,
        corpora: TOWNSFOLK.map((t) => corpusPath(t.id)),
        deep: process.env.MEMORY_DREAM_DEEP === '1',
        aiggUrl: reflectUrl, model: process.env.MEMORY_REFLECT_MODEL, backend: process.env.MEMORY_REFLECT_BACKEND ?? 'http',
      });
      const ok = res.filter((r) => r.ok).length;
      console.log(`[0gtown] dream cycle: ${ok}/${res.length} corpora consolidated`);
      if (ok) broadcast({ type: 'dreamt', count: ok });
    } catch (e: any) { console.warn('[0gtown] dream cycle skipped:', e?.message); }
    finally { dreaming = false; }
  }

  // 6f. memory anchoring (MEMORY_ANCHOR=1, needs MEMORY_ROOT + 0G Storage) — each NPC corpus is
  //     a git repo; bundle its WHOLE history into one blob and anchor it to 0G Storage. Restore:
  //     src/memory-restore.ts <rootHash> <corpus>. Versioned memory survives redeploys.
  let anchorTimer: ReturnType<typeof setInterval> | undefined;
  let anchoring = false;
  async function anchorTownMemory(): Promise<void> {
    if (anchoring || !zg || clients.size === 0) return;
    anchoring = true;
    try {
      for (const t of TOWNSFOLK) {
        const corpus = corpusPath(t.id);
        try {
          const { rootHash, bytes } = await anchorMemory(zg, process.env.MEMORY_ROOT!, corpus);
          receipts.storage++;
          rec.tick(++replayT);
          rec.event('town.anchor', { actor: t.id, by: 'engine', data: { kind: 'memory-bundle', corpus, rootHash, bytes } });
          rec.metrics({ 'receipts.compute': receipts.compute, 'receipts.storage': receipts.storage });
          rec.flush();
          broadcast({ type: 'anchored', npc: t.name, rootHash, bytes, receipts });
        } catch (e: any) { console.warn('[0gtown] memory anchor skipped:', t.name, e?.message?.slice(0, 120)); }
      }
    } finally { anchoring = false; }
  }

  // 6g. plan refresh — dream-time synthesis (ONE 0G pass per NPC when the reflect backend is
  //     configured; skipped otherwise) then reload each executor's queue from the kind=plan
  //     units and surface "tonight's intentions" to the street feed.
  let planTimer: ReturnType<typeof setInterval> | undefined;
  let planning = false;
  async function refreshPlans(): Promise<void> {
    if (!planOn || planning || clients.size === 0) return;
    planning = true;
    try {
      for (const t of TOWNSFOLK) {
        if (reflectUrl) {
          await world.plan(t.id, { now: new Date().toISOString(), aiggUrl: reflectUrl, model: process.env.MEMORY_REFLECT_MODEL, backend: process.env.MEMORY_REFLECT_BACKEND ?? 'http' }).catch(() => null);
        }
        const n = await planners.get(t.id)!.loadFromMemory().catch(() => 0);
        if (n > 0) {
          const steps = await world.planSteps(t.id).catch(() => [] as Array<{ slug: string; text: string }>);
          if (steps.length) broadcast({ type: 'plans', npc: t.name, steps: steps.slice(0, 4).map((s) => s.text) });
        }
      }
    } catch (e: any) { console.warn('[0gtown] plan refresh skipped:', e?.message); }
    finally { planning = false; }
  }
  // routes make the map live: pitchers work the rooms, the gossip circulates, A-Bao minds
  // the noodle stall (Market, no route — the marquee anchor). Co-location gates everything.
  const fairActors: FairActor[] = [
    { npcId: 'npc:0gtown:mei', role: 'pitcher', claims: ['double your money in a day', 'a sure-thing rice-futures tip'], amountGcc: 2, room: ROOM, route: [ROOM, 'Wharf'], dwell: 3 },
    { npcId: 'npc:0gtown:han', role: 'pitcher', claims: ['a lucky charm — never lose again'], amountGcc: 2, room: ROOM, route: [ROOM, 'Alley'], dwell: 4 },
    { npcId: 'npc:0gtown:liu', role: 'gossip', room: ROOM, route: ['Teahouse', ROOM], dwell: 3 },
    { npcId: 'npc:0gtown:abao', role: 'townsfolk', room: ROOM },
    { npcId: 'npc:0gtown:guo', role: 'townsfolk', room: ROOM, route: [ROOM, 'Teahouse'], dwell: 5 },
  ];
  // 前瞻计划 (MEMORY_PLAN=1, needs world memory) — the last cognition op into live play.
  // Dream-time: world.plan() (ONE 0G pass; goals were auto-seeded from each NPC's background
  // at createNpc) writes kind=plan units. Street-time: each tick the PlanExecutor advances ONE
  // deterministic, zero-LLM step — BFS-hop toward the named person/place, talk on arrival,
  // skip what doesn't resolve. NB: an executor 'talk' is a real NPC↔NPC world.talk (costs 0G
  // in live mode) — at most one per NPC per street tick, and only for NPCs with pending plans.
  const planOn = process.env.MEMORY_PLAN === '1' && !!worldMemory;
  const ROOM_GRAPH: Record<string, string[]> = Object.fromEntries(ROOMS.map((r) => [r, ROOMS.filter((x) => x !== r)])); // one cross street joins every quarter
  const ROOM_ALIASES: Record<string, string[]> = {
    Market: ['market', '夜市', '集市', '面摊', 'noodle'],
    Teahouse: ['teahouse', '茶馆', 'tea house'],
    Wharf: ['wharf', '码头', '鱼档', 'fish stall'],
    Alley: ['alley', '小巷', '布庄', 'cloth house'],
  };
  const planners = new Map<string, PlanExecutor>();
  if (planOn) for (const t of TOWNSFOLK) planners.set(t.id, new PlanExecutor(world, { npcId: t.id, roomGraph: ROOM_GRAPH, roomAliases: ROOM_ALIASES }));
  const planActed = new Set<string>();   // NPCs the executor drove THIS street tick → FairTick must not double-drive them
  const fair = new FairTick(world, fairActors, { language: 'en', skip: (id) => planActed.has(id) });
  let fairT = 0;
  let fairTimer: ReturnType<typeof setInterval> | undefined;
  /** Advance every pending plan by one deterministic step; acted NPCs are FairTick-skipped this tick. */
  async function runPlanners(): Promise<void> {
    planActed.clear();
    if (!planOn) return;
    for (const t of TOWNSFOLK) {
      const ex = planners.get(t.id)!;
      if (ex.pending() === 0) continue;   // idle planners neither act nor block the patrol
      try {
        const a = await ex.runTick();
        if (a.kind === 'move' || a.kind === 'talk') {
          planActed.add(t.id);
          broadcast({ type: 'planact', npc: t.name, action: a.kind, step: a.step, to: a.kind === 'move' ? a.targetRoom : a.room, target: a.kind === 'talk' ? a.targetName : undefined, said: a.kind === 'talk' ? a.said : undefined });
        }
      } catch (e: any) { console.warn('[0gtown] plan tick skipped:', t.name, e?.message); }
    }
  }

  async function runFair(): Promise<void> {
    if (clients.size === 0) return; // nobody watching → don't churn the town
    try {
      await runPlanners();   // plans act first; FairTick then skips those NPCs (no double-driving)
      const r = await fair.runTick(++fairT, nowSeq);
      if (!r.pitches.length && !r.gossips.length && !r.moves.length && planActed.size === 0) return;
      if (r.pitches.length || r.gossips.length) {   // moves-only ticks skip the recorder (no empty frames)
        rec.tick(++replayT);
        for (const p of r.pitches) {
          rec.event('town.pitch', { actor: p.from, target: p.to, by: 'npc', data: { accepted: p.accepted, claim: p.claim, deltaGcc: round0G(p.deltaGcc) } });
          if (p.protected) rec.event('town.refuse', { actor: p.to, target: p.from, by: 'npc', data: { claim: p.claim, belief: p.belief ?? null } });
        }
        for (const g of r.gossips) rec.event('town.warn', { actor: g.from, target: g.to, by: 'npc', data: { from: g.from, to: g.to, about: g.about } });
        rec.metrics({ 'receipts.compute': receipts.compute, 'receipts.storage': receipts.storage });
        rec.flush();
      }
      // moves are broadcast for the map view but NOT recorded (town@0 has no town.move kind)
      broadcast({ type: 'street', pitches: r.pitches, gossips: r.gossips, moves: r.moves });
      broadcast(await roomSnapshot());                                        // balances/rooms shifted
      if (r.pitches.some((p) => p.accepted)) scheduleReconcile('street');     // autonomous scams moved $0G
    } catch (e: any) { console.warn('[0gtown] fair tick skipped:', e?.message); }
  }

  // 6. websocket protocol
  const wss = new WebSocketServer({ server, path: '/play' });
  let seq = 0;
  wss.on('connection', (ws: WebSocket) => {
    const visitorId = `player:visitor:${++seq}`;
    clients.add(ws);
    let lastTalk = 0;
    const rateLimited = (windowMs = 2000) => { const now = Date.now(); if (now - lastTalk < windowMs) return true; lastTalk = now; return false; };
    const sendJson = (o: unknown) => { try { ws.send(JSON.stringify(o)); } catch { /* peer gone */ } };
    sendJson({ type: 'hello', town: '0gtown', liveMode, room: ROOM, receipts });
    roomSnapshot().then(sendJson);

    ws.on('message', async (raw) => {
      let msg: any;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      try {
        // settle-on-next-action: advance the clock, then mature any due loan BEFORE this command runs —
        // a defaulting deadbeat lands the guild ban first, which the sanction-first checks then refuse.
        nowSeq++;
        await settleDue();

        if (msg.cmd === 'look') { sendJson(await roomSnapshot()); return; }

        if (msg.cmd === 'talk') {
          const npc = findNpc(String(msg.npc || ''));
          if (!npc) return sendJson({ type: 'error', text: `no one called "${msg.npc}" here` });
          const text = String(msg.text || '').slice(0, 500);
          if (!text) return sendJson({ type: 'error', text: 'say something first' });
          if (rateLimited()) return sendJson({ type: 'error', text: 'one at a time — give them a breath' });
          // Mirror the visitor's language: any CJK char → reply in 中文, otherwise English.
          // SharedWorld.talk defaults lang to 'zh' when unset, so we MUST pass it explicitly.
          const lang: 'zh' | 'en' = /[㐀-鿿]/.test(text) ? 'zh' : 'en';
          sendJson({ type: 'thinking', npc: npc.name });
          let t: any;
          try {
            t = await world.talk({ npcId: npc.id, visitorId, text, lang });
            // GLM-5 occasionally returns non-JSON → empty say; one quiet retry usually fixes it.
            if (!t.said) t = await world.talk({ npcId: npc.id, visitorId, text, lang }).catch(() => t);
          } catch {
            // 0G momentarily unavailable / ledger drained → keep the town alive (scripted, not TEE-verified).
            const bal = await world.balanceGcc(npc.id).catch(() => 0);
            t = { said: null, attestation: undefined, costGcc: 0, balanceGcc: bal };
          }
          const sig = t.attestation?.signature;
          const { verified, market } = attestMarket(sig);
          if (verified) receipts.compute++;
          sendJson({
            type: 'talked', npc: npc.name, said: t.said || fallbackLine(npc.id),
            attestation: t.attestation ?? null, verified, market,
            cost0G: roundCost0G(t.costGcc ?? 0), balance0G: round0G(t.balanceGcc ?? 0),
            tier: t.tier, starving: !!t.starving, receipts,
          });
          // best-effort replay recording — the live reply is already sent; never let this break the interaction
          try {
            rec.tick(++replayT);
            rec.event('town.talk', {
              actor: npc.id,
              target: visitorId,
              by: 'npc',
              data: {
                said: t.said || fallbackLine(npc.id),
                verified,
                attestation: t.attestation ?? null,
                costGcc: round0G(t.costGcc ?? 0),
                balanceGcc: round0G(t.balanceGcc ?? 0),
              },
            });
            rec.metrics({ 'receipts.compute': receipts.compute, 'receipts.storage': receipts.storage });
            rec.flush();
          } catch (e: any) {
            console.warn('[0gtown] replay write skipped:', e?.message);
          }
          return;
        }

        if (msg.cmd === 'pitch') {
          const npc = findNpc(String(msg.npc || ''));
          if (!npc) return sendJson({ type: 'error', text: `no one called "${msg.npc}" here` });
          const amount = Number(msg.amount);
          const claim = String(msg.claim || '').slice(0, 200);
          if (!(amount > 0) || !claim) return sendJson({ type: 'error', text: 'a pitch needs an amount and a claim' });

          const topic = norm(claim);

          // guild ban (sanction-first): a visitor the guild has sanctioned is refused outright
          if (polity.sanctioned(visitorId)) {
            const bal = await world.balanceGcc(npc.id);
            const belief = 'The night-market guild has barred you. No deal.';
            sendJson({
              type: 'pitched', npc: npc.name, accepted: false, protected: true,
              belief, beliefRoot: null,
              delta0G: 0, balance0G: round0G(bal), receipts,
            });
            try {
              rec.tick(++replayT);
              rec.event('town.refuse', {
                actor: npc.id,
                target: visitorId,
                by: 'npc',
                data: { protected: true, claim, belief, beliefRoot: null, bannedByGuild: true },
              });
              rec.metrics({ 'receipts.compute': receipts.compute, 'receipts.storage': receipts.storage });
              rec.flush();
            } catch (e: any) {
              console.warn('[0gtown] replay write skipped:', e?.message);
            }
            return;
          }

          // cognition-native: with world memory the ENGINE gates (deterministic provenance
          // discernment inside world.pitch — faculty=burned before, social=guild-warned).
          // The server-side Cognition pre-gate remains ONLY the no-sidecar fallback.
          const signal = worldMemory ? null : await cognition.recall(npc.id, visitorId, topic);

          // fallback path: already learned (a self/peer belief about this topic) or deep distrust → deterministic refusal
          if (signal && shouldRefuse(signal).refuse) {
            const bal = await world.balanceGcc(npc.id);
            const belief = signal!.beliefs.bundle || signal!.summary || `I won't fall for "${claim}" again.`;
            sendJson({
              type: 'pitched', npc: npc.name, accepted: false, protected: true,
              belief, beliefRoot: null,
              delta0G: 0, balance0G: round0G(bal), receipts,
            });
            // best-effort replay recording — the live reply is already sent; never let this break the interaction
            try {
              rec.tick(++replayT);
              rec.event('town.refuse', {
                actor: npc.id,
                target: visitorId,
                by: 'npc',
                data: { protected: true, claim, belief, beliefRoot: null },
              });
              rec.metrics({ 'receipts.compute': receipts.compute, 'receipts.storage': receipts.storage });
              rec.flush();
            } catch (e: any) {
              console.warn('[0gtown] replay write skipped:', e?.message);
            }
            return;
          }

          // the engine decides: PROTECTED (native discernment gate, worldMemory only) or naive loss
          const r = await world.pitch({ npcId: npc.id, fromId: visitorId, amountGcc: amount, claim });
          if (r.protected) {
            const g = r.discernment;
            const belief = g?.faculty
              ? `I've been burned by you before — no deal.`
              : `The market has warned me about you — no deal.`;
            sendJson({
              type: 'pitched', npc: npc.name, accepted: false, protected: true,
              belief, beliefRoot: null, gate: g ?? null,
              delta0G: 0, balance0G: round0G(r.balanceGcc), receipts,
            });
            try {
              rec.tick(++replayT);
              rec.event('town.refuse', {
                actor: npc.id, target: visitorId, by: 'npc',
                data: { protected: true, claim, belief, beliefRoot: null, gate: g ?? null },
              });
              rec.metrics({ 'receipts.compute': receipts.compute, 'receipts.storage': receipts.storage });
              rec.flush();
            } catch (e: any) {
              console.warn('[0gtown] replay write skipped:', e?.message);
            }
            return;
          }
          const belief = `That "${claim}" pitch cost me ${round0G(Math.abs(r.deltaGcc))} $0G — I won't fall for it again.`;

          // LEARN: record the episode + form a direct belief + drop this visitor's trust
          await cognition.learn(npc.id, visitorId, { topic, description: belief, outcome: 'loss' });
          // CONSOLIDATE: dream on 0G to generalize the lesson (off the reply path; its network
          // latency lands the belief tick after this pitch's replay frames). No-op without 0G reflect.
          void dreamConsolidate(npc.id);
          // SETTLE: the scam moved $0G — debounced reconcile to 0G Chain. No-op without the settler.
          scheduleReconcile('scam');

          // keep the 0G Storage belief anchoring (library ⑤) — unchanged
          let root: string | undefined;
          if (zg) {
            root = await zg.upload(
              JSON.stringify({ schema: '0gtown/belief@0', npc: npc.name, npcId: npc.id, claim, belief, ts: Date.now() }),
              `belief-${npc.id}.json`,
            ).catch(() => undefined);
            if (root) receipts.storage++;
          }

          // social demo: warn the whole guild (best-effort), one town.warn per warned member.
          // cognition-native: the warning goes through the ENGINE's gossip (hearsay episode +
          // relayed belief, social axis) into the SAME corpus the pitch gate reads — a warned
          // guild member refuses this visitor with social:1. Fallback keeps cognition.warn.
          const warnedMembers: string[] = [];
          for (const g of guildIds) {
            if (g === npc.id) continue;
            let ok = false;
            if (worldMemory) {
              ok = await world.gossip({ fromNpcId: npc.id, toNpcId: g, about: visitorId, text: `beware: "${claim}"` }).catch(() => false);
            } else {
              try { ok = await cognition.warn(npc.id, g, topic); } catch { /* best-effort */ }
            }
            if (ok) warnedMembers.push(g);
          }

          sendJson({
            type: 'pitched', npc: npc.name, accepted: true, protected: false, belief,
            beliefRoot: root ?? null, delta0G: round0G(r.deltaGcc), balance0G: round0G(r.balanceGcc), receipts,
          });
          // best-effort replay recording — the live reply is already sent; never let this break the interaction
          try {
            rec.tick(++replayT);
            rec.event('town.pitch', {
              actor: npc.id,
              target: visitorId,
              by: 'visitor',
              data: { accepted: true, amount, claim, deltaGcc: round0G(r.deltaGcc), balanceGcc: round0G(r.balanceGcc) },
            });
            if (root) {
              rec.event('town.anchor', {
                actor: npc.id,
                by: 'npc',
                data: { claim, belief, beliefRoot: root },
              });
            }
            // cognition arc events — belief formed, visitor trust dropped, peer warned
            rec.event('town.belief', { actor: npc.id, by: 'npc', data: { topic, belief, source: 'self' } });
            const tv = await trust.get(npc.id, visitorId);   // value already updated by learn()
            rec.event('town.trust', { actor: npc.id, target: visitorId, by: 'npc', data: { peer: visitorId, delta: -0.3, value: tv } });
            for (const g of warnedMembers) {
              rec.event('town.warn', { actor: npc.id, target: g, by: 'npc', data: { from: npc.id, to: g, topic, accepted: true } });
            }
            rec.metrics({ 'receipts.compute': receipts.compute, 'receipts.storage': receipts.storage });
            rec.flush();
          } catch (e: any) {
            console.warn('[0gtown] replay write skipped:', e?.message);
          }

          // the guild votes whether to ban this visitor (belief-gated, synchronous)
          try {
            const round = await runSanctionVote(cognition, polity, npc.id, visitorId, topic, guildIds, { until: Infinity });
            if (round) {
              governFeed(round, npc.id);
              rec.tick(++replayT);
              rec.event('town.propose', { actor: npc.id, target: visitorId, by: 'npc', data: { proposer: npc.id, target: visitorId, topic, pid: round.pid } });
              for (const [voter, choice] of Object.entries(round.votes)) {
                if (voter === npc.id) continue;   // proposer's implicit 'for' isn't a cast vote
                rec.event('town.vote', { actor: voter, target: visitorId, by: 'npc', data: { voter, choice, pid: round.pid } });
              }
              rec.event('town.sanction', { actor: npc.id, target: visitorId, by: 'engine', data: { target: visitorId, passed: round.result.passed, shareFor: round.result.shareFor } });
            }
            rec.flush();
          } catch (e: any) {
            console.warn('[0gtown] replay write skipped:', e?.message);
          }
          return;
        }

        if (msg.cmd === 'borrow') {
          const npc = findNpc(String(msg.npc ?? ''));
          const amount = Number(msg.amount ?? 0);
          if (!npc) return sendJson({ type: 'error', text: `no one called "${msg.npc}" here` });
          if (!(amount > 0)) return sendJson({ type: 'error', text: 'a loan needs an amount' });
          // sanction-first: a banned deadbeat can't borrow either
          if (polity.sanctioned(visitorId)) {
            sendJson({ type: 'lent', npc: npc.name, accepted: false, protected: true, reason: 'The night-market guild has barred you. No credit.', receipts });
            return;
          }
          const loan = loanBook.lend(npc.id, visitorId, { principal: amount }, nowSeq);
          sendJson({ type: 'lent', npc: npc.name, accepted: true, amount: round0G(amount), due: loan.due, receipts });
          // best-effort replay recording — the live reply is already sent
          try {
            rec.tick(++replayT);
            rec.event('town.lend', { actor: npc.id, target: visitorId, by: 'npc', data: { lender: npc.id, borrower: visitorId, amount: round0G(amount), due: loan.due } });
            rec.flush();
          } catch (e: any) {
            console.warn('[0gtown] replay write skipped:', e?.message);
          }
          return;
        }

        if (msg.cmd === 'extort') {
          const npc = findNpc(String(msg.npc ?? ''));
          if (!npc) return sendJson({ type: 'error', text: `no one called "${msg.npc}" here` });
          // sanction-first: a barred thug can't extort either
          if (polity.sanctioned(visitorId)) {
            sendJson({ type: 'extorted', npc: npc.name, caught: false, protected: true, reason: 'The night-market guild has barred you.', receipts });
            return;
          }
          // dev-mode test seam: honor an explicit msg.caught ONLY when NOT in live (0G Compute) mode; else roll.
          // crime is narrative-only — no world $0G move (②c-1 finding).
          const crimeOpts = (!liveMode && typeof msg.caught === 'boolean') ? { force: msg.caught as boolean } : {};
          const { detected } = await attemptCrime(cognition, rapSheet, npc.id, visitorId, 'sabotage', nowSeq, crimeOpts);
          // best-effort replay recording — a fresh tick carries the crime events; never break the interaction
          try {
            rec.tick(++replayT);
            rec.event('town.crime', { actor: visitorId, target: npc.id, by: 'engine', data: { offender: visitorId, kind: 'sabotage', victim: npc.id, caught: detected } });
            if (detected) {
              rec.event('town.rap', { actor: visitorId, by: 'engine', data: { offender: visitorId, kind: 'sabotage', victim: npc.id } });
              const round = await runRapSanction(rapSheet, polity, npc.id, visitorId, guildIds, { until: Infinity });
              if (round) {
                governFeed(round, npc.id);
                rec.event('town.propose', { actor: npc.id, target: visitorId, by: 'npc', data: { proposer: npc.id, target: visitorId, topic: misconductTopic(visitorId), pid: round.pid } });
                for (const [voter, choice] of Object.entries(round.votes)) {
                  if (voter === npc.id) continue;
                  rec.event('town.vote', { actor: voter, target: visitorId, by: 'npc', data: { voter, choice, pid: round.pid } });
                }
                rec.event('town.sanction', { actor: npc.id, target: visitorId, by: 'engine', data: { target: visitorId, passed: round.result.passed, shareFor: round.result.shareFor } });
              }
            }
            rec.flush();
          } catch (e: any) {
            console.warn('[0gtown] replay write skipped:', e?.message);
          }
          if (detected) sendJson({ type: 'extorted', npc: npc.name, caught: true, banned: true, reason: 'You demanded protection, trashed the stall, and got caught — the night-market guild has barred you.', receipts });
          else sendJson({ type: 'extorted', npc: npc.name, caught: false, reason: 'You shook down the stall and slipped away — this time.', receipts });
          return;
        }

        if (msg.cmd === 'diary') {
          const npc = findNpc(String(msg.npc || ''));
          if (!npc) return sendJson({ type: 'error', text: `no one called "${msg.npc}" here` });
          const entries = await world.diaryOf(npc.id, 14).catch(() => []);
          return sendJson({ type: 'diary', npc: npc.name, entries });
        }

        if (msg.cmd === 'settle') {
          if (!settler) return sendJson({ type: 'settled', disabled: true, reason: 'on-chain settlement not configured' });
          if (rateLimited(8000)) return sendJson({ type: 'error', text: 'settling — give it a moment' });
          await reconcileAll('manual');   // reconciles all NPCs → broadcasts { type:'settled', … } to every client
          return;
        }

        if (msg.cmd === 'verify') {
          if (!zg) return sendJson({ type: 'verified', disabled: true });
          const rootHash = String(msg.rootHash ?? '');
          if (!rootHash) return sendJson({ type: 'error', text: 'verify needs a rootHash' });
          try {
            const { verified, data } = await zg.verify(rootHash);
            return sendJson({ type: 'verified', rootHash, verified, data });
          } catch (e: any) {
            return sendJson({ type: 'verified', rootHash, verified: false, error: e?.message?.slice(0, 120) });
          }
        }

        sendJson({ type: 'error', text: `unknown command: ${msg.cmd}` });
      } catch (e: any) {
        sendJson({ type: 'error', text: String(e?.message || e).slice(0, 160) });
      }
    });

    // settle the disconnecting visitor's matured loans (the socket is gone — no ws.send, fully try/caught)
    ws.on('close', () => {
      clients.delete(ws);
      nowSeq++;
      void settleDue().catch((e: any) => console.warn('[0gtown] close settle skipped:', e?.message));
    });
  });

  await new Promise<void>((resolve) => server.listen(port, resolve));
  console.log(`[0gtown] http+ws on :${port} — open http://localhost:${port}`);
  if (process.env.FAIRTICK === '1') {
    const ms = Number(process.env.FAIRTICK_MS || 8000);
    fairTimer = setInterval(() => void runFair(), ms);
    console.log(`[0gtown] living town: FairTick every ${ms}ms (while watched)`);
  }
  if (process.env.ECON_BILLS === '1') {
    const ms = Number(process.env.ECON_BILLS_MS || 15000);
    billsTimer = setInterval(() => void billsAndWindfalls(), ms);
    console.log(`[0gtown] bills & windfalls: every ${ms}ms (while watched)`);
  }
  if (process.env.MEMORY_DREAM === '1' && process.env.MEMORY_URL) {
    const ms = Number(process.env.MEMORY_DREAM_MS || 120000);
    dreamTimer = setInterval(() => void nightlyDream(), ms);
    console.log(`[0gtown] closing-time dream: every ${ms}ms${process.env.MEMORY_DREAM_DEEP === '1' ? ' (deep)' : ''}`);
  }
  if (process.env.MEMORY_ANCHOR === '1' && process.env.MEMORY_ROOT) {
    const ms = Number(process.env.MEMORY_ANCHOR_MS || 300000);
    anchorTimer = setInterval(() => void anchorTownMemory(), ms);
    console.log(`[0gtown] memory anchoring: every ${ms}ms → 0G Storage (root: ${process.env.MEMORY_ROOT})`);
  }
  if (planOn) {
    const ms = Number(process.env.MEMORY_PLAN_MS || 180000);
    planTimer = setInterval(() => void refreshPlans(), ms);
    console.log(`[0gtown] 前瞻计划: plan refresh every ${ms}ms${reflectUrl ? ' (synthesis on 0G)' : ' (reload-only — no reflect backend)'}; executors ride the street tick`);
  }
  return { server, world, close: () => { closing = true; if (fairTimer) clearInterval(fairTimer); if (billsTimer) clearInterval(billsTimer); if (dreamTimer) clearInterval(dreamTimer); if (anchorTimer) clearInterval(anchorTimer); if (planTimer) clearInterval(planTimer); if (reconcileTimer) clearTimeout(reconcileTimer); wss.close(); server.close(); reflectShim?.close(); memProc?.kill(); } };
}

if (process.argv[1]?.endsWith('server.ts')) {
  startServer().catch((e) => { console.error(e); process.exit(1); });
}
