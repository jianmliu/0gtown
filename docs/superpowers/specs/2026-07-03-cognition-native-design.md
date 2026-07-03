# Design: cognition-native — the visitor learn-gate becomes the engine's own cognition

**Date:** 2026-07-03
**Status:** Approved design, ready for implementation
**Driver project:** aigg-0gtown
**Home:** `src/server.ts` (0gtown) + one tiny seam in `kit/packages/gamekit/src/shared-world.ts`
**Branch:** `cognition-native` (kit seam lands first in `aigg-agent-kit`, then the 0gtown wiring)

---

## 1. Background & motivation

The README's honest note has always said it:

> **The learn-gate is server-side**, not the engine's full episodic→semantic cognition
> (which needs a memory service). The learning is real and anchored to 0G Storage; the
> deeper cognition loop is a later-round upgrade.

This spec **is** that later-round upgrade. The engine already ships the deeper loop —
`SharedWorld.pitch` (kit `shared-world.ts:724-818`) carries a **deterministic, zero-LLM
discernment gate** over typed memory with two provenance axes:

- **faculty** (E1): a scam loss auto-writes a belief `asserted_by:'self'`, `derived_from`
  the loss episode — the NPC *learned it itself*;
- **social** (E2): `SharedWorld.gossip` writes a hearsay episode + a relayed belief
  `asserted_by` the warner into the *listener's* corpus — the NPC *was warned*.

At decision time `memory.discernment(topic, {mode:'provenance', minConfidence:θ})` reads
both axes back — relevant AND confident → refuse, deterministically. 0gtown's current
visitor path bypasses all of this with a parallel server-side system (`Cognition.recall`
→ `shouldRefuse` → `cognition.learn` + a manual `cognition.warn` loop), keyed by
**claim string**. Two brains, and the shallower one runs the marquee.

### What the native gate buys the demo (not just cleanliness)

1. **Reworded scams refused out of the box, zero LLM.** The engine gate is keyed by
   **counterpart** (`fromId`), not the claim string. Today a reworded pitch needs
   Phase-1's reflect-on-0G to be refused; natively, "I don't trust *you*" covers any
   wording the same visitor tries. (Reflect still deepens this — see §6.)
2. **A richer refusal badge.** The gate returns `{q, faculty, social, confidence}` —
   the UI can say *"burned before"* (faculty) vs *"the market warned me"* (social)
   instead of one canned line.
3. **One brain.** FairTick street learning (`fairtown` namespace) and visitor learning
   land in the SAME corpus — a mark scammed by Mei gossips about Mei, a visitor who
   scams A-Bao gets gossiped about to the whole guild, all through one engine primitive.
4. **The README note gets deleted.** Learning *is* the engine's episodic→semantic
   cognition, with the same 0G Storage anchoring and TEE-verified reflect on top.

---

## 2. The load-bearing finding: generic gate topics would kill the marquee

Verified against `aigg-memory/src/aigg_memory/agent.py` (`_about`, provenance mode):
a belief matches a topic when **its evidence episode's** haystack (slug + description +
match terms) contains the topic. The engine's loss episode carries
`match: [fromId, npcId, 'pitch', 'deal', 'trap']`, and `SharedWorld.pitch` scans topics
`[fromId, 'pitch', 'deal']`.

Consequence: after **any** NPC's **first** scam loss (by anyone — a FairTick pitcher or
a visitor), the generic `'pitch'` topic matches that belief for **every future pitcher**,
including a **fresh visitor** — step 3 of the marquee ("A-Bao believes you and pays")
would never land again. The town would wise up to *pitching in general*, which is a fine
policy for a game world but fatal for a public, community-voted 60-second demo.

### The seam (kit, ~5 lines, default = today's behaviour)

```ts
// SharedWorldOptions — mirrors the personaResolver precedent: incremental, default unchanged
/** Topics the pitch discernment gate scans, most-specific first. Default
 *  (f) => [f, 'pitch', 'deal'] — counterpart, then generic offer-wariness.
 *  A world that wants per-counterpart wariness ONLY (e.g. a public demo whose
 *  marquee needs fresh visitors to land) passes (f) => [f]. */
pitchGateTopics?: (fromId: string) => string[];
```

`pitch()` uses `this.pitchGateTopics(input.fromId)` in place of the literal array.
0gtown passes `(f) => [f]`: wariness is **per-counterpart** —

- fresh visitor → no belief cites them → the marquee scam lands ✓
- same visitor, same or **reworded** claim → faculty belief on `fromId` → refused ✓
- guild member warned via gossip about `fromId` → social belief → refused ✓
- FairTick street dynamics become per-pitcher too (a mark burned by Mei still trusts
  Han until burned/warned) — *more* naturalistic churn, and gossip still diffuses.

---

## 3. Architecture (after)

