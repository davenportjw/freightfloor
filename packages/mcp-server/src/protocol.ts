import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { Readable, Writable } from 'node:stream';
import {
  FreightFloorToolbox,
  MCP_RESOURCES_MANIFEST,
  MCP_TOOLS_MANIFEST,
  UnknownToolError,
  type FreightFloorToolboxOptions,
} from './tools.js';

export const SERVER_NAME = 'freightfloor-mcp';
export const SERVER_VERSION = '0.1.0';
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'] as const;
export const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcError;
}

const MAX_HTTP_BODY_BYTES = 1_048_576; // 1 MiB

function isSupportedProtocolVersion(v: unknown): v is (typeof SUPPORTED_PROTOCOL_VERSIONS)[number] {
  return (
    typeof v === 'string' &&
    (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(v)
  );
}

/**
 * Zero-dependency MCP JSON-RPC 2.0 server wrapping `FreightFloorToolbox`.
 * Compatible with stdio and Streamable HTTP (`POST /mcp`) transports.
 */
export class FreightFloorMcpServer {
  public readonly toolbox: FreightFloorToolbox;

  constructor(opts: FreightFloorToolboxOptions = {}) {
    this.toolbox = new FreightFloorToolbox(opts);
  }

  async handleRequest(raw: unknown): Promise<JsonRpcResponse | null> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request: expected a JSON-RPC 2.0 object.' },
      };
    }

    const req = raw as Partial<JsonRpcRequest>;
    const id = req.id !== undefined ? req.id : null;
    if (req.jsonrpc !== '2.0' || typeof req.method !== 'string' || !req.method) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid Request: jsonrpc "2.0" and method are required.' },
      };
    }

    // Notifications carry no response per JSON-RPC 2.0 / MCP spec
    if (req.method === 'notifications/initialized' || req.method.startsWith('notifications/')) {
      return null;
    }

    if (req.method === 'initialize') {
      const requestedVersion = req.params?.protocolVersion;
      const protocolVersion = isSupportedProtocolVersion(requestedVersion)
        ? requestedVersion
        : DEFAULT_PROTOCOL_VERSION;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: {},
            resources: {},
          },
          serverInfo: {
            name: SERVER_NAME,
            version: SERVER_VERSION,
          },
          instructions:
            'Play Freight Floor with high-level Driver (local 10 Hz PilotLoop), Shift Commander 3-truck squad, Co-Op Waves, Synced Blitz Heats, and deterministic headless Floor Trials tools. Never mash raw movement keys over MCP.',
        },
      };
    }

    if (req.method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (req.method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: MCP_TOOLS_MANIFEST,
        },
      };
    }

    if (req.method === 'tools/call') {
      const toolName = typeof req.params?.name === 'string' ? req.params.name : '';
      if (!toolName) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Invalid params: tool "name" is required.' },
        };
      }
      if (!this.toolbox.hasTool(toolName)) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Unknown MCP tool: ${toolName}` },
        };
      }
      const rawArgs = req.params?.arguments;
      const args =
        rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : {};
      try {
        const payload = await this.toolbox.callTool(toolName, args);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify(payload, null, 2),
              },
            ],
            isError: false,
          },
        };
      } catch (err) {
        if (err instanceof UnknownToolError) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: err.message },
          };
        }
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  error: err instanceof Error ? err.message : String(err),
                }),
              },
            ],
            isError: true,
          },
        };
      }
    }

    if (req.method === 'resources/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          resources: MCP_RESOURCES_MANIFEST,
        },
      };
    }

    if (req.method === 'resources/read') {
      const uri = typeof req.params?.uri === 'string' ? req.params.uri : '';
      if (!uri) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Invalid params: resource "uri" is required.' },
        };
      }
      const resource = this.toolbox.readResource(uri);
      if (!resource) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32002, message: `Resource not found: ${uri}` },
        };
      }
      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [resource],
        },
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    };
  }

  async close(): Promise<void> {
    await this.toolbox.close();
  }
}

export interface StdioTransportOptions {
  input: Readable;
  output: Writable;
  onError?: (err: Error) => void;
  onEnd?: () => void;
}

/**
 * Newline-delimited JSON-RPC 2.0 stdio transport (never emits non-JSON-RPC bytes to output).
 * Also gracefully ignores/handles optional Content-Length framing headers.
 */
export class StdioTransport {
  private buffer = '';
  private queue: Promise<void> = Promise.resolve();
  private started = false;
  private stopped = false;

  constructor(
    private readonly server: FreightFloorMcpServer,
    private readonly opts: StdioTransportOptions,
  ) {}

  start(): void {
    if (this.started) return;
    this.started = true;
    this.opts.input.setEncoding('utf8');
    this.opts.input.on('data', this.onData);
    this.opts.input.on('end', this.onEnd);
    this.opts.input.on('close', this.onEnd);
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.opts.input.off('data', this.onData);
    this.opts.input.off('end', this.onEnd);
    this.opts.input.off('close', this.onEnd);
  }

  private readonly onData = (chunk: string | Buffer): void => {
    this.buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    while (true) {
      const nl = this.buffer.indexOf('\n');
      if (nl === -1) break;
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line || line.startsWith('Content-Length:') || line.startsWith('Content-Type:')) {
        continue;
      }
      this.enqueueLine(line);
    }
  };

  private readonly onEnd = (): void => {
    if (this.stopped) return;
    this.stop();
    const trailing = this.buffer.trim();
    this.buffer = '';
    if (trailing && !trailing.startsWith('Content-Length:')) {
      this.enqueueLine(trailing);
    }
    this.queue = this.queue.finally(() => {
      this.opts.onEnd?.();
    });
  };

  private enqueueLine(line: string): void {
    this.queue = this.queue.then(async () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        const parseErr: JsonRpcResponse = {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error: invalid JSON.' },
        };
        this.opts.output.write(`${JSON.stringify(parseErr)}\n`);
        return;
      }

      try {
        if (Array.isArray(parsed)) {
          const responses: JsonRpcResponse[] = [];
          for (const item of parsed) {
            const resp = await this.server.handleRequest(item);
            if (resp) responses.push(resp);
          }
          if (responses.length > 0) {
            this.opts.output.write(`${JSON.stringify(responses)}\n`);
          }
          return;
        }
        const resp = await this.server.handleRequest(parsed);
        if (resp) {
          this.opts.output.write(`${JSON.stringify(resp)}\n`);
        }
      } catch (err) {
        this.opts.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }
}

export interface HttpMcpServerHandle {
  server: http.Server;
  url: string;
  port: number;
  close: () => Promise<void>;
}

const LOOPBACK_HOST_REGEX = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i;
const LOOPBACK_ORIGIN_REGEX = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i;
const MAX_DRAIN_OVERFLOW_BYTES = MAX_HTTP_BODY_BYTES * 4;

function isValidOptionalPort(portStr: string | undefined): boolean {
  if (portStr === undefined) return true;
  const port = Number(portStr);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/** Validate that an HTTP Host header targets loopback only (blocks DNS rebinding). */
export function isAllowedLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const match = LOOPBACK_HOST_REGEX.exec(hostHeader.trim());
  return Boolean(match && isValidOptionalPort(match[1]));
}

/** Validate that an optional Origin header, when present, is a loopback HTTP origin. */
export function isAllowedLoopbackOrigin(originHeader: string | undefined): boolean {
  if (originHeader === undefined) return true;
  const match = LOOPBACK_ORIGIN_REGEX.exec(originHeader.trim());
  return Boolean(match && isValidOptionalPort(match[1]));
}

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = false;
    let settled = false;

    const failTooLarge = () => {
      if (settled) return;
      settled = true;
      reject(new Error('PAYLOAD_TOO_LARGE'));
    };

    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_HTTP_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        if (total > MAX_DRAIN_OVERFLOW_BYTES) {
          req.pause();
          failTooLarge();
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        failTooLarge();
        return;
      }
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks).toString('utf8'));
      }
    });
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

function writeJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

/**
 * Start a zero-dependency Streamable HTTP MCP JSON-RPC endpoint (`POST /mcp`)
 * bound strictly to `127.0.0.1` with Origin, Host, and Content-Type validation.
 */
export async function startHttpMcpServer(
  mcp: FreightFloorMcpServer,
  opts: { port: number },
): Promise<HttpMcpServerHandle> {
  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) {
    throw new Error(`Invalid HTTP port: ${opts.port}`);
  }

  const server = http.createServer(async (req, res) => {
    if (!isAllowedLoopbackHost(req.headers.host)) {
      writeJson(
        res,
        403,
        {
          error: 'forbidden_host',
          message: 'Host header must be a loopback address (127.0.0.1, localhost, or [::1]).',
        },
        { Connection: 'close' },
      );
      return;
    }

    if (!isAllowedLoopbackOrigin(req.headers.origin)) {
      writeJson(
        res,
        403,
        {
          error: 'forbidden_origin',
          message: 'Cross-origin requests are rejected; Origin must be a loopback HTTP origin.',
        },
        { Connection: 'close' },
      );
      return;
    }

    const pathname = (req.url ?? '/').split('?')[0];

    if (req.method === 'GET' && (pathname === '/healthz' || pathname === '/healthz/')) {
      writeJson(res, 200, { ok: true, service: SERVER_NAME, version: SERVER_VERSION });
      return;
    }

    if (pathname !== '/mcp') {
      writeJson(res, 404, { error: 'not_found', message: 'Use POST /mcp for MCP JSON-RPC requests.' });
      return;
    }

    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      writeJson(res, 405, { error: 'method_not_allowed', message: 'POST /mcp is required.' });
      return;
    }

    const contentType = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    if (contentType !== 'application/json') {
      writeJson(res, 415, {
        error: 'unsupported_media_type',
        message: 'Content-Type: application/json is required for POST /mcp.',
      });
      return;
    }

    const declaredLength = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_DRAIN_OVERFLOW_BYTES) {
      writeJson(
        res,
        413,
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Payload too large: request body exceeds 1 MiB limit.' },
        },
        { Connection: 'close' },
      );
      res.once('finish', () => {
        req.destroy();
      });
      return;
    }

    let bodyText: string;
    try {
      bodyText = await readRequestBody(req);
    } catch (err) {
      if (err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE') {
        writeJson(
          res,
          413,
          {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Payload too large: request body exceeds 1 MiB limit.' },
          },
          { Connection: 'close' },
        );
        if (!req.complete) {
          res.once('finish', () => {
            req.destroy();
          });
        }
        return;
      }
      writeJson(res, 400, { error: 'read_error', message: 'Could not read request body.' });
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      writeJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON.' },
      });
      return;
    }

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        writeJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request: empty JSON-RPC batch.' },
        });
        return;
      }
      const responses: JsonRpcResponse[] = [];
      for (const item of parsed) {
        const resp = await mcp.handleRequest(item);
        if (resp) responses.push(resp);
      }
      if (responses.length === 0) {
        res.writeHead(202, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      writeJson(res, 200, responses);
      return;
    }

    const resp = await mcp.handleRequest(parsed);
    if (!resp) {
      res.writeHead(202, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    writeJson(res, 200, resp);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : opts.port;

  return {
    server,
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}/mcp`,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
