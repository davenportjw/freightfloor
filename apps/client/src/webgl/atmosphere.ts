/**
 * Living Warehouse 3D Atmosphere Layer:
 * - `SunbeamLayer3D`: soft, additive volumetric clerestory sunbeam shafts streaming down
 *   from the north & south high-bay clerestory windows along `lighting.sunDir`, tinted by
 *   `lighting.sunColor` and regional site character (crisp alpine DEN, botanical warm SLC,
 *   cool cleanroom PHX, warm desert ABQ). Scales smoothly with `(1 - effNight)`, fades out
 *   at dusk/night and during brownouts, and stays strictly hidden in Iso view.
 * - `StripCurtainLayer3D`: interactive translucent frosted-blue PVC vinyl strip curtains
 *   hung across cold-storage zone doorway boundaries (`y = 0.22..2.55 m`, 5 narrow overlapping
 *   strips per doorway tile) that smoothly swing outward via damped spring physics whenever
 *   any vehicle passes within `1.2` tiles (calmly vertical under `reducedMotion`).
 *
 * Zero external assets (all soft textures generated procedurally on tiny offscreen canvases)
 * and zero per-frame allocations.
 */
import * as THREE from 'three';
import { getCanonicalBaseSiteId, type BaseSiteId } from '@warehouse/protocol';
import { getSiteTheme, KIND_IDS, type Vehicle, type WorldMap } from '@warehouse/sim';
import { TILE_M } from '../render/liftGeometry.js';
import type { Pose } from '../render/motion.js';
import type { ShiftLightingState } from './environment.js';

/** Matches `CabBackdrop` clerestory vertical midpoint (`lowerH = 7.4`, `clereH = 2.6`). */
export const CLERESTORY_MID_Y_M = 8.7;
/** Matches `CabBackdrop` north/south perimeter wall setback (`padZ = 5.5 m`). */
export const CLERESTORY_PAD_Z_M = 5.5;

/** Bottom & top height (m) of hanging cold-room PVC vinyl strips. */
export const CURTAIN_BOTTOM_Y_M = 0.22;
export const CURTAIN_TOP_Y_M = 2.55;
/** Narrow overlapping PVC strips hung per doorway tile (4–5 per spec). */
export const CURTAIN_STRIPS_PER_TILE = 5;
/** Proximity radius (grid tiles) within which passing vehicles swing strips outward. */
export const CURTAIN_TRIGGER_RADIUS_TILES = 1.2;
/** Maximum outward swing deflection (rad) as a vehicle drives straight through a curtain. */
export const CURTAIN_MAX_SWING_RAD = 1.05;
/** Minimum and maximum contiguous open boundary tile span recognized as a cold doorway. */
export const CURTAIN_MIN_DOORWAY_TILES = 1;
export const CURTAIN_MAX_DOORWAY_TILES = 4;

const COLD_KIND_IDX = KIND_IDS.indexOf('cold');
const MAX_SUNBEAMS = 32;
const MAX_CURTAIN_STRIPS = 1024;
const MAX_CURTAIN_HEADERS = 128;

export type AtmosphereMapLike = Pick<WorldMap, 'w' | 'h'> &
  Partial<Pick<WorldMap, 'areas' | 'staticBlock' | 'floorK' | 'hwyX' | 'hwyY'>>;

export interface SunbeamSpec {
  id: string;
  wall: 'north' | 'south';
  /** Window origin in Three.js world metres. */
  originX: number;
  originY: number;
  originZ: number;
  /** Shaft cross-section width (m) along the clerestory ribbon. */
  widthM: number;
  /** Shaft downward reach length (m). */
  lengthM: number;
  /** Subtle per-shaft intensity multiplier for natural architectural rhythm. */
  opacityScale: number;
  /** Regional site tint RGB hex (`0xrrggbb`). */
  siteTint: number;
  /** Regional site tint blend weight (`0..1`) mixed with `lighting.sunColor`. */
  siteTintMix: number;
  /** Midday base additive opacity before `(1 - effNight)` scaling. */
  baseOpacity: number;
}

export interface SunbeamUpdateOptions {
  /** Hide completely in Iso view or when `shiftLighting === false` / `visualFx === false`. */
  visible?: boolean;
  /** Fade out during Act 2 brownout or Co-Op blackout_2x. */
  isBrownout?: boolean;
  /** Optional smooth morph fade multiplier in `[0, 1]`. */
  fadeMul?: number;
  /** Injected monotonic clock (ms) for volumetric dust-ray shimmer (frozen when `reducedMotion`). */
  nowMs?: number;
  /** Freezes volumetric shimmer & dust motes when true. */
  reducedMotion?: boolean;
}

export interface ColdCurtainDoorway {
  id: string;
  /** Doorway center in grid tile coordinates (lies directly on the cold-zone boundary edge). */
  gx: number;
  gy: number;
  /** Contiguous open doorway width in tiles (`1..4`). */
  spanTiles: number;
  /** `'x'` = curtain runs East-West (vehicles cross North-South); `'y'` = curtain runs North-South. */
  axis: 'x' | 'y';
  /** Outward unit normal pointing from the cold zone toward the adjacent aisle/highway. */
  normalX: number;
  normalY: number;
}

