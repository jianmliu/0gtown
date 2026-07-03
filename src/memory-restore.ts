/**
 * memory-restore — pull a town memory corpus back from its 0G Storage anchor.
 *
 *   ZEROG_WALLET_PK=0x… pnpm exec tsx src/memory-restore.ts <rootHash> <corpus> [rootDir]
 *
 * Downloads the base64 git bundle uploaded by anchorMemory() and imports it under
 * rootDir/<corpus> (default $MEMORY_ROOT or .) — full history + working tree, so the
 * restored corpus keeps its versioned past. Point the aigg-memory sidecar's --root at
 * rootDir and the town remembers.
 */
import { ZeroGStorageClient, ZEROG_TESTNET } from '@aigg/data-onchain';
import { importMemoryBundle } from './memory-ops';

const [rootHash, corpus, rootDir = process.env.MEMORY_ROOT || '.'] = process.argv.slice(2);
if (!rootHash || !corpus) {
  console.error('usage: tsx src/memory-restore.ts <rootHash> <corpus> [rootDir]');
  process.exit(2);
}
const pk = process.env.ZEROG_WALLET_PK || process.env.PRIVATE_KEY;
if (!pk) { console.error('need ZEROG_WALLET_PK (storage download pays no gas but the client needs a signer)'); process.exit(2); }

const zg = await ZeroGStorageClient.fromConfig({ ...ZEROG_TESTNET, privateKey: pk });
const b64 = await zg.download(rootHash);
await importMemoryBundle(rootDir, corpus, Buffer.from(b64, 'base64'));
console.log(`restored ${corpus} under ${rootDir} from ${rootHash}`);
