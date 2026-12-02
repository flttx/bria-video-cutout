import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import dotenv from 'dotenv';

// Never echo config, credentials or raw parsing errors to build output.
function safeSecret(value) {
  return !!value && !/[\r\n\x00"\\]/.test(value);
}

try {
  const [directory, source] = process.argv.slice(2);
  if (!directory) throw new Error();
  // Explicit files are isolated; the default matches the local API's env precedence.
  const config = source ? dotenv.parse(readFileSync(source)) : { ...process.env };
  if (!source) {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    dotenv.config({
      path: ['apps/api/.env.turntable.local', 'apps/api/.env.kling.local', 'apps/api/.env', '.env.local', '.env', '.env.development'].map(name => resolve(root, name)),
      processEnv: config,
      quiet: true,
    });
  }
  const token = config.BRIA_API_TOKEN?.trim();
  if (!safeSecret(token)) throw new Error();
  const tripo = config.TRIPO_API_KEY?.trim();
  const region = config.TRIPO_API_REGION?.trim() || 'china';
  if (tripo && (!safeSecret(tripo) || !['china', 'global'].includes(region))) throw new Error();
  const kling = config.KLING_API_KEY?.trim();
  const klingRegion = config.KLING_API_REGION?.trim() || 'china';
  if (kling && (!safeSecret(kling) || !['china', 'global'].includes(klingRegion))) throw new Error();

  const fal = config.FAL_API_KEY?.trim();
  if (fal && !safeSecret(fal)) throw new Error();
  const falConcurrency = config.FAL_SAM2_CONCURRENCY?.trim();
  if (falConcurrency) {
    const n = Number(falConcurrency);
    if (!Number.isInteger(n) || n < 1 || n > 6) throw new Error();
  }
  const falPollMs = config.FAL_POLL_MS?.trim();
  if (falPollMs) {
    const n = Number(falPollMs);
    if (!Number.isInteger(n) || n < 200 || n > 60000) throw new Error();
  }
  const falTimeoutMs = config.FAL_TIMEOUT_MS?.trim();
  if (falTimeoutMs) {
    const n = Number(falTimeoutMs);
    if (!Number.isInteger(n) || n < 5000 || n > 1800000) throw new Error();
  }
  const klingFlashRaw = config.KLING_FLASH_ENABLED?.trim().toLowerCase();
  if (klingFlashRaw && !['true', 'false', '1', '0'].includes(klingFlashRaw)) throw new Error();
  const klingFlashEnabled = klingFlashRaw === 'true' || klingFlashRaw === '1';
  if (klingFlashEnabled && !kling) throw new Error();

  const assetMode = config.TURNTABLE_ASSET_MODE?.trim() || '';
  if (assetMode && !['inline', 'signed_url'].includes(assetMode)) throw new Error();
  const loopTrimMode = config.TURNTABLE_LOOP_TRIM_MODE?.trim().toLowerCase() || '';
  if (loopTrimMode && !['auto', 'tail_only', 'off'].includes(loopTrimMode)) throw new Error();
  const loopTrimMaxTailMs = config.TURNTABLE_LOOP_TRIM_MAX_TAIL_MS?.trim() || '';
  if (loopTrimMaxTailMs) {
    const n = Number(loopTrimMaxTailMs);
    if (!Number.isInteger(n) || n < 0 || n > 500) throw new Error();
  }
  const publicAssetBaseUrl = config.PUBLIC_ASSET_BASE_URL?.trim() || '';
  const assetSigningSecret = config.ASSET_SIGNING_SECRET?.trim() || '';
  if (assetMode === 'signed_url') {
    if (!safeSecret(publicAssetBaseUrl) || !safeSecret(assetSigningSecret) || assetSigningSecret.length < 32) throw new Error();
    const parsed = new URL(publicAssetBaseUrl);
    const loopback = parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
    if (parsed.protocol !== 'https:' && !loopback) throw new Error();
  } else {
    if (publicAssetBaseUrl && !safeSecret(publicAssetBaseUrl)) throw new Error();
    if (assetSigningSecret && (!safeSecret(assetSigningSecret) || assetSigningSecret.length < 32)) throw new Error();
  }

  mkdirSync(directory, { recursive: true });
  const proxy = randomBytes(32).toString('hex');
  const write = (name, value) => writeFileSync(resolve(directory, name), value, { mode: 0o600, flag: 'wx' });
  const lines = [
    `BRIA_API_TOKEN="${token}"`,
    `CUTOUT_API_PASSWORD=${proxy}`,
    'CUTOUT_ACCESS_MODE=basic',
    'BRIA_TRANSPORT=direct',
  ];
  if (tripo) lines.push(`TRIPO_API_KEY="${tripo}"`, `TRIPO_API_REGION=${region}`);
  if (kling) lines.push(`KLING_API_KEY="${kling}"`, `KLING_API_REGION=${klingRegion}`);
  if (fal) lines.push(`FAL_API_KEY="${fal}"`);
  if (falConcurrency) lines.push(`FAL_SAM2_CONCURRENCY=${falConcurrency}`);
  if (falPollMs) lines.push(`FAL_POLL_MS=${falPollMs}`);
  if (falTimeoutMs) lines.push(`FAL_TIMEOUT_MS=${falTimeoutMs}`);
  if (klingFlashRaw) lines.push(`KLING_FLASH_ENABLED=${klingFlashEnabled ? 'true' : 'false'}`);
  if (assetMode) lines.push(`TURNTABLE_ASSET_MODE=${assetMode}`);
  if (loopTrimMode) lines.push(`TURNTABLE_LOOP_TRIM_MODE=${loopTrimMode}`);
  if (loopTrimMaxTailMs) lines.push(`TURNTABLE_LOOP_TRIM_MAX_TAIL_MS=${loopTrimMaxTailMs}`);
  if (publicAssetBaseUrl) lines.push(`PUBLIC_ASSET_BASE_URL="${publicAssetBaseUrl}"`);
  if (assetSigningSecret) lines.push(`ASSET_SIGNING_SECRET="${assetSigningSecret}"`);

  write('api.env', lines.join('\n') + '\n');
  write('PRIVATE_ACCESS.txt', `Username: admin\nPassword: ${proxy}\nAPI credential for automatic HTTP authentication. No login screen required.\nThis is NOT the Bria API token.\n`);
  console.log('Private build configuration prepared; credential values omitted.');
} catch {
  console.error('PRIVATE_CONFIG_FAILED: check source token and output directory.');
  process.exit(1);
}