interface SiteSunbeamProfile {
  tint: number;
  tintMix: number;
  baseOpacity: number;
  widthM: number;
  lengthM: number;
}

const SITE_SUNBEAM_PROFILES: Readonly<Record<BaseSiteId, SiteSunbeamProfile>> = {
  // Crisp alpine daylight shafts (restrained to stay strictly below AgX selective bloom threshold)
  'den-1': {
    tint: 0xf0f7ff,
    tintMix: 0.28,
    baseOpacity: 0.068,
    widthM: 4.4,
    lengthM: 12.2,
  },
  // Botanical warm greenhouse shafts
  'slc-2': {
    tint: 0xfef3c7,
    tintMix: 0.36,
    baseOpacity: 0.082,
    widthM: 4.8,
    lengthM: 12.6,
  },
  // Cool cleanroom skylight columns
  'phx-3': {
    tint: 0xd8f3ff,
    tintMix: 0.38,
    baseOpacity: 0.06,
    widthM: 4.2,
    lengthM: 11.8,
  },
  // Warm desert terracotta sunbeams
  'abq-4': {
    tint: 0xffd79e,
    tintMix: 0.44,
    baseOpacity: 0.105,
    widthM: 4.6,
    lengthM: 13.0,
  },
};

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * Compute smooth sunbeam opacity from `effNight` and `isBrownout`:
 * - Full regional `baseOpacity` at bright midday (`effNight = 0`)
 * - Smoothly scales down with `(1 - effNight)` across golden hour & twilight
 * - Fades completely to `0` at deep dusk/night (`effNight >= 0.78`) or during brownouts
 */
export function computeSunbeamOpacity(
  effNight: number,
  baseOpacity: number,
  isBrownout = false,
): number {
  if (isBrownout || !Number.isFinite(baseOpacity) || baseOpacity <= 0) return 0;
  const nf = clamp01(effNight);
  if (nf >= 0.78) return 0;
  const day = clamp01(1 - nf / 0.78);
  return baseOpacity * day * (0.35 + 0.65 * day);
}

/**
 * Pure, Node-testable clerestory sunbeam layout builder.
 * Places interleaved volumetric light shafts along both the north and south clerestory
 * windows matching `CabBackdrop` height (`y = 8.7 m`) and wall setback (`padZ = 5.5 m`).
 */
export function buildSunbeamSpecs(
  map: Pick<WorldMap, 'w' | 'h'>,
  siteId?: string,
): SunbeamSpec[] {
  if (!(map.w > 0 && map.h > 0)) return [];
  const baseSite = getCanonicalBaseSiteId(getSiteTheme(siteId ?? 'den-1').id);
  const profile = SITE_SUNBEAM_PROFILES[baseSite];

  const wM = map.w * TILE_M;
  const hM = map.h * TILE_M;
  const countPerWall = Math.max(3, Math.min(7, Math.round(wM / 15.5)));
  const northZ = -CLERESTORY_PAD_Z_M + 0.1;
  const southZ = hM + CLERESTORY_PAD_Z_M - 0.1;

  const specs: SunbeamSpec[] = [];
  for (let i = 0; i < countPerWall; i++) {
    const fracN = (i + 0.5) / countPerWall;
    const oxN = wM * (0.09 + fracN * 0.82);
    const rhythmN = 0.9 + 0.16 * Math.sin(i * 1.9 + 0.5);
    specs.push({
      id: `north-${i}`,
      wall: 'north',
      originX: oxN,
      originY: CLERESTORY_MID_Y_M,
      originZ: northZ,
      widthM: profile.widthM * (0.94 + 0.12 * (i % 2)),
      lengthM: profile.lengthM,
      opacityScale: rhythmN,
      siteTint: profile.tint,
      siteTintMix: profile.tintMix,
      baseOpacity: profile.baseOpacity,
    });

    // Stagger south clerestory shafts slightly for interleaved volumetric depth across aisles.
    const fracS = (i + 0.68) / (countPerWall + 0.36);
    const oxS = wM * (0.09 + fracS * 0.82);
    const rhythmS = 0.72 + 0.14 * Math.cos(i * 1.7 + 0.8);
    specs.push({
      id: `south-${i}`,
      wall: 'south',
      originX: oxS,
      originY: CLERESTORY_MID_Y_M,
      originZ: southZ,
      widthM: profile.widthM * (0.92 + 0.12 * ((i + 1) % 2)),
      lengthM: profile.lengthM * 0.96,
      opacityScale: rhythmS,
      siteTint: profile.tint,
      siteTintMix: profile.tintMix,
      baseOpacity: profile.baseOpacity,
    });
  }

  return specs;
}

/**
 * Build a unit crossed-plane volumetric shaft geometry (2 intersecting quads at ±26° around Y,
 * anchored at top `y = 0` descending down to `y = -1`) so shafts stay soft and volumetric from
 * every viewing angle in Chase & Cab without collapsing edge-on.
 */
