/**
 * GPU-instanced reflective, animated spill puddles (`PuddleBatch3D`) for unified Iso + Cab WebGL:
 * - Floats cleanly at `y = 0.011 m` with `polygonOffset` so puddles never z-fight the floor mesh.
 * - Low PBR roughness (`0.07`) + subtle metalness & high PMREM `envMapIntensity` catches overhead
 *   skylight strip reflections.
 * - Concentric animated UV ripple normal & specular perturbation driven by `uTime` uniform;
 *   completely frozen when `reducedMotion === true`.
 * - Site-themed fluid palettes (`puddleTintForSite`): DEN-1 oil/amber sheen, SLC-2 greenhouse
 *   water/nutrient teal, PHX-3 cyan cryo-coolant, ABQ-4 terracotta glaze.
 */
import * as THREE from 'three';
import { getCanonicalBaseSiteId, type BaseSiteId } from '@warehouse/protocol';
import { getSiteTheme } from '@warehouse/sim';
import { parseColor } from '../fpv/boxSink.js';
import { TILE_M } from '../render/liftGeometry.js';

export const PUDDLE_Y_M = 0.011;
export const PUDDLE_ROUGHNESS = 0.07;

export interface PuddleSiteTint {
  /** Base fluid CSS hex colour (`#rrggbb`). */
  baseHex: string;
  /** Specular / iridescent rim sheen CSS hex colour (`#rrggbb`). */
  sheenHex: string;
  /** Base puddle opacity (`0..1`). */
  opacity: number;
  /** Subtle metallic reflection factor (`0..1`) for PMREM skylight reflections. */
  metalness: number;
}

export interface PuddleHazardLike {
  id?: number;
  x: number;
  y: number;
  until?: number;
}

const SITE_PUDDLE_TINTS: Readonly<Record<BaseSiteId, PuddleSiteTint>> = {
  'den-1': {
    // DEN-1 hydraulic oil / amber sheen
    baseHex: '#D97706',
    sheenHex: '#FDE68A',
    opacity: 0.76,
    metalness: 0.34,
  },
  'slc-2': {
    // SLC-2 greenhouse water / botanical nutrient teal
    baseHex: '#0D9488',
    sheenHex: '#99F6E4',
    opacity: 0.68,
    metalness: 0.24,
  },
  'phx-3': {
    // PHX-3 cleanroom cyan cryo-coolant
    baseHex: '#06B6D4',
    sheenHex: '#BAE6FD',
    opacity: 0.72,
    metalness: 0.32,
  },
  'abq-4': {
    // ABQ-4 warm adobe terracotta glaze
    baseHex: '#C2410C',
    sheenHex: '#FDBA74',
    opacity: 0.74,
    metalness: 0.28,
  },
};

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * Resolve the regional spill fluid tint for a site ID (handles overflow shards like `den-4`
 * or `phx-6` via canonical base site ID resolution).
 */
export function puddleTintForSite(siteId?: string): PuddleSiteTint {
  const baseSite = getCanonicalBaseSiteId(getSiteTheme(siteId).id);
  return SITE_PUDDLE_TINTS[baseSite];
}

export interface PuddleUniforms {
  uTime: { value: number };
  uSheenColor: { value: THREE.Color };
}

/**
 * Instanced reflective spill puddle renderer with animated concentric UV ripple normal/specular
 * perturbation and site-themed fluid tints. Zero external assets and zero per-frame allocations.
 */
export class PuddleBatch3D {
  readonly mesh: THREE.InstancedMesh;
  readonly material: THREE.MeshStandardMaterial;
  readonly uniforms: PuddleUniforms;

  private readonly geo: THREE.BufferGeometry;
  private readonly alphaAttr: THREE.InstancedBufferAttribute;
  private readonly seedAttr: THREE.InstancedBufferAttribute;
  private readonly cap: number;

  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly p = new THREE.Vector3();
  private readonly s = new THREE.Vector3();
  private readonly c = new THREE.Color();

  private currentTint: PuddleSiteTint;
  private lastSiteKey = '';
  private n = 0;

