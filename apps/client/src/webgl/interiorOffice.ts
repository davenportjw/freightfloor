/**
 * Interior-Mapped Glazed Office & Break Room Facades (`InteriorOfficeLayer3D`):
 * - Replaces flat blue paint rectangles on `office` / `break` structures with real-time
 *   **Interior Mapping parallax glass windows** (ray-box intersection in local room space
 *   casting view rays into virtual lit 3D dispatch offices & cozy break rooms with glowing
 *   ceiling fluorescent troffers, monitor desks, blinds, architectural mullions, and Fresnel
 *   sky reflections).
 * - Adds industrial rooftop parapet coping, skylight domes, and metallic HVAC condenser units
 *   so offices look rich and grounded from both Iso and Chase/Cab angles.
 *
 * Zero external textures, zero per-frame allocations, and strictly Node-safe.
 */
import * as THREE from 'three';
import type { StructInfo } from '@warehouse/sim';
import { ISO_PX_PER_M, TILE_M } from '../render/liftGeometry.js';
import { createBeveledBoxGeometry } from './bevelGeo.js';
import type { ShiftLightingState } from './environment.js';

const M_PER_PX = 1 / ISO_PX_PER_M;

export const INTERIOR_MAPPING_VERTEX = /* glsl */ `
  varying vec2 vUv;
  varying vec3 vLocalView;
  varying vec3 vWorldNormal;
  varying vec3 vWorldPos;

  void main() {
    vUv = uv;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
    vec3 axX = normalize(modelMatrix[0].xyz);
    vec3 axY = normalize(modelMatrix[1].xyz);
    vec3 axZ = normalize(modelMatrix[2].xyz);
    vWorldNormal = axZ;
    vec3 wView = wp.xyz - cameraPosition;
    vLocalView = vec3(dot(wView, axX), dot(wView, axY), dot(wView, axZ));
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

export const INTERIOR_MAPPING_FRAGMENT = /* glsl */ `
  uniform vec3 uWarmGlow;
  uniform vec3 uWallTint;
  uniform vec3 uSkyReflect;
  uniform float uNightFactor;
  uniform vec2 uRoomGrid;
  varying vec2 vUv;
  varying vec3 vLocalView;
  varying vec3 vWorldNormal;
  varying vec3 vWorldPos;

  float imHash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
  }

  void main() {
    // Subdivide curtain wall into individual room bays (columns × floors).
    vec2 bay = vUv * uRoomGrid;
    vec2 cellId = floor(bay);
    vec2 cellUv = fract(bay);

    // Crisp anodized aluminum curtain-wall mullions & horizontal transom bar.
    float mullX = min(cellUv.x, 1.0 - cellUv.x);
    float mullY = min(cellUv.y, 1.0 - cellUv.y);
    float frameMask = 1.0 - smoothstep(0.032, 0.048, min(mullX, mullY));
    float transom = 1.0 - smoothstep(0.014, 0.024, abs(cellUv.y - 0.78));
    float metalBar = max(frameMask, transom * 0.72);

    // Ray-box intersection into a virtual room box [0..1] × [0..1] × [-depth..0] behind the glass.
    // vLocalView points from camera into the window; map into per-cell room coordinates.
    vec3 rayOrigin = vec3(cellUv.x, cellUv.y, 0.0);
    vec3 rayDir = normalize(vec3(vLocalView.x * uRoomGrid.x, vLocalView.y * uRoomGrid.y, min(-0.08, vLocalView.z * 1.45)));

    float roomDepth = 0.85;
    float tBack = (-roomDepth - rayOrigin.z) / rayDir.z;
    float tFloor = rayDir.y < -1e-4 ? (0.0 - rayOrigin.y) / rayDir.y : 1e5;
    float tCeil  = rayDir.y >  1e-4 ? (1.0 - rayOrigin.y) / rayDir.y : 1e5;
    float tLeft  = rayDir.x < -1e-4 ? (0.0 - rayOrigin.x) / rayDir.x : 1e5;
    float tRight = rayDir.x >  1e-4 ? (1.0 - rayOrigin.x) / rayDir.x : 1e5;

    float tHit = min(tBack, min(min(tFloor, tCeil), min(tLeft, tRight)));
    vec3 hitPos = rayOrigin + rayDir * tHit;

    // Deterministic room lighting variation (some bays brighter dispatch screens, some cozy warm).
    float seed = imHash(cellId + floor(vWorldPos.xz * 0.25));
    float roomLit = 0.62 + 0.38 * step(0.18, seed);

    vec3 interiorCol = uWallTint * 0.26;

    if (tHit == tCeil) {
      // Acoustic tile ceiling + bright recessed LED troffer light bar.
      vec2 cu = vec2(hitPos.x, -hitPos.z / roomDepth);
      float lamp = step(0.18, cu.x) * step(cu.x, 0.82) * step(0.24, cu.y) * step(cu.y, 0.58);
      interiorCol = mix(uWallTint * 0.34, uWarmGlow * (1.55 + uNightFactor * 1.15), lamp * roomLit);
    } else if (tHit == tFloor) {
      // Warm hardwood / industrial tile floor with crisp desk-base shadow band.
      float depthShade = mix(0.52, 0.18, -hitPos.z / roomDepth);
      interiorCol = uWallTint * vec3(0.42, 0.38, 0.34) * depthShade;
    } else if (tHit == tBack) {
      // Back wall: dark desk silhouette, luminous dispatch monitors / whiteboard strip, shaded upper wall.
      float deskBand = step(hitPos.y, 0.36);
      float screenBand = step(0.40, hitPos.y) * step(hitPos.y, 0.68) * step(0.14, hitPos.x) * step(hitPos.x, 0.86);
      vec3 backWall = mix(uWallTint * 0.36, uWallTint * 0.14, deskBand);
      vec3 monitorGlow = mix(vec3(0.18, 0.72, 1.0), uWarmGlow * 1.15, step(0.52, seed)) * (1.2 + uNightFactor * 0.95);
      interiorCol = mix(backWall, monitorGlow, screenBand * 0.92 * roomLit);
    } else {
      // Side walls with deeper architectural depth gradient away from the glass.
      float vGrad = mix(0.20, 0.56, hitPos.y);
      float dGrad = mix(0.80, 0.32, -hitPos.z / roomDepth);
      interiorCol = uWallTint * vGrad * dGrad;
    }

    // Subtle upper venetian blind slats on half of the bays.
    float hasBlind = step(0.45, seed);
    float blindMask = hasBlind * step(0.75, cellUv.y) * (0.5 + 0.5 * sin(cellUv.y * 140.0));
    interiorCol = mix(interiorCol, uWallTint * 0.62, blindMask * 0.68);

    // Boost interior warmth smoothly during twilight/brownout so offices glow invitingly.
    float glowBoost = (0.82 + uNightFactor * 0.92) * roomLit;
    interiorCol *= glowBoost;

    // Physical Schlick Fresnel architectural glass reflection on exterior face.
    vec3 V = normalize(cameraPosition - vWorldPos);
    float ndotv = clamp(abs(dot(normalize(vWorldNormal), V)), 0.0, 1.0);
    float fresnel = 0.12 + 0.72 * pow(1.0 - ndotv, 3.5);
    // Subtle diagonal skylight streak reflected across the glazed facade.
    float streak = smoothstep(0.42, 0.52, fract(vUv.x * 0.85 + vUv.y * 0.65)) * 0.24;
    vec3 glassReflect = uSkyReflect * (0.68 + streak);

    vec3 glassCol = mix(interiorCol, glassReflect, fresnel * (1.0 - uNightFactor * 0.40));

    // Dark anodized aluminum mullions framing every bay.
    vec3 frameCol = vec3(0.10, 0.14, 0.19) * (0.85 + 0.25 * (1.0 - uNightFactor));
    vec3 finalCol = mix(glassCol, frameCol, metalBar);

    gl_FragColor = vec4(finalCol, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

interface OfficeFacadeEntry {
  mat: THREE.ShaderMaterial;
  meshes: THREE.Mesh[];
}

/**
 * Renders glazed Interior-Mapping parallax curtain walls + architectural rooftop parapet/HVAC
 * details onto `office` and `break` structures in `world.map.structs`.
 */
export class InteriorOfficeLayer3D {
  readonly group = new THREE.Group();

  private readonly planeGeo = new THREE.PlaneGeometry(1, 1);
  private readonly boxGeo = createBeveledBoxGeometry(0.04, 1);
  private readonly cylGeo = new THREE.CylinderGeometry(0.5, 0.5, 1, 16);

  private readonly roofTrimMat: THREE.MeshStandardMaterial;
  private readonly hvacMat: THREE.MeshStandardMaterial;
  private readonly hvacGrilleMat: THREE.MeshStandardMaterial;
  private readonly skylightMat: THREE.MeshPhysicalMaterial;

  private entries: OfficeFacadeEntry[] = [];
  private roofMeshes: THREE.Mesh[] = [];
  private lastKey = '';

  constructor(parent?: THREE.Object3D) {
    this.group.name = 'interior-office-layer-3d';

    this.roofTrimMat = new THREE.MeshStandardMaterial({
      color: 0x475569,
      roughness: 0.48,
      metalness: 0.45,
      envMapIntensity: 0.68,
    });
    this.hvacMat = new THREE.MeshStandardMaterial({
      color: 0x94a3b8,
      roughness: 0.42,
      metalness: 0.52,
      envMapIntensity: 0.78,
    });
    this.hvacGrilleMat = new THREE.MeshStandardMaterial({
      color: 0x1e293b,
      roughness: 0.68,
      metalness: 0.35,
      envMapIntensity: 0.4,
    });
    this.skylightMat = new THREE.MeshPhysicalMaterial({
      color: 0x93c5fd,
      roughness: 0.12,
      metalness: 0.1,
      clearcoat: 0.9,
      clearcoatRoughness: 0.08,
      envMapIntensity: 1.15,
    });

    parent?.add(this.group);
  }

  getFacadeCount(): number {
    return this.entries.length;
  }

  rebuild(structs: readonly StructInfo[]): void {
    const key = structs
      .filter((s) => s.type === 'office' || s.type === 'break')
      .map((s) => `${s.type}:${s.x},${s.y},${s.w}x${s.h}`)
      .join('|');
    if (key === this.lastKey) return;
    this.lastKey = key;
    this.clear();

    for (const s of structs) {
      if (s.type !== 'office' && s.type !== 'break') continue;
      const isOffice = s.type === 'office';
      const baseH = (isOffice ? 46 : 34) * M_PER_PX;
      const roofTopY = baseH + 2.5 * M_PER_PX;
      const x0 = s.x * TILE_M;
      const z0 = s.y * TILE_M;
      const wM = s.w * TILE_M;
      const dM = s.h * TILE_M;
      const cx = x0 + wM * 0.5;
      const cz = z0 + dM * 0.5;

      // Window band covers upper-mid facade cleanly on all 4 sides.
      const winBottomY = isOffice ? 1.15 : 0.95;
      const winH = Math.max(0.85, baseH - winBottomY - 0.38);
      const winMidY = winBottomY + winH * 0.5;
      const eps = 0.025; // sits proud of solid wall face without z-fighting

      const mat = new THREE.ShaderMaterial({
        vertexShader: INTERIOR_MAPPING_VERTEX,
        fragmentShader: INTERIOR_MAPPING_FRAGMENT,
        uniforms: {
          uWarmGlow: { value: new THREE.Color(isOffice ? 0xffe4b5 : 0xfde68a) },
          uWallTint: { value: new THREE.Color(isOffice ? 0xdbeafe : 0xdcfce7) },
          uSkyReflect: { value: new THREE.Color(0xcbdcf0) },
          uNightFactor: { value: 0.0 },
          uRoomGrid: {
            value: new THREE.Vector2(Math.max(2, Math.round(Math.max(s.w, s.h) * 1.15)), isOffice ? 2 : 1),
          },
        },
        side: THREE.FrontSide,
      });

      const meshes: THREE.Mesh[] = [];
      const addGlassFace = (px: number, py: number, pz: number, rw: number, rh: number, rotY: number) => {
        if (rw <= 0.3 || rh <= 0.3) return;
        const m = new THREE.Mesh(this.planeGeo, mat);
        m.position.set(px, py, pz);
        m.rotation.set(0, rotY, 0);
        m.scale.set(rw, rh, 1);
        this.group.add(m);
        meshes.push(m);
      };

      const pad = 0.32;
      // South (+Z), North (-Z), East (+X), West (-X) glazed curtain walls
      addGlassFace(cx, winMidY, z0 + dM + eps, wM - pad * 2, winH, 0);
      addGlassFace(cx, winMidY, z0 - eps, wM - pad * 2, winH, Math.PI);
      addGlassFace(x0 + wM + eps, winMidY, cz, dM - pad * 2, winH, Math.PI / 2);
      addGlassFace(x0 - eps, winMidY, cz, dM - pad * 2, winH, -Math.PI / 2);

      this.entries.push({ mat, meshes });

      // Architectural rooftop details: dark metal perimeter flashing + HVAC condenser units + skylight.
      const addRoofBox = (
        px: number,
        py: number,
        pz: number,
        sx: number,
        sy: number,
        sz: number,
        rmat: THREE.Material,
      ) => {
        const m = new THREE.Mesh(this.boxGeo, rmat);
        m.position.set(px, py, pz);
        m.scale.set(sx, sy, sz);
        m.castShadow = true;
        m.receiveShadow = true;
        this.group.add(m);
        this.roofMeshes.push(m);
      };

      // Perimeter parapet flashing lip
      const lipH = 0.18;
      const lipT = 0.14;
      addRoofBox(cx, roofTopY + lipH * 0.5, z0 + lipT * 0.5, wM - 0.1, lipH, lipT, this.roofTrimMat);
      addRoofBox(cx, roofTopY + lipH * 0.5, z0 + dM - lipT * 0.5, wM - 0.1, lipH, lipT, this.roofTrimMat);
      addRoofBox(x0 + lipT * 0.5, roofTopY + lipH * 0.5, cz, lipT, lipH, dM - 0.1, this.roofTrimMat);
      addRoofBox(x0 + wM - lipT * 0.5, roofTopY + lipH * 0.5, cz, lipT, lipH, dM - 0.1, this.roofTrimMat);

      // Rooftop HVAC unit(s) with fan shroud cylinders
      const hvacW = Math.min(1.15, wM * 0.28);
      const hvacD = Math.min(0.9, dM * 0.28);
      const hx = x0 + wM * 0.28;
      const hz = z0 + dM * 0.30;
      addRoofBox(hx, roofTopY + 0.34, hz, hvacW, 0.64, hvacD, this.hvacMat);
      const fan = new THREE.Mesh(this.cylGeo, this.hvacGrilleMat);
      fan.position.set(hx, roofTopY + 0.68, hz);
      fan.scale.set(Math.min(hvacW, hvacD) * 0.58, 0.08, Math.min(hvacW, hvacD) * 0.58);
      this.group.add(fan);
      this.roofMeshes.push(fan);

      // Glazed pitched skylight frame on the opposite roof quadrant
      const skyW = Math.min(1.6, wM * 0.36);
      const skyD = Math.min(1.1, dM * 0.32);
      const sx = x0 + wM * 0.68;
      const sz = z0 + dM * 0.64;
      addRoofBox(sx, roofTopY + 0.11, sz, skyW + 0.14, 0.16, skyD + 0.14, this.roofTrimMat);
      addRoofBox(sx, roofTopY + 0.21, sz, skyW, 0.09, skyD, this.skylightMat);
    }
  }

  update(lighting: ShiftLightingState, effNight: number): void {
    for (let i = 0; i < this.entries.length; i++) {
      const u = this.entries[i]!.mat.uniforms;
      (u['uNightFactor'] as { value: number }).value = effNight;
      (u['uSkyReflect'] as { value: THREE.Color }).value
        .setHex(lighting.hemiSky)
        .lerp(new THREE.Color(lighting.sunColor), 0.25);
    }
    const env = Math.max(0.3, lighting.envIntensity);
    this.skylightMat.envMapIntensity = env * 1.45;
    this.hvacMat.envMapIntensity = env * 1.1;
  }

  private clear(): void {
    for (const e of this.entries.splice(0)) {
      for (const m of e.meshes) this.group.remove(m);
      e.mat.dispose();
    }
    for (const m of this.roofMeshes.splice(0)) {
      this.group.remove(m);
    }
  }

  dispose(): void {
    this.clear();
    this.group.parent?.remove(this.group);
    this.planeGeo.dispose();
    this.boxGeo.dispose();
    this.cylGeo.dispose();
    this.roofTrimMat.dispose();
    this.hvacMat.dispose();
    this.hvacGrilleMat.dispose();
    this.skylightMat.dispose();
  }
}
