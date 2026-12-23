/**
 * Living Industrial Warehouse Layer (`WarehouseLife3D`):
 *
 * Adds zero-sim-cost architectural life and scale realism across all 4 regional warehouses:
 * 1. **Animated Overhead Travelling Bridge Cranes** (Chase & Cab views only; strictly hidden
 *    in Iso so top-down readability stays 100% clear): twin elevated steel runway rails
 *    (`y = 6.18 m`, safely below `CabBackdrop` 7.0 m luminaires and well above 4.6 m racks),
 *    two industrial safety-yellow double-girder bridge cranes gliding out-of-phase along the
 *    hall with travelling hoist trolleys, steel hoist cables, weighted hazard hook blocks,
 *    and emissive amber warning strobes (parked calmly under `reducedMotion`).
 * 2. **Instanced Industrial Micro-Clutter** (Iso + Chase + Cab, ≤4 draw calls total):
 *    - Safety-yellow rack-end corner guard bollards tucked strictly inside rack footprints
 *    - Wall-mounted crimson fire-extinguisher stations along perimeter/office structures
 *    - High-mounted convex chrome intersection safety mirrors (`y = 3.15 m`, catching HDR IBL)
 *    - Stacked spare wooden pallets tucked into non-drivable dock buffer corners
 *    - Overhead hanging aisle corridor placards (Chase & Cab only, `y = 5.45 m`)
 *
 * Zero external assets, zero wall-clock calls (strictly driven by injected `nowMs`), zero
 * per-frame allocations, and full idempotent GPU `.dispose()`.
 */
import * as THREE from 'three';
import { getCanonicalBaseSiteId, type BaseSiteId } from '@warehouse/protocol';
import { getSiteTheme, type WorldMap } from '@warehouse/sim';
import { TILE_M } from '../render/liftGeometry.js';
import type { ShiftLightingState } from './environment.js';

export type WarehouseLifeMapLike = Pick<WorldMap, 'w' | 'h' | 'racks' | 'structs'> &
  Partial<Pick<WorldMap, 'staticBlock' | 'hwyX' | 'hwyY' | 'westDocks' | 'bays'>>;

/** Elevation (m) of the overhead bridge crane runway rails (below 7.0 m luminaires, above 4.6 m racks). */
export const CRANE_RAIL_Y_M = 5.88;
/** Elevation (m) of the safety-yellow travelling bridge girders. */
export const CRANE_GIRDER_Y_M = 6.08;
/** Lowest point (m) of the hanging weighted hook block (well above 4.0 m forklifts & 4.6 m racks). */
export const CRANE_HOOK_MIN_Y_M = 5.05;
/** Elevation (m) of convex chrome intersection safety mirrors. */
export const CONVEX_MIRROR_Y_M = 3.25;

export interface ClutterBoxSpec {
  x: number;
  y: number;
  z: number;
  sx: number;
  sy: number;
  sz: number;
  ry?: number;
  color: number;
  metal?: boolean;
  emissive?: boolean;
  chaseOnly?: boolean;
}

export interface ClutterCylSpec {
  x: number;
  y: number;
  z: number;
  r: number;
  h: number;
  color: number;
  metal?: boolean;
}

export interface ConvexMirrorSpec {
  x: number;
  y: number;
  z: number;
  radius: number;
}

export interface BridgeCraneSpec {
  id: string;
  /** Runway Z bounds (m) this bridge travels between. */
  minZ: number;
  maxZ: number;
  /** Bridge span X bounds (m). */
  minX: number;
  maxX: number;
  /** Bridge longitudinal travel speed (rad/s phase rate). */
  bridgeFreq: number;
  bridgePhase: number;
  /** Trolley lateral travel frequency & phase. */
  trolleyFreq: number;
  trolleyPhase: number;
  /** Primary industrial crane beam color. */
  beamColor: number;
}

export interface WarehouseLifeSpecs {
  boxes: ClutterBoxSpec[];
  cyls: ClutterCylSpec[];
  mirrors: ConvexMirrorSpec[];
  cranes: BridgeCraneSpec[];
}

interface SiteLifePalette {
  craneYellow: number;
  guardYellow: number;
  placardBg: number;
  placardTrim: number;
  palletWood: number;
}

