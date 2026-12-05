/**
 * Cab View: first-person WebGL renderer (three.js), lazy-loaded from main.ts only when the
 * player switches the camera into the cab, so iso-only players never download it.
 *
 * Visual parity: every 3D shape comes from the same scenery builders the iso renderer uses
 * (`drawRack`, `drawStruct`, `drawCargoItem`, `drawConveyorItem`, `rigParts`, `vehicleParts`)
 * through a recording painter, with the same site palettes. Heights convert iso-px → metres via
 * `liftGeometry`, the shared fork/rack geometry contract.
 */
import * as THREE from 'three';
import {
  guide as simGuide,
  isRackSlot,
  RACK_LEVEL_LABELS,
  rackLiftWindows,
  type Vehicle,
  type World,
} from '@warehouse/sim';
import type { GuideInfo, RenderOptions } from '../renderer.js';
import { arrowColor, guideUrgency, type Callout, type RivalBubble } from '../render/fx.js';
import { paintWarehouseFloor } from '../render/floorCanvas.js';
import { forkHeightM, isoZ, ISO_PX_PER_M, liftWindowM, beamTopM, TILE_M } from '../render/liftGeometry.js';
import { markerFade, type Pose } from '../render/motion.js';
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
import { PresentationState } from '../render/presentationState.js';
import { conveyorTotes, drawCargoItem, drawCharger, drawCone, drawConveyorItem, drawRack, drawStruct, getSiteVisuals, teamColor } from '../render/scenery.js';
import { dockParts, dockTruckFrame, rigParts, type RigBox } from '../render/trucks.js';
import type { PresentationFrame, ProjectFn } from '../render/types.js';
import { footprintOf, modelOf, vehicleParts, type Part } from '../render/vehicles.js';
import { watchDevicePixelRatio, watchElementSize } from '../render/dpr.js';
import { PrimRecorder, parseColor, roleToMaterial, type Prim } from './boxSink.js';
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
} from './cabMath.js';
import { resolveLiftTarget, type LiftTarget } from './liftTarget.js';

const M_PER_PX = 1 / ISO_PX_PER_M;
const FLOOR_PX_PER_TILE = 32;
const GRADE_COL = { perfect: '#34d399', clean: '#fbbf24', scrape: '#f87171' } as const;
/** Half-size (m) of the square the sun's shadow map covers around the view (a 32 m window). */
const SHADOW_HALF_M = 16;
/** Direction toward the sun (normalised in use): high and from the north-west, like the iso light. */
const SUN_DIR = new THREE.Vector3(-0.6, 1, -0.35).normalize();

/**
 * Phong material with two cheap, instancing-aware shading terms patched into the stock shader:
 * - edge ink: darkens texels within a few cm of a box edge (measured in metres via the instance
 *   scale, so a 6 m rack upright and a 3 cm fork tip get the same line weight), echoing the iso
 *   painter's outlined faces;
 * - floor AO: darkens the first ~35 cm above the floor so parts sit on the ground instead of
 *   floating.
 * Cylinders / wheels skip the edge term (their unit-cube coordinates aren't box edges).
 */
function shadedMaterial(o: { edges: boolean; transparent?: boolean; opacity?: number }): THREE.MeshPhongMaterial {
  // Phong keeps Lambert's diffuse term (so site palettes match the iso view exactly) and adds a
  // faint specular sheen that reads the shape of rounded metal / plastic parts.
  const mat = new THREE.MeshPhongMaterial({
    color: 0xffffff,
    specular: o.transparent ? 0x000000 : 0x1c1c1c, // no sheen on see-through parts (it reads as a pane)
    shininess: 28,
    transparent: Boolean(o.transparent),
    opacity: o.opacity ?? 1,
    depthWrite: !o.transparent,
  });
  mat.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader
      .replace(
        '#include <common>',
        '#include <common>\nvarying vec3 vBoxLocal;\nvarying vec3 vBoxScale;\nvarying float vWorldY;',
      )
      .replace(
        '#include <begin_vertex>',
        [
          '#include <begin_vertex>',
          'vBoxLocal = position;',
          '#ifdef USE_INSTANCING',
          'vBoxScale = vec3(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz), length(instanceMatrix[2].xyz));',
          'vWorldY = (modelMatrix * instanceMatrix * vec4(position, 1.0)).y;',
          '#else',
          'vBoxScale = vec3(1.0);',
          'vWorldY = (modelMatrix * vec4(position, 1.0)).y;',
          '#endif',
        ].join('\n'),
      );
    sh.fragmentShader = sh.fragmentShader
      .replace(
        '#include <common>',
        '#include <common>\nvarying vec3 vBoxLocal;\nvarying vec3 vBoxScale;\nvarying float vWorldY;',
      )
      .replace(
        '#include <color_fragment>',
        [
          '#include <color_fragment>',
          o.edges
            ? [
                'vec3 dEdge = (0.5 - abs(vBoxLocal)) * vBoxScale;',
                'float eMn = min(dEdge.x, min(dEdge.y, dEdge.z));',
                'float eMx = max(dEdge.x, max(dEdge.y, dEdge.z));',
                'float eMid = dEdge.x + dEdge.y + dEdge.z - eMn - eMx;',
                'float eInk = smoothstep(0.008, 0.03, eMid);',
                'diffuseColor.rgb *= mix(0.7, 1.0, eInk);',
                // See-through parts read as outlines: edges are at least 35 % opaque, faces stay faint.
                // (narrow 0.4–1.2 cm band: the own-truck hood sits right under the eye).
                o.transparent
                  ? 'diffuseColor.a = mix(max(diffuseColor.a, 0.35), diffuseColor.a, smoothstep(0.004, 0.012, eMid));'
                  : '',
              ].join('\n')
            : '',
          'diffuseColor.rgb *= mix(0.68, 1.0, smoothstep(0.0, 0.35, vWorldY));',
        ].join('\n'),
      );
  };
  return mat;
}

