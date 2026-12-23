/**
 * Unified 3D WebGL Renderer powering BOTH Regular Play (Orthographic 2:1 Iso, Heading-Up,
 * and Perspective Cab View with 450 ms `CameraMorph`) AND Floor Trials (`/trials.html`).
 *
 * Architectural invariants:
 * - Single `THREE.WebGLRenderer` + single `THREE.Scene` + single transparent 2D overlay canvas
 *   sharing an injected `PresentationState`.
 * - Strictly read-only wrt simulation & network clocks; ZERO wall-clock reads (uses injected
 *   `nowMs` everywhere).
 * - Full `WarehouseRenderer` public API & pointer interaction parity (pan, pinch, wheel zoom,
 *   vehicle pick, cone click/right-click/hover, plus Cab View free-look drag).
 * - PBR lookdev: paired color + roughness `paintWarehouseFloor` textures on `createFloorMaterial`
 *   with 2048² texel-snapped `PCFShadowMap`, procedural PMREM environment map, `MaterialSuite`
 *   finish routing (`matte`/`satin`/`metal`/`emissive`/`glass`/`faint`), `computeShiftLighting`
 *   (read-only from `world.shiftTime`), `CabBackdrop` (Cab / late morph only), and `Fx3DLayer`.
 * - Automatic `webglcontextlost` / `webglcontextrestored` resource recovery.
 */
import * as THREE from 'three';
import {
  BOOST_COLLISION_SPEED,
  evaluateRackLift,
  guide as simGuide,
  isBlocked,
  isRackSlot,
  RACK_LEVEL_FORK_TARGETS,
  RACK_LEVEL_LABELS,
  rackLiftWindows,
  REACH,
  requiresRackLift,
  stratOf,
  XDOCK_BONUS,
  type Order,
  type Vehicle,
  type World,
  type WorldMap,
} from '@warehouse/sim';
import type { GuideInfo, RenderGhost, RenderOptions } from '../renderer.js';
import type { DailyGhostVisual } from '../render/ghost.js';
import {
  computeRackLiftGaugeLayout,
  type RackLiftController,
} from '../ui/rackLiftMinigame.js';
import { watchDevicePixelRatio, watchElementSize } from '../render/dpr.js';
import { paintWarehouseFloor } from '../render/floorCanvas.js';
import { arrowColor, guideUrgency, type Callout, type RivalBubble } from '../render/fx.js';
import { PointerSet, pinchStep, type Pt } from '../render/gestures.js';
import {
  anchorOn,
  centreOn,
  fitCamera,
  HEADING_UP_ANCHOR_Y,
  headingUpRotation,
  project,
  TW,
  unproject,
  zoomAt,
  type Camera,
} from '../render/iso.js';
import { beamTopM, forkHeightM, ISO_PX_PER_M, isoZ, liftWindowM, TILE_M } from '../render/liftGeometry.js';
import { markerFade, pickNearest, wrapAngle, type Pose } from '../render/motion.js';
import { coneTileError, dispatchRackZones } from '../render/orders.js';
import {
  drawCalloutStack,
  drawDockedLiftGauge,
  drawEdgeChevron,
  drawP0Stars,
  drawPill,
  drawPipFrame,
  drawRackLiftFlash,
  drawRivalLabels,
  drawSpeechBubbles,
} from '../render/overlay2d.js';
import { Painter } from '../render/painter.js';
import { PresentationState } from '../render/presentationState.js';
import {
  cargoPrims,
  conveyorTotes,
  drawCargoItem,
  drawCharger,
  drawCone,
  drawConveyorItem,
  drawRack,
  drawStruct,
  getSiteVisuals,
  NET_COLOR,
  teamColor,
} from '../render/scenery.js';
import {
  dockDoorParts,
  dockParts,
  dockTruckFrame,
  evalDockDoorState,
  rigLivery,
  rigParts,
  TRAILER_LEN,
  TRAILER_TOP,
  type RigBox,
} from '../render/trucks.js';
import {
  DEFAULT_VISUAL_SETTINGS,
  type MaterialFinish,
  type PresentationFrame,
  type ProjectFn,
  type VisualSettings,
} from '../render/types.js';
import {
  computeChargeVisualCue,
  footprintOf,
  isVehicleCharging,
  modelOf,
  vehicleParts,
  type Part,
} from '../render/vehicles.js';
import { parseColor, PrimRecorder, roleToMaterial, type Prim } from '../fpv/boxSink.js';
import {
  CAB_FOV,
  cabEye,
  damp,
  FORK_TIP_TILES,
  headTiltTarget,
  liftGradeAt,
  objectYaw,
  rackFace,
  REST_PITCH,
} from '../fpv/cabMath.js';
import { resolveLiftTarget, type LiftTarget } from '../fpv/liftTarget.js';
import { createBeveledBoxGeometry } from './bevelGeo.js';
import { StripCurtainLayer3D, SunbeamLayer3D } from './atmosphere.js';
import {
  CabBackdrop,
  computeShiftLighting,
  createWarehouseEnvMap,
  MIDDAY_REFERENCE_MIN,
  type ShiftLightingState,
} from './environment.js';
import { computeHeadlightOpacity, Fx3DLayer, type SemiExhaustSource } from './fx3d.js';
import {
  CameraMorph,
  CHASE_FOV,
  ChaseCameraRig,
  computeBoostFov,
  computeBoostIsoZoom,
  computeIsoLookAhead,
  computeIsoShadowWindow,
  evalCameraPairMorph,
  projectWorld3D,
  stepExpansionJointThump,
  syncOrthoIsoCamera,
  type CabEyePose,
  type CameraMorphMode,
  type ExpansionJointThumpState,
} from './isoCameraMath.js';
import { MaterialSuite } from './materials.js';
import { ExteriorYard3D } from './exteriorYard.js';
import {
  createTreadedWheelGeometry,
  HeroRigDetails3D,
  HeroVehicleDetails3D,
  type HeroRigInput,
} from './heroMeshes.js';
import { InteriorOfficeLayer3D } from './interiorOffice.js';
import { patchFloorWithPlanarReflection, PlanarReflectionPass } from './planarReflections.js';
import { PostFxPipeline } from './postfx.js';
import { PuddleBatch3D, type PuddleWakeSource } from './puddleShader.js';
import { WarehouseLife3D } from './warehouseLife.js';
import { Weather3D } from './weather3d.js';

export type ViewMode = 'iso' | 'chase' | 'cab';

export interface UnifiedRenderOptions extends RenderOptions {
  /**
   * Optional Floor Trials dark-level visibility radius (tiles). When truthy, brightens
   * 3D headlights and emissive lamps cleanly so the Lights Out floor cone pops.
   */
  darkVisibility?: number;
  /** Optional Daily Shift live ghost visual (`#1` / `My Best`) rendered in Daily mode. */
  dailyGhostVisual?: DailyGhostVisual | null;
  /** Elapsed seconds since the Daily Shift clock started for sampling `dailyGhostVisual`. */
  dailyGhostElapsedSec?: number;
}

export interface UnifiedWebGLRendererInit {
  /** Container element where the WebGL + 2D overlay canvases are mounted (e.g. `#stage` or `.tr-stage`). */
  container: HTMLElement;
  /**
   * Optional fallback canvas already inside `container`. When provided, `glCanvas` and `overlay`
   * are inserted right after it so sibling HUD elements later in DOM order stay on top.
   */
  anchorCanvas?: HTMLCanvasElement | null;
  onSelectVehicle: (vid: string | null) => void;
  onClickTile: (x: number, y: number) => void;
  onRightClickTile?: (x: number, y: number) => void;
  onFollowLost?: () => void;
  /** Optional shared presentation state; a private instance is created when omitted. */
  presentation?: PresentationState;
  /** Initial view mode (`'iso'` default, or `'cab'` for CabRenderer compatibility). */
  initialViewMode?: ViewMode;
  /** Initial visual settings (defaults to `{ shiftLighting: true, visualFx: true }`). */
  visualSettings?: Partial<VisualSettings>;
}

const M_PER_PX = 1 / ISO_PX_PER_M;
const SHADOW_MAP_SIZE = 2048;
const CAB_SHADOW_HALF_M = 11.5;
const CHASE_SHADOW_HALF_M = 13.5;
const FOLLOW_GLIDE_MS = 700;
const FOLLOW_GLIDE_TAU_MS = 200;
const DRAG_THRESHOLD = 4;
const PICK_RADIUS = 1.1;
const GRADE_COL = { perfect: '#34d399', clean: '#fbbf24', scrape: '#f87171' } as const;
const FINISHES: readonly MaterialFinish[] = ['matte', 'satin', 'metal', 'emissive'];

export const ISO_CANVAS_ARIA_LABEL =
  'Warehouse floor. Drag to pan, scroll to zoom, click a vehicle to inspect it.';
export const CHASE_CANVAS_ARIA_LABEL = 'Chase view: over-the-shoulder forklift camera.';
export const CAB_CANVAS_ARIA_LABEL = 'Cab view: first-person forklift camera.';

/**
 * Decide whether the WebGL engine should be initialized by default given the URL `?gfx=` override.
 * Default is WebGL (`true`); `?gfx=2d` selects the lean Canvas2D emergency fallback (`false`).
 */
export function shouldUseWebGL(gfxOverride: '2d' | '3d' | null | undefined): boolean {
  return gfxOverride !== '2d';
}

export interface GlCanvasDomState {
  classes: readonly string[];
  datasetView: ViewMode;
  ariaLabel: string;
  hasCabClass: boolean;
}

/** Pure helper computing the required DOM classes, `data-view`, and `aria-label` for `glCanvas`. */
export function describeGlCanvasDom(viewMode: ViewMode, coneMode = false): GlCanvasDomState {
  const isCab = viewMode === 'cab';
  const isChase = viewMode === 'chase';
  const classes = ['world-gl'];
  if (isCab) classes.push('cab-canvas');
  else if (isChase) classes.push('chase-canvas');
  else if (coneMode) classes.push('cone-mode');
  return {
    classes,
    datasetView: viewMode,
    ariaLabel: isCab
      ? CAB_CANVAS_ARIA_LABEL
      : isChase
        ? CHASE_CANVAS_ARIA_LABEL
        : ISO_CANVAS_ARIA_LABEL,
    hasCabClass: isCab,
  };
}

/** Synchronize `glCanvas` DOM attributes (`world-gl`, `.cab-canvas`, `.chase-canvas`, `data-view`, `aria-label`). */
export function syncGlCanvasDom(
  el: Pick<HTMLCanvasElement, 'classList' | 'dataset' | 'setAttribute'> &
    Partial<Pick<HTMLCanvasElement, 'getAttribute'>>,
  viewMode: ViewMode,
  coneMode = false,
): void {
  const desc = describeGlCanvasDom(viewMode, coneMode);
  if (!el.classList.contains('world-gl')) el.classList.add('world-gl');
  if (el.classList.contains('cab-canvas') !== desc.hasCabClass) {
    el.classList.toggle('cab-canvas', desc.hasCabClass);
  }
  const wantChase = viewMode === 'chase';
  if (el.classList.contains('chase-canvas') !== wantChase) {
    el.classList.toggle('chase-canvas', wantChase);
  }
  const wantCone = viewMode === 'iso' && coneMode;
  if (el.classList.contains('cone-mode') !== wantCone) {
    el.classList.toggle('cone-mode', wantCone);
  }
  if (el.dataset.view !== desc.datasetView) {
    el.dataset.view = desc.datasetView;
  }
  const curAria = typeof el.getAttribute === 'function' ? el.getAttribute('aria-label') : undefined;
  if (curAria !== desc.ariaLabel) {
    el.setAttribute('aria-label', desc.ariaLabel);
  }
}

/**
 * Pure read-only shift time combiner (`world.shiftTime` + `SimClock` sub-tick fractional offset).
 * Never mutates `world`.
 */
export function computeSmoothShiftTime(
  world: Pick<World, 'shiftTime' | 't'>,
  smoothT: number,
): number {
  const base = Number.isFinite(world.shiftTime) ? world.shiftTime : MIDDAY_REFERENCE_MIN;
  const worldT = Number.isFinite(world.t) ? world.t : 0;
  const frac = Number.isFinite(smoothT) ? Math.max(0, Math.min(0.5, smoothT - worldT)) : 0;
  return base + frac;
}

/**
 * Effective nightFactor combining shift lighting, Act 2 `'brownout'` floor crises,
 * Co-Op `'blackout_2x'` mutator darkening (bumping to >= 0.68 so headlights, pooled
 * SpotLights, and selective AgX bloom shine while preserving readability), and optional
 * dark Floor Trials visibility.
 */
export function effectiveNightFactor(
  shiftNightFactor: number,
  darkVisibility?: number,
  crisisKind?: string | null,
  coopBlackout = false,
): number {
  let eff = Number.isFinite(shiftNightFactor) ? Math.max(0, Math.min(1, shiftNightFactor)) : 0;
  if (crisisKind === 'brownout' || coopBlackout) {
    eff = Math.max(eff, 0.68);
  }
  if (typeof darkVisibility === 'number' && Number.isFinite(darkVisibility) && darkVisibility > 0) {
    eff = Math.max(eff, 0.92);
  }
  return eff;
}

/**
 * Pure Fork-Cam Picture-in-Picture rect calculation, clamped at least 8 px above the
 * right-docked Lift gauge top (`drawDockedLiftGauge`) so the PiP never overlaps the gauge.
 */
export function computeForkCamPipRect(
  vw: number,
  vh: number,
  contractsBottom?: number | null,
): { x: number; y: number; w: number; h: number } {
  const safeW = Math.max(1, vw);
  const safeH = Math.max(1, vh);
  const compact = safeW <= 680;
  const w = Math.round(Math.min(compact ? 0.42 : 0.24, 360 / safeW) * safeW);
  let h = Math.round((w * 3) / 4);
  const x = safeW - w - 16;
  const baseY = compact ? 96 : 104;
  const trackH = compact ? 150 : 180;
  const gaugeCardH = trackH + 30;
  const gaugeTopY = Math.max(
    baseY,
    Math.min(safeH - gaugeCardH - (compact ? 170 : 72), safeH * 0.5 - gaugeCardH / 2 + 60),
  );
  const maxAllowedH = gaugeTopY - 24;
  if (maxAllowedH >= 72 && h > maxAllowedH) {
    h = Math.floor(maxAllowedH);
  }
  let y = baseY;
  if (typeof contractsBottom === 'number' && Number.isFinite(contractsBottom) && contractsBottom > 0) {
    y = Math.max(baseY, Math.ceil(contractsBottom) + 12);
  }
  const maxY = Math.max(16, Math.min(safeH - h - 84, gaugeTopY - h - 8));
  return { x, y: Math.min(y, maxY), w, h };
}

export interface FinishBucketedPrims {
  opaqueBox: Record<MaterialFinish, Prim[]>;
  opaqueCyl: Record<MaterialFinish, Prim[]>;
  opaqueWheel: Record<MaterialFinish, Prim[]>;
  glassBox: Prim[];
  glassCyl: Prim[];
  glassWheel: Prim[];
  faintBox: Prim[];
}

function emptyFinishRecord(): Record<MaterialFinish, Prim[]> {
  return { matte: [], satin: [], metal: [], emissive: [] };
}

