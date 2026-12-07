/**
 * PBR-lite 3D material suite for unified Iso + Cab WebGL rendering.
 *
 * Every material preserves FreightFloor's signature graphic readability from `cabRenderer.ts`:
 * - Metre-scale instancing-aware **edge-ink** (`edges: true`) so 6 m rack uprights and 3 cm fork
 *   tips share the same crisp graphic outline weight.
 * - **Floor contact AO** (`smoothstep(0.0, 0.35, vWorldY)`) grounding objects cleanly onto the
 *   warehouse floor without floating.
 * - Per-instance colour modulation on `emissive` materials so amber beacons, crimson brake lights,
 *   warm-white headlights, cyan AGV strips, and green charger LEDs self-illuminate in their own
 *   palette colours and boost smoothly as `nightFactor` rises.
 */
import * as THREE from 'three';
import type { MaterialFinish } from '../render/types.js';

/** Default floor bump scale when a procedural grayscale bump texture is attached. */
export const FLOOR_BUMP_SCALE = 0.018;

/**
 * Base self-lit emissive intensity calibrated cleanly above the selective bloom threshold (`1.05`)
 * so bright headlights, laser guides, P0 rings, and PHX cleanroom strips catch crisp bloom while
 * diffuse daylight surfaces stay safely below threshold.
 */
export const BASE_EMISSIVE_INTENSITY = 1.12;

/** Additional twilight/dark-trial emissive boost scaled by `nightFactor` (`0..1`). */
export const TWILIGHT_EMISSIVE_GAIN = 1.48;

interface PatchedMaterialOptions {
  edges: boolean;
  roughness: number;
  metalness: number;
  envMapIntensity: number;
  transparent?: boolean;
  opacity?: number;
  emissiveTint?: boolean;
  emissiveIntensity?: number;
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * Create a `MeshStandardMaterial` patched with FreightFloor's instancing-aware metre-scale
 * edge-ink, floor contact AO, and optional per-instance emissive tinting.
 */
function createPatchedStandardMaterial(o: PatchedMaterialOptions): THREE.MeshStandardMaterial {
  const transparent = Boolean(o.transparent);
  const emissiveTint = Boolean(o.emissiveTint);

  const mat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: o.roughness,
    metalness: o.metalness,
    envMapIntensity: o.envMapIntensity,
    transparent,
    opacity: o.opacity ?? 1,
    depthWrite: !transparent,
    ...(emissiveTint
      ? {
          emissive: new THREE.Color(0xffffff),
          emissiveIntensity: o.emissiveIntensity ?? BASE_EMISSIVE_INTENSITY,
        }
      : {}),
  });

  const cacheKey = `ff-std-${o.edges ? 'e' : 'r'}-${transparent ? 't' : 'o'}-${emissiveTint ? 'em' : 'lit'}`;
  mat.customProgramCacheKey = () => cacheKey;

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

    let frag = sh.fragmentShader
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
                transparent
                  ? 'diffuseColor.a = mix(max(diffuseColor.a, 0.35), diffuseColor.a, smoothstep(0.004, 0.012, eMid));'
                  : '',
              ].join('\n')
            : '',
          'diffuseColor.rgb *= mix(0.68, 1.0, smoothstep(0.0, 0.35, vWorldY));',
        ].join('\n'),
      );

    if (emissiveTint) {
      frag = frag.replace(
        '#include <emissivemap_fragment>',
        [
          '#include <emissivemap_fragment>',
          '#if defined( USE_COLOR ) || defined( USE_COLOR_ALPHA )',
          'totalEmissiveRadiance *= vColor.rgb;',
          '#endif',
        ].join('\n'),
      );
    }

    sh.fragmentShader = frag;
  };

  return mat;
}

/**
 * Create a PBR warehouse floor `MeshStandardMaterial` that receives real directional shadows
 * and reads the procedural regional roughness & optional grayscale bump maps (`paintWarehouseFloor`)
 * for subtle concrete / cleanroom sheen and tactile expansion-joint / grate / hazard-edge relief.
 *
 * Caller owns disposal of the returned material and supplied textures.
 */
