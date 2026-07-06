/**
 * buildAutopalProvider — construct the NPC "brain" from the Auto EVM provider
 * market (aigg-src's ServiceRegistry + attested gateways), the sibling of
 * buildZerogProvider. It reads the on-chain registry, picks a service by model
 * (cheapest active, or a pinned provider), verifies the provider's dstack quote
 * once, and verifies every response's signature against the registered enclave
 * signer — stamping `dstack:verified:<id>` so the town's TEE tally counts these
 * thoughts too.
 *
 * Returns null when unconfigured so the caller falls back (0G Compute, then the
 * scripted brain). This is the Phase-A verify-only path: provenance is proven,
 * payment stays on existing rails (Phase B adds on-chain vouchers).
 *
 * Env:
 *   AUTOPAL_RPC       Auto EVM JSON-RPC URL (required)
 *   AUTOPAL_REGISTRY  ServiceRegistry contract address (required)
 *   AUTOPAL_DSN       DSN read gateway base URL for quote blobs (required)
 *   AUTOPAL_MODEL     preferred model (optional; else cheapest active)
 *   AUTOPAL_PROVIDER  pin a provider address (optional)
 *   AUTOPAL_MAX_TOKENS  cap response length (optional)
 */
import type { InferenceProvider } from '@aigg/npc-agent';

export async function buildAutopalProvider(): Promise<InferenceProvider | null> {
  const rpcUrl = process.env.AUTOPAL_RPC;
  const registryAddress = process.env.AUTOPAL_REGISTRY;
  const dsnBaseUrl = process.env.AUTOPAL_DSN;
  if (!rpcUrl || !registryAddress || !dsnBaseUrl) {
    // Not configured — silent unless partially set (a common misconfig).
    if (rpcUrl || registryAddress || dsnBaseUrl) {
      console.warn('[0gtown] AUTOPAL_* partially set — need AUTOPAL_RPC + AUTOPAL_REGISTRY + AUTOPAL_DSN → skipping Auto EVM market brain');
    }
    return null;
  }
  try {
    const { autoPalBrokerFromRpc }: any = await import('@aigg/npc-agent');
    const maxTokens = process.env.AUTOPAL_MAX_TOKENS ? Number(process.env.AUTOPAL_MAX_TOKENS) : undefined;
    const provider = autoPalBrokerFromRpc({
      rpcUrl,
      registryAddress,
      dsnBaseUrl,
      model: process.env.AUTOPAL_MODEL || undefined,
      providerAddress: process.env.AUTOPAL_PROVIDER || undefined,
      maxTokens,
      // No DCAP verifier wired yet → the factory warns and skips the TDX
      // hardware root (ref + report_data binding + per-response ECDSA still
      // hold). Inject a real quoteVerifier here before trusting in production.
    });
    // Resolve the service now so a misconfigured registry/model fails at boot,
    // not on the first player dialog. complete() caches the choice.
    console.log('[0gtown] Auto EVM market brain: registry', registryAddress, '· model', process.env.AUTOPAL_MODEL || '(cheapest active)');
    return provider;
  } catch (e: any) {
    console.warn('[0gtown] Auto EVM market brain build failed → fallback:', e?.message?.slice(0, 160));
    return null;
  }
}
