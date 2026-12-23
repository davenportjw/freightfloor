/**
 * Sculpted Articulated 3D Hero Geometry Layer (`heroMeshes.ts`):
 * Upgrades FreightFloor's WebGL silhouettes beyond primitive boxes while keeping 100% parity
 * with `ISO_PX_PER_M = 6.5`, `TILE_M = 1.5`, livery/hat/beacon cosmetics, Ackermann steering,
 * braking pitch, cornering roll, suspension bounce, and Canvas2D `?gfx=2d` fallback:
 *
 * 1. `createTreadedWheelGeometry()`: `LatheGeometry` sculpted pneumatic tire profile with curved
 *    sidewall shoulders & recessed alloy hub dish (drop-in upgrade for `UnifiedWebGLRenderer`'s
 *    instanced `wheelGeo` affecting every forklift and semi-truck tire with zero extra draw calls).
 * 2. `HeroVehicleDetails3D`: GPU-instanced sculpted forklift details synced every frame to every
 *    visible forklift (replaces the 3 stacked operator boxes, square ROPS guard posts/roof, and
 *    boxy beacon with exact `ISO_PX_PER_M`-matched sculpted geometry):
 *    - Curved tubular steel ROPS overhead roll-cage arches (`TubeGeometry`) + roof safety grate
 *    - Contoured rear counterweight lower bumper apron + chrome tow hitch (leaves louvers/tail-lights crisp!)
 *    - Sculpted seated operator (hi-vis vest torso, rounded shoulders + articulated arms gripping
 *      the steering wheel, sculpted head & brimmed hard hat in cosmetic `hatHex` turning on reverse)
 *    - Tilted spoked steering wheel rotating live with Ackermann `steer`
 *    - Translucent domed strobe beacon housing + glowing inner core in cosmetic `beaconHex`
 *    - Speedster twin cylindrical chrome exhaust tailpipes
 * 3. `HeroRigDetails3D`: GPU-instanced sculpted 18-wheeler dock semi-truck upgrades:
 *    - Curved aerodynamic sleeper roof wind fairing (`ExtrudeGeometry`)
 *    - Sloped reflective clearcoat glass windshield (`MeshPhysicalMaterial`)
 *    - Twin tall cylindrical chrome diesel exhaust stacks with curved mitre-cut tips (`TubeGeometry`)
 *    - Cylindrical chrome under-cab fuel tanks + glowing amber ICC roof clearance markers
 */
import * as THREE from 'three';
import { getCosmeticItem } from '@warehouse/protocol';
import type { Vehicle } from '@warehouse/sim';
import { objectYaw } from '../fpv/cabMath.js';
import { ISO_PX_PER_M, TILE_M } from '../render/liftGeometry.js';
import type { Pose } from '../render/motion.js';
import { teamColor } from '../render/scenery.js';
import { modelOf } from '../render/vehicles.js';
import type { WheelMotion } from '../render/wheels.js';
import { parseColor } from '../fpv/boxSink.js';

const M_PER_PX = 1 / ISO_PX_PER_M;

/**
 * Drop-in sculpted pneumatic tire + recessed dish geometry (`diameter = 1`, `treadWidth = 1`,
 * axle along local Z matching `UnifiedWebGLRenderer`'s `wheelGeo` transform convention).
 */
export function createTreadedWheelGeometry(radialSegments = 24): THREE.BufferGeometry {
  const pts: THREE.Vector2[] = [
    new THREE.Vector2(0.0, -0.34),
    new THREE.Vector2(0.24, -0.34),
    new THREE.Vector2(0.30, -0.44),
    new THREE.Vector2(0.41, -0.50),
    new THREE.Vector2(0.48, -0.45),
    new THREE.Vector2(0.50, -0.34),
    new THREE.Vector2(0.485, -0.18),
    new THREE.Vector2(0.50, -0.06),
    new THREE.Vector2(0.50, 0.06),
    new THREE.Vector2(0.485, 0.18),
    new THREE.Vector2(0.50, 0.34),
    new THREE.Vector2(0.48, 0.45),
    new THREE.Vector2(0.41, 0.50),
    new THREE.Vector2(0.30, 0.44),
    new THREE.Vector2(0.24, 0.34),
    new THREE.Vector2(0.0, 0.34),
  ];
  const geo = new THREE.LatheGeometry(pts, Math.max(14, radialSegments));
  geo.rotateX(Math.PI / 2);
  geo.computeVertexNormals();
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}

/**
 * Curved tubular steel ROPS overhead safety cage matching `vehicles.ts` exact coordinates:
 * posts rise from `z0 = 10` (`1.54 m`) to roof `z0 = 24..26` (`3.69..4.00 m`), spanning
 * `x = -0.33..+0.12 m` and `z = ±0.285 m`.
 */
function createTubularRopsGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const yBase = 10 * M_PER_PX;
  const yCorner = 23.2 * M_PER_PX;
  const yRoof = 25.2 * M_PER_PX;
  const xBack = -0.22 * TILE_M;
  const xFront = 0.08 * TILE_M;
  const zHalf = 0.19 * TILE_M;
  const tubeR = 0.036;

  for (const side of [-1, 1]) {
    const z = side * zHalf;
    const curve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(xBack, yBase, z),
      new THREE.Vector3(xBack - 0.04, yCorner, z),
      new THREE.Vector3(xBack + 0.03, yRoof, z),
      new THREE.Vector3(xFront - 0.03, yRoof, z),
      new THREE.Vector3(xFront + 0.05, yCorner, z),
      new THREE.Vector3(xFront, yBase, z),
    ]);
    parts.push(new THREE.TubeGeometry(curve, 20, tubeR, 8, false));
  }

  // Front & rear main canopy cross-beams + overhead FOPS steel safety grate bars
  for (const bx of [xBack + 0.01, -0.14 * TILE_M, -0.05 * TILE_M, xFront - 0.01]) {
    const bar = new THREE.CylinderGeometry(0.028, 0.028, zHalf * 2 + 0.05, 8);
    bar.rotateX(Math.PI / 2);
    bar.translate(bx, yRoof, 0);
    parts.push(bar);
  }
  // Center longitudinal FOPS roof rib (gives beacon mounting pad!)
  const spine = new THREE.BoxGeometry(0.46, 0.045, 0.12);
  spine.translate(-0.07 * TILE_M, yRoof + 0.02, 0);
  parts.push(spine);

  return mergeSimpleGeometries(parts);
}

/** Sculpted domed industrial hard hat with front visor brim, matched to `vehicles.ts` head scale. */
function createHardHatGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const dome = new THREE.SphereGeometry(0.145, 16, 10, 0, Math.PI * 2, 0, Math.PI * 0.58);
  dome.scale(1.14, 1.02, 1.02);
  parts.push(dome);

  // Stiffening crown ridge along centerline
  const ridge = new THREE.BoxGeometry(0.24, 0.045, 0.045);
  ridge.translate(0, 0.135, 0);
  parts.push(ridge);

  // Curved front visor brim (+X forward)
  const brim = new THREE.CylinderGeometry(
    0.175,
    0.185,
    0.022,
    14,
    1,
    false,
    -Math.PI * 0.44,
    Math.PI * 0.88,
  );
  brim.rotateY(Math.PI / 2);
  brim.translate(0.06, 0.01, 0);
  parts.push(brim);

  return mergeSimpleGeometries(parts);
}

/** Sculpted spoked steering wheel torus + steering hub (in XY plane, tilted on column). */
function createSteeringWheelGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const rim = new THREE.TorusGeometry(0.145, 0.02, 8, 18);
  parts.push(rim);
  const hub = new THREE.CylinderGeometry(0.04, 0.04, 0.036, 10);
  hub.rotateX(Math.PI / 2);
  parts.push(hub);
  for (let i = 0; i < 3; i++) {
    const ang = (i * Math.PI * 2) / 3 + Math.PI / 6;
    const spoke = new THREE.BoxGeometry(0.13, 0.02, 0.016);
    spoke.translate(0.065, 0, 0);
    spoke.rotateZ(ang);
    parts.push(spoke);
  }
  return mergeSimpleGeometries(parts);
}

/**
 * Sculpted seated operator torso (hi-vis vest height `5.4 * M_PER_PX ≈ 0.83 m`) with rounded
 * shoulders and articulated bent arms reaching forward (+X) to grip the steering wheel.
 */
function createOperatorTorsoGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const h = 5.4 * M_PER_PX; // ~0.83 m matching vehicles.ts operator vest
  const torso = new THREE.CylinderGeometry(0.135, 0.115, h, 14);
  torso.scale(0.86, 1.0, 1.32);
  torso.translate(0, h * 0.5, 0);
  parts.push(torso);

  // Rounded shoulder caps + angled upper/lower arms reaching toward steering wheel
  for (const side of [-1, 1]) {
    const sh = new THREE.SphereGeometry(0.072, 10, 8);
    sh.translate(0.01, h * 0.86, side * 0.185);
    parts.push(sh);

    const armCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0.01, h * 0.84, side * 0.185),
      new THREE.Vector3(0.15, h * 0.56, side * 0.185),
      new THREE.Vector3(0.28, h * 0.62, side * 0.115),
    ]);
    parts.push(new THREE.TubeGeometry(armCurve, 8, 0.045, 7, false));
  }
  return mergeSimpleGeometries(parts);
}

/**
 * Sculpted lower rear tow-bumper valance + chrome tow-pin hitch cleanly tucked below the
 * rear cooling louvers and tail lights (`z0 = 1.4..4.2 * M_PER_PX`).
 */
function createRearTowBumperGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const shape = new THREE.Shape();
  const hw = 0.34;
  const r = 0.08;
  shape.moveTo(0, -hw);
  shape.lineTo(-0.07 + r, -hw);
  shape.quadraticCurveTo(-0.10, -hw, -0.10, -hw + r);
  shape.lineTo(-0.10, hw - r);
  shape.quadraticCurveTo(-0.10, hw, -0.07 + r, hw);
  shape.lineTo(0, hw);
  shape.closePath();

  const apron = new THREE.ExtrudeGeometry(shape, {
    depth: 0.36,
    bevelEnabled: true,
    bevelThickness: 0.02,
    bevelSize: 0.02,
    bevelSegments: 2,
    curveSegments: 8,
  });
  apron.rotateX(-Math.PI / 2);
  parts.push(apron);

  // Rear tow-pin clevis housing
  const pin = new THREE.CylinderGeometry(0.028, 0.028, 0.20, 10);
  pin.translate(-0.075, 0.24, 0);
  parts.push(pin);

  return mergeSimpleGeometries(parts);
}

/** Curved aerodynamic semi-truck sleeper roof wind deflector (`ExtrudeGeometry`), exact `M_PER_PX`. */
function createRigAeroFairingGeometry(): THREE.BufferGeometry {
  const h = 3.8 * M_PER_PX; // ~0.58 m sleek aero rise atop 27 iso-px sleeper
  const shape = new THREE.Shape();
  shape.moveTo(0, 0);
  shape.lineTo(0.88, 0);
  shape.lineTo(0.88, 0.08);
  shape.quadraticCurveTo(0.45, h * 0.78, 0.0, h);
  shape.closePath();

  const width = 1.88;
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: width,
    bevelEnabled: true,
    bevelThickness: 0.03,
    bevelSize: 0.02,
    bevelSegments: 2,
    curveSegments: 8,
  });
  geo.translate(0, 0, -width * 0.5);
  geo.computeVertexNormals();
  return geo;
}

/** Tall curved-tip chrome diesel exhaust stack matching `trucks.ts` (`h = 31 * M_PER_PX ≈ 4.77 m`). */
function createExhaustStackGeometry(): THREE.BufferGeometry {
  const topY = 31 * M_PER_PX;
  const curve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, 0, 0),
    new THREE.Vector3(0, topY * 0.84, 0),
    new THREE.Vector3(-0.04, topY * 0.95, 0),
    new THREE.Vector3(-0.22, topY, 0),
  ]);
  const geo = new THREE.TubeGeometry(curve, 16, 0.068, 10, false);
  geo.computeVertexNormals();
  return geo;
}

/** Lightweight non-indexed BufferGeometry merger. */
function mergeSimpleGeometries(geos: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const nonIndexed = geos.map((g) => (g.index ? g.toNonIndexed() : g));
  let totalVerts = 0;
  for (const g of nonIndexed) {
    const pos = g.getAttribute('position');
    if (pos) totalVerts += pos.count;
  }
  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  let offset = 0;
  for (const g of nonIndexed) {
    if (!g.getAttribute('normal')) g.computeVertexNormals();
    const pos = g.getAttribute('position');
    const nrm = g.getAttribute('normal');
    if (!pos || !nrm) continue;
    positions.set(pos.array as Float32Array, offset * 3);
    normals.set(nrm.array as Float32Array, offset * 3);
    offset += pos.count;
  }
  for (const g of geos) g.dispose();
  for (const g of nonIndexed) {
    if (!geos.includes(g)) g.dispose();
  }
  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  merged.computeBoundingBox();
  merged.computeBoundingSphere();
  return merged;
}

/**
 * GPU-instanced sculpted forklift hero details: tubular steel ROPS overhead cages, lower rear
 * tow bumpers, sculpted seated operators with arms on live-spinning steering wheels, brimmed
 * cosmetic hard hats, and translucent domed strobe beacons.
 */
export class HeroVehicleDetails3D {
  readonly group = new THREE.Group();

  private readonly ropsGeo = createTubularRopsGeometry();
  private readonly cwCapGeo = createRearTowBumperGeometry();
  private readonly torsoGeo = createOperatorTorsoGeometry();
  private readonly headGeo = new THREE.SphereGeometry(0.125, 14, 10);
  private readonly hatGeo = createHardHatGeometry();
  private readonly wheelGeo = createSteeringWheelGeometry();
  private readonly beaconDomeGeo = new THREE.SphereGeometry(0.115, 14, 10, 0, Math.PI * 2, 0, Math.PI * 0.58);
  private readonly beaconCoreGeo = new THREE.CylinderGeometry(0.055, 0.055, 0.11, 10);
  private readonly exhaustGeo = new THREE.CylinderGeometry(0.042, 0.048, 0.28, 10).rotateZ(Math.PI / 2);

  private readonly ropsMat: THREE.MeshStandardMaterial;
  private readonly bodyMat: THREE.MeshPhysicalMaterial;
  private readonly vestMat: THREE.MeshStandardMaterial;
  private readonly skinMat: THREE.MeshStandardMaterial;
  private readonly hatMat: THREE.MeshPhysicalMaterial;
  private readonly steeringMat: THREE.MeshStandardMaterial;
  private readonly chromeMat: THREE.MeshStandardMaterial;
  private readonly beaconDomeMat: THREE.MeshPhysicalMaterial;
  private readonly beaconCoreMat: THREE.MeshStandardMaterial;

