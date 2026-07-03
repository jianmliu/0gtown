# 0gtown

**A little town where the residents are AI agents that think on [0G Compute](https://0g.ai) — inside a real TEE — and learn from how you treat them.** Built on 0G for [The Zero Cup](https://0g.ai/arena/zero-cup).

![0gtown](docs/screenshot.png)

Walk into the market and talk to the townsfolk. Two things that are usually just *claims* are, here, **verifiable**:

- **Every reply is a real 0G Compute call.** An NPC's words come from `zai-org/GLM-5-FP8` running in a TEE; the response carries a `0g-teeml:verified:<chatID>` attestation that the UI shows as a badge. Not "trust me, it's AI" — *verified by the enclave*.
- **They actually learn.** Pitch a townsperson a scam (*"give me your money and I'll double it"*) and they'll naively fall for it and lose real **$0G**. Their lesson is written to **0G Storage** (you get the rootHash). Pitch the same scam again — and they refuse, citing what they learned.

NPCs reply in **your** language (English → English, 中文 → 中文).

## The marquee loop (≈ 60 seconds)

1. Land in the market — meet **A-Bao** (a trusting noodle-stall owner) and **Keeper Liu** (a shrewd teahouse keeper). Each holds `10 $0G`.
2. Say hello → the reply comes back with a green **`0G Compute · TEE-verified · GLM-5-FP8`** badge.
3. Click **“Try a scam 🎣”** → A-Bao believes you and **pays 3 $0G** (balance → `7 $0G`).
4. That loss becomes a belief, **anchored to 0G Storage** — you get a `rootHash` chip you can copy.
5. Pitch the **same** scam again → A-Bao **refuses**, quoting the lesson recalled from 0G Storage.
6. The corner **receipts** panel counts every verified thought and every anchored memory.

## Built on 0G

| Pillar | What it does here | Evidence |
|--------|-------------------|----------|
| **0G Compute (TEE)** | Every NPC thought is a TeeML inference on mainnet provider `0xd9966e…471C`, model `zai-org/GLM-5-FP8`. The broker cryptographically verifies the TEE signature → `0g-teeml:verified:<chatID>`. | green badge per reply; `verified: true` in the `talked` event |
| **0G Storage** | Each learned belief is uploaded as a content-addressed blob; the rootHash is the tamper-evident memory anchor. | `beliefRoot` (e.g. `0xf3742cb3…`) on the `pitched` event |
| **0G Chain** *(later round)* | The $0G economy on-chain (the engine already has a per-wei-deterministic `PumpWorld`). Today the town ledger is in-process. | — |

The hard 0G integration was inherited and **re-verified live on mainnet** — see [`src/zerog-provider.ts`](src/zerog-provider.ts) (Compute) and [`src/zerog-storage.ts`](src/zerog-storage.ts) (Storage).

## Run it locally

Requires **Node 20** and a 0G wallet with a little testnet/mainnet $0G.

```bash
git clone --recurse-submodules https://github.com/jianmliu/0gtown.git
cd 0gtown
corepack enable
pnpm install

# fallback brain (no 0G, no key) — the town works, replies are scripted:
pnpm 0gtown
#  → open http://localhost:8137

# live 0G (real TEE replies + Storage anchoring):
echo "ZEROG_WALLET_PK=0x…" >  .env      # a wallet with a few $0G — never commit this
echo "ZEROG_NET=mainnet"   >> .env      # mainnet has the TeeML services
set -a; . ./.env; set +a
ZEROGTOWN_STORAGE=1 pnpm 0gtown
```

Smoke checks: `pnpm spike` (server-side learn loop), `tsx src/live-check.ts` (full live loop), `tsx src/lang-check.ts` (language mirroring).

## Environment

| Var | Purpose |
|-----|---------|
| `ZEROG_WALLET_PK` (or `PRIVATE_KEY`) | Wallet that owns the 0G Compute ledger + pays Storage txs. Env/`.env` only. |
| `ZEROG_NET` | `mainnet` (TeeML services, real TEE badges) or `testnet`. Default `testnet`. |
| `ZEROGTOWN_STORAGE` | `1` to anchor beliefs to 0G Storage. |
| `ZEROG_SKIP_DEPOSIT` | `1` to reuse an already-funded ledger (no deposit on boot). |
| `ECON_ONCHAIN` | `1` to settle each NPC's $0G on **0G EVM** (native coin). Needs `NPC_MNEMONIC` + treasury `ZEROG_WALLET_PK`. `settle` and post-scam auto-reconcile then move real $0G; the UI shows each NPC's 0G EOA + on-chain balance. Off → in-process only. |
| `NPC_MNEMONIC` | BIP-44 mnemonic that derives each NPC's 0G EOA (service-side only, never the browser). |
| `ECON_WEI_PER_UNIT` / `ECON_RECONCILE_MS` | wei per 1 $0G unit (default `0.01`), and the debounce before a balance-changing event auto-settles on-chain (default `12000`). |
| `ECON_BILLS` | `1` enables **bills & windfalls** — a seeded, zero-sum churn that bills a few NPCs into an escrow and pays it to one lucky NPC (town $0G total conserved). Tunables: `ECON_BILLS_MS` (default `15000`), `ECON_BILLS_SEED`. |
| `ZEROG_DEPOSIT` | $0G deposited into the compute ledger on boot (default `0.05`). |
| `MEMORY_EMBED` | `1` → the server **runs the memory sidecar itself**: spawns + supervises `aigg-memory serve` (127.0.0.1, crash-respawn, killed on close) and sets `MEMORY_URL` — real cognition with one command / one container (the Docker image bakes the CLI in at `/opt/aigg-memory`). Locally needs `pip install` of [`aigg-memory`](https://github.com/jianmliu/aigg-memory). |
| `MEMORY_URL` | Point at an **externally-run** `aigg-memory` sidecar instead (takes precedence over `MEMORY_EMBED`). With a sidecar (either way), the visitor learn-gate runs on the ENGINE's native cognition (`SharedWorld.pitch` provenance discernment, faculty/social axes; warnings via engine gossip) — one brain with FairTick. Neither set → deterministic in-process fallback (`FakeKernel`). |
| `MEMORY_TOKEN` | Bearer token for the `aigg-memory` sidecar, if it requires auth. |
| `MEMORY_REFLECT_URL` | Reflect/dream backend for **belief synthesis on 0G Compute** (the 0G Router `/v1`, OpenAI-compatible — *not* Ollama). Set it and a scam generalizes: NPCs refuse a *reworded* pitch, not just the exact string. Unset → retrieval-only. See [`docs/PHASE-1-COGNITION.md`](docs/PHASE-1-COGNITION.md). |
| `MEMORY_REFLECT_MODEL` / `MEMORY_REFLECT_BACKEND` | 0G-served model (e.g. `zai-org/GLM-5-FP8`) and backend (`http`) for the reflect call. |
| `MEMORY_REFLECT_SHIM` | `1` (with live 0G) starts a local OpenAI-compatible shim over the **same TEE broker as `talk`**, so belief synthesis is **enclave-verified too** — not just 0G Router inference. Overrides `MEMORY_REFLECT_URL`. Optional `MEMORY_REFLECT_SHIM_PORT`/`_TOKEN`. |
| `MEMORY_DREAM` | `1` runs the **closing-time dream** on an interval (`MEMORY_DREAM_MS`, default 2 min): the sidecar's full offline pass per NPC corpus — consolidate + reconcile (+`MEMORY_DREAM_DEEP=1`: compact/curate/reflect/plan on 0G). Memory gets *digested*, not just accumulated. |
| `MEMORY_ANCHOR` | `1` anchors each NPC's **versioned memory** (the corpus is a git repo; its whole history bundles into one blob) to **0G Storage** on an interval (`MEMORY_ANCHOR_MS`, default 5 min). Needs the `aigg-memory` CLI + `MEMORY_ROOT` (the sidecar's `--root`). Restore: `pnpm exec tsx src/memory-restore.ts <rootHash> <corpus>`. |
| `MEMORY_PLAN` | `1` turns on **前瞻计划**: NPCs synthesize intentions from goals+beliefs (one 0G pass each, `MEMORY_PLAN_MS`) and a `PlanExecutor` **walks them there** on the street tick — BFS-hop toward the named person/place, a chat on arrival. Needs `MEMORY_URL` + `FAIRTICK=1`; synthesis needs the 0G reflect backend (without it, plans already in memory still execute). |
| `PORT` | http + ws port (default `8137`; a PaaS provides `$PORT`). |

## How it works

```
browser client  ──ws /play──▶  slim server (src/server.ts)
 (public/index.html)            ├─ @aigg/gamekit  SharedWorld.talk/pitch  ← engine submodule
                                ├─ ZeroGBrokerProvider  → 0G Compute (TeeML)     ← every NPC thought
                                └─ ZeroGStorageClient   → 0G Storage             ← every learned belief
```

- The reusable agent **engine** lives in its own repo, [`aigg-agent-kit`](https://github.com/jianmliu/aigg-agent-kit), pulled in as the `kit/` git submodule. 0gtown owns only the thin server + client + 0G glue.
- Injecting `ZeroGBrokerProvider` as the engine's inference provider is all it takes for `SharedWorld.talk()` to think on 0G Compute and forward the TEE attestation.
- The **learn-gate** is server-side and deterministic: a pitch that burns an NPC is recorded + anchored to 0G Storage, and the same pitch is refused forever after — reliable for a public, community-voted demo.

## Honest notes

- **Economy is in-process today.** Balances are real $0G *semantics* but tracked off-chain; putting per-NPC $0G on 0G Chain is the next-round upgrade (the engine already settles per-wei-deterministically).
- **With `MEMORY_URL` set, the learn-gate IS the engine's own cognition**: `SharedWorld.pitch`'s deterministic provenance discernment — a loss auto-writes a *faculty* belief (burned before), a guild warning arrives as a *social* belief via the engine's gossip, and the refusal badge tells you which. Wariness is per-counterpart, so a reworded scam from the same visitor is refused while a fresh visitor still lands the marquee. Without a memory sidecar, a deterministic server-side learn-gate keeps the demo honest.
- **Fallback is honest.** With no key/funds the town runs on a scripted brain and the badge clearly says “local brain · not TEE-verified.” We never fake an attestation.
- **Public deploy:** every visitor message spends a little ledger $0G — use a dedicated low-balance wallet, and keep the ledger funded during voting.

## Credits

Engine: [`aigg-agent-kit`](https://github.com/jianmliu/aigg-agent-kit) (`@onchainpal/{gamekit,npc-agent,onchain}`). Built on [0G](https://0g.ai) for [The Zero Cup](https://0g.ai/arena/zero-cup).
