#!/usr/bin/env node
import { FreightFloorMcpServer, StdioTransport, startHttpMcpServer, type HttpMcpServerHandle } from './protocol.js';

export interface ParsedCliArgs {
  serverUrl?: string;
  httpPort?: number;
  help: boolean;
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const out: ParsedCliArgs = { help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      out.help = true;
      continue;
    }
    if (arg === '--server' && argv[i + 1]) {
      out.serverUrl = argv[++i];
      continue;
    }
    if (arg.startsWith('--server=')) {
      out.serverUrl = arg.slice('--server='.length);
      continue;
    }
    if (arg === '--http' && argv[i + 1]) {
      const parsed = Number.parseInt(argv[++i]!, 10);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`Invalid --http port: ${argv[i]}`);
      }
      out.httpPort = parsed;
      continue;
    }
    if (arg.startsWith('--http=')) {
      const raw = arg.slice('--http='.length);
      const parsed = Number.parseInt(raw, 10);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`Invalid --http port: ${raw}`);
      }
      out.httpPort = parsed;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return out;
}

function printUsage(): void {
  process.stderr.write(
    [
      'freightfloor-mcp — Playable Zero-Dep MCP Server for Freight Floor',
      '',
      'Usage:',
      '  freightfloor-mcp [--server <url>] [--http <port>]',
      '',
      'Options:',
      '  --server <url>  Default lobby URL (env: FREIGHTFLOOR_SERVER_URL, default: https://freightfloor.com)',
      '  --http <port>   Serve Streamable HTTP POST /mcp bound strictly to 127.0.0.1 instead of stdio',
      '  -h, --help      Show this help text',
      '',
      'Environment:',
      '  FREIGHTFLOOR_SERVER_URL  Default Freight Floor lobby origin',
      '  FREIGHTFLOOR_API_KEY     Optional BYO agent key (ffa_...) for Agent League driving',
      '',
    ].join('\n'),
  );
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    process.exit(0);
  }

  const mcp = new FreightFloorMcpServer({
    ...(args.serverUrl ? { defaultServerUrl: args.serverUrl } : {}),
  });

  let httpHandle: HttpMcpServerHandle | null = null;
  let stdio: StdioTransport | null = null;
  let shuttingDown = false;

  const shutdown = async (reason: string, exitCode = 0): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stderr.write(`[freightfloor-mcp] shutting down (${reason})...\n`);
    stdio?.stop();
    try {
      await mcp.close();
    } catch (err) {
      process.stderr.write(
        `[freightfloor-mcp] error closing warehouse session: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
    if (httpHandle) {
      try {
        await httpHandle.close();
      } catch {
        // ignore http close errors on shutdown
      }
    }
    process.exit(exitCode);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT', 0);
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM', 0);
  });

  if (args.httpPort !== undefined) {
    httpHandle = await startHttpMcpServer(mcp, { port: args.httpPort });
    process.stderr.write(`[freightfloor-mcp] listening on ${httpHandle.url} (127.0.0.1 only)\n`);
    return;
  }

  stdio = new StdioTransport(mcp, {
    input: process.stdin,
    output: process.stdout,
    onError: (err) => {
      process.stderr.write(`[freightfloor-mcp] transport error: ${err.message}\n`);
    },
    onEnd: () => {
      void shutdown('stdin-close', 0);
    },
  });
  stdio.start();
  process.stderr.write('[freightfloor-mcp] ready on stdio\n');
}

const isMain =
  Boolean(process.argv[1]) &&
  (process.argv[1]!.endsWith('/cli.js') ||
    process.argv[1]!.endsWith('/cli.ts') ||
    process.argv[1]!.endsWith('freightfloor-mcp'));

if (isMain) {
  main().catch((err) => {
    process.stderr.write(
      `[freightfloor-mcp] fatal: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