function createSunbeamGeometry(): THREE.BufferGeometry {
  const angles = [-0.45, 0.45];
  const positions: number[] = [];
  const beamNormals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (let p = 0; p < angles.length; p++) {
    const c = Math.cos(angles[p]!);
    const s = Math.sin(angles[p]!);
    const base = p * 4;
    // Unit normal orthogonal to the plane in XZ for view-angle Fresnel edge softening.
    const nx = -s;
    const nz = c;
    // Top-left, Top-right (y = 0, v = 1), Bottom-left, Bottom-right (y = -1, v = 0)
    positions.push(
      -0.5 * c, 0, -0.5 * s,
      0.5 * c, 0, 0.5 * s,
      -0.5 * c, -1, -0.5 * s,
      0.5 * c, -1, 0.5 * s,
    );
    for (let k = 0; k < 4; k++) {
      beamNormals.push(nx, 0, nz);
    }
    uvs.push(
      0, 1,
      1, 1,
      0, 0,
      1, 0,
    );
    indices.push(base, base + 2, base + 1, base + 1, base + 2, base + 3);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('aBeamNormal', new THREE.Float32BufferAttribute(beamNormals, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/**
 * Procedural 128×256 feathered volumetric sunbeam gradient texture:
 * bell-curve lateral feathering + soft top window fade-in + long tail fade-out so edges
 * never appear as hard geometric cards.
 */
function createSunbeamTexture(): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const W = 128;
  const H = 256;
  const cv = document.createElement('canvas');
  cv.width = W;
  cv.height = H;
  const g = cv.getContext('2d');
  if (g) {
    g.clearRect(0, 0, W, H);

    // Vertical shaft intensity profile (top window entry -> airy taper before hitting bright floor).
    const vGrad = g.createLinearGradient(0, 0, 0, H);
    vGrad.addColorStop(0.0, 'rgba(255,255,255,0.0)');
    vGrad.addColorStop(0.10, 'rgba(255,255,255,0.68)');
    vGrad.addColorStop(0.28, 'rgba(255,255,255,0.46)');
    vGrad.addColorStop(0.56, 'rgba(255,255,255,0.16)');
    vGrad.addColorStop(0.80, 'rgba(255,255,255,0.03)');
    vGrad.addColorStop(1.0, 'rgba(255,255,255,0.0)');
    g.fillStyle = vGrad;
    g.fillRect(0, 0, W, H);

    // Subtle internal light-ray striations for airy dust-in-sunbeam character.
    const rayGrad = g.createLinearGradient(0, 0, W, 0);
    rayGrad.addColorStop(0.0, 'rgba(255,255,255,0.0)');
    rayGrad.addColorStop(0.22, 'rgba(255,255,255,0.52)');
    rayGrad.addColorStop(0.38, 'rgba(255,255,255,0.92)');
    rayGrad.addColorStop(0.52, 'rgba(255,255,255,1.0)');
    rayGrad.addColorStop(0.66, 'rgba(255,255,255,0.85)');
    rayGrad.addColorStop(0.80, 'rgba(255,255,255,0.45)');
    rayGrad.addColorStop(1.0, 'rgba(255,255,255,0.0)');
    g.globalCompositeOperation = 'destination-in';
    g.fillStyle = rayGrad;
    g.fillRect(0, 0, W, H);
  }
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Instanced 3D clerestory sunbeam shafts (`1` draw call, additive feathered volumetric planes).
 * Strictly hidden in Iso view so top-down readability stays 100% crisp; full atmospheric presence
 * in Chase & Cab views.
 */
export class SunbeamLayer3D {
  readonly group = new THREE.Group();
  readonly mesh: THREE.InstancedMesh;
  readonly material: THREE.MeshBasicMaterial;
  readonly texture: THREE.CanvasTexture | null;
  readonly shaderUniforms = { uBeamTime: { value: 0 } };

  private readonly geo: THREE.BufferGeometry;
  private specs: SunbeamSpec[] = [];
  private lastBuildKey = '';

  private readonly downAxis = new THREE.Vector3(0, -1, 0);
  private readonly dirScratch = new THREE.Vector3();
  private readonly posScratch = new THREE.Vector3();
  private readonly quatScratch = new THREE.Quaternion();
  private readonly scaleScratch = new THREE.Vector3();
  private readonly matScratch = new THREE.Matrix4();
  private readonly colorA = new THREE.Color();
  private readonly colorB = new THREE.Color();

  constructor(parent?: THREE.Object3D) {
    this.group.name = 'sunbeam-layer-3d';
    this.group.visible = false;

    this.geo = createSunbeamGeometry();
    this.texture = createSunbeamTexture();
    this.material = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      map: this.texture,
      transparent: true,
      opacity: 0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      fog: true,
    });
    const beamUniforms = this.shaderUniforms;
    this.material.customProgramCacheKey = () => 'ff-volumetric-sunbeam-v2';
    this.material.onBeforeCompile = (shader) => {
      shader.uniforms['uBeamTime'] = beamUniforms.uBeamTime;
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          [
            '#include <common>',
            'attribute vec3 aBeamNormal;',
            'varying vec3 vBeamWorldPos;',
            'varying vec3 vBeamWorldNormal;',
          ].join('\n'),
        )
        .replace(
          '#include <begin_vertex>',
          [
            '#include <begin_vertex>',
            'vec4 beamLocalPos = vec4(transformed, 1.0);',
            '#ifdef USE_INSTANCING',
            '  vBeamWorldPos = (modelMatrix * instanceMatrix * beamLocalPos).xyz;',
            '  vBeamWorldNormal = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * aBeamNormal);',
            '#else',
            '  vBeamWorldPos = (modelMatrix * beamLocalPos).xyz;',
            '  vBeamWorldNormal = normalize(mat3(modelMatrix) * aBeamNormal);',
            '#endif',
          ].join('\n'),
        );
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          [
            '#include <common>',
            'uniform float uBeamTime;',
            'varying vec3 vBeamWorldPos;',
            'varying vec3 vBeamWorldNormal;',
          ].join('\n'),
        )
        .replace(
          '#include <dithering_fragment>',
          [
            'vec3 beamView = normalize(cameraPosition - vBeamWorldPos);',
            'float beamNdotV = abs(dot(normalize(vBeamWorldNormal), beamView));',
            'float beamFresnel = smoothstep(0.06, 0.52, beamNdotV);',
            'float beamFloorFade = smoothstep(0.18, 1.65, vBeamWorldPos.y);',
            'float beamRayWave = 0.86 + 0.14 * sin(vBeamWorldPos.x * 1.6 + vBeamWorldPos.z * 1.1 - uBeamTime * 0.45);',
            'float moteA = smoothstep(0.84, 0.99, sin(vBeamWorldPos.x * 2.8 + uBeamTime * 0.32) * cos(vBeamWorldPos.y * 3.1 - uBeamTime * 0.38 + vBeamWorldPos.z * 2.2));',
            'float moteB = smoothstep(0.87, 0.99, cos(vBeamWorldPos.x * 4.7 - uBeamTime * 0.26 + vBeamWorldPos.z * 3.9) * sin(vBeamWorldPos.y * 5.2 + uBeamTime * 0.29));',
            'float beamDust = 1.0 + (moteA * 0.34 + moteB * 0.22) * beamFloorFade;',
            'gl_FragColor.a *= beamFresnel * beamFloorFade * beamRayWave * beamDust;',
            '#include <dithering_fragment>',
          ].join('\n'),
        );
    };

    this.mesh = new THREE.InstancedMesh(this.geo, this.material, MAX_SUNBEAMS);
    this.mesh.name = 'clerestory-sunbeams';
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 3;
    this.mesh.setColorAt(0, this.colorA.set(1, 1, 1));
    this.mesh.count = 0;
    this.mesh.visible = false;
    this.group.add(this.mesh);

    parent?.add(this.group);
  }

  /** Readonly active sunbeam layout specs. */
  getSpecs(): readonly SunbeamSpec[] {
    return this.specs;
  }

  /** Rebuild sunbeam specs for the active map dimensions and site theme. */
  rebuild(map: Pick<WorldMap, 'w' | 'h'>, siteId?: string): void {
    const key = `${siteId ?? 'den-1'}:${map.w}x${map.h}`;
    if (key === this.lastBuildKey) return;
    this.lastBuildKey = key;
    this.specs = buildSunbeamSpecs(map, siteId).slice(0, MAX_SUNBEAMS);
    if (this.specs.length === 0) {
      this.mesh.count = 0;
      this.mesh.visible = false;
      this.group.visible = false;
    }
  }

  /** Update shaft tilt angles, regional sun tint, and `(1 - effNight)` opacity smoothly. */
  update(
    lighting: ShiftLightingState,
    effNight: number,
    opts: SunbeamUpdateOptions = {},
  ): void {
    const wantVisible = opts.visible !== false;
    const fadeMul = opts.fadeMul !== undefined ? clamp01(opts.fadeMul) : 1;
    const count = this.specs.length;

    if (!wantVisible || count === 0 || fadeMul <= 0.002) {
      this.material.opacity = 0;
      this.mesh.visible = false;
      this.group.visible = false;
      return;
    }

    const baseOpacity = this.specs[0]!.baseOpacity;
    const opacity = computeSunbeamOpacity(effNight, baseOpacity, Boolean(opts.isBrownout)) * fadeMul;
    if (opacity <= 0.002) {
      this.material.opacity = 0;
      this.mesh.visible = false;
      this.group.visible = false;
      return;
    }

    this.material.opacity = opacity;
    const tSec =
      opts.reducedMotion || !Number.isFinite(opts.nowMs)
        ? 0
        : (((opts.nowMs! * 0.001) % 3600) + 3600) % 3600;
    this.shaderUniforms.uBeamTime.value = tSec;
    const [sx, sy, sz] = lighting.sunDir;
    // Ray points away from sun (-sunDir) with guaranteed downward & inward warehouse slope.
    const rayY = -Math.max(0.42, Math.abs(sy));
    const inwardZ = Math.max(0.28, Math.abs(sz));

    for (let i = 0; i < count; i++) {
      const spec = this.specs[i]!;
      const rayZ = spec.wall === 'north' ? inwardZ : -inwardZ;
      // Keep north & south shafts synchronously tracking the sun's East-West sweep.
      this.dirScratch.set(-sx * 0.85, rayY, rayZ).normalize();
      this.quatScratch.setFromUnitVectors(this.downAxis, this.dirScratch);
      this.posScratch.set(spec.originX, spec.originY, spec.originZ);
      this.scaleScratch.set(spec.widthM, spec.lengthM, spec.widthM);
      this.matScratch.compose(this.posScratch, this.quatScratch, this.scaleScratch);
      this.mesh.setMatrixAt(i, this.matScratch);

      // Blend lighting.sunColor with regional character tint and subtle per-shaft rhythm.
      this.colorA.setHex(lighting.sunColor);
      this.colorB.setHex(spec.siteTint);
      this.colorA.lerp(this.colorB, spec.siteTintMix).multiplyScalar(spec.opacityScale);
      this.mesh.setColorAt(i, this.colorA);
    }

    this.mesh.count = count;
    this.mesh.visible = true;
    this.group.visible = true;
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
  }

  refreshTexture(): void {
    if (this.texture) this.texture.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.parent?.remove(this.mesh);
    this.group.parent?.remove(this.group);
    this.geo.dispose();
    this.texture?.dispose();
    this.material.dispose();
    this.mesh.dispose();
  }
}

