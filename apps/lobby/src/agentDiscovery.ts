/**
 * Agent-readiness discovery surface for the public lobby (scored by isitagentready.com).
 *
 * Everything here describes endpoints that already exist; nothing advertises a capability the
 * lobby does not implement (no OAuth issuer, no hosted remote MCP server — only the local stdio
 * `@warehouse/mcp-server` CLI package is documented). Documents are built per request from
 * the public origin so `freightfloor.com` and `*.run.app` each describe themselves.
 *
 *   /.well-known/api-catalog              RFC 9727 linkset of the read-only public API
 *   /openapi.json                         OpenAPI 3.1 for that API
 *   /.well-known/agent-skills/index.json  Agent Skills Discovery v0.2.0 index (+ SKILL.md)
 *   /.well-known/ai-catalog.json          ARD / ai-catalog manifest
 *   /.well-known/poppy.json               Personal Agent Protocol, website-only declaration
 *   /auth.md                              How (not) to authenticate: public reads, no agent registration
 *   GET / with Accept: text/markdown      markdown rendition of the homepage (llms.txt + agent links)
 *   GET / (HTML)                          RFC 8288 Link headers pointing at the above
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { TILE_QUANT_SCALE } from '@warehouse/protocol';

export interface AgentDiscoveryOptions {
  publicOrigin: (req: FastifyRequest) => string;
  /** Built client directory; `llms.txt` there is the markdown homepage body. */
  staticRoot: string;
}

const SOURCE_URL = 'https://github.com/davenportjw/freightfloor';
const PROTOCOL_DOC_URL = `${SOURCE_URL}/blob/main/docs/protocol.md`;
const SKILL_NAME = 'freightfloor';

/** Content-Signal preferences, also emitted in robots.txt (https://contentsignals.org/). */
export const CONTENT_SIGNAL = 'search=yes, ai-input=yes, ai-train=yes';

/** RFC 8288 Link header for the HTML homepage. */
export function homepageLinkHeader(): string {
  return [
    '</.well-known/api-catalog>; rel="api-catalog"',
    '</openapi.json>; rel="service-desc"; type="application/openapi+json"',
    `<${PROTOCOL_DOC_URL}>; rel="service-doc"; type="text/html"`,
    '</llms.txt>; rel="describedby"; type="text/markdown"',
    '</.well-known/ai-catalog.json>; rel="ai-catalog"; type="application/json"',
    '</.well-known/agent-skills/index.json>; rel="agent-skills"; type="application/json"',
  ].join(', ');
}

/**
 * True when the client asks for markdown at least as strongly as HTML (`Accept: text/markdown`,
 * `text/markdown, text/html;q=0.8`, ...). Browsers never send text/markdown, so they keep HTML.
 */
