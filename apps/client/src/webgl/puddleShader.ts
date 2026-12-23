/**
 * GPU-instanced reflective, animated spill puddles (`PuddleBatch3D`) for unified Iso + Chase + Cab:
 * - Floats cleanly at `y = 0.011 m` with `polygonOffset` so puddles never z-fight the floor mesh.
 * - Low PBR roughness (`0.07`) + subtle metalness & high PMREM `envMapIntensity` catches overhead
 *   skylight strip reflections.
 * - Real-time **`y = 0` planar reflection sampling** distorted by concentric UV ripple normals and
 *   weighted by Schlick Fresnel so puddles genuinely reflect forklifts, racks, and glowing beacons.
 * - **Interactive vehicle puddle wakes (`uWakePos[8]`)**: nearby moving forklifts trigger expanding
 *   concentric splash rings across the puddle surface (frozen when `reducedMotion === true`).
 * - Site-themed fluid palettes (`puddleTintForSite`): DEN-1 oil/amber sheen, SLC-2 greenhouse
 *   water/nutrient teal, PHX-3 cyan cryo-coolant, ABQ-4 terracotta glaze.
 */
import * as THREE from 'three';
import { getCanonicalBaseSiteId, type BaseSiteId } from '@warehouse/protocol';
import { getSiteTheme } from '@warehouse/sim';
import { parseColor } from '../fpv/boxSink.js';
import { TILE_M } from '../render/liftGeometry.js';
import type { PlanarReflectionUniforms } from './planarReflections.js';

export const PUDDLE_Y_M = 0.011;
export const PUDDLE_ROUGHNESS = 0.07;
export const MAX_PUDDLE_WAKES = 8;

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

export interface PuddleWakeSource {
  /** Vehicle grid X coordinate (tiles). */
  x: number;
  /** Vehicle grid Y coordinate (tiles). */
  y: number;
  /** Signed or unsigned speed (tiles/game-min). */
  speed: number;
}