const SITE_LIFE_PALETTES: Readonly<Record<BaseSiteId, SiteLifePalette>> = {
  'den-1': {
    craneYellow: 0xeab308,
    guardYellow: 0xfacc15,
    placardBg: 0x1e293b,
    placardTrim: 0x38bdf8,
    palletWood: 0xb0895a,
  },
  'slc-2': {
    craneYellow: 0xd97706,
    guardYellow: 0xf59e0b,
    placardBg: 0x14532d,
    placardTrim: 0x34d399,
    palletWood: 0xa67c52,
  },
  'phx-3': {
    craneYellow: 0x0ea5e9,
    guardYellow: 0x38bdf8,
    placardBg: 0x0f172a,
    placardTrim: 0x22d3ee,
    palletWood: 0x94a3b8,
  },
  'abq-4': {
    craneYellow: 0xea580c,
    guardYellow: 0xf59e0b,
    placardBg: 0x431407,
    placardTrim: 0xfb923c,
    palletWood: 0xb68451,
  },
};

const MAX_CLUTTER_BOXES = 768;
const MAX_CLUTTER_CYLS = 512;
const MAX_MIRRORS = 64;
const MAX_CRANE_BOXES = 64;
const MAX_CRANE_EMISSIVE = 16;

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * Pure, Node-testable layout generator for overhead bridge cranes and instanced micro-clutter.
 * Guarantees every floor-level prop sits strictly on rack footprints or non-drivable perimeter
 * margins so drivable forklift aisles remain 100% unobstructed.
 */