/** Pure helper bucketing recorded `Prim`s by opacity tier, shape, and `MaterialFinish`. */
export function bucketPrimsByFinish(
  prims: readonly Prim[],
  opts?: { splitFaint?: boolean },
): FinishBucketedPrims {
  const out: FinishBucketedPrims = {
    opaqueBox: emptyFinishRecord(),
    opaqueCyl: emptyFinishRecord(),
    opaqueWheel: emptyFinishRecord(),
    glassBox: [],
    glassCyl: [],
    glassWheel: [],
    faintBox: [],
  };
  const splitFaint = Boolean(opts?.splitFaint);
  for (let i = 0; i < prims.length; i++) {
    const p = prims[i]!;
    if (p.alpha >= 0.99) {
      const fin: MaterialFinish = p.material ?? 'satin';
      if (p.kind === 'box') out.opaqueBox[fin].push(p);
      else if (p.kind === 'cyl') out.opaqueCyl[fin].push(p);
      else out.opaqueWheel[fin].push(p);
    } else if (splitFaint && p.alpha < 0.3) {
      out.faintBox.push(p);
    } else if (p.kind === 'box') {
      out.glassBox.push(p);
    } else if (p.kind === 'cyl') {
      out.glassCyl.push(p);
    } else {
      out.glassWheel.push(p);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Internal GPU Batch Helpers
// ---------------------------------------------------------------------------

/** Soft rounded-rectangle alpha texture for instanced contact blob shadows. */
function softShadowTexture(): THREE.CanvasTexture {
  const N = 64;
  const cv = document.createElement('canvas');
  cv.width = N;
  cv.height = N;
  const g = cv.getContext('2d');
  if (g) {
    g.shadowColor = '#ffffff';
    g.shadowBlur = N * 0.16;
    g.shadowOffsetX = N * 10;
    g.fillStyle = '#ffffff';
    const m = N * 0.2;
    const r = N * 0.16;
    const x = m - N * 10;
    const w = N - 2 * m;
    g.beginPath();
    g.moveTo(x + r, m);
    g.arcTo(x + w, m, x + w, m + w, r);
    g.arcTo(x + w, m + w, x, m + w, r);
    g.arcTo(x, m + w, x, m, r);
    g.arcTo(x, m, x + w, m, r);
    g.closePath();
    g.fill();
  }
  const tex = new THREE.CanvasTexture(cv);
  tex.needsUpdate = true;
  return tex;
}

/** Instanced, oriented soft blob shadows lying on the floor (vehicles, pallets, chargers, cones). */
class ShadowBatch {
  readonly mesh: THREE.InstancedMesh;
  private readonly mat: THREE.MeshBasicMaterial;
  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly p = new THREE.Vector3();
  private readonly s = new THREE.Vector3();
  private readonly up = new THREE.Vector3(0, 1, 0);
  private n = 0;

  constructor(scene: THREE.Scene, cap = 1024) {
    const geo = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    this.mat = new THREE.MeshBasicMaterial({
      color: 0x0f172a,
      map: softShadowTexture(),
      transparent: true,
      opacity: 0.44,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    this.mesh = new THREE.InstancedMesh(geo, this.mat, cap);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.count = 0;
    this.mesh.visible = false;
    scene.add(this.mesh);
  }

  setOpacity(opacity: number): void {
    this.mat.opacity = Math.max(0.15, Math.min(0.65, opacity));
  }

  refreshTexture(): void {
    if (this.mat.map) this.mat.map.needsUpdate = true;
  }

  begin(): void {
    this.n = 0;
  }

  add(gx: number, gy: number, len: number, wid: number, a: number): void {
    if (this.n >= this.mesh.instanceMatrix.count) return;
    this.p.set(gx * TILE_M, 0.006, gy * TILE_M);
    this.q.setFromAxisAngle(this.up, objectYaw(a));
    this.s.set(len * TILE_M * 1.65, 1, wid * TILE_M * 1.65);
    this.m.compose(this.p, this.q, this.s);
    this.mesh.setMatrixAt(this.n++, this.m);
  }

  end(): void {
    this.mesh.count = this.n;
    this.mesh.visible = this.n > 0;
    if (this.n > 0) this.mesh.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.parent?.remove(this.mesh);
    this.mesh.geometry.dispose();
    this.mat.map?.dispose();
    this.mat.dispose();
    this.mesh.dispose();
  }
}

/** Instanced batch of unit boxes, cylinders, or wheels with per-instance sRGB colour. */
class Batch {
  mesh: THREE.InstancedMesh;
  private cap: number;
  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly p = new THREE.Vector3();
  private readonly s = new THREE.Vector3();
  private readonly c = new THREE.Color();
  private readonly up = new THREE.Vector3(0, 1, 0);
  private readonly side = new THREE.Vector3(0, 0, 1);
  private readonly fwd = new THREE.Vector3(1, 0, 0);
  private readonly qp = new THREE.Quaternion();
  shadows = false;

  constructor(
    private readonly scene: THREE.Scene,
    private readonly geo: THREE.BufferGeometry,
    private readonly mat: THREE.Material,
    cap: number,
    private readonly layer = 0,
  ) {
    this.cap = Math.max(1, cap);
    this.mesh = this.make(this.cap);
  }

  setShadows(on: boolean): this {
    this.shadows = on;
    this.mesh.castShadow = on;
    this.mesh.receiveShadow = on;
    return this;
  }

  private make(cap: number): THREE.InstancedMesh {
    const mesh = new THREE.InstancedMesh(this.geo, this.mat, cap);
    mesh.castShadow = this.shadows;
    mesh.receiveShadow = this.shadows;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.count = 0;
    mesh.visible = false;
    mesh.frustumCulled = false;
    mesh.layers.set(this.layer);
    mesh.setColorAt(0, this.c.set(1, 1, 1));
    this.scene.add(mesh);
    return mesh;
  }

  fill(prims: readonly Prim[]): void {
    const len = prims.length;
    if (len === 0) {
      this.mesh.count = 0;
      this.mesh.visible = false;
      return;
    }
    if (len > this.cap) {
      this.scene.remove(this.mesh);
      this.mesh.dispose();
      this.cap = Math.ceil(len * 1.5);
      this.mesh = this.make(this.cap);
    }
    for (let i = 0; i < len; i++) {
      const pr = prims[i]!;
      const hM = pr.h * M_PER_PX;
      this.p.set(pr.cx * TILE_M, pr.z0 * M_PER_PX + hM / 2, pr.cy * TILE_M);
      this.q.setFromAxisAngle(this.up, objectYaw(pr.a));
      if (pr.pitch) this.q.multiply(this.qp.setFromAxisAngle(this.side, -pr.pitch));
      if (pr.roll) this.q.multiply(this.qp.setFromAxisAngle(this.fwd, pr.roll));
      this.s.set(pr.sx * TILE_M, hM, pr.sz * TILE_M);
      this.m.compose(this.p, this.q, this.s);
      this.mesh.setMatrixAt(i, this.m);
      this.mesh.setColorAt(i, this.c.setRGB(pr.r, pr.g, pr.b, THREE.SRGBColorSpace));
    }
    this.mesh.count = len;
    this.mesh.visible = true;
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
  }

  clear(): void {
    this.mesh.count = 0;
    this.mesh.visible = false;
  }

  dispose(): void {
    this.scene.remove(this.mesh);
    this.mesh.dispose();
  }
}

/** Manages finish-routed instanced `Batch` instances (zero GPU draws for empty finishes). */
class FinishBatchGroup {
  readonly box: Record<MaterialFinish, Batch>;
  readonly cyl: Record<MaterialFinish, Batch>;
  readonly wheel: Record<MaterialFinish, Batch> | null;

  constructor(
    scene: THREE.Scene,
    materials: MaterialSuite,
    geos: { box: THREE.BufferGeometry; cyl: THREE.BufferGeometry; wheel?: THREE.BufferGeometry },
    caps: { box: number; cyl: number; wheel?: number },
    opts: { shadows?: boolean; layer?: number } = {},
  ) {
    const layer = opts.layer ?? 0;
    const shadows = Boolean(opts.shadows);
    const makeRecord = (geo: THREE.BufferGeometry, cap: number, rounded: boolean) => {
      const rec = {} as Record<MaterialFinish, Batch>;
      for (const fin of FINISHES) {
        const b = new Batch(scene, geo, materials.get(fin, rounded), cap, layer);
        if (shadows && fin !== 'emissive') b.setShadows(true);
        rec[fin] = b;
      }
      return rec;
    };
    this.box = makeRecord(geos.box, caps.box, false);
    this.cyl = makeRecord(geos.cyl, caps.cyl, true);
    this.wheel = geos.wheel ? makeRecord(geos.wheel, caps.wheel ?? 64, true) : null;
  }

  fill(buckets: FinishBucketedPrims): void {
    for (const fin of FINISHES) {
      this.box[fin].fill(buckets.opaqueBox[fin]);
      this.cyl[fin].fill(buckets.opaqueCyl[fin]);
      this.wheel?.[fin].fill(buckets.opaqueWheel[fin]);
    }
  }

  clear(): void {
    for (const fin of FINISHES) {
      this.box[fin].clear();
      this.cyl[fin].clear();
      this.wheel?.[fin].clear();
    }
  }

  dispose(): void {
    for (const fin of FINISHES) {
      this.box[fin].dispose();
      this.cyl[fin].dispose();
      this.wheel?.[fin].dispose();
    }
  }
}

/** Flat floor decals (rings / discs) with per-instance colour and opacity. */
class FlatBatch {
  mesh: THREE.InstancedMesh;
  private readonly geo: THREE.BufferGeometry;
  private readonly mat: THREE.MeshBasicMaterial;
  private readonly m = new THREE.Matrix4();
  private readonly scaleM = new THREE.Matrix4();
  private readonly c = new THREE.Color();
  private readonly alpha: THREE.InstancedBufferAttribute;
  private n = 0;

  constructor(scene: THREE.Scene, geo: THREE.BufferGeometry, opacity: number, cap = 512) {
    this.geo = geo;
    this.mat = new THREE.MeshBasicMaterial({
      transparent: true,
      opacity,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
      side: THREE.DoubleSide,
    });
    this.alpha = new THREE.InstancedBufferAttribute(new Float32Array(cap).fill(1), 1);
    this.alpha.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('instanceAlpha', this.alpha);
    this.mat.customProgramCacheKey = () => 'ff-flat-alpha';
    this.mat.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float instanceAlpha;\nvarying float vInstanceAlpha;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvInstanceAlpha = instanceAlpha;');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying float vInstanceAlpha;')
        .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.a *= vInstanceAlpha;');
    };
    this.mesh = new THREE.InstancedMesh(geo, this.mat, cap);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.setColorAt(0, this.c.set(1, 1, 1));
    this.mesh.count = 0;
    this.mesh.visible = false;
    scene.add(this.mesh);
  }

  begin(): void {
    this.n = 0;
  }

  add(gx: number, gy: number, rTiles: number, css: string, alpha = 1): void {
    if (this.n >= this.mesh.instanceMatrix.count) return;
    this.alpha.setX(this.n, Math.max(0, Math.min(1, alpha)));
    const [r, g, b] = parseColor(css);
    const s = rTiles * TILE_M;
    this.m.makeRotationX(-Math.PI / 2).premultiply(this.scaleM.makeScale(s, 1, s));
    this.m.setPosition(gx * TILE_M, 0.012, gy * TILE_M);
    this.mesh.setMatrixAt(this.n, this.m);
    this.mesh.setColorAt(this.n, this.c.setRGB(r, g, b, THREE.SRGBColorSpace));
    this.n++;
  }

  end(): void {
    this.mesh.count = this.n;
    this.mesh.visible = this.n > 0;
    if (this.n > 0) {
      this.mesh.instanceMatrix.needsUpdate = true;
      if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
      this.alpha.needsUpdate = true;
    }
  }

  dispose(): void {
    this.mesh.parent?.remove(this.mesh);
    this.geo.dispose();
    this.mat.dispose();
    this.mesh.dispose();
  }
}

/** Record one vehicle part into a prim recorder (wheels as true-scale axle cylinders). */
function recordPart(rec: PrimRecorder, q: Part, a: number): void {
  const prevMat = rec.material;
  const prevAlpha = rec.alphaMul;
  rec.material = roleToMaterial(q.role);
  if (q.alpha !== undefined && q.alpha < 1) rec.alphaMul = prevAlpha * q.alpha;
  const ya = a + (q.yaw ?? 0);
  if (q.shape === 'wheel' && q.axleM !== undefined) rec.axleWheel(q.cx, q.cy, q.len, q.wid, ya, q.axleM, q.hex);
  else if (q.shape === 'cyl') rec.cyl(q.cx, q.cy, q.len / 2, q.z0, q.h, q.hex);
  else rec.oBox(q.cx, q.cy, q.len, q.wid, ya, q.z0, q.h, q.hex, q.pitch ?? 0, q.roll ?? 0);
  rec.alphaMul = prevAlpha;
  rec.material = prevMat;
}

/** Record one dock-rig box (tyres / rims as true-scale wheels; rigs drive along x). */
function recordRigBox(rec: PrimRecorder, b: RigBox): void {
  const prevMat = rec.material;
  rec.material = b.wheel ? (b.wheel.role === 'tyre' ? 'matte' : 'metal') : 'satin';
  if (b.wheel) rec.axleWheel(b.x + b.w / 2, b.y + b.d / 2, b.w, b.d, 0, b.wheel.axleM, b.hex);
  else rec.aaBox(b.x, b.y, b.w, b.d, b.z0, b.h, b.hex);
  rec.material = prevMat;
}

// ---------------------------------------------------------------------------
// UnifiedWebGLRenderer
// ---------------------------------------------------------------------------

export class UnifiedWebGLRenderer {
  private readonly container: HTMLElement;
  private readonly glCanvas: HTMLCanvasElement;
  private readonly overlay: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly gl: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();

  private readonly orthoCam: THREE.OrthographicCamera;
  private readonly perspCam: THREE.PerspectiveCamera;
  private readonly forkCam: THREE.PerspectiveCamera;
  private activeCamera: THREE.Camera;
  private readonly morph: CameraMorph;
  private readonly chaseRig = new ChaseCameraRig();
  private readonly postfx: PostFxPipeline;

  private readonly cam: Camera = { x: 0, y: 0, zoom: 1, rot: 0 };
  private readonly painter: Painter;
  private readonly presentation: PresentationState;
  private readonly ownsPresentation: boolean;
  private visualSettings: VisualSettings;

  private readonly onSelectVehicle: (vid: string | null) => void;
  private readonly onClickTile: (x: number, y: number) => void;
  private readonly onRightClickTile?: (x: number, y: number) => void;
  private readonly onFollowLost?: () => void;

  private readonly materials: MaterialSuite;
  private envMap: THREE.Texture | null = null;
  private envMapSiteKey = '';
  private readonly hemi: THREE.HemisphereLight;
  private readonly sun: THREE.DirectionalLight;
  private readonly backdrop: CabBackdrop;
  private readonly exteriorYard: ExteriorYard3D;
  private readonly interiorOffices: InteriorOfficeLayer3D;
  private readonly heroVehicles: HeroVehicleDetails3D;
  private readonly heroRigs: HeroRigDetails3D;
  private readonly planarReflections: PlanarReflectionPass;
  private readonly sunbeams: SunbeamLayer3D;
  private readonly stripCurtains: StripCurtainLayer3D;
  private readonly warehouseLife: WarehouseLife3D;
  private readonly weather: Weather3D;
  private readonly fx3d: Fx3DLayer;
  private readonly crisisBayPts: Array<{ x: number; y: number; kind?: string }> = [];
  private readonly wakeSources: PuddleWakeSource[] = [];
  private readonly heroRigInputs: HeroRigInput[] = [];
  private readonly rigExhaustSources: SemiExhaustSource[] = [];
  private readonly dimmedVids = new Set<string>();
  private readonly expansionThump: ExpansionJointThumpState = {
    lastCellX: null,
    lastCellY: null,
    impulse: 0,
  };
  private readonly cabFog: THREE.Fog;
  private readonly bgColor = new THREE.Color(0xcbd5e1);

  private readonly boxGeo = createBeveledBoxGeometry();
  private readonly cylGeo = new THREE.CylinderGeometry(0.5, 0.5, 1, 14);
  private readonly wheelGeo = createTreadedWheelGeometry(24);

  private readonly staticBatches: FinishBatchGroup;
  private readonly dynBatches: FinishBatchGroup;
  private readonly dynGlassBox: Batch;
  private readonly dynGlassCyl: Batch;
  private readonly dynGlassWheel: Batch;
  private readonly meBatches: FinishBatchGroup;
  private readonly meGlassBox: Batch;
  private readonly meGlassCyl: Batch;
  private readonly meFaintBox: Batch;

  private readonly shadows: ShadowBatch;
  private readonly rings: FlatBatch;
  private readonly puddles: PuddleBatch3D;

  private readonly rec = new PrimRecorder();
  private readonly meRec = new PrimRecorder();

  private floor: THREE.Mesh | null = null;
  private floorMat: THREE.MeshStandardMaterial | null = null;
  private floorColorTex: THREE.CanvasTexture | null = null;
  private floorRoughTex: THREE.CanvasTexture | null = null;
  private floorBumpTex: THREE.CanvasTexture | null = null;
  private readonly ground: THREE.Mesh;
  private readonly guideBeam: THREE.Mesh;
  private readonly laser: THREE.Mesh;
  private readonly laserFace: THREE.Mesh;
  private readonly slabClean: THREE.Mesh;
  private readonly slabPerfect: THREE.Mesh;

  private readonly cleanup: Array<() => void> = [];
  private readonly pointers = new PointerSet();
  private pinch: [Pt, Pt] | null = null;
  private drag: { id: number; x: number; y: number; cx: number; cy: number; moved: boolean } | null = null;
  private hoverTile: { x: number; y: number } | null = null;
  private looking: { id: number; x: number; y: number } | null = null;

  private viewMode: ViewMode;
  private visible = true;
  private contextLost = false;
  private VW = 0;
  private VH = 0;
  private dpr = 1;
  private staticMapKey = '';
  private fitMapKey = '';
  private needsFit = true;
  private skipInitialFit = false;
  private lastMap: WorldMap | null = null;
  private followId: string | null = null;
  private followGlideUntil = 0;
  private followZoomTarget: number | null = null;
  private followAnchorY = 0.5;
  private isoLookAheadX = 0;
  private isoLookAheadY = 0;
  private manualFollow: string | null = null;
  private driving = false;
  private coneMode = false;
  private cursor = '';
  private pitch = REST_PITCH;
  private lookYaw = 0;
  private lookPitch = 0;
  private boostVisual = 0;
  private externalTransform = '';
  private appliedTransform = '';
  private readonly dockDoorOpenness = new Map<string, number>();
  private nowMs = 0;
  private lastRenderMs = 0;
  private lastShadowHalfM = -1;
  private shadersWarmed = false;

  private readonly projectOverlay: ProjectFn = (gx, gy, zM) =>
    projectWorld3D(this.activeCamera, gx, gy, zM, this.VW, this.VH);

  constructor(o: UnifiedWebGLRendererInit) {
    this.container = o.container;
    this.onSelectVehicle = o.onSelectVehicle;
    this.onClickTile = o.onClickTile;
    this.onRightClickTile = o.onRightClickTile;
    this.onFollowLost = o.onFollowLost;

    this.viewMode = o.initialViewMode ?? 'iso';
    this.morph = new CameraMorph(this.viewMode);

    this.ownsPresentation = !o.presentation;
    this.presentation =
      o.presentation ?? new PresentationState({ visualSettings: o.visualSettings });
    this.visualSettings = {
      ...DEFAULT_VISUAL_SETTINGS,
      ...this.presentation.visualSettings,
      ...o.visualSettings,
    };
    if (o.visualSettings) this.presentation.setVisualSettings(this.visualSettings);

    // Mount glCanvas + transparent 2D overlay stacked cleanly in container.
    this.glCanvas = document.createElement('canvas');
    this.glCanvas.style.position = 'absolute';
    this.glCanvas.style.inset = '0';
    this.glCanvas.style.width = '100%';
    this.glCanvas.style.height = '100%';
    this.glCanvas.style.display = 'block';
    this.glCanvas.style.touchAction = 'none';
    syncGlCanvasDom(this.glCanvas, this.viewMode, false);

    this.overlay = document.createElement('canvas');
    this.overlay.className = 'world-overlay';
    this.overlay.setAttribute('aria-hidden', 'true');
    this.overlay.style.position = 'absolute';
    this.overlay.style.inset = '0';
    this.overlay.style.width = '100%';
    this.overlay.style.height = '100%';
    this.overlay.style.display = 'block';
    this.overlay.style.pointerEvents = 'none';
    this.overlay.style.touchAction = 'none';

    if (o.anchorCanvas && o.anchorCanvas.parentElement === o.container) {
      o.container.insertBefore(this.glCanvas, o.anchorCanvas.nextSibling);
      o.container.insertBefore(this.overlay, this.glCanvas.nextSibling);
    } else {
      o.container.appendChild(this.glCanvas);
      o.container.appendChild(this.overlay);
    }

    const ctx = this.overlay.getContext('2d');
    if (!ctx) {
      this.glCanvas.remove();
      this.overlay.remove();
      throw new Error('UnifiedWebGLRenderer: Canvas2D overlay context unavailable');
    }
    this.ctx = ctx;
    this.painter = new Painter(ctx, this.cam);

    try {
      this.gl = new THREE.WebGLRenderer({
        canvas: this.glCanvas,
        antialias: true,
        powerPreference: 'high-performance',
      });
    } catch (err) {
      this.glCanvas.remove();
      this.overlay.remove();
      throw err;
    }
    this.gl.outputColorSpace = THREE.SRGBColorSpace;
    this.gl.autoClear = false;
    this.gl.shadowMap.enabled = true;
    this.gl.shadowMap.type = THREE.PCFShadowMap;

    // Cameras.
    this.orthoCam = new THREE.OrthographicCamera(-10, 10, 10, -10, 0.5, 1000);
    this.orthoCam.rotation.order = 'YXZ';
    this.perspCam = new THREE.PerspectiveCamera(CAB_FOV, 1, 0.05, 140);
    this.perspCam.rotation.order = 'YXZ';
    this.perspCam.layers.enable(1);
    this.forkCam = new THREE.PerspectiveCamera(55, 4 / 3, 0.05, 30);
    this.forkCam.rotation.order = 'YXZ';
    this.activeCamera = this.viewMode === 'iso' ? this.orthoCam : this.perspCam;

    this.postfx = new PostFxPipeline(this.gl, this.scene, this.activeCamera, {
      postFxEnabled: this.visualSettings.postFx !== false,
      quality: this.visualSettings.graphicsQuality ?? 'high',
    });

    // Environment & Lighting.
    // Keep Fog permanently attached from init so switching Iso <-> Cab never triggers full shader
    // recompilation; Iso pushes near/far far past the ortho frustum.
    this.scene.background = this.bgColor;
    this.cabFog = new THREE.Fog(this.bgColor.getHex(), 1e5, 1e6);
    this.scene.fog = this.cabFog;
    this.envMap = createWarehouseEnvMap(this.gl, 'den-1');
    this.envMapSiteKey = 'den-1';
    this.scene.environment = this.envMap;

    this.hemi = new THREE.HemisphereLight(0xf4f9ff, 0x56677e, 1.56);
    this.scene.add(this.hemi);

    this.sun = new THREE.DirectionalLight(0xfffcf2, 2.08);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(SHADOW_MAP_SIZE, SHADOW_MAP_SIZE);
    this.sun.shadow.bias = -0.00035;
    this.sun.shadow.normalBias = 0.02;
    this.sun.shadow.radius = 2.4;
    this.scene.add(this.sun);
    this.scene.add(this.sun.target);

    // Materials & Instanced Batches.
    this.materials = new MaterialSuite();
    this.staticBatches = new FinishBatchGroup(
      this.scene,
      this.materials,
      { box: this.boxGeo, cyl: this.cylGeo },
      { box: 2048, cyl: 512 },
      { shadows: true, layer: 0 },
    );
    this.dynBatches = new FinishBatchGroup(
      this.scene,
      this.materials,
      { box: this.boxGeo, cyl: this.cylGeo, wheel: this.wheelGeo },
      { box: 1024, cyl: 256, wheel: 256 },
      { shadows: true, layer: 0 },
    );
    this.dynGlassBox = new Batch(this.scene, this.boxGeo, this.materials.glass, 256, 0);
    this.dynGlassCyl = new Batch(this.scene, this.cylGeo, this.materials.glassRound, 64, 0);
    this.dynGlassWheel = new Batch(this.scene, this.wheelGeo, this.materials.glassRound, 64, 0);

    this.meBatches = new FinishBatchGroup(
      this.scene,
      this.materials,
      { box: this.boxGeo, cyl: this.cylGeo, wheel: this.wheelGeo },
      { box: 64, cyl: 16, wheel: 16 },
      { shadows: false, layer: 1 },
    );
    this.meGlassBox = new Batch(this.scene, this.boxGeo, this.materials.glass, 64, 1);
    this.meGlassCyl = new Batch(this.scene, this.cylGeo, this.materials.glassRound, 32, 1);
    this.meFaintBox = new Batch(this.scene, this.boxGeo, this.materials.faint, 64, 1);

    this.shadows = new ShadowBatch(this.scene, 1024);
    this.shadows.mesh.userData.noAo = true;
    this.rings = new FlatBatch(this.scene, new THREE.RingGeometry(0.82, 1, 40), 0.9);
    this.rings.mesh.userData.noAo = true;
    this.planarReflections = new PlanarReflectionPass(1280, 720, 1);
    this.puddles = new PuddleBatch3D(this.scene, 64);
    this.puddles.mesh.userData.noAo = true;
    this.puddles.bindPlanarReflection(this.planarReflections.uniforms);

    this.backdrop = new CabBackdrop(this.scene);
    this.backdrop.setVisible(this.viewMode === 'cab' || this.viewMode === 'chase');
    this.exteriorYard = new ExteriorYard3D(this.scene);
    this.interiorOffices = new InteriorOfficeLayer3D(this.scene);
    this.heroVehicles = new HeroVehicleDetails3D(this.scene, 96);
    this.heroRigs = new HeroRigDetails3D(this.scene, 32);
    this.sunbeams = new SunbeamLayer3D(this.scene);
    this.sunbeams.group.userData.noAo = true;
    this.stripCurtains = new StripCurtainLayer3D(this.scene);
    this.stripCurtains.group.userData.noAo = true;
    this.warehouseLife = new WarehouseLife3D(this.scene);
    this.weather = new Weather3D(this.scene);
    this.fx3d = new Fx3DLayer(this.scene);
    this.fx3d.group.userData.noAo = true;

    // Surrounding far horizon plane beneath the textured exterior asphalt apron.
    this.ground = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({ color: 0xcbd5e1 }),
    );
    this.ground.rotation.x = -Math.PI / 2;
    this.ground.position.y = -0.06;
    this.scene.add(this.ground);

    const beamMat = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.22, depthWrite: false });
    this.guideBeam = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.16, 1, 16, 1, true), beamMat);
    this.guideBeam.visible = false;
    this.guideBeam.userData.noAo = true;
    this.scene.add(this.guideBeam);

    const glow = (opacity: number) =>
      new THREE.MeshBasicMaterial({ transparent: true, opacity, depthWrite: false, side: THREE.DoubleSide });
    this.laser = new THREE.Mesh(this.boxGeo, glow(0.85));
    this.laser.layers.set(1);
    this.laserFace = new THREE.Mesh(this.boxGeo, glow(0.95));
    this.slabClean = new THREE.Mesh(this.boxGeo, glow(0.16));
    this.slabPerfect = new THREE.Mesh(this.boxGeo, glow(0.32));
    (this.slabClean.material as THREE.MeshBasicMaterial).color.set('#f59e0b');
    (this.slabPerfect.material as THREE.MeshBasicMaterial).color.set('#10b981');
    for (const m of [this.laser, this.laserFace, this.slabClean, this.slabPerfect]) {
      m.visible = false;
      m.renderOrder = 5;
      m.userData.noAo = true;
      this.scene.add(m);
    }

    this.attachPointer();
    this.attachContextRecovery();
    this.cleanup.push(watchElementSize(o.container, () => this.resize()));
    if (typeof window !== 'undefined') {
      this.cleanup.push(watchDevicePixelRatio(window, () => this.resize()));
    }
    this.resize();
    this.updateCursor();
  }

  // -------------------------------------------------------------------------
  // Public WarehouseRenderer-compatible API + Unified ViewMode / Settings API
  // -------------------------------------------------------------------------

  get zoom(): number {
    return this.cam.zoom;
  }

  cameraSnapshot(): Readonly<Camera> {
    return { ...this.cam };
  }

  renderedPoses(): ReadonlyMap<string, Pose> {
    return this.presentation.poses;
  }

  getCameraRotation(): number {
    return this.cam.rot ?? 0;
  }

  getPresentation(): PresentationState {
    return this.presentation;
  }

  /** Adopt an existing 2D camera state for zero-jump handover on WebGL readiness. */
  syncCameraFrom(cam: Readonly<Camera>, fitMapKey?: string): void {
    this.cam.x = cam.x;
    this.cam.y = cam.y;
    this.cam.zoom = cam.zoom;
    this.cam.rot = cam.rot ?? 0;
    this.needsFit = false;
    if (fitMapKey) {
      this.fitMapKey = fitMapKey;
      this.skipInitialFit = false;
    } else {
      this.skipInitialFit = true;
    }
  }

  /** Apply an optional CSS transform (e.g. Floor Trials impact screen shake) to both canvases. */
  setCanvasTransform(transform: string): void {
    this.externalTransform = transform;
    this.appliedTransform = transform;
    this.glCanvas.style.transform = transform;
    this.overlay.style.transform = transform;
  }

  getViewMode(): ViewMode {
    return this.viewMode;
  }

  setViewMode(mode: ViewMode, nowMs: number): void {
    const changed = mode !== this.viewMode;
    if (changed) {
      this.viewMode = mode;
      // Clear active pointer gestures cleanly when switching camera interactions.
      this.drag = null;
      this.pinch = null;
      this.looking = null;
      this.hoverTile = null;
      this.pointers.clear();
    }
    this.morph.setTarget(mode, nowMs, this.presentation.reducedMotion);
    if (changed) {
      syncGlCanvasDom(this.glCanvas, this.viewMode, this.coneMode);
      this.updateCursor();
    }
  }

  setVisualSettings(s: Partial<VisualSettings>): void {
    const prevQuality = this.visualSettings.graphicsQuality ?? 'high';
    const nextQuality = s.graphicsQuality ?? prevQuality;
    this.visualSettings = {
      shiftLighting: s.shiftLighting ?? this.visualSettings.shiftLighting,
      visualFx: s.visualFx ?? this.visualSettings.visualFx,
      postFx: s.postFx ?? this.visualSettings.postFx ?? true,
      graphicsQuality: nextQuality,
    };
    this.postfx.setEnabled(this.visualSettings.postFx !== false);
    this.planarReflections.setScale(nextQuality === 'ultra' ? 0.55 : 0.45);
    this.sun.shadow.radius = nextQuality === 'ultra' ? 1.85 : 2.4;
    this.presentation.setVisualSettings(this.visualSettings);
    if (nextQuality !== prevQuality) {
      this.resize();
    }
  }

  isVisible(): boolean {
    return this.visible;
  }

  setVisible(on: boolean): void {
    this.visible = on;
    this.glCanvas.style.display = on ? 'block' : 'none';
    this.overlay.style.display = on ? 'block' : 'none';
    if (on) this.resize();
  }

  fit(): void {
    if (!this.lastMap) {
      this.needsFit = true;
      return;
    }
    this.cam.rot = 0;
    Object.assign(this.cam, fitCamera(this.lastMap.w, this.lastMap.h, this.VW, this.VH));
    this.needsFit = false;
    this.skipInitialFit = false;
  }

  zoomBy(factor: number): void {
    this.followZoomTarget = null;
    Object.assign(this.cam, zoomAt(this.cam, this.VW / 2, this.VH / 2, factor));
  }

  follow(vid: string | null): void {
    this.manualFollow = vid;
    if (vid === null) this.followId = null;
  }

  panTo(x: number, y: number): void {
    this.clearManualFollow();
    const t = centreOn(this.cam, x, y, this.VW, this.VH);
    this.cam.x = t.x;
    this.cam.y = t.y;
  }

  onMapRebuilt(): void {
    this.staticMapKey = '';
    this.needsFit = true;
    this.skipInitialFit = false;
    this.followId = null;
    this.followZoomTarget = null;
    this.followGlideUntil = 0;
    this.isoLookAheadX = 0;
    this.isoLookAheadY = 0;
    this.chaseRig?.reset();
    if (this.expansionThump) {
      this.expansionThump.lastCellX = null;
      this.expansionThump.lastCellY = null;
      this.expansionThump.impulse = 0;
    }
    this.dockDoorOpenness?.clear();
    this.fx3d?.clearShiftWear();
  }

  pushCallout(c: Callout, nowMs: number): void {
    this.presentation.pushCallout(c, nowMs);
  }

  pushBubble(b: RivalBubble, nowMs: number): void {
    this.presentation.pushBubble(b, nowMs);
  }

  /** Project grid `(gx, gy)` at elevation `zM` m via the active 3D camera into overlay CSS px. */
  worldToScreen(gx: number, gy: number, zM: number): [number, number] | null {
    return projectWorld3D(this.activeCamera, gx, gy, zM, this.VW, this.VH);
  }

  resize(): void {
    const parent = this.glCanvas.parentElement ?? this.container;
    const winW = typeof window !== 'undefined' ? window.innerWidth : 1024;
    const winH = typeof window !== 'undefined' ? window.innerHeight : 768;
    const w = Math.max(1, Math.round(parent?.clientWidth || winW));
    const h = Math.max(1, Math.round(parent?.clientHeight || winH));
    const rawDpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
    const quality = this.visualSettings.graphicsQuality ?? 'high';
    const maxGlDpr = quality === 'low' ? 1.25 : quality === 'medium' ? 1.5 : 2;
    const glDpr = Math.min(maxGlDpr, rawDpr);
    const odpr = Math.min(2, rawDpr);

    if (w === this.VW && h === this.VH && glDpr === this.dpr) return;
    if (this.VW && this.VH) {
      this.cam.x += (w - this.VW) / 2;
      this.cam.y += (h - this.VH) / 2;
    }
    this.VW = w;
    this.VH = h;
    this.dpr = glDpr;

    this.gl.setPixelRatio(glDpr);
    this.gl.setSize(w, h, false);
    this.glCanvas.style.width = `${w}px`;
    this.glCanvas.style.height = `${h}px`;

    this.overlay.width = Math.round(w * odpr);
    this.overlay.height = Math.round(h * odpr);
    this.overlay.style.width = `${w}px`;
    this.overlay.style.height = `${h}px`;
    this.ctx.setTransform(odpr, 0, 0, odpr, 0, 0);

    this.perspCam.aspect = w / h;
    this.perspCam.updateProjectionMatrix();
    this.postfx.resize(w, h, glDpr);
    this.planarReflections.resize(w, h, glDpr);
  }

  destroy(): void {
    for (const fn of this.cleanup.splice(0)) fn();
    if (this.ownsPresentation) this.presentation.destroy();

    this.staticBatches.dispose();
    this.dynBatches.dispose();
    this.dynGlassBox.dispose();
    this.dynGlassCyl.dispose();
    this.dynGlassWheel.dispose();
    this.meBatches.dispose();
    this.meGlassBox.dispose();
    this.meGlassCyl.dispose();
    this.meFaintBox.dispose();

    this.shadows.dispose();
    this.rings.dispose();
    this.puddles.dispose();
    this.planarReflections.dispose();
    this.backdrop.dispose();
    this.exteriorYard.dispose();
    this.interiorOffices.dispose();
    this.heroVehicles.dispose();
    this.heroRigs.dispose();
    this.sunbeams.dispose();
    this.stripCurtains.dispose();
    this.warehouseLife.dispose();
    this.weather.dispose();
    this.fx3d.dispose();
    this.postfx.dispose();

    this.disposeFloor();
    this.envMap?.dispose();
    this.envMap = null;
    this.scene.environment = null;

    this.ground.geometry.dispose();
    (this.ground.material as THREE.Material).dispose();
    this.guideBeam.geometry.dispose();
    (this.guideBeam.material as THREE.Material).dispose();
    for (const m of [this.laser, this.laserFace, this.slabClean, this.slabPerfect]) {
      (m.material as THREE.Material).dispose();
    }

    this.boxGeo.dispose();
    this.cylGeo.dispose();
    this.wheelGeo.dispose();
    this.materials.dispose();
    this.gl.dispose();
    this.glCanvas.remove();
    this.overlay.remove();
  }

  // -------------------------------------------------------------------------
  // Context Recovery
  // -------------------------------------------------------------------------

  private attachContextRecovery(): void {
    const onLost = (e: Event) => {
      e.preventDefault();
      this.contextLost = true;
    };
    const onRestored = () => {
      this.contextLost = false;
      this.rebuildContextResources();
    };
    this.glCanvas.addEventListener('webglcontextlost', onLost, false);
    this.glCanvas.addEventListener('webglcontextrestored', onRestored, false);
    this.cleanup.push(() => {
      this.glCanvas.removeEventListener('webglcontextlost', onLost, false);
      this.glCanvas.removeEventListener('webglcontextrestored', onRestored, false);
    });
  }

  private rebuildContextResources(): void {
    // Old GPU objects belonged to the lost WebGL context; drop references cleanly without calling
    // `.dispose()` so Chrome logs zero `WebGL INVALID_OPERATION: delete` warnings on restore.
    this.envMap = null;
    const restoreSite = this.envMapSiteKey || 'den-1';
    this.envMap = createWarehouseEnvMap(this.gl, restoreSite);
    this.scene.environment = this.envMap;

    // Force floor textures, PBR floor material, and static scenery batches to rebuild on next frame.
    this.disposeFloor(true);
    this.staticMapKey = '';
    this.shadersWarmed = false;
    this.lastShadowHalfM = -1;
    this.shadows.refreshTexture();
    this.materials.refreshTextures();
    this.exteriorYard.refreshTextures();
    this.fx3d.refreshTextures();
    this.sunbeams.refreshTexture();
    this.stripCurtains.refreshTexture();
    this.gl.shadowMap.needsUpdate = true;
    this.planarReflections.rebuild();
    this.postfx.rebuild(this.scene, this.activeCamera);
    this.resize();
  }

  private disposeFloor(skipGlDispose = false): void {
    if (this.floor) {
      this.scene.remove(this.floor);
      if (!skipGlDispose) this.floor.geometry.dispose();
      this.floor = null;
    }
    if (!skipGlDispose) {
      this.floorColorTex?.dispose();
      this.floorRoughTex?.dispose();
      this.floorBumpTex?.dispose();
      this.floorMat?.dispose();
    }
    this.floorColorTex = null;
    this.floorRoughTex = null;
    this.floorBumpTex = null;
    this.floorMat = null;
  }

  // -------------------------------------------------------------------------
  // Pointer Input (Iso pan/pinch/wheel/pick/cone + Cab free-look drag)
  // -------------------------------------------------------------------------

  private clearManualFollow(): void {
    if (this.manualFollow === null) return;
    this.manualFollow = null;
    this.followId = null;
    this.onFollowLost?.();
  }

  private on<K extends keyof HTMLElementEventMap>(
    type: K,
    fn: (ev: HTMLElementEventMap[K]) => void,
    opts?: AddEventListenerOptions,
  ): void {
    this.glCanvas.addEventListener(type, fn, opts);
    this.cleanup.push(() => this.glCanvas.removeEventListener(type, fn, opts));
  }

  private local(ev: MouseEvent): [number, number] {
    const r = this.glCanvas.getBoundingClientRect();
    return [ev.clientX - r.left, ev.clientY - r.top];
  }

  private updateCursor(): void {
    let c: string;
    if (this.viewMode === 'cab' || this.viewMode === 'chase') {
      c = this.looking ? 'grabbing' : 'default';
    } else {
      c = this.coneMode ? 'crosshair' : this.drag?.moved ? 'grabbing' : 'grab';
    }
    if (c !== this.cursor) {
      this.cursor = c;
      this.glCanvas.style.cursor = c;
    }
  }

  private attachPointer(): void {
    this.on('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (this.viewMode === 'cab' || this.viewMode === 'chase') {
        if (this.looking) return;
        this.looking = { id: e.pointerId, x: e.clientX, y: e.clientY };
        try {
          this.glCanvas.setPointerCapture?.(e.pointerId);
        } catch {
          // ignore
        }
        this.updateCursor();
        return;
      }

      const [lx, ly] = this.local(e);
      this.pointers.set(e.pointerId, { x: lx, y: ly });
      try {
        this.glCanvas.setPointerCapture?.(e.pointerId);
      } catch {
        // pointer already released
      }
      if (this.pointers.size === 1 || !this.drag) {
        if (this.pointers.size === 1) {
          this.drag = {
            id: e.pointerId,
            x: e.clientX,
            y: e.clientY,
            cx: this.cam.x,
            cy: this.cam.y,
            moved: false,
          };
        }
        return;
      }
      this.drag.moved = true;
      this.hoverTile = null;
      if (!this.driving) {
        this.pinch = this.pointers.pair();
        this.clearManualFollow();
      }
      this.updateCursor();
    });

    this.on('pointermove', (e) => {
      if (this.viewMode === 'cab' || this.viewMode === 'chase') {
        if (!this.looking || e.pointerId !== this.looking.id) return;
        const baseFov = this.viewMode === 'chase' ? CHASE_FOV : CAB_FOV;
        const k = (Math.PI / 180) * (baseFov / Math.max(1, this.VH)) * 1.2;
        const maxPitch = this.viewMode === 'chase' ? 0.45 : 0.7;
        this.lookYaw = Math.max(-1.9, Math.min(1.9, this.lookYaw - (e.clientX - this.looking.x) * k));
        this.lookPitch = Math.max(-maxPitch, Math.min(maxPitch, this.lookPitch - (e.clientY - this.looking.y) * k));
        this.looking.x = e.clientX;
        this.looking.y = e.clientY;
        return;
      }

      if (this.pointers.has(e.pointerId)) {
        const [lx, ly] = this.local(e);
        this.pointers.set(e.pointerId, { x: lx, y: ly });
        if (this.pinch) {
          const next = this.pointers.pair();
          if (next) {
            this.followZoomTarget = null;
            Object.assign(this.cam, pinchStep(this.cam, this.pinch, next));
            this.pinch = next;
          }
          return;
        }
      }
      const d = this.drag;
      if (!d || d.id !== e.pointerId) {
        if (!d && this.coneMode) {
          const [sx, sy] = this.local(e);
          const g = unproject(this.cam, sx, sy);
          this.hoverTile = { x: Math.floor(g.x), y: Math.floor(g.y) };
        }
        return;
      }
      const dx = e.clientX - d.x;
      const dy = e.clientY - d.y;
      if (!d.moved && Math.abs(dx) + Math.abs(dy) > DRAG_THRESHOLD) {
        d.moved = true;
        this.hoverTile = null;
        this.clearManualFollow();
        this.updateCursor();
      }
      if (d.moved) {
        this.cam.x = d.cx + dx;
        this.cam.y = d.cy + dy;
      }
    });

    this.on('pointerleave', () => {
      this.hoverTile = null;
    });

    this.on('contextmenu', (e) => {
      if (this.viewMode !== 'iso' || !this.coneMode) return;
      e.preventDefault();
      const [sx, sy] = this.local(e);
      const g = unproject(this.cam, sx, sy);
      this.onRightClickTile?.(Math.floor(g.x), Math.floor(g.y));
    });

    const end = (e: PointerEvent, click: boolean) => {
      if (this.looking && e.pointerId === this.looking.id) {
        this.looking = null;
        if (this.glCanvas.hasPointerCapture?.(e.pointerId)) {
          this.glCanvas.releasePointerCapture(e.pointerId);
        }
        this.updateCursor();
        return;
      }
      const wasTracked = this.pointers.has(e.pointerId);
      this.pointers.delete(e.pointerId);
      if (wasTracked && this.glCanvas.hasPointerCapture?.(e.pointerId)) {
        this.glCanvas.releasePointerCapture(e.pointerId);
      }
      if (this.pinch && this.pointers.size < 2) this.pinch = null;
      const d = this.drag;
      if (!d) return;
      if (this.pointers.size > 0) {
        const rest = this.pointers.first();
        if (rest && (d.id === e.pointerId || !this.pointers.has(d.id))) {
          const r = this.glCanvas.getBoundingClientRect();
          this.drag = {
            id: rest.id,
            x: rest.p.x + r.left,
            y: rest.p.y + r.top,
            cx: this.cam.x,
            cy: this.cam.y,
            moved: true,
          };
        }
        return;
      }
      if (d.id !== e.pointerId) {
        this.drag = null;
        this.updateCursor();
        return;
      }
      this.drag = null;
      this.updateCursor();
      if (!click || d.moved || this.viewMode !== 'iso') return;
      const [sx, sy] = this.local(e);
      const g = unproject(this.cam, sx, sy);
      if (this.coneMode) {
        this.onClickTile(Math.floor(g.x), Math.floor(g.y));
        return;
      }
      this.onSelectVehicle(pickNearest(this.presentation.poses, g.x, g.y, PICK_RADIUS));
    };

    this.on('pointerup', (e) => end(e, true));
    this.on('pointercancel', (e) => end(e, false));

    this.on(
      'wheel',
      (e) => {
        if (this.viewMode !== 'iso') return;
        e.preventDefault();
        const [mx, my] = this.local(e);
        this.followZoomTarget = null;
        Object.assign(this.cam, zoomAt(this.cam, mx, my, Math.exp(-e.deltaY * 0.0015)));
      },
      { passive: false },
    );
  }

  // -------------------------------------------------------------------------
  // Static Scene Rebuild
  // -------------------------------------------------------------------------

  private rebuildStatic(world: World): void {
    const map = world.map;
    const vis = getSiteVisuals(world.siteId);
    const siteKey = world.siteId ?? 'den-1';
    if (siteKey !== this.envMapSiteKey) {
      this.envMapSiteKey = siteKey;
      this.envMap?.dispose();
      this.envMap = createWarehouseEnvMap(this.gl, siteKey);
      this.scene.environment = this.envMap;
    }
    this.ground.scale.set(map.w * TILE_M * 8, map.h * TILE_M * 8, 1);
    this.ground.position.set((map.w * TILE_M) / 2, -0.06, (map.h * TILE_M) / 2);

    const rec = this.rec;
    rec.clear();
    rec.alphaMul = 1;
    rec.material = 'satin';
    for (const r of map.racks) drawRack(rec.asPainter(), r, world.siteId);
    for (const st of map.structs) {
      if (st.type === 'office' || st.type === 'break') {
        // Emit architectural structural shell + roof slab; `InteriorOfficeLayer3D` renders the
        // glazed interior-mapping parallax curtain walls + rooftop HVAC & skylight assemblies.
        const isOffice = st.type === 'office';
        const h = isOffice ? 46 : 34;
        rec.aaBox(st.x, st.y, st.w, st.h, 0, h, isOffice ? '#CBD5E1' : '#D3E6CC');
        rec.aaBox(st.x + 0.1, st.y + 0.1, st.w - 0.2, st.h - 0.2, h, 2.5, isOffice ? '#94A3B8' : '#86B39A');
      } else {
        drawStruct(rec.asPainter(), st);
      }
    }
    rec.material = 'metal';
    for (const c of map.conveyors) {
      rec.aaBox(c.x + 0.1, c.y, 0.8, 1, 0, 7, vis.conveyorBed);
      rec.material = 'satin';
      rec.aaBox(c.x + 0.2, c.y, 0.6, 1, 7, 1.5, vis.conveyorRail);
      rec.material = 'metal';
    }
    rec.material = 'satin';
    for (const dk of map.westDocks) {
      for (const b of dockParts(0.95, dk.y + 0.5, -1)) rec.aaBox(b.x, b.y, b.w, b.d, b.z0, b.h, b.hex);
    }
    for (const bay of map.bays) {
      if (bay.id === 'RET') continue;
      for (const b of dockParts(map.w - 0.95, bay.y + 0.5, 1)) rec.aaBox(b.x, b.y, b.w, b.d, b.z0, b.h, b.hex);
    }
    rec.material = undefined;

    this.staticBatches.fill(bucketPrimsByFinish(rec.prims));

    // Paired procedural color + PBR roughness + grayscale bump floor canvases.
    this.disposeFloor();
    const maxTex = Math.min(4096, this.gl.capabilities.maxTextureSize || 4096);
    const { colorCanvas, roughnessCanvas, bumpCanvas } = paintWarehouseFloor(map, world.siteId, {
      maxTextureSize: maxTex,
    });
    const maxAniso = Math.min(8, this.gl.capabilities.getMaxAnisotropy());

    this.floorColorTex = new THREE.CanvasTexture(colorCanvas);
    this.floorColorTex.colorSpace = THREE.SRGBColorSpace;
    this.floorColorTex.anisotropy = maxAniso;
    this.floorColorTex.needsUpdate = true;

    this.floorRoughTex = new THREE.CanvasTexture(roughnessCanvas);
    this.floorRoughTex.colorSpace = THREE.NoColorSpace;
    this.floorRoughTex.anisotropy = maxAniso;
    this.floorRoughTex.needsUpdate = true;

    this.floorBumpTex = new THREE.CanvasTexture(bumpCanvas);
    this.floorBumpTex.colorSpace = THREE.NoColorSpace;
    this.floorBumpTex.anisotropy = maxAniso;
    this.floorBumpTex.needsUpdate = true;

    this.floorMat = this.materials.createFloorMaterial(
      this.floorColorTex,
      this.floorRoughTex,
      this.floorBumpTex,
    );
    patchFloorWithPlanarReflection(this.floorMat, this.planarReflections.uniforms);
    this.floor = new THREE.Mesh(
      new THREE.PlaneGeometry(map.w * TILE_M, map.h * TILE_M),
      this.floorMat,
    );
    this.floor.rotation.x = -Math.PI / 2;
    this.floor.position.set((map.w * TILE_M) / 2, 0, (map.h * TILE_M) / 2);
    this.floor.receiveShadow = true;
    this.scene.add(this.floor);

    this.exteriorYard.rebuild(map, world.siteId);
    this.interiorOffices.rebuild(map.structs);
    this.sunbeams.rebuild(map, world.siteId);
    this.stripCurtains.rebuild(map, world.siteId);
    this.warehouseLife.rebuild(map, world.siteId);
    this.weather.rebuild(map, world.siteId);
    this.fx3d.clearShiftWear();

    // Pre-warm all Iso + Cab + backdrop shader programs once per GL context so the first
    // Iso <-> Cab toggle never stalls on shader compilation.
    if (!this.shadersWarmed) {
      this.shadersWarmed = true;
      this.backdrop.update(map, world.siteId, computeShiftLighting(MIDDAY_REFERENCE_MIN, world.siteId, false));
      try {
        this.gl.compile(this.scene, this.perspCam);
      } catch {
        // Ignore in stripped/mocked WebGL test environments.
      }
    }
  }

  // -------------------------------------------------------------------------
  // Per-Frame Render Loop (Iso / Morph / Cab)
  // -------------------------------------------------------------------------

  render(world: World, opts: UnifiedRenderOptions, nowMs: number): void {
    const dtMs = this.lastRenderMs > 0 ? Math.max(1, Math.min(100, nowMs - this.lastRenderMs)) : 16.67;
    this.lastRenderMs = nowMs;
    this.nowMs = nowMs;

    if (!this.visible || this.contextLost) return;

    const map = world.map;
    this.lastMap = map;
    this.driving = opts.myVid !== null && opts.myVid !== undefined;

    const fitKey = `${world.siteId}:${map.w}x${map.h}`;
    if (fitKey !== this.fitMapKey) {
      this.fitMapKey = fitKey;
      if (this.skipInitialFit) {
        this.skipInitialFit = false;
      } else {
        this.needsFit = true;
      }
    }
    const fitted = this.needsFit;
    if (this.needsFit) this.fit();

    const staticKey = `${world.siteId}:${map.w}x${map.h}:${map.racks.length}:${map.structs.length}`;
    if (staticKey !== this.staticMapKey) {
      this.staticMapKey = staticKey;
      this.rebuildStatic(world);
    }

    if (opts.coneMode !== this.coneMode) {
      this.coneMode = opts.coneMode;
      syncGlCanvasDom(this.glCanvas, this.viewMode, this.coneMode);
    }
    this.updateCursor();

    // Shared read-only presentation step (zero clock mutation).
    const frame = this.presentation.step(world, opts, nowMs);
    const poses = frame.poses;
    const reducedMotion = frame.reducedMotion;

    // Resolve follow vehicle & update 2D iso Camera (kept live even during Cab so Iso transitions back seamlessly).
    let followTarget = opts.myVid ? world.vehicles.find((v) => v.id === opts.myVid) : undefined;
    if (!followTarget && this.manualFollow) {
      followTarget = world.vehicles.find((v) => v.id === this.manualFollow);
      if (!followTarget) this.clearManualFollow();
    }
    this.stepIsoFollowCamera(followTarget, poses, opts, dtMs, nowMs, fitted, reducedMotion);

    const meRaw = opts.myVid ? world.vehicles.find((v) => v.id === opts.myVid) : undefined;
    const me = meRaw ? this.presentation.withFork(meRaw) : undefined;
    const myPose = me ? poses.get(me.id) : undefined;

    // Resolve active camera mode ('iso' | 'morph' | 'cab'). If Cab is requested without a driven vehicle, fall back cleanly to Iso.
    let activeMode: CameraMorphMode = this.morph.activeMode(nowMs);
    let morphT = this.morph.progress(nowMs);
    if ((!me || !myPose) && activeMode !== 'iso') {
      activeMode = 'iso';
      morphT = 0;
    }

    const g: GuideInfo | null = me
      ? opts.guide !== undefined
        ? opts.guide
        : (simGuide(world, me) as GuideInfo | null)
      : null;
    const liftOn = Boolean(opts.rackLiftEnabled);
    const liftTarget = me && liftOn ? resolveLiftTarget(world, me, g, opts.rackLift) : null;
    const showLift = Boolean(liftTarget && (liftTarget.active || g?.inRange));

    // Read-only shift lighting evaluation (incorporating Act 2 brownout, Co-Op blackout_2x & dark trials).
    const shiftEnabled = frame.visualSettings.shiftLighting;
    const smoothShift = computeSmoothShiftTime(world, frame.smoothT);
    const lighting = computeShiftLighting(smoothShift, world.siteId, shiftEnabled);
    const crisisKind = world.activeCrisis?.kind ?? null;
    const coopBlackout = Boolean(
      world.coopWave?.active && world.coopWave.activeMutators.includes('blackout_2x'),
    );
    const effNight = effectiveNightFactor(lighting.nightFactor, opts.darkVisibility, crisisKind, coopBlackout);
    const isBrownout = crisisKind === 'brownout' || coopBlackout;
    const quality = frame.visualSettings.graphicsQuality ?? 'high';
    this.planarReflections.setScale(quality === 'ultra' ? 0.55 : 0.45);
    this.sun.shadow.radius = quality === 'ultra' ? 1.85 : 2.4;

    const weatherState = this.weather.update(activeMode === 'iso', nowMs, {
      siteId: world.siteId,
      nightFactor: effNight,
      crisisKind,
      quality,
      reducedMotion,
      visualFx: frame.visualSettings.visualFx,
    });

    this.applyLighting(
      map,
      world.siteId,
      lighting,
      effNight,
      activeMode,
      morphT,
      isBrownout,
      weatherState.apronWetness,
    );

    const showSunbeams =
      shiftEnabled &&
      frame.visualSettings.visualFx &&
      quality !== 'low' &&
      (activeMode === 'cab' ||
        activeMode === 'chase' ||
        (activeMode === 'morph' && morphT > 0.25));
    const sunbeamFade =
      activeMode === 'morph' ? Math.max(0, Math.min(1, (morphT - 0.25) / 0.25)) : 1;
    this.sunbeams.update(lighting, effNight, {
      visible: showSunbeams,
      isBrownout,
      fadeMul: sunbeamFade,
      nowMs,
      reducedMotion,
    });
    this.stripCurtains.update(
      world.vehicles,
      poses,
      dtMs,
      nowMs,
      reducedMotion,
      frame.visualSettings.visualFx,
    );
    this.warehouseLife.update({
      showOverhead:
        activeMode === 'cab' ||
        activeMode === 'chase' ||
        (activeMode === 'morph' && morphT > 0.25),
      showClutter: quality !== 'low',
      nowMs,
      reducedMotion,
      effNight,
      lighting,
    });

    // Velocity-linked boost intensity (0..1) driving PostFx radial speed-vignette & FOV/zoom kick.
    const meStunned = me ? world.t < (me.stunnedUntil ?? 0) : false;
    const boostingNow = Boolean(
      me &&
        !meStunned &&
        (me.input?.boost || (me.human && Math.abs(me.speedNow ?? 0) > BOOST_COLLISION_SPEED)),
    );
    this.boostVisual = reducedMotion ? 0 : damp(this.boostVisual, boostingNow ? 1 : 0, dtMs, 110);
    if (this.boostVisual < 0.002) this.boostVisual = 0;

    // Live multiplayer impact shake transform (defers to Floor Trials external transform when set).
    if (!this.externalTransform) {
      const off = frame.shakeOffset;
      const sx = off ? Math.round(off.x * 10) / 10 : 0;
      const sy = off ? Math.round(off.y * 10) / 10 : 0;
      const nextTf = sx !== 0 || sy !== 0 ? `translate3d(${sx}px, ${sy}px, 0)` : '';
      if (nextTf !== this.appliedTransform) {
        this.appliedTransform = nextTf;
        this.glCanvas.style.transform = nextTf;
        this.overlay.style.transform = nextTf;
      }
    }

    // Temporarily apply velocity-linked -6% Iso zoom kick during render so `this.cam` stays unmutated.
    const savedCamX = this.cam.x;
    const savedCamY = this.cam.y;
    const savedCamZoom = this.cam.zoom;
    const isoBoostActive =
      this.boostVisual > 0.002 &&
      !reducedMotion &&
      (activeMode === 'iso' ||
        (activeMode === 'morph' &&
          (this.morph.fromMode() === 'iso' || this.morph.targetMode() === 'iso')));
    if (isoBoostActive) {
      const kickedZoom = computeBoostIsoZoom(this.cam.zoom, this.boostVisual, reducedMotion);
      const factor = kickedZoom / Math.max(1e-4, this.cam.zoom);
      Object.assign(this.cam, zoomAt(this.cam, this.VW / 2, this.VH / 2, factor));
    }

    try {
      // Sync orthographic Iso camera & evaluate Cab / Chase / Morph perspective camera.
      syncOrthoIsoCamera(this.orthoCam, this.cam, this.VW, this.VH);

      let cabPose: CabEyePose | null = null;
      let chasePose: CabEyePose | null = null;
      if (me && myPose) {
        cabPose = this.evaluateCabPose(me, myPose, liftTarget, dtMs, reducedMotion);
        chasePose = this.chaseRig.step(myPose, dtMs, {
          reducedMotion,
          speed: me.speedNow ?? 0,
          orbitYaw: this.viewMode === 'chase' ? this.lookYaw : 0,
          orbitPitch: this.viewMode === 'chase' ? this.lookPitch : 0,
          isBlockedTile: (gx, gy) => isBlocked(world, gx, gy),
        });
      }

      const thumpEnabled =
        (activeMode === 'chase' || activeMode === 'cab') &&
        (quality === 'high' || quality === 'ultra') &&
        frame.visualSettings.visualFx &&
        !reducedMotion;
      const thump =
        me && myPose
          ? stepExpansionJointThump(
              myPose.x,
              myPose.y,
              me.speedNow ?? 0,
              dtMs,
              this.expansionThump,
              thumpEnabled,
            )
          : { dyM: 0, pitchRad: 0 };

      if (activeMode === 'iso' || !cabPose || !chasePose) {
        this.activeCamera = this.orthoCam;
        this.placeIsoSun(map, lighting);
      } else if (activeMode === 'chase') {
        this.perspCam.fov = computeBoostFov(CHASE_FOV, this.boostVisual, reducedMotion);
        this.perspCam.aspect = Math.max(1, this.VW) / Math.max(1, this.VH);
        this.perspCam.near = 0.1;
        this.perspCam.far = 160;
        this.perspCam.position.set(chasePose.x, chasePose.y + thump.dyM, chasePose.z);
        this.perspCam.rotation.set(chasePose.pitch + thump.pitchRad, chasePose.yaw, chasePose.roll ?? 0);
        this.perspCam.updateProjectionMatrix();
        this.perspCam.updateMatrixWorld();
        this.activeCamera = this.perspCam;
        this.placeChaseSun(myPose!, chasePose, lighting);
      } else if (activeMode === 'cab') {
        this.perspCam.fov = computeBoostFov(CAB_FOV, this.boostVisual, reducedMotion);
        this.perspCam.aspect = Math.max(1, this.VW) / Math.max(1, this.VH);
        this.perspCam.near = 0.05;
        this.perspCam.far = 140;
        this.perspCam.position.set(cabPose.x, cabPose.y + thump.dyM, cabPose.z);
        this.perspCam.rotation.set(cabPose.pitch + thump.pitchRad, cabPose.yaw, cabPose.roll ?? 0);
        this.perspCam.updateProjectionMatrix();
        this.perspCam.updateMatrixWorld();
        this.activeCamera = this.perspCam;
        this.placeCabSun(cabPose, lighting);
      } else {
        const boostFovDeg = computeBoostFov(0, this.boostVisual, reducedMotion);
        evalCameraPairMorph(
          this.perspCam,
          this.morph.fromMode(),
          this.morph.targetMode(),
          this.morph.transitionAlpha(nowMs),
          { isoCam: this.cam, chasePose, cabPose, boostFovDeg },
          this.VW,
          this.VH,
        );
        this.activeCamera = this.perspCam;
        if (morphT >= 0.72) this.placeCabSun(cabPose, lighting);
        else if (morphT >= 0.28) this.placeChaseSun(myPose!, chasePose, lighting);
        else this.placeIsoSun(map, lighting);
      }

      // Dynamic 3D scene batches + Cab-style own-truck ghosting ONLY in Cab or late Cab morph.
      // In Chase view (`morphT = 0.5`), own forklift & seated operator remain 100% solid.
      const useCabSelfModel = Boolean(
        me && myPose && (activeMode === 'cab' || (activeMode === 'morph' && morphT > 0.72)),
      );
      this.buildDynamic(world, opts, useCabSelfModel ? me! : null, frame, dtMs, nowMs);
      if (useCabSelfModel && me && myPose) {
        this.buildMe(me, myPose, world.siteId, opts, frame, nowMs);
      } else {
        this.clearMeBatches();
      }

      this.buildFloorMarks(world, opts, g, frame, nowMs);
      if ((activeMode === 'cab' || activeMode === 'chase') && me && myPose) {
        this.placeGuideBeam(g, world, me, frame);
        this.placeLiftVisuals(me, myPose, liftTarget, showLift);
      } else {
        this.guideBeam.visible = false;
        this.laser.visible = false;
        this.laserFace.visible = false;
        this.slabClean.visible = false;
        this.slabPerfect.visible = false;
      }

      // GPU-instanced 3D effects (particles, skids, persistent wear, drift/boost FX, headlights, beacons, pooled lights).
      this.crisisBayPts.length = 0;
      if (world.activeCrisis && world.activeCrisis.targetBays.length > 0) {
        for (let i = 0; i < world.activeCrisis.targetBays.length; i++) {
          const bayId = world.activeCrisis.targetBays[i]!;
          const bay = map.bays.find((b) => b.id === bayId);
          if (bay) {
            this.crisisBayPts.push({ x: bay.dropX, y: bay.y, kind: world.activeCrisis.kind });
          }
        }
      }
      const headlightOpacityOverride =
        opts.darkVisibility && opts.darkVisibility > 0 ? computeHeadlightOpacity(1.0) : undefined;
      this.fx3d.update(
        frame.particles,
        frame.skids,
        world.vehicles,
        poses,
        effNight,
        reducedMotion || !frame.visualSettings.visualFx,
        {
          chargers: map.chargers,
          crisisBays: this.crisisBayPts,
          nowMs,
          dtMs,
          siteId: world.siteId,
          isBrownout,
          world,
          worldT: world.t,
          camera: this.activeCamera,
          myVid: opts.myVid ?? null,
          spotLightsEnabled: frame.visualSettings.visualFx && quality !== 'low',
          rigExhausts: quality !== 'low' ? this.rigExhaustSources : undefined,
          sunColorHex: lighting.sunColor,
          ...(headlightOpacityOverride !== undefined ? { headlightOpacityOverride } : {}),
        },
      );

      // Half-res exact y = 0 planar wet-floor reflection pass (renders forklifts, racks, offices & lamps
      // into uPlanarTex sampled by floorMat & PuddleBatch3D; gated to High/Ultra + visualFx + postFx).
      const enablePlanar =
        (quality === 'high' || quality === 'ultra') &&
        frame.visualSettings.postFx !== false &&
        frame.visualSettings.visualFx &&
        !reducedMotion;
      const isGrazingCam = activeMode === 'chase' || activeMode === 'cab';
      const siteReflectBase =
        world.siteId?.startsWith('phx')
          ? isGrazingCam
            ? 0.56
            : 0.42
          : world.siteId?.startsWith('slc')
            ? isGrazingCam
              ? 0.48
              : 0.34
            : isGrazingCam
              ? 0.46
              : 0.30;
      const ultraBoost = quality === 'ultra' ? 0.06 : 0;
      const floorReflStrength = siteReflectBase + effNight * 0.16 + ultraBoost;
      this.planarReflections.render(
        this.gl,
        this.scene,
        this.activeCamera,
        [
          this.floor,
          this.ground,
          this.exteriorYard.apronMesh,
          this.exteriorYard.interiorApronMesh,
          this.weather.group,
          this.shadows.mesh,
          this.rings.mesh,
          this.puddles.mesh,
          this.fx3d.skids.mesh,
          this.fx3d.persistentSkids.mesh,
          this.fx3d.wetTrails.mesh,
          this.fx3d.headlights.mesh,
          this.fx3d.beacons.mesh,
        ],
        enablePlanar,
        floorReflStrength,
      );

      // Main 3D render pass (AgX tone mapping + half-res GTAO, selective bloom, regional grade & Ultra FXAA).
      this.gl.setViewport(0, 0, this.VW, this.VH);
      this.gl.setScissorTest(false);
      this.postfx.render(this.scene, this.activeCamera, {
        postFxEnabled: frame.visualSettings.postFx !== false,
        quality,
        reducedMotion,
        nightFactor: effNight,
        boost: this.boostVisual,
        siteId: world.siteId,
        nowMs,
      });

      // Cab View Fork-Cam Picture-in-Picture pass (rendered directly onto default framebuffer after PostFx).
      const pip =
        activeMode === 'cab' && me && myPose && showLift && liftTarget && !reducedMotion
          ? this.pipRect()
          : null;
      if (pip && me && myPose) {
        this.renderForkCam(me, myPose, pip);
      }

      // Transparent 2D overlay pass (strictly uses injected `nowMs`).
      if ((activeMode === 'cab' || activeMode === 'chase') && me) {
        this.drawCabOverlay(world, opts, me, g, liftTarget, showLift, pip, frame, nowMs);
      } else if (activeMode === 'iso') {
        this.drawIsoOverlay(world, opts, followTarget, g, frame, nowMs);
      } else {
        this.drawMorphOverlay(world, opts, me ?? null, frame, nowMs);
      }
    } finally {
      if (isoBoostActive) {
        this.cam.x = savedCamX;
        this.cam.y = savedCamY;
        this.cam.zoom = savedCamZoom;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Camera Follow & Cab Pose
  // -------------------------------------------------------------------------

  private stepIsoFollowCamera(
    target: Vehicle | undefined,
    poses: ReadonlyMap<string, Pose>,
    opts: RenderOptions,
    dtMs: number,
    nowMs: number,
    fitted: boolean,
    reducedMotion: boolean,
  ): void {
    const headingUp = Boolean(
      opts.myVid && target && target.id === opts.myVid && opts.driveCameraMode === 'headingUp',
    );
    if (!target) {
      this.followId = null;
      this.followZoomTarget = null;
      this.followAnchorY = 0.5;
      this.isoLookAheadX = 0;
      this.isoLookAheadY = 0;
      if (this.cam.rot) {
        const curCenter = unproject(this.cam, this.VW / 2, this.VH / 2);
        const rotDiff = wrapAngle(0 - this.cam.rot);
        const rotAlpha = reducedMotion ? 1 : 1 - Math.exp(-dtMs / 65);
        this.cam.rot = Math.abs(rotDiff) < 1e-4 ? 0 : this.cam.rot + rotDiff * rotAlpha;
        const t = centreOn(this.cam, curCenter.x, curCenter.y, this.VW, this.VH);
        this.cam.x = t.x;
        this.cam.y = t.y;
      }
      return;
    }

    const p = poses.get(target.id);
    if (!p) return;
    const targetRot = headingUp ? headingUpRotation(p.a) : 0;
    const targetAnchorY = headingUp ? HEADING_UP_ANCHOR_Y : 0.5;
    let cut = false;
    if (this.followId !== target.id) {
      this.followId = target.id;
      cut = fitted || reducedMotion;
      if (cut) {
        if (this.cam.zoom < 0.9) this.cam.zoom = 1;
        this.cam.rot = targetRot;
        this.followAnchorY = targetAnchorY;
        this.isoLookAheadX = 0;
        this.isoLookAheadY = 0;
        const t = anchorOn(this.cam, p.x, p.y, this.VW / 2, this.VH * targetAnchorY);
        this.cam.x = t.x;
        this.cam.y = t.y;
        this.followGlideUntil = 0;
        this.followZoomTarget = null;
      } else {
        this.followGlideUntil = nowMs + FOLLOW_GLIDE_MS;
        this.followZoomTarget = this.cam.zoom < 0.9 ? 1 : null;
      }
    }
    if (!cut) {
      const gliding = nowMs < this.followGlideUntil;
      const curRot = this.cam.rot ?? 0;
      const rotDiff = wrapAngle(targetRot - curRot);
      if (Math.abs(rotDiff) >= 1e-4) {
        const rotAlpha = reducedMotion ? 1 : 1 - Math.exp(-dtMs / (gliding ? FOLLOW_GLIDE_TAU_MS : 45));
        const beforePivot = project(this.cam, p.x, p.y);
        this.cam.rot = curRot + rotDiff * rotAlpha;
        const afterPivot = project(this.cam, p.x, p.y);
        this.cam.x += beforePivot[0] - afterPivot[0];
        this.cam.y += beforePivot[1] - afterPivot[1];
      } else {
        this.cam.rot = targetRot;
      }
      const alpha = reducedMotion ? 1 : 1 - Math.exp(-dtMs / (gliding ? FOLLOW_GLIDE_TAU_MS : 65));
      const anchorSy = this.VH * this.followAnchorY;
      const curCenter = unproject(this.cam, this.VW / 2, anchorSy);
      if (this.followZoomTarget !== null) {
        const zDiff = this.followZoomTarget - this.cam.zoom;
        this.cam.zoom = Math.abs(zDiff) < 1e-3 ? this.followZoomTarget : this.cam.zoom + zDiff * alpha;
        if (this.cam.zoom === this.followZoomTarget) this.followZoomTarget = null;
      }
      const isDrivenPlayer = Boolean(opts.myVid && target.id === opts.myVid);
      const desiredLook = isDrivenPlayer
        ? computeIsoLookAhead(p, target.speedNow ?? 0, this.boostVisual ?? 0, reducedMotion)
        : { dx: 0, dy: 0 };
      const lookAlpha = reducedMotion ? 1 : 1 - Math.exp(-dtMs / 160);
      const curLaX = this.isoLookAheadX ?? 0;
      const curLaY = this.isoLookAheadY ?? 0;
      this.isoLookAheadX = curLaX + (desiredLook.dx - curLaX) * lookAlpha;
      this.isoLookAheadY = curLaY + (desiredLook.dy - curLaY) * lookAlpha;
      if (Math.abs(this.isoLookAheadX) < 1e-4 && desiredLook.dx === 0) this.isoLookAheadX = 0;
      if (Math.abs(this.isoLookAheadY) < 1e-4 && desiredLook.dy === 0) this.isoLookAheadY = 0;

      const aimX = p.x + this.isoLookAheadX;
      const aimY = p.y + this.isoLookAheadY;
      const fx = curCenter.x + (aimX - curCenter.x) * alpha;
      const fy = curCenter.y + (aimY - curCenter.y) * alpha;
      const anchorAlpha = reducedMotion ? 1 : 1 - Math.exp(-dtMs / 180);
      this.followAnchorY += (targetAnchorY - this.followAnchorY) * anchorAlpha;
      if (Math.abs(targetAnchorY - this.followAnchorY) < 1e-4) this.followAnchorY = targetAnchorY;
      const t = anchorOn(this.cam, fx, fy, this.VW / 2, this.VH * this.followAnchorY);
      this.cam.x = t.x;
      this.cam.y = t.y;
    }
  }

  private evaluateCabPose(
    me: Vehicle,
    myPose: Pose,
    target: LiftTarget | null,
    dtMs: number,
    reducedMotion: boolean,
  ): CabEyePose {
    const eye = cabEye(myPose);
    const pocketM = target ? liftWindowM(target.level).centerM : null;
    const tilt = headTiltTarget({
      lifting: Boolean(target?.active),
      fork: me.fork ?? 0,
      pocketM,
      reducedMotion,
    });
    this.pitch = reducedMotion ? tilt : damp(this.pitch, tilt, dtMs);
    if (!this.looking) {
      this.lookYaw = reducedMotion ? 0 : damp(this.lookYaw, 0, dtMs, 260);
      this.lookPitch = reducedMotion ? 0 : damp(this.lookPitch, 0, dtMs, 260);
    }
    return {
      x: eye.x,
      y: eye.y,
      z: eye.z,
      yaw: eye.yaw + this.lookYaw,
      pitch: Math.max(-1.2, Math.min(1.2, this.pitch + this.lookPitch)),
    };
  }

  // -------------------------------------------------------------------------
  // Lighting, Shadows, Backdrop
  // -------------------------------------------------------------------------

  private applyLighting(
    map: WorldMap,
    siteId: string | undefined,
    lighting: ShiftLightingState,
    effNight: number,
    activeMode: CameraMorphMode,
    morphT: number,
    isBrownout = false,
    rainWetness = 0,
  ): void {
    // During an Act 2 brownout, gently trim overhead ambient light while maintaining readability
    // so forklift headlights, pooled SpotLights, dock-lock lamps, and selective bloom shine.
    const brownoutSunMul = isBrownout ? 0.80 : 1.0;
    const brownoutHemiMul = isBrownout ? 0.86 : 1.0;
    this.sun.color.setHex(lighting.sunColor);
    this.sun.intensity = lighting.sunIntensity * brownoutSunMul;
    this.hemi.color.setHex(lighting.hemiSky);
    this.hemi.groundColor.setHex(lighting.hemiGround);
    this.hemi.intensity = lighting.hemiIntensity * brownoutHemiMul;

    this.bgColor.setHex(lighting.bgColor);
    (this.ground.material as THREE.MeshBasicMaterial).color.setHex(lighting.bgColor);

    this.materials.setNightFactor(effNight);
    this.materials.setEnvIntensity(lighting.envIntensity);
    this.puddles.setEnvIntensity(lighting.envIntensity);
    if (this.floorMat) {
      this.floorMat.envMapIntensity = lighting.envIntensity * 0.48;
    }
    this.shadows.setOpacity(0.32 + lighting.shadowOpacity * 0.55);

    // CabBackdrop (walls, roof trusses, luminaires, bay signs) is visible in BOTH Cab AND Chase
    // views (plus mid/late morphs), and strictly hidden in Iso so top-down stays 100% unobstructed.
    const showBackdrop =
      activeMode === 'cab' ||
      activeMode === 'chase' ||
      (activeMode === 'morph' && morphT > 0.25);
    this.backdrop.setVisible(showBackdrop);
    if (showBackdrop) {
      this.backdrop.update(map, siteId, lighting);
    }
    this.exteriorYard.update(this.cam.rot ?? 0, activeMode === 'iso', lighting, effNight, rainWetness);
    this.interiorOffices.update(lighting, effNight);
    this.heroVehicles.setLighting(lighting.envIntensity, effNight);
    this.heroRigs.setLighting(lighting.envIntensity, effNight);

    // Keep Fog permanently attached to prevent shader recompilation on mode switches;
    // push near/far far past the ortho frustum in Iso so Iso stays 100% crisp.
    this.cabFog.color.setHex(lighting.fogColor);
    if (activeMode === 'cab') {
      this.cabFog.near = 28;
      this.cabFog.far = 95;
    } else if (activeMode === 'chase') {
      this.cabFog.near = 44;
      this.cabFog.far = 135;
    } else if (activeMode === 'morph' && morphT > 0.25) {
      const k = Math.max(0, Math.min(1, (morphT - 0.25) / 0.75));
      this.cabFog.near = 28 + (1 - k) * 140;
      this.cabFog.far = 95 + (1 - k) * 260;
    } else {
      this.cabFog.near = 1e5;
      this.cabFog.far = 1e6;
    }
  }

  private placeIsoSun(map: WorldMap, lighting: ShiftLightingState): void {
    const sw = computeIsoShadowWindow(this.cam, this.VW, this.VH, map.w, map.h, SHADOW_MAP_SIZE);
    const sc = this.sun.shadow.camera;
    if (this.lastShadowHalfM !== sw.halfM) {
      this.lastShadowHalfM = sw.halfM;
      sc.left = -sw.halfM;
      sc.right = sw.halfM;
      sc.top = sw.halfM;
      sc.bottom = -sw.halfM;
      sc.near = 1;
      sc.far = Math.max(100, sw.halfM * 2.6 + 40);
      sc.updateProjectionMatrix();
    }
    const sunDist = Math.max(45, sw.halfM * 1.45);
    this.sun.target.position.set(sw.targetX, 0, sw.targetZ);
    this.sun.position.set(
      sw.targetX + lighting.sunDir[0] * sunDist,
      lighting.sunDir[1] * sunDist,
      sw.targetZ + lighting.sunDir[2] * sunDist,
    );
    this.sun.target.updateMatrixWorld();
  }

  private placeCabSun(eye: CabEyePose, lighting: ShiftLightingState): void {
    const sc = this.sun.shadow.camera;
    if (this.lastShadowHalfM !== CAB_SHADOW_HALF_M) {
      this.lastShadowHalfM = CAB_SHADOW_HALF_M;
      sc.left = -CAB_SHADOW_HALF_M;
      sc.right = CAB_SHADOW_HALF_M;
      sc.top = CAB_SHADOW_HALF_M;
      sc.bottom = -CAB_SHADOW_HALF_M;
      sc.near = 1;
      sc.far = 90;
      sc.updateProjectionMatrix();
    }
    const ahead = 10;
    let tx = eye.x - Math.sin(eye.yaw) * ahead;
    let tz = eye.z - Math.cos(eye.yaw) * ahead;
    const texel = (CAB_SHADOW_HALF_M * 2) / SHADOW_MAP_SIZE;
    tx = Math.round(tx / texel) * texel;
    tz = Math.round(tz / texel) * texel;
    this.sun.target.position.set(tx, 0, tz);
    this.sun.position.set(
      tx + lighting.sunDir[0] * 40,
      lighting.sunDir[1] * 40,
      tz + lighting.sunDir[2] * 40,
    );
    this.sun.target.updateMatrixWorld();
  }

  private placeChaseSun(myPose: Pose, chasePose: CabEyePose, lighting: ShiftLightingState): void {
    const sc = this.sun.shadow.camera;
    if (this.lastShadowHalfM !== CHASE_SHADOW_HALF_M) {
      this.lastShadowHalfM = CHASE_SHADOW_HALF_M;
      sc.left = -CHASE_SHADOW_HALF_M;
      sc.right = CHASE_SHADOW_HALF_M;
      sc.top = CHASE_SHADOW_HALF_M;
      sc.bottom = -CHASE_SHADOW_HALF_M;
      sc.near = 1;
      sc.far = 95;
      sc.updateProjectionMatrix();
    }
    const ahead = 5.5;
    let tx = myPose.x * TILE_M - Math.sin(chasePose.yaw) * ahead;
    let tz = myPose.y * TILE_M - Math.cos(chasePose.yaw) * ahead;
    const texel = (CHASE_SHADOW_HALF_M * 2) / SHADOW_MAP_SIZE;
    tx = Math.round(tx / texel) * texel;
    tz = Math.round(tz / texel) * texel;
    this.sun.target.position.set(tx, 0, tz);
    this.sun.position.set(
      tx + lighting.sunDir[0] * 42,
      lighting.sunDir[1] * 42,
      tz + lighting.sunDir[2] * 42,
    );
    this.sun.target.updateMatrixWorld();
  }

  // -------------------------------------------------------------------------
  // Dynamic 3D Scene (Pallets, Totes, Rigs, Chargers, Cones, Vehicles)
  // -------------------------------------------------------------------------

  private buildDynamic(
    world: World,
    opts: RenderOptions,
    cabSelfVehicle: Vehicle | null,
    frame: PresentationFrame,
    dtMs: number,
    nowMs: number,
  ): void {
    const rec = this.rec;
    rec.clear();
    rec.alphaMul = 1;
    this.shadows.begin();
    const map = world.map;

    // Order pallets (respecting `hiddenOrders` for Floor Trials & `hiddenTumbleOrderIds` for live tumbles).
    const hiddenTumbles = frame.hiddenTumbleOrderIds;
    const floorPops = frame.floorPalletPops;
    rec.material = 'matte';
    for (const o of world.orders) {
      if (o.state === 'picked' || o.state === 'done') continue;
      if (opts.hiddenOrders?.has(o.id) || hiddenTumbles?.has(o.id)) continue;
      const s = o.slot;
      const elevated = Boolean(opts.rackLiftEnabled && isRackSlot(s));
      const level = (s.level ?? 0) as 0 | 1 | 2;
      const pop = floorPops?.get(o.id);
      const popLift = pop !== undefined && pop < 1 ? (1 - pop) * 3.5 : 0;
      const z0 = (elevated ? isoZ(beamTopM(level)) : 0) + popLift;
      const px = elevated ? s.rx * 0.65 + s.ax * 0.35 : s.ax;
      const py = elevated ? s.ry * 0.65 + s.ay * 0.35 : s.ay;
      const isGuidedTarget =
        elevated &&
        (opts.guide?.order?.id === o.id ||
          (opts.guide?.kind === 'pick' && opts.guide?.x === s.ax && opts.guide?.y === s.ay));
      if (isGuidedTarget) {
        rec.material = 'emissive';
        rec.aaBox(px + 0.08, py + 0.08, 0.84, 0.84, Math.max(0, z0 - 1.5), 2, '#22C55E');
        rec.material = 'matte';
      }
      drawCargoItem(rec.asPainter(), px, py, z0, o, world.siteId);
      if (z0 <= popLift + 0.01) this.shadows.add(px + 0.5, py + 0.5, 0.64, 0.64, 0);
    }

    // Conveyor totes.
    const dockT = frame.smoothT;
    rec.material = 'matte';
    for (const tote of conveyorTotes(map.conveyors, dockT)) {
      rec.alphaMul = tote.alpha;
      drawConveyorItem(rec.asPainter(), tote.x, tote.y, 8.5, tote.index, world.siteId);
    }
    rec.alphaMul = 1;

    // Dock rigs & animated striped industrial roll-up bay doors (west receiving + east shipping).
    const blink = frame.reducedMotion ? true : Math.floor(nowMs / 380) % 2 === 0;
    const smoothDoor = (id: string, target: number): number => {
      if (frame.reducedMotion) {
        this.dockDoorOpenness.set(id, target);
        return target;
      }
      const prev = this.dockDoorOpenness.get(id);
      const next = prev === undefined ? target : damp(prev, target, dtMs, 180);
      this.dockDoorOpenness.set(id, next);
      return next;
    };
    const rigs: Array<{
      dockX: number;
      cy: number;
      dir: 1 | -1;
      kind: 'ship' | 'net' | 'receive';
      fill: number;
      departUntil: number;
      doorPallets: number | null;
    }> = [];
    for (const dk of map.westDocks) {
      const waiting = world.orders.filter(
        (o) => o.slot.rackId === dk.id && o.state !== 'picked' && o.state !== 'done',
      ).length;
      const doorEval = evalDockDoorState({
        t: dockT,
        bayWindow: world.bayWindows?.[dk.id],
        isWestDock: true,
        waitingPallets: waiting,
      });
      const openness = smoothDoor(`W:${dk.id}`, doorEval.openness);
      for (const box of dockDoorParts(0.95, dk.y + 0.5, -1, { ...doorEval, openness })) {
        rec.material = box.material ?? 'satin';
        rec.aaBox(box.x, box.y, box.w, box.d, box.z0, box.h, box.hex);
      }
      rigs.push({
        dockX: 0.95,
        cy: dk.y + 0.5,
        dir: -1,
        kind: 'receive',
        fill: Math.min(1, waiting / 3),
        departUntil: 0,
        doorPallets: waiting > 0 ? waiting : null,
      });
    }
    for (const bay of map.bays) {
      if (bay.id === 'RET') continue;
      const b = world.bays.find((s) => s.id === bay.id);
      const net = bay.isTransferBay || !!b?.isTransferBay;
      const fill = b && b.cap > 0 ? Math.max(0, Math.min(1, b.load / b.cap)) : 0;
      const doorEval = evalDockDoorState({
        t: dockT,
        departUntil: b?.departUntil,
        bayWindow: world.bayWindows?.[bay.id],
        isWestDock: false,
      });
      const openness = smoothDoor(`E:${bay.id}`, doorEval.openness);
      for (const box of dockDoorParts(map.w - 0.95, bay.y + 0.5, 1, { ...doorEval, openness })) {
        rec.material = box.material ?? 'satin';
        rec.aaBox(box.x, box.y, box.w, box.d, box.z0, box.h, box.hex);
      }
      rigs.push({
        dockX: map.w - 0.95,
        cy: bay.y + 0.5,
        dir: 1,
        kind: net ? 'net' : 'ship',
        fill,
        departUntil: b?.departUntil ?? 0,
        doorPallets: null,
      });
    }
    this.heroRigInputs.length = 0;
    this.rigExhaustSources.length = 0;
    for (const r of rigs) {
      const rigFrame = r.dir < 0 ? dockTruckFrame(0, 0) : dockTruckFrame(dockT, r.departUntil);
      if (!rigFrame.visible || rigFrame.alpha <= 0.01) continue;
      // Only attach opaque sculpted hero rig details when fully opaque; fading rigs keep full
      // uniform alpha fade via `rigParts` with zero visual pop.
      const useHeroRig = rigFrame.alpha >= 0.99;
      if (useHeroRig) {
        this.heroRigInputs.push({
          dockX: r.dockX,
          cy: r.cy,
          dx: rigFrame.dx,
          dir: r.dir,
          cabHex: rigLivery(r.kind).cab,
          alpha: rigFrame.alpha,
          headlightsOn: rigFrame.gear !== 0,
        });
      }
      this.rigExhaustSources.push({
        dockX: r.dockX,
        cy: r.cy,
        dx: rigFrame.dx,
        dir: r.dir,
        active: rigFrame.gear !== 0,
      });
      rec.alphaMul = rigFrame.alpha;
      for (const b of rigParts({
        dockX: r.dockX,
        cy: r.cy,
        dx: rigFrame.dx,
        dir: r.dir,
        kind: r.kind,
        fill: r.fill,
        blink,
        gear: rigFrame.gear,
        braking: rigFrame.braking,
        chocked: rigFrame.phase === 'docked',
        doorPallets: rigFrame.phase === 'docked' ? r.doorPallets : null,
      })) {
        // Skip boxy stacks & square roof fairing when sculpted `HeroRigDetails3D` replaces them.
        if (useHeroRig && (b.role === 'stack' || b.role === 'fairing')) continue;
        recordRigBox(rec, b);
      }
      rec.alphaMul = 1;
    }
    this.heroRigs.update(this.heroRigInputs);

    // Chargers.
    rec.material = 'satin';
    for (const c of map.chargers) {
      const busy = world.vehicles.some(
        (v) => isVehicleCharging(v) && Math.hypot(v.px - (c.x + 0.5), v.py - (c.y + 0.5)) < 0.9,
      );
      drawCharger(rec.asPainter(), c.x, c.y, busy);
      this.shadows.add(c.x + 0.5, c.y + 0.88, 0.48, 0.2, 0);
    }

    // Cones.
    rec.material = 'matte';
    for (const k of world.cones) {
      const [x, y] = k.split(',').map(Number);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      drawCone(rec.asPainter(), x, y);
      this.shadows.add(x + 0.5, y + 0.5, 0.5, 0.5, 0);
    }

    // Vehicles (in Iso & Chase ALL vehicles including `me`; in Cab / late Cab morph rivals only).
    const hl = opts.highlightStrategy;
    const palletTweens = frame.palletTweens;
    this.dimmedVids.clear();
    for (const v of world.vehicles) {
      const p = frame.poses.get(v.id);
      if (!p) continue;
      if (cabSelfVehicle && v.id === cabSelfVehicle.id) continue;

      const fp = footprintOf(modelOf(v.type, v.chassis));
      this.shadows.add(p.x + Math.cos(p.a) * fp.ox, p.y + Math.sin(p.a) * fp.ox, fp.len, fp.wid, p.a);

      const dim = Boolean(hl && hl !== stratOf(v));
      if (dim) this.dimmedVids.add(v.id);
      rec.alphaMul = dim ? 0.45 : 1;
      const motion = frame.wheelMotion.get(v.id);
      const lean =
        opts.myVid && v.id === opts.myVid && opts.cargoLean
          ? opts.cargoLean
          : frame.visualSettings.visualFx && !frame.reducedMotion
            ? frame.cargoLean.get(v.id)
            : undefined;
      const tween = palletTweens?.get(v.id);
      const cargoPop = tween?.kind === 'pick' ? tween.t : 1;
      for (const q of vehicleParts(this.presentation.withFork(v), p, nowMs, world.siteId, true, world.t, {
        motion,
        lugs: Boolean(motion),
        lean,
        cargoPop,
      })) {
        // Replace blocky operator, square ROPS cage, and boxy beacon with sculpted `HeroVehicleDetails3D`
        // when opaque; keep translucent parts on dimmed strategy-filtered forklifts so they fade uniformly.
        if (
          !dim &&
          (q.role === 'operator' ||
            q.role === 'guardPost' ||
            q.role === 'guardRoof' ||
            q.role === 'beacon')
        ) {
          continue;
        }
        recordPart(rec, q, p.a);
      }
      rec.alphaMul = 1;
    }
    this.heroVehicles.update(
      world.vehicles,
      frame.poses,
      frame.wheelMotion,
      cabSelfVehicle?.id ?? null,
      nowMs,
      this.dimmedVids.size > 0 ? this.dimmedVids : undefined,
    );

    // Active 160 ms drop-slide pallet tweens (brief eased glide forward on delivery / stow).
    if (palletTweens && palletTweens.size > 0) {
      rec.material = 'matte';
      for (const tw of palletTweens.values()) {
        if (
          tw.kind !== 'drop' ||
          !tw.order ||
          tw.fromX === undefined ||
          tw.fromY === undefined ||
          tw.fromZ === undefined ||
          tw.toX === undefined ||
          tw.toY === undefined ||
          tw.toZ === undefined
        ) {
          continue;
        }
        const gx = tw.fromX + (tw.toX - tw.fromX) * tw.t;
        const gy = tw.fromY + (tw.toY - tw.fromY) * tw.t;
        const gz = tw.fromZ + (tw.toZ - tw.fromZ) * tw.t;
        const fade = tw.t > 0.72 ? Math.max(0.05, (1 - tw.t) / 0.28) : 1;
        rec.alphaMul = fade;
        drawCargoItem(rec.asPainter(), gx - 0.5, gy - 0.5, Math.max(0, gz), tw.order, world.siteId);
        rec.alphaMul = 1;
      }
    }

    // Active 3D tumbling / bouncing dropped pallets on crashes in regular play.
    const tumbles = frame.tumbles;
    if (tumbles && tumbles.length > 0) {
      rec.material = 'matte';
      for (let i = 0; i < tumbles.length; i++) {
        const tb = tumbles[i]!;
        const ca = Math.cos(tb.angle);
        const sa = Math.sin(tb.angle);
        const { prims } = cargoPrims(tb.order, world.siteId);
        const sh = 0.64 * tb.shadowScale;
        this.shadows.add(tb.x, tb.y, sh, sh, tb.angle);
        for (const q of prims) {
          const prevAlpha = rec.alphaMul;
          if (q.alpha !== undefined && q.alpha < 1) rec.alphaMul = prevAlpha * q.alpha;
          const cx = tb.x + ca * q.x - sa * q.y;
          const cy = tb.y + sa * q.x + ca * q.y;
          if (q.kind === 'cyl') {
            rec.cyl(cx, cy, q.w / 2, tb.z + q.z0, q.h, q.hex);
          } else {
            rec.oBox(cx, cy, q.w, q.d, tb.angle, tb.z + q.z0, q.h, q.hex, tb.pitch);
          }
          rec.alphaMul = prevAlpha;
        }
      }
    }

    rec.material = undefined;
    this.shadows.end();

    const buckets = bucketPrimsByFinish(rec.prims);
    this.dynBatches.fill(buckets);
    this.dynGlassBox.fill(buckets.glassBox);
    this.dynGlassCyl.fill(buckets.glassCyl);
    this.dynGlassWheel.fill(buckets.glassWheel);
  }

  private clearMeBatches(): void {
    this.meBatches.clear();
    this.meGlassBox.clear();
    this.meGlassCyl.clear();
    this.meFaintBox.clear();
  }

  private buildMe(
    me: Vehicle,
    p: Pose,
    siteId: string | undefined,
    opts: RenderOptions,
    frame: PresentationFrame,
    nowMs: number,
  ): void {
    const rec = this.meRec;
    rec.clear();
    const motion = frame.wheelMotion.get(me.id);
    const lean =
      opts.cargoLean ??
      (frame.visualSettings.visualFx && !frame.reducedMotion ? frame.cargoLean.get(me.id) : undefined);
    const tween = frame.palletTweens?.get(me.id);
    const cargoPop = tween?.kind === 'pick' ? tween.t : 1;
    const parts = vehicleParts(me, p, nowMs, siteId, true, frame.smoothT, {
      motion,
      lugs: Boolean(motion),
      lean,
      cargoPop,
    });
    const mastTop = Math.max(0, ...parts.filter((q) => q.role === 'mast').map((q) => q.z0 + q.h));
    for (const q of parts) {
      switch (q.role) {
        case 'guardPost':
        case 'guardRoof':
        case 'liftCylinder':
        case 'operator':
          continue;
        case 'mastTie':
          if (q.z0 + q.h < mastTop - 1e-6) continue;
          rec.alphaMul = 1;
          break;
        case 'mast':
        case 'fork':
        case 'forkTip':
        case 'wheel':
        case 'hub':
        case 'lug':
          rec.alphaMul = 1;
          break;
        case 'backrest':
        case 'cargo':
          rec.alphaMul = 0.4;
          break;
        default:
          rec.alphaMul = 0.2;
      }
      recordPart(rec, q, p.a);
    }
    rec.alphaMul = 1;
    rec.material = undefined;

    const buckets = bucketPrimsByFinish(rec.prims, { splitFaint: true });
    this.meBatches.fill(buckets);
    this.meGlassBox.fill(buckets.glassBox);
    this.meGlassCyl.fill([...buckets.glassCyl, ...buckets.glassWheel]);
    this.meFaintBox.fill(buckets.faintBox);
  }

  private buildFloorMarks(
    world: World,
    opts: RenderOptions,
    g: GuideInfo | null,
    frame: PresentationFrame,
    nowMs: number,
  ): void {
    this.rings.begin();
    const hiddenTumbles = frame.hiddenTumbleOrderIds;

    for (const o of world.orders) {
      if (o.state === 'picked' || o.state === 'done') continue;
      if (opts.hiddenOrders?.has(o.id) || hiddenTumbles?.has(o.id)) continue;
      const s = o.slot;
      const claimer = o.claimant ? world.vehicles.find((v) => v.id === o.claimant) : undefined;
      const col = claimer
        ? teamColor(claimer)
        : o.p0
          ? '#F59E0B'
          : o.card
            ? '#7C3AED'
            : o.isTransfer || o.destSite
              ? '#6366F1'
              : '#64748B';
      const p = frame.reducedMotion ? 0.5 : (Math.sin(nowMs / 280 + o.id) + 1) / 2;
      this.rings.add(s.ax + 0.5, s.ay + 0.5, 0.36 + (claimer ? 0 : 0.06 * p), col);
    }

    // GPU-instanced reflective animated spill puddles with interactive forklift wakes.
    this.wakeSources.length = 0;
    for (let i = 0; i < world.vehicles.length; i++) {
      const v = world.vehicles[i]!;
      const p = frame.poses.get(v.id);
      if (!p) continue;
      this.wakeSources.push({ x: p.x, y: p.y, speed: v.speedNow ?? 0 });
    }
    this.puddles.update(
      world.hazards ?? world.spills ?? [],
      world.t,
      world.siteId,
      nowMs,
      frame.reducedMotion,
      this.wakeSources,
    );

    const mp = frame.reducedMotion ? 0.5 : (Math.sin(nowMs / 150) + 1) / 2;
    const smoothT = frame.smoothT;
    for (const m of world.markers) {
      const fade = markerFade(m.until, smoothT);
      if (fade <= 0) continue;
      if (opts.markerFilter && !opts.markerFilter(m)) continue;
      const inc = m.kind === 'incident';
      this.rings.add(
        m.x + 0.5,
        m.y + 0.5,
        0.5 + 0.35 * mp * (inc ? 1 : 0.6),
        inc ? '#DC2626' : '#D97706',
        fade,
      );
    }

    if (opts.selectedVid) {
      const sv = world.vehicles.find((v) => v.id === opts.selectedVid);
      const sp = sv ? frame.poses.get(sv.id) : undefined;
      if (sv && sp) {
        this.rings.add(sp.x, sp.y, 0.64, teamColor(sv), 0.92);
      }
    }

    if (g && g.x != null && g.y != null) {
      const pulse = frame.reducedMotion ? 0.5 : (Math.sin(nowMs / 260) + 1) / 2;
      const col = g.inRange ? '#16A34A' : '#2563EB';
      this.rings.add(g.x + 0.5, g.y + 0.5, g.inRange ? REACH * 0.7 : 0.55 + 0.15 * pulse, col);
      if (g.alt) {
        this.rings.add(g.alt.x + 0.5, g.alt.y + 0.5, 0.6 + 0.1 * pulse, '#B45309', 0.85);
      }
    }

    this.rings.end();
  }

  private guideColor(g: GuideInfo, world: World, me: Vehicle): string {
    const bayAt =
      g.kind === 'drop'
        ? (world.map.bays.find((bb) => bb.tiles.some((t) => t.x === g.x && t.y === g.y))?.id ?? null)
        : null;
    const urgency = guideUrgency(g, world.t, world.orders, me.cargo ?? [], bayAt);
    return g.inRange ? '#16A34A' : arrowColor(g.kind, urgency);
  }

  private placeGuideBeam(
    g: GuideInfo | null,
    world: World,
    me: Vehicle,
    frame: PresentationFrame,
  ): void {
    if (!g || g.x == null || g.y == null) {
      this.guideBeam.visible = false;
      return;
    }
    const p = frame.poses.get(me.id) ?? { x: me.px, y: me.py, a: me.angle };
    if (g.inRange || Math.hypot(g.x + 0.5 - p.x, g.y + 0.5 - p.y) < 2.2) {
      this.guideBeam.visible = false;
      return;
    }
    const h = 3.2;
    this.guideBeam.visible = true;
    this.guideBeam.scale.set(1, h, 1);
    this.guideBeam.position.set((g.x + 0.5) * TILE_M, h / 2, (g.y + 0.5) * TILE_M);
    (this.guideBeam.material as THREE.MeshBasicMaterial).color.set(this.guideColor(g, world, me));
  }

  private placeLiftVisuals(me: Vehicle, p: Pose, target: LiftTarget | null, show: boolean): void {
    const all = [this.laser, this.laserFace, this.slabClean, this.slabPerfect];
    if (!target || !show) {
      for (const m of all) m.visible = false;
      return;
    }
    const face = rackFace(target.slot);
    const win = liftWindowM(target.level, { forkLiftMul: target.forkLiftMul, district: target.district });
    const nwin = rackLiftWindows(target.level, { forkLiftMul: target.forkLiftMul, district: target.district });
    const fork = me.fork ?? 0;
    const grade = liftGradeAt(fork, nwin);
    const col = GRADE_COL[grade];
    const forkM = forkHeightM(fork);
    const yawFace = Math.atan2(face.ny, face.nx);
    const fx = (face.gx + face.nx * 0.02) * TILE_M;
    const fz = (face.gy + face.ny * 0.02) * TILE_M;
    const slab = (m: THREE.Mesh, halfM: number) => {
      m.visible = true;
      m.position.set(fx, win.centerM + 0.155, fz);
      m.rotation.set(0, objectYaw(yawFace), 0);
      m.scale.set(0.02, Math.max(0.01, halfM * 2), 0.9 * TILE_M);
    };
    slab(this.slabClean, win.cleanM);
    slab(this.slabPerfect, win.perfectM);

    const tipGX = p.x + Math.cos(p.a) * FORK_TIP_TILES;
    const tipGY = p.y + Math.sin(p.a) * FORK_TIP_TILES;
    const dist = Math.max(0.05, (face.gx - tipGX) * -face.nx + (face.gy - tipGY) * -face.ny);
    const reach = Math.min(2.2, dist) * TILE_M;
    this.laser.visible = true;
    this.laser.position.set(
      (tipGX + (Math.cos(p.a) * reach) / TILE_M / 2) * TILE_M,
      forkM + 0.155,
      (tipGY + (Math.sin(p.a) * reach) / TILE_M / 2) * TILE_M,
    );
    this.laser.rotation.set(0, objectYaw(p.a), 0);
    this.laser.scale.set(reach, 0.012, 0.012);
    (this.laser.material as THREE.MeshBasicMaterial).color.set(col);

    this.laserFace.visible = true;
    this.laserFace.position.set(
      (face.gx + face.nx * 0.03) * TILE_M,
      forkM + 0.155,
      (face.gy + face.ny * 0.03) * TILE_M,
    );
    this.laserFace.rotation.set(0, objectYaw(yawFace), 0);
    this.laserFace.scale.set(0.015, 0.03, 0.95 * TILE_M);
    (this.laserFace.material as THREE.MeshBasicMaterial).color.set(col);
  }

  private pipRect(): { x: number; y: number; w: number; h: number } {
    const compact = this.VW <= 680;
    const w = Math.round(Math.min(compact ? 0.42 : 0.24, 360 / Math.max(1, this.VW)) * this.VW);
    const x = this.VW - w - 16;
    let contractsBottom: number | null = null;
    if (typeof document !== 'undefined') {
      const contractsEl = document.getElementById('contracts');
      if (contractsEl && !contractsEl.hidden) {
        const rect = contractsEl.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0 && rect.right > x - 8) {
          contractsBottom = rect.bottom;
        }
      }
    }
    return computeForkCamPipRect(this.VW, this.VH, contractsBottom);
  }

  private renderForkCam(me: Vehicle, p: Pose, r: { x: number; y: number; w: number; h: number }): void {
    const gx = p.x + Math.cos(p.a) * 0.5;
    const gy = p.y + Math.sin(p.a) * 0.5;
    this.forkCam.position.set(gx * TILE_M, forkHeightM(me.fork ?? 0) + 0.155, gy * TILE_M);
    this.forkCam.rotation.set(0, -p.a - Math.PI / 2, 0);
    this.forkCam.aspect = r.w / Math.max(1, r.h);
    this.forkCam.updateProjectionMatrix();
    this.forkCam.updateMatrixWorld();

    const yGl = this.VH - r.y - r.h;
    this.gl.setRenderTarget(null);
    this.gl.setViewport(r.x, yGl, r.w, r.h);
    this.gl.setScissor(r.x, yGl, r.w, r.h);
    this.gl.setScissorTest(true);
    this.gl.clear();
    this.gl.render(this.scene, this.forkCam);
    this.gl.setScissorTest(false);
    this.gl.setViewport(0, 0, this.VW, this.VH);
  }

  // -------------------------------------------------------------------------
  // 2D Overlay — Iso Mode (full parity with WarehouseRenderer + Floor Trials)
  // -------------------------------------------------------------------------

  private visibleTile(gx: number, gy: number, margin = 80): boolean {
    const z = this.cam.zoom;
    const [sx, sy] = this.painter.P(gx, gy);
    const m = margin * z + 8;
    return sx > -m && sx < this.VW + m && sy > -m && sy < this.VH + m * 1.5;
  }

  private fillGridRect(x0: number, y0: number, x1: number, y1: number, fill: string): void {
    const pt = this.painter;
    const [sx0, sy0] = pt.P(x0, y0);
    const [sx1, sy1] = pt.P(x1, y0);
    const [sx2, sy2] = pt.P(x1, y1);
    const [sx3, sy3] = pt.P(x0, y1);
    pt.quad(sx0, sy0, sx1, sy1, sx2, sy2, sx3, sy3, fill);
  }

  private drawIsoOverlay(
    world: World,
    opts: UnifiedRenderOptions,
    me: Vehicle | undefined,
    g: GuideInfo | null,
    frame: PresentationFrame,
    nowMs: number,
  ): void {
    const ctx = this.ctx;
    const VW = this.VW;
    const VH = this.VH;
    const viewport = { w: VW, h: VH };
    ctx.clearRect(0, 0, VW, VH);

    // 1. Traffic heat (subtle translucent overlay).
    const map = world.map;
    const W = map.w;
    const H = map.h;
    const heat = world.heat;
    if (opts.layers.traffic && heat && heat.length >= W * H) {
      for (let y = 1; y < H - 1; y++) {
        for (let x = 1; x < W - 1; x++) {
          const h = (heat[y * W + x] || 0) / 14;
          if (h < 0.05 || !this.visibleTile(x + 0.5, y + 0.5, TW)) continue;
          const hot = h > 0.5;
          this.painter.tile(
            x,
            y,
            `rgba(${hot ? 220 : 245},${hot ? 38 : 158},${hot ? 38 : 11},${Math.min(0.42, h * 0.52)})`,
          );
        }
      }
    }

    // 2. Dispatch preview.
    if (opts.dispatchPreview) this.drawDispatchPreview(world, opts.dispatchPreview);

    // 3. Bot routes.
    if (opts.layers.routes) this.drawRoutes(world, opts, frame);

    // 4. Ghost planner path + Daily Shift live ghosts.
    const showGhost = Boolean(me && opts.layers.ghost && opts.ghost && opts.ghost.points.length >= 2);
    if (showGhost) this.drawGhostPath(opts.ghost!);
    if (opts.dailyGhostVisual && typeof opts.dailyGhostElapsedSec === 'number') {
      opts.dailyGhostVisual.drawOnPainter(this.painter, opts.dailyGhostElapsedSec, {
        reducedMotion: frame.reducedMotion,
      });
    }

    // 5. Floor Trials floorFx & worldFx callbacks (all 18 levels: ghost trails, putaway slots,
    //    scripted traffic, tumbling pallets, Lights Out fog, ghost forklifts).
    opts.floorFx?.(this.painter, nowMs);
    opts.worldFx?.(this.painter, nowMs);

    // 6. Cone mode overlay (myCones + hoverTile).
    this.drawConeOverlay(world, opts);

    // 7. Docked east shipping bay fill bars.
    const dockT = frame.smoothT;
    for (const bay of map.bays) {
      if (bay.id === 'RET') continue;
      const b = world.bays.find((s) => s.id === bay.id);
      if (!b || b.cap <= 0) continue;
      const rigFrame = dockTruckFrame(dockT, b.departUntil ?? 0);
      if (rigFrame.phase !== 'docked') continue;
      const fill = Math.max(0, Math.min(1, b.load / b.cap));
      const net = bay.isTransferBay || !!b.isTransferBay;
      const pt = this.projectOverlay(map.w - 0.95 + TRAILER_LEN / 2, bay.y + 0.5, (TRAILER_TOP + 5) * M_PER_PX);
      if (!pt) continue;
      ctx.fillStyle = '#CBD5E1';
      ctx.fillRect(pt[0] - 24, pt[1] - 5, 48, 7);
      ctx.fillStyle = fill > 0.75 ? '#EA580C' : net ? NET_COLOR : '#2563EB';
      ctx.fillRect(pt[0] - 24, pt[1] - 5, 48 * fill, 7);
    }

    // 8. Zone/area/bay labels, incidents, rival labels, vehicle pills, brain badges, charge cues.
    this.drawIsoLabels(world, opts, frame, viewport);

    // 9. P0 stars over active rush pallets.
    drawP0Stars(ctx, {
      orders: world.orders,
      project: this.projectOverlay,
      viewport,
      rackLiftEnabled: opts.rackLiftEnabled,
      hiddenOrders: opts.hiddenOrders,
      radius: 8 * Math.max(0.8, Math.min(1.2, this.cam.zoom)),
      zOffsetM: 2.3,
    });

    // 10. Ghost planner target label.
    if (showGhost) this.drawGhostLabel(opts.ghost!);

    // 11. Guide arrow, beam, pill, cross-dock alt, rack-lift gauge & flash.
    if (me) this.drawIsoGuide(world, me, g, opts, frame, nowMs);

    // 12. Floating callouts & rival speech bubbles.
    if (me) {
      const p = frame.poses.get(me.id) ?? { x: me.px, y: me.py, a: me.angle };
      drawCalloutStack(ctx, {
        callouts: frame.callouts,
        nowMs,
        reducedMotion: frame.reducedMotion,
        project: this.projectOverlay,
        worldPos: { gx: p.x, gy: p.y, zM: 5.0 },
        style: 'text',
      });
    }
    drawSpeechBubbles(ctx, {
      bubbles: frame.bubbles,
      poses: frame.poses,
      project: this.projectOverlay,
      viewport,
      nowMs,
      zM: 4.6,
      theme: 'sepia',
    });
  }

  private drawDispatchPreview(world: World, p: { sourceZone: string; targetBay: string }): void {
    const map = world.map;
    const zones = new Set(dispatchRackZones(p.sourceZone));
    const ctx = this.ctx;
    let sx = 0;
    let sy = 0;
    let n = 0;
    ctx.save();
    for (const r of map.racks) {
      if (!zones.has(r.zone)) continue;
      this.fillGridRect(r.x, r.y, r.x + 1, r.y + 1, 'rgba(13,148,136,0.22)');
      sx += r.x + 0.5;
      sy += r.y + 0.5;
      n++;
    }
    const bay = map.bays.find((b) => b.id === p.targetBay);
    if (bay) for (const t of bay.tiles) this.fillGridRect(t.x, t.y, t.x + 1, t.y + 1, 'rgba(37,99,235,0.26)');
    if (bay && n > 0) {
      const a = this.painter.P(sx / n, sy / n);
      const b = this.painter.P(bay.dropX + 0.5, bay.y + 0.5);
      ctx.setLineDash([6, 6]);
      ctx.lineWidth = Math.max(1.5, 2.5 * this.cam.zoom);
      ctx.lineCap = 'round';
      ctx.strokeStyle = '#0D9488';
      ctx.globalAlpha = 0.85;
      ctx.beginPath();
      ctx.moveTo(a[0], a[1]);
      ctx.lineTo(b[0], b[1]);
      ctx.stroke();
    }
    ctx.restore();
  }

  private drawRoutes(world: World, opts: RenderOptions, frame: PresentationFrame): void {
    const pt = this.painter;
    const ctx = this.ctx;
    const hl = opts.highlightStrategy;
    ctx.save();
    ctx.setLineDash([3, 6]);
    ctx.lineWidth = Math.max(1.5, 2.2 * this.cam.zoom);
    ctx.lineCap = 'round';
    for (const v of world.vehicles) {
      if (v.human || !v.path?.length) continue;
      if (hl && hl !== stratOf(v)) continue;
      const p = frame.poses.get(v.id);
      if (!p) continue;
      const gold = (v.orders ?? []).some((o) => o.p0) || (v.cargo ?? []).some((o) => o.p0);
      ctx.strokeStyle = gold ? '#D97706' : teamColor(v);
      ctx.globalAlpha = opts.selectedVid === v.id ? 0.95 : 0.48;
      ctx.beginPath();
      const a = pt.P(p.x, p.y);
      ctx.moveTo(a[0], a[1]);
      for (const n of v.path) {
        const q = pt.P(n.x + 0.5, n.y + 0.5);
        ctx.lineTo(q[0], q[1]);
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  private drawGhostPath(g: RenderGhost): void {
    const pt = this.painter;
    const ctx = this.ctx;
    const z = this.cam.zoom;
    ctx.save();
    ctx.globalAlpha = 0.55;
    ctx.setLineDash([6 * z + 2, 6 * z + 3]);
    ctx.lineWidth = Math.max(2, 2.6 * z);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#6B5B95';
    ctx.beginPath();
    const a = pt.P(g.points[0]!.x, g.points[0]!.y);
    ctx.moveTo(a[0], a[1]);
    for (let i = 1; i < g.points.length; i++) {
      const q = pt.P(g.points[i]!.x, g.points[i]!.y);
      ctx.lineTo(q[0], q[1]);
    }
    ctx.stroke();
    ctx.setLineDash([]);
    const end = g.points[g.points.length - 1]!;
    pt.poly(pt.circleGrid(end.x, end.y, 0.42), 'rgba(107,91,149,0.14)', '#6B5B95', 2);
    ctx.restore();
  }

  private drawGhostLabel(g: RenderGhost): void {
    if (!g.label) return;
    const end = g.points[g.points.length - 1]!;
    const pos = this.projectOverlay(end.x, end.y, 2.4);
    if (!pos) return;
    const ctx = this.ctx;
    ctx.save();
    ctx.globalAlpha = 0.88;
    ctx.font = '700 13px Inter, system-ui, sans-serif';
    const w = ctx.measureText(g.label).width + 14;
    ctx.fillStyle = '#6B5B95';
    ctx.beginPath();
    ctx.roundRect(pos[0] - w / 2, pos[1] - 11, w, 22, 8);
    ctx.fill();
    ctx.fillStyle = '#FFFFFF';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(g.label, pos[0], pos[1] + 0.5);
    ctx.restore();
  }

  private drawConeOverlay(world: World, opts: RenderOptions): void {
    if (!opts.coneMode) return;
    const pt = this.painter;
    const ctx = this.ctx;
    ctx.save();
    for (const k of opts.myCones ?? []) {
      const [x, y] = k.split(',').map(Number);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      pt.poly(pt.circleGrid(x + 0.5, y + 0.5, 0.46), 'rgba(13,148,136,0.18)', '#0D9488', 2.5);
    }
    const h = this.hoverTile;
    if (h && h.x >= 0 && h.y >= 0 && h.x < world.map.w && h.y < world.map.h) {
      const removing = world.cones.has(`${h.x},${h.y}`);
      const bad = !removing && coneTileError(world, h.x, h.y) !== null;
      const col = bad ? '#DC2626' : removing ? '#64748B' : '#0D9488';
      this.fillGridRect(h.x, h.y, h.x + 1, h.y + 1, bad ? 'rgba(220,38,38,0.22)' : 'rgba(13,148,136,0.18)');
      if (!removing) {
        ctx.globalAlpha = 0.65;
        pt.aaBox(h.x + 0.25, h.y + 0.25, 0.5, 0.5, 0, 2, '#334155');
        pt.aaBox(h.x + 0.36, h.y + 0.36, 0.28, 0.28, 2, 9, bad ? '#DC2626' : '#F97316');
        ctx.globalAlpha = 1;
      }
      pt.poly(pt.circleGrid(h.x + 0.5, h.y + 0.5, 0.5), null, col, 2);
    }
    ctx.restore();
  }

  private drawIsoLabels(
    world: World,
    opts: RenderOptions,
    frame: PresentationFrame,
    viewport: { w: number; h: number },
  ): void {
    const pt = this.painter;
    const ctx = this.ctx;
    const map = world.map;
    const vis = getSiteVisuals(world.siteId);
    const z = this.cam.zoom;
    const labels = opts.layers.labels;

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    if (labels) {
      if (z > 0.45) {
        ctx.font = '800 13px Inter, sans-serif';
        for (const zn of map.zones) {
          const pos = this.projectOverlay(zn.x + 1, zn.y + 3, 6.2);
          if (!pos) continue;
          ctx.lineWidth = 3;
          ctx.strokeStyle = 'rgba(255,255,255,0.85)';
          ctx.strokeText(zn.id, pos[0], pos[1] - 4);
          ctx.fillStyle = vis.kout[zn.kind];
          ctx.fillText(zn.id, pos[0], pos[1] - 4);
        }
      }
      for (const a of map.areas) {
        const pos = this.projectOverlay(a.x + a.w / 2, a.y + 0.2, a.kind === 'office' ? 7.6 : 0.3);
        if (pos) pt.pill(a.name, pos[0], pos[1], vis.kout[a.kind]);
      }
      for (const b of map.bays) {
        const pos = this.projectOverlay(b.dropX + 0.5, b.y + 0.5, 0.2);
        if (!pos) continue;
        if (b.id === 'RET') {
          pt.pill('RET · QA', pos[0], pos[1] + 1, '#D97706');
          continue;
        }
        const net = b.isTransferBay;
        pt.pill(net ? `${b.id} → NET` : b.id, pos[0] - 26 * Math.min(1, z + 0.3), pos[1] + 1, net ? NET_COLOR : '#1D4ED8');
      }
    }

    for (const m of opts.minimalChrome ? [] : world.markers) {
      const fade = markerFade(m.until, frame.smoothT);
      if (m.kind !== 'incident' || fade <= 0) continue;
      const pos = this.projectOverlay(m.x + 0.5, m.y + 0.5, 2.8);
      if (!pos) continue;
      ctx.save();
      ctx.globalAlpha = fade;
      pt.pill('Incident', pos[0], pos[1], '#DC2626');
      ctx.restore();
    }

    if (labels && z > 1.1 && !opts.minimalChrome) {
      drawRivalLabels(ctx, {
        vehicles: world.vehicles,
        poses: frame.poses,
        project: this.projectOverlay,
        viewport,
        includeSelf: true,
        zM: 3.6,
        showChargeOutline: true,
      });
    }

    for (const v of world.vehicles) {
      const p = frame.poses.get(v.id);
      if (!p) continue;
      const carryP0 = (v.cargo ?? []).some((o: Order) => o.p0);
      const named = !opts.minimalChrome && (v.human || opts.selectedVid === v.id || carryP0);
      const pos = this.projectOverlay(p.x, p.y, 4.1);
      if (!pos) continue;
      if (named) pt.pill(carryP0 ? `★ ${v.id}` : v.id, pos[0], pos[1], carryP0 ? '#D97706' : teamColor(v));
      const ov = opts.overlays.get(v.id);
      const err = ov?.brainError || v.brainError;
      const by = named ? pos[1] - 24 : pos[1];
      if (err) pt.pill('! BRAIN ERR', pos[0], by, '#BE123C');
      else if (ov?.brainThinking && labels) pt.pill('⋯ AI', pos[0], by, '#4F46E5');

      const cue = computeChargeVisualCue(v, this.nowMs, frame.reducedMotion);
      if (cue.active) {
        const cPos = this.projectOverlay(p.x, p.y, (named ? 5.2 : 4.2) + cue.zOffset * M_PER_PX);
        if (cPos) {
          ctx.save();
          ctx.globalAlpha = cue.alpha;
          ctx.font = '800 11.5px Inter, system-ui, sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.lineWidth = 3.5;
          ctx.strokeStyle = 'rgba(255,255,255,0.95)';
          ctx.fillStyle = '#15803D';
          ctx.strokeText(cue.label, cPos[0], cPos[1]);
          ctx.fillText(cue.label, cPos[0], cPos[1]);
          ctx.restore();
        }
      }
    }
  }

  private drawIsoGuide(
    world: World,
    me: Vehicle,
    g: GuideInfo | null,
    opts: RenderOptions,
    frame: PresentationFrame,
    nowMs: number,
  ): void {
    const p = frame.poses.get(me.id) ?? { x: me.px, y: me.py, a: me.angle };
    if (opts.rackLiftEnabled && opts.rackLift) {
      drawRackLiftFlash(this.ctx, {
        rackLift: opts.rackLift,
        nowMs,
        reducedMotion: frame.reducedMotion,
        project: this.projectOverlay,
        worldPos: { gx: p.x, gy: p.y, zM: 3.8 },
      });
    }
    if (!g || g.x == null || g.y == null) {
      if (opts.rackLiftEnabled && opts.rackLift?.isActive()) {
        this.drawIsoRackLiftGauge(p, me, opts.rackLift.targetLevel, opts.rackLift);
      }
      return;
    }

    const pt = this.painter;
    const ctx = this.ctx;
    const z = this.cam.zoom;
    const bayAt =
      g.kind === 'drop'
        ? (world.map.bays.find((bb) => bb.tiles.some((t) => t.x === g.x && t.y === g.y))?.id ?? null)
        : null;
    const urgency = guideUrgency(g, world.t, world.orders, me.cargo ?? [], bayAt);
    const kindCol = arrowColor(g.kind, urgency);
    const col = g.inRange ? '#16A34A' : kindCol;
    const cx = g.x + 0.5;
    const cy = g.y + 0.5;

    if (!g.inRange) this.drawOverheadArrow(p, cx, cy, kindCol);

    // Subtle vertical beacon gradient + dashed floor line to target.
    const base = this.projectOverlay(cx, cy, 0);
    const top = this.projectOverlay(cx, cy, 4.6);
    ctx.save();
    if (base && top) {
      const grd = ctx.createLinearGradient(0, base[1], 0, top[1]);
      grd.addColorStop(0, `${col}AA`);
      grd.addColorStop(1, `${col}00`);
      ctx.fillStyle = grd;
      ctx.fillRect(base[0] - 5 * z, top[1], 10 * z, base[1] - top[1]);
    }
    ctx.setLineDash([2, 7]);
    ctx.lineWidth = 3;
    ctx.lineCap = 'round';
    ctx.strokeStyle = col;
    ctx.globalAlpha = 0.7;
    const a = pt.P(p.x, p.y);
    const b = pt.P(cx, cy);
    ctx.beginPath();
    ctx.moveTo(a[0], a[1]);
    ctx.lineTo(b[0], b[1]);
    ctx.stroke();
    ctx.restore();

    let label = '';
    let liftLevel: 0 | 1 | 2 | null = null;
    if (g.kind === 'pick') {
      const fullOrder =
        world.orders.find(
          (o) => (g.order?.id != null && o.id === g.order.id) || (o.slot.ax === g.x && o.slot.ay === g.y),
        ) ?? null;
      const id = g.order?.id ?? fullOrder?.id;
      const what = id != null ? `#${id}` : '';
      label = g.inRange ? `E · Pick up ${what}`.trim() : id != null ? `Pick #${id}` : 'Pick';
      if (opts.minimalChrome) {
        const bay = fullOrder?.bay;
        label = g.inRange ? 'E · Lift pallet' : bay ? `Pallet → ${bay}` : 'Pallet';
      }
      if (opts.rackLiftEnabled && fullOrder && requiresRackLift(fullOrder, 'pick')) {
        liftLevel = (fullOrder.slot.level ?? 0) as 0 | 1 | 2;
        const tierLabel = RACK_LEVEL_LABELS[liftLevel] ?? 'L1 Low';
        label = g.inRange ? `Tap E · Pick up ${what} · Hold for bonus · ${tierLabel}` : `${label} · ${tierLabel}`;
      }
    } else if (g.kind === 'drop' && g.stow) {
      const carried = (me.cargo ?? []) as Array<Order & { rack?: string }>;
      const stowOrder =
        carried.find(
          (o) => (g.order?.id != null && o.id === g.order.id) || (o.putaway && o.putaway.ax === g.x && o.putaway.ay === g.y),
        ) ??
        carried[0] ??
        null;
      const rack = g.order?.putaway?.rackId ?? stowOrder?.putaway?.rackId ?? carried.find((o) => o.rack)?.rack;
      label = g.inRange ? `E · Stow at ${rack ?? 'rack'}` : `Stow ${rack ?? 'rack'}`;
      if (opts.rackLiftEnabled && stowOrder && requiresRackLift(stowOrder, 'stow')) {
        liftLevel = (stowOrder.putaway?.level ?? 0) as 0 | 1 | 2;
        const tierLabel = RACK_LEVEL_LABELS[liftLevel] ?? 'L1 Low';
        label = g.inRange ? `Tap E · Stow ${rack ?? 'rack'} · Hold for bonus · ${tierLabel}` : `${label} · ${tierLabel}`;
      }
    } else if (g.kind === 'drop') {
      const bay = g.order?.bay ?? world.map.bays.find((bb) => bb.tiles.some((t) => t.x === g.x && t.y === g.y))?.id;
      label = g.inRange ? (bay ? `E · Drop at Bay ${bay}` : 'E · Drop') : bay ? `Bay ${bay}` : 'Bay';
    } else if (g.kind === 'charge') {
      label = g.inRange ? 'E · Charge' : 'Charger';
    } else if (g.inRange) {
      label = 'Press E';
    }

    if (label && top) {
      pt.pill(
        label,
        Math.max(70, Math.min(this.VW - 70, top[0])),
        Math.max(100, Math.min(this.VH - 120, top[1] - 12)),
        col,
      );
    }

    if (opts.rackLiftEnabled && (opts.rackLift?.isActive() || (g.inRange && liftLevel !== null))) {
      const gaugeLevel = opts.rackLift?.isActive() ? opts.rackLift.targetLevel : (liftLevel ?? 0);
      this.drawIsoRackLiftGauge(p, me, gaugeLevel, opts.rackLift ?? null);
    }

    if (g.alt) {
      const XD = '#B45309';
      const altPos = this.projectOverlay(g.alt.x + 0.5, g.alt.y + 0.5, 3.0);
      if (altPos && altPos[0] > 40 && altPos[0] < this.VW - 40 && altPos[1] > 70 && altPos[1] < this.VH - 40) {
        pt.pill(`⇄ Cross-dock ${g.alt.bay} +${XDOCK_BONUS} · ${g.alt.left}s`, altPos[0], altPos[1], XD);
      }
    }
  }

  private drawOverheadArrow(p: Pose, tx: number, ty: number, col: string): void {
    const pt = this.painter;
    const ctx = this.ctx;
    const z = Math.max(0.8, Math.min(1.6, this.cam.zoom));
    const [ax, ay] = pt.P(p.x, p.y, 0);
    const [bx, by] = pt.P(tx, ty, 0);
    const dx = bx - ax;
    const dy = by - ay;
    if (Math.hypot(dx, dy) < 4) return;
    const ang = Math.atan2(dy, dx);
    const head = this.projectOverlay(p.x, p.y, 4.1);
    if (!head) return;
    const bob = this.presentation.reducedMotion ? 0 : 3 * Math.sin(this.nowMs / 220);
    const s = 13 * z;
    const liftPx = 16 + 14 * z;
    ctx.save();
    ctx.translate(head[0], head[1] - liftPx + bob);
    ctx.rotate(ang);
    ctx.beginPath();
    ctx.moveTo(s * 1.2, 0);
    ctx.lineTo(-s * 0.7, -s * 0.85);
    ctx.lineTo(-s * 0.25, 0);
    ctx.lineTo(-s * 0.7, s * 0.85);
    ctx.closePath();
    ctx.lineJoin = 'round';
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(255,255,255,0.95)';
    ctx.stroke();
    ctx.fillStyle = col;
    ctx.fill();
    ctx.restore();
  }

  /** World-space Vertical Mast Height Slider Gauge anchored beside the player forklift (Iso mode). */
  private drawIsoRackLiftGauge(
    p: Pose,
    me: Vehicle,
    targetLevel: 0 | 1 | 2,
    rackLift: RackLiftController | null,
  ): void {
    const anchor = this.projectOverlay(p.x, p.y, 2.6);
    if (!anchor) return;
    const ctx = this.ctx;
    const vw = this.VW || 1024;
    const vh = this.VH || 768;
    const active = Boolean(rackLift?.isActive());
    const layout = computeRackLiftGaugeLayout(vw, vh, anchor[0], anchor[1], active);
    const { isCompact, cardX, cardY, cardW, cardH, trackX, trackY, trackW, trackH, cursorH, labelFontPx } = layout;

    const win = rackLift?.isActive() ? rackLift.windows(targetLevel) : rackLiftWindows(targetLevel);
    const targetFork = win.targetFork;
    const fork = Math.max(0, Math.min(1, me.fork ?? 0));
    const evalNow = evaluateRackLift(
      fork,
      targetLevel,
      rackLift?.isActive() ? { forkLiftMul: rackLift.forkLiftMul, district: rackLift.district } : undefined,
    );

    ctx.save();
    if (active) {
      ctx.strokeStyle = evalNow.grade === 'perfect' ? 'rgba(16, 185, 129, 0.55)' : 'rgba(245, 158, 11, 0.50)';
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.roundRect(cardX - 2, cardY - 2, cardW + 4, cardH + 4, 10);
      ctx.stroke();
    }

    ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
    ctx.shadowBlur = 10;
    ctx.shadowOffsetY = 3;
    ctx.fillStyle = 'rgba(15, 20, 28, 0.94)';
    ctx.strokeStyle = active ? (evalNow.grade === 'perfect' ? '#34d399' : '#fbbf24') : '#64748b';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(cardX, cardY, cardW, cardH, 8);
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;
    ctx.stroke();

    ctx.font = `700 ${isCompact ? 10 : 9.5}px "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.fillStyle = active ? '#6ee7b7' : '#e2e8f0';
    ctx.fillText(`LIFT L${targetLevel + 1}`, cardX + cardW * 0.5, cardY + 11);

    ctx.fillStyle = 'rgba(9, 13, 20, 0.96)';
    ctx.strokeStyle = '#475569';
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.roundRect(trackX, trackY, trackW, trackH, 4);
    ctx.fill();
    ctx.stroke();

    const cleanTop = Math.max(0, 1 - Math.min(1, targetFork + win.cleanWindow)) * trackH;
    const cleanBot = Math.min(1, 1 - Math.max(0, targetFork - win.cleanWindow)) * trackH;
    const cleanY = trackY + cleanTop;
    const cleanH = Math.max(4, cleanBot - cleanTop);
    ctx.fillStyle = 'rgba(245, 158, 11, 0.42)';
    ctx.fillRect(trackX + 1.5, cleanY, trackW - 3, cleanH);

    const sweetTop = Math.max(0, 1 - Math.min(1, targetFork + win.perfectWindow)) * trackH;
    const sweetBot = Math.min(1, 1 - Math.max(0, targetFork - win.perfectWindow)) * trackH;
    const sweetY = trackY + sweetTop;
    const sweetH = Math.max(6, sweetBot - sweetTop);
    ctx.fillStyle = 'rgba(16, 185, 129, 0.88)';
    ctx.strokeStyle = '#6ee7b7';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(trackX + 1.5, sweetY, trackW - 3, sweetH, 2.5);
    ctx.fill();
    ctx.stroke();

    const targetY = trackY + (1 - targetFork) * trackH;
    ctx.strokeStyle = '#ecfdf5';
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.moveTo(trackX + 3, targetY);
    ctx.lineTo(trackX + trackW - 3, targetY);
    ctx.stroke();

    ctx.font = `700 ${labelFontPx}px "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    const tiers: Array<[0 | 1 | 2, string]> = [
      [2, 'L3'],
      [1, 'L2'],
      [0, 'L1'],
    ];
    const labelX = trackX + trackW + (isCompact ? 7 : 6);
    for (const [lvl, tag] of tiers) {
      const ty = trackY + (1 - RACK_LEVEL_FORK_TARGETS[lvl]) * trackH;
      ctx.fillStyle = lvl === targetLevel ? '#6ee7b7' : '#94a3b8';
      ctx.fillText(tag, labelX + 1, ty);
    }

    const cursorY = trackY + (1 - fork) * trackH;
    const cursorBorder = GRADE_COL[evalNow.grade];
    ctx.fillStyle = '#f8fafc';
    ctx.strokeStyle = cursorBorder;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(trackX - 4, cursorY - cursorH * 0.5, trackW + 8, cursorH, 2.5);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  // -------------------------------------------------------------------------
  // 2D Overlay — Cab Mode & Morph Mode
  // -------------------------------------------------------------------------

  private drawMorphOverlay(
    world: World,
    opts: RenderOptions,
    me: Vehicle | null,
    frame: PresentationFrame,
    nowMs: number,
  ): void {
    const ctx = this.ctx;
    const viewport = { w: this.VW, h: this.VH };
    ctx.clearRect(0, 0, this.VW, this.VH);

    drawP0Stars(ctx, {
      orders: world.orders,
      project: this.projectOverlay,
      viewport,
      rackLiftEnabled: opts.rackLiftEnabled,
      hiddenOrders: opts.hiddenOrders,
      radius: 8,
      zOffsetM: 2.1,
    });
    if (me) {
      drawCalloutStack(ctx, {
        callouts: frame.callouts,
        nowMs,
        reducedMotion: frame.reducedMotion,
        anchor: [this.VW / 2, this.VH * 0.52],
        style: 'pill',
      });
    }
    drawSpeechBubbles(ctx, {
      bubbles: frame.bubbles,
      poses: frame.poses,
      project: this.projectOverlay,
      viewport,
      nowMs,
      zM: 4.2,
      theme: 'card',
    });
  }

  private drawCabOverlay(
    world: World,
    opts: UnifiedRenderOptions,
    me: Vehicle,
    g: GuideInfo | null,
    target: LiftTarget | null,
    showLift: boolean,
    pip: { x: number; y: number; w: number; h: number } | null,
    frame: PresentationFrame,
    nowMs: number,
  ): void {
    const ctx = this.ctx;
    const VW = this.VW;
    const VH = this.VH;
    const viewport = { w: VW, h: VH };
    ctx.clearRect(0, 0, VW, VH);

    if (opts.dailyGhostVisual && typeof opts.dailyGhostElapsedSec === 'number') {
      opts.dailyGhostVisual.drawOnOverlay(ctx, this.projectOverlay, opts.dailyGhostElapsedSec, {
        viewport,
      });
    }

    if (g && g.x != null && g.y != null) {
      const col = this.guideColor(g, world, me);
      const label = this.cabGuideLabel(world, me, g, target, opts);
      const s = this.projectOverlay(g.x + 0.5, g.y + 0.5, 3.4);
      const onScreen = s && s[0] > 40 && s[0] < VW - 40 && s[1] > 70 && s[1] < VH - 40;
      if (onScreen && s) {
        if (label) drawPill(ctx, label, s[0], s[1], col);
      } else {
        const myP = frame.poses.get(me.id) ?? { x: me.px, y: me.py, a: me.angle };
        drawEdgeChevron(ctx, {
          myPose: myP,
          targetX: g.x + 0.5,
          targetY: g.y + 0.5,
          color: col,
          label,
          viewport,
          yawOffset: -this.lookYaw,
        });
      }
    }

    if (opts.layers.labels) {
      drawRivalLabels(ctx, {
        vehicles: world.vehicles,
        poses: frame.poses,
        project: this.projectOverlay,
        viewport,
        myVid: me.id,
        maxDistTiles: 14,
        zM: 5.6,
        includeSelf: false,
        showChargeOutline: false,
      });
    }

    drawP0Stars(ctx, {
      orders: world.orders,
      project: this.projectOverlay,
      viewport,
      rackLiftEnabled: opts.rackLiftEnabled,
      hiddenOrders: opts.hiddenOrders,
      radius: 8,
      zOffsetM: 2.1,
    });

    if (showLift && target) {
      if (pip) drawPipFrame(ctx, { rect: pip, target, fork: me.fork ?? 0 });
      drawDockedLiftGauge(ctx, {
        target,
        fork: me.fork ?? 0,
        active: Boolean(target.active),
        viewport,
      });
    }

    drawRackLiftFlash(ctx, {
      rackLift: opts.rackLift,
      nowMs,
      reducedMotion: frame.reducedMotion,
      anchor: [VW / 2, VH * 0.3],
    });

    drawCalloutStack(ctx, {
      callouts: frame.callouts,
      nowMs,
      reducedMotion: frame.reducedMotion,
      anchor: [VW / 2, VH * 0.58],
      style: 'pill',
    });

    drawSpeechBubbles(ctx, {
      bubbles: frame.bubbles,
      poses: frame.poses,
      project: this.projectOverlay,
      viewport,
      nowMs,
      zM: 4.2,
      theme: 'card',
    });
  }

  private cabGuideLabel(
    world: World,
    me: Vehicle,
    g: GuideInfo,
    target: LiftTarget | null,
    opts: RenderOptions,
  ): string {
    const tier = target ? ` · ${RACK_LEVEL_LABELS[target.level]}` : '';
    if (g.kind === 'pick') {
      const id = g.order?.id;
      const what = id != null ? `#${id}` : '';
      if (target && g.inRange && opts.rackLiftEnabled) {
        return `Tap E · Pick up ${what} · Hold for bonus${tier}`;
      }
      return (g.inRange ? `E · Pick up ${what}` : id != null ? `Pick #${id}` : 'Pick').trim() + (target ? tier : '');
    }
    if (g.kind === 'drop' && g.stow) {
      const rack = g.order?.putaway?.rackId ?? me.cargo?.[0]?.putaway?.rackId ?? 'rack';
      if (target && g.inRange && opts.rackLiftEnabled) {
        return `Tap E · Stow ${rack} · Hold for bonus${tier}`;
      }
      return (g.inRange ? `E · Stow at ${rack}` : `Stow ${rack}`) + (target ? tier : '');
    }
    if (g.kind === 'drop') {
      const bay = g.order?.bay ?? world.map.bays.find((bb) => bb.tiles.some((t) => t.x === g.x && t.y === g.y))?.id;
      return g.inRange ? (bay ? `E · Drop at Bay ${bay}` : 'E · Drop') : bay ? `Bay ${bay}` : 'Bay';
    }
    if (g.kind === 'charge') return g.inRange ? 'E · Charge' : 'Charger';
    return g.inRange ? 'Press E' : '';
  }
}
