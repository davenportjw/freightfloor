/**
 * Zero-cost heuristic forklift driver using @warehouse/agent-sdk.
 *
 * Usage:
 *   LOBBY_URL=https://freightfloor.com AGENT_NAME=GreedyFork npx tsx packages/agent-sdk/examples/heuristic-driver.ts
 *   # Or reuse a previously minted key:
 *   LOBBY_URL=http://127.0.0.1:8080 AGENT_API_KEY=ffa_... npx tsx packages/agent-sdk/examples/heuristic-driver.ts
 */
import {
  FreightFloorAgentClient,
  PilotLoop,
  registerAgent,
  type AgentDecision,
  type FloorObservation,
} from '../src/index.js';

function decideGreedy(obs: FloorObservation): AgentDecision {
  const self = obs.self;
  if (!self) return { action: 'idle' };

  if (obs.dealtCards.length > 0) {
    return { action: 'keepCards', cardIds: obs.dealtCards.slice(0, 3), reason: 'keep dealt cards' };
  }

  // Recharge before battery runs dry (or finish charging once parked on a charger).
  if ((self.humanCharging && self.battery < 85) || (self.cargoCount === 0 && self.battery < 22)) {
    return { action: 'charge', reason: `recharge (${Math.round(self.battery)}%)` };
  }

  // If carrying cargo and server gave a drop/stow guide, deliver it immediately.
  if (self.cargoCount > 0 && self.guide?.kind === 'drop' && self.guide.x !== undefined && self.guide.y !== undefined) {
    return {
      action: 'driveTo',
      x: self.guide.x,
      y: self.guide.y,
      boost: self.battery > 30,
      reason: self.guide.stow ? 'stow carried pallet' : 'deliver carried pallet',
    };
  }

  // Pick the highest value-per-distance open order (favoring P0 urgent orders).
  if (obs.orders.length > 0) {
    let best = obs.orders[0];
    let bestScore = -Infinity;
    for (const o of obs.orders) {
      const dist = Math.hypot(o.pickupX - self.x, o.pickupY - self.y) + 1;
      const score = (o.value * (o.p0 ? 1.5 : 1)) / dist;
      if (score > bestScore) {
        bestScore = score;
        best = o;
      }
    }
    return {
      action: 'deliverOrder',
      orderId: typeof best.id === 'number' ? best.id : undefined,
      pickupX: best.pickupX,
      pickupY: best.pickupY,
      dropX: best.dropX,
      dropY: best.dropY,
      boost: best.p0,
      reason: `order ${best.id}`,
    };
  }

  return { action: 'idle', reason: 'waiting for orders' };
}

async function main(): Promise<void> {
  const lobbyUrl = process.env.LOBBY_URL ?? 'http://127.0.0.1:8080';
  let apiKey = process.env.AGENT_API_KEY;
  if (!apiKey) {
    const reg = await registerAgent(lobbyUrl, {
      name: process.env.AGENT_NAME ?? 'GreedyFork',
      model: 'heuristic-greedy-v1',
    });
    apiKey = reg.apiKey;
    console.log(`Registered agent "${reg.name}" (${reg.publicId}). Save AGENT_API_KEY=${apiKey}`);
  }

  let pilot: PilotLoop | null = null;
  const client = new FreightFloorAgentClient({
    lobbyUrl,
    apiKey,
    model: 'heuristic-greedy-v1',
    onErrorFrame: (e) => console.error(`[site error] ${e.code}: ${e.message}`),
    onRunEvicted: (summary) => {
      console.log(
        `Run ended (${summary.reason}): ${summary.pts} pts, ${summary.shipped} deliveries, best streak ${summary.bestStreak}`,
      );
      pilot?.stop();
      client.close();
    },
  });
  const joined = await client.connect();
  console.log(`Connected to ${joined.siteId} as ${joined.name}`);

  pilot = new PilotLoop(client, {
    decide: decideGreedy,
    decisionIntervalMs: 500,
    steeringIntervalMs: 100,
  });
  pilot.start();

  process.on('SIGINT', () => {
    pilot?.stop();
    client.close();
    process.exit(0);
  });
}

void main();