```
visitor pitch ──▶ server.ts
                   ├─ MEMORY_URL set(native path):
                   │    world.pitch({npcId, fromId: visitorId, amountGcc, claim})
                   │      ├─ PROTECTED(gate q>0)→ refuse: badge from {faculty|social},
                   │      │    avoidance episode auto-remembered by the engine
                   │      └─ NAIVE → real $0G loss (engine ledger)
                   │           + faculty belief auto-written (engine, deterministic)
                   │           + dream/reflect on 0G if memoryModel (engine, TEE-verified via shim)
                   │    then server-side: 0G Storage anchor · replay events ·
                   │    world.gossip(victim → each guild member, about=visitorId)  ← replaces cognition.warn
                   │    cognition.learn(...) kept as a ONE-LINE dual-write        ← governance signal only (§5)
                   └─ no MEMORY_URL(fallback path): UNCHANGED —
                        Cognition/FakeKernel learn-gate exactly as today
```

- **STF/engine untouched** beyond the one `pitchGateTopics` option.
- The two namespaces (`fairtown` world memory vs the Cognition kernel corpus) collapse
  into one on the native path; the Cognition kernel stays only as the governance
  signal source (transitional, §5) and the no-sidecar fallback.

---

## 4. Wire-level changes (`src/server.ts`)

In the `pitch` command handler, when `worldMemory` is set:

1. **Delete the pre-gate** (`cognition.recall` → `shouldRefuse`) — `world.pitch` gates.
2. Refusal reply (`r.protected`): keep the `pitched` frame shape;
   `belief` = engine-composed line from the gate:
   `faculty ? "I've been burned by you before — no deal." : "The market has warned me about you — no deal."`
   plus `gate: r.discernment` (new optional field the UI may surface as the badge).
3. Naive reply: unchanged shape; `belief` = same deterministic sentence as today
   (or `r.belief` when reflect produced one). 0G Storage anchoring, replay recording
   (`town.pitch`/`town.anchor`/`town.belief`/`town.trust`), and the sanction vote
   are **unchanged**.
4. **Warning diffusion**: replace the `cognition.warn` loop with
   `world.gossip({fromNpcId: npc.id, toNpcId: g, about: visitorId, text: claim})`
   per guild member — the engine writes the hearsay + relayed belief (social axis)
   into each listener's corpus; `town.warn` replay events unchanged.
5. **Sanction-first checks, borrow, extort, settle, verify: untouched.**

Boot wiring: pass `pitchGateTopics: (f) => [f]` to the `SharedWorld` constructor.

---

## 5. What stays on `Cognition` (transitional, explicit)

`cognition.learn(npc, visitor, {topic, description, outcome:'loss'})` remains as a
**single dual-write line** on the naive path — it is what feeds `TrustLedger` (the
trust delta the sanction vote and replay `town.trust` read) and the misconduct/rap
machinery. Unifying the *vote gate* onto world-memory discernment is a follow-up
(`cognition-native-2`), not this slice: governance behaviour must not change while the
refusal gate swaps underneath it.

The FakeKernel fallback path (no `MEMORY_URL` — e.g. a bare Render deploy) is
**byte-for-byte today's behaviour**: deterministic learn-gate, honest badge, no sidecar.

---

## 6. Reflect / 0G story (unchanged, now feeding the live gate)

`MEMORY_REFLECT_SHIM=1` already runs belief synthesis through the same TEE broker as
`talk`. On the native path the engine itself triggers `dream()` after a rich-tier loss
(`SharedWorld.pitch` → `this.memoryModel`), so the TEE-verified synthesis now writes
into the **same corpus the live gate reads** — generalization strengthens the actual
refusal path rather than a parallel one. `receipts.compute`/`town.belief(source:'dream')`
beats unchanged.

---

## 7. Tests

| Check | How |
|---|---|
| kit: `pitchGateTopics` default unchanged | gamekit smoke: default scan still `[fromId,'pitch','deal']`; custom `(f)=>[f]` narrows (fresh counterpart not pre-empted by a prior loss to someone else) |
| 0gtown fallback path unchanged | `pnpm spike` (no MEMORY_URL) — green, byte-identical behaviour |
| native marquee, live | run `aigg_memory serve` locally; drive ws: scam → loses $0G; same visitor re-pitch (reworded!) → refused with `faculty:1`; second visitor's first scam → **lands** (marquee preserved); guild member pitched by the same visitor → refused with `social:1` (gossip diffusion) |
| typecheck | `pnpm typecheck` |

---

## 8. Non-goals (this slice)

- Vote/trust/rap/loan unification onto world memory (follow-up `cognition-native-2`).
- Removing `@aigg/cognition` from 0gtown (governance still uses it — and it now also
  ships Polity/RapSheet/LoanBook consumed elsewhere).
- Any engine behaviour change for worlds that don't pass `pitchGateTopics`.