  readonly ropsMesh: THREE.InstancedMesh;
  readonly cwCapMesh: THREE.InstancedMesh;
  readonly torsoMesh: THREE.InstancedMesh;
  readonly headMesh: THREE.InstancedMesh;
  readonly hatMesh: THREE.InstancedMesh;
  readonly wheelMesh: THREE.InstancedMesh;
  readonly exhaustMesh: THREE.InstancedMesh;
  readonly beaconDomeMesh: THREE.InstancedMesh;
  readonly beaconCoreMesh: THREE.InstancedMesh;

  private readonly cap: number;
  private readonly mBase = new THREE.Matrix4();
  private readonly mPart = new THREE.Matrix4();
  private readonly mFinal = new THREE.Matrix4();
  private readonly qBase = new THREE.Quaternion();
  private readonly qTmp = new THREE.Quaternion();
  private readonly qSpinA = new THREE.Quaternion();
  private readonly qSpinB = new THREE.Quaternion();
  private readonly pTmp = new THREE.Vector3();
  private readonly sTmp = new THREE.Vector3();
  private readonly cTmp = new THREE.Color();
  private readonly up = new THREE.Vector3(0, 1, 0);
  private readonly side = new THREE.Vector3(0, 0, 1);
  private readonly fwd = new THREE.Vector3(1, 0, 0);