export function createFloorMaterial(
  colorTex: THREE.Texture,
  roughnessTex?: THREE.Texture | null,
  bumpTex?: THREE.Texture | null,
): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    color: 0xeef2f7,
    map: colorTex,
    roughnessMap: roughnessTex ?? null,
    roughness: roughnessTex ? 0.96 : 0.82,
    bumpMap: bumpTex ?? null,
    bumpScale: bumpTex ? FLOOR_BUMP_SCALE : 0,
    metalness: 0.02,
    envMapIntensity: 0.15,
  });
}

/**
 * Complete PBR-lite `MeshStandardMaterial` suite shared across static scenery, dynamic vehicles,
 * and own-cab geometry batches. Call `dispose()` on renderer teardown to free all materials.
 */
export class MaterialSuite {
  /** Matte boxes (pallets, cardboard/wood cargo, rubber trim). */
  readonly matte: THREE.MeshStandardMaterial;
  /** Satin boxes (racks, forklift bodies, dock trailers, offices). */
  readonly satin: THREE.MeshStandardMaterial;
  /** Metallic boxes (masts, fork blades, steel uprights, chrome cylinders). */
  readonly metal: THREE.MeshStandardMaterial;
  /** Self-lit emissive boxes (headlights, amber beacons, brake lamps, LED strips, charger screens). */
  readonly emissive: THREE.MeshStandardMaterial;

  /** Matte cylinders / wheels (tyres, rubber cones). */
  readonly roundMatte: THREE.MeshStandardMaterial;
  /** Satin cylinders (painted drums, stanchions). */
  readonly roundSatin: THREE.MeshStandardMaterial;
  /** Metallic cylinders (wheel hubs, hydraulic rods, metal drums). */
  readonly roundMetal: THREE.MeshStandardMaterial;
  /** Self-lit emissive cylinders (beacons, sensor lenses). */
  readonly roundEmissive: THREE.MeshStandardMaterial;

  /** Translucent edged boxes (see-through carried cargo / backrest in Cab View). */
  readonly glass: THREE.MeshStandardMaterial;
  /** Translucent rounded geometry (cylinders / wheels when semi-transparent). */
  readonly glassRound: THREE.MeshStandardMaterial;
  /** Ghosted own-truck cab hood: near-invisible faces (2.5%) with crisp 35% edge outlines. */
  readonly faint: THREE.MeshStandardMaterial;

  readonly byFinish: Readonly<Record<MaterialFinish, THREE.MeshStandardMaterial>>;
  readonly roundByFinish: Readonly<Record<MaterialFinish, THREE.MeshStandardMaterial>>;

  private readonly all: readonly THREE.MeshStandardMaterial[];
  private nightFactor = 0;