// ---------------------------------------------------------------------------
// Interactive Cold-Room PVC Strip Curtains
// ---------------------------------------------------------------------------

/**
 * Pure, Node-testable cold-room doorway detector.
 * Scans `map.areas` with `kind === 'cold'` for open doorway boundary edges (1–4 tile spans
 * where a non-blocked cold tile borders a non-blocked non-cold aisle/highway tile).
 */
export function findColdCurtainDoorways(map: AtmosphereMapLike): ColdCurtainDoorway[] {
  const w = map.w;
  const h = map.h;
  const areas = map.areas;
  if (!(w > 2 && h > 2) || !areas || areas.length === 0) return [];

  const coldAreas = areas.filter((a) => a.kind === 'cold' && a.w > 0 && a.h > 0);
  if (coldAreas.length === 0) return [];

  const floorK = map.floorK;
  const staticBlock = map.staticBlock;
  let hasColdFloorK = false;
  if (floorK && floorK.length >= w * h && COLD_KIND_IDX >= 0) {
    for (let i = 0; i < w * h; i++) {
      if (floorK[i] === COLD_KIND_IDX) {
        hasColdFloorK = true;
        break;
      }
    }
  }

  const hwyXSet = map.hwyX ? new Set(map.hwyX) : null;
  const hwyY = map.hwyY ?? null;

  const isInBounds = (x: number, y: number): boolean =>
    x >= 1 && x <= w - 2 && y >= 1 && y <= h - 2;

  const isTileBlocked = (x: number, y: number): boolean => {
    if (!isInBounds(x, y)) return true;
    if (staticBlock && staticBlock.length >= w * h) {
      return staticBlock[y * w + x] !== 0;
    }
    return false;
  };

  const isHighwayTile = (x: number, y: number): boolean => {
    if (hwyXSet && hwyXSet.has(x)) return true;
    if (hwyY) {
      for (let i = 0; i < hwyY.length; i++) {
        const hy = hwyY[i]!;
        if (y === hy || y === hy + 1) return true;
      }
    }
    return false;
  };

  const isColdTile = (x: number, y: number): boolean => {
    if (!isInBounds(x, y)) return false;
    if (hasColdFloorK && floorK) {
      return floorK[y * w + x] === COLD_KIND_IDX;
    }
    if (isHighwayTile(x, y)) return false;
    for (let i = 0; i < coldAreas.length; i++) {
      const a = coldAreas[i]!;
      if (x >= a.x && x < a.x + a.w && y >= a.y && y < a.y + a.h) return true;
    }
    return false;
  };

  const doorways: ColdCurtainDoorway[] = [];
  const seenKeys = new Set<string>();

  const emitRuns = (
    axis: 'x' | 'y',
    fixedCoord: number,
    edgeCoord: number,
    start: number,
    endExclusive: number,
    nx: number,
    ny: number,
  ) => {
    let runStart = -1;
    const flush = (runEnd: number) => {
      if (runStart < 0) return;
      const span = runEnd - runStart;
      if (span >= CURTAIN_MIN_DOORWAY_TILES && span <= CURTAIN_MAX_DOORWAY_TILES) {
        const gx = axis === 'x' ? runStart + span * 0.5 : edgeCoord;
        const gy = axis === 'x' ? edgeCoord : runStart + span * 0.5;
        const dedupKey = `${axis}:${gx.toFixed(2)},${gy.toFixed(2)}:${span}`;
        if (!seenKeys.has(dedupKey)) {
          seenKeys.add(dedupKey);
          doorways.push({
            id: `cold-door-${doorways.length}`,
            gx,
            gy,
            spanTiles: span,
            axis,
            normalX: nx,
            normalY: ny,
          });
        }
      }
      runStart = -1;
    };

    for (let v = start; v < endExclusive; v++) {
      const ix = axis === 'x' ? v : fixedCoord;
      const iy = axis === 'x' ? fixedCoord : v;
      const ox = ix + nx;
      const oy = iy + ny;
      const qualifies =
        !isTileBlocked(ix, iy) &&
        isColdTile(ix, iy) &&
        !isTileBlocked(ox, oy) &&
        !isColdTile(ox, oy);
      if (qualifies) {
        if (runStart < 0) runStart = v;
      } else {
        flush(v);
      }
    }
    flush(endExclusive);
  };

  for (let i = 0; i < coldAreas.length; i++) {
    const a = coldAreas[i]!;
    // North edge (y = a.y, boundary line at gy = a.y, outward normal -Y)
    emitRuns('x', a.y, a.y, a.x, a.x + a.w, 0, -1);
    // South edge (y = a.y + a.h - 1, boundary line at gy = a.y + a.h, outward normal +Y)
    emitRuns('x', a.y + a.h - 1, a.y + a.h, a.x, a.x + a.w, 0, 1);
    // West edge (x = a.x, boundary line at gx = a.x, outward normal -X)
    emitRuns('y', a.x, a.x, a.y, a.y + a.h, -1, 0);
    // East edge (x = a.x + a.w - 1, boundary line at gx = a.x + a.w, outward normal +X)
    emitRuns('y', a.x + a.w - 1, a.x + a.w, a.y, a.y + a.h, 1, 0);
  }

  return doorways;
}