const SITE_PUDDLE_TINTS: Readonly<Record<BaseSiteId, PuddleSiteTint>> = {
  'den-1': {
    // DEN-1 dark glossy hydraulic oil slick with warm petrol-amber specular sheen
    baseHex: '#1E293B',
    sheenHex: '#FCD34D',
    opacity: 0.84,
    metalness: 0.48,
  },
  'slc-2': {
    // SLC-2 dark-slate greenhouse water mirror with crisp cool-teal meniscus sheen
    baseHex: '#0F4C5C',
    sheenHex: '#99F6E4',
    opacity: 0.78,
    metalness: 0.42,
  },
  'phx-3': {
    // PHX-3 cleanroom liquid cryo-coolant mirror with icy cyan rim sheen
    baseHex: '#0E4F6B',
    sheenHex: '#BAE6FD',
    opacity: 0.82,
    metalness: 0.46,
  },
  'abq-4': {
    // ABQ-4 wet mineral clay glaze with warm sunlit amber specular rim
    baseHex: '#432818',
    sheenHex: '#FDBA74',
    opacity: 0.82,
    metalness: 0.40,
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
  uWakePos: { value: THREE.Vector4[] };
  uPlanarTex: { value: THREE.Texture | null };
  uPlanarEnabled: { value: number };
  uPlanarViewport: { value: THREE.Vector2 };
}

/**
 * Instanced reflective spill puddle renderer with animated concentric UV ripple normal/specular
 * perturbation, interactive forklift wake rings, real-time `y = 0` planar reflections, and
 * site-themed fluid tints. Zero external assets and zero per-frame allocations.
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
  private activeWakeCount = 0;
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

    const wakeArr: THREE.Vector4[] = [];
    for (let i = 0; i < MAX_PUDDLE_WAKES; i++) wakeArr.push(new THREE.Vector4(0, 0, 0, 0));

    this.uniforms = {
      uTime: { value: 0 },
      uSheenColor: { value: new THREE.Color(this.currentTint.sheenHex) },
      uWakePos: { value: wakeArr },
      uPlanarTex: { value: null },
      uPlanarEnabled: { value: 0 },
      uPlanarViewport: { value: new THREE.Vector2(1280, 720) },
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

    this.material.customProgramCacheKey = () => 'ff-puddle-ripple-std-v2';
    this.material.onBeforeCompile = (shader) => {
      shader.uniforms['uTime'] = this.uniforms.uTime;
      shader.uniforms['uSheenColor'] = this.uniforms.uSheenColor;
      shader.uniforms['uWakePos'] = this.uniforms.uWakePos;
      shader.uniforms['uPlanarTex'] = this.uniforms.uPlanarTex;
      shader.uniforms['uPlanarEnabled'] = this.uniforms.uPlanarEnabled;
      shader.uniforms['uPlanarViewport'] = this.uniforms.uPlanarViewport;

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
            'varying vec3 vPuddleWorldPos;',
          ].join('\n'),
        )
        .replace(
          '#include <begin_vertex>',
          [
            '#include <begin_vertex>',
            'vPuddleUv = uv;',
            'vPuddleAlpha = instanceAlpha;',
            'vPuddleSeed = instanceSeed;',
            '#ifdef USE_INSTANCING',
            'vPuddleWorldPos = (modelMatrix * instanceMatrix * vec4(position, 1.0)).xyz;',
            '#else',
            'vPuddleWorldPos = (modelMatrix * vec4(position, 1.0)).xyz;',
            '#endif',
          ].join('\n'),
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          [
            '#include <common>',
            'uniform float uTime;',
            'uniform vec3 uSheenColor;',
            `uniform vec4 uWakePos[${MAX_PUDDLE_WAKES}];`,
            'uniform sampler2D uPlanarTex;',
            'uniform float uPlanarEnabled;',
            'uniform vec2 uPlanarViewport;',
            'varying vec2 vPuddleUv;',
            'varying float vPuddleAlpha;',
            'varying float vPuddleSeed;',
            'varying vec3 vPuddleWorldPos;',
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
            // Interactive vehicle wake shockwave rings driven by nearby moving forklifts.
            'float wakeWave = 0.0;',
            'vec2 wakeGrad = vec2(0.0);',
            `for (int wi = 0; wi < ${MAX_PUDDLE_WAKES}; wi++) {`,
            '  vec4 wk = uWakePos[wi];',
            '  if (wk.w > 0.01) {',
            '    vec2 dW = vPuddleWorldPos.xz - wk.xy;',
            '    float distW = length(dW);',
            '    if (distW < 2.6) {',
            '      float wEnv = exp(-distW * 1.4) * wk.z;',
            '      float wPhase = distW * 15.0 - uTime * 8.5;',
            '      wakeWave += sin(wPhase) * wEnv;',
            '      vec2 wDir = distW > 0.001 ? dW / distW : vec2(0.0);',
            '      wakeGrad += wDir * (cos(wPhase) * wEnv * 0.34);',
            '    }',
            '  }',
            '}',
            'float totalWave = rippleWave + wakeWave * 0.85;',
            'float puddleRim = smoothstep(puddleEdge - 0.28, puddleEdge - 0.04, puddleDist);',
            'diffuseColor.rgb = mix(diffuseColor.rgb, uSheenColor, clamp(puddleRim * 0.42 + max(0.0, totalWave) * 0.30, 0.0, 0.72));',
            'diffuseColor.a *= puddleMask * vPuddleAlpha;',
          ].join('\n'),
        )
        .replace(
          '#include <roughnessmap_fragment>',
          [
            '#include <roughnessmap_fragment>',
            'roughnessFactor = clamp(roughnessFactor - abs(totalWave) * 0.028, 0.025, 0.18);',
          ].join('\n'),
        )
        .replace(
          '#include <normal_fragment_maps>',
          [
            '#include <normal_fragment_maps>',
            'vec2 puddleRadDir = puddleDist > 0.001 ? puddleP / puddleDist : vec2(0.0);',
            'float rippleSlope = cos(ripplePhase) * rippleFalloff * 0.22;',
            'vec3 rippleGradW = vec3(puddleRadDir.x * rippleSlope + wakeGrad.x, 0.0, puddleRadDir.y * rippleSlope + wakeGrad.y);',
            'normal = normalize(normal + mat3(viewMatrix) * rippleGradW);',
          ].join('\n'),
        )
        .replace(
          '#include <dithering_fragment>',
          [
            'if (uPlanarEnabled > 0.5) {',
            '  vec2 pScreenUv = gl_FragCoord.xy / max(uPlanarViewport, vec2(1.0));',
            '  vec2 pReflUv = vec2(pScreenUv.x, 1.0 - pScreenUv.y) + rippleGradW.xz * 0.032;',
            '  vec3 pRefl = texture2D(uPlanarTex, clamp(pReflUv, 0.002, 0.998)).rgb;',
            '  vec3 pViewV = normalize(cameraPosition - vPuddleWorldPos);',
            '  float pFresnel = 0.46 + 0.50 * pow(1.0 - clamp(abs(pViewV.y), 0.0, 1.0), 2.0);',
            '  // Dark wet concrete meniscus ring around outer edge + crisp mirror interior.',
            '  float wetEdge = smoothstep(puddleEdge - 0.16, puddleEdge - 0.02, puddleDist);',
            '  vec3 mirrorCol = pRefl * mix(vec3(0.95), uSheenColor, 0.14) + uSheenColor * max(0.0, totalWave) * 0.24;',
            '  gl_FragColor.rgb = mix(gl_FragColor.rgb, mirrorCol, clamp(pFresnel * (1.0 - wetEdge * 0.45), 0.35, 0.88));',
            '}',
            '#include <dithering_fragment>',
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

  /** Bind shared `PlanarReflectionPass` uniforms so puddles sample live `y = 0` mirror reflections. */
  bindPlanarReflection(planar: PlanarReflectionUniforms): void {
    this.uniforms.uPlanarTex = planar.uPlanarTex;
    this.uniforms.uPlanarEnabled = planar.uPlanarEnabled;
    this.uniforms.uPlanarViewport = planar.uPlanarViewport;
  }

  /** Number of active forklift wake sources uploaded on the last `setWakeSources` call. */
  getActiveWakeCount(): number {
    return this.activeWakeCount;
  }

  /** Upload up to `MAX_PUDDLE_WAKES` active vehicles driving near puddles for interactive splash wakes. */
  setWakeSources(
    hazards: readonly PuddleHazardLike[],
    vehicles: readonly PuddleWakeSource[] | undefined,
    reducedMotion: boolean,
  ): number {
    const arr = this.uniforms.uWakePos.value;
    for (let i = 0; i < MAX_PUDDLE_WAKES; i++) arr[i]!.set(0, 0, 0, 0);
    if (reducedMotion || !vehicles || vehicles.length === 0 || hazards.length === 0) {
      this.activeWakeCount = 0;
      return 0;
    }

    let count = 0;
    for (let i = 0; i < vehicles.length && count < MAX_PUDDLE_WAKES; i++) {
      const v = vehicles[i]!;
      const spd = Math.abs(v.speed);
      if (spd < 0.25) continue;
      // Only spend a wake slot when the vehicle is close enough to disturb at least one spill.
      let near = false;
      for (let h = 0; h < hazards.length; h++) {
        const hz = hazards[h]!;
        const dx = v.x - (hz.x + 0.5);
        const dy = v.y - (hz.y + 0.5);
        if (dx * dx + dy * dy <= 4.0) {
          near = true;
          break;
        }
      }
      if (!near) continue;
      const strength = clamp01(spd / 3.8);
      arr[count]!.set(v.x * TILE_M, v.y * TILE_M, 0.35 + strength * 0.65, 1);
      count++;
    }
    this.activeWakeCount = count;
    return count;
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
    const v = Number.isFinite(baseEnvIntensity) ? Math.max(0, baseEnvIntensity) : 0.64;
    this.material.envMapIntensity = Math.max(0.75, v * 2.5);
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
   * Applies site palette, updates `uTime` & optional vehicle wakes, and populates instances.
   */
  update(
    hazards: readonly PuddleHazardLike[],
    worldT: number,
    siteId: string | undefined,
    nowMs: number,
    reducedMotion: boolean,
    wakeSources?: readonly PuddleWakeSource[],
  ): void {
    const tint = this.setSite(siteId);
    this.setTime(nowMs, reducedMotion);
    this.setWakeSources(hazards, wakeSources, reducedMotion);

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
    this.activeWakeCount = 0;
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