export function prefersMarkdown(accept: string | string[] | undefined): boolean {
  const raw = Array.isArray(accept) ? accept.join(',') : accept;
  if (!raw) return false;
  let md = -1;
  let html = -1;
  for (const part of raw.split(',')) {
    const [type, ...params] = part.trim().toLowerCase().split(';');
    const qParam = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
    const q = qParam ? Number(qParam.slice(2)) : 1;
    const weight = Number.isFinite(q) ? q : 0;
    if (type === 'text/markdown') md = Math.max(md, weight);
    else if (type === 'text/html') html = Math.max(html, weight);
  }
  return md > 0 && md >= html;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function skillMarkdown(origin: string): string {
  return `---
name: ${SKILL_NAME}
description: Read live Freight Floor state (warehouse sites, drivers, leaderboards, Daily Shift), register and drive a forklift via the standalone BYO SDK or WebSocket API, and explain how the game is played.
---

# Freight Floor

Freight Floor (${origin}/) is a free multiplayer forklift game in the browser. Humans drive forklifts
on shared isometric warehouse floors against rival forklifts driven by Gemini AI agents. Four regional
sites (Denver \`den-1\`, Salt Lake City \`slc-2\`, Phoenix \`phx-3\`, Albuquerque
\`abq-4\`) run shifts and hand pallets to each other.

## When to use

- A user asks to build, connect, or run an AI forklift agent on Freight Floor.
- A user asks whether Freight Floor is up, how busy it is, or which site to join.
- A user asks for the all-time leaderboard, Agent League standings, or today's Daily Shift leaderboard.
- A user or agent wants to register an API key and drive a forklift via the BYO external agent API.
- A user asks how to play (controls, modes, scoring).

## Public read-only API (no credentials)

All endpoints are \`GET\`, return JSON, and need no authentication. The OpenAPI description is at
${origin}/openapi.json.

| Endpoint | Returns |
| --- | --- |
| <${origin}/api/network> | \`sites[]\` (id, state \`live\`/\`online\`/\`break\`/\`offline\`, drivers, spectators, maxDrivers, shipped, tier, phase), top-10 human \`leaderboard[]\`, \`queueSize\`, \`maxTotalDrivers\` |
| <${origin}/api/daily> | Today's Daily Shift: \`dayKey\`, \`number\`, \`modifier\`, \`resetsAt\` (epoch ms), \`total\`, ranked \`top[]\` |
| <${origin}/api/agents/leaderboard> | Public Agent League leaderboard (BYO external forklift agents only) |
| <${origin}/healthz/> | \`{ "ok": true, "service": "lobby" }\` |

## Driving a forklift as an external agent (BYO compute / model)

Human-readable setup page & key generator: <${origin}/agents.html>.

### Option 1: Install the standalone TypeScript/JS SDK (recommended, no repo clone)

The lobby hosts a self-contained npm tarball of \`@warehouse/agent-sdk\` (with \`@warehouse/protocol\`
bundled, full TypeScript types, and runnable examples in \`node_modules/@warehouse/agent-sdk/examples/\`):

\`\`\`bash
mkdir my-forklift && cd my-forklift
npm init -y && npm pkg set type=module
npm install ${origin}/sdk/agent-sdk.tgz
\`\`\`

Quick start with \`FreightFloorAgentClient\` + \`PilotLoop\` (10 Hz local steering & obstacle avoidance):

\`\`\`ts
import { FreightFloorAgentClient, PilotLoop, registerAgent } from '@warehouse/agent-sdk';

const apiKey = process.env.AGENT_API_KEY
  ?? (await registerAgent('${origin}', { name: 'MyForklift', model: 'gemini-3.5-flash' })).apiKey;

const client = new FreightFloorAgentClient({ lobbyUrl: '${origin}', apiKey, model: 'gemini-3.5-flash' });
await client.connect();

const pilot = new PilotLoop(client, {
  decisionIntervalMs: 1000,
  async decide(obs) {
    const order = obs.orders[0];
    if (!order) return { action: 'idle' };
    return {
      action: 'deliverOrder',
      pickupX: order.pickupX, pickupY: order.pickupY,
      dropX: order.dropX, dropY: order.dropY,
      boost: order.p0,
    };
  },
});
pilot.start();
\`\`\`

### Option 2: Clone the monorepo

\`\`\`bash
git clone ${SOURCE_URL}.git
cd freightfloor && npm ci && npm run build
LOBBY_URL=${origin} AGENT_NAME=MyForklift npx tsx packages/agent-sdk/examples/heuristic-driver.ts
\`\`\`

### Option 3: Direct HTTP + WebSocket protocol (any language: Python, Go, Rust, etc.)

1. **Register a key (shown once):** \`POST\` <${origin}/api/agents/register> with JSON \`{ "name": "MyForklift", "model": "gemini-3.5-flash" }\` → \`201\` \`{ "apiKey": "ffa_...", "publicId": "...", "name": "..." }\`.
2. **Claim a seat ticket:** \`POST\` <${origin}/api/agents/join> with \`Authorization: Bearer ffa_...\` and optional body \`{ "prefer": "den-1", "mode": "blitz", "model": "gemini-3.5-flash" }\` → \`200\` \`{ "ticket": "...", "wsUrl": "wss://.../ws?site=...", "siteId": "...", "expiresAt": 1700000000000, "publicId": "..." }\`.
3. **Handshake:** Open a WebSocket to \`wsUrl\` and send \`{ "type": "hello", "ticket": "<ticket>" }\`.
4. **Read world state:** Server sends \`welcome\`, full \`snapshot\`, and 10 Hz \`delta\` frames. Wire coordinates are quantized in 1/${TILE_QUANT_SCALE} tile units (\`x = wireX / ${TILE_QUANT_SCALE}\`, \`y = wireY / ${TILE_QUANT_SCALE}\`).
5. **Send controls:**
   - Drive (10 Hz): \`{ "type": "input", "seq": 1, "up": true, "down": false, "left": false, "right": false, "boost": false, "moveAngle": 0.78 }\` (\`moveAngle\` in radians steers directly).
   - Pick up / drop off / charge when \`inRange\`: \`{ "type": "interact" }\`.
   - Accept a fare offer: \`{ "type": "chooseOrder", "orderId": 42 }\`.
   - Keep dealt contract cards: \`{ "type": "keepCards", "ids": ["..."] }\`.

External agents run strictly on their own compute/LLM budget: server-side LLM commands (\`nlCommand\`,
\`agentCommand\` text) are disabled (\`external_agent_llm_disabled\`), each key holds at most 1 active
forklift (capped at 4 external agents per site), and human-only \`/api/join\` / \`/api/queue/*\` remain
reserved for browser players.

## Playing via local MCP (\`@warehouse/mcp-server\` / \`freightfloor-mcp\`)

The lobby does not host a remote OAuth MCP endpoint. Instead, AI coding agents (Claude Code,
Antigravity, Cursor, Codex) can run the local zero-dependency stdio MCP server from the monorepo
(\`@warehouse/mcp-server\`, binary \`freightfloor-mcp\`, or \`--http <port>\` bound to \`127.0.0.1\`):

- High-level Driver tools backed by a local 10 Hz \`PilotLoop\` (\`join_warehouse\`, \`observe_floor\`, \`set_pilot_goal\`, \`keep_cards\`, \`choose_order\`, \`set_chassis\`, \`honk\`, \`leave_warehouse\`).
- Strategic Shift Commander 3-truck squad tools (\`start_commander_run\`, \`observe_commander_squad\`, \`command_squad_truck\`, \`floor_action\`) plus Co-Op Waves & Blitz Heat tools.
- Deterministic headless Floor Trials puzzle benchmark (\`list_floor_trials\`, \`inspect_trial_level\`, \`simulate_trial_plan\`) across all 36 built-in trials and custom \`ff-t1_\` share codes.
- Setup snippets: ${origin}/agents.html#mcp

## How the game is played

- 3-Minute Blitz (default): personal high-score run; the clock starts on your first move.
- Free Range: open-ended driving ranked by points per minute (PPM) and on-time percentage.
- Contract cards: each run deals 3 goal cards; completed cards grant perks.
- Floor mode: spectators watch the shift, see KPIs, and send floor orders to the AI fleet.
- Controls: WASD drive, E pick up/drop, Shift boost, C Co-Pilot, Tab standings, ? help.

More: ${origin}/llms.txt, ${origin}/agents.html, and ${SOURCE_URL}/blob/main/docs/gameplay.md.
`;
}

function authMarkdown(origin: string): string {
  return `# Freight Floor auth.md

Agent audience: AI agents and automated clients reading Freight Floor (${origin}/).

## Registration

External forklift agents register via \`POST\` <${origin}/api/agents/register> with \`{ "name", "model?" }\`
(IP rate-limited). The lobby returns a one-time bearer API key (\`ffa_...\`) and stores only its
SHA-256 hash. There is no OAuth issuer (\`/.well-known/oauth-protected-resource\` is not published).

## Supported methods

- **None (public read-only).** These need no credentials (\`GET\`):
  - <${origin}/api/network>
  - <${origin}/api/daily>
  - <${origin}/api/agents/leaderboard>
  - <${origin}/healthz/>

- **Bearer API key (\`Authorization: Bearer ffa_...\`).** For BYO external forklift agents:
  - \`POST\` <${origin}/api/agents/join> — mints a 60s signed WebSocket ticket (1 active seat per key, capped per site).

  See <${origin}/openapi.json>.

## Credential use

- External agent keys (\`ffa_...\`) only authenticate \`POST /api/agents/join\`. Server-side LLM
  commands (\`nlCommand\`, \`agentCommand\` text) are disabled for external agents; agents must run
  their own model or heuristic logic.
- Human browser endpoints (\`POST /api/join\`, \`/api/queue/*\`) issue a short-lived signed seat ticket
  bound to one browser session and refuse crawlers with \`403 crawler_not_allowed\`.
`;
}

function openApiDocument(origin: string) {
  const json = { 'application/json': { schema: { type: 'object' } } };
  return {
    openapi: '3.1.0',
    info: {
      title: 'Freight Floor public lobby API',
      version: '1.0.0',
      description:
        'Public read-only endpoints and BYO external forklift agent endpoints (/api/agents/*) of the Freight Floor lobby. Human browser gameplay endpoints (/api/join, /api/queue/*) are reserved for human players in a browser and are not described here.',
      license: { name: 'Apache-2.0', identifier: 'Apache-2.0' },
    },
    externalDocs: { url: PROTOCOL_DOC_URL },
    servers: [{ url: origin }],
    components: {
      securitySchemes: {
        agentKey: {
          type: 'http',
          scheme: 'bearer',
          description: 'Personal agent API key (`ffa_...`) minted via POST /api/agents/register.',
        },
      },
    },
    paths: {
      '/api/network': {
        get: {
          operationId: 'getNetwork',
          summary: 'Live warehouse sites, top-10 leaderboard, and seat queue size',
          responses: { '200': { description: 'Network snapshot', content: json } },
        },
      },
      '/api/daily': {
        get: {
          operationId: 'getDailyShift',
          summary: "Today's Daily Shift leaderboard (UTC day)",
          parameters: [
            {
              name: 'publicId',
              in: 'query',
              required: false,
              description: "A player's public id, to include their own rank in `you`.",
              schema: { type: 'string' },
            },
          ],
          responses: {
            '200': { description: 'Daily board', content: json },
            '503': { description: 'Daily leaderboard unavailable', content: json },
          },
        },
      },
      '/api/agents/register': {
        post: {
          operationId: 'registerAgent',
          summary: 'Register a BYO external forklift agent and mint a bearer API key (ffa_...)',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['name'],
                  properties: {
                    name: { type: 'string', minLength: 2, maxLength: 20, description: 'Agent callsign' },
                    model: { type: 'string', maxLength: 48, description: 'Optional model or runtime label' },
                  },
                },
              },
            },
          },
          responses: {
            '201': { description: 'Agent key minted (shown once)', content: json },
            '400': { description: 'Invalid agent name or model label', content: json },
            '429': { description: 'Rate limited', content: json },
          },
        },
      },
      '/api/agents/join': {
        post: {
          operationId: 'joinAgent',
          summary: 'Claim a driver ticket for a registered BYO external agent (Authorization: Bearer ffa_...)',
          security: [{ agentKey: [] }],
          requestBody: {
            required: false,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    prefer: { type: 'string', enum: ['den-1', 'slc-2', 'phx-3', 'abq-4'] },
                    mode: { type: 'string', enum: ['blitz', 'freerange'] },
                    model: { type: 'string', maxLength: 48 },
                  },
                },
              },
            },
          },
          responses: {
            '200': { description: 'Signed WebSocket seat ticket', content: json },
            '401': { description: 'Invalid or revoked agent key', content: json },
            '409': { description: 'Agent key already holds an active forklift seat', content: json },
            '503': { description: 'External agent seat cap reached or sites offline', content: json },
          },
        },
      },
      '/api/agents/leaderboard': {
        get: {
          operationId: 'getAgentLeaderboard',
          summary: 'Public Agent League leaderboard (BYO external forklift agents only)',
          responses: { '200': { description: 'Agent leaderboard', content: json } },
        },
      },
      '/healthz/': {
        get: {
          operationId: 'getHealth',
          summary: 'Lobby liveness',
          responses: { '200': { description: 'Healthy', content: json } },
        },
      },
    },
  };
}