  constructor(parent?: THREE.Object3D, cap = 96) {
    this.cap = Math.max(8, cap);
    this.group.name = 'hero-vehicle-details-3d';

    this.ropsMat = new THREE.MeshStandardMaterial({
      color: 0x334155,
      roughness: 0.32,
      metalness: 0.72,
      envMapIntensity: 0.98,
    });
    this.bodyMat = new THREE.MeshPhysicalMaterial({
      color: 0xffffff,
      roughness: 0.44,
      metalness: 0.22,
      clearcoat: 0.46,
      clearcoatRoughness: 0.22,
      envMapIntensity: 0.82,
    });
    this.vestMat = new THREE.MeshStandardMaterial({
      color: 0x84cc16,
      roughness: 0.72,
      metalness: 0.04,
      envMapIntensity: 0.42,
    });
    this.skinMat = new THREE.MeshStandardMaterial({
      color: 0xe5b887,
      roughness: 0.78,
      metalness: 0.02,
      envMapIntensity: 0.35,
    });
    this.hatMat = new THREE.MeshPhysicalMaterial({
      color: 0xffffff,
      roughness: 0.30,
      metalness: 0.06,
      clearcoat: 0.68,
      clearcoatRoughness: 0.16,
      envMapIntensity: 0.78,
    });
    this.steeringMat = new THREE.MeshStandardMaterial({
      color: 0x111827,
      roughness: 0.62,
      metalness: 0.28,
      envMapIntensity: 0.48,
    });
    this.chromeMat = new THREE.MeshStandardMaterial({
      color: 0xe2e8f0,
      roughness: 0.15,
      metalness: 0.94,
      envMapIntensity: 1.4,
    });
    this.beaconDomeMat = new THREE.MeshPhysicalMaterial({
      color: 0xffffff,
      roughness: 0.10,
      metalness: 0.04,
      clearcoat: 0.92,
      transparent: true,
      opacity: 0.56,
      depthWrite: false,
      envMapIntensity: 1.2,
    });
    this.beaconCoreMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      emissive: new THREE.Color(0xffffff),
      emissiveIntensity: 1.85,
      roughness: 0.2,
      metalness: 0.1,
    });

    const mk = (geo: THREE.BufferGeometry, mat: THREE.Material, shadows = true, capMul = 1) => {
      const m = new THREE.InstancedMesh(geo, mat, this.cap * capMul);
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      m.castShadow = shadows;
      m.receiveShadow = shadows;
      m.frustumCulled = false;
      m.setColorAt(0, this.cTmp.set(1, 1, 1));
      m.count = 0;
      m.visible = false;
      this.group.add(m);
      return m;
    };

    this.ropsMesh = mk(this.ropsGeo, this.ropsMat, true);
    this.cwCapMesh = mk(this.cwCapGeo, this.bodyMat, true);
    this.torsoMesh = mk(this.torsoGeo, this.vestMat, true);
    this.headMesh = mk(this.headGeo, this.skinMat, true);
    this.hatMesh = mk(this.hatGeo, this.hatMat, true);
    this.wheelMesh = mk(this.wheelGeo, this.steeringMat, false);
    this.exhaustMesh = mk(this.exhaustGeo, this.chromeMat, true, 2);
    this.beaconDomeMesh = mk(this.beaconDomeGeo, this.beaconDomeMat, false);
    this.beaconDomeMesh.userData.noAo = true;
    this.beaconCoreMesh = mk(this.beaconCoreGeo, this.beaconCoreMat, false);
    this.beaconCoreMesh.userData.noAo = true;

    parent?.add(this.group);
  }

  setLighting(envIntensity: number, effNight: number): void {
    const env = Math.max(0.3, envIntensity);
    this.ropsMat.envMapIntensity = env * 1.35;
    this.bodyMat.envMapIntensity = env * 1.15;
    this.hatMat.envMapIntensity = env * 1.05;
    this.chromeMat.envMapIntensity = env * 1.65;
    this.beaconCoreMat.emissiveIntensity = 1.55 + effNight * 1.65;
  }

  update(
    vehicles: readonly Vehicle[],
    poses: ReadonlyMap<string, Pose>,
    motions: ReadonlyMap<string, WheelMotion>,
    cabSelfVid: string | null,
    nowMs: number,
    dimmedIds?: ReadonlySet<string>,
  ): void {
    let ropsN = 0;
    let cwN = 0;
    let opN = 0;
    let wheelN = 0;
    let exN = 0;
    let beaconN = 0;

    for (let i = 0; i < vehicles.length; i++) {
      const v = vehicles[i]!;
      if (cabSelfVid && v.id === cabSelfVid) continue;
      if (dimmedIds && dimmedIds.has(v.id)) continue;
      const p = poses.get(v.id);
      if (!p) continue;

      const model = modelOf(v.type, v.chassis);
      const motion = motions.get(v.id);
      const pitch = motion?.pitch ?? 0;
      const roll = motion?.roll ?? 0;
      const suspM = (motion?.suspensionZ ?? 0) * M_PER_PX;
      const steer = motion?.steer ?? 0;
      const reverseLook = Math.max(-1, Math.min(1, motion?.reverseLook ?? 0));

      this.qBase.setFromAxisAngle(this.up, objectYaw(p.a));
      if (Math.abs(pitch) > 1e-4) this.qBase.multiply(this.qTmp.setFromAxisAngle(this.side, -pitch));
      if (Math.abs(roll) > 1e-4) this.qBase.multiply(this.qTmp.setFromAxisAngle(this.fwd, roll));
      this.pTmp.set(p.x * TILE_M, Math.max(0, suspM), p.y * TILE_M);
      this.sTmp.set(1, 1, 1);
      this.mBase.compose(this.pTmp, this.qBase, this.sTmp);

      const team = teamColor(v);
      const liveryHex =
        (v.cosmetics?.livery && getCosmeticItem('livery', v.cosmetics.livery)?.hex) || team;
      const hatHex =
        (v.cosmetics?.hat && getCosmeticItem('hat', v.cosmetics.hat)?.hex) || '#FACC15';
      const beaconItem = v.cosmetics?.beacon ? getCosmeticItem('beacon', v.cosmetics.beacon) : undefined;
      const beaconOnHex = beaconItem?.hex ?? '#FBBF24';
      const beaconOffHex = '#92400E';
      const blink =
        Math.floor(nowMs / 350) % 2 === 0 && (Math.abs(v.speedNow ?? 0) > 0.2 || v.state === 'picking');

      // Strobe beacon dome + glowing core sitting cleanly atop the FOPS roof spine.
      if (beaconN < this.cap) {
        const bx = (model === 'agv' ? -0.3 : -0.20) * TILE_M;
        const by = (model === 'agv' ? 9.5 : 25.6) * M_PER_PX;
        this.pTmp.set(bx, by, 0);
        this.qTmp.identity();
        this.sTmp.set(1, 1, 1);
        this.mPart.compose(this.pTmp, this.qTmp, this.sTmp);
        this.mFinal.multiplyMatrices(this.mBase, this.mPart);
        this.beaconDomeMesh.setMatrixAt(beaconN, this.mFinal);
        const [dr, dg, db] = parseColor(beaconOnHex);
        this.beaconDomeMesh.setColorAt(beaconN, this.cTmp.setRGB(dr, dg, db, THREE.SRGBColorSpace));

        this.pTmp.set(bx, by + 0.055, 0);
        this.mPart.compose(this.pTmp, this.qTmp, this.sTmp);
        this.mFinal.multiplyMatrices(this.mBase, this.mPart);
        this.beaconCoreMesh.setMatrixAt(beaconN, this.mFinal);
        const [cr, cg, cb] = parseColor(blink ? beaconOnHex : beaconOffHex);
        this.beaconCoreMesh.setColorAt(beaconN, this.cTmp.setRGB(cr, cg, cb, THREE.SRGBColorSpace));
        beaconN++;
      }

      if (model === 'agv') continue;

      const reach = model === 'reach';
      const speedster = model === 'counterbalance' && v.chassis === 'speedster';
      const widthScale = reach ? 0.82 : 1.0;

      // 1. Curved tubular steel ROPS overhead safety cage (exact height 1.54..3.88 m!).
      if (ropsN < this.cap) {
        this.pTmp.set(reach ? -0.06 : 0, 0, 0);
        this.qTmp.identity();
        this.sTmp.set(reach ? 0.88 : 1.0, 1.0, widthScale);
        this.mPart.compose(this.pTmp, this.qTmp, this.sTmp);
        this.mFinal.multiplyMatrices(this.mBase, this.mPart);
        this.ropsMesh.setMatrixAt(ropsN++, this.mFinal);
      }

      // 2. Contoured lower rear tow-bumper valance tucked below louvers & tail-lights.
      if (cwN < this.cap) {
        this.pTmp.set(-0.48 * TILE_M, 1.4 * M_PER_PX, 0);
        this.qTmp.identity();
        this.sTmp.set(1.0, 1.0, widthScale);
        this.mPart.compose(this.pTmp, this.qTmp, this.sTmp);
        this.mFinal.multiplyMatrices(this.mBase, this.mPart);
        this.cwCapMesh.setMatrixAt(cwN, this.mFinal);
        const [lr, lg, lb] = parseColor(liveryHex);
        this.cwCapMesh.setColorAt(cwN, this.cTmp.setRGB(lr, lg, lb, THREE.SRGBColorSpace));
        cwN++;
      }

      // 3. Sculpted seated operator at exact vehicles.ts height (`12.2..22.5 iso-px`).
      if (opN < this.cap) {
        const opLeanZ = Math.max(-0.08, Math.min(0.08, -steer * 0.14));
        const opX = (reach ? -0.14 : -0.12) * TILE_M;
        const opY = (reach ? 13.5 : 12.2) * M_PER_PX;

        // Torso & arms gripping steering wheel
        this.pTmp.set(opX, opY, opLeanZ * 0.6);
        this.qTmp.setFromAxisAngle(this.fwd, -steer * 0.16);
        this.sTmp.set(1, 1, 1);
        this.mPart.compose(this.pTmp, this.qTmp, this.sTmp);
        this.mFinal.multiplyMatrices(this.mBase, this.mPart);
        this.torsoMesh.setMatrixAt(opN, this.mFinal);

        // Rounded head at `19.0 iso-px` turning smoothly for reverse shoulder-check
        const headY = (reach ? 19.8 : 19.0) * M_PER_PX;
        const headYaw = reverseLook * 0.72;
        const headBackX = -Math.abs(reverseLook) * 0.04;
        this.pTmp.set(opX + headBackX, headY, opLeanZ + reverseLook * 0.05);
        this.qTmp.setFromAxisAngle(this.up, -headYaw);
        this.sTmp.set(1, 1, 1);
        this.mPart.compose(this.pTmp, this.qTmp, this.sTmp);
        this.mFinal.multiplyMatrices(this.mBase, this.mPart);
        this.headMesh.setMatrixAt(opN, this.mFinal);

        // Brimmed safety hard hat sitting cleanly at `20.2 iso-px` in player's cosmetic hat color
        this.pTmp.set(opX + headBackX, headY + 0.08, opLeanZ + reverseLook * 0.05);
        this.mPart.compose(this.pTmp, this.qTmp, this.sTmp);
        this.mFinal.multiplyMatrices(this.mBase, this.mPart);
        this.hatMesh.setMatrixAt(opN, this.mFinal);
        const [hr, hg, hb] = parseColor(hatHex);
        this.hatMesh.setColorAt(opN, this.cTmp.setRGB(hr, hg, hb, THREE.SRGBColorSpace));
        opN++;
      }

      // 4. Live-rotating tilted steering wheel directly atop the steering console (`15.2 iso-px`).
      if (wheelN < this.cap) {
        this.pTmp.set((reach ? 0.04 : 0.07) * TILE_M, 15.2 * M_PER_PX, 0);
        this.qTmp.setFromAxisAngle(this.up, Math.PI / 2);
        this.qTmp.multiply(this.qSpinA.setFromAxisAngle(this.fwd, 0.68));
        this.qTmp.multiply(this.qSpinB.setFromAxisAngle(this.side, -steer * 3.2));
        this.sTmp.set(1, 1, 1);
        this.mPart.compose(this.pTmp, this.qTmp, this.sTmp);
        this.mFinal.multiplyMatrices(this.mBase, this.mPart);
        this.wheelMesh.setMatrixAt(wheelN++, this.mFinal);
      }

      // 5. Speedster twin chrome exhaust tailpipes.
      if (speedster && exN + 1 < this.cap * 2) {
        for (const side of [-1, 1]) {
          this.pTmp.set(-0.54 * TILE_M, 3.2 * M_PER_PX, side * 0.15 * TILE_M);
          this.qTmp.identity();
          this.sTmp.set(1, 1, 1);
          this.mPart.compose(this.pTmp, this.qTmp, this.sTmp);
          this.mFinal.multiplyMatrices(this.mBase, this.mPart);
          this.exhaustMesh.setMatrixAt(exN++, this.mFinal);
        }
      }
    }

    const commit = (m: THREE.InstancedMesh, count: number, hasColor = false) => {
      m.count = count;
      m.visible = count > 0;
      if (count > 0) {
        m.instanceMatrix.needsUpdate = true;
        if (hasColor && m.instanceColor) m.instanceColor.needsUpdate = true;
      }
    };

    commit(this.ropsMesh, ropsN);
    commit(this.cwCapMesh, cwN, true);
    commit(this.torsoMesh, opN);
    commit(this.headMesh, opN);
    commit(this.hatMesh, opN, true);
    commit(this.wheelMesh, wheelN);
    commit(this.exhaustMesh, exN);
    commit(this.beaconDomeMesh, beaconN, true);
    commit(this.beaconCoreMesh, beaconN, true);
  }

  dispose(): void {
    this.group.parent?.remove(this.group);
    for (const g of [
      this.ropsGeo,
      this.cwCapGeo,
      this.torsoGeo,
      this.headGeo,
      this.hatGeo,
      this.wheelGeo,
      this.beaconDomeGeo,
      this.beaconCoreGeo,
      this.exhaustGeo,
    ]) {
      g.dispose();
    }
    for (const m of [
      this.ropsMat,
      this.bodyMat,
      this.vestMat,
      this.skinMat,
      this.hatMat,
      this.steeringMat,
      this.chromeMat,
      this.beaconDomeMat,
      this.beaconCoreMat,
    ]) {
      m.dispose();
    }
    for (const im of [
      this.ropsMesh,
      this.cwCapMesh,
      this.torsoMesh,
      this.headMesh,
      this.hatMesh,
      this.wheelMesh,
      this.exhaustMesh,
      this.beaconDomeMesh,
      this.beaconCoreMesh,
    ]) {
      im.dispose();
    }
  }
}

