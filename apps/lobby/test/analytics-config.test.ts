import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildCspHeader,
  buildLobbyServer,
  CSP_HEADER,
  InMemoryLobbyStore,
  resolveGaMeasurementId,
} from '../src/index.js';

const TEST_SECRET = 'test-hmac-secret-key-for-warehouse-lobby-2026';

describe('@warehouse/lobby: GA4 client config', () => {
  it('only accepts well-formed GA4 measurement IDs', () => {
    expect(resolveGaMeasurementId(' G-ABC123XYZ9 ')).toBe('G-ABC123XYZ9');
    expect(resolveGaMeasurementId('')).toBeNull();
    expect(resolveGaMeasurementId('UA-1234-1')).toBeNull();
    expect(resolveGaMeasurementId("G-ABC'; script-src *")).toBeNull();
  });

  it('keeps the strict CSP when GA is off and adds only Google tag hosts when on', () => {
    expect(buildCspHeader(null)).toBe(CSP_HEADER);
    const csp = buildCspHeader('G-ABC123XYZ9');
    expect(csp).toContain(
      "script-src 'self' https://static.cloudflareinsights.com https://*.googletagmanager.com;",
    );
    expect(csp).toContain('https://*.google-analytics.com');
    expect(csp).toContain("connect-src 'self' ws: wss: https://cloudflareinsights.com");
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
  });

  it('always allows the edge-injected Cloudflare Web Analytics beacon', () => {
    for (const csp of [CSP_HEADER, buildCspHeader('G-ABC123XYZ9')]) {
      expect(csp).toMatch(/script-src [^;]*https:\/\/static\.cloudflareinsights\.com/);
      expect(csp).toMatch(/connect-src [^;]*https:\/\/cloudflareinsights\.com/);
    }
    expect(CSP_HEADER).not.toContain('google');
  });

  it('serves the measurement ID at /api/config and sends the matching CSP', async () => {
    const app = await buildLobbyServer({
      store: new InMemoryLobbyStore([]),
      ticketSecret: TEST_SECRET,
      gaMeasurementId: 'G-ABC123XYZ9',
    });
    const res = await app.inject({ method: 'GET', url: '/api/config' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ gaMeasurementId: 'G-ABC123XYZ9' });
    expect(res.headers['content-security-policy']).toBe(buildCspHeader('G-ABC123XYZ9'));
    await app.close();
  });

  it('reports null (and the strict CSP) when GA is not configured', async () => {
    const app = await buildLobbyServer({
      store: new InMemoryLobbyStore([]),
      ticketSecret: TEST_SECRET,
      gaMeasurementId: null,
    });
    const res = await app.inject({ method: 'GET', url: '/api/config' });
    expect(res.json()).toEqual({ gaMeasurementId: null });
    expect(res.headers['content-security-policy']).toBe(CSP_HEADER);
    await app.close();
  });
});