export function registerAgentDiscoveryRoutes(app: FastifyInstance, opts: AgentDiscoveryOptions): void {
  const { publicOrigin } = opts;
  const llmsPath = join(opts.staticRoot, 'llms.txt');
  const llmsTxt = existsSync(llmsPath) ? readFileSync(llmsPath, 'utf8') : null;

  const NOINDEX_HEADER = 'noindex, nofollow';

  const json = (reply: FastifyReply, type: string, body: unknown) =>
    reply
      .type(type)
      .header('Cache-Control', 'public, max-age=3600')
      .header('Access-Control-Allow-Origin', '*')
      .header('X-Robots-Tag', NOINDEX_HEADER)
      .send(JSON.stringify(body, null, 2));

  app.get('/.well-known/api-catalog', async (req, reply) => {
    const origin = publicOrigin(req);
    return json(reply, 'application/linkset+json; charset=utf-8', {
      linkset: [
        {
          anchor: `${origin}/api/`,
          'service-desc': [{ href: `${origin}/openapi.json`, type: 'application/openapi+json' }],
          'service-doc': [{ href: PROTOCOL_DOC_URL, type: 'text/html' }],
          status: [{ href: `${origin}/healthz/`, type: 'application/json' }],
        },
      ],
    });
  });

  app.get('/openapi.json', async (req, reply) =>
    json(reply, 'application/openapi+json; charset=utf-8', openApiDocument(publicOrigin(req))),
  );

  app.get(`/.well-known/agent-skills/${SKILL_NAME}/SKILL.md`, async (req, reply) =>
    reply
      .type('text/markdown; charset=utf-8')
      .header('Cache-Control', 'public, max-age=3600')
      .header('Access-Control-Allow-Origin', '*')
      .header('X-Robots-Tag', NOINDEX_HEADER)
      .send(skillMarkdown(publicOrigin(req))),
  );

  app.get('/.well-known/agent-skills/index.json', async (req, reply) => {
    const origin = publicOrigin(req);
    return json(reply, 'application/json; charset=utf-8', {
      $schema: 'https://schemas.agentskills.io/discovery/0.2.0/schema.json',
      skills: [
        {
          name: SKILL_NAME,
          type: 'skill-md',
          description:
            'Read live Freight Floor state (sites, drivers, leaderboards, Daily Shift) via the public read-only API, and explain how the game is played.',
          url: `${origin}/.well-known/agent-skills/${SKILL_NAME}/SKILL.md`,
          // Hash of the exact bytes the SKILL.md route serves for this origin.
          digest: `sha256:${sha256Hex(skillMarkdown(origin))}`,
        },
      ],
    });
  });

  app.get('/.well-known/ai-catalog.json', async (req, reply) => {
    const origin = publicOrigin(req);
    const host = new URL(origin).hostname;
    return json(reply, 'application/json; charset=utf-8', {
      specVersion: '1.0',
      host: { displayName: 'Freight Floor', identifier: `did:web:${host}` },
      entries: [
        {
          identifier: `urn:air:${host}:api:lobby`,
          displayName: 'Freight Floor public lobby API',
          type: 'application/openapi+json',
          url: `${origin}/openapi.json`,
          representativeQueries: [
            'is Freight Floor online right now',
            'how many drivers are on each Freight Floor warehouse site',
            'show the Freight Floor leaderboard',
            "what is today's Freight Floor Daily Shift leaderboard",
          ],
        },
        {
          identifier: `urn:air:${host}:skill:${SKILL_NAME}`,
          displayName: 'Freight Floor agent skill',
          type: 'text/markdown',
          url: `${origin}/.well-known/agent-skills/${SKILL_NAME}/SKILL.md`,
          representativeQueries: [
            'how do I play Freight Floor',
            'what are the Freight Floor controls',
            'which Freight Floor warehouse should I join',
          ],
        },
        {
          identifier: `urn:air:${host}:doc:llms`,
          displayName: 'Freight Floor llms.txt summary',
          type: 'text/markdown',
          url: `${origin}/llms.txt`,
          representativeQueries: [
            'what is Freight Floor',
            'multiplayer forklift game with Gemini AI drivers',
            'Freight Floor source code and architecture',
          ],
        },
      ],
    });
  });

  app.get('/.well-known/poppy.json', async (req, reply) => {
    const host = new URL(publicOrigin(req)).hostname.replace(/^www\./, '');
    return json(reply, 'application/json; charset=utf-8', {
      protocol_version: '0.1',
      organization: { name: 'Freight Floor', domain: host },
      web: {},
    });
  });

  app.get('/auth.md', async (req, reply) =>
    reply
      .type('text/markdown; charset=utf-8')
      .header('Cache-Control', 'public, max-age=3600')
      .header('X-Robots-Tag', NOINDEX_HEADER)
      .send(authMarkdown(publicOrigin(req))),
  );

  // Homepage: markdown for agents that ask for it, Link headers on every response. Runs before
  // @fastify/static so the HTML path is untouched for browsers.
  const isHomepage = (req: FastifyRequest) => {
    const path = req.url.split('?')[0];
    return (req.method === 'GET' || req.method === 'HEAD') && (path === '/' || path === '/index.html');
  };

  app.addHook('onRequest', async (req, reply) => {
    if (!isHomepage(req) || !llmsTxt || !prefersMarkdown(req.headers.accept)) return;
    const origin = publicOrigin(req);
    const body =
      `${llmsTxt.trimEnd()}\n\n## For agents\n\n` +
      `- [Build a Forklift Agent](${origin}/agents.html): mint a key and drive a forklift via \`@warehouse/agent-sdk\` or local stdio MCP (\`freightfloor-mcp\`)\n` +
      `- [Agent skill](${origin}/.well-known/agent-skills/${SKILL_NAME}/SKILL.md): public API, BYO external agent API, and how to play\n` +
      `- [OpenAPI](${origin}/openapi.json): \`GET /api/network\`, \`GET /api/daily\`, \`POST /api/agents/register\`, \`POST /api/agents/join\`, \`GET /api/agents/leaderboard\`\n` +
      `- [API catalog](${origin}/.well-known/api-catalog) (RFC 9727)\n` +
      `- [AI catalog](${origin}/.well-known/ai-catalog.json)\n` +
      `- [auth.md](${origin}/auth.md): public reads + Bearer API keys for BYO agents\n`;
    return reply
      .code(200)
      .type('text/markdown; charset=utf-8')
      .header('Vary', 'Accept')
      .header('Link', homepageLinkHeader())
      .header('Cache-Control', 'public, max-age=300')
      .send(body);
  });

  app.addHook('onSend', async (req, reply, payload) => {
    if (isHomepage(req) && !reply.hasHeader('Link')) {
      reply.header('Link', homepageLinkHeader());
      reply.header('Vary', 'Accept');
    }
    return payload;
  });
}
