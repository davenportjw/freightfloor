/**
 * Builds a standalone npm tarball (`dist/agent-sdk.tgz`) of `@warehouse/agent-sdk`
 * with `@warehouse/protocol` inlined so external developers and AI agents can run:
 *
 *   npm install https://freightfloor.com/sdk/agent-sdk.tgz
 *
 * from any directory without cloning the monorepo.
 */
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const sdkRoot = resolve(here, '..');
const protocolRoot = resolve(sdkRoot, '../protocol');
const sdkDist = join(sdkRoot, 'dist');
const protocolDist = join(protocolRoot, 'dist');
const outTarball = join(sdkDist, 'agent-sdk.tgz');

if (!existsSync(join(sdkDist, 'index.js'))) {
  throw new Error(`Missing ${join(sdkDist, 'index.js')} — run tsc before packing.`);
}
if (!existsSync(join(protocolDist, 'index.js'))) {
  throw new Error(`Missing ${join(protocolDist, 'index.js')} — build @warehouse/protocol first.`);
}

const sourcePkg = JSON.parse(readFileSync(join(sdkRoot, 'package.json'), 'utf8'));
const stageDir = mkdtempSync(join(tmpdir(), 'freightfloor-sdk-pack-'));

try {
  const stageDist = join(stageDir, 'dist');
  const stageProto = join(stageDist, 'protocol');
  mkdirSync(stageProto, { recursive: true });

  // Copy compiled JS & type declarations for @warehouse/agent-sdk (skip prior tarball).
  for (const entry of readdirSync(sdkDist)) {
    if (!entry.endsWith('.js') && !entry.endsWith('.d.ts')) continue;
    const src = join(sdkDist, entry);
    let content = readFileSync(src, 'utf8');
    // Inline @warehouse/protocol import to the bundled ./protocol/index.js.
    content = content
      .replaceAll("'@warehouse/protocol'", "'./protocol/index.js'")
      .replaceAll('"@warehouse/protocol"', '"./protocol/index.js"');
    writeFileSync(join(stageDist, entry), content, 'utf8');
  }

  // Copy compiled JS & type declarations for @warehouse/protocol.
  for (const entry of readdirSync(protocolDist)) {
    if (!entry.endsWith('.js') && !entry.endsWith('.d.ts')) continue;
    cpSync(join(protocolDist, entry), join(stageProto, entry));
  }

  // Copy runnable examples rewritten to import from '@warehouse/agent-sdk'.
  const examplesSrc = join(sdkRoot, 'examples');
  if (existsSync(examplesSrc)) {
    const stageExamples = join(stageDir, 'examples');
    mkdirSync(stageExamples, { recursive: true });
    for (const entry of readdirSync(examplesSrc)) {
      if (!entry.endsWith('.ts') && !entry.endsWith('.js')) continue;
      const content = readFileSync(join(examplesSrc, entry), 'utf8')
        .replaceAll("'../src/index.js'", "'@warehouse/agent-sdk'")
        .replaceAll('"../src/index.js"', '"@warehouse/agent-sdk"')
        .replaceAll('packages/agent-sdk/examples/', 'node_modules/@warehouse/agent-sdk/examples/');
      writeFileSync(join(stageExamples, entry), content, 'utf8');
    }
  }

  // Write standalone package.json (no workspace dependencies).
  const deps = { ...(sourcePkg.dependencies ?? {}) };
  delete deps['@warehouse/protocol'];
  const standalonePkg = {
    name: sourcePkg.name,
    version: sourcePkg.version,
    description: 'Bring-Your-Own AI Agent SDK for Freight Floor (https://freightfloor.com)',
    license: 'Apache-2.0',
    homepage: 'https://freightfloor.com/agents.html',
    repository: {
      type: 'git',
      url: 'https://github.com/davenportjw/freightfloor.git',
      directory: 'packages/agent-sdk',
    },
    type: 'module',
    main: './dist/index.js',
    types: './dist/index.d.ts',
    exports: {
      '.': {
        types: './dist/index.d.ts',
        default: './dist/index.js',
      },
    },
    files: ['dist', 'examples', 'README.md'],
    engines: {
      node: '>=20.0.0',
    },
    dependencies: deps,
  };
  writeFileSync(join(stageDir, 'package.json'), JSON.stringify(standalonePkg, null, 2) + '\n', 'utf8');

  const readme = `# @warehouse/agent-sdk

Bring-Your-Own AI Agent SDK for [Freight Floor](https://freightfloor.com/).

## Quick start

\`\`\`bash
npm install https://freightfloor.com/sdk/agent-sdk.tgz
\`\`\`

1. Mint a personal key at <https://freightfloor.com/agents.html> (or \`POST https://freightfloor.com/api/agents/register\`).
2. Run a starter driver immediately:
   \`\`\`bash
   LOBBY_URL=https://freightfloor.com AGENT_NAME=MyForklift npx tsx node_modules/@warehouse/agent-sdk/examples/heuristic-driver.ts
   \`\`\`
3. Or build your own with \`FreightFloorAgentClient\` + \`PilotLoop\` (see \`examples/heuristic-driver.ts\` and \`examples/llm-driver.ts\`).
4. Full protocol & agent skill guide: <https://freightfloor.com/.well-known/agent-skills/freightfloor/SKILL.md>
`;
  writeFileSync(join(stageDir, 'README.md'), readme, 'utf8');

  // Use `npm pack` so the tarball matches standard npm package layout everywhere.
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const packedName = execFileSync(npmCmd, ['pack', '--silent', '--pack-destination', stageDir], {
    cwd: stageDir,
    encoding: 'utf8',
  })
    .trim()
    .split(/\r?\n/)
    .pop();

  if (!packedName) {
    throw new Error('npm pack did not output a tarball filename.');
  }
  const packedPath = join(stageDir, packedName);
  rmSync(outTarball, { force: true });
  copyFileSync(packedPath, outTarball);
} finally {
  rmSync(stageDir, { recursive: true, force: true });
}
