import { describe, it, expect, afterEach, vi } from 'vitest';
import { assetUrl, getAssetBaseUrl, getAssetVersion, resolveAssetUrl } from '../utils/assetUrl';
import { TexturePipeline } from '../rendering/TexturePipeline';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('resolveAssetUrl', () => {
  it('falls back to fallbackBase ("/" and "/solaris/") when assetBase is unset or blank', () => {
    expect(resolveAssetUrl('textures/2k_earth_daymap.jpg', undefined, '/')).toBe(
      '/textures/2k_earth_daymap.jpg',
    );
    expect(resolveAssetUrl('/textures/2k_earth_daymap.jpg', '', '/')).toBe(
      '/textures/2k_earth_daymap.jpg',
    );
    expect(resolveAssetUrl('textures/2k_earth_daymap.jpg', '   ', '/solaris/')).toBe(
      '/solaris/textures/2k_earth_daymap.jpg',
    );
    expect(resolveAssetUrl('/textures/2k_earth_daymap.jpg', undefined, '/solaris')).toBe(
      '/solaris/textures/2k_earth_daymap.jpg',
    );
    expect(resolveAssetUrl('./textures//2k_earth_daymap.jpg', '', '/solaris/')).toBe(
      '/solaris/textures/2k_earth_daymap.jpg',
    );
    expect(resolveAssetUrl('///textures/2k_earth_daymap.jpg', '', '/solaris/')).toBe(
      '/solaris/textures/2k_earth_daymap.jpg',
    );
  });

  it('joins cross-origin CDN URLs cleanly with or without trailing/leading slashes', () => {
    const expected = 'https://assets.solaris.example/textures/gaia_sky.webp';
    expect(resolveAssetUrl('textures/gaia_sky.webp', 'https://assets.solaris.example', '/')).toBe(
      expected,
    );
    expect(resolveAssetUrl('textures/gaia_sky.webp', 'https://assets.solaris.example/', '/')).toBe(
      expected,
    );
    expect(resolveAssetUrl('/textures/gaia_sky.webp', 'https://assets.solaris.example', '/')).toBe(
      expected,
    );
    expect(resolveAssetUrl('/textures/gaia_sky.webp', 'https://assets.solaris.example///', '/')).toBe(
      expected,
    );
    expect(
      resolveAssetUrl('./models/gripen.glb', '  https://cdn.r2.dev/solaris  ', '/solaris/'),
    ).toBe('https://cdn.r2.dev/solaris/models/gripen.glb');
  });

  it('preserves absolute http(s), data, blob, and protocol-relative URLs untouched', () => {
    const cases = [
      'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/3/4/2.png',
      'http://localhost:8080/models/test.glb',
      'data:image/webp;base64,UklGRh4AAABXRUJQVlA4',
      'blob:https://solaris.example/550e8400-e29b-41d4-a716-446655440000',
      '//cdn.external.example/sky.webp',
    ];
    for (const url of cases) {
      expect(resolveAssetUrl(url, 'https://assets.solaris.example', '/', '2026-12')).toBe(url);
    }
  });

  it('returns empty string for empty relative paths', () => {
    expect(resolveAssetUrl('', 'https://assets.solaris.example', '/', 'v1')).toBe('');
  });

  it('appends optional version query parameter cleanly with or without existing query/hash', () => {
    expect(
      resolveAssetUrl('textures/2k_mars.jpg', 'https://assets.solaris.example', '/', '2026.12'),
    ).toBe('https://assets.solaris.example/textures/2k_mars.jpg?v=2026.12');

    expect(
      resolveAssetUrl('models/gripen.glb?r=1', 'https://assets.solaris.example/', '/', 'r42'),
    ).toBe('https://assets.solaris.example/models/gripen.glb?r=1&v=r42');

    expect(
      resolveAssetUrl('textures/foo.webp#frag', 'https://assets.solaris.example', '/', 'v 2'),
    ).toBe('https://assets.solaris.example/textures/foo.webp?v=v%202#frag');

    expect(
      resolveAssetUrl('textures/foo.webp?a=1#frag', 'https://assets.solaris.example', '/', 'v2'),
    ).toBe('https://assets.solaris.example/textures/foo.webp?a=1&v=v2#frag');

    // Directory prefixes ending in '/' must not receive a version query string
    expect(
      resolveAssetUrl('data/elevation/', 'https://assets.solaris.example', '/', 'v2'),
    ).toBe('https://assets.solaris.example/data/elevation/');
  });

  it('omits version query parameter when version is unset or whitespace', () => {
    expect(resolveAssetUrl('data/stars.json', 'https://assets.solaris.example', '/', '')).toBe(
      'https://assets.solaris.example/data/stars.json',
    );
    expect(resolveAssetUrl('data/stars.json', 'https://assets.solaris.example', '/', '   ')).toBe(
      'https://assets.solaris.example/data/stars.json',
    );
  });
});

describe('assetUrl / getAssetBaseUrl / getAssetVersion env integration', () => {
  it('uses VITE_ASSET_BASE_URL and VITE_ASSET_VERSION when configured', () => {
    vi.stubEnv('VITE_ASSET_BASE_URL', 'https://cdn.solaris.test/bucket');
    vi.stubEnv('VITE_ASSET_VERSION', 'build-9');
    expect(getAssetBaseUrl()).toBe('https://cdn.solaris.test/bucket/');
    expect(getAssetVersion()).toBe('build-9');
    expect(assetUrl('/voice/vela/manifest.json')).toBe(
      'https://cdn.solaris.test/bucket/voice/vela/manifest.json?v=build-9',
    );
  });

  it('falls back to BASE_URL when VITE_ASSET_BASE_URL is empty', () => {
    vi.stubEnv('VITE_ASSET_BASE_URL', '');
    vi.stubEnv('VITE_ASSET_VERSION', '');
    const base = (import.meta.env.BASE_URL || '/').replace(/\/?$/, '/');
    expect(getAssetBaseUrl()).toBe(base);
    expect(getAssetVersion()).toBe('');
    expect(assetUrl('music/03-pale-blue-lullaby.mp3')).toBe(
      `${base}music/03-pale-blue-lullaby.mp3`,
    );
  });

  it('integrates with TexturePipeline default baseUrl while preserving setBaseUrl overrides', () => {
    const pipeline = TexturePipeline.getInstance();
    vi.stubEnv('VITE_ASSET_BASE_URL', 'https://assets.solaris.test');
    vi.stubEnv('VITE_ASSET_VERSION', 'v7');
    pipeline.resetForTesting();
    expect(pipeline.resolveUrl('/textures/2k_earth_daymap.jpg')).toBe(
      'https://assets.solaris.test/textures/2k_earth_daymap.jpg?v=v7',
    );
    expect(pipeline.resolveUrl('./textures/2k_earth_daymap.jpg')).toBe(
      'https://assets.solaris.test/textures/2k_earth_daymap.jpg?v=v7',
    );

    pipeline.setBaseUrl('/solaris/');
    vi.stubEnv('VITE_ASSET_VERSION', '');
    expect(pipeline.resolveUrl('/textures/2k_earth_daymap.jpg')).toBe(
      '/solaris/textures/2k_earth_daymap.jpg',
    );

    vi.unstubAllEnvs();
    pipeline.resetForTesting();
  });
});