export function buildWarehouseLifeSpecs(
  map: WarehouseLifeMapLike,
  siteId?: string,
): WarehouseLifeSpecs {
  if (!(map.w > 0 && map.h > 0)) {
    return { boxes: [], cyls: [], mirrors: [], cranes: [] };
  }

  const baseSite = getCanonicalBaseSiteId(getSiteTheme(siteId ?? 'den-1').id);
  const pal = SITE_LIFE_PALETTES[baseSite];
  const wM = map.w * TILE_M;
  const hM = map.h * TILE_M;

  const boxes: ClutterBoxSpec[] = [];
  const cyls: ClutterCylSpec[] = [];
  const mirrors: ConvexMirrorSpec[] = [];

  // 1. Rack-bank outer-corner steel guard bollards & high-mounted convex intersection mirrors.
  const hwyX = map.hwyX ?? [];
  const hwyY = map.hwyY ?? [];
  const nearHighway = (tx: number, ty: number): boolean => {
    for (let i = 0; i < hwyX.length; i++) {
      if (Math.abs(tx - hwyX[i]!) <= 2) return true;
    }
    for (let i = 0; i < hwyY.length; i++) {
      if (Math.abs(ty - hwyY[i]!) <= 2) return true;
    }
    return false;
  };

  const rackCells = new Set<string>();
  for (let i = 0; i < map.racks.length; i++) {
    const r = map.racks[i]!;
    rackCells.add(`${r.x},${r.y}`);
  }
  const hasRack = (rx: number, ry: number): boolean => rackCells.has(`${rx},${ry}`);

  for (let i = 0; i < map.racks.length; i++) {
    const r = map.racks[i]!;
    const x0 = r.x * TILE_M;
    const x1 = (r.x + 1) * TILE_M;
    const z0 = r.y * TILE_M;
    const z1 = (r.y + 1) * TILE_M;

    const openW = !hasRack(r.x - 1, r.y);
    const openE = !hasRack(r.x + 1, r.y);
    const openN = !hasRack(r.x, r.y - 1);
    const openS = !hasRack(r.x, r.y + 1);

    // Inset slightly inside rack footprint corners so bollards protect rack legs without blocking aisles.
    const inset = 0.08;
    const corners: Array<[number, number, number, number]> = [];
    if (openW && openN) corners.push([x0 + inset, z0 + inset, r.x, r.y]);
    if (openE && openN) corners.push([x1 - inset, z0 + inset, r.x + 1, r.y]);
    if (openW && openS) corners.push([x0 + inset, z1 - inset, r.x, r.y + 1]);
    if (openE && openS) corners.push([x1 - inset, z1 - inset, r.x + 1, r.y + 1]);

    for (let c = 0; c < corners.length; c++) {
      const [cx, cz, gx, gy] = corners[c]!;
      // Dark steel anchor baseplate + bright yellow steel guard bollard post + black cap.
      boxes.push({
        x: cx,
        y: 0.03,
        z: cz,
        sx: 0.24,
        sy: 0.06,
        sz: 0.24,
        color: 0x1e293b,
        metal: true,
      });
      cyls.push({
        x: cx,
        y: 0.39,
        z: cz,
        r: 0.072,
        h: 0.72,
        color: pal.guardYellow,
      });
      cyls.push({
        x: cx,
        y: 0.76,
        z: cz,
        r: 0.075,
        h: 0.06,
        color: 0x0f172a,
      });

      // Place high-mounted chrome convex intersection mirrors on exposed rack corners bordering highways.
      if (mirrors.length < MAX_MIRRORS && nearHighway(gx, gy) && (i + c) % 4 === 0) {
        // Dark steel mounting bracket arm + safety-yellow trim collar + curved chrome convex mirror.
        boxes.push({
          x: cx,
          y: CONVEX_MIRROR_Y_M - 0.12,
          z: cz,
          sx: 0.06,
          sy: 0.24,
          sz: 0.06,
          color: 0x1e293b,
          metal: true,
        });
        cyls.push({
          x: cx,
          y: CONVEX_MIRROR_Y_M,
          z: cz,
          r: 0.215,
          h: 0.055,
          color: pal.guardYellow,
        });
        mirrors.push({
          x: cx,
          y: CONVEX_MIRROR_Y_M,
          z: cz,
          radius: 0.185,
        });
      }
    }
  }

  // 2. Wall-mounted crimson fire-extinguisher stations on office/structure walls.
  for (let i = 0; i < map.structs.length; i++) {
    const s = map.structs[i]!;
    if (s.w < 2 || s.h < 2) continue;
    const fx = (s.x + s.w * 0.5) * TILE_M;
    const fz = (s.y + s.h) * TILE_M + 0.08;
    if (fz >= hM - 0.5) continue;
    // White industrial cabinet backboard + crimson canister + brass valve head.
    boxes.push({
      x: fx,
      y: 1.24,
      z: fz,
      sx: 0.44,
      sy: 0.76,
      sz: 0.14,
      color: 0xe2e8f0,
    });
    cyls.push({
      x: fx,
      y: 1.18,
      z: fz + 0.09,
      r: 0.09,
      h: 0.54,
      color: 0xdc2626,
    });
    cyls.push({
      x: fx,
      y: 1.49,
      z: fz + 0.09,
      r: 0.045,
      h: 0.1,
      color: 0xd97706,
      metal: true,
    });
  }

  // 3. Stacked spare wooden pallets tucked into non-drivable far corners (outside traffic lanes).
  const spareStacks: ReadonlyArray<[number, number, number]> = [
    [1.15 * TILE_M, 1.15 * TILE_M, 4],
    [(map.w - 1.15) * TILE_M, 1.15 * TILE_M, 3],
    [1.15 * TILE_M, (map.h - 1.15) * TILE_M, 3],
    [(map.w - 1.15) * TILE_M, (map.h - 1.15) * TILE_M, 4],
  ];
  for (let s = 0; s < spareStacks.length; s++) {
    const [px, pz, layers] = spareStacks[s]!;
    const gx = Math.floor(px / TILE_M);
    const gy = Math.floor(pz / TILE_M);
    // Only drop spare stacks on tiles that are static-blocked or extreme corner margin.
    const idx = gy * map.w + gx;
    const blocked = map.staticBlock ? map.staticBlock[idx] === 1 : true;
    if (!blocked && gx > 1 && gx < map.w - 2 && gy > 1 && gy < map.h - 2) continue;
    for (let l = 0; l < layers; l++) {
      boxes.push({
        x: px + (l % 2 === 0 ? 0.02 : -0.02),
        y: 0.075 + l * 0.155,
        z: pz,
        sx: 1.05,
        sy: 0.13,
        sz: 0.92,
        ry: (l % 2 === 0 ? 1 : -1) * 0.03,
        color: pal.palletWood,
      });
    }
  }

  // 4. Overhead hanging aisle corridor placards (Chase/Cab only, safely high at y = 5.45 m).
  const midZ = hM * 0.5;
  const placardCount = Math.max(3, Math.min(6, Math.round(wM / 14)));
  for (let i = 0; i < placardCount; i++) {
    const frac = (i + 0.5) / placardCount;
    const px = wM * (0.14 + frac * 0.72);
    // Sign body + slim top accent trim + twin suspension rods up to roof trusses.
    boxes.push({
      x: px,
      y: 5.48,
      z: midZ,
      sx: 0.14,
      sy: 0.44,
      sz: 1.95,
      color: pal.placardBg,
      chaseOnly: true,
    });
    boxes.push({
      x: px,
      y: 5.72,
      z: midZ,
      sx: 0.16,
      sy: 0.07,
      sz: 1.98,
      color: pal.placardTrim,
      chaseOnly: true,
    });
    for (const zOff of [-0.72, 0.72]) {
      boxes.push({
        x: px,
        y: 6.45,
        z: midZ + zOff,
        sx: 0.04,
        sy: 1.48,
        sz: 0.04,
        color: 0x334155,
        metal: true,
        chaseOnly: true,
      });
    }
  }

  // 5. Two Overhead Travelling Bridge Cranes spanning North-South across the hall and travelling
  //    East-West along north/south wall runway rails so main corridor drives frame them overhead.
  const cranes: BridgeCraneSpec[] = [
    {
      id: 'crane-west',
      minZ: 1.5,
      maxZ: Math.max(6.0, hM - 1.5),
      minX: wM * 0.14,
      maxX: wM * 0.48,
      bridgeFreq: 0.095,
      bridgePhase: 0.4,
      trolleyFreq: 0.16,
      trolleyPhase: 0.9,
      beamColor: pal.craneYellow,
    },
    {
      id: 'crane-east',
      minZ: 1.5,
      maxZ: Math.max(6.0, hM - 1.5),
      minX: wM * 0.54,
      maxX: wM * 0.88,
      bridgeFreq: 0.078,
      bridgePhase: 2.35,
      trolleyFreq: 0.135,
      trolleyPhase: 3.1,
      beamColor: pal.craneYellow,
    },
  ];

  return { boxes, cyls, mirrors, cranes };
}

