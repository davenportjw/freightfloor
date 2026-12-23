/**
 * Living Exterior Distribution Yard & Camera-Cutaway Architectural Perimeter (`ExteriorYard3D`):
 * - Replaces the flat solid-color void outside the warehouse slab with a weathered asphalt
 *   freight apron (procedural diffuse + roughness canvas texture tiled seamlessly across the yard),
 *   painted truck parking bays, crosswalk stripes, concrete curbs, and dock bumpers.
 * - Frames the playable floor with architectural perimeter retaining walls & structural steel
 *   columns that smoothly cut away on whichever edges face the Iso camera (`updateCutaway(camRot)`)
 *   so visibility is never blocked in Iso view while grounding the warehouse as a real building.
 * - Instanced exterior storytelling props (1–2 draw calls): corrugated 40 ft shipping containers,
 *   concrete jersey barriers, yellow steel bollards, tall exterior yard floodlight poles with
 *   dusk-blooming LED heads, and regional site landmarks:
 *   - DEN-1: snow-dusted alpine evergreens & steel freight silos
 *   - SLC-2: botanical glasshouse planters & spruce clusters
 *   - PHX-3: angled photovoltaic solar panel arrays & desert boulders
 *   - ABQ-4: sandstone mesa outcrops, terracotta walls & adobe kiln chimneys
 */
import * as THREE from 'three';
import { getCanonicalBaseSiteId, type BaseSiteId } from '@warehouse/protocol';
import { getSiteTheme, type WorldMap } from '@warehouse/sim';
import { TILE_M } from '../render/liftGeometry.js';
import { parseColor } from '../fpv/boxSink.js';
import { createBeveledBoxGeometry } from './bevelGeo.js';
import type { ShiftLightingState } from './environment.js';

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
 *
 * In default Iso (`camRot = 0`), camera looks from South-East (+X, +Z) toward North-West (-X, -Z),
 * so North & West walls sit behind the warehouse while South & East walls cut away.
 */
export function computePerimeterCutaway(
  camRot: number,
  isIso: boolean,
): PerimeterCutawayMask {
  if (!isIso) {
    // In Chase/Cab views, CabBackdrop owns full walls; keep crisp low curbs on all 4 sides.
    return { north: true, south: true, west: true, east: true };
  }
  const yaw = (Number.isFinite(camRot) ? camRot : 0) + Math.PI / 4;
  // Backward vector from scene toward camera in world XZ is `(sin(yaw), cos(yaw))`.
  const camDirX = Math.sin(yaw);
  const camDirZ = Math.cos(yaw);
  // Keep a wall raised when it sits on the FAR side opposite the camera.
  return {
    north: camDirZ >= -0.15,
    south: camDirZ <= 0.15,
    west: camDirX >= -0.15,
    east: camDirX <= 0.15,
  };
}

interface BoxInstanceSpec {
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
  finish: 'matte' | 'satin' | 'metal' | 'emissive';
}

interface CylInstanceSpec {
  x: number;
  y: number;
  z: number;
  r: number;
  h: number;
  hex: string;
  finish: 'matte' | 'satin' | 'metal' | 'emissive';
}

