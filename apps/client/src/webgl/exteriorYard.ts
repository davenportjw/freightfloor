/**
 * Living Exterior Distribution Yard & Camera-Cutaway Architectural Perimeter (`ExteriorYard3D`):
 * - In **Iso view**, surrounds the playable warehouse slab with a weathered asphalt distribution
 *   yard (procedural diffuse + roughness textures), painted truck parking bays, concrete curbs,
 *   camera-cutaway perimeter retaining walls + steel H-columns, and textured instanced yard props:
 *   corrugated steel 40 ft shipping containers (vertical ribs, corner castings, weathered bottom
 *   grime, stenciled serial numbers), riveted galvanized bulk silos, jersey barriers, yellow
 *   safety bollards, dusk-blooming exterior floodlight poles, and regional landmarks.
 * - In **Chase & Cab views** (`!isIso`), hides the outdoor asphalt/road markings & outdoor yard
 *   completely (`outdoorGroup.visible = false`) and swaps in a clean concrete **`interiorApronMesh`**
 *   matching the warehouse floor slab inside `CabBackdrop`'s `±5.5 m` / `±16 m` enclosure walls so
 *   no outdoor road or asphalt stripes ever appear indoors under the roof trusses!
 */
import * as THREE from 'three';
import { getCanonicalBaseSiteId, type BaseSiteId } from '@warehouse/protocol';
import { getSiteTheme, type WorldMap } from '@warehouse/sim';
import { TILE_M } from '../render/liftGeometry.js';
import { parseColor } from '../fpv/boxSink.js';
import { getSiteVisuals } from '../render/scenery.js';
import { createBeveledBoxGeometry } from './bevelGeo.js';
import {
  CAB_BACKDROP_PAD_X_M,
  CAB_BACKDROP_PAD_Z_M,
  type ShiftLightingState,
} from './environment.js';

/** Re-exported single source of truth from `environment.ts` for Chase/Cab enclosure setbacks (m). */
export const CAB_ENCLOSURE_PAD_X_M = CAB_BACKDROP_PAD_X_M;
export const CAB_ENCLOSURE_PAD_Z_M = CAB_BACKDROP_PAD_Z_M;

export type ExteriorYardMapLike = Pick<WorldMap, 'w' | 'h'> &
  Partial<Pick<WorldMap, 'bays' | 'westDocks'>>;

export interface YardPalette {
  asphaltBase: string;
  asphaltDark: string;
  asphaltLight: string;
  curbHex: string;
  wallHex: string;
  wallTrimHex: string;
  columnHex: string;
  stripeHex: string;
  containerPalette: readonly string[];
  accentPropHex: string;
  secondaryPropHex: string;
}

const SITE_YARD_PALETTES: Readonly<Record<BaseSiteId, YardPalette>> = {
  'den-1': {
    asphaltBase: '#454e5a',
    asphaltDark: '#363e49',
    asphaltLight: '#586371',
    curbHex: '#94a3b8',
    wallHex: '#cbd5e1',
    wallTrimHex: '#64748b',
    columnHex: '#334155',
    stripeHex: '#e2e8f0',
    containerPalette: ['#1d4ed8', '#b91c1c', '#047857', '#d97706', '#334155'],
    accentPropHex: '#1e4e3a',
    secondaryPropHex: '#cbd5e1',
  },
  'slc-2': {
    asphaltBase: '#424e4a',
    asphaltDark: '#333f3b',
    asphaltLight: '#55655f',
    curbHex: '#9aa8a0',
    wallHex: '#d4e2d8',
    wallTrimHex: '#5b7565',
    columnHex: '#2f4539',
    stripeHex: '#e2efe7',
    containerPalette: ['#047857', '#0f766e', '#92400e', '#1e40af', '#475569'],
    accentPropHex: '#15803d',
    secondaryPropHex: '#78350f',
  },
  'phx-3': {
    asphaltBase: '#4a4a4d',
    asphaltDark: '#3c3b3e',
    asphaltLight: '#605e61',
    curbHex: '#a8a29e',
    wallHex: '#d5e0ec',
    wallTrimHex: '#475569',
    columnHex: '#1e3a5f',
    stripeHex: '#bae6fd',
    containerPalette: ['#0369a1', '#1e293b', '#0891b2', '#475569', '#0f766e'],
    accentPropHex: '#0c4a6e',
    secondaryPropHex: '#b45309',
  },
  'abq-4': {
    asphaltBase: '#574c45',
    asphaltDark: '#473d37',
    asphaltLight: '#6d5f56',
    curbHex: '#b89f8d',
    wallHex: '#e0cab6',
    wallTrimHex: '#9a5b3b',
    columnHex: '#5c3a28',
    stripeHex: '#fef3c7',
    containerPalette: ['#b45309', '#0f766e', '#991b1b', '#78350f', '#44403c'],
    accentPropHex: '#b45309',
    secondaryPropHex: '#9a3412',
  },
};

export function yardPaletteForSite(siteId?: string): YardPalette {
  const baseSite = getCanonicalBaseSiteId(getSiteTheme(siteId ?? 'den-1').id);
  return SITE_YARD_PALETTES[baseSite];
}

export interface PerimeterCutawayMask {
  north: boolean;
  south: boolean;
  west: boolean;
  east: boolean;
}

/**
 * Pure helper deciding which perimeter retaining walls stay raised in Iso view so camera-facing
 * walls cut away cleanly and never block forklifts or dock bays.
 */
export function computePerimeterCutaway(
  camRot: number,
  isIso: boolean,
): PerimeterCutawayMask {
  if (!isIso) {
    return { north: false, south: false, west: false, east: false };
  }
  const yaw = (Number.isFinite(camRot) ? camRot : 0) + Math.PI / 4;
  const camDirX = Math.sin(yaw);
  const camDirZ = Math.cos(yaw);
  return {
    north: camDirZ >= -0.15,
    south: camDirZ <= 0.15,
    west: camDirX >= -0.15,
    east: camDirX <= 0.15,
  };
}

export type YardPropFinish = 'matte' | 'satin' | 'metal' | 'emissive' | 'container' | 'silo';

