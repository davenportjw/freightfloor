import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import tailwindcss from '@tailwindcss/vite';

const clientDir = dirname(fileURLToPath(import.meta.url));
const sdkTarballSrc = resolve(clientDir, '../../packages/agent-sdk/dist/agent-sdk.tgz');

export default defineConfig({
  plugins: [
    {
      name: 'bundle-agent-sdk-tarball',
      configureServer(server) {
        server.middlewares.use('/sdk/agent-sdk.tgz', (_req, res, next) => {
          if (!existsSync(sdkTarballSrc)) return next();
          res.setHeader('Content-Type', 'application/gzip');
          res.setHeader('Content-Disposition', 'attachment; filename="agent-sdk.tgz"');
          res.end(readFileSync(sdkTarballSrc));
        });
      },
      closeBundle() {
        if (process.env.VITEST) return;
        if (!existsSync(sdkTarballSrc)) {
          throw new Error(`Missing standalone SDK tarball at ${sdkTarballSrc} — build @warehouse/agent-sdk first.`);
        }
        const destDir = resolve(clientDir, 'dist/sdk');
        mkdirSync(destDir, { recursive: true });
        copyFileSync(sdkTarballSrc, resolve(destDir, 'agent-sdk.tgz'));
      },
    },
    {
      name: 'browser-node-crypto-shim',
      enforce: 'pre',
      resolveId(id, _importer, options) {
        if (process.env.VITEST || options?.ssr) return null;
        if (id === 'node:crypto' || id === 'crypto') {
          return '\0virtual:browser-node-crypto';
        }
        return null;
      },
      load(id) {
        if (id === '\0virtual:browser-node-crypto') {
          return `
            export function createHmac() {
              throw new Error('createHmac is server-only and not available in browser');
            }
            export function timingSafeEqual() {
              throw new Error('timingSafeEqual is server-only and not available in browser');
            }
          `;
        }
        return null;
      },
    },
    tailwindcss(),
  ],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
    target: 'es2022',
    rollupOptions: {
      // Multi-page: the live game, Floor Trials (/trials.html), and BYO Agent guide (/agents.html).
      input: {
        main: new URL('./index.html', import.meta.url).pathname,
        trials: new URL('./trials.html', import.meta.url).pathname,
        agents: new URL('./agents.html', import.meta.url).pathname,
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: process.env.VITE_LOBBY_URL || 'http://localhost:8080',
        changeOrigin: true,
      },
      '/ws': {
        target: process.env.VITE_SITE_WS_URL || 'ws://localhost:8081',
        ws: true,
      },
    },
  },
  test: {
    testTimeout: 30000,
    hookTimeout: 30000,
    maxWorkers: 2,
    alias: {
      '@warehouse/protocol': new URL('../../packages/protocol/src/index.ts', import.meta.url)
        .pathname,
      '@warehouse/sim': new URL('../../packages/sim/src/index.ts', import.meta.url).pathname,
    },
  },
});