export interface HeroRigInput {
  dockX: number;
  cy: number;
  dx: number;
  dir: 1 | -1;
  cabHex: string;
  alpha: number;
  headlightsOn: boolean;
}

/**
 * GPU-instanced sculpted 18-wheeler semi-truck tractor upgrades: curved aerodynamic roof
 * fairings, sloped reflective glass windshields, twin curved-tip chrome diesel exhaust stacks,
 * cylindrical chrome fuel tanks, and glowing amber cab clearance lamps.
 */
export class HeroRigDetails3D {
  readonly group = new THREE.Group();

  private readonly fairingGeo = createRigAeroFairingGeometry();
  private readonly stackGeo = createExhaustStackGeometry();
  private readonly tankGeo = new THREE.CylinderGeometry(0.22, 0.22, 1.05, 14).rotateZ(Math.PI / 2);
  private readonly glassGeo = new THREE.BoxGeometry(0.06, 7.5 * M_PER_PX, 1.66);
  private readonly markerGeo = new THREE.BoxGeometry(0.09, 0.09, 0.14);

  private readonly fairingMat: THREE.MeshPhysicalMaterial;
  private readonly chromeMat: THREE.MeshStandardMaterial;
  private readonly glassMat: THREE.MeshPhysicalMaterial;
  private readonly markerMat: THREE.MeshStandardMaterial;

