/**
 * PBR 3D material suite for unified Iso + Chase + Cab WebGL rendering.
 *
 * Delivers high-contrast tactile surface realism without external textures:
 * - **Clearcoat automotive satin & glass (`MeshPhysicalMaterial`)** so forklift hoods, painted
 *   racks, semi-truck trailers, and cab glass catch crisp HDR overhead skylight reflections.
 * - **Physically-based edge-wear & bevel catch**: matte props keep a crisp graphic crevice edge,
 *   while painted satin & metallic steel get subtle organic worn/chipped specular rim highlights.
 * - **World-space procedural micro-grain & roughness breakup**: breaks up flat solid surfaces on
 *   concrete, corrugated cartons, brushed steel, and painted metal with zero UV authoring.
 * - **Lower-chassis warehouse grime & floor contact AO** (`smoothstep(0.0, 0.35, vWorldY)`):
 *   grounds vehicles, racks, and pallets with realistic floor-level concrete dust + crevice depth.
 * - **Per-instance emissive tinting** scaling smoothly above the selective bloom threshold as
 *   `nightFactor` rises.
 */
import * as THREE from 'three';
import type { MaterialFinish } from '../render/types.js';
import { createPbrDetailTextures, type PbrDetailTextures } from './pbrAtlas.js';

/** Default floor bump scale when a procedural grayscale bump texture is attached. */
export const FLOOR_BUMP_SCALE = 0.022;

/**
 * Base self-lit emissive intensity calibrated cleanly above the selective bloom threshold (`1.05`)
 * so bright headlights, laser guides, P0 rings, and PHX cleanroom strips catch crisp bloom while
 * diffuse daylight surfaces stay safely below threshold.
 */
export const BASE_EMISSIVE_INTENSITY = 1.42;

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
  /** Use `MeshPhysicalMaterial` with automotive/glass clearcoat sheen. */
  clearcoat?: number;
  clearcoatRoughness?: number;
  /** Organic worn/chipped specular rim along sharp box chamfers (`0` = matte ink, `>0` = metallic edge wear). */
  edgeWear?: number;
  /** World-space micro-grain & roughness breakup amplitude (`0..1`). */
  microDetail?: number;
  /** Lower-chassis floor dust & grime intensity (`0..1`, applied over `vWorldY = 0..0.48 m`). */
  grimeStrength?: number;
  /** Optional tileable micro-bump map from `pbrAtlas.ts`. */
  bumpMap?: THREE.Texture | null;
  bumpScale?: number;
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * Create a `MeshStandardMaterial` (or `MeshPhysicalMaterial` subclass when clearcoat is set)
 * patched with instancing-aware world-space micro-detail, physically-based edge-wear, lower-chassis
 * floor grime + contact AO, and optional per-instance emissive tinting.
 */