/**
 * Procedural 64×128 frosted-blue PVC vinyl strip texture with glossy specular center rib
 * and crisp translucent frosted side edges.
 */
function createStripCurtainTexture(): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const W = 64;
  const H = 128;
  const cv = document.createElement('canvas');
  cv.width = W;
  cv.height = H;
  const g = cv.getContext('2d');
  if (g) {
    // Base translucent ice-blue PVC body
    const hGrad = g.createLinearGradient(0, 0, W, 0);
    hGrad.addColorStop(0.0, 'rgba(224,244,255,0.92)');
    hGrad.addColorStop(0.10, 'rgba(186,230,253,0.68)');
    hGrad.addColorStop(0.36, 'rgba(219,244,255,0.82)');
    hGrad.addColorStop(0.50, 'rgba(240,250,255,0.94)');
    hGrad.addColorStop(0.64, 'rgba(219,244,255,0.80)');
    hGrad.addColorStop(0.90, 'rgba(186,230,253,0.68)');
    hGrad.addColorStop(1.0, 'rgba(224,244,255,0.92)');
    g.fillStyle = hGrad;
    g.fillRect(0, 0, W, H);

    // Subtle frosted condensation toward the bottom edge and crisp steel clamp shadow at top.
    const vGrad = g.createLinearGradient(0, 0, 0, H);
    vGrad.addColorStop(0.0, 'rgba(148,163,184,0.35)');
    vGrad.addColorStop(0.06, 'rgba(255,255,255,0.0)');
    vGrad.addColorStop(0.75, 'rgba(255,255,255,0.05)');
    vGrad.addColorStop(1.0, 'rgba(224,242,254,0.28)');
    g.fillStyle = vGrad;
    g.fillRect(0, 0, W, H);
  }
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