  readonly fairingMesh: THREE.InstancedMesh;
  readonly stackMesh: THREE.InstancedMesh;
  readonly tankMesh: THREE.InstancedMesh;
  readonly glassMesh: THREE.InstancedMesh;
  readonly markerMesh: THREE.InstancedMesh;

  private readonly cap: number;
  private readonly mTmp = new THREE.Matrix4();
  private readonly qTmp = new THREE.Quaternion();
  private readonly eTmp = new THREE.Euler();
  private readonly pTmp = new THREE.Vector3();
  private readonly sTmp = new THREE.Vector3();
  private readonly cTmp = new THREE.Color();

  constructor(parent?: THREE.Object3D, cap = 32) {
    this.cap = Math.max(4, cap);
    this.group.name = 'hero-rig-details-3d';

    this.fairingMat = new THREE.MeshPhysicalMaterial({
      color: 0xffffff,
      roughness: 0.36,
      metalness: 0.18,
      clearcoat: 0.58,
      clearcoatRoughness: 0.18,
      envMapIntensity: 0.9,
    });
    this.chromeMat = new THREE.MeshStandardMaterial({
      color: 0xe2e8f0,
      roughness: 0.14,
      metalness: 0.94,
      envMapIntensity: 1.45,
    });
    this.glassMat = new THREE.MeshPhysicalMaterial({
      color: 0x0f253e,
      roughness: 0.06,
      metalness: 0.12,
      clearcoat: 1.0,
      clearcoatRoughness: 0.05,
      reflectivity: 0.95,
      envMapIntensity: 1.4,
    });
    this.markerMat = new THREE.MeshStandardMaterial({
      color: 0xfbbf24,
      emissive: new THREE.Color(0xfbbf24),
      emissiveIntensity: 1.55,
      roughness: 0.25,
    });

    const mk = (geo: THREE.BufferGeometry, mat: THREE.Material, mult: number, shadows = true) => {
      const m = new THREE.InstancedMesh(geo, mat, this.cap * mult);
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      m.castShadow = shadows;
      m.receiveShadow = shadows;
      m.frustumCulled = false;
      m.setColorAt(0, this.cTmp.set(1, 1, 1));
      m.count = 0;
      m.visible = false;
      this.group.add(m);
      return m;
    };

    this.fairingMesh = mk(this.fairingGeo, this.fairingMat, 1, true);
    this.stackMesh = mk(this.stackGeo, this.chromeMat, 2, true);
    this.tankMesh = mk(this.tankGeo, this.chromeMat, 2, true);
    this.glassMesh = mk(this.glassGeo, this.glassMat, 1, false);
    this.markerMesh = mk(this.markerGeo, this.markerMat, 3, false);
    this.markerMesh.userData.noAo = true;

    parent?.add(this.group);
  }