function detHash(n: number): number {
  let h = Math.imul(n | 0, 374761393) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Paint seamless 512×512 weathered asphalt color + roughness canvases for the exterior yard. */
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

    // Broad asphalt patching & aggregate mottling (tile-wrapped cleanly).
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

    // Crisp mineral aggregate speckles.
    cg.globalAlpha = 0.22;
    for (let i = 0; i < 1600; i++) {
      const x = detHash(i * 11 + 101) * S;
      const y = detHash(i * 17 + 203) * S;
      const sz = 1 + (i % 2);
      cg.fillStyle = i % 3 === 0 ? '#cbd5e1' : '#0f172a';
      cg.fillRect(x, y, sz, sz);
    }

    // Subtle expansion tar seams (every 256 px).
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
 * Pure layout generator producing exterior yard instanced prop specs & perimeter geometry
 * outside the `[0..wM] × [0..hM]` playable warehouse footprint.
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

  // 1. Concrete foundation curb apron framing all 4 edges of the warehouse slab.
  const curbT = 0.42;
  const curbH = 0.16;
  boxes.push(
    { x: wM * 0.5, y: curbH * 0.5, z: -curbT * 0.5, sx: wM + curbT * 2, sy: curbH, sz: curbT, hex: pal.curbHex, finish: 'matte' },
    { x: wM * 0.5, y: curbH * 0.5, z: hM + curbT * 0.5, sx: wM + curbT * 2, sy: curbH, sz: curbT, hex: pal.curbHex, finish: 'matte' },
    { x: -curbT * 0.5, y: curbH * 0.5, z: hM * 0.5, sx: curbT, sy: curbH, sz: hM, hex: pal.curbHex, finish: 'matte' },
    { x: wM + curbT * 0.5, y: curbH * 0.5, z: hM * 0.5, sx: curbT, sy: curbH, sz: hM, hex: pal.curbHex, finish: 'matte' },
  );

  // 2. Painted asphalt truck lane stripes along West receiving apron & East shipping apron.
  const pushStripe = (x: number, z: number, sx: number, sz: number, hex = pal.stripeHex) => {
    boxes.push({ x, y: 0.008, z, sx, sy: 0.014, sz, hex, finish: 'matte' });
  };
  const baySpacing = Math.max(4.5, hM / 6);
  for (let z = 3.0; z < hM - 2.0; z += baySpacing) {
    // East shipping yard truck guide stripes
    pushStripe(wM + 6.2, z, 9.6, 0.14, '#e2e8f0');
    // West receiving yard truck guide stripes
    pushStripe(-6.2, z, 9.6, 0.14, '#e2e8f0');
  }
  // Yellow safety crosswalk bars along north & south apron perimeter drives.
  for (let x = 2.5; x < wM - 2.0; x += 3.2) {
    pushStripe(x, -2.4, 1.5, 0.16, '#eab308');
    pushStripe(x, hM + 2.4, 1.5, 0.16, '#eab308');
  }

  // 3. Yellow steel safety bollards flanking dock bays & warehouse corners.
  const pushBollard = (x: number, z: number) => {
    cyls.push({ x, y: 0.45, z, r: 0.11, h: 0.9, hex: '#facc15', finish: 'satin' });
    cyls.push({ x, y: 0.82, z, r: 0.116, h: 0.14, hex: '#0f172a', finish: 'matte' });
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

  // 4. Parked 40 ft corrugated shipping containers & jersey barriers on North & South outer yards
  //    (strictly clear of East/West semi-rig departure clearance).
  const pushContainer = (x: number, z: number, rotY: number, colorIdx: number, stacked = false) => {
    const col = pal.containerPalette[Math.abs(colorIdx) % pal.containerPalette.length]!;
    const len = 7.2;
    const wid = 2.35;
    const h = 2.45;
    boxes.push({ x, y: h * 0.5, z, sx: len, sy: h, sz: wid, rotY, hex: col, finish: 'satin' });
    // Roof corner casting trim rail
    boxes.push({ x, y: h + 0.04, z, sx: len + 0.06, sy: 0.08, sz: wid + 0.06, rotY, hex: '#1e293b', finish: 'metal' });
    if (stacked) {
      const col2 = pal.containerPalette[(Math.abs(colorIdx) + 2) % pal.containerPalette.length]!;
      boxes.push({ x: x + 0.15, y: h * 1.5 + 0.08, z, sx: len, sy: h, sz: wid, rotY: rotY + 0.02, hex: col2, finish: 'satin' });
      boxes.push({ x: x + 0.15, y: h * 2 + 0.12, z, sx: len + 0.06, sy: 0.08, sz: wid + 0.06, rotY: rotY + 0.02, hex: '#1e293b', finish: 'metal' });
    }
  };

  // North staging yard containers (z = -8.6 .. -10.0, cleanly outside CabBackdrop's -5.5 m north wall)
  const northContainerCount = Math.max(2, Math.min(5, Math.floor(wM / 11)));
  for (let i = 0; i < northContainerCount; i++) {
    const cx = 5.5 + i * ((wM - 11) / Math.max(1, northContainerCount - 1));
    const jitter = (detHash(i * 31 + 5) - 0.5) * 0.12;
    pushContainer(cx, -8.8 - (i % 2) * 1.3, jitter, i, i % 3 === 1);
  }

  // Concrete jersey barriers positioned cleanly outside CabBackdrop's +/-5.5 m perimeter walls
  // so no exterior barrier ever appears indoors in Chase/Cab views while staying prominent in Iso.
  for (let x = 2.0; x < wM - 2.0; x += 3.6) {
    boxes.push({ x, y: 0.42, z: hM + 6.35, sx: 2.8, sy: 0.84, sz: 0.55, hex: pal.curbHex, finish: 'matte' });
    boxes.push({ x, y: 0.42, z: -6.35, sx: 2.8, sy: 0.84, sz: 0.55, hex: pal.curbHex, finish: 'matte' });
  }
  pushContainer(wM * 0.22, hM + 9.2, 0.04, 3, false);
  pushContainer(wM * 0.72, hM + 9.5, -0.05, 1, false);

  // 5. Tall exterior galvanized yard floodlight masts with glowing dusk LED heads,
  //    strictly outside CabBackdrop's +/-5.5 m north/south enclosure so poles never pierce the roof.
  const lampPts: Array<[number, number]> = [
    [-3.6, -6.5],
    [wM * 0.35, -6.5],
    [wM * 0.72, -6.5],
    [wM + 3.6, -6.5],
    [-3.6, hM + 6.5],
    [wM * 0.5, hM + 6.5],
    [wM + 3.6, hM + 6.5],
  ];
  for (const [lx, lz] of lampPts) {
    yardLampPositions.push({ x: lx, z: lz });
    // Concrete pole base + galvanized steel mast + crossbar + emissive LED flood head
    cyls.push({ x: lx, y: 0.35, z: lz, r: 0.28, h: 0.7, hex: pal.curbHex, finish: 'matte' });
    cyls.push({ x: lx, y: 4.5, z: lz, r: 0.11, h: 8.4, hex: '#64748b', finish: 'metal' });
    boxes.push({ x: lx, y: 8.72, z: lz, sx: 1.15, sy: 0.14, sz: 0.22, hex: '#334155', finish: 'metal' });
    boxes.push({
      x: lx,
      y: 8.60,
      z: lz,
      sx: 0.96,
      sy: 0.12,
      sz: 0.26,
      hex: baseSite === 'phx-3' ? '#bae6fd' : baseSite === 'abq-4' ? '#fde68a' : '#fffbeb',
      finish: 'emissive',
    });
  }

  // 6. Regional perimeter storytelling landmarks (outside north & west outer apron fences).
  if (baseSite === 'phx-3') {
    // Angled photovoltaic solar panel arrays along the north & south outer yard.
    for (let i = 0; i < 6; i++) {
      const sx = 4 + i * ((wM - 8) / 5);
      const sz = -13.2;
      cyls.push({ x: sx, y: 0.7, z: sz, r: 0.12, h: 1.4, hex: '#64748b', finish: 'metal' });
      boxes.push({ x: sx, y: 1.65, z: sz, sx: 3.4, sy: 0.1, sz: 2.1, rotX: 0.38, hex: '#0c4a6e', finish: 'metal' });
      boxes.push({ x: sx, y: 1.68, z: sz, sx: 3.48, sy: 0.06, sz: 2.18, rotX: 0.38, hex: '#94a3b8', finish: 'metal' });
    }
    // Red-ochre desert boulders & saguaro silhouettes on far outer perimeter.
    for (let i = 0; i < 6; i++) {
      const bx = -13.5 + (i % 2) * -3.5;
      const bz = 3 + i * (hM / 6);
      cyls.push({ x: bx, y: 1.6, z: bz, r: 0.28, h: 3.2, hex: '#2e6f40', finish: 'matte' });
      boxes.push({ x: bx + 1.4, y: 0.45, z: bz + 1.2, sx: 1.4, sy: 0.9, sz: 1.1, rotY: i * 0.7, hex: '#a16207', finish: 'matte' });
    }
  } else if (baseSite === 'slc-2') {
    // Lush spruce & botanical cedar planter beds around north & west yard borders.
    for (let i = 0; i < 9; i++) {
      const tx = -2 + i * ((wM + 4) / 8);
      const tz = -12.8 - (i % 2) * 1.6;
      const h = 3.2 + detHash(i * 19) * 2.2;
      cyls.push({ x: tx, y: 0.75, z: tz, r: 0.22, h: 1.5, hex: '#713f12', finish: 'matte' });
      cyls.push({ x: tx, y: 1.9 + h * 0.28, z: tz, r: 1.15, h: h * 0.55, hex: i % 2 === 0 ? '#15803d' : '#166534', finish: 'matte' });
      cyls.push({ x: tx, y: 2.2 + h * 0.62, z: tz, r: 0.72, h: h * 0.42, hex: '#22c55e', finish: 'matte' });
    }
  } else if (baseSite === 'abq-4') {
    // Terracotta kiln chimneys & stepped red-rock sandstone outcrops outside the north yard.
    for (let i = 0; i < 4; i++) {
      const kx = 6 + i * ((wM - 12) / 3);
      const kz = -13.2;
      boxes.push({ x: kx, y: 1.1, z: kz, sx: 3.4, sy: 2.2, sz: 2.8, hex: '#b45309', finish: 'matte' });
      cyls.push({ x: kx + 0.8, y: 3.6, z: kz, r: 0.48, h: 3.6, hex: '#9a3412', finish: 'matte' });
      cyls.push({ x: kx + 0.8, y: 5.5, z: kz, r: 0.56, h: 0.24, hex: '#334155', finish: 'metal' });
    }
  } else {
    // DEN-1: Alpine steel bulk freight silos + snow-dusted evergreens along north yard border.
    for (let i = 0; i < 3; i++) {
      const sx = 6 + i * 5.2;
      const sz = -13.0;
      cyls.push({ x: sx, y: 3.4, z: sz, r: 1.65, h: 6.8, hex: '#cbd5e1', finish: 'metal' });
      cyls.push({ x: sx, y: 7.0, z: sz, r: 1.72, h: 0.4, hex: '#475569', finish: 'metal' });
    }
    for (let i = 0; i < 7; i++) {
      const tx = wM * 0.48 + i * 3.8;
      const tz = -12.6 - (i % 2) * 1.8;
      cyls.push({ x: tx, y: 0.7, z: tz, r: 0.2, h: 1.4, hex: '#5c3a21', finish: 'matte' });
      cyls.push({ x: tx, y: 2.3, z: tz, r: 1.05, h: 2.4, hex: '#1e4e3a', finish: 'matte' });
      cyls.push({ x: tx, y: 3.9, z: tz, r: 0.65, h: 1.5, hex: '#285e47', finish: 'matte' });
    }
  }

  return { boxes, cyls, yardLampPositions };
}

/**
 * Renders the textured exterior asphalt yard, camera-cutaway architectural perimeter retaining
 * walls + steel columns, and instanced yard props (containers, bollards, floodlight poles,
 * and regional horizon landmarks).
 */
export class ExteriorYard3D {
  readonly group = new THREE.Group();
  readonly apronMesh: THREE.Mesh;

  private readonly boxGeo = createBeveledBoxGeometry(0.035, 1);
  private readonly cylGeo = new THREE.CylinderGeometry(1, 1, 1, 14);
  private readonly planeGeo = new THREE.PlaneGeometry(1, 1);

  private readonly apronMat: THREE.MeshStandardMaterial;
  private readonly wallMat: THREE.MeshStandardMaterial;
  private readonly wallCapMat: THREE.MeshStandardMaterial;
  private readonly columnMat: THREE.MeshStandardMaterial;
  private readonly matteMat: THREE.MeshStandardMaterial;
  private readonly satinMat: THREE.MeshPhysicalMaterial;
  private readonly metalMat: THREE.MeshStandardMaterial;
  private readonly emissiveMat: THREE.MeshStandardMaterial;

  private apronColorTex: THREE.CanvasTexture | null = null;
  private apronRoughTex: THREE.CanvasTexture | null = null;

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

    this.apronMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.88,
      metalness: 0.03,
      envMapIntensity: 0.35,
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
    this.group.add(this.apronMesh);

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
    this.group.add(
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
    const wM = map.w * TILE_M;
    const hM = map.h * TILE_M;

    // 1. Rebuild textured asphalt yard apron covering 4.5× the warehouse footprint.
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

    this.wallMat.color.set(pal.wallHex);
    this.wallCapMat.color.set(pal.wallTrimHex);
    this.columnMat.color.set(pal.columnHex);

    // 2. Rebuild cutaway architectural perimeter walls (low 1.55 m parapet + coping cap + H-columns).
    this.rebuildPerimeterWalls(map, wM, hM);

    // 3. Rebuild instanced yard props (containers, barriers, bollards, floodlight poles, landmarks).
    this.clearProps();
    const { boxes, cyls } = buildExteriorYardSpecs(map, baseSite);
    this.propCount = boxes.length + cyls.length;

    const matFor = (f: BoxInstanceSpec['finish']) =>
      f === 'matte'
        ? this.matteMat
        : f === 'satin'
          ? this.satinMat
          : f === 'metal'
            ? this.metalMat
            : this.emissiveMat;

    const buildInstancedBoxes = (finish: BoxInstanceSpec['finish']) => {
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
      this.group.add(mesh);
      this.propMeshes.push(mesh);
    };

    const buildInstancedCyls = (finish: CylInstanceSpec['finish']) => {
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
      this.group.add(mesh);
      this.propMeshes.push(mesh);
    };

    for (const fin of ['matte', 'satin', 'metal', 'emissive'] as const) {
      buildInstancedBoxes(fin);
      buildInstancedCyls(fin);
    }
  }

  /** Sync cutaway perimeter wall visibility and shift-lighting emissives/env intensities. */
  update(camRot: number, isIso: boolean, lighting: ShiftLightingState, effNight: number): void {
    const mask = computePerimeterCutaway(camRot, isIso);
    this.lastCutaway = mask;
    // In Chase/Cab views, CabBackdrop renders the full enclosing warehouse walls, so hide low cutaway walls
    // to keep dock exits clean while keeping the exterior asphalt yard, containers, and floodlights visible!
    const showCutaway = isIso;
    this.wallSides.north.visible = showCutaway && mask.north;
    this.wallSides.south.visible = showCutaway && mask.south;
    this.wallSides.west.visible = showCutaway && mask.west;
    this.wallSides.east.visible = showCutaway && mask.east;

    const env = Math.max(0.25, lighting.envIntensity);
    this.apronMat.envMapIntensity = env * 0.45;
    this.satinMat.envMapIntensity = env * 0.95;
    this.metalMat.envMapIntensity = env * 1.35;
    this.emissiveMat.emissiveIntensity = 1.1 + effNight * 1.95;
  }

  refreshTextures(): void {
    if (this.apronColorTex) this.apronColorTex.needsUpdate = true;
    if (this.apronRoughTex) this.apronRoughTex.needsUpdate = true;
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

    // North & South continuous parapet walls with regular steel H-columns.
    addSegment(this.wallSides.north, wM * 0.5, -0.18, wM + 0.4, wallT);
    addSegment(this.wallSides.south, wM * 0.5, hM + 0.18, wM + 0.4, wallT);
    const colStep = Math.max(6, wM / 6);
    for (let x = 0; x <= wM + 0.1; x += colStep) {
      addColumn(this.wallSides.north, Math.min(wM, x), -0.18);
      addColumn(this.wallSides.south, Math.min(wM, x), hM + 0.18);
    }

    // West & East segmented parapet walls leaving wide clean openings at every dock bay.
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
      this.group.remove(m);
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
    this.group.parent?.remove(this.group);
    this.boxGeo.dispose();
    this.cylGeo.dispose();
    this.planeGeo.dispose();
    this.apronMat.dispose();
    this.wallMat.dispose();
    this.wallCapMat.dispose();
    this.columnMat.dispose();
    this.matteMat.dispose();
    this.satinMat.dispose();
    this.metalMat.dispose();
    this.emissiveMat.dispose();
  }
}