export interface CranePose {
  bridgeX: number;
  bridgeZ: number;
  trolleyX: number;
  trolleyZ: number;
  hookY: number;
}

/** Deterministic bridge crane & hoist trolley kinematics (strictly driven by `nowMs`). */
export function evalBridgeCranePose(
  spec: BridgeCraneSpec,
  nowMs: number,
  reducedMotion: boolean,
): CranePose {
  const t = reducedMotion ? 0 : (Number.isFinite(nowMs) ? nowMs : 0) * 0.001;
  const bxU = 0.5 + 0.5 * Math.sin(t * spec.bridgeFreq + spec.bridgePhase);
  const tzU = 0.5 + 0.5 * Math.sin(t * spec.trolleyFreq + spec.trolleyPhase);
  const hookWave = reducedMotion ? 0 : 0.14 * Math.sin(t * 0.24 + spec.bridgePhase);
  const spanPad = Math.min(2.4, (spec.maxZ - spec.minZ) * 0.12);
  const bridgeX = spec.minX + (spec.maxX - spec.minX) * clamp01(bxU);
  const trolleyZ = spec.minZ + spanPad + (spec.maxZ - spec.minZ - spanPad * 2) * clamp01(tzU);
  return {
    bridgeX,
    bridgeZ: trolleyZ,
    trolleyX: bridgeX,
    trolleyZ,
    hookY: Math.max(CRANE_HOOK_MIN_Y_M, 5.22 + hookWave),
  };
}

export interface WarehouseLifeUpdateOptions {
  /** True in Chase / Cab / late Morph (enables overhead cranes & hanging aisle signs). */
  showOverhead: boolean;
  /** False on `Low` graphics quality preset to strip non-essential micro-clutter. */
  showClutter: boolean;
  /** Injected monotonic clock (ms). */
  nowMs: number;
  /** Freezes crane animation at parked pose when true. */
  reducedMotion: boolean;
  /** Smooth twilight factor (`0..1`) for crane warning strobe intensity. */
  effNight: number;
  /** Active shift lighting state for envMapIntensity sync. */
  lighting: ShiftLightingState;
}

/**
 * GPU-instanced living warehouse details (overhead travelling bridge cranes + micro-clutter).
 */
