import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  buildLobbyServer,
  InMemoryLobbyStore,
  MemoryCommanderBoardStore,
} from '@warehouse/lobby';
import { FreightFloorMcpServer } from '../src/index.js';

const TEST_SECRET = 'test-hmac-secret-key-for-mcp-tools-unit-2026';

describe('@warehouse/mcp-server: toolbox read-only boards & validation', () => {
  const lobbies: FastifyInstance[] = [];

  afterEach(async () => {
    while (lobbies.length > 0) {
      await lobbies.pop()!.close();
    }
  });

  it('queries network status, daily shift, and all 4 leaderboards against a real lobby server', async () => {
    const now = Date.now();
    const store = new InMemoryLobbyStore([
      {
        id: 'den-1',
        state: 'live',
        phase: 'running',
        drivers: 2,
        spectators: 1,
        tier: 1,
        shipped: 120,
        maxDrivers: 32,
        wsUrl: 'ws://127.0.0.1:9999/ws',
        updatedAt: now,
      },
    ]);

    const commanderBoard = new MemoryCommanderBoardStore();
    await commanderBoard.recordBestScore('cmd-client-1', {
      publicId: 'p1_AAAAAAAAAAAAAAAAAAAAAA',
      name: 'CommanderAlpha',
      siteId: 'den-1',
      score: 4800,
      deliveries: 24,
      ordersPerHr: 120,
      onTimePct: 95,
      incidents: 0,
      endedAt: now,
    });

    const lobby = await buildLobbyServer({
      store,
      ticketSecret: TEST_SECRET,
      gaMeasurementId: null,
      commanderBoard,
      coopHall: {
        async listEntries() {
          return [
            {
              rank: 1,
              siteId: 'den-1',
              wave: 4,
              score: 9200,
              delivered: 52,
              players: ['DriverOne', 'DriverTwo'],
              endedAt: now,
            },
          ];
        },
      },
    });
    lobbies.push(lobby);
    const lobbyUrl = await lobby.listen({ port: 0, host: '127.0.0.1' });

    const mcp = new FreightFloorMcpServer({ defaultServerUrl: lobbyUrl });

    const net = (await mcp.toolbox.callTool('get_network_status', {})) as {
      sites: Array<{ id: string; state: string }>;
    };
    expect(net.sites.find((s) => s.id === 'den-1')?.state).toBe('live');

    const daily = (await mcp.toolbox.callTool('get_daily_shift', {})) as {
      dayKey: string;
      modifier: { id: string };
    };
    expect(daily.dayKey).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(daily.modifier.id).toBeTruthy();

    const agentsBoard = (await mcp.toolbox.callTool('get_leaderboards', {
      board: 'agents',
    })) as { board: string; leaderboard: unknown[] };
    expect(agentsBoard.board).toBe('agents');
    expect(Array.isArray(agentsBoard.leaderboard)).toBe(true);

    const cmdBoard = (await mcp.toolbox.callTool('get_leaderboards', {
      board: 'commander',
      siteId: 'den-1',
    })) as { board: string; leaderboard: Array<{ name: string; score: number }> };
    expect(cmdBoard.board).toBe('commander');
    expect(cmdBoard.leaderboard[0]?.name).toBe('CommanderAlpha');

    const coopBoard = (await mcp.toolbox.callTool('get_leaderboards', {
      board: 'coop',
    })) as { board: string; entries: Array<{ wave: number }> };
    expect(coopBoard.board).toBe('coop');
    expect(coopBoard.entries[0]?.wave).toBe(4);

    const weeklyBoard = (await mcp.toolbox.callTool('get_leaderboards', {
      board: 'weekly_trial',
    })) as { board: string; weekKey: string; levelId: string };
    expect(weeklyBoard.board).toBe('weekly_trial');
    expect(weeklyBoard.weekKey).toMatch(/^\d{4}-W\d{2}$/);
    expect(weeklyBoard.levelId).toBeTruthy();

    await mcp.close();
  });

  it('enforces strict input validation and surfaces errors cleanly via MCP isError', async () => {
    const mcp = new FreightFloorMcpServer();

    // Non-HTTP serverUrl rejected
    const badUrl = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'get_network_status',
        arguments: { serverUrl: 'file:///etc/passwd' },
      },
    });
    expect((badUrl?.result as { isError: boolean }).isError).toBe(true);

    // Calling observe_floor before join_warehouse returns isError: true
    const notJoined = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'observe_floor', arguments: {} },
    });
    expect((notJoined?.result as { isError: boolean }).isError).toBe(true);

    // start_commander_run requires exactly 3 trucks
    const badSquad = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'start_commander_run',
        arguments: {
          trucks: [{ chassis: 'speedster', strategy: 'Sprinter' }],
        },
      },
    });
    expect((badSquad?.result as { isError: boolean }).isError).toBe(true);

    // leave_warehouse is idempotent when disconnected
    const leaveRes = await mcp.toolbox.callTool('leave_warehouse', {});
    expect(leaveRes).toEqual({ ok: true, wasConnected: false });

    await mcp.close();
  });
});