  constructor() {
    this.matte = createPatchedStandardMaterial({
      edges: true,
      roughness: 0.88,
      metalness: 0.04,
      envMapIntensity: 0.36,
    });
    this.satin = createPatchedStandardMaterial({
      edges: true,
      roughness: 0.50,
      metalness: 0.16,
      envMapIntensity: 0.55,
    });
    this.metal = createPatchedStandardMaterial({
      edges: true,
      roughness: 0.28,
      metalness: 0.62,
      envMapIntensity: 0.72,
    });
    this.emissive = createPatchedStandardMaterial({
      edges: true,
      roughness: 0.35,
      metalness: 0.08,
      envMapIntensity: 0.25,
      emissiveTint: true,
      emissiveIntensity: BASE_EMISSIVE_INTENSITY,
    });

    this.roundMatte = createPatchedStandardMaterial({
      edges: false,
      roughness: 0.88,
      metalness: 0.04,
      envMapIntensity: 0.36,
    });
    this.roundSatin = createPatchedStandardMaterial({
      edges: false,
      roughness: 0.50,
      metalness: 0.16,
      envMapIntensity: 0.55,
    });
    this.roundMetal = createPatchedStandardMaterial({
      edges: false,
      roughness: 0.28,
      metalness: 0.62,
      envMapIntensity: 0.72,
    });
    this.roundEmissive = createPatchedStandardMaterial({
      edges: false,
      roughness: 0.35,
      metalness: 0.08,
      envMapIntensity: 0.25,
      emissiveTint: true,
      emissiveIntensity: BASE_EMISSIVE_INTENSITY,
    });

    this.glass = createPatchedStandardMaterial({
      edges: true,
      roughness: 0.32,
      metalness: 0.06,
      envMapIntensity: 0.12,
      transparent: true,
      opacity: 0.4,
    });
    this.glassRound = createPatchedStandardMaterial({
      edges: false,
      roughness: 0.32,
      metalness: 0.06,
      envMapIntensity: 0.12,
      transparent: true,
      opacity: 0.4,
    });
    this.faint = createPatchedStandardMaterial({
      edges: true,
      roughness: 0.65,
      metalness: 0.04,
      envMapIntensity: 0.0,
      transparent: true,
      opacity: 0.025,
    });

    this.byFinish = {
      matte: this.matte,
      satin: this.satin,
      metal: this.metal,
      emissive: this.emissive,
    };
    this.roundByFinish = {
      matte: this.roundMatte,
      satin: this.roundSatin,
      metal: this.roundMetal,
      emissive: this.roundEmissive,
    };
    this.all = [
      this.matte,
      this.satin,
      this.metal,
      this.emissive,
      this.roundMatte,
      this.roundSatin,
      this.roundMetal,
      this.roundEmissive,
      this.glass,
      this.glassRound,
      this.faint,
    ];
  }

  /** Lookup the boxed or rounded material matching a `MaterialFinish` bucket. */
  get(finish: MaterialFinish, rounded = false): THREE.MeshStandardMaterial {
    return rounded ? this.roundByFinish[finish] : this.byFinish[finish];
  }

  /** Smoothly boost self-lit emissive materials (lamps, beacons, LEDs) above bloom threshold as twilight deepens. */
  setNightFactor(n: number): void {
    const nf = clamp01(n);
    this.nightFactor = nf;
    const boost = BASE_EMISSIVE_INTENSITY + nf * TWILIGHT_EMISSIVE_GAIN;
    this.emissive.emissiveIntensity = boost;
    this.roundEmissive.emissiveIntensity = boost;
  }

  getNightFactor(): number {
    return this.nightFactor;
  }

  /** Scale PMREM environment reflections across the suite from `ShiftLightingState.envIntensity`. */
  setEnvIntensity(baseIntensity: number): void {
    const v = Number.isFinite(baseIntensity) ? Math.max(0, baseIntensity) : 0.55;
    this.matte.envMapIntensity = v * 0.65;
    this.roundMatte.envMapIntensity = v * 0.65;
    this.satin.envMapIntensity = v;
    this.roundSatin.envMapIntensity = v;
    this.metal.envMapIntensity = v * 1.3;
    this.roundMetal.envMapIntensity = v * 1.3;
    this.emissive.envMapIntensity = v * 0.45;
    this.roundEmissive.envMapIntensity = v * 0.45;
    this.glass.envMapIntensity = v * 0.2;
    this.glassRound.envMapIntensity = v * 0.2;
  }

  /** Convenience factory delegating to `createFloorMaterial` (caller owns returned material). */
  createFloorMaterial(
    colorTex: THREE.Texture,
    roughnessTex?: THREE.Texture | null,
    bumpTex?: THREE.Texture | null,
  ): THREE.MeshStandardMaterial {
    return createFloorMaterial(colorTex, roughnessTex, bumpTex);
  }

  dispose(): void {
    for (const m of this.all) m.dispose();
  }
}