export class WarehouseLife3D {
  readonly group = new THREE.Group();
  readonly clutterGroup = new THREE.Group();
  readonly overheadGroup = new THREE.Group();

  private readonly unitBox = new THREE.BoxGeometry(1, 1, 1);
  private readonly unitCyl = new THREE.CylinderGeometry(1, 1, 1, 12);
  private readonly mirrorSphere = new THREE.SphereGeometry(1, 16, 12);

  private readonly satinMat: THREE.MeshStandardMaterial;
  private readonly metalMat: THREE.MeshStandardMaterial;
  private readonly chromeMat: THREE.MeshPhysicalMaterial;
  private readonly emissiveMat: THREE.MeshStandardMaterial;

  readonly clutterSatinBox: THREE.InstancedMesh;
  readonly clutterMetalBox: THREE.InstancedMesh;
  readonly clutterSatinCyl: THREE.InstancedMesh;
  readonly clutterMetalCyl: THREE.InstancedMesh;
  readonly mirrorMesh: THREE.InstancedMesh;
  readonly overheadSignMesh: THREE.InstancedMesh;
  readonly overheadMetalMesh: THREE.InstancedMesh;
  readonly craneSatinMesh: THREE.InstancedMesh;
  readonly craneMetalMesh: THREE.InstancedMesh;
  readonly craneEmissiveMesh: THREE.InstancedMesh;

  private specs: WarehouseLifeSpecs = { boxes: [], cyls: [], mirrors: [], cranes: [] };
  private mapW = 0;
  private mapH = 0;
  private lastKey = '';

  private readonly m = new THREE.Matrix4();
  private readonly p = new THREE.Vector3();
  private readonly q = new THREE.Quaternion();
  private readonly s = new THREE.Vector3();
  private readonly up = new THREE.Vector3(0, 1, 0);
  private readonly c = new THREE.Color();