/** Soft rounded-rectangle alpha texture for blob shadows (white, alpha-feathered edges). */
function softShadowTexture(): THREE.Texture {
  const N = 64;
  const cv = document.createElement('canvas');
  cv.width = N;
  cv.height = N;
  const g = cv.getContext('2d');
  if (g) {
    // Shadow-only fill: draw the shape far off-canvas and let its blurred shadow land in frame.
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

/** Instanced, oriented soft blob shadows lying on the floor (vehicles, floor pallets, chargers, cones). */
class ShadowBatch {
  readonly mesh: THREE.InstancedMesh;
  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly p = new THREE.Vector3();
  private readonly s = new THREE.Vector3();
  private readonly up = new THREE.Vector3(0, 1, 0);
  private n = 0;

  constructor(scene: THREE.Scene, cap = 1024) {
    const geo = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({
      color: 0x0f172a,
      map: softShadowTexture(),
      transparent: true,
      opacity: 0.5,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    this.mesh = new THREE.InstancedMesh(geo, mat, cap);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.count = 0;
    scene.add(this.mesh);
  }

  begin(): void {
    this.n = 0;
  }

  /** Footprint centre (grid), size (tiles) and heading; the texture's feather adds ~60 % margin. */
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
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    const mat = this.mesh.material as THREE.MeshBasicMaterial;
    mat.map?.dispose();
    mat.dispose();
    this.mesh.dispose();
  }
}

/** Record one vehicle part into a prim recorder (wheels as true-scale axle cylinders). */
function recordPart(rec: PrimRecorder, q: Part, a: number): void {
  const prevMat = rec.material;
  rec.material = roleToMaterial(q.role);
  const ya = a + (q.yaw ?? 0);
  if (q.shape === 'wheel' && q.axleM !== undefined) rec.axleWheel(q.cx, q.cy, q.len, q.wid, ya, q.axleM, q.hex);
  else if (q.shape === 'cyl') rec.cyl(q.cx, q.cy, q.len / 2, q.z0, q.h, q.hex);
  else rec.oBox(q.cx, q.cy, q.len, q.wid, ya, q.z0, q.h, q.hex, q.pitch ?? 0);
  rec.material = prevMat;
}

/** Record one dock-rig box (tyres / rims as true-scale wheels; rigs always drive along x). */
function recordRigBox(rec: PrimRecorder, b: RigBox): void {
  const prevMat = rec.material;
  rec.material = b.wheel ? (b.wheel.role === 'tyre' ? 'matte' : 'metal') : 'satin';
  if (b.wheel) rec.axleWheel(b.x + b.w / 2, b.y + b.d / 2, b.w, b.d, 0, b.wheel.axleM, b.hex);
  else rec.aaBox(b.x, b.y, b.w, b.d, b.z0, b.h, b.hex);
  rec.material = prevMat;
}

/** Instanced batch of unit boxes or cylinders with per-instance colour. */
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
  private readonly qp = new THREE.Quaternion();

  constructor(
    private readonly scene: THREE.Scene,
    private readonly geo: THREE.BufferGeometry,
    private readonly mat: THREE.Material,
    cap: number,
    private readonly layer = 0,
  ) {
    this.cap = cap;
    this.mesh = this.make(cap);
  }

  /** Cast / receive real (shadow-map) shadows; kept across capacity regrowth. */
  shadows = false;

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
    mesh.frustumCulled = false;
    mesh.layers.set(this.layer);
    // Allocate the colour attribute up front.
    mesh.setColorAt(0, this.c.set(1, 1, 1));
    this.scene.add(mesh);
    return mesh;
  }

  fill(prims: readonly Prim[]): void {
    if (prims.length > this.cap) {
      this.scene.remove(this.mesh);
      this.mesh.dispose();
      this.cap = Math.ceil(prims.length * 1.5);
      this.mesh = this.make(this.cap);
    }
    for (let i = 0; i < prims.length; i++) {
      const pr = prims[i];
      const hM = pr.h * M_PER_PX;
      this.p.set(pr.cx * TILE_M, pr.z0 * M_PER_PX + hM / 2, pr.cy * TILE_M);
      this.q.setFromAxisAngle(this.up, objectYaw(pr.a));
      // Nose-down pitch tips the box's +X (forward) end toward the floor: rotate about local +Z.
      if (pr.pitch) this.q.multiply(this.qp.setFromAxisAngle(this.side, -pr.pitch));
      this.s.set(pr.sx * TILE_M, hM, pr.sz * TILE_M);
      this.m.compose(this.p, this.q, this.s);
      this.mesh.setMatrixAt(i, this.m);
      this.mesh.setColorAt(i, this.c.setRGB(pr.r, pr.g, pr.b, THREE.SRGBColorSpace));
    }
    this.mesh.count = prims.length;
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
  }

  dispose(): void {
    this.scene.remove(this.mesh);
    this.mesh.dispose();
  }
}

/** Flat floor decals (rings / discs) with per-instance colour and opacity. */
class FlatBatch {
  mesh: THREE.InstancedMesh;
  private readonly m = new THREE.Matrix4();
  private readonly c = new THREE.Color();
  private readonly alpha: THREE.InstancedBufferAttribute;
  private n = 0;

  constructor(scene: THREE.Scene, geo: THREE.BufferGeometry, opacity: number, cap = 512) {
    const mat = new THREE.MeshBasicMaterial({
      transparent: true,
      opacity,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
      side: THREE.DoubleSide,
    });
    // Per-instance opacity multiplier (so expiring markers can fade instead of vanishing).
    this.alpha = new THREE.InstancedBufferAttribute(new Float32Array(cap).fill(1), 1);
    this.alpha.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('instanceAlpha', this.alpha);
    mat.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float instanceAlpha;\nvarying float vInstanceAlpha;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvInstanceAlpha = instanceAlpha;');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying float vInstanceAlpha;')
        .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.a *= vInstanceAlpha;');
    };
    this.mesh = new THREE.InstancedMesh(geo, mat, cap);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.setColorAt(0, this.c.set(1, 1, 1));
    this.mesh.count = 0;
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
    this.m.makeRotationX(-Math.PI / 2).premultiply(new THREE.Matrix4().makeScale(s, 1, s));
    this.m.setPosition(gx * TILE_M, 0.012, gy * TILE_M);
    this.mesh.setMatrixAt(this.n, this.m);
    this.mesh.setColorAt(this.n, this.c.setRGB(r, g, b, THREE.SRGBColorSpace));
    this.n++;
  }

  end(): void {
    this.mesh.count = this.n;
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
    this.alpha.needsUpdate = true;
  }
}