interface StripState {
  /** World grid tile position of this strip's top hinge. */
  gx: number;
  gy: number;
  /** Slight depth stagger along doorway normal (m) so overlapping strips never z-fight. */
  staggerM: number;
  widthM: number;
  baseYaw: number;
  /** Positive swing axis unit normal in grid space (always aligns with local +Z after baseYaw). */
  swingNormalX: number;
  swingNormalY: number;
  angle: number;
  vel: number;
  phase: number;
}

/**
 * Interactive 3D cold-room PVC strip curtain layer (`y = 0.22..2.55 m`, 5 narrow overlapping
 * frosted-blue vinyl strips per doorway tile + dark brushed-aluminum header rails).
 * Swings smoothly via damped spring physics when any vehicle passes within `1.2` tiles;
 * stays calmly vertical (`angle = 0`) under `reducedMotion`.
 */
export class StripCurtainLayer3D {
  readonly group = new THREE.Group();
  readonly stripMesh: THREE.InstancedMesh;
  readonly headerMesh: THREE.InstancedMesh;
  readonly stripMaterial: THREE.MeshStandardMaterial;
  readonly headerMaterial: THREE.MeshStandardMaterial;
  readonly texture: THREE.CanvasTexture | null;

  private readonly stripGeo: THREE.BufferGeometry;
  private readonly headerGeo: THREE.BufferGeometry;
  private doorways: ColdCurtainDoorway[] = [];
  private strips: StripState[] = [];
  private lastBuildKey = '';
  private dirtyMatrices = true;

  private readonly up = new THREE.Vector3(0, 1, 0);
  private readonly hingeAxis = new THREE.Vector3(1, 0, 0);
  private readonly posScratch = new THREE.Vector3();
  private readonly scaleScratch = new THREE.Vector3();
  private readonly quatBase = new THREE.Quaternion();
  private readonly quatSwing = new THREE.Quaternion();
  private readonly matScratch = new THREE.Matrix4();