function createPatchedStandardMaterial(o: PatchedMaterialOptions): THREE.MeshStandardMaterial {
  const transparent = Boolean(o.transparent);
  const emissiveTint = Boolean(o.emissiveTint);
  const usePhysical = (o.clearcoat ?? 0) > 0;
  const edgeWear = clamp01(o.edgeWear ?? 0);
  const microDetail = clamp01(o.microDetail ?? 0);
  const grimeStrength = clamp01(o.grimeStrength ?? 0);

  const baseParams: THREE.MeshStandardMaterialParameters = {
    color: 0xffffff,
    roughness: o.roughness,
    metalness: o.metalness,
    envMapIntensity: o.envMapIntensity,
    bumpMap: o.bumpMap ?? null,
    bumpScale: o.bumpMap ? (o.bumpScale ?? 0.012) : 0,
    transparent,
    opacity: o.opacity ?? 1,
    depthWrite: !transparent,
    ...(emissiveTint
      ? {
          emissive: new THREE.Color(0xffffff),
          emissiveIntensity: o.emissiveIntensity ?? BASE_EMISSIVE_INTENSITY,
        }
      : {}),
  };

  const mat: THREE.MeshStandardMaterial = usePhysical
    ? new THREE.MeshPhysicalMaterial({
        ...baseParams,
        clearcoat: o.clearcoat,
        clearcoatRoughness: o.clearcoatRoughness ?? 0.22,
        reflectivity: 0.72,
      })
    : new THREE.MeshStandardMaterial(baseParams);

  const wearTag = Math.round(edgeWear * 10);
  const microTag = Math.round(microDetail * 10);
  const grimeTag = Math.round(grimeStrength * 10);
  const cacheKey = `ff-pbr2-${usePhysical ? 'p' : 's'}-${o.edges ? 'e' : 'r'}-${transparent ? 't' : 'o'}-${emissiveTint ? 'em' : 'lit'}-w${wearTag}-m${microTag}-g${grimeTag}`;
  mat.customProgramCacheKey = () => cacheKey;

  mat.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader
      .replace(
        '#include <common>',
        '#include <common>\nvarying vec3 vBoxLocal;\nvarying vec3 vBoxScale;\nvarying vec3 vWorldPos;',
      )
      .replace(
        '#include <begin_vertex>',
        [
          '#include <begin_vertex>',
          'vBoxLocal = position;',
          '#ifdef USE_INSTANCING',
          'vBoxScale = vec3(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz), length(instanceMatrix[2].xyz));',
          'vWorldPos = (modelMatrix * instanceMatrix * vec4(position, 1.0)).xyz;',
          '#else',
          'vBoxScale = vec3(1.0);',
          'vWorldPos = (modelMatrix * vec4(position, 1.0)).xyz;',
          '#endif',
        ].join('\n'),
      );

    let frag = sh.fragmentShader
      .replace(
        '#include <common>',
        [
          '#include <common>',
          'varying vec3 vBoxLocal;',
          'varying vec3 vBoxScale;',
          'varying vec3 vWorldPos;',
          'float ffHash31(vec3 p) {',
          '  p = fract(p * vec3(0.1031, 0.1030, 0.0973));',
          '  p += dot(p, p.yxz + 33.33);',
          '  return fract((p.x + p.y) * p.z);',
          '}',
          'float ffNoise3(vec3 p) {',
          '  vec3 i = floor(p);',
          '  vec3 f = fract(p);',
          '  f = f * f * (3.0 - 2.0 * f);',
          '  float n000 = ffHash31(i + vec3(0.0, 0.0, 0.0));',
          '  float n100 = ffHash31(i + vec3(1.0, 0.0, 0.0));',
          '  float n010 = ffHash31(i + vec3(0.0, 1.0, 0.0));',
          '  float n110 = ffHash31(i + vec3(1.0, 1.0, 0.0));',
          '  float n001 = ffHash31(i + vec3(0.0, 0.0, 1.0));',
          '  float n101 = ffHash31(i + vec3(1.0, 0.0, 1.0));',
          '  float n011 = ffHash31(i + vec3(0.0, 1.0, 1.0));',
          '  float n111 = ffHash31(i + vec3(1.0, 1.0, 1.0));',
          '  float nx00 = mix(n000, n100, f.x);',
          '  float nx10 = mix(n010, n110, f.x);',
          '  float nx01 = mix(n001, n101, f.x);',
          '  float nx11 = mix(n011, n111, f.x);',
          '  float nxy0 = mix(nx00, nx10, f.y);',
          '  float nxy1 = mix(nx01, nx11, f.y);',
          '  return mix(nxy0, nxy1, f.z);',
          '}',
        ].join('\n'),
      )
      .replace(
        '#include <color_fragment>',
        [
          '#include <color_fragment>',
          'float ffWorldY = vWorldPos.y;',
          'float ffGrain = ffNoise3(vWorldPos * 3.8);',
          'float ffFine = ffNoise3(vWorldPos * 14.5 + 7.1);',
          'float ffEdgeFactor = 0.0;',
          o.edges
            ? [
                'vec3 dEdge = (0.5 - abs(vBoxLocal)) * vBoxScale;',
                'float eMn = min(dEdge.x, min(dEdge.y, dEdge.z));',
                'float eMx = max(dEdge.x, max(dEdge.y, dEdge.z));',
                'float eMid = dEdge.x + dEdge.y + dEdge.z - eMn - eMx;',
                'float eInk = smoothstep(0.007, 0.028, eMid);',
                'ffEdgeFactor = 1.0 - eInk;',
                edgeWear > 0.01
                  ? [
                      // Painted satin / steel: organic chipped/burnished bevel edge catch + delicate micro-crevice.
                      `float ffWearMask = ffEdgeFactor * smoothstep(0.32, 0.78, ffGrain * 0.65 + ffFine * 0.35) * ${(edgeWear * 0.38).toFixed(3)};`,
                      'float ffCrevice = smoothstep(0.004, 0.016, eMid);',
                      'diffuseColor.rgb *= mix(0.84, 1.0, ffCrevice);',
                      'diffuseColor.rgb = mix(diffuseColor.rgb, mix(diffuseColor.rgb * 1.28 + vec3(0.05), vec3(0.76, 0.80, 0.85), 0.32), ffWearMask);',
                    ].join('\n')
                  : 'diffuseColor.rgb *= mix(0.74, 1.0, eInk);',
                transparent
                  ? 'diffuseColor.a = mix(max(diffuseColor.a, 0.35), diffuseColor.a, smoothstep(0.004, 0.012, eMid));'
                  : '',
              ].join('\n')
            : '',
          microDetail > 0.01
            ? `diffuseColor.rgb *= 1.0 + ((ffGrain * 0.6 + ffFine * 0.4) - 0.5) * ${(microDetail * 0.14).toFixed(3)};`
            : '',
          grimeStrength > 0.01
            ? [
                // Warm concrete dust + splash grime near floor level (0..0.46 m), modulated by noise.
                'float ffLowMask = (1.0 - smoothstep(0.02, 0.46, ffWorldY)) * smoothstep(0.24, 0.82, ffGrain * 0.7 + ffFine * 0.3);',
                `diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.29, 0.31, 0.33), ffLowMask * ${(grimeStrength * 0.34).toFixed(3)});`,
              ].join('\n')
            : '',
          // Grounded floor-contact ambient occlusion.
          'diffuseColor.rgb *= mix(0.60, 1.0, smoothstep(0.0, 0.36, ffWorldY));',
        ].join('\n'),
      );

    if (!emissiveTint && (microDetail > 0.01 || edgeWear > 0.01 || grimeStrength > 0.01)) {
      frag = frag.replace(
        '#include <roughnessmap_fragment>',
        [
          '#include <roughnessmap_fragment>',
          microDetail > 0.01
            ? `roughnessFactor += ((ffGrain * 0.65 + ffFine * 0.35) - 0.5) * ${(microDetail * 0.22).toFixed(3)};`
            : '',
          edgeWear > 0.01
            ? `roughnessFactor -= ffEdgeFactor * smoothstep(0.35, 0.78, ffGrain) * ${(edgeWear * 0.22).toFixed(3)};`
            : '',
          grimeStrength > 0.01
            ? `roughnessFactor += (1.0 - smoothstep(0.02, 0.42, ffWorldY)) * ffGrain * ${(grimeStrength * 0.18).toFixed(3)};`
            : '',
          'roughnessFactor = clamp(roughnessFactor, 0.06, 0.98);',
        ].join('\n'),
      );
    }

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
 * Create a PBR warehouse floor `MeshPhysicalMaterial` (subclass of `MeshStandardMaterial`) that
 * receives real directional shadows and reads procedural regional roughness & bump maps
 * (`paintWarehouseFloor`) with subtle epoxy clearcoat sheen catching HDR overhead skylight glints.
 *
 * Caller owns disposal of the returned material and supplied textures.
 */
export function createFloorMaterial(
  colorTex: THREE.Texture,
  roughnessTex?: THREE.Texture | null,
  bumpTex?: THREE.Texture | null,
): THREE.MeshStandardMaterial {
  return new THREE.MeshPhysicalMaterial({
    color: 0xd9e1ec,
    map: colorTex,
    roughnessMap: roughnessTex ?? null,
    roughness: roughnessTex ? 0.94 : 0.80,
    bumpMap: bumpTex ?? null,
    bumpScale: bumpTex ? FLOOR_BUMP_SCALE : 0,
    metalness: 0.03,
    envMapIntensity: 0.36,
    clearcoat: 0.16,
    clearcoatRoughness: 0.38,
    clearcoatRoughnessMap: roughnessTex ?? null,
    reflectivity: 0.62,
  });
}

/**
 * Complete PBR `MeshStandardMaterial` / `MeshPhysicalMaterial` suite shared across static scenery,
 * dynamic vehicles, and own-cab geometry batches. Call `dispose()` on renderer teardown.
 */
export class MaterialSuite {
  /** Matte boxes (pallets, cardboard/wood cargo, rubber trim). */
  readonly matte: THREE.MeshStandardMaterial;
  /** Satin clearcoated boxes (racks, forklift bodies, dock trailers, offices). */
  readonly satin: THREE.MeshStandardMaterial;
  /** Metallic boxes (masts, fork blades, steel uprights, chrome cylinders). */
  readonly metal: THREE.MeshStandardMaterial;
  /** Self-lit emissive boxes (headlights, amber beacons, brake lamps, LED strips, charger screens). */
  readonly emissive: THREE.MeshStandardMaterial;

  /** Matte cylinders / wheels (tyres, rubber cones). */
  readonly roundMatte: THREE.MeshStandardMaterial;
  /** Satin clearcoated cylinders (painted drums, stanchions). */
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
  private readonly detailTextures: PbrDetailTextures;
  private nightFactor = 0;

  constructor() {
    this.detailTextures = createPbrDetailTextures();
    this.matte = createPatchedStandardMaterial({
      edges: true,
      roughness: 0.88,
      metalness: 0.04,
      envMapIntensity: 0.42,
      edgeWear: 0,
      microDetail: 0.72,
      grimeStrength: 0.65,
      bumpMap: this.detailTextures.matteBump,
      bumpScale: 0.016,
    });
    this.satin = createPatchedStandardMaterial({
      edges: true,
      roughness: 0.50,
      metalness: 0.16,
      envMapIntensity: 0.72,
      clearcoat: 0.42,
      clearcoatRoughness: 0.24,
      edgeWear: 0.55,
      microDetail: 0.48,
      grimeStrength: 0.75,
      bumpMap: this.detailTextures.satinBump,
      bumpScale: 0.010,
    });
    this.metal = createPatchedStandardMaterial({
      edges: true,
      roughness: 0.28,
      metalness: 0.62,
      envMapIntensity: 0.96,
      edgeWear: 0.85,
      microDetail: 0.55,
      grimeStrength: 0.55,
      bumpMap: this.detailTextures.metalBump,
      bumpScale: 0.014,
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
      envMapIntensity: 0.42,
      microDetail: 0.75,
      grimeStrength: 0.75,
    });
    this.roundSatin = createPatchedStandardMaterial({
      edges: false,
      roughness: 0.50,
      metalness: 0.16,
      envMapIntensity: 0.72,
      clearcoat: 0.38,
      clearcoatRoughness: 0.26,
      microDetail: 0.42,
      grimeStrength: 0.65,
    });
    this.roundMetal = createPatchedStandardMaterial({
      edges: false,
      roughness: 0.28,
      metalness: 0.62,
      envMapIntensity: 0.98,
      microDetail: 0.45,
      grimeStrength: 0.45,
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
      roughness: 0.24,
      metalness: 0.08,
      envMapIntensity: 0.55,
      clearcoat: 0.85,
      clearcoatRoughness: 0.08,
      transparent: true,
      opacity: 0.4,
    });
    this.glassRound = createPatchedStandardMaterial({
      edges: false,
      roughness: 0.24,
      metalness: 0.08,
      envMapIntensity: 0.55,
      clearcoat: 0.85,
      clearcoatRoughness: 0.08,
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
    const v = Number.isFinite(baseIntensity) ? Math.max(0, baseIntensity) : 0.72;
    this.matte.envMapIntensity = v * 0.58;
    this.roundMatte.envMapIntensity = v * 0.58;
    this.satin.envMapIntensity = v * 1.05;
    this.roundSatin.envMapIntensity = v * 1.05;
    this.metal.envMapIntensity = v * 1.48;
    this.roundMetal.envMapIntensity = v * 1.48;
    this.emissive.envMapIntensity = v * 0.45;
    this.roundEmissive.envMapIntensity = v * 0.45;
    this.glass.envMapIntensity = v * 0.85;
    this.glassRound.envMapIntensity = v * 0.85;
  }

  /** Convenience factory delegating to `createFloorMaterial` (caller owns returned material). */
  createFloorMaterial(
    colorTex: THREE.Texture,
    roughnessTex?: THREE.Texture | null,
    bumpTex?: THREE.Texture | null,
  ): THREE.MeshStandardMaterial {
    return createFloorMaterial(colorTex, roughnessTex, bumpTex);
  }

  refreshTextures(): void {
    if (this.detailTextures.matteBump) this.detailTextures.matteBump.needsUpdate = true;
    if (this.detailTextures.satinBump) this.detailTextures.satinBump.needsUpdate = true;
    if (this.detailTextures.metalBump) this.detailTextures.metalBump.needsUpdate = true;
  }

  dispose(): void {
    for (const m of this.all) m.dispose();
    this.detailTextures.dispose();
  }
}