export interface BoxInstanceSpec {
  x: number;
  y: number;
  z: number;
  sx: number;
  sy: number;
  sz: number;
  rotY?: number;
  rotX?: number;
  rotZ?: number;
  hex: string;
  finish: YardPropFinish;
  /** Semantic tag for testability & separation of road markings vs structures. */
  kind?: 'stripe' | 'curb' | 'container' | 'barrier' | 'lamp' | 'landmark';
}

export interface CylInstanceSpec {
  x: number;
  y: number;
  z: number;
  r: number;
  h: number;
  hex: string;
  finish: YardPropFinish;
  kind?: 'bollard' | 'lamp' | 'silo' | 'landmark';
}

function detHash(n: number): number {
  let h = Math.imul(n | 0, 374761393) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Paint seamless 512×512 weathered asphalt color + roughness canvases for the Iso exterior yard. */
function createAsphaltTextures(pal: YardPalette): {
  colorTex: THREE.CanvasTexture | null;
  roughTex: THREE.CanvasTexture | null;
} {
  if (typeof document === 'undefined') return { colorTex: null, roughTex: null };
  const S = 512;
  const cCv = document.createElement('canvas');
  cCv.width = S;
  cCv.height = S;
  const cg = cCv.getContext('2d');

  const rCv = document.createElement('canvas');
  rCv.width = S;
  rCv.height = S;
  const rg = rCv.getContext('2d');

  if (cg && rg) {
    cg.fillStyle = pal.asphaltBase;
    cg.fillRect(0, 0, S, S);
    rg.fillStyle = 'rgb(218,218,218)';
    rg.fillRect(0, 0, S, S);

    for (let i = 0; i < 64; i++) {
      const x = detHash(i * 7 + 1) * S;
      const y = detHash(i * 13 + 3) * S;
      const r = 18 + detHash(i * 19 + 5) * 44;
      const dark = detHash(i * 23 + 7) > 0.48;
      cg.fillStyle = dark ? pal.asphaltDark : pal.asphaltLight;
      cg.globalAlpha = 0.14;
      for (const ox of [-S, 0, S]) {
        for (const oy of [-S, 0, S]) {
          if (x + ox + r < 0 || x + ox - r > S || y + oy + r < 0 || y + oy - r > S) continue;
          cg.beginPath();
          cg.arc(x + ox, y + oy, r, 0, Math.PI * 2);
          cg.fill();
        }
      }
      rg.fillStyle = dark ? 'rgb(192,192,192)' : 'rgb(236,236,236)';
      rg.globalAlpha = 0.22;
      rg.beginPath();
      rg.arc(x, y, r, 0, Math.PI * 2);
      rg.fill();
    }

    cg.globalAlpha = 0.22;
    for (let i = 0; i < 1600; i++) {
      const x = detHash(i * 11 + 101) * S;
      const y = detHash(i * 17 + 203) * S;
      const sz = 1 + (i % 2);
      cg.fillStyle = i % 3 === 0 ? '#cbd5e1' : '#0f172a';
      cg.fillRect(x, y, sz, sz);
    }

    cg.globalAlpha = 0.34;
    cg.strokeStyle = '#1e242b';
    cg.lineWidth = 2;
    cg.beginPath();
    cg.moveTo(0, S * 0.5);
    cg.lineTo(S, S * 0.5);
    cg.moveTo(S * 0.5, 0);
    cg.lineTo(S * 0.5, S);
    cg.stroke();
    cg.globalAlpha = 1;
    rg.globalAlpha = 1;
  }

  const colorTex = new THREE.CanvasTexture(cCv);
  colorTex.colorSpace = THREE.SRGBColorSpace;
  colorTex.wrapS = THREE.RepeatWrapping;
  colorTex.wrapT = THREE.RepeatWrapping;
  colorTex.anisotropy = 4;
  colorTex.needsUpdate = true;

  const roughTex = new THREE.CanvasTexture(rCv);
  roughTex.colorSpace = THREE.NoColorSpace;
  roughTex.wrapS = THREE.RepeatWrapping;
  roughTex.wrapT = THREE.RepeatWrapping;
  roughTex.anisotropy = 4;
  roughTex.needsUpdate = true;

  return { colorTex, roughTex };
}

/**
 * Paint procedural corrugated 40 ft shipping container diffuse + bump maps (vertical steel ribs,
 * top/bottom structural rails, weathered lower rust streaks, and stenciled unit markings).
 * Base tint is neutral light grey so per-instance `setColorAt` liveries tint it richly!
 */
function createContainerTextures(): {
  colorTex: THREE.CanvasTexture | null;
  bumpTex: THREE.CanvasTexture | null;
} {
  if (typeof document === 'undefined') return { colorTex: null, bumpTex: null };
  const W = 256;
  const H = 128;
  const cCv = document.createElement('canvas');
  cCv.width = W;
  cCv.height = H;
  const cg = cCv.getContext('2d');

  const bCv = document.createElement('canvas');
  bCv.width = W;
  bCv.height = H;
  const bg = bCv.getContext('2d');

  if (cg && bg) {
    cg.fillStyle = '#e5e7eb';
    cg.fillRect(0, 0, W, H);
    bg.fillStyle = 'rgb(128,128,128)';
    bg.fillRect(0, 0, W, H);

    // Corrugated vertical steel panels (24 trapezoidal ribs across side wall).
    const ribs = 24;
    const step = W / ribs;
    for (let i = 0; i < ribs; i++) {
      const x = i * step;
      cg.fillStyle = 'rgba(15,23,42,0.18)';
      cg.fillRect(x, 10, step * 0.38, H - 20);
      cg.fillStyle = 'rgba(255,255,255,0.14)';
      cg.fillRect(x + step * 0.42, 10, step * 0.36, H - 20);

      bg.fillStyle = 'rgb(64,64,64)';
      bg.fillRect(x, 10, step * 0.40, H - 20);
      bg.fillStyle = 'rgb(212,212,212)';
      bg.fillRect(x + step * 0.42, 10, step * 0.42, H - 20);
    }

    // Structural top/bottom header beams & corner vertical posts.
    cg.fillStyle = 'rgba(15,23,42,0.28)';
    cg.fillRect(0, 0, W, 10);
    cg.fillRect(0, H - 10, W, 10);
    cg.fillRect(0, 0, 8, H);
    cg.fillRect(W - 8, 0, 8, H);

    // Subtle lower-skirt weathering / rust grime gradient.
    const rustGrad = cg.createLinearGradient(0, H * 0.65, 0, H);
    rustGrad.addColorStop(0.0, 'rgba(92,48,24,0.0)');
    rustGrad.addColorStop(1.0, 'rgba(92,48,24,0.34)');
    cg.fillStyle = rustGrad;
    cg.fillRect(0, H * 0.65, W, H * 0.35);

    // Crisp stenciled white freight serial markings & door lock bars.
    cg.fillStyle = 'rgba(248,250,252,0.85)';
    cg.fillRect(18, 22, 46, 5);
    cg.fillRect(18, 31, 30, 3);
    cg.fillRect(W - 44, 22, 24, 14);
    cg.fillStyle = 'rgba(15,23,42,0.45)';
    cg.fillRect(W - 40, 26, 16, 6);
  }

  const colorTex = new THREE.CanvasTexture(cCv);
  colorTex.colorSpace = THREE.SRGBColorSpace;
  colorTex.anisotropy = 4;
  colorTex.needsUpdate = true;

  const bumpTex = new THREE.CanvasTexture(bCv);
  bumpTex.colorSpace = THREE.NoColorSpace;
  bumpTex.anisotropy = 4;
  bumpTex.needsUpdate = true;

  return { colorTex, bumpTex };
}

/**
 * Paint procedural bolted galvanized steel silo texture (horizontal bolted sheet rings, vertical
 * seam rivets, subtle rain streaks, and safety band).
 */
function createSiloTextures(): {
  colorTex: THREE.CanvasTexture | null;
  bumpTex: THREE.CanvasTexture | null;
} {
  if (typeof document === 'undefined') return { colorTex: null, bumpTex: null };
  const W = 256;
  const H = 256;
  const cCv = document.createElement('canvas');
  cCv.width = W;
  cCv.height = H;
  const cg = cCv.getContext('2d');

  const bCv = document.createElement('canvas');
  bCv.width = W;
  bCv.height = H;
  const bg = bCv.getContext('2d');

  if (cg && bg) {
    cg.fillStyle = '#dfe5ec';
    cg.fillRect(0, 0, W, H);
    bg.fillStyle = 'rgb(128,128,128)';
    bg.fillRect(0, 0, W, H);

    // Horizontal corrugated galvanized rings + bolted overlap seams.
    const rings = 12;
    const rh = H / rings;
    for (let r = 0; r < rings; r++) {
      const y = r * rh;
      cg.fillStyle = r % 2 === 0 ? 'rgba(255,255,255,0.08)' : 'rgba(15,23,42,0.06)';
      cg.fillRect(0, y, W, rh);
      cg.fillStyle = 'rgba(30,41,59,0.34)';
      cg.fillRect(0, y, W, 2);
      bg.fillStyle = 'rgb(54,54,54)';
      bg.fillRect(0, y, W, 2);
      bg.fillStyle = 'rgb(186,186,186)';
      bg.fillRect(0, y + 2, W, 2);

      // Vertical plate seams & rivet dots
      for (let v = 0; v < 8; v++) {
        const x = ((v + (r % 2) * 0.5) / 8) * W;
        cg.fillStyle = 'rgba(30,41,59,0.22)';
        cg.fillRect(x, y, 1.5, rh);
      }
    }

    // Subtle weathered rain streaks running down from top flange.
    for (let i = 0; i < 28; i++) {
      const x = detHash(i * 17 + 7) * W;
      const len = 30 + detHash(i * 29 + 11) * 140;
      const g = cg.createLinearGradient(x, 0, x, len);
      g.addColorStop(0.0, 'rgba(30,41,59,0.22)');
      g.addColorStop(1.0, 'rgba(30,41,59,0.0)');
      cg.fillStyle = g;
      cg.fillRect(x, 0, 2.5, len);
    }

    // Dark industrial safety band around upper mid-section.
    cg.fillStyle = 'rgba(30,41,59,0.55)';
    cg.fillRect(0, H * 0.24, W, 10);
  }

  const colorTex = new THREE.CanvasTexture(cCv);
  colorTex.colorSpace = THREE.SRGBColorSpace;
  colorTex.wrapS = THREE.RepeatWrapping;
  colorTex.wrapT = THREE.RepeatWrapping;
  colorTex.anisotropy = 4;
  colorTex.needsUpdate = true;

  const bumpTex = new THREE.CanvasTexture(bCv);
  bumpTex.colorSpace = THREE.NoColorSpace;
  bumpTex.wrapS = THREE.RepeatWrapping;
  bumpTex.wrapT = THREE.RepeatWrapping;
  bumpTex.anisotropy = 4;
  bumpTex.needsUpdate = true;

  return { colorTex, bumpTex };
}

/**
 * Pure layout generator producing exterior yard instanced prop specs & perimeter geometry
 * outside the `[0..wM] × [0..hM]` playable warehouse footprint.
 *
 * Every north/south outdoor yard drive stripe, barrier, container, and floodlight mast sits
 * strictly outside `CabBackdrop`'s `±5.5 m` north/south enclosure walls (`z < -5.5` or `z > hM + 5.5`),
 * and the entire `outdoorGroup` is hidden in Chase/Cab views so zero outdoor asphalt appears indoors.
 */
export function buildExteriorYardSpecs(
  map: ExteriorYardMapLike,
  siteId = 'den-1',
): {
  boxes: BoxInstanceSpec[];
  cyls: CylInstanceSpec[];
  yardLampPositions: Array<{ x: number; z: number }>;
} {
  const baseSite = getCanonicalBaseSiteId(getSiteTheme(siteId).id);
  const pal = yardPaletteForSite(baseSite);
  const wM = map.w * TILE_M;
  const hM = map.h * TILE_M;
  const boxes: BoxInstanceSpec[] = [];
  const cyls: CylInstanceSpec[] = [];
  const yardLampPositions: Array<{ x: number; z: number }> = [];

  // 1. Concrete foundation curb apron framing all 4 edges of the warehouse slab (Iso exterior curb).
  const curbT = 0.42;
  const curbH = 0.16;
  boxes.push(
    { x: wM * 0.5, y: curbH * 0.5, z: -curbT * 0.5, sx: wM + curbT * 2, sy: curbH, sz: curbT, hex: pal.curbHex, finish: 'matte', kind: 'curb' },
    { x: wM * 0.5, y: curbH * 0.5, z: hM + curbT * 0.5, sx: wM + curbT * 2, sy: curbH, sz: curbT, hex: pal.curbHex, finish: 'matte', kind: 'curb' },
    { x: -curbT * 0.5, y: curbH * 0.5, z: hM * 0.5, sx: curbT, sy: curbH, sz: hM, hex: pal.curbHex, finish: 'matte', kind: 'curb' },
    { x: wM + curbT * 0.5, y: curbH * 0.5, z: hM * 0.5, sx: curbT, sy: curbH, sz: hM, hex: pal.curbHex, finish: 'matte', kind: 'curb' },
  );

  // 2. Painted asphalt outer-yard truck lane & perimeter drive stripes — positioned strictly
  //    OUTSIDE `CabBackdrop`'s `±16 m` east/west and `±5.5 m` north/south enclosure envelopes!
  const pushStripe = (x: number, z: number, sx: number, sz: number, hex = pal.stripeHex) => {
    boxes.push({ x, y: 0.008, z, sx, sy: 0.014, sz, hex, finish: 'matte', kind: 'stripe' });
  };
  const baySpacing = Math.max(4.5, hM / 6);
  for (let z = 3.0; z < hM - 2.0; z += baySpacing) {
    // Exterior approach lane staging markings beyond the ±16 m CabBackdrop wall envelope
    pushStripe(wM + CAB_ENCLOSURE_PAD_X_M + 4.8, z, 7.2, 0.14, '#e2e8f0');
    pushStripe(-CAB_ENCLOSURE_PAD_X_M - 4.8, z, 7.2, 0.14, '#e2e8f0');
  }
  // Yellow outer-yard perimeter drive dashes strictly outside ±5.5 m (`z = -7.3` & `z = hM + 7.3`).
  for (let x = 2.5; x < wM - 2.0; x += 3.2) {
    pushStripe(x, -(CAB_ENCLOSURE_PAD_Z_M + 1.8), 1.5, 0.16, '#eab308');
    pushStripe(x, hM + (CAB_ENCLOSURE_PAD_Z_M + 1.8), 1.5, 0.16, '#eab308');
  }

  // 3. Yellow steel safety bollards flanking dock bays & warehouse corners.
  const pushBollard = (x: number, z: number) => {
    cyls.push({ x, y: 0.45, z, r: 0.11, h: 0.9, hex: '#facc15', finish: 'satin', kind: 'bollard' });
    cyls.push({ x, y: 0.82, z, r: 0.116, h: 0.14, hex: '#0f172a', finish: 'matte', kind: 'bollard' });
  };
  for (const [cx, cz] of [
    [-0.65, -0.65],
    [wM + 0.65, -0.65],
    [-0.65, hM + 0.65],
    [wM + 0.65, hM + 0.65],
  ]) {
    pushBollard(cx, cz);
  }
  if (map.bays) {
    for (const bay of map.bays) {
      if (bay.id === 'RET') continue;
      const bz = (bay.y + 0.5) * TILE_M;
      pushBollard(wM + 0.55, bz - 1.35);
      pushBollard(wM + 0.55, bz + 1.35);
    }
  }
  if (map.westDocks) {
    for (const dk of map.westDocks) {
      const dz = (dk.y + 0.5) * TILE_M;
      pushBollard(-0.55, dz - 1.35);
      pushBollard(-0.55, dz + 1.35);
    }
  }

  // 4. Textured corrugated 40 ft shipping containers & jersey barriers cleanly outside ±5.5 m walls.
  const pushContainer = (x: number, z: number, rotY: number, colorIdx: number, stacked = false) => {
    const col = pal.containerPalette[Math.abs(colorIdx) % pal.containerPalette.length]!;
    const len = 7.2;
    const wid = 2.35;
    const h = 2.45;
    boxes.push({ x, y: h * 0.5, z, sx: len, sy: h, sz: wid, rotY, hex: col, finish: 'container', kind: 'container' });
    boxes.push({ x, y: h + 0.04, z, sx: len + 0.06, sy: 0.08, sz: wid + 0.06, rotY, hex: '#1e293b', finish: 'metal', kind: 'container' });
    if (stacked) {
      const col2 = pal.containerPalette[(Math.abs(colorIdx) + 2) % pal.containerPalette.length]!;
      boxes.push({ x: x + 0.15, y: h * 1.5 + 0.08, z, sx: len, sy: h, sz: wid, rotY: rotY + 0.02, hex: col2, finish: 'container', kind: 'container' });
      boxes.push({ x: x + 0.15, y: h * 2 + 0.12, z, sx: len + 0.06, sy: 0.08, sz: wid + 0.06, rotY: rotY + 0.02, hex: '#1e293b', finish: 'metal', kind: 'container' });
    }
  };

  const northContainerCount = Math.max(2, Math.min(5, Math.floor(wM / 11)));
  for (let i = 0; i < northContainerCount; i++) {
    const cx = 5.5 + i * ((wM - 11) / Math.max(1, northContainerCount - 1));
    const jitter = (detHash(i * 31 + 5) - 0.5) * 0.12;
    pushContainer(cx, -9.8 - (i % 2) * 1.3, jitter, i, i % 3 === 1);
  }

  for (let x = 2.0; x < wM - 2.0; x += 3.6) {
    boxes.push({ x, y: 0.42, z: hM + 6.35, sx: 2.8, sy: 0.84, sz: 0.55, hex: pal.curbHex, finish: 'matte', kind: 'barrier' });
    boxes.push({ x, y: 0.42, z: -6.35, sx: 2.8, sy: 0.84, sz: 0.55, hex: pal.curbHex, finish: 'matte', kind: 'barrier' });
  }
  pushContainer(wM * 0.22, hM + 9.8, 0.04, 3, false);
  pushContainer(wM * 0.72, hM + 10.1, -0.05, 1, false);

  // 5. Tall exterior galvanized yard floodlight masts outside ±5.5 m perimeter walls.
  const lampPts: Array<[number, number]> = [
    [-3.6, -6.6],
    [wM * 0.35, -6.6],
    [wM * 0.72, -6.6],
    [wM + 3.6, -6.6],
    [-3.6, hM + 6.6],
    [wM * 0.5, hM + 6.6],
    [wM + 3.6, hM + 6.6],
  ];
  for (const [lx, lz] of lampPts) {
    yardLampPositions.push({ x: lx, z: lz });
    cyls.push({ x: lx, y: 0.35, z: lz, r: 0.28, h: 0.7, hex: pal.curbHex, finish: 'matte', kind: 'lamp' });
    cyls.push({ x: lx, y: 4.5, z: lz, r: 0.11, h: 8.4, hex: '#64748b', finish: 'metal', kind: 'lamp' });
    boxes.push({ x: lx, y: 8.72, z: lz, sx: 1.15, sy: 0.14, sz: 0.22, hex: '#334155', finish: 'metal', kind: 'lamp' });
    boxes.push({
      x: lx,
      y: 8.60,
      z: lz,
      sx: 0.96,
      sy: 0.12,
      sz: 0.26,
      hex: baseSite === 'phx-3' ? '#bae6fd' : baseSite === 'abq-4' ? '#fde68a' : '#fffbeb',
      finish: 'emissive',
      kind: 'lamp',
    });
  }

  // 6. Regional perimeter storytelling landmarks.
  if (baseSite === 'phx-3') {
    for (let i = 0; i < 6; i++) {
      const sx = 4 + i * ((wM - 8) / 5);
      const sz = -14.2;
      cyls.push({ x: sx, y: 0.7, z: sz, r: 0.12, h: 1.4, hex: '#64748b', finish: 'metal', kind: 'landmark' });
      boxes.push({ x: sx, y: 1.65, z: sz, sx: 3.4, sy: 0.1, sz: 2.1, rotX: 0.38, hex: '#0c4a6e', finish: 'metal', kind: 'landmark' });
      boxes.push({ x: sx, y: 1.68, z: sz, sx: 3.48, sy: 0.06, sz: 2.18, rotX: 0.38, hex: '#94a3b8', finish: 'metal', kind: 'landmark' });
    }
    for (let i = 0; i < 6; i++) {
      const bx = -18.5 + (i % 2) * -3.5;
      const bz = 3 + i * (hM / 6);
      cyls.push({ x: bx, y: 1.6, z: bz, r: 0.28, h: 3.2, hex: '#2e6f40', finish: 'matte', kind: 'landmark' });
      boxes.push({ x: bx + 1.4, y: 0.45, z: bz + 1.2, sx: 1.4, sy: 0.9, sz: 1.1, rotY: i * 0.7, hex: '#a16207', finish: 'matte', kind: 'landmark' });
    }
  } else if (baseSite === 'slc-2') {
    for (let i = 0; i < 9; i++) {
      const tx = -2 + i * ((wM + 4) / 8);
      const tz = -13.8 - (i % 2) * 1.6;
      const h = 3.2 + detHash(i * 19) * 2.2;
      cyls.push({ x: tx, y: 0.75, z: tz, r: 0.22, h: 1.5, hex: '#713f12', finish: 'matte', kind: 'landmark' });
      cyls.push({ x: tx, y: 1.9 + h * 0.28, z: tz, r: 1.15, h: h * 0.55, hex: i % 2 === 0 ? '#15803d' : '#166534', finish: 'matte', kind: 'landmark' });
      cyls.push({ x: tx, y: 2.2 + h * 0.62, z: tz, r: 0.72, h: h * 0.42, hex: '#22c55e', finish: 'matte', kind: 'landmark' });
    }
  } else if (baseSite === 'abq-4') {
    for (let i = 0; i < 4; i++) {
      const kx = 6 + i * ((wM - 12) / 3);
      const kz = -14.2;
      boxes.push({ x: kx, y: 1.1, z: kz, sx: 3.4, sy: 2.2, sz: 2.8, hex: '#b45309', finish: 'matte', kind: 'landmark' });
      cyls.push({ x: kx + 0.8, y: 3.6, z: kz, r: 0.48, h: 3.6, hex: '#9a3412', finish: 'matte', kind: 'landmark' });
      cyls.push({ x: kx + 0.8, y: 5.5, z: kz, r: 0.56, h: 0.24, hex: '#334155', finish: 'metal', kind: 'landmark' });
    }
  } else {
    // DEN-1: Bolted galvanized steel bulk silos (textured!) + alpine evergreens
    for (let i = 0; i < 3; i++) {
      const sx = 6 + i * 5.2;
      const sz = -14.0;
      cyls.push({ x: sx, y: 3.4, z: sz, r: 1.65, h: 6.8, hex: '#cbd5e1', finish: 'silo', kind: 'silo' });
      cyls.push({ x: sx, y: 7.0, z: sz, r: 1.72, h: 0.4, hex: '#475569', finish: 'metal', kind: 'silo' });
      cyls.push({ x: sx, y: 7.45, z: sz, r: 0.65, h: 0.55, hex: '#334155', finish: 'metal', kind: 'silo' });
    }
    for (let i = 0; i < 7; i++) {
      const tx = wM * 0.48 + i * 3.8;
      const tz = -13.6 - (i % 2) * 1.8;
      cyls.push({ x: tx, y: 0.7, z: tz, r: 0.2, h: 1.4, hex: '#5c3a21', finish: 'matte', kind: 'landmark' });
      cyls.push({ x: tx, y: 2.3, z: tz, r: 1.05, h: 2.4, hex: '#1e4e3a', finish: 'matte', kind: 'landmark' });
      cyls.push({ x: tx, y: 3.9, z: tz, r: 0.65, h: 1.5, hex: '#285e47', finish: 'matte', kind: 'landmark' });
    }
  }

  return { boxes, cyls, yardLampPositions };
}

/**
 * Renders the Iso-view textured exterior asphalt yard + cutaway perimeter walls + textured yard
 * props (`outdoorGroup`), and swaps cleanly to an indoor concrete perimeter apron
 * (`interiorApronMesh`) in Chase/Cab views so zero outdoor roads ever appear inside the building.
 */
export class ExteriorYard3D {
  readonly group = new THREE.Group();
  readonly outdoorGroup = new THREE.Group();
  readonly apronMesh: THREE.Mesh;
  readonly interiorApronMesh: THREE.Mesh;

  private readonly boxGeo = createBeveledBoxGeometry(0.035, 1);
  private readonly cylGeo = new THREE.CylinderGeometry(1, 1, 1, 16);
  private readonly planeGeo = new THREE.PlaneGeometry(1, 1);

  private readonly apronMat: THREE.MeshStandardMaterial;
  private readonly interiorApronMat: THREE.MeshStandardMaterial;
  private readonly wallMat: THREE.MeshStandardMaterial;
  private readonly wallCapMat: THREE.MeshStandardMaterial;
  private readonly columnMat: THREE.MeshStandardMaterial;
  private readonly matteMat: THREE.MeshStandardMaterial;
  private readonly satinMat: THREE.MeshPhysicalMaterial;
  private readonly metalMat: THREE.MeshStandardMaterial;
  private readonly containerMat: THREE.MeshPhysicalMaterial;
  private readonly siloMat: THREE.MeshStandardMaterial;
  private readonly emissiveMat: THREE.MeshStandardMaterial;

  private apronColorTex: THREE.CanvasTexture | null = null;
  private apronRoughTex: THREE.CanvasTexture | null = null;
  private containerColorTex: THREE.CanvasTexture | null = null;
  private containerBumpTex: THREE.CanvasTexture | null = null;
  private siloColorTex: THREE.CanvasTexture | null = null;
  private siloBumpTex: THREE.CanvasTexture | null = null;

  private readonly wallSides: {
    north: THREE.Group;
    south: THREE.Group;
    west: THREE.Group;
    east: THREE.Group;
  };
  private readonly propMeshes: THREE.InstancedMesh[] = [];

  private lastBuildKey = '';
  private lastCutaway: PerimeterCutawayMask = { north: true, south: false, west: true, east: false };
  private propCount = 0;

  private readonly mScratch = new THREE.Matrix4();
  private readonly qScratch = new THREE.Quaternion();
  private readonly eScratch = new THREE.Euler();
  private readonly pScratch = new THREE.Vector3();
  private readonly sScratch = new THREE.Vector3();
  private readonly cScratch = new THREE.Color();

  constructor(parent?: THREE.Object3D) {
    this.group.name = 'exterior-yard-3d';
    this.outdoorGroup.name = 'exterior-yard-outdoor';
    this.group.add(this.outdoorGroup);

    const contTex = createContainerTextures();
    this.containerColorTex = contTex.colorTex;
    this.containerBumpTex = contTex.bumpTex;

    const siloTex = createSiloTextures();
    this.siloColorTex = siloTex.colorTex;
    this.siloBumpTex = siloTex.bumpTex;

    this.apronMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.88,
      metalness: 0.03,
      envMapIntensity: 0.35,
    });
    this.interiorApronMat = new THREE.MeshStandardMaterial({
      color: 0xcbd5e1,
      roughness: 0.84,
      metalness: 0.03,
      envMapIntensity: 0.32,
    });
    this.wallMat = new THREE.MeshStandardMaterial({
      color: 0xcbd5e1,
      roughness: 0.82,
      metalness: 0.06,
      envMapIntensity: 0.42,
    });
    this.wallCapMat = new THREE.MeshStandardMaterial({
      color: 0x64748b,
      roughness: 0.52,
      metalness: 0.38,
      envMapIntensity: 0.58,
    });
    this.columnMat = new THREE.MeshStandardMaterial({
      color: 0x334155,
      roughness: 0.42,
      metalness: 0.58,
      envMapIntensity: 0.65,
    });
    this.matteMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.86,
      metalness: 0.04,
      envMapIntensity: 0.38,
    });
    this.satinMat = new THREE.MeshPhysicalMaterial({
      color: 0xffffff,
      roughness: 0.48,
      metalness: 0.18,
      clearcoat: 0.32,
      clearcoatRoughness: 0.28,
      envMapIntensity: 0.65,
    });
    this.metalMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.32,
      metalness: 0.68,
      envMapIntensity: 0.92,
    });
    this.containerMat = new THREE.MeshPhysicalMaterial({
      color: 0xffffff,
      map: this.containerColorTex,
      bumpMap: this.containerBumpTex,
      bumpScale: 0.045,
      roughness: 0.52,
      metalness: 0.34,
      clearcoat: 0.22,
      clearcoatRoughness: 0.38,
      envMapIntensity: 0.68,
    });
    this.siloMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      map: this.siloColorTex,
      bumpMap: this.siloBumpTex,
      bumpScale: 0.035,
      roughness: 0.38,
      metalness: 0.64,
      envMapIntensity: 0.88,
    });
    this.emissiveMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      emissive: new THREE.Color(0xffffff),
      emissiveIntensity: 1.35,
      roughness: 0.25,
      metalness: 0.05,
    });

    this.apronMesh = new THREE.Mesh(this.planeGeo, this.apronMat);
    this.apronMesh.name = 'exterior-asphalt-apron';
    this.apronMesh.rotation.x = -Math.PI / 2;
    this.apronMesh.position.y = -0.025;
    this.apronMesh.receiveShadow = true;
    this.outdoorGroup.add(this.apronMesh);

    // Clean concrete indoor floor extension covering `CabBackdrop`'s ±16m / ±5.5m perimeter in Chase/Cab.
    this.interiorApronMesh = new THREE.Mesh(this.planeGeo, this.interiorApronMat);
    this.interiorApronMesh.name = 'interior-concrete-apron';
    this.interiorApronMesh.rotation.x = -Math.PI / 2;
    this.interiorApronMesh.position.y = -0.02;
    this.interiorApronMesh.receiveShadow = true;
    this.interiorApronMesh.visible = false;
    this.group.add(this.interiorApronMesh);

    this.wallSides = {
      north: new THREE.Group(),
      south: new THREE.Group(),
      west: new THREE.Group(),
      east: new THREE.Group(),
    };
    this.wallSides.north.name = 'perimeter-wall-north';
    this.wallSides.south.name = 'perimeter-wall-south';
    this.wallSides.west.name = 'perimeter-wall-west';
    this.wallSides.east.name = 'perimeter-wall-east';
    this.outdoorGroup.add(
      this.wallSides.north,
      this.wallSides.south,
      this.wallSides.west,
      this.wallSides.east,
    );

    parent?.add(this.group);
  }

  getPropCount(): number {
    return this.propCount;
  }

  getCutawayState(): Readonly<PerimeterCutawayMask> {
    return this.lastCutaway;
  }

  rebuild(map: ExteriorYardMapLike, siteId = 'den-1'): void {
    const baseSite = getCanonicalBaseSiteId(getSiteTheme(siteId).id);
    const key = `${baseSite}:${map.w}x${map.h}:${map.bays?.length ?? 0}:${map.westDocks?.length ?? 0}`;
    if (key === this.lastBuildKey) return;
    this.lastBuildKey = key;

    const pal = yardPaletteForSite(baseSite);
    const vis = getSiteVisuals(baseSite);
    const wM = map.w * TILE_M;
    const hM = map.h * TILE_M;

    // 1. Rebuild textured asphalt yard apron (Iso) + indoor concrete perimeter apron (Chase/Cab).
    this.disposeApronTextures();
    const { colorTex, roughTex } = createAsphaltTextures(pal);
    this.apronColorTex = colorTex;
    this.apronRoughTex = roughTex;
    const apronW = Math.max(120, wM * 4.5);
    const apronH = Math.max(120, hM * 4.5);
    if (colorTex && roughTex) {
      colorTex.repeat.set(apronW / 12, apronH / 12);
      roughTex.repeat.set(apronW / 12, apronH / 12);
    }
    this.apronMat.map = colorTex;
    this.apronMat.roughnessMap = roughTex;
    this.apronMat.color.set(colorTex ? 0xffffff : pal.asphaltBase);
    this.apronMat.needsUpdate = true;
    this.apronMesh.scale.set(apronW, apronH, 1);
    this.apronMesh.position.set(wM * 0.5, -0.025, hM * 0.5);

    // Blend ambient warehouse concrete (75%) with border slate (25%) so the indoor Chase/Cab
    // apron transitions smoothly from the playable floor slab to the perimeter dado wall.
    this.interiorApronMat.color
      .set(vis.kfloor.ambient)
      .lerp(this.cScratch.set(vis.floorBorder), 0.25);
    this.interiorApronMesh.scale.set(
      wM + CAB_ENCLOSURE_PAD_X_M * 2 + 2,
      hM + CAB_ENCLOSURE_PAD_Z_M * 2 + 2,
      1,
    );
    this.interiorApronMesh.position.set(wM * 0.5, -0.02, hM * 0.5);

    this.wallMat.color.set(pal.wallHex);
    this.wallCapMat.color.set(pal.wallTrimHex);
    this.columnMat.color.set(pal.columnHex);

    // 2. Rebuild cutaway architectural perimeter walls.
    this.rebuildPerimeterWalls(map, wM, hM);

    // 3. Rebuild instanced yard props (with dedicated textured container & silo materials).
    this.clearProps();
    const { boxes, cyls } = buildExteriorYardSpecs(map, baseSite);
    this.propCount = boxes.length + cyls.length;

    const matFor = (f: YardPropFinish): THREE.Material => {
      switch (f) {
        case 'matte':
          return this.matteMat;
        case 'satin':
          return this.satinMat;
        case 'metal':
          return this.metalMat;
        case 'container':
          return this.containerMat;
        case 'silo':
          return this.siloMat;
        case 'emissive':
          return this.emissiveMat;
      }
    };

    const allFinishes: readonly YardPropFinish[] = [
      'matte',
      'satin',
      'metal',
      'container',
      'silo',
      'emissive',
    ];

    const buildInstancedBoxes = (finish: YardPropFinish) => {
      const items = boxes.filter((b) => b.finish === finish);
      if (items.length === 0) return;
      const mesh = new THREE.InstancedMesh(this.boxGeo, matFor(finish), items.length);
      mesh.castShadow = finish !== 'emissive';
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      if (finish === 'emissive') mesh.userData.noAo = true;
      for (let i = 0; i < items.length; i++) {
        const it = items[i]!;
        this.pScratch.set(it.x, it.y, it.z);
        this.eScratch.set(it.rotX ?? 0, it.rotY ?? 0, it.rotZ ?? 0);
        this.qScratch.setFromEuler(this.eScratch);
        this.sScratch.set(it.sx, it.sy, it.sz);
        this.mScratch.compose(this.pScratch, this.qScratch, this.sScratch);
        mesh.setMatrixAt(i, this.mScratch);
        const [r, g, b] = parseColor(it.hex);
        mesh.setColorAt(i, this.cScratch.setRGB(r, g, b, THREE.SRGBColorSpace));
      }
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      this.outdoorGroup.add(mesh);
      this.propMeshes.push(mesh);
    };

    const buildInstancedCyls = (finish: YardPropFinish) => {
      const items = cyls.filter((c) => c.finish === finish);
      if (items.length === 0) return;
      const mesh = new THREE.InstancedMesh(this.cylGeo, matFor(finish), items.length);
      mesh.castShadow = finish !== 'emissive';
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      if (finish === 'emissive') mesh.userData.noAo = true;
      for (let i = 0; i < items.length; i++) {
        const it = items[i]!;
        this.pScratch.set(it.x, it.y, it.z);
        this.qScratch.identity();
        this.sScratch.set(it.r, it.h, it.r);
        this.mScratch.compose(this.pScratch, this.qScratch, this.sScratch);
        mesh.setMatrixAt(i, this.mScratch);
        const [r, g, b] = parseColor(it.hex);
        mesh.setColorAt(i, this.cScratch.setRGB(r, g, b, THREE.SRGBColorSpace));
      }
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      this.outdoorGroup.add(mesh);
      this.propMeshes.push(mesh);
    };

    for (const fin of allFinishes) {
      buildInstancedBoxes(fin);
      buildInstancedCyls(fin);
    }
  }

  /**
   * Toggle between outdoor asphalt yard + cutaway walls (Iso) and seamless indoor concrete
   * apron (Chase/Cab inside `CabBackdrop`), and sync lighting + rain-wet asphalt sheen.
   */
  update(
    camRot: number,
    isIso: boolean,
    lighting: ShiftLightingState,
    effNight: number,
    rainWetness = 0,
  ): void {
    const mask = computePerimeterCutaway(camRot, isIso);
    this.lastCutaway = mask;

    // Strictly hide outdoor asphalt, road markings & outdoor yard when CabBackdrop encloses Chase/Cab.
    this.outdoorGroup.visible = isIso;
    this.interiorApronMesh.visible = !isIso;

    this.wallSides.north.visible = isIso && mask.north;
    this.wallSides.south.visible = isIso && mask.south;
    this.wallSides.west.visible = isIso && mask.west;
    this.wallSides.east.visible = isIso && mask.east;

    const env = Math.max(0.25, lighting.envIntensity);
    const wet = Math.max(0, Math.min(1, Number.isFinite(rainWetness) ? rainWetness : 0));
    this.apronMat.roughness = 0.88 - wet * 0.62;
    this.apronMat.envMapIntensity = env * (0.45 + wet * 1.1);
    this.interiorApronMat.envMapIntensity = env * 0.35;
    this.satinMat.envMapIntensity = env * (0.95 + wet * 0.25);
    this.containerMat.envMapIntensity = env * (0.92 + wet * 0.22);
    this.siloMat.envMapIntensity = env * (1.25 + wet * 0.2);
    this.metalMat.envMapIntensity = env * (1.35 + wet * 0.25);
    this.emissiveMat.emissiveIntensity = 1.15 + effNight * 1.95;
  }

  refreshTextures(): void {
    if (this.apronColorTex) this.apronColorTex.needsUpdate = true;
    if (this.apronRoughTex) this.apronRoughTex.needsUpdate = true;
    if (this.containerColorTex) this.containerColorTex.needsUpdate = true;
    if (this.containerBumpTex) this.containerBumpTex.needsUpdate = true;
    if (this.siloColorTex) this.siloColorTex.needsUpdate = true;
    if (this.siloBumpTex) this.siloBumpTex.needsUpdate = true;
  }

  private rebuildPerimeterWalls(map: ExteriorYardMapLike, wM: number, hM: number): void {
    for (const grp of Object.values(this.wallSides)) {
      while (grp.children.length > 0) grp.remove(grp.children[0]!);
    }

    const wallH = 1.65;
    const wallT = 0.28;
    const addSegment = (
      target: THREE.Group,
      x: number,
      z: number,
      sx: number,
      sz: number,
      h = wallH,
    ) => {
      if (sx <= 0.1 || sz <= 0.1) return;
      const wall = new THREE.Mesh(this.boxGeo, this.wallMat);
      wall.position.set(x, h * 0.5, z);
      wall.scale.set(sx, h, sz);
      wall.castShadow = true;
      wall.receiveShadow = true;
      target.add(wall);

      const cap = new THREE.Mesh(this.boxGeo, this.wallCapMat);
      cap.position.set(x, h + 0.06, z);
      cap.scale.set(sx + 0.06, 0.12, sz + 0.06);
      cap.castShadow = true;
      cap.receiveShadow = true;
      target.add(cap);
    };

    const addColumn = (target: THREE.Group, x: number, z: number, h = wallH + 0.55) => {
      const col = new THREE.Mesh(this.boxGeo, this.columnMat);
      col.position.set(x, h * 0.5, z);
      col.scale.set(0.36, h, 0.36);
      col.castShadow = true;
      col.receiveShadow = true;
      target.add(col);
    };

    addSegment(this.wallSides.north, wM * 0.5, -0.18, wM + 0.4, wallT);
    addSegment(this.wallSides.south, wM * 0.5, hM + 0.18, wM + 0.4, wallT);
    const colStep = Math.max(6, wM / 6);
    for (let x = 0; x <= wM + 0.1; x += colStep) {
      addColumn(this.wallSides.north, Math.min(wM, x), -0.18);
      addColumn(this.wallSides.south, Math.min(wM, x), hM + 0.18);
    }

    const emitGappedSide = (
      target: THREE.Group,
      wallX: number,
      openCenters: number[],
      gapHalfM: number,
    ) => {
      const gaps = openCenters
        .map((c) => [Math.max(0, c - gapHalfM), Math.min(hM, c + gapHalfM)] as [number, number])
        .sort((a, b) => a[0] - b[0]);
      let cursor = 0;
      for (const [g0, g1] of gaps) {
        if (g0 - cursor > 0.6) {
          addSegment(target, wallX, (cursor + g0) * 0.5, wallT, g0 - cursor);
          addColumn(target, wallX, g0, wallH + 0.45);
        }
        cursor = Math.max(cursor, g1);
      }
      if (hM - cursor > 0.6) {
        addSegment(target, wallX, (cursor + hM) * 0.5, wallT, hM - cursor);
      }
    };

    const westOpen = (map.westDocks ?? []).map((d) => (d.y + 0.5) * TILE_M);
    const eastOpen = (map.bays ?? [])
      .filter((b) => b.id !== 'RET')
      .map((b) => (b.y + 0.5) * TILE_M);
    emitGappedSide(this.wallSides.west, -0.18, westOpen, 1.45);
    emitGappedSide(this.wallSides.east, wM + 0.18, eastOpen, 1.45);
  }

  private clearProps(): void {
    for (const m of this.propMeshes.splice(0)) {
      this.outdoorGroup.remove(m);
      m.dispose();
    }
    this.propCount = 0;
  }

  private disposeApronTextures(): void {
    this.apronColorTex?.dispose();
    this.apronRoughTex?.dispose();
    this.apronColorTex = null;
    this.apronRoughTex = null;
  }

  dispose(): void {
    this.clearProps();
    this.disposeApronTextures();
    this.containerColorTex?.dispose();
    this.containerBumpTex?.dispose();
    this.siloColorTex?.dispose();
    this.siloBumpTex?.dispose();
    this.group.parent?.remove(this.group);
    this.boxGeo.dispose();
    this.cylGeo.dispose();
    this.planeGeo.dispose();
    this.apronMat.dispose();
    this.interiorApronMat.dispose();
    this.wallMat.dispose();
    this.wallCapMat.dispose();
    this.columnMat.dispose();
    this.matteMat.dispose();
    this.satinMat.dispose();
    this.metalMat.dispose();
    this.containerMat.dispose();
    this.siloMat.dispose();
    this.emissiveMat.dispose();
  }
}