export interface CabRendererInit {
  /** Element the cab canvases are stacked into (the iso canvas's parent, `#stage`). */
  container: HTMLElement;
  /** Optional shared client presentation state; a private instance is created when omitted. */
  presentation?: PresentationState;
}

export class CabRenderer {
  private readonly gl: THREE.WebGLRenderer;
  private readonly glCanvas: HTMLCanvasElement;
  private readonly overlay: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly scene = new THREE.Scene();
  private readonly camera: THREE.PerspectiveCamera;
  private readonly forkCam: THREE.PerspectiveCamera;
  private readonly presentation: PresentationState;
  private readonly ownsPresentation: boolean;
  private readonly projectOverlay: ProjectFn = (gx, gy, zM) => this.worldToScreen(gx, gy, zM);
  private readonly rec = new PrimRecorder();
  private readonly meRec = new PrimRecorder();
  private readonly cleanup: Array<() => void> = [];

  private readonly boxGeo = new THREE.BoxGeometry(1, 1, 1);
  private readonly cylGeo = new THREE.CylinderGeometry(0.5, 0.5, 1, 14);
  /** Unit wheel: cylinder turned so its axle runs along local Z (across the heading). */
  private readonly wheelGeo = new THREE.CylinderGeometry(0.5, 0.5, 1, 22).rotateX(Math.PI / 2);
  private readonly opaqueMat = shadedMaterial({ edges: true });
  private readonly roundMat = shadedMaterial({ edges: false });
  private readonly glassMat = shadedMaterial({ edges: true, transparent: true, opacity: 0.4 });
  private readonly glassRoundMat = shadedMaterial({ edges: false, transparent: true, opacity: 0.4 });
  /** Near-invisible faces with outlined edges for my own chassis (the hood must not hide the forks). */
  private readonly faintMat = shadedMaterial({ edges: true, transparent: true, opacity: 0.025 });
  private readonly sun = new THREE.DirectionalLight(0xffffff, 1.1);
  private shadowCatcher: THREE.Mesh | null = null;

  private staticBox: Batch;
  private staticCyl: Batch;
  private dynBox: Batch;
  private dynCyl: Batch;
  private dynGlass: Batch;
  private dynWheel: Batch;
  private dynGlassCyl: Batch;
  private dynGlassWheel: Batch;
  private meGlassCyl: Batch;
  private meBox: Batch;
  private meCyl: Batch;
  private meWheel: Batch;
  private readonly shadows: ShadowBatch;
  private meGlass: Batch;
  private meFaint: Batch;
  private readonly rings: FlatBatch;
  private readonly discs: FlatBatch;

  private floor: THREE.Mesh | null = null;
  private readonly ground: THREE.Mesh;
  private readonly guideBeam: THREE.Mesh;
  private readonly laser: THREE.Mesh;
  private readonly laserFace: THREE.Mesh;
  private readonly slabClean: THREE.Mesh;
  private readonly slabPerfect: THREE.Mesh;

  private mapKey = '';
  private VW = 0;
  private VH = 0;
  private dpr = 1;
  private pitch = REST_PITCH;
  private lastMs = 0;
  private visible = false;
  /** Free-look offsets (rad) from dragging the cab view; spring back to 0 on release. */
  private lookYaw = 0;
  private lookPitch = 0;
  private looking: { id: number; x: number; y: number } | null = null;