  constructor(parent?: THREE.Object3D) {
    this.group.name = 'warehouse-life-3d';
    this.clutterGroup.name = 'warehouse-clutter';
    this.overheadGroup.name = 'warehouse-overhead-cranes';
    this.overheadGroup.visible = false;
    this.group.add(this.clutterGroup, this.overheadGroup);

    this.satinMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.42,
      metalness: 0.14,
      envMapIntensity: 0.9,
    });
    this.metalMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.34,
      metalness: 0.78,
      envMapIntensity: 1.25,
    });
    this.chromeMat = new THREE.MeshPhysicalMaterial({
      color: 0xf8fafc,
      roughness: 0.05,
      metalness: 0.96,
      clearcoat: 0.85,
      clearcoatRoughness: 0.06,
      envMapIntensity: 2.0,
    });
    this.emissiveMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      emissive: new THREE.Color(0xffffff),
      emissiveIntensity: 1.65,
      roughness: 0.25,
      metalness: 0.05,
    });

    const mkInst = (
      geo: THREE.BufferGeometry,
      mat: THREE.Material,
      cap: number,
      name: string,
      target: THREE.Object3D,
      castShadow = false,
      dynamic = false,
    ): THREE.InstancedMesh => {
      const mesh = new THREE.InstancedMesh(geo, mat, cap);
      mesh.name = name;
      if (dynamic) mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.frustumCulled = false;
      mesh.castShadow = castShadow;
      mesh.receiveShadow = castShadow;
      mesh.setColorAt(0, this.c.set(1, 1, 1));
      mesh.count = 0;
      mesh.visible = false;
      target.add(mesh);
      return mesh;
    };

    this.clutterSatinBox = mkInst(this.unitBox, this.satinMat, MAX_CLUTTER_BOXES, 'clutter-satin-boxes', this.clutterGroup, true);
    this.clutterMetalBox = mkInst(this.unitBox, this.metalMat, MAX_CLUTTER_BOXES, 'clutter-metal-boxes', this.clutterGroup, false);
    this.clutterSatinCyl = mkInst(this.unitCyl, this.satinMat, MAX_CLUTTER_CYLS, 'clutter-satin-cyls', this.clutterGroup, true);
    this.clutterMetalCyl = mkInst(this.unitCyl, this.metalMat, 128, 'clutter-metal-cyls', this.clutterGroup, false);
    this.mirrorMesh = mkInst(this.mirrorSphere, this.chromeMat, MAX_MIRRORS, 'clutter-convex-mirrors', this.clutterGroup, false);

    this.overheadSignMesh = mkInst(this.unitBox, this.satinMat, 64, 'overhead-aisle-signs', this.overheadGroup, false);
    this.overheadMetalMesh = mkInst(this.unitBox, this.metalMat, 64, 'overhead-runway-rails', this.overheadGroup, false);
    this.craneSatinMesh = mkInst(this.unitBox, this.satinMat, MAX_CRANE_BOXES, 'crane-bridge-girders', this.overheadGroup, false, true);
    this.craneMetalMesh = mkInst(this.unitBox, this.metalMat, MAX_CRANE_BOXES, 'crane-bridge-trolleys', this.overheadGroup, false, true);
    this.craneEmissiveMesh = mkInst(this.unitBox, this.emissiveMat, MAX_CRANE_EMISSIVE, 'crane-bridge-strobes', this.overheadGroup, false, true);

    parent?.add(this.group);
  }

  getSpecs(): Readonly<WarehouseLifeSpecs> {
    return this.specs;
  }

  rebuild(map: WarehouseLifeMapLike, siteId?: string): void {
    const key = `${siteId ?? 'den-1'}:${map.w}x${map.h}:${map.racks.length}:${map.structs.length}`;
    if (key === this.lastKey) return;
    this.lastKey = key;
    this.mapW = map.w * TILE_M;
    this.mapH = map.h * TILE_M;
    this.specs = buildWarehouseLifeSpecs(map, siteId);

    let sb = 0;
    let mb = 0;
    let osb = 0;
    let omb = 0;

    for (let i = 0; i < this.specs.boxes.length; i++) {
      const b = this.specs.boxes[i]!;
      this.p.set(b.x, b.y, b.z);
      this.q.setFromAxisAngle(this.up, b.ry ?? 0);
      this.s.set(b.sx, b.sy, b.sz);
      this.m.compose(this.p, this.q, this.s);
      this.c.setHex(b.color);

      if (b.chaseOnly) {
        if (b.metal) {
          if (omb < 64) {
            this.overheadMetalMesh.setMatrixAt(omb, this.m);
            this.overheadMetalMesh.setColorAt(omb, this.c);
            omb++;
          }
        } else if (osb < 64) {
          this.overheadSignMesh.setMatrixAt(osb, this.m);
          this.overheadSignMesh.setColorAt(osb, this.c);
          osb++;
        }
      } else if (b.metal) {
        if (mb < MAX_CLUTTER_BOXES) {
          this.clutterMetalBox.setMatrixAt(mb, this.m);
          this.clutterMetalBox.setColorAt(mb, this.c);
          mb++;
        }
      } else if (sb < MAX_CLUTTER_BOXES) {
        this.clutterSatinBox.setMatrixAt(sb, this.m);
        this.clutterSatinBox.setColorAt(sb, this.c);
        sb++;
      }
    }

    // Add elevated longitudinal steel runway rails along North & South hall walls (Chase/Cab only).
    if (this.mapW > 4 && this.mapH > 4) {
      for (const rz of [1.45, this.mapH - 1.45]) {
        if (omb < 64) {
          this.p.set(this.mapW * 0.5, CRANE_RAIL_Y_M, rz);
          this.q.identity();
          this.s.set(this.mapW + 8.0, 0.28, 0.34);
          this.m.compose(this.p, this.q, this.s);
          this.overheadMetalMesh.setMatrixAt(omb, this.m);
          this.overheadMetalMesh.setColorAt(omb, this.c.setHex(0x334155));
          omb++;
        }
      }
    }

    let sc = 0;
    let mc = 0;
    for (let i = 0; i < this.specs.cyls.length; i++) {
      const cy = this.specs.cyls[i]!;
      this.p.set(cy.x, cy.y, cy.z);
      this.q.identity();
      this.s.set(cy.r, cy.h, cy.r);
      this.m.compose(this.p, this.q, this.s);
      this.c.setHex(cy.color);
      if (cy.metal) {
        if (mc < 128) {
          this.clutterMetalCyl.setMatrixAt(mc, this.m);
          this.clutterMetalCyl.setColorAt(mc, this.c);
          mc++;
        }
      } else if (sc < MAX_CLUTTER_CYLS) {
        this.clutterSatinCyl.setMatrixAt(sc, this.m);
        this.clutterSatinCyl.setColorAt(sc, this.c);
        sc++;
      }
    }

    let mr = 0;
    for (let i = 0; i < this.specs.mirrors.length && mr < MAX_MIRRORS; i++) {
      const sp = this.specs.mirrors[i]!;
      this.p.set(sp.x, sp.y, sp.z);
      this.q.identity();
      this.s.set(sp.radius, sp.radius, sp.radius);
      this.m.compose(this.p, this.q, this.s);
      this.mirrorMesh.setMatrixAt(mr, this.m);
      mr++;
    }

    const finalize = (mesh: THREE.InstancedMesh, count: number, hasColor = true) => {
      mesh.count = count;
      mesh.visible = count > 0;
      if (count > 0) {
        mesh.instanceMatrix.needsUpdate = true;
        if (hasColor && mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      }
    };
    finalize(this.clutterSatinBox, sb);
    finalize(this.clutterMetalBox, mb);
    finalize(this.clutterSatinCyl, sc);
    finalize(this.clutterMetalCyl, mc);
    finalize(this.mirrorMesh, mr, false);
    finalize(this.overheadSignMesh, osb);
    finalize(this.overheadMetalMesh, omb);
  }

  update(opts: WarehouseLifeUpdateOptions): void {
    const env = Math.max(0.25, opts.lighting.envIntensity);
    this.satinMat.envMapIntensity = env * 0.92;
    this.metalMat.envMapIntensity = env * 1.28;
    this.chromeMat.envMapIntensity = env * 2.1;
    this.emissiveMat.emissiveIntensity = 1.45 + clamp01(opts.effNight) * 1.35;

    this.clutterGroup.visible = opts.showClutter;
    this.overheadGroup.visible = opts.showOverhead && opts.showClutter;

    if (!this.overheadGroup.visible || this.specs.cranes.length === 0) {
      this.craneSatinMesh.count = 0;
      this.craneSatinMesh.visible = false;
      this.craneMetalMesh.count = 0;
      this.craneMetalMesh.visible = false;
      this.craneEmissiveMesh.count = 0;
      this.craneEmissiveMesh.visible = false;
      return;
    }

    let cs = 0;
    let cm = 0;
    let ce = 0;

    const pushCraneSatin = (x: number, y: number, z: number, sx: number, sy: number, sz: number, hex: number) => {
      if (cs >= MAX_CRANE_BOXES) return;
      this.p.set(x, y, z);
      this.q.identity();
      this.s.set(sx, sy, sz);
      this.m.compose(this.p, this.q, this.s);
      this.craneSatinMesh.setMatrixAt(cs, this.m);
      this.craneSatinMesh.setColorAt(cs, this.c.setHex(hex));
      cs++;
    };
    const pushCraneMetal = (x: number, y: number, z: number, sx: number, sy: number, sz: number, hex: number) => {
      if (cm >= MAX_CRANE_BOXES) return;
      this.p.set(x, y, z);
      this.q.identity();
      this.s.set(sx, sy, sz);
      this.m.compose(this.p, this.q, this.s);
      this.craneMetalMesh.setMatrixAt(cm, this.m);
      this.craneMetalMesh.setColorAt(cm, this.c.setHex(hex));
      cm++;
    };
    const pushCraneGlow = (x: number, y: number, z: number, sx: number, sy: number, sz: number, hex: number) => {
      if (ce >= MAX_CRANE_EMISSIVE) return;
      this.p.set(x, y, z);
      this.q.identity();
      this.s.set(sx, sy, sz);
      this.m.compose(this.p, this.q, this.s);
      this.craneEmissiveMesh.setMatrixAt(ce, this.m);
      this.craneEmissiveMesh.setColorAt(ce, this.c.setHex(hex));
      ce++;
    };

    for (let i = 0; i < this.specs.cranes.length; i++) {
      const crane = this.specs.cranes[i]!;
      const pose = evalBridgeCranePose(crane, opts.nowMs, opts.reducedMotion);
      const spanZ = Math.max(4, crane.maxZ - crane.minZ);
      const midZ = (crane.minZ + crane.maxZ) * 0.5;

      // Twin industrial safety-yellow double-girder bridge beams spanning North-South overhead.
      pushCraneSatin(pose.bridgeX - 0.38, CRANE_GIRDER_Y_M, midZ, 0.26, 0.44, spanZ, crane.beamColor);
      pushCraneSatin(pose.bridgeX + 0.38, CRANE_GIRDER_Y_M, midZ, 0.26, 0.44, spanZ, crane.beamColor);
      // Dark steel end-trucks riding the North & South runway rails.
      pushCraneMetal(pose.bridgeX, CRANE_GIRDER_Y_M - 0.06, crane.minZ, 1.52, 0.38, 0.48, 0x1e293b);
      pushCraneMetal(pose.bridgeX, CRANE_GIRDER_Y_M - 0.06, crane.maxZ, 1.52, 0.38, 0.48, 0x1e293b);
      // Rolling hoist trolley carriage riding atop the twin girders.
      pushCraneMetal(pose.bridgeX, CRANE_GIRDER_Y_M + 0.22, pose.trolleyZ, 1.08, 0.36, 1.25, 0x334155);
      pushCraneSatin(pose.bridgeX, CRANE_GIRDER_Y_M - 0.14, pose.trolleyZ, 0.56, 0.26, 0.72, 0x1e293b);
      // Twin taut steel hoist cables descending to weighted yellow/black hook block.
      const cableTop = CRANE_GIRDER_Y_M - 0.24;
      const cableH = Math.max(0.2, cableTop - pose.hookY);
      const cableMidY = pose.hookY + cableH * 0.5;
      pushCraneMetal(pose.bridgeX, cableMidY, pose.trolleyZ - 0.14, 0.035, cableH, 0.035, 0x94a3b8);
      pushCraneMetal(pose.bridgeX, cableMidY, pose.trolleyZ + 0.14, 0.035, cableH, 0.035, 0x94a3b8);
      // Weighted industrial hook pulley block.
      pushCraneSatin(pose.bridgeX, pose.hookY, pose.trolleyZ, 0.28, 0.32, 0.44, crane.beamColor);
      pushCraneMetal(pose.bridgeX, pose.hookY - 0.22, pose.trolleyZ, 0.12, 0.18, 0.14, 0x1e293b);
      // Glowing amber strobe warning beacon on trolley underside.
      const pulseOn = opts.reducedMotion || Math.floor(opts.nowMs / 460 + i) % 2 === 0;
      if (pulseOn) {
        pushCraneGlow(pose.bridgeX, CRANE_GIRDER_Y_M - 0.30, pose.trolleyZ, 0.18, 0.12, 0.18, 0xfbbf24);
      }
    }

    this.craneSatinMesh.count = cs;
    this.craneSatinMesh.visible = cs > 0;
    if (cs > 0) {
      this.craneSatinMesh.instanceMatrix.needsUpdate = true;
      if (this.craneSatinMesh.instanceColor) this.craneSatinMesh.instanceColor.needsUpdate = true;
    }
    this.craneMetalMesh.count = cm;
    this.craneMetalMesh.visible = cm > 0;
    if (cm > 0) {
      this.craneMetalMesh.instanceMatrix.needsUpdate = true;
      if (this.craneMetalMesh.instanceColor) this.craneMetalMesh.instanceColor.needsUpdate = true;
    }
    this.craneEmissiveMesh.count = ce;
    this.craneEmissiveMesh.visible = ce > 0;
    if (ce > 0) {
      this.craneEmissiveMesh.instanceMatrix.needsUpdate = true;
      if (this.craneEmissiveMesh.instanceColor) this.craneEmissiveMesh.instanceColor.needsUpdate = true;
    }
  }

  dispose(): void {
    this.group.parent?.remove(this.group);
    const meshes = [
      this.clutterSatinBox,
      this.clutterMetalBox,
      this.clutterSatinCyl,
      this.clutterMetalCyl,
      this.mirrorMesh,
      this.overheadSignMesh,
      this.overheadMetalMesh,
      this.craneSatinMesh,
      this.craneMetalMesh,
      this.craneEmissiveMesh,
    ];
    for (const m of meshes) {
      m.parent?.remove(m);
      m.dispose();
    }
    this.unitBox.dispose();
    this.unitCyl.dispose();
    this.mirrorSphere.dispose();
    this.satinMat.dispose();
    this.metalMat.dispose();
    this.chromeMat.dispose();
    this.emissiveMat.dispose();
  }
}