  constructor(parent: THREE.Object3D, cap = 64) {
    this.cap = Math.max(1, cap);
    this.currentTint = puddleTintForSite('den-1');

    this.geo = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    this.alphaAttr = new THREE.InstancedBufferAttribute(new Float32Array(this.cap), 1);
    this.alphaAttr.setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('instanceAlpha', this.alphaAttr);

    this.seedAttr = new THREE.InstancedBufferAttribute(new Float32Array(this.cap), 1);
    this.seedAttr.setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('instanceSeed', this.seedAttr);

    this.uniforms = {
      uTime: { value: 0 },
      uSheenColor: { value: new THREE.Color(this.currentTint.sheenHex) },
    };

    this.material = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: PUDDLE_ROUGHNESS,
      metalness: this.currentTint.metalness,
      envMapIntensity: 1.35,
      transparent: true,
      opacity: 1,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -2,
      side: THREE.DoubleSide,
    });

    this.material.customProgramCacheKey = () => 'ff-puddle-ripple-std-v1';
    this.material.onBeforeCompile = (shader) => {
      shader.uniforms['uTime'] = this.uniforms.uTime;
      shader.uniforms['uSheenColor'] = this.uniforms.uSheenColor;

      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          [
            '#include <common>',
            'attribute float instanceAlpha;',
            'attribute float instanceSeed;',
            'varying vec2 vPuddleUv;',
            'varying float vPuddleAlpha;',
            'varying float vPuddleSeed;',
          ].join('\n'),
        )
        .replace(
          '#include <begin_vertex>',
          [
            '#include <begin_vertex>',
            'vPuddleUv = uv;',
            'vPuddleAlpha = instanceAlpha;',
            'vPuddleSeed = instanceSeed;',
          ].join('\n'),
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          [
            '#include <common>',
            'uniform float uTime;',
            'uniform vec3 uSheenColor;',
            'varying vec2 vPuddleUv;',
            'varying float vPuddleAlpha;',
            'varying float vPuddleSeed;',
          ].join('\n'),
        )
        .replace(
          '#include <color_fragment>',
          [
            '#include <color_fragment>',
            'vec2 puddleP = (vPuddleUv - 0.5) * 2.0;',
            'float puddleDist = length(puddleP);',
            'float puddleAng = atan(puddleP.y, puddleP.x);',
            'float puddleEdge = 0.78 + 0.10 * sin(puddleAng * 3.0 + vPuddleSeed * 6.2831) + 0.07 * cos(puddleAng * 5.0 - vPuddleSeed * 4.1);',
            'float puddleMask = 1.0 - smoothstep(puddleEdge - 0.14, puddleEdge, puddleDist);',
            'if (puddleMask <= 0.004) discard;',
            'float ripplePhase = puddleDist * 20.0 - uTime * 3.2 + vPuddleSeed * 6.2831;',
            'float rippleFalloff = exp(-puddleDist * 1.45);',
            'float rippleWave = sin(ripplePhase) * rippleFalloff;',
            'float puddleRim = smoothstep(puddleEdge - 0.28, puddleEdge - 0.04, puddleDist);',
            'diffuseColor.rgb = mix(diffuseColor.rgb, uSheenColor, clamp(puddleRim * 0.42 + max(0.0, rippleWave) * 0.26, 0.0, 0.65));',
            'diffuseColor.a *= puddleMask * vPuddleAlpha;',
          ].join('\n'),
        )
        .replace(
          '#include <roughnessmap_fragment>',
          [
            '#include <roughnessmap_fragment>',
            'roughnessFactor = clamp(roughnessFactor - abs(rippleWave) * 0.025, 0.03, 0.18);',
          ].join('\n'),
        )
        .replace(
          '#include <normal_fragment_maps>',
          [
            '#include <normal_fragment_maps>',
            'vec2 puddleRadDir = puddleDist > 0.001 ? puddleP / puddleDist : vec2(0.0);',
            'float rippleSlope = cos(ripplePhase) * rippleFalloff * 0.22;',
            'vec3 rippleGradW = vec3(puddleRadDir.x * rippleSlope, 0.0, puddleRadDir.y * rippleSlope);',
            'normal = normalize(normal + mat3(viewMatrix) * rippleGradW);',
          ].join('\n'),
        );
    };

    this.mesh = new THREE.InstancedMesh(this.geo, this.material, this.cap);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 1;
    this.mesh.setColorAt(0, this.c.set(1, 1, 1));
    this.mesh.count = 0;
    this.mesh.visible = false;
    parent.add(this.mesh);
  }

  /** Apply regional fluid sheen and metalness for `siteId`. */
  setSite(siteId?: string): PuddleSiteTint {
    const key = siteId ?? 'den-1';
    if (key !== this.lastSiteKey) {
      this.lastSiteKey = key;
      this.currentTint = puddleTintForSite(siteId);
      this.material.metalness = this.currentTint.metalness;
      this.uniforms.uSheenColor.value.set(this.currentTint.sheenHex);
    }
    return this.currentTint;
  }

  /** Advance ripple shader time (`uTime` seconds); strictly frozen when `reducedMotion` is true. */
  setTime(nowMs: number, reducedMotion: boolean): void {
    if (reducedMotion || !Number.isFinite(nowMs)) return;
    // Wrap modulo 3600s so GLSL trigonometric precision stays sharp over multi-hour shifts.
    this.uniforms.uTime.value = ((nowMs * 0.001) % 3600 + 3600) % 3600;
  }

  /** Scale puddle PMREM reflection intensity from `ShiftLightingState.envIntensity`. */
  setEnvIntensity(baseEnvIntensity: number): void {
    const v = Number.isFinite(baseEnvIntensity) ? Math.max(0, baseEnvIntensity) : 0.52;
    this.material.envMapIntensity = Math.max(0.65, v * 2.4);
  }

  begin(): void {
    this.n = 0;
  }

  /** Add one reflective puddle centered at grid tile `(gx, gy)` with given diameter (in tiles). */
  add(
    gx: number,
    gy: number,
    diameterTiles: number,
    hex = this.currentTint.baseHex,
    alpha = this.currentTint.opacity,
    seed = 0,
  ): void {
    if (this.n >= this.cap) return;
    const a = clamp01(alpha);
    if (a <= 0.005 || !(diameterTiles > 0)) return;

    const dM = diameterTiles * TILE_M;
    this.p.set(gx * TILE_M, PUDDLE_Y_M, gy * TILE_M);
    this.s.set(dM, 1, dM);
    this.m.compose(this.p, this.q, this.s);
    this.mesh.setMatrixAt(this.n, this.m);

    const [r, g, b] = parseColor(hex);
    this.mesh.setColorAt(this.n, this.c.setRGB(r, g, b, THREE.SRGBColorSpace));
    this.alphaAttr.setX(this.n, a);
    this.seedAttr.setX(this.n, Number.isFinite(seed) ? seed : 0);
    this.n++;
  }

  end(): void {
    this.mesh.count = this.n;
    this.mesh.visible = this.n > 0;
    if (this.n > 0) {
      this.mesh.instanceMatrix.needsUpdate = true;
      if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
      this.alphaAttr.needsUpdate = true;
      this.seedAttr.needsUpdate = true;
    }
  }

  /**
   * Convenience per-frame sync directly from `world.hazards ?? world.spills`.
   * Applies site palette, updates `uTime` (frozen under `reducedMotion`), and populates instances.
   */
  update(
    hazards: readonly PuddleHazardLike[],
    worldT: number,
    siteId: string | undefined,
    nowMs: number,
    reducedMotion: boolean,
  ): void {
    const tint = this.setSite(siteId);
    this.setTime(nowMs, reducedMotion);

    this.begin();
    for (let i = 0; i < hazards.length; i++) {
      const h = hazards[i]!;
      const left =
        h.until !== undefined && Number.isFinite(worldT)
          ? clamp01((h.until - worldT) / 30)
          : 1;
      const diameterTiles = 0.88 + 0.16 * left;
      const alpha = tint.opacity * (0.45 + 0.55 * left);
      const seed = ((h.id ?? i * 17 + h.x * 31 + h.y * 13) * 0.6180339887) % 1;
      this.add(h.x + 0.5, h.y + 0.5, diameterTiles, tint.baseHex, alpha, seed);
    }
    this.end();
  }

  clear(): void {
    this.n = 0;
    this.mesh.count = 0;
    this.mesh.visible = false;
  }

  dispose(): void {
    this.mesh.parent?.remove(this.mesh);
    this.geo.dispose();
    this.material.dispose();
    this.mesh.dispose();
  }
}