  setLighting(envIntensity: number, effNight: number): void {
    const env = Math.max(0.3, envIntensity);
    this.fairingMat.envMapIntensity = env * 1.15;
    this.chromeMat.envMapIntensity = env * 1.65;
    this.glassMat.envMapIntensity = env * 1.55;
    this.markerMat.emissiveIntensity = 1.45 + effNight * 1.45;
  }

  update(rigs: readonly HeroRigInput[]): void {
    let fairN = 0;
    let stackN = 0;
    let tankN = 0;
    let glassN = 0;
    let markN = 0;

    for (let i = 0; i < rigs.length && fairN < this.cap; i++) {
      const r = rigs[i]!;
      if (r.alpha < 0.35) continue;

      const dir = r.dir;
      const yaw = dir > 0 ? 0 : Math.PI;
      const cabRearU = r.dx + 3.1 + 0.12;
      const cabFrontU = cabRearU + 0.78;
      const wx = (u: number) => (r.dockX + dir * u) * TILE_M;
      const wz = r.cy * TILE_M;

      // 1. Curved aero roof wind deflector fairing atop sleeper cab
      this.pTmp.set(wx(cabRearU + 0.04), 27 * M_PER_PX, wz);
      this.eTmp.set(0, yaw, 0);
      this.qTmp.setFromEuler(this.eTmp);
      this.sTmp.set(1, 1, 1);
      this.mTmp.compose(this.pTmp, this.qTmp, this.sTmp);
      this.fairingMesh.setMatrixAt(fairN, this.mTmp);
      const [cr, cg, cb] = parseColor(r.cabHex);
      this.fairingMesh.setColorAt(fairN, this.cTmp.setRGB(cr, cg, cb, THREE.SRGBColorSpace));
      fairN++;

      // 2. Twin curved-tip chrome diesel exhaust stacks behind cab
      for (const side of [-1, 1]) {
        if (stackN >= this.cap * 2) break;
        this.pTmp.set(wx(cabRearU - 0.08), 7 * M_PER_PX, wz + side * 0.90);
        this.mTmp.compose(this.pTmp, this.qTmp, this.sTmp);
        this.stackMesh.setMatrixAt(stackN++, this.mTmp);
      }

      // 3. Cylindrical chrome side fuel tanks under cab doors
      for (const side of [-1, 1]) {
        if (tankN >= this.cap * 2) break;
        this.pTmp.set(wx(cabRearU + 0.34), 5.4 * M_PER_PX, wz + side * 0.88);
        this.mTmp.compose(this.pTmp, this.qTmp, this.sTmp);
        this.tankMesh.setMatrixAt(tankN++, this.mTmp);
      }

      // 4. Sloped reflective glass windshield
      if (glassN < this.cap) {
        this.pTmp.set(wx(cabFrontU + 0.03), 21.8 * M_PER_PX, wz);
        this.eTmp.set(0, yaw, dir > 0 ? 0.14 : -0.14);
        this.qTmp.setFromEuler(this.eTmp);
        this.mTmp.compose(this.pTmp, this.qTmp, this.sTmp);
        this.glassMesh.setMatrixAt(glassN++, this.mTmp);
      }

      // 5. Three glowing amber ICC cab roof clearance lamps
      this.eTmp.set(0, yaw, 0);
      this.qTmp.setFromEuler(this.eTmp);
      for (const sz of [-0.46, 0, 0.46]) {
        if (markN >= this.cap * 3) break;
        this.pTmp.set(wx(cabFrontU + 0.02), 27.4 * M_PER_PX, wz + sz);
        this.mTmp.compose(this.pTmp, this.qTmp, this.sTmp);
        this.markerMesh.setMatrixAt(markN++, this.mTmp);
      }
    }

    const commit = (m: THREE.InstancedMesh, count: number, hasColor = false) => {
      m.count = count;
      m.visible = count > 0;
      if (count > 0) {
        m.instanceMatrix.needsUpdate = true;
        if (hasColor && m.instanceColor) m.instanceColor.needsUpdate = true;
      }
    };

    commit(this.fairingMesh, fairN, true);
    commit(this.stackMesh, stackN);
    commit(this.tankMesh, tankN);
    commit(this.glassMesh, glassN);
    commit(this.markerMesh, markN);
  }

  dispose(): void {
    this.group.parent?.remove(this.group);
    for (const g of [this.fairingGeo, this.stackGeo, this.tankGeo, this.glassGeo, this.markerGeo]) {
      g.dispose();
    }
    for (const m of [this.fairingMat, this.chromeMat, this.glassMat, this.markerMat]) {
      m.dispose();
    }
    for (const im of [
      this.fairingMesh,
      this.stackMesh,
      this.tankMesh,
      this.glassMesh,
      this.markerMesh,
    ]) {
      im.dispose();
    }
  }
}