  constructor(parent?: THREE.Object3D) {
    this.group.name = 'strip-curtain-layer-3d';
    this.group.visible = false;

    // Top-pivoted unit box (`y = 0` at top hinge, `y = -1` at bottom edge).
    this.stripGeo = new THREE.BoxGeometry(1, 1, 1);
    this.stripGeo.translate(0, -0.5, 0);
    this.headerGeo = new THREE.BoxGeometry(1, 1, 1);

    this.texture = createStripCurtainTexture();
    this.stripMaterial = new THREE.MeshStandardMaterial({
      color: 0xcbeeff,
      map: this.texture,
      emissive: new THREE.Color(0x38bdf8),
      emissiveIntensity: 0.08,
      roughness: 0.24,
      metalness: 0.08,
      envMapIntensity: 0.9,
      transparent: true,
      opacity: 0.48,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.headerMaterial = new THREE.MeshStandardMaterial({
      color: 0x334155,
      roughness: 0.42,
      metalness: 0.65,
      envMapIntensity: 0.75,
    });

    this.stripMesh = new THREE.InstancedMesh(this.stripGeo, this.stripMaterial, MAX_CURTAIN_STRIPS);
    this.stripMesh.name = 'cold-strip-curtains';
    this.stripMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.stripMesh.frustumCulled = false;
    this.stripMesh.renderOrder = 2;
    this.stripMesh.count = 0;
    this.stripMesh.visible = false;
    this.group.add(this.stripMesh);

    this.headerMesh = new THREE.InstancedMesh(this.headerGeo, this.headerMaterial, MAX_CURTAIN_HEADERS);
    this.headerMesh.name = 'cold-strip-headers';
    this.headerMesh.frustumCulled = false;
    this.headerMesh.count = 0;
    this.headerMesh.visible = false;
    this.group.add(this.headerMesh);

    parent?.add(this.group);
  }

  /** Readonly list of detected cold-room doorways. */
  getDoorways(): readonly ColdCurtainDoorway[] {
    return this.doorways;
  }

  /** Number of individual hanging PVC strips currently instantiated. */
  stripCount(): number {
    return this.strips.length;
  }

  /** Snapshot of current strip swing angles (rad) for deterministic testing. */
  getStripAngles(): number[] {
    return this.strips.map((s) => s.angle);
  }

  /** Maximum absolute swing deflection across all strips (rad). */
  maxSwingAngle(): number {
    let max = 0;
    for (let i = 0; i < this.strips.length; i++) {
      const a = Math.abs(this.strips[i]!.angle);
      if (a > max) max = a;
    }
    return max;
  }

  /** Detect cold-room doorways for `map` and construct mounting headers + hanging vinyl strips. */
  rebuild(map: AtmosphereMapLike, siteId?: string): void {
    const areaSig = map.areas
      ? map.areas
          .filter((a) => a.kind === 'cold')
          .map((a) => `${a.x},${a.y},${a.w}x${a.h}`)
          .join('|')
      : '';
    const key = `${siteId ?? 'den-1'}:${map.w}x${map.h}:${areaSig}`;
    if (key === this.lastBuildKey) return;
    this.lastBuildKey = key;

    this.doorways = findColdCurtainDoorways(map);
    this.strips = [];

    const stripW = (TILE_M / CURTAIN_STRIPS_PER_TILE) * 1.18; // 18% overlap between neighboring PVC strips
    let headerN = 0;

    for (let d = 0; d < this.doorways.length; d++) {
      const dw = this.doorways[d]!;
      const baseYaw = dw.axis === 'x' ? 0 : Math.PI / 2;
      // Local +Z after R_y(baseYaw): (0, 0, 1) when baseYaw=0, (1, 0, 0) when baseYaw=π/2.
      const swingNormalX = dw.axis === 'x' ? 0 : 1;
      const swingNormalY = dw.axis === 'x' ? 1 : 0;

      // Brushed-aluminum overhead mounting rail at y = CURTAIN_TOP_Y_M + 0.045 m.
      if (headerN < MAX_CURTAIN_HEADERS) {
        this.posScratch.set(dw.gx * TILE_M, CURTAIN_TOP_Y_M + 0.045, dw.gy * TILE_M);
        this.quatBase.setFromAxisAngle(this.up, baseYaw);
        this.scaleScratch.set(dw.spanTiles * TILE_M + 0.08, 0.09, 0.09);
        this.matScratch.compose(this.posScratch, this.quatBase, this.scaleScratch);
        this.headerMesh.setMatrixAt(headerN++, this.matScratch);
      }

      const count = dw.spanTiles * CURTAIN_STRIPS_PER_TILE;
      for (let s = 0; s < count; s++) {
        if (this.strips.length >= MAX_CURTAIN_STRIPS) break;
        const u = ((s + 0.5) / count - 0.5) * dw.spanTiles;
        const gx = dw.axis === 'x' ? dw.gx + u : dw.gx;
        const gy = dw.axis === 'x' ? dw.gy : dw.gy + u;
        this.strips.push({
          gx,
          gy,
          staggerM: s % 2 === 0 ? -0.008 : 0.008,
          widthM: stripW,
          baseYaw,
          swingNormalX,
          swingNormalY,
          angle: 0,
          vel: 0,
          phase: d * 1.73 + s * 0.61,
        });
      }
    }

    this.headerMesh.count = headerN;
    this.headerMesh.visible = headerN > 0;
    if (headerN > 0) this.headerMesh.instanceMatrix.needsUpdate = true;

    this.stripMesh.count = this.strips.length;
    this.stripMesh.visible = this.strips.length > 0;
    this.dirtyMatrices = true;
    this.syncStripMatrices();
  }

  /**
   * Step damped strip spring angles in response to nearby vehicles (radius `1.2` tiles) and
   * upload updated transforms. Keeps strips calmly vertical (`angle = 0`) under `reducedMotion`.
   */
  update(
    vehicles: readonly Vehicle[],
    poses: ReadonlyMap<string, Pose>,
    dtMs: number,
    nowMs: number,
    reducedMotion: boolean,
    visible = true,
  ): void {
    const hasStrips = this.strips.length > 0;
    const show = Boolean(visible) && hasStrips;
    this.group.visible = show;
    if (!show) return;

    const dtSec = Math.min(0.05, Math.max(0.001, Number.isFinite(dtMs) ? dtMs / 1000 : 1 / 60));
    const stiffness = 58;
    const damping = 10.5;
    let moved = this.dirtyMatrices;

    for (let i = 0; i < this.strips.length; i++) {
      const strip = this.strips[i]!;
      if (reducedMotion) {
        if (strip.angle !== 0 || strip.vel !== 0) {
          strip.angle = 0;
          strip.vel = 0;
          moved = true;
        }
        continue;
      }

      let targetAngle = 0;
      let strongestAbs = 0;

      for (let vIdx = 0; vIdx < vehicles.length; vIdx++) {
        const v = vehicles[vIdx]!;
        if (v.wheelPaused) continue;
        const pose = poses.get(v.id);
        if (!pose) continue;

        const dx = strip.gx - pose.x;
        const dy = strip.gy - pose.y;
        const dist = Math.hypot(dx, dy);
        if (dist >= CURTAIN_TRIGGER_RADIUS_TILES) continue;

        const u = clamp01(1 - dist / CURTAIN_TRIGGER_RADIUS_TILES);
        const mag = Math.pow(u, 0.72) * CURTAIN_MAX_SWING_RAD;
        if (mag <= strongestAbs) continue;

        const proj = dx * strip.swingNormalX + dy * strip.swingNormalY;
        let dirSign: number;
        if (Math.abs(proj) > 0.08) {
          dirSign = proj > 0 ? 1 : -1;
        } else {
          const headProj = Math.cos(pose.a) * strip.swingNormalX + Math.sin(pose.a) * strip.swingNormalY;
          dirSign = headProj >= 0 ? 1 : -1;
        }
        strongestAbs = mag;
        targetAngle = dirSign * mag;
      }

      // Gentle ambient cold-air draft flutter when idle.
      if (strongestAbs === 0) {
        targetAngle = 0.026 * Math.sin(nowMs * 0.0018 + strip.phase);
      }

      const acc = stiffness * (targetAngle - strip.angle) - damping * strip.vel;
      strip.vel += acc * dtSec;
      const nextAngle = Math.max(-1.25, Math.min(1.25, strip.angle + strip.vel * dtSec));
      if (Math.abs(nextAngle - strip.angle) > 1e-5 || Math.abs(strip.vel) > 1e-5) {
        moved = true;
      }
      strip.angle = nextAngle;
    }

    if (moved) {
      this.syncStripMatrices();
      this.dirtyMatrices = false;
    }
  }

  private syncStripMatrices(): void {
    const stripH = CURTAIN_TOP_Y_M - CURTAIN_BOTTOM_Y_M;
    const n = this.strips.length;
    for (let i = 0; i < n; i++) {
      const s = this.strips[i]!;
      const wx = s.gx * TILE_M + s.swingNormalX * s.staggerM;
      const wz = s.gy * TILE_M + s.swingNormalY * s.staggerM;
      this.posScratch.set(wx, CURTAIN_TOP_Y_M, wz);
      this.quatBase.setFromAxisAngle(this.up, s.baseYaw);
      if (s.angle !== 0) {
        // Negative X rotation swings top-pivoted (-Y) strip toward local +Z (aligned with swingNormal).
        this.quatSwing.setFromAxisAngle(this.hingeAxis, -s.angle);
        this.quatBase.multiply(this.quatSwing);
      }
      this.scaleScratch.set(s.widthM, stripH, 0.014);
      this.matScratch.compose(this.posScratch, this.quatBase, this.scaleScratch);
      this.stripMesh.setMatrixAt(i, this.matScratch);
    }
    this.stripMesh.count = n;
    this.stripMesh.visible = n > 0;
    if (n > 0) this.stripMesh.instanceMatrix.needsUpdate = true;
  }

  refreshTexture(): void {
    if (this.texture) this.texture.needsUpdate = true;
  }

  dispose(): void {
    this.stripMesh.parent?.remove(this.stripMesh);
    this.headerMesh.parent?.remove(this.headerMesh);
    this.group.parent?.remove(this.group);
    this.stripGeo.dispose();
    this.headerGeo.dispose();
    this.texture?.dispose();
    this.stripMaterial.dispose();
    this.headerMaterial.dispose();
    this.stripMesh.dispose();
    this.headerMesh.dispose();
  }
}
