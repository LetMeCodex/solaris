import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import http from 'node:http';
import path from 'path';
import tailwindcss from 'tailwindcss';
import autoprefixer from 'autoprefixer';

/**
 * Silent dev-only bridge from `/__tilecache/*` to the optional local Python
 * `scripts/tile_preloader.py` cache server (`127.0.0.1:5179`).
 * When the Python preloader isn't running, `/health` and `/warm` reply with
 * HTTP 200 `{ ok: false, offline: true }` so the browser never logs red errors.
 */
function solarisTileCacheBridge(): Plugin {
  const TARGET_HOST = '127.0.0.1';
  const TARGET_PORT = Number(process.env.SOLARIS_TILE_CACHE_PORT || 5179);
  const PREFIX = '/__tilecache';

  return {
    name: 'solaris-tile-cache-bridge',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const rawUrl = req.url || '';
        const idx = rawUrl.indexOf(PREFIX);
        if (idx === -1) return next();
        const suffix = rawUrl.slice(idx + PREFIX.length) || '/health';
        if (!suffix.startsWith('/')) return next();

        const proxyReq = http.request(
          {
            hostname: TARGET_HOST,
            port: TARGET_PORT,
            path: suffix,
            method: req.method || 'GET',
            timeout: 15000,
          },
          (proxyRes) => {
            res.statusCode = proxyRes.statusCode || 200;
            for (const [k, v] of Object.entries(proxyRes.headers)) {
              if (v !== undefined) res.setHeader(k, v);
            }
            proxyRes.pipe(res);
          },
        );

        proxyReq.on('error', () => {
          if (res.headersSent) {
            res.end();
            return;
          }
          if (suffix.startsWith('/health') || suffix.startsWith('/warm') || suffix.startsWith('/stats')) {
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Cache-Control', 'no-store');
            res.end(JSON.stringify({ ok: false, offline: true }));
          } else {
            res.statusCode = 503;
            res.setHeader('Content-Type', 'text/plain');
            res.end('Tile cache proxy offline');
          }
        });

        proxyReq.on('timeout', () => {
          proxyReq.destroy();
        });

        req.on('close', () => {
          if (!proxyReq.destroyed) proxyReq.destroy();
        });

        proxyReq.end();
      });
    },
  };
}

export default defineConfig({
  // GitHub Pages serves the site under /solaris/; Vercel serves it at the root
  base: process.env.VERCEL ? '/' : '/solaris/',
  plugins: [react(), solarisTileCacheBridge()],
  css: {
    postcss: {
      plugins: [tailwindcss(), autoprefixer()],
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src')
    }
  },
  build: {
    rollupOptions: {
      // The explorer, the technical report about it, the illustrated book, and the fly page
      input: {
        main: path.resolve(__dirname, 'index.html'),
        report: path.resolve(__dirname, 'report/index.html'),
        book: path.resolve(__dirname, 'book/index.html'),
        fly: path.resolve(__dirname, 'fly/index.html'),
        walk: path.resolve(__dirname, 'walk/index.html'),
      },
      output: {
        // Split the large, rarely-changing libraries into their own long-cacheable chunks
        manualChunks: {
          three: ['three'],
          react: ['react', 'react-dom'],
        },
      },
    },
  },
  server: {
    port: 5173,
    host: true,
    // The launch film project lives alongside; its files must not reload the site
    watch: { ignored: ['**/launch-video/**'] },
  }
});