  constructor(o: CabRendererInit) {
    this.glCanvas = document.createElement('canvas');
    this.glCanvas.className = 'cab-canvas';
    this.glCanvas.setAttribute('aria-label', 'Cab view: first-person forklift camera.');
    this.overlay = document.createElement('canvas');
    this.overlay.className = 'cab-overlay';
    this.overlay.setAttribute('aria-hidden', 'true');
    o.container.appendChild(this.glCanvas);
    o.container.appendChild(this.overlay);
    const ctx = this.overlay.getContext('2d');
    if (!ctx) throw new Error('Cab view: Canvas2D overlay context unavailable');
    this.ctx = ctx;
    this.ownsPresentation = !o.presentation;
    this.presentation = o.presentation ?? new PresentationState();

    // Throws a real error (caught by main.ts → falls back to iso with a notice) without WebGL.
    this.gl = new THREE.WebGLRenderer({ canvas: this.glCanvas, antialias: true, powerPreference: 'high-performance' });
    this.gl.outputColorSpace = THREE.SRGBColorSpace;
    this.gl.autoClear = false;

    this.camera = new THREE.PerspectiveCamera(CAB_FOV, 1, 0.05, 140);
    this.camera.rotation.order = 'YXZ';
    this.camera.layers.enable(1);
    this.forkCam = new THREE.PerspectiveCamera(55, 4 / 3, 0.05, 30);
    this.forkCam.rotation.order = 'YXZ';

    // Soft, near-flat lighting so faces read like the iso painter's top/left/right shading.
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x8a94a6, 2.1));
    // The sun casts real shadows from a shadow map that follows the camera (see placeSun()).
    this.gl.shadowMap.enabled = true;
    this.gl.shadowMap.type = THREE.PCFSoftShadowMap;
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    const sc = this.sun.shadow.camera;
    sc.left = -SHADOW_HALF_M;
    sc.right = SHADOW_HALF_M;
    sc.top = SHADOW_HALF_M;
    sc.bottom = -SHADOW_HALF_M;
    sc.near = 1;
    sc.far = 80;
    this.sun.shadow.bias = -0.0006;
    this.sun.shadow.normalBias = 0.02;
    this.scene.add(this.sun);
    this.scene.add(this.sun.target);

    this.staticBox = new Batch(this.scene, this.boxGeo, this.opaqueMat, 4096);
    this.staticCyl = new Batch(this.scene, this.cylGeo, this.roundMat, 1024);
    this.dynBox = new Batch(this.scene, this.boxGeo, this.opaqueMat, 2048);
    this.dynCyl = new Batch(this.scene, this.cylGeo, this.roundMat, 512);
    this.dynGlass = new Batch(this.scene, this.boxGeo, this.glassMat, 256);
    this.dynWheel = new Batch(this.scene, this.wheelGeo, this.roundMat, 512);
    this.dynGlassCyl = new Batch(this.scene, this.cylGeo, this.glassRoundMat, 64);
    this.dynGlassWheel = new Batch(this.scene, this.wheelGeo, this.glassRoundMat, 64);
    this.meGlassCyl = new Batch(this.scene, this.cylGeo, this.glassRoundMat, 32, 1);
    this.meBox = new Batch(this.scene, this.boxGeo, this.opaqueMat, 128, 1);
    this.meCyl = new Batch(this.scene, this.cylGeo, this.roundMat, 32, 1);
    this.meWheel = new Batch(this.scene, this.wheelGeo, this.roundMat, 16, 1);
    this.shadows = new ShadowBatch(this.scene);
    for (const b of [this.staticBox, this.staticCyl, this.dynBox, this.dynCyl, this.dynWheel]) b.setShadows(true);
    this.meGlass = new Batch(this.scene, this.boxGeo, this.glassMat, 64, 1);
    this.meFaint = new Batch(this.scene, this.boxGeo, this.faintMat, 64, 1);
    this.rings = new FlatBatch(this.scene, new THREE.RingGeometry(0.82, 1, 40), 0.9);
    this.discs = new FlatBatch(this.scene, new THREE.CircleGeometry(1, 32), 0.55);

    this.ground = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ color: 0xcbd5e1 }));
    this.ground.rotation.x = -Math.PI / 2;
    this.ground.position.y = -0.02;
    this.scene.add(this.ground);

    const beamMat = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.22, depthWrite: false });
    this.guideBeam = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.16, 1, 16, 1, true), beamMat);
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
      this.scene.add(m);
    }

    this.attachFreeLook();
    this.cleanup.push(watchElementSize(o.container, () => this.resize()));
    if (typeof window !== 'undefined') this.cleanup.push(watchDevicePixelRatio(window, () => this.resize()));
    this.resize();
    this.setVisible(false);
  }

  /** Shared (or private) presentation state backing this renderer. */
  getPresentation(): PresentationState {
    return this.presentation;
  }

  /** Drag (mouse / one finger) on the cab view to look around; releases spring back to the mast. */
  private attachFreeLook(): void {
    const c = this.glCanvas;
    const down = (e: PointerEvent) => {
      if (this.looking || (e.pointerType === 'mouse' && e.button !== 0)) return;
      this.looking = { id: e.pointerId, x: e.clientX, y: e.clientY };
      c.setPointerCapture?.(e.pointerId);
      c.style.cursor = 'grabbing';
    };
    const move = (e: PointerEvent) => {
      if (!this.looking || e.pointerId !== this.looking.id) return;
      const k = (Math.PI / 180) * (CAB_FOV / Math.max(1, this.VH)) * 1.2;
      this.lookYaw = Math.max(-1.9, Math.min(1.9, this.lookYaw - (e.clientX - this.looking.x) * k));
      this.lookPitch = Math.max(-0.7, Math.min(0.7, this.lookPitch - (e.clientY - this.looking.y) * k));
      this.looking.x = e.clientX;
      this.looking.y = e.clientY;
    };
    const up = (e: PointerEvent) => {
      if (!this.looking || e.pointerId !== this.looking.id) return;
      this.looking = null;
      c.style.cursor = '';
    };
    c.addEventListener('pointerdown', down);
    c.addEventListener('pointermove', move);
    c.addEventListener('pointerup', up);
    c.addEventListener('pointercancel', up);
    this.cleanup.push(() => {
      c.removeEventListener('pointerdown', down);
      c.removeEventListener('pointermove', move);
      c.removeEventListener('pointerup', up);
      c.removeEventListener('pointercancel', up);
    });
  }

  setVisible(on: boolean): void {
    this.visible = on;
    this.glCanvas.style.display = on ? 'block' : 'none';
    this.overlay.style.display = on ? 'block' : 'none';
    if (on) this.resize();
  }

  isVisible(): boolean {
    return this.visible;
  }

  /** Force a static-scene rebuild (map version changed). */
  onMapRebuilt(): void {
    this.mapKey = '';
  }

  pushCallout(c: Callout, nowMs: number): void {
    this.presentation.pushCallout(c, nowMs);
  }

  pushBubble(b: RivalBubble, nowMs: number): void {
    this.presentation.pushBubble(b, nowMs);
  }

  resize(): void {
    const parent = this.glCanvas.parentElement;
    const w = Math.max(1, parent?.clientWidth || window.innerWidth || 1);
    const h = Math.max(1, parent?.clientHeight || window.innerHeight || 1);
    this.VW = w;
    this.VH = h;
    // Cap DPR: the 3D pass is fill-rate bound on phones / Retina laptops.
    this.dpr = Math.min(1.5, window.devicePixelRatio || 1);
    this.gl.setPixelRatio(this.dpr);
    this.gl.setSize(w, h, false);
    this.glCanvas.style.width = `${w}px`;
    this.glCanvas.style.height = `${h}px`;
    const odpr = Math.min(2, window.devicePixelRatio || 1);
    this.overlay.width = Math.round(w * odpr);
    this.overlay.height = Math.round(h * odpr);
    this.overlay.style.width = `${w}px`;
    this.overlay.style.height = `${h}px`;
    this.ctx.setTransform(odpr, 0, 0, odpr, 0, 0);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  destroy(): void {
    for (const fn of this.cleanup.splice(0)) fn();
    if (this.ownsPresentation) this.presentation.destroy();
    for (const b of [this.staticBox, this.staticCyl, this.dynBox, this.dynCyl, this.dynGlass, this.dynWheel, this.dynGlassCyl, this.dynGlassWheel, this.meBox, this.meCyl, this.meWheel, this.meGlass, this.meGlassCyl, this.meFaint]) b.dispose();
    this.shadows.dispose();
    this.floor?.geometry.dispose();
    this.gl.dispose();
    this.glCanvas.remove();
    this.overlay.remove();
  }

  // -------------------------------------------------------------------------------------------
  // Static scene
  // -------------------------------------------------------------------------------------------

  private rebuildStatic(world: World): void {
    const map = world.map;
    const vis = getSiteVisuals(world.siteId);
    this.scene.background = new THREE.Color(vis.bg);
    this.scene.fog = new THREE.Fog(new THREE.Color(vis.bg), 28, 95);
    (this.ground.material as THREE.MeshBasicMaterial).color.set(vis.bg);
    this.ground.scale.set(map.w * TILE_M * 6, map.h * TILE_M * 6, 1);
    this.ground.position.set((map.w * TILE_M) / 2, -0.02, (map.h * TILE_M) / 2);

    const rec = this.rec;
    rec.clear();
    for (const r of map.racks) drawRack(rec.asPainter(), r, world.siteId);
    for (const st of map.structs) drawStruct(rec.asPainter(), st);
    for (const c of map.conveyors) {
      rec.aaBox(c.x + 0.1, c.y, 0.8, 1, 0, 7, vis.conveyorBed);
      rec.aaBox(c.x + 0.2, c.y, 0.6, 1, 7, 1.5, vis.conveyorRail);
    }
    for (const dk of map.westDocks) for (const b of dockParts(0.95, dk.y + 0.5, -1)) rec.aaBox(b.x, b.y, b.w, b.d, b.z0, b.h, b.hex);
    for (const bay of map.bays) {
      if (bay.id === 'RET') continue;
      for (const b of dockParts(map.w - 0.95, bay.y + 0.5, 1)) rec.aaBox(b.x, b.y, b.w, b.d, b.z0, b.h, b.hex);
    }
    this.staticBox.fill(rec.prims.filter((p) => p.kind === 'box'));
    this.staticCyl.fill(rec.prims.filter((p) => p.kind === 'cyl'));

    if (this.floor) {
      this.scene.remove(this.floor);
      this.floor.geometry.dispose();
      const mat = this.floor.material as THREE.MeshBasicMaterial;
      mat.map?.dispose();
      mat.dispose();
    }
    const { colorCanvas } = paintWarehouseFloor(map, world.siteId, { pxPerTile: FLOOR_PX_PER_TILE });
    const tex = new THREE.CanvasTexture(colorCanvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = this.gl.capabilities.getMaxAnisotropy();
    this.floor = new THREE.Mesh(
      new THREE.PlaneGeometry(map.w * TILE_M, map.h * TILE_M),
      new THREE.MeshBasicMaterial({ map: tex }),
    );
    this.floor.rotation.x = -Math.PI / 2;
    this.floor.position.set((map.w * TILE_M) / 2, 0, (map.h * TILE_M) / 2);
    this.scene.add(this.floor);
    // The floor is an unlit texture, so a transparent shadow-catcher just above it shows the sun's
    // shadows without changing the painted floor colours.
    if (this.shadowCatcher) {
      this.scene.remove(this.shadowCatcher);
      this.shadowCatcher.geometry.dispose();
    } else {
      this.cleanup.push(() => (this.shadowCatcher?.material as THREE.Material | undefined)?.dispose());
    }
    this.shadowCatcher = new THREE.Mesh(
      new THREE.PlaneGeometry(map.w * TILE_M, map.h * TILE_M),
      (this.shadowCatcher?.material as THREE.ShadowMaterial | undefined) ?? new THREE.ShadowMaterial({ opacity: 0.22 }),
    );
    this.shadowCatcher.rotation.x = -Math.PI / 2;
    this.shadowCatcher.position.set((map.w * TILE_M) / 2, 0.004, (map.h * TILE_M) / 2);
    this.shadowCatcher.receiveShadow = true;
    this.scene.add(this.shadowCatcher);
  }

  // -------------------------------------------------------------------------------------------
  // Per frame
  // -------------------------------------------------------------------------------------------

  render(world: World, opts: RenderOptions, nowMs: number): void {
    if (!this.visible) return;
    const dtMs = this.lastMs > 0 ? Math.max(1, Math.min(100, nowMs - this.lastMs)) : 16.67;
    this.lastMs = nowMs;
    const map = world.map;
    const key = `${world.siteId}:${map.w}x${map.h}:${map.racks.length}:${map.structs.length}`;
    if (key !== this.mapKey) {
      this.mapKey = key;
      this.rebuildStatic(world);
    }

    // Shared presentation step: same smoothing, forks, wheels, and cargo lean as the iso view.
    const frame = this.presentation.step(world, opts, nowMs);
    const poses = frame.poses;
    const reducedMotion = frame.reducedMotion;
    const meRaw = opts.myVid ? world.vehicles.find((v) => v.id === opts.myVid) : undefined;
    // Eased fork height for the cab camera, mast and fork-cam (the server steps it at 10 Hz).
    const me = meRaw ? this.presentation.withFork(meRaw) : undefined;
    if (!me) {
      // Cab view only makes sense while driving; main.ts switches back to iso, draw nothing.
      this.gl.clear();
      this.ctx.clearRect(0, 0, this.VW, this.VH);
      return;
    }
    const myPose = poses.get(me.id)!;
    const g: GuideInfo | null =
      opts.guide !== undefined ? opts.guide : (simGuide(world, me) as GuideInfo | null);
    const liftOn = Boolean(opts.rackLiftEnabled);
    const target = liftOn ? resolveLiftTarget(world, me, g, opts.rackLift) : null;
    const showLift = Boolean(target && (target.active || g?.inRange));

    this.buildDynamic(world, opts, me, frame, nowMs);
    this.buildMe(me, myPose, world.siteId, frame, nowMs);
    this.buildFloorMarks(world, g, frame, nowMs);
    this.placeGuideBeam(g, world, me, frame);
    this.placeLiftVisuals(me, myPose, target, showLift);

    // Camera.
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
      // Spring the free-look back to straight down the mast.
      this.lookYaw = reducedMotion ? 0 : damp(this.lookYaw, 0, dtMs, 260);
      this.lookPitch = reducedMotion ? 0 : damp(this.lookPitch, 0, dtMs, 260);
    }
    this.camera.position.set(eye.x, eye.y, eye.z);
    this.camera.rotation.set(
      Math.max(-1.2, Math.min(1.2, this.pitch + this.lookPitch)),
      eye.yaw + this.lookYaw,
      0,
    );
    this.camera.updateMatrixWorld();

    this.placeSun(eye.x, eye.z, eye.yaw);
    this.gl.setViewport(0, 0, this.VW, this.VH);
    this.gl.setScissorTest(false);
    this.gl.clear();
    this.gl.render(this.scene, this.camera);

    const pip = showLift && target && !reducedMotion ? this.pipRect() : null;
    if (pip && target) this.renderForkCam(me, myPose, pip);

    this.drawOverlay(world, opts, me, g, target, showLift, pip, frame, nowMs);
  }

  private buildDynamic(
    world: World,
    opts: RenderOptions,
    me: Vehicle,
    frame: PresentationFrame,
    nowMs: number,
  ): void {
    const rec = this.rec;
    rec.clear();
    rec.alphaMul = 1;
    this.shadows.begin();
    const map = world.map;
    // Order pallets: on their shelf level when Lift Mode is on (always in the cab), else at the aisle.
    for (const o of world.orders) {
      if (o.state === 'picked' || o.state === 'done') continue;
      const s = o.slot;
      const elevated = Boolean(opts.rackLiftEnabled && isRackSlot(s));
      const level = (s.level ?? 0) as 0 | 1 | 2;
      const z0 = elevated ? isoZ(beamTopM(level)) : 0;
      const px = elevated ? s.rx * 0.65 + s.ax * 0.35 : s.ax;
      const py = elevated ? s.ry * 0.65 + s.ay * 0.35 : s.ay;
      drawCargoItem(rec.asPainter(), px, py, z0, o, world.siteId);
      if (z0 === 0) this.shadows.add(px + 0.5, py + 0.5, 0.64, 0.64, 0);
    }
    // Conveyor totes.
    const dockT = frame.smoothT;
    for (const tote of conveyorTotes(map.conveyors, dockT)) {
      rec.alphaMul = tote.alpha;
      drawConveyorItem(rec.asPainter(), tote.x, tote.y, 8.5, tote.index, world.siteId);
    }
    rec.alphaMul = 1;
    // Dock rigs (west receiving + east shipping).
    const blink = frame.reducedMotion ? true : Math.floor(nowMs / 380) % 2 === 0;
    const rigs: Array<{ dockX: number; cy: number; dir: 1 | -1; kind: 'ship' | 'net' | 'receive'; fill: number; departUntil: number; doorPallets: number | null }> = [];
    const parkedT = 0;
    for (const dk of map.westDocks) {
      const waiting = world.orders.filter((o) => o.slot.rackId === dk.id && o.state !== 'picked' && o.state !== 'done').length;
      rigs.push({ dockX: 0.95, cy: dk.y + 0.5, dir: -1, kind: 'receive', fill: Math.min(1, waiting / 3), departUntil: parkedT, doorPallets: waiting > 0 ? waiting : null });
    }
    for (const bay of map.bays) {
      if (bay.id === 'RET') continue;
      const b = world.bays.find((s) => s.id === bay.id);
      const net = bay.isTransferBay || !!b?.isTransferBay;
      const fill = b && b.cap > 0 ? Math.max(0, Math.min(1, b.load / b.cap)) : 0;
      rigs.push({ dockX: map.w - 0.95, cy: bay.y + 0.5, dir: 1, kind: net ? 'net' : 'ship', fill, departUntil: b?.departUntil ?? 0, doorPallets: null });
    }
    for (const r of rigs) {
      const rigFrame = r.dir < 0 ? dockTruckFrame(0, 0) : dockTruckFrame(dockT, r.departUntil);
      if (!rigFrame.visible || rigFrame.alpha <= 0.01) continue;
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
        recordRigBox(rec, b);
      }
      rec.alphaMul = 1;
    }
    // Chargers.
    for (const c of map.chargers) {
      const busy = world.vehicles.some(
        (v) => (v.state === 'charging' || v.humanCharging) && Math.hypot(v.px - (c.x + 0.5), v.py - (c.y + 0.5)) < 0.9,
      );
      drawCharger(rec.asPainter(), c.x, c.y, busy);
      this.shadows.add(c.x + 0.5, c.y + 0.88, 0.48, 0.2, 0);
    }
    // Cones.
    for (const k of world.cones) {
      const [x, y] = k.split(',').map(Number);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      drawCone(rec.asPainter(), x, y);
      this.shadows.add(x + 0.5, y + 0.5, 0.5, 0.5, 0);
    }
    // Rival vehicles: soft footprint shadows + full models.
    for (const v of world.vehicles) {
      const p = frame.poses.get(v.id);
      if (!p) continue;
      // No blob under my own truck: from the seat it reads as a grey pane over the floor.
      if (v.id === me.id) continue;
      const fp = footprintOf(modelOf(v.type));
      this.shadows.add(p.x + Math.cos(p.a) * fp.ox, p.y + Math.sin(p.a) * fp.ox, fp.len, fp.wid, p.a);
      const motion = frame.wheelMotion.get(v.id);
      const lean = frame.cargoLean.get(v.id);
      for (const q of vehicleParts(this.presentation.withFork(v), p, nowMs, world.siteId, true, 0, {
        motion,
        lugs: Boolean(motion),
        lean,
      })) {
        recordPart(rec, q, p.a);
      }
    }
    this.shadows.end();
    const opaque = rec.prims.filter((p) => p.alpha >= 0.99);
    this.dynBox.fill(opaque.filter((p) => p.kind === 'box'));
    this.dynCyl.fill(opaque.filter((p) => p.kind === 'cyl'));
    this.dynWheel.fill(opaque.filter((p) => p.kind === 'wheel'));
    const glass = rec.prims.filter((p) => p.alpha < 0.99);
    this.dynGlass.fill(glass.filter((p) => p.kind === 'box'));
    this.dynGlassCyl.fill(glass.filter((p) => p.kind === 'cyl'));
    this.dynGlassWheel.fill(glass.filter((p) => p.kind === 'wheel'));
  }

  /**
   * Centre the sun's shadow window a little ahead of the eye (where the player is looking) and
   * snap it to shadow-map texels, so shadows don't shimmer as the camera moves.
   */
  private placeSun(ex: number, ez: number, yaw: number): void {
    // Camera looks along -Z rotated by yaw (three.js); push the window ~10 m ahead.
    const ahead = 10;
    let tx = ex - Math.sin(yaw) * ahead;
    let tz = ez - Math.cos(yaw) * ahead;
    const texel = (SHADOW_HALF_M * 2) / this.sun.shadow.mapSize.x;
    tx = Math.round(tx / texel) * texel;
    tz = Math.round(tz / texel) * texel;
    this.sun.target.position.set(tx, 0, tz);
    this.sun.position.set(tx + SUN_DIR.x * 40, SUN_DIR.y * 40, tz + SUN_DIR.z * 40);
    this.sun.target.updateMatrixWorld();
  }

  /**
   * My own truck, seen from the seat. Same parts as the iso model, re-styled by `role`:
   * - mast rails / tie bars, forks + high-vis tips, wheels and hubs: solid (they are what you aim
   *   with, and the tyres ground the view at the bottom of the frame);
   * - mast tie bars only on the topmost stage, so the collapsed outer stage doesn't bar the view
   *   once the inner stage telescopes up;
   * - carriage backrest and carried cargo: see-through (40 %), so the load never hides the rack;
   * - chassis / body / counterweight etc.: ghosted (20 %), so the hood never hides the forks;
   * - overhead-guard posts / roof and the centre lift cylinder: dropped (at eye distance they
   *   filled half the screen).
   */
  private buildMe(
    me: Vehicle,
    p: Pose,
    siteId: string | undefined,
    frame: PresentationFrame,
    nowMs: number,
  ): void {
    const rec = this.meRec;
    rec.clear();
    const motion = frame.wheelMotion.get(me.id);
    const lean = frame.cargoLean.get(me.id);
    const parts = vehicleParts(me, p, nowMs, siteId, true, 0, {
      motion,
      lugs: Boolean(motion),
      lean,
    });
    const mastTop = Math.max(0, ...parts.filter((q) => q.role === 'mast').map((q) => q.z0 + q.h));
    for (const q of parts) {
      switch (q.role) {
        case 'guardPost':
        case 'guardRoof':
        case 'liftCylinder':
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
    const opaque = rec.prims.filter((x) => x.alpha >= 0.99);
    this.meBox.fill(opaque.filter((x) => x.kind === 'box'));
    this.meCyl.fill(opaque.filter((x) => x.kind === 'cyl'));
    this.meWheel.fill(opaque.filter((x) => x.kind === 'wheel'));
    const glass = rec.prims.filter((x) => x.alpha < 0.99 && x.alpha >= 0.3);
    this.meGlass.fill(glass.filter((x) => x.kind === 'box'));
    this.meGlassCyl.fill(glass.filter((x) => x.kind !== 'box'));
    this.meFaint.fill(rec.prims.filter((x) => x.alpha < 0.3));
  }

  private buildFloorMarks(
    world: World,
    g: GuideInfo | null,
    frame: PresentationFrame,
    nowMs: number,
  ): void {
    this.rings.begin();
    this.discs.begin();
    for (const o of world.orders) {
      if (o.state === 'picked' || o.state === 'done') continue;
      const s = o.slot;
      const claimer = o.claimant ? world.vehicles.find((v) => v.id === o.claimant) : undefined;
      const col = claimer ? teamColor(claimer) : o.p0 ? '#F59E0B' : o.card ? '#7C3AED' : o.isTransfer || o.destSite ? '#6366F1' : '#64748B';
      this.rings.add(s.ax + 0.5, s.ay + 0.5, 0.38, col);
    }
    for (const h of world.hazards ?? world.spills ?? []) {
      const left = Math.max(0, Math.min(1, (h.until - world.t) / 30));
      this.discs.add(h.x + 0.5, h.y + 0.5, 0.42 + 0.08 * left, '#FACC15');
    }
    // Same pulse periods as the iso renderer (~0.94 s / ~1.6 s); these used to cycle every 150 /
    // 260 ms, a 4-7 Hz strobe in Cab View.
    const mp = frame.reducedMotion ? 0.5 : (Math.sin(nowMs / 150) + 1) / 2;
    const smoothT = frame.smoothT;
    for (const m of world.markers) {
      const fade = markerFade(m.until, smoothT); // fade out over the last half game-minute
      if (fade <= 0) continue;
      const inc = m.kind === 'incident';
      this.rings.add(m.x + 0.5, m.y + 0.5, 0.5 + 0.35 * mp * (inc ? 1 : 0.6), inc ? '#DC2626' : '#D97706', fade);
    }
    if (g && g.x != null && g.y != null) {
      const pulse = frame.reducedMotion ? 0.5 : (Math.sin(nowMs / 260) + 1) / 2;
      this.rings.add(g.x + 0.5, g.y + 0.5, g.inRange ? 0.75 : 0.55 + 0.15 * pulse, g.inRange ? '#16A34A' : '#2563EB');
    }
    this.rings.end();
    this.discs.end();
  }

  private guideColor(g: GuideInfo, world: World, me: Vehicle): string {
    const bayAt =
      g.kind === 'drop' ? (world.map.bays.find((bb) => bb.tiles.some((t) => t.x === g.x && t.y === g.y))?.id ?? null) : null;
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
    // Up close the beam would wrap the camera in a coloured haze: only show it from a distance.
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
    // Slabs hug the rack face, 2 cm into the aisle: exactly the server's tolerance, in metres.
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
    // Fork laser: from the fork tips straight ahead, plus a bright line where it meets the face.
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
    this.laserFace.position.set((face.gx + face.nx * 0.03) * TILE_M, forkM + 0.155, (face.gy + face.ny * 0.03) * TILE_M);
    this.laserFace.rotation.set(0, objectYaw(yawFace), 0);
    this.laserFace.scale.set(0.015, 0.03, 0.95 * TILE_M);
    (this.laserFace.material as THREE.MeshBasicMaterial).color.set(col);
  }

  private pipRect(): { x: number; y: number; w: number; h: number } {
    const compact = this.VW <= 680;
    const w = Math.round(Math.min(compact ? 0.42 : 0.24, 360 / this.VW) * this.VW);
    const h = Math.round((w * 3) / 4);
    // Top-right, clear of the objective bar; on phones keep above the touch controls.
    return { x: this.VW - w - 16, y: compact ? 96 : 104, w, h };
  }

  /** Picture-in-picture fork camera mounted on the carriage, looking straight at the shelf. */
  private renderForkCam(me: Vehicle, p: Pose, r: { x: number; y: number; w: number; h: number }): void {
    const gx = p.x + Math.cos(p.a) * 0.5;
    const gy = p.y + Math.sin(p.a) * 0.5;
    this.forkCam.position.set(gx * TILE_M, forkHeightM(me.fork ?? 0) + 0.155, gy * TILE_M);
    this.forkCam.rotation.set(0, -p.a - Math.PI / 2, 0);
    this.forkCam.aspect = r.w / r.h;
    this.forkCam.updateProjectionMatrix();
    this.forkCam.updateMatrixWorld();
    const yGl = this.VH - r.y - r.h;
    this.gl.setViewport(r.x, yGl, r.w, r.h);
    this.gl.setScissor(r.x, yGl, r.w, r.h);
    this.gl.setScissorTest(true);
    this.gl.clear();
    this.gl.render(this.scene, this.forkCam);
    this.gl.setScissorTest(false);
    this.gl.setViewport(0, 0, this.VW, this.VH);
  }

  // -------------------------------------------------------------------------------------------
  // 2D overlay (labels, gauge, fork-cam frame, flashes, callouts, bubbles)
  // -------------------------------------------------------------------------------------------

  private readonly v3 = new THREE.Vector3();

  /** Grid (gx, gy) at height zM metres → overlay CSS px; `null` when behind the camera. */
  worldToScreen(gx: number, gy: number, zM: number): [number, number] | null {
    this.v3.set(gx * TILE_M, zM, gy * TILE_M).project(this.camera);
    if (this.v3.z > 1 || this.v3.z < -1) return null;
    return [((this.v3.x + 1) / 2) * this.VW, ((1 - this.v3.y) / 2) * this.VH];
  }

  private drawOverlay(
    world: World,
    opts: RenderOptions,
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

    // Guide label / off-screen chevron.
    if (g && g.x != null && g.y != null) {
      const col = this.guideColor(g, world, me);
      const label = this.guideLabel(world, me, g, target, opts);
      const s = this.worldToScreen(g.x + 0.5, g.y + 0.5, 3.4);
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
        });
      }
    }

    // Rival callsigns + battery (Labels layer), like the zoomed-in iso view; nearby trucks only.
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

    // P0 stars over pallets in view.
    drawP0Stars(ctx, {
      orders: world.orders,
      project: this.projectOverlay,
      viewport,
      rackLiftEnabled: opts.rackLiftEnabled,
      hiddenOrders: opts.hiddenOrders,
      radius: 8,
      zOffsetM: 2.1,
    });

    // Rack-lift: fork cam frame + docked gauge + flash badge (strictly using injected `nowMs`).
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

    // Floating driver callouts & rival speech bubbles (strictly timed by `nowMs`).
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

  private guideLabel(world: World, me: Vehicle, g: GuideInfo, target: LiftTarget | null, opts: RenderOptions): string {
    const tier = target ? ` · ${RACK_LEVEL_LABELS[target.level]}` : '';
    if (g.kind === 'pick') {
      const id = g.order?.id;
      const what = id != null ? `#${id}` : '';
      if (target && g.inRange && opts.rackLiftEnabled) return `Tap E · Pick up ${what} · Hold for bonus${tier}`;
      return (g.inRange ? `E · Pick up ${what}` : id != null ? `Pick #${id}` : 'Pick').trim() + (target ? tier : '');
    }
    if (g.kind === 'drop' && g.stow) {
      const rack = g.order?.putaway?.rackId ?? me.cargo?.[0]?.putaway?.rackId ?? 'rack';
      if (target && g.inRange && opts.rackLiftEnabled) return `Tap E · Stow ${rack} · Hold for bonus${tier}`;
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