describe('@warehouse/lobby: crawler files', () => {
  it('serves robots.txt and a multi-page sitemap for the forwarded public host', async () => {
    const app = await buildLobbyServer({
      store: new InMemoryLobbyStore([]),
      ticketSecret: TEST_SECRET,
      gaMeasurementId: null,
    });
    const headers = { 'x-forwarded-host': 'freightfloor.com' };
    const robots = await app.inject({ method: 'GET', url: '/robots.txt', headers });
    expect(robots.statusCode).toBe(200);
    expect(robots.headers['content-type']).toContain('text/plain');
    expect(robots.body).toContain('Disallow: /api/');
    expect(robots.body).toContain('Sitemap: https://freightfloor.com/sitemap.xml');

    const sitemap = await app.inject({ method: 'GET', url: '/sitemap.xml', headers });
    expect(sitemap.statusCode).toBe(200);
    expect(sitemap.headers['content-type']).toContain('application/xml');
    expect(sitemap.body).toContain('<loc>https://freightfloor.com/</loc>');
    expect(sitemap.body).toContain('<loc>https://freightfloor.com/trials.html</loc>');
    expect(sitemap.body).toContain('<loc>https://freightfloor.com/agents.html</loc>');

    const evil = await app.inject({
      method: 'GET',
      url: '/sitemap.xml',
      headers: { 'x-forwarded-host': 'x"><script>' },
    });
    expect(evil.body).not.toContain('<script>');
    expect(evil.body).toContain('<loc>https://freightfloor.com/</loc>');
    await app.close();
  });

  it('points robots.txt at llms.txt', async () => {
    const app = await buildLobbyServer({
      store: new InMemoryLobbyStore([]),
      ticketSecret: TEST_SECRET,
      gaMeasurementId: null,
    });
    const robots = await app.inject({
      method: 'GET',
      url: '/robots.txt',
      headers: { 'x-forwarded-host': 'freightfloor.com' },
    });
    expect(robots.body).toContain('# LLMs: https://freightfloor.com/llms.txt');
    await app.close();
  });

  it('301-redirects plain HTTP requests and non-canonical page aliases, and emits HSTS / run.app noindex', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lobby-canon-'));
    writeFileSync(join(dir, 'index.html'), '<!doctype html><title>Freight Floor</title>');
    writeFileSync(join(dir, 'trials.html'), '<!doctype html><title>Floor Trials</title>');
    writeFileSync(join(dir, 'agents.html'), '<!doctype html><title>Agents</title>');
    const app = await buildLobbyServer({
      store: new InMemoryLobbyStore([]),
      ticketSecret: TEST_SECRET,
      gaMeasurementId: null,
      staticDir: dir,
    });
    try {
      // Cloudflare sends CF-Visitor: {"scheme":"http"} even when Cloud Run GFE sets x-forwarded-proto: https.
      const httpApex = await app.inject({
        method: 'GET',
        url: '/?view=cab',
        headers: {
          'x-forwarded-host': 'freightfloor.com',
          'x-forwarded-proto': 'https',
          'cf-visitor': '{"scheme":"http"}',
        },
      });
      expect(httpApex.statusCode).toBe(301);
      expect(httpApex.headers.location).toBe('https://freightfloor.com/?view=cab');

      // Single-hop upgrade + path canonicalization for http://freightfloor.com/index.html.
      const httpIndex = await app.inject({
        method: 'GET',
        url: '/index.html?site=den-1',
        headers: {
          'x-forwarded-host': 'freightfloor.com',
          'x-forwarded-proto': 'http',
        },
      });
      expect(httpIndex.statusCode).toBe(301);
      expect(httpIndex.headers.location).toBe('https://freightfloor.com/?site=den-1');

      // Extension-less aliases and /index.html over HTTPS redirect to canonical paths.
      for (const [from, to] of [
        ['/index.html', '/'],
        ['/agents', '/agents.html'],
        ['/agents/', '/agents.html'],
        ['/trials', '/trials.html'],
        ['/trials/?level=1', '/trials.html?level=1'],
      ]) {
        const res = await app.inject({
          method: 'GET',
          url: from,
          headers: { 'x-forwarded-host': 'freightfloor.com', 'cf-visitor': '{"scheme":"https"}' },
        });
        expect(res.statusCode).toBe(301);
        expect(res.headers.location).toBe(to);
      }

      // Health checks and localhost are never redirected, and health/API endpoints emit noindex.
      const health = await app.inject({
        method: 'GET',
        url: '/healthz',
        headers: { 'x-forwarded-host': 'freightfloor.com', 'x-forwarded-proto': 'http' },
      });
      expect(health.statusCode).toBe(200);
      expect(health.headers['x-robots-tag']).toBe('noindex, nofollow');

      const apiCfg = await app.inject({
        method: 'GET',
        url: '/api/config',
        headers: { 'x-forwarded-host': 'freightfloor.com', 'cf-visitor': '{"scheme":"https"}' },
      });
      expect(apiCfg.statusCode).toBe(200);
      expect(apiCfg.headers['x-robots-tag']).toBe('noindex, nofollow');

      const local = await app.inject({
        method: 'GET',
        url: '/',
        headers: { host: 'localhost:8080', 'x-forwarded-proto': 'http' },
      });
      expect(local.statusCode).toBe(200);
      expect(local.headers['strict-transport-security']).toBeUndefined();

      // HTTPS on public host sets HSTS and does NOT set X-Robots-Tag on canonical HTML pages or crawler files.
      for (const pageUrl of ['/', '/trials.html', '/agents.html', '/robots.txt', '/sitemap.xml']) {
        const res = await app.inject({
          method: 'GET',
          url: pageUrl,
          headers: { 'x-forwarded-host': 'freightfloor.com', 'cf-visitor': '{"scheme":"https"}' },
        });
        expect(res.statusCode, pageUrl).toBe(200);
        expect(res.headers['strict-transport-security'], pageUrl).toBe('max-age=31536000; includeSubDomains');
        expect(res.headers['x-robots-tag'], pageUrl).toBeUndefined();
      }

      // Direct hits on *.run.app get X-Robots-Tag: noindex, nofollow.
      const runApp = await app.inject({
        method: 'GET',
        url: '/',
        headers: { host: 'warehouse-lobby-abc-uc.a.run.app', 'x-forwarded-proto': 'https' },
      });
      expect(runApp.statusCode).toBe(200);
      expect(runApp.headers['x-robots-tag']).toBe('noindex, nofollow');
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serves real 404s for missing files, dotfiles, and unknown paths instead of soft-404 index.html', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lobby-static-'));
    writeFileSync(join(dir, 'index.html'), '<!doctype html><title>Freight Floor</title>');
    writeFileSync(join(dir, 'llms.txt'), '# Freight Floor\n');
    const app = await buildLobbyServer({
      store: new InMemoryLobbyStore([]),
      ticketSecret: TEST_SECRET,
      gaMeasurementId: null,
      staticDir: dir,
    });
    try {
      const llms = await app.inject({ method: 'GET', url: '/llms.txt' });
      expect(llms.statusCode).toBe(200);
      expect(llms.body).toContain('# Freight Floor');
      expect(llms.headers['x-robots-tag']).toBe('noindex, nofollow');

      for (const badPath of ['/apple-touch-icon.png?v=1', '/.env.production', '/.aws/config']) {
        const missing = await app.inject({ method: 'GET', url: badPath });
        expect(missing.statusCode).toBe(404);
        expect(missing.body).not.toContain('<title>');
      }

      const unknownHtml = await app.inject({
        method: 'GET',
        url: '/some-old-post-2019/',
        headers: { accept: 'text/html' },
      });
      expect(unknownHtml.statusCode).toBe(404);
      expect(unknownHtml.headers['x-robots-tag']).toBe('noindex');
      expect(unknownHtml.body).toContain('Page not found');
      expect(unknownHtml.body).not.toContain('<link rel="canonical"');

      const unknownPlain = await app.inject({ method: 'GET', url: '/some-old-post-2019/' });
      expect(unknownPlain.statusCode).toBe(404);
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
