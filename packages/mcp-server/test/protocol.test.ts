import http from 'node:http';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FreightFloorMcpServer,
  MCP_RESOURCES_MANIFEST,
  MCP_TOOLS_MANIFEST,
  StdioTransport,
  isAllowedLoopbackHost,
  isAllowedLoopbackOrigin,
  parseCliArgs,
  startHttpMcpServer,
  type HttpMcpServerHandle,
  type JsonRpcResponse,
} from '../src/index.js';

describe('@warehouse/mcp-server: protocol & transports', () => {
  const handles: HttpMcpServerHandle[] = [];
  const servers: FreightFloorMcpServer[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.close();
    }
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  it('handles initialize (2025-03-26 & 2024-11-05 compat), notifications, ping, tools/list, and resources', async () => {
    const mcp = new FreightFloorMcpServer();
    servers.push(mcp);

    const initNew = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    });
    expect(initNew?.result).toMatchObject({
      protocolVersion: '2025-03-26',
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: 'freightfloor-mcp', version: '0.1.0' },
    });

    const initLegacy = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05' },
    });
    expect((initLegacy?.result as { protocolVersion: string }).protocolVersion).toBe('2024-11-05');

    // Notifications must return null (no response emitted)
    const notif = await mcp.handleRequest({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    expect(notif).toBeNull();

    const ping = await mcp.handleRequest({ jsonrpc: '2.0', id: 3, method: 'ping' });
    expect(ping).toEqual({ jsonrpc: '2.0', id: 3, result: {} });

    const listed = await mcp.handleRequest({ jsonrpc: '2.0', id: 4, method: 'tools/list' });
    const tools = (listed?.result as { tools: typeof MCP_TOOLS_MANIFEST }).tools;
    expect(tools).toHaveLength(MCP_TOOLS_MANIFEST.length);
    const names = tools.map((t) => t.name);
    for (const required of [
      'get_network_status',
      'get_daily_shift',
      'get_leaderboards',
      'join_warehouse',
      'observe_floor',
      'set_pilot_goal',
      'keep_cards',
      'choose_order',
      'set_chassis',
      'honk',
      'start_coop_wave',
      'vote_coop_perk',
      'create_or_join_heat',
      'start_heat',
      'leave_warehouse',
      'start_commander_run',
      'observe_commander_squad',
      'command_squad_truck',
      'floor_action',
      'list_floor_trials',
      'inspect_trial_level',
      'simulate_trial_plan',
    ]) {
      expect(names).toContain(required);
    }

    const resList = await mcp.handleRequest({ jsonrpc: '2.0', id: 5, method: 'resources/list' });
    const resources = (resList?.result as { resources: typeof MCP_RESOURCES_MANIFEST }).resources;
    expect(resources.map((r) => r.uri)).toEqual([
      'freightfloor://rules',
      'freightfloor://modes',
      'freightfloor://controls',
    ]);

    for (const uri of ['freightfloor://rules', 'freightfloor://modes', 'freightfloor://controls']) {
      const readRes = await mcp.handleRequest({
        jsonrpc: '2.0',
        id: 6,
        method: 'resources/read',
        params: { uri },
      });
      const contents = (readRes?.result as { contents: Array<{ uri: string; text: string }> }).contents;
      expect(contents[0]?.uri).toBe(uri);
      expect(contents[0]?.text.length).toBeGreaterThan(100);
    }

    // Error paths
    const missingRes = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 7,
      method: 'resources/read',
      params: { uri: 'freightfloor://unknown' },
    });
    expect(missingRes?.error?.code).toBe(-32002);

    const unknownTool = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'press_w', arguments: {} },
    });
    expect(unknownTool?.error?.code).toBe(-32601);

    const unknownMethod = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 9,
      method: 'bogus/method',
    });
    expect(unknownMethod?.error?.code).toBe(-32601);

    const badReq = await mcp.handleRequest({ invalid: true });
    expect(badReq?.error?.code).toBe(-32600);
  });

  it('streams newline-delimited JSON-RPC cleanly over StdioTransport', async () => {
    const mcp = new FreightFloorMcpServer();
    servers.push(mcp);

    const input = new PassThrough();
    const output = new PassThrough();
    const lines: string[] = [];
    let ended = false;
    output.setEncoding('utf8');
    output.on('data', (chunk: string) => {
      for (const line of chunk.split('\n')) {
        if (line.trim()) lines.push(line.trim());
      }
    });

    const transport = new StdioTransport(mcp, {
      input,
      output,
      onEnd: () => {
        ended = true;
      },
    });
    transport.start();

    input.write('Content-Length: 99\n\n');
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    input.write('not valid json\n');
    input.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_floor_trials', arguments: { pack: 'slc-2' } } })}\n`,
    );
    input.end();

    await new Promise((r) => setTimeout(r, 80));
    expect(ended).toBe(true);
    expect(lines).toHaveLength(3);

    const r1 = JSON.parse(lines[0]!) as JsonRpcResponse;
    expect(r1).toEqual({ jsonrpc: '2.0', id: 1, result: {} });

    const r2 = JSON.parse(lines[1]!) as JsonRpcResponse;
    expect(r2.error?.code).toBe(-32700);

    const r3 = JSON.parse(lines[2]!) as JsonRpcResponse;
    const payload = JSON.parse(
      (r3.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { count: number };
    expect(payload.count).toBe(6);
  });

  it('serves Streamable HTTP POST /mcp bound to 127.0.0.1 and handles healthz/errors', async () => {
    const mcp = new FreightFloorMcpServer();
    servers.push(mcp);
    const handle = await startHttpMcpServer(mcp, { port: 0 });
    handles.push(handle);

    expect(handle.url.startsWith('http://127.0.0.1:')).toBe(true);

    const health = await fetch(`http://127.0.0.1:${handle.port}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, service: 'freightfloor-mcp' });

    const badMethod = await fetch(handle.url, { method: 'GET' });
    expect(badMethod.status).toBe(405);

    const initRes = await fetch(handle.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize' }),
    });
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as JsonRpcResponse;
    expect((initJson.result as { serverInfo: { name: string } }).serverInfo.name).toBe('freightfloor-mcp');

    const notifRes = await fetch(handle.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(notifRes.status).toBe(202);

    const batchRes = await fetch(handle.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 11, method: 'ping' },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
      ]),
    });
    expect(batchRes.status).toBe(200);
    expect(await batchRes.json()).toEqual([{ jsonrpc: '2.0', id: 11, result: {} }]);

    const badJsonRes = await fetch(handle.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{broken',
    });
    expect(badJsonRes.status).toBe(400);
    expect(((await badJsonRes.json()) as JsonRpcResponse).error?.code).toBe(-32700);
  });

  it('enforces loopback Host/Origin (403), application/json Content-Type (415), and clean 413 on oversized bodies', async () => {
    // Direct helper coverage
    expect(isAllowedLoopbackHost('127.0.0.1:4321')).toBe(true);
    expect(isAllowedLoopbackHost('localhost:4321')).toBe(true);
    expect(isAllowedLoopbackHost('[::1]:4321')).toBe(true);
    expect(isAllowedLoopbackHost('evil.example:4321')).toBe(false);
    expect(isAllowedLoopbackHost('127.0.0.1.evil.example')).toBe(false);
    expect(isAllowedLoopbackHost(undefined)).toBe(false);

    expect(isAllowedLoopbackOrigin(undefined)).toBe(true);
    expect(isAllowedLoopbackOrigin('http://127.0.0.1:5173')).toBe(true);
    expect(isAllowedLoopbackOrigin('http://localhost:3000')).toBe(true);
    expect(isAllowedLoopbackOrigin('http://[::1]:8080')).toBe(true);
    expect(isAllowedLoopbackOrigin('https://evil.example')).toBe(false);
    expect(isAllowedLoopbackOrigin('http://evil.example')).toBe(false);
    expect(isAllowedLoopbackOrigin('null')).toBe(false);

    const mcp = new FreightFloorMcpServer();
    servers.push(mcp);
    const handle = await startHttpMcpServer(mcp, { port: 0 });
    handles.push(handle);

    const rawPost = (opts: {
      headers: Record<string, string>;
      body: string;
    }): Promise<{ status: number; body: string }> =>
      new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: handle.port,
            path: '/mcp',
            method: 'POST',
            headers: opts.headers,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () =>
              resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
            );
          },
        );
        req.on('error', reject);
        req.end(opts.body);
      });

    const pingBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });

    // Foreign Origin -> 403
    const badOrigin = await rawPost({
      headers: {
        Host: `127.0.0.1:${handle.port}`,
        Origin: 'https://evil.example',
        'Content-Type': 'application/json',
      },
      body: pingBody,
    });
    expect(badOrigin.status).toBe(403);
    expect(JSON.parse(badOrigin.body)).toMatchObject({ error: 'forbidden_origin' });

    // Sandboxed iframe Origin: null -> 403
    const nullOrigin = await rawPost({
      headers: {
        Host: `127.0.0.1:${handle.port}`,
        Origin: 'null',
        'Content-Type': 'application/json',
      },
      body: pingBody,
    });
    expect(nullOrigin.status).toBe(403);

    // Foreign Host (DNS rebinding) -> 403
    const badHost = await rawPost({
      headers: {
        Host: 'rebind.evil.example',
        'Content-Type': 'application/json',
      },
      body: pingBody,
    });
    expect(badHost.status).toBe(403);
    expect(JSON.parse(badHost.body)).toMatchObject({ error: 'forbidden_host' });

    // Loopback Origin + Host + application/json -> 200
    const goodOrigin = await rawPost({
      headers: {
        Host: `localhost:${handle.port}`,
        Origin: 'http://localhost:5173',
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: pingBody,
    });
    expect(goodOrigin.status).toBe(200);
    expect(JSON.parse(goodOrigin.body)).toEqual({ jsonrpc: '2.0', id: 1, result: {} });

    // text/plain (simple CORS bypass) -> 415
    const textPlain = await rawPost({
      headers: {
        Host: `127.0.0.1:${handle.port}`,
        'Content-Type': 'text/plain',
      },
      body: pingBody,
    });
    expect(textPlain.status).toBe(415);
    expect(JSON.parse(textPlain.body)).toMatchObject({ error: 'unsupported_media_type' });

    // Oversized 2 MiB body -> clean 413 JSON-RPC error (not ECONNRESET)
    const bigBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'ping',
      params: { pad: 'x'.repeat(2 * 1024 * 1024) },
    });
    const tooBigRes = await fetch(handle.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: bigBody,
    });
    expect(tooBigRes.status).toBe(413);
    const tooBigJson = (await tooBigRes.json()) as JsonRpcResponse;
    expect(tooBigJson.error?.code).toBe(-32600);
    expect(tooBigJson.error?.message).toMatch(/1 MiB/i);
  });

  it('parses CLI flags cleanly and rejects invalid ports/arguments', () => {
    expect(parseCliArgs([])).toEqual({ help: false });
    expect(parseCliArgs(['--server', 'http://127.0.0.1:8080', '--http', '4321'])).toEqual({
      help: false,
      serverUrl: 'http://127.0.0.1:8080',
      httpPort: 4321,
    });
    expect(parseCliArgs(['--server=https://freightfloor.com', '--http=0'])).toEqual({
      help: false,
      serverUrl: 'https://freightfloor.com',
      httpPort: 0,
    });
    expect(parseCliArgs(['-h'])).toEqual({ help: true });
    expect(() => parseCliArgs(['--http', '99999'])).toThrow(/Invalid --http port/);
    expect(() => parseCliArgs(['--bogus'])).toThrow(/Unknown argument/);
  });
});
