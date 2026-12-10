/**
 * Resolves static heavy-asset URLs (textures, GLB/glTF models, audio, video, static JSON/DEMs)
 * against an optional cross-origin CDN (`VITE_ASSET_BASE_URL`), falling back seamlessly to Vite's
 * same-origin `BASE_URL` when unset (local dev, CI, Vitest).
 *
 * NOTE: Same-origin navigation routes (`/`, `/fly/`, `/report/`, `/walk/`) and same-origin
 * WASM/worker decoders (`${BASE_URL}draco/`, `${BASE_URL}basis/`, Vite `new Worker(...)`) must
 * remain on `import.meta.env.BASE_URL` and NOT pass through `assetUrl()`.
 */

const ABSOLUTE_URL_RE = /^(?:https?:|data:|blob:)/i;
const PROTOCOL_RELATIVE_RE = /^\/\/[^/]/;

function readEnv(): { assetBase?: string; baseUrl?: string; version?: string } {
  const env = typeof import.meta !== 'undefined' ? import.meta.env : undefined;
  return {
    assetBase: typeof env?.VITE_ASSET_BASE_URL === 'string' ? env.VITE_ASSET_BASE_URL : undefined,
    baseUrl: typeof env?.BASE_URL === 'string' ? env.BASE_URL : undefined,
    version: typeof env?.VITE_ASSET_VERSION === 'string' ? env.VITE_ASSET_VERSION : undefined,
  };
}

function normalizeBase(assetBase?: string, fallbackBase?: string): string {
  const trimmedAsset = (assetBase ?? '').trim();
  const raw = trimmedAsset || (fallbackBase ?? '/').trim() || '/';
  return `${raw.replace(/\/+$/, '')}/`;
}

/**
 * Pure URL resolver for heavy static assets.
 *
 * - Preserves `http://`, `https://`, `data:`, `blob:`, and protocol-relative `//host/...` URLs untouched.
 * - Normalizes base trailing slashes and relative path leading `./` or `/` prefixes without double slashes.
 * - Appends `?v=<version>` (or `&v=<version>` if a query string is already present) when `version` is non-empty
 *   and `relPath` points to a file (not a directory prefix ending in `/`).
 */
export function resolveAssetUrl(
  relPath: string,
  assetBase?: string,
  fallbackBase: string = '/',
  version?: string,
): string {
  if (!relPath) return '';
  if (ABSOLUTE_URL_RE.test(relPath) || PROTOCOL_RELATIVE_RE.test(relPath)) {
    return relPath;
  }

  const suffixIdx = relPath.search(/[?#]/);
  const rawPath = suffixIdx === -1 ? relPath : relPath.slice(0, suffixIdx);
  const suffix = suffixIdx === -1 ? '' : relPath.slice(suffixIdx);

  const cleanPath = rawPath
    .replace(/^(\.\/)+/, '')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/');

  const joined = `${normalizeBase(assetBase, fallbackBase)}${cleanPath}${suffix}`;
  const trimmedVersion = (version ?? '').trim();
  if (!trimmedVersion || !cleanPath || cleanPath.endsWith('/')) {
    return joined;
  }

  const hashIdx = joined.indexOf('#');
  const beforeHash = hashIdx === -1 ? joined : joined.slice(0, hashIdx);
  const hash = hashIdx === -1 ? '' : joined.slice(hashIdx);
  const sep = beforeHash.includes('?') ? '&' : '?';
  return `${beforeHash}${sep}v=${encodeURIComponent(trimmedVersion)}${hash}`;
}

/** Returns the normalized asset base URL (always ending with `/`). */
export function getAssetBaseUrl(): string {
  const { assetBase, baseUrl } = readEnv();
  return normalizeBase(assetBase, baseUrl);
}

/** Returns the trimmed `VITE_ASSET_VERSION` string, or `''` when unset. */
export function getAssetVersion(): string {
  const { version } = readEnv();
  return (version ?? '').trim();
}

/** Resolves a relative heavy-asset path against `VITE_ASSET_BASE_URL` (or `BASE_URL` fallback). */
export function assetUrl(relPath: string): string {
  const { assetBase, baseUrl, version } = readEnv();
  return resolveAssetUrl(relPath, assetBase, baseUrl, version);
}
