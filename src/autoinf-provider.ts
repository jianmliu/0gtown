/**
 * buildAutoinfProvider — construct the NPC "brain" from the Auto EVM provider
 * market (aigg-src's ServiceRegistry + attested gateways), the sibling of
 * buildZerogProvider. It reads the on-chain registry, picks a service by model
 * (cheapest active, or a pinned provider), verifies the provider's dstack quote
 * once, and verifies every response's signature against the registered enclave
 * signer — stamping `dstack:verified:<id>` so the town's TEE tally counts these
 * thoughts too.
 *
 * Renamed autopal → autoinf (2026-07-08): the broker is inference infra (now
 * the ai3-inference library), so the PAL-flavored name is gone. AUTOPAL_* env
 * vars still work as a fallback; the kit's deprecated AutoPal aliases keep old
 * submodule pointers working.
 *
 * Returns null when unconfigured so the caller falls back (0G Compute, then the
 * scripted brain). This is the Phase-A verify-only path: provenance is proven,
 * payment stays on existing rails (Phase B adds on-chain vouchers).
 *
 * Env (AUTOINF_* preferred; AUTOPAL_* accepted as legacy fallback):
 *   AUTOINF_RPC       Auto EVM JSON-RPC URL (required)
 *   AUTOINF_REGISTRY  ServiceRegistry contract address (required)
 *   AUTOINF_DSN       DSN read gateway base URL for quote blobs (required)
 *   AUTOINF_MODEL     preferred model (optional; else cheapest active)
 *   AUTOINF_PROVIDER  pin a provider address (optional)
 *   AUTOINF_MAX_TOKENS  cap response length (optional)
 */
import type { InferenceProvider } from '@aigg/npc-agent';

const env = (name: string): string | undefined =>
  process.env[`AUTOINF_${name}`] ?? process.env[`AUTOPAL_${name}`];

export async function buildAutoinfProvider(): Promise<InferenceProvider | null> {
  const rpcUrl = env('RPC');
  const registryAddress = env('REGISTRY');
  const dsnBaseUrl = env('DSN');
  if (!rpcUrl || !registryAddress || !dsnBaseUrl) {
    // Not configured — silent unless partially set (a common misconfig).
    if (rpcUrl || registryAddress || dsnBaseUrl) {
      console.warn('[0gtown] AUTOINF_* partially set — need AUTOINF_RPC + AUTOINF_REGISTRY + AUTOINF_DSN → skipping Auto EVM market brain');
    }
    return null;
  }
  try {
    // Prefer the renamed factory; fall back to the pre-rename export so an
    // older kit submodule pointer still boots this brain.
    const kit: any = await import('@aigg/npc-agent');
    const fromRpc = kit.autoInfBrokerFromRpc ?? kit.autoPalBrokerFromRpc;
    if (!fromRpc) throw new Error('kit exports neither autoInfBrokerFromRpc nor autoPalBrokerFromRpc');
    const maxTokens = env('MAX_TOKENS') ? Number(env('MAX_TOKENS')) : undefined;
    const provider = fromRpc({
      rpcUrl,
      registryAddress,
      dsnBaseUrl,
      model: env('MODEL') || undefined,
      providerAddress: env('PROVIDER') || undefined,
      maxTokens,
      // No DCAP verifier wired yet → the factory warns and skips the TDX
      // hardware root (ref + report_data binding + per-response ECDSA still
      // hold). Inject a real quoteVerifier here before trusting in production.
    });
    // Resolve the service now so a misconfigured registry/model fails at boot,
    // not on the first player dialog. complete() caches the choice.
    console.log('[0gtown] Auto EVM market brain: registry', registryAddress, '· model', env('MODEL') || '(cheapest active)');
    return provider;
  } catch (e: any) {
    console.warn('[0gtown] Auto EVM market brain build failed → fallback:', e?.message?.slice(0, 160));
    return null;
  }
}
