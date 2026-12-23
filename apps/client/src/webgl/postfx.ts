/**
 * Cinematic WebGL2 post-processing pipeline for FreightFloor's unified Iso + Chase + Cab renderer:
 * - `THREE.AgXToneMapping` (`toneMappingExposure = 0.88`) applied cleanly in both composer and
 *   direct bypass modes so color/contrast stays consistent regardless of post-FX settings.
 * - `EffectComposer` (HalfFloat linear HDR buffers with WebGL2 MSAA when available).
 * - `RenderPass` -> half-res `FilteredGTAOPass` (Ground-Truth Ambient Occlusion + bilateral
 *   Poisson denoise skipping transparent/non-occluding VFX layers) -> half-res selective
 *   `UnrealBloomPass` (`threshold: 1.05`, `strength: 0.28`, `radius: 0.35`) -> combined regional
 *   filmic color grading + subtle permanent lens vignette + micro-grain + boost radial speed-blur
 *   & chromatic aberration `ShaderPass` -> `OutputPass` (AgX + sRGB transfer).
 * - Cleanly bypasses the composer (direct `gl.render` with AgX) when `postFxEnabled === false`,
 *   `reducedMotion === true`, or composer initialization/rendering fails.
 * - Supports `resize(w, h, dpr)`, `rebuild()` after `webglcontextrestored`, and full `dispose()`
 *   with zero leaked render targets or pass materials.
 */
import * as THREE from 'three';
import { getCanonicalBaseSiteId, type BaseSiteId } from '@warehouse/protocol';
import { getSiteTheme } from '@warehouse/sim';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { FXAAPass } from 'three/examples/jsm/postprocessing/FXAAPass.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import type { GraphicsQuality } from '../render/types.js';

export const DEFAULT_POSTFX_EXPOSURE = 0.88;
export const DEFAULT_BLOOM_THRESHOLD = 1.28;
export const DEFAULT_BLOOM_STRENGTH = 0.26;
export const DEFAULT_BLOOM_RADIUS = 0.34;
export const DEFAULT_GTAO_INTENSITY = 0.62;

/** Minimum full-res input dimension fed to UnrealBloomPass so its half-res 5-mip chain stays >= 1 px. */
const MIN_BLOOM_INPUT_RES = 64;
/** Minimum half-res GTAO dimension. */
const MIN_GTAO_RES = 128;

export interface SiteColorGrade {
  /** Cool/warm shadow lift RGB bias (additive in linear space, small magnitude). */
  shadowLift: [number, number, number];
  /** Highlight gain RGB multiplier (linear). */
  highlightGain: [number, number, number];
  /** Filmic S-curve contrast (`1.0` = neutral, `>1.0` = punchier). */
  contrast: number;
  /** Saturation multiplier (`1.0` = neutral). */
  saturation: number;
  /** Subtle permanent cinema corner vignette (`0..0.3`). */
  vignette: number;
  /** Subtle micro-grain amplitude to break smooth gradient banding (`0..0.03`). */
  grain: number;
  /** Boost rim accent hex (`0xrrggbb`). */
  boostTintHex: number;
}

const SITE_COLOR_GRADES: Readonly<Record<BaseSiteId, SiteColorGrade>> = {
  // DEN-1: Crisp industrial steel shadows + warm amber highlight polish
  'den-1': {
    shadowLift: [-0.006, -0.002, 0.008],
    highlightGain: [1.03, 1.01, 0.98],
    contrast: 1.065,
    saturation: 1.07,
    vignette: 0.11,
    grain: 0.009,
    boostTintHex: 0x38bdf8,
  },
  // SLC-2: Sunlit botanical emerald-gold vibrancy + cool glasshouse shadows
  'slc-2': {
    shadowLift: [-0.007, 0.003, 0.005],
    highlightGain: [1.04, 1.02, 0.96],
    contrast: 1.055,
    saturation: 1.09,
    vignette: 0.10,
    grain: 0.008,
    boostTintHex: 0x34d399,
  },
  // PHX-3: High-contrast cleanroom cyan-steel shadows + razor-crisp white highlights
  'phx-3': {
    shadowLift: [-0.008, 0.002, 0.012],
    highlightGain: [0.99, 1.02, 1.05],
    contrast: 1.08,
    saturation: 1.06,
    vignette: 0.12,
    grain: 0.007,
    boostTintHex: 0x22d3ee,
  },
  // ABQ-4: Iconic warm Southwest desert ochre/gold highlights + deep turquoise shadow contrast
  'abq-4': {
    shadowLift: [-0.006, 0.003, 0.009],
    highlightGain: [1.06, 1.01, 0.93],
    contrast: 1.075,
    saturation: 1.10,
    vignette: 0.12,
    grain: 0.011,
    boostTintHex: 0xf59e0b,
  },
};

/** Resolve regional filmic color-grading profile (supports overflow shard IDs). */
export function getSiteColorGrade(siteId?: string): SiteColorGrade {
  const baseSite = getCanonicalBaseSiteId(getSiteTheme(siteId ?? 'den-1').id);
  return SITE_COLOR_GRADES[baseSite];
}

export interface PostFxOptions {
  /** Master toggle for composer post-processing (default `true`). */
  postFxEnabled?: boolean;
  /** 3D graphics quality preset (`low` | `medium` | `high` default | `ultra`). */
  quality?: GraphicsQuality;
  /** When `true`, disables composer/GTAO/bloom/boost-vignette and renders directly with AgX. */
  reducedMotion?: boolean;
  /** Enable half-res Ground-Truth Ambient Occlusion pass (default `true` when composer active). */
  gtaoEnabled?: boolean;
  /** Smooth twilight ramp (`0..1`). */
  nightFactor?: number;
  /** Boost intensity (`0..1`) driving the radial speed-blur & chromatic aberration pass. */
  boost?: number;
  /** Regional site ID selecting the filmic color-grading profile. */
  siteId?: string;
  /** Injected monotonic clock (ms) for subtle animated grain (zero wall-clock calls). */
  nowMs?: number;
  /** Tone mapping exposure override (default `0.88`). */
  exposure?: number;
  /** Selective bloom luminance threshold override (default `1.28`). */
  bloomThreshold?: number;
  /** Selective bloom strength override (default `0.26`). */
  bloomStrength?: number;
  /** Selective bloom radius override (default `0.34`). */
  bloomRadius?: number;
  /** GTAO blend intensity override (default `0.62`). */
  gtaoIntensity?: number;
}

export interface PostFxParams {
  /** Effective graphics quality preset. */
  quality: GraphicsQuality;
  /** True only when `postFxEnabled` is true, `reducedMotion` is false, and quality !== `'low'`. */
  useComposer: boolean;
  /** True when half-res GTAO pass should execute inside the composer (`high` & `ultra`). */
  useGtao: boolean;
  /** GTAO sample count (`12` on `high`, `16` on `ultra`). */
  gtaoSamples: number;
  /** True when post-tonemap FXAA edge antialiasing runs (`ultra` only). */
  useFxaa: boolean;
  /** Always `THREE.AgXToneMapping`. */
  toneMapping: THREE.ToneMapping;
  /** Clamped AgX tone mapping exposure (default `0.88`). */
  toneMappingExposure: number;
  /** Selective bloom luminance threshold (default `1.28`). */
  bloomThreshold: number;
  /** Effective bloom strength (`0` when composer bypassed, else default `0.26`). */
  bloomStrength: number;
  /** Effective bloom radius (default `0.34`). */
  bloomRadius: number;
  /** Clamped GTAO blend intensity (`0` when disabled/bypassed). */
  gtaoIntensity: number;
  /** Clamped `0..1` radial speed-vignette uniform (`0` when bypassed or reducedMotion). */
  boostIntensity: number;
  /** Resolved regional color grading curve. */
  grade: SiteColorGrade;
}

export interface PostFxPipelineInit extends PostFxOptions {
  /** Initial logical viewport width (CSS px). */
  width?: number;
  /** Initial logical viewport height (CSS px). */
  height?: number;
  /** Initial device pixel ratio (default `1`). */
  dpr?: number;
}

export type PostFxRenderOptions = PostFxOptions;

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

function clamp01(v: number): number {
  return clamp(v, 0, 1);
}

/**
 * Pure, Node-testable post-processing parameter evaluator.
 * Guarantees AgX tone mapping is always active while gating GTAO, bloom & filmic grade
 * strictly behind `postFxEnabled && !reducedMotion`.
 */
export function computePostFxParams(opts: PostFxOptions = {}): PostFxParams {
  const quality: GraphicsQuality =
    opts.quality === 'low' || opts.quality === 'medium' || opts.quality === 'ultra'
      ? opts.quality
      : 'high';
  const postFxEnabled = opts.postFxEnabled !== false;
  const reducedMotion = Boolean(opts.reducedMotion);
  const useComposer = postFxEnabled && !reducedMotion && quality !== 'low';
  const qualityAllowsGtao = quality === 'high' || quality === 'ultra';
  const useGtao = useComposer && qualityAllowsGtao && opts.gtaoEnabled !== false;
  const gtaoSamples = quality === 'ultra' ? 16 : 12;
  const useFxaa = useComposer && quality === 'ultra';

  const toneMappingExposure =
    opts.exposure !== undefined && Number.isFinite(opts.exposure)
      ? clamp(opts.exposure, 0.25, 2.5)
      : DEFAULT_POSTFX_EXPOSURE;

  const bloomThreshold =
    opts.bloomThreshold !== undefined && Number.isFinite(opts.bloomThreshold)
      ? Math.max(0, opts.bloomThreshold)
      : DEFAULT_BLOOM_THRESHOLD;

  const rawStrength =
    opts.bloomStrength !== undefined && Number.isFinite(opts.bloomStrength)
      ? clamp(opts.bloomStrength, 0, 2)
      : DEFAULT_BLOOM_STRENGTH;

  const bloomRadius =
    opts.bloomRadius !== undefined && Number.isFinite(opts.bloomRadius)
      ? clamp(opts.bloomRadius, 0, 1)
      : DEFAULT_BLOOM_RADIUS;

  const rawGtao =
    opts.gtaoIntensity !== undefined && Number.isFinite(opts.gtaoIntensity)
      ? clamp(opts.gtaoIntensity, 0, 1.5)
      : quality === 'ultra'
        ? DEFAULT_GTAO_INTENSITY * 1.08
        : DEFAULT_GTAO_INTENSITY;

  const boostIntensity = useComposer ? clamp01(opts.boost ?? 0) : 0;
  const grade = getSiteColorGrade(opts.siteId);

  return {
    quality,
    useComposer,
    useGtao,
    gtaoSamples,
    useFxaa,
    toneMapping: THREE.AgXToneMapping,
    toneMappingExposure,
    bloomThreshold,
    bloomStrength: useComposer ? rawStrength : 0,
    bloomRadius,
    gtaoIntensity: useGtao ? rawGtao : 0,
    boostIntensity,
    grade,
  };
}

/**
 * Combined linear-HDR regional filmic color-grading, subtle cinema vignette, micro-grain, and
 * velocity-linked radial speed-streak / chromatic-aberration pass (`uBoost` in `0..1`).
 * Exported as both `CINEMATIC_GRADE_SHADER` and `BOOST_VIGNETTE_SHADER` for backwards compatibility.
 */
export const BOOST_VIGNETTE_SHADER = {
  name: 'FreightFloorCinematicGradeShader',
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uBoost: { value: 0.0 },
    uTint: { value: new THREE.Color(0x38bdf8) },
    uShadowLift: { value: new THREE.Vector3(-0.006, -0.002, 0.008) },
    uHighlightGain: { value: new THREE.Vector3(1.03, 1.01, 0.98) },
    uContrast: { value: 1.065 },
    uSaturation: { value: 1.07 },
    uVignette: { value: 0.11 },
    uGrain: { value: 0.009 },
    uTime: { value: 0.0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uBoost;
    uniform vec3 uTint;
    uniform vec3 uShadowLift;
    uniform vec3 uHighlightGain;
    uniform float uContrast;
    uniform float uSaturation;
    uniform float uVignette;
    uniform float uGrain;
    uniform float uTime;
    varying vec2 vUv;

    float ffHash12(vec2 p) {
      vec3 p3 = fract(vec3(p.xyx) * 0.1031);
      p3 += dot(p3, p3.yzx + 33.33);
      return fract((p3.x + p3.y) * p3.z);
    }

    void main() {
      vec4 base = texture2D(tDiffuse, vUv);
      vec3 col = base.rgb;

      vec2 centered = vUv - 0.5;
      float r = length(centered) * 2.0;

      // Velocity-linked radial speed-streak + subtle corner chromatic aberration while boosting.
      if (uBoost > 0.001) {
        float bVig = smoothstep(0.52, 1.38, r);
        vec2 dir = centered * (0.0065 * uBoost * bVig);
        vec2 caOff = centered * (0.0024 * uBoost * bVig);

        vec3 s1 = texture2D(tDiffuse, clamp(vUv - dir, 0.0, 1.0)).rgb;
        vec3 s2 = texture2D(tDiffuse, clamp(vUv - dir * 2.0, 0.0, 1.0)).rgb;
        float caR = texture2D(tDiffuse, clamp(vUv + caOff, 0.0, 1.0)).r;
        float caB = texture2D(tDiffuse, clamp(vUv - caOff, 0.0, 1.0)).b;

        vec3 streak = col * 0.52 + s1 * 0.31 + s2 * 0.17;
        streak.r = mix(streak.r, caR, 0.55);
        streak.b = mix(streak.b, caB, 0.55);

        float darken = 1.0 - bVig * 0.14 * uBoost;
        col = streak * darken + uTint * (bVig * 0.055 * uBoost);
      }

      // Regional linear-HDR lift-gamma-gain color grading (subtle, preserves AgX highlight rolloff).
      float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
      float shadowW = 1.0 - smoothstep(0.02, 0.42, luma);
      float hiW = smoothstep(0.22, 1.05, luma);
      col = max(vec3(0.0), col + uShadowLift * shadowW);
      col *= mix(vec3(1.0), uHighlightGain, hiW);

      // Gentle midtone contrast pivot (0.18 middle-grey in linear HDR) + saturation polish.
      float safeLuma = max(1e-4, dot(col, vec3(0.2126, 0.7152, 0.0722)));
      vec3 midPivot = vec3(0.18);
      col = max(vec3(0.0), midPivot * pow(max(col / midPivot, vec3(1e-4)), vec3(uContrast)));
      float gradedLuma = dot(col, vec3(0.2126, 0.7152, 0.0722));
      col = max(vec3(0.0), mix(vec3(gradedLuma), col, uSaturation));
      // Keep deep shadows crisp without crushing near-zero values.
      col = mix(col, max(vec3(0.0), col * (safeLuma / max(1e-4, gradedLuma))), 0.0);

      // Subtle permanent cinema lens vignette (keeps center + HUD edges clean).
      if (uVignette > 0.001) {
        float lensVig = smoothstep(0.68, 1.52, r);
        col *= 1.0 - lensVig * uVignette;
      }

      // Ultra-subtle film micro-grain to eliminate 8-bit sky/concrete gradient banding.
      if (uGrain > 0.0005) {
        float g = ffHash12(gl_FragCoord.xy + fract(uTime * 17.3) * 113.0) - 0.5;
        col = max(vec3(0.0), col + g * uGrain);
      }

      gl_FragColor = vec4(col, base.a);
    }
  `,
};

export const CINEMATIC_GRADE_SHADER = BOOST_VIGNETTE_SHADER;

function computeBloomInputRes(w: number, h: number, dpr: number): [number, number] {
  const bw = Math.max(MIN_BLOOM_INPUT_RES, Math.round(w * dpr));
  const bh = Math.max(MIN_BLOOM_INPUT_RES, Math.round(h * dpr));
  return [bw, bh];
}

function computeGtaoRes(w: number, h: number, dpr: number): [number, number] {
  const gw = Math.max(MIN_GTAO_RES, Math.round(w * dpr * 0.5));
  const gh = Math.max(MIN_GTAO_RES, Math.round(h * dpr * 0.5));
  return [gw, gh];
}

/**
 * `GTAOPass` subclass that excludes transparent VFX, decals, sky domes, and `userData.noAo`
 * groups from the normal/depth pre-pass so additive sunbeams, headlights, skids, and shadows
 * never stamp dark occluder halos into the AO buffer.
 */
class FilteredGTAOPass extends GTAOPass {
  private lastPerspFlag: number;
  private currentSamples = 12;

  constructor(scene: THREE.Scene, camera: THREE.Camera, width: number, height: number) {
    super(scene, camera, width, height);
    this.lastPerspFlag = (camera as THREE.PerspectiveCamera).isPerspectiveCamera ? 1 : 0;
    this.output = GTAOPass.OUTPUT.Default;
    this.blendIntensity = DEFAULT_GTAO_INTENSITY;
    this.updateGtaoMaterial({
      radius: 0.52,
      distanceExponent: 1.5,
      thickness: 1.15,
      distanceFallOff: 0.9,
      scale: 1.1,
      samples: 12,
      screenSpaceRadius: false,
    });
    this.updatePdMaterial({
      lumaPhi: 10,
      depthPhi: 2.2,
      normalPhi: 3.0,
      radius: 5,
      radiusExponent: 2,
      rings: 2,
      samples: 8,
    });
  }

  /** Dynamically adjust GTAO sample quality (`12` High vs `16` Ultra) without reallocating targets. */
  setSampleCount(samples: number): void {
    const clean = samples >= 16 ? 16 : 12;
    if (clean === this.currentSamples) return;
    this.currentSamples = clean;
    this.updateGtaoMaterial({ samples: clean });
  }

  override setSize(width: number, height: number): void {
    const gw = Math.max(MIN_GTAO_RES, Math.round(width * 0.5));
    const gh = Math.max(MIN_GTAO_RES, Math.round(height * 0.5));
    if (gw === this.width && gh === this.height) {
      // Keep projection matrices fresh without reallocating GPU render targets.
      this.gtaoMaterial.uniforms.cameraProjectionMatrix.value.copy(this.camera.projectionMatrix);
      this.gtaoMaterial.uniforms.cameraProjectionMatrixInverse.value.copy(
        this.camera.projectionMatrixInverse,
      );
      this.pdMaterial.uniforms.cameraProjectionMatrixInverse.value.copy(
        this.camera.projectionMatrixInverse,
      );
      return;
    }
    super.setSize(gw, gh);
  }

  /** Sync active Iso/Chase/Cab camera + perspective projection define without unnecessary recompiles. */
  syncCamera(scene: THREE.Scene, camera: THREE.Camera): void {
    this.scene = scene;
    this.camera = camera;
    const perspFlag = (camera as THREE.PerspectiveCamera).isPerspectiveCamera ? 1 : 0;
    if (perspFlag !== this.lastPerspFlag) {
      this.lastPerspFlag = perspFlag;
      this.gtaoMaterial.defines.PERSPECTIVE_CAMERA = perspFlag;
      this.gtaoMaterial.needsUpdate = true;
    }
  }

  /** Intercepts `GTAOPass.render` visibility pre-pass to skip transparent/noAo layers. */
  _overrideVisibility(): void {
    const cache = (this as unknown as { _visibilityCache: THREE.Object3D[] })._visibilityCache;
    this.scene.traverse((obj) => {
      if (!obj.visible) return;
      const anyObj = obj as THREE.Object3D & {
        isPoints?: boolean;
        isLine?: boolean;
        isLine2?: boolean;
        isMesh?: boolean;
        material?: THREE.Material | THREE.Material[];
      };
      if (anyObj.userData?.noAo === true || anyObj.isPoints || anyObj.isLine || anyObj.isLine2) {
        obj.visible = false;
        cache.push(obj);
        return;
      }
      if (anyObj.isMesh && anyObj.material) {
        const mat = Array.isArray(anyObj.material) ? anyObj.material[0] : anyObj.material;
        if (mat && mat.transparent && mat.depthWrite === false) {
          obj.visible = false;
          cache.push(obj);
        }
      }
    });
  }

  override dispose(): void {
    this.gtaoMaterial?.dispose();
    this.blendMaterial?.dispose();
    this.depthTexture?.dispose();
    super.dispose();
  }
}

/**
 * Post-processing pipeline wrapper owning `EffectComposer`, `RenderPass`, half-res
 * `FilteredGTAOPass`, half-res thresholded `UnrealBloomPass`, regional filmic color-grading +
 * boost radial speed-vignette `ShaderPass`, and `OutputPass`.
 *
 * Safe to construct and use in headless/mocked environments: if `EffectComposer` initialization
 * fails or WebGL lacks required capabilities, every `render()` call cleanly falls back to
 * `gl.render(scene, camera)` with `THREE.AgXToneMapping`.
 */
export class PostFxPipeline {
  readonly gl: THREE.WebGLRenderer;

  private composer: EffectComposer | null = null;
  private renderPass: RenderPass | null = null;
  private gtaoPass: FilteredGTAOPass | null = null;
  private bloomPass: UnrealBloomPass | null = null;
  private boostPass: ShaderPass | null = null;
  private outputPass: OutputPass | null = null;
  private fxaaPass: FXAAPass | null = null;

  private sceneRef: THREE.Scene;
  private cameraRef: THREE.Camera;
  private width: number;
  private height: number;
  private dpr: number;
  private composerPixelRatio = 1;
  private defaultEnabled: boolean;
  private defaultGtaoEnabled: boolean;
  private defaultExposure: number;
  private defaultThreshold: number;
  private defaultStrength: number;
  private defaultRadius: number;
  private defaultGtaoIntensity: number;
  private composerFailed = false;
  private lastUsedComposer = false;
  private disposed = false;

  constructor(
    gl: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.Camera,
    init: PostFxPipelineInit = {},
  ) {
    this.gl = gl;
    this.sceneRef = scene;
    this.cameraRef = camera;

    const sizeVec = new THREE.Vector2(1, 1);
    if (typeof gl.getSize === 'function') {
      try {
        gl.getSize(sizeVec);
      } catch {
        // Keep fallback 1x1 size when mocked renderer lacks getSize backing state.
      }
    }
    const rawDpr =
      init.dpr !== undefined
        ? init.dpr
        : typeof gl.getPixelRatio === 'function'
          ? gl.getPixelRatio()
          : 1;

    this.width = Math.max(1, Math.floor(Number.isFinite(init.width) ? init.width! : sizeVec.x || 1));
    this.height = Math.max(1, Math.floor(Number.isFinite(init.height) ? init.height! : sizeVec.y || 1));
    this.dpr = Math.max(1, Math.min(3, Number.isFinite(rawDpr) ? rawDpr : 1));

    this.defaultEnabled = init.postFxEnabled !== false;
    this.defaultGtaoEnabled = init.gtaoEnabled !== false;
    this.defaultExposure = init.exposure ?? DEFAULT_POSTFX_EXPOSURE;
    this.defaultThreshold = init.bloomThreshold ?? DEFAULT_BLOOM_THRESHOLD;
    this.defaultStrength = init.bloomStrength ?? DEFAULT_BLOOM_STRENGTH;
    this.defaultRadius = init.bloomRadius ?? DEFAULT_BLOOM_RADIUS;
    this.defaultGtaoIntensity = init.gtaoIntensity ?? DEFAULT_GTAO_INTENSITY;

    this.applyToneMapping(THREE.AgXToneMapping, this.defaultExposure);
    this.buildComposer();
  }

  /** True when the internal `EffectComposer` & passes were built without error. */
  hasComposer(): boolean {
    return this.composer !== null && !this.composerFailed && !this.disposed;
  }

  /** True when the half-res `FilteredGTAOPass` is constructed and attached. */
  hasGtao(): boolean {
    return this.gtaoPass !== null && this.hasComposer();
  }

  /** True when the post-tonemap FXAA edge-antialiasing pass is constructed. */
  hasFxaa(): boolean {
    return this.fxaaPass !== null && this.hasComposer();
  }

  /** True if the most recent `render()` executed through `EffectComposer` (not bypassed). */
  isComposerActive(): boolean {
    return this.lastUsedComposer && this.hasComposer();
  }

  /** Toggle default composer enablement when `opts.postFxEnabled` is omitted on `render()`. */
  setEnabled(enabled: boolean): void {
    this.defaultEnabled = Boolean(enabled);
  }

  /** Toggle default half-res GTAO pass enablement. */
  setGtaoEnabled(enabled: boolean): void {
    this.defaultGtaoEnabled = Boolean(enabled);
  }

  /** Update viewport dimensions & pixel ratio across composer, half-res GTAO, and bloom targets. */
  resize(w: number, h: number, dpr = this.dpr): void {
    this.width = Math.max(1, Math.floor(Number.isFinite(w) ? w : this.width));
    this.height = Math.max(1, Math.floor(Number.isFinite(h) ? h : this.height));
    this.dpr = Math.max(1, Math.min(3, Number.isFinite(dpr) ? dpr : this.dpr));

    if (!this.composer || this.composerFailed || this.disposed) return;
    try {
      this.composer.setSize(this.width, this.height);
      if (this.dpr !== this.composerPixelRatio) {
        this.composer.setPixelRatio(this.dpr);
        this.composerPixelRatio = this.dpr;
      }
      if (this.bloomPass) {
        const [bw, bh] = computeBloomInputRes(this.width, this.height, this.dpr);
        if (bw !== Math.round(this.width * this.dpr) || bh !== Math.round(this.height * this.dpr)) {
          this.bloomPass.setSize(bw, bh);
        }
      }
    } catch {
      this.teardownComposer();
      this.composerFailed = true;
    }
  }

  /**
   * Dispose and rebuild all composer render targets and passes (e.g. after `webglcontextrestored`).
   * Returns `true` if the composer is ready, or `false` if direct AgX fallback is active.
   */
  rebuild(scene?: THREE.Scene, camera?: THREE.Camera): boolean {
    if (this.disposed) return false;
    if (scene) this.sceneRef = scene;
    if (camera) this.cameraRef = camera;
    this.teardownComposer();
    this.composerFailed = false;
    this.applyToneMapping(THREE.AgXToneMapping, this.defaultExposure);
    this.buildComposer();
    return this.hasComposer();
  }

  /**
   * Render `scene` through `camera`, applying AgX tone mapping and — when enabled and motion is
   * allowed — half-res GTAO, selective bloom, and regional filmic grading via `EffectComposer`.
   */
  render(scene: THREE.Scene, camera: THREE.Camera, opts: PostFxRenderOptions = {}): void {
    if (this.disposed) return;
    this.sceneRef = scene;
    this.cameraRef = camera;

    const params = computePostFxParams({
      postFxEnabled: opts.postFxEnabled ?? this.defaultEnabled,
      quality: opts.quality,
      gtaoEnabled: opts.gtaoEnabled ?? this.defaultGtaoEnabled,
      reducedMotion: opts.reducedMotion,
      nightFactor: opts.nightFactor,
      boost: opts.boost,
      siteId: opts.siteId,
      nowMs: opts.nowMs,
      exposure: opts.exposure ?? this.defaultExposure,
      bloomThreshold: opts.bloomThreshold ?? this.defaultThreshold,
      bloomStrength: opts.bloomStrength ?? this.defaultStrength,
      bloomRadius: opts.bloomRadius ?? this.defaultRadius,
      gtaoIntensity: opts.gtaoIntensity ?? this.defaultGtaoIntensity,
    });

    this.applyToneMapping(params.toneMapping, params.toneMappingExposure);

    if (
      params.useComposer &&
      this.composer &&
      this.renderPass &&
      this.bloomPass &&
      this.boostPass &&
      !this.composerFailed
    ) {
      this.renderPass.scene = scene;
      this.renderPass.camera = camera;

      if (this.gtaoPass) {
        this.gtaoPass.syncCamera(scene, camera);
        this.gtaoPass.setSampleCount(params.gtaoSamples);
        this.gtaoPass.blendIntensity = params.gtaoIntensity;
        this.gtaoPass.enabled = params.useGtao && params.gtaoIntensity > 0.005;
      }

      if (this.fxaaPass) {
        this.fxaaPass.enabled = params.useFxaa;
      }

      this.bloomPass.threshold = params.bloomThreshold;
      this.bloomPass.strength = params.bloomStrength;
      this.bloomPass.radius = params.bloomRadius;
      this.bloomPass.enabled = params.bloomStrength > 0.001;

      const u = this.boostPass.uniforms as Record<string, { value: unknown }> | undefined;
      if (u) {
        if (u['uBoost']) u['uBoost'].value = params.boostIntensity;
        if (u['uTint'] && u['uTint'].value instanceof THREE.Color) {
          (u['uTint'].value as THREE.Color).setHex(params.grade.boostTintHex);
        }
        if (u['uShadowLift'] && u['uShadowLift'].value instanceof THREE.Vector3) {
          const sl = params.grade.shadowLift;
          (u['uShadowLift'].value as THREE.Vector3).set(sl[0], sl[1], sl[2]);
        }
        if (u['uHighlightGain'] && u['uHighlightGain'].value instanceof THREE.Vector3) {
          const hg = params.grade.highlightGain;
          (u['uHighlightGain'].value as THREE.Vector3).set(hg[0], hg[1], hg[2]);
        }
        if (u['uContrast']) u['uContrast'].value = params.grade.contrast;
        if (u['uSaturation']) u['uSaturation'].value = params.grade.saturation;
        if (u['uVignette']) u['uVignette'].value = params.grade.vignette;
        if (u['uGrain']) u['uGrain'].value = params.grade.grain;
        if (u['uTime']) {
          const tSec = Number.isFinite(opts.nowMs) ? ((opts.nowMs! * 0.001) % 3600 + 3600) % 3600 : 0;
          u['uTime'].value = tSec;
        }
      }
      this.boostPass.enabled = true;

      try {
        this.composer.render(0.016);
        this.lastUsedComposer = true;
        return;
      } catch {
        // Gracefully fall back to direct AgX rendering if a driver/context error occurs mid-frame.
        this.teardownComposer();
        this.composerFailed = true;
      }
    }

    this.lastUsedComposer = false;
    if (typeof this.gl.setRenderTarget === 'function') {
      this.gl.setRenderTarget(null);
    }
    if (typeof this.gl.clear === 'function') {
      this.gl.clear();
    }
    this.gl.render(scene, camera);
  }

  /** Dispose all passes, materials, quads, and composer render targets (idempotent). */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.lastUsedComposer = false;
    this.teardownComposer();
  }

  private applyToneMapping(toneMapping: THREE.ToneMapping, exposure: number): void {
    this.gl.toneMapping = toneMapping;
    this.gl.toneMappingExposure = exposure;
  }

  private buildComposer(): void {
    try {
      const targetW = Math.max(1, Math.round(this.width * this.dpr));
      const targetH = Math.max(1, Math.round(this.height * this.dpr));
      const caps = this.gl.capabilities;
      const samples = caps?.isWebGL2 ? Math.min(4, caps.maxSamples || 0) : 0;

      const rt = new THREE.WebGLRenderTarget(targetW, targetH, {
        type: THREE.HalfFloatType,
        samples,
      });
      rt.texture.name = 'PostFxPipeline.rt1';

      const composer = new EffectComposer(this.gl, rt);
      this.composerPixelRatio =
        typeof this.gl.getPixelRatio === 'function' ? this.gl.getPixelRatio() : 1;
      // Set logical width/height first so setPixelRatio (if needed) never transiently allocates dpr^2 buffers.
      composer.setSize(this.width, this.height);
      if (this.dpr !== this.composerPixelRatio) {
        composer.setPixelRatio(this.dpr);
        this.composerPixelRatio = this.dpr;
      }

      const renderPass = new RenderPass(this.sceneRef, this.cameraRef);

      let gtaoPass: FilteredGTAOPass | null = null;
      if (caps?.isWebGL2) {
        const [gw, gh] = computeGtaoRes(this.width, this.height, this.dpr);
        gtaoPass = new FilteredGTAOPass(this.sceneRef, this.cameraRef, gw, gh);
        gtaoPass.enabled = this.defaultGtaoEnabled;
      }

      // UnrealBloomPass internally halves the supplied resolution for its bright + 5-mip chain.
      const [bw, bh] = computeBloomInputRes(this.width, this.height, this.dpr);
      const bloomPass = new UnrealBloomPass(
        new THREE.Vector2(bw, bh),
        this.defaultStrength,
        this.defaultRadius,
        this.defaultThreshold,
      );
      const boostPass = new ShaderPass(BOOST_VIGNETTE_SHADER);
      boostPass.enabled = true;
      const outputPass = new OutputPass();
      const fxaaPass = new FXAAPass();
      fxaaPass.enabled = false;

      composer.addPass(renderPass);
      if (gtaoPass) composer.addPass(gtaoPass);
      composer.addPass(bloomPass);
      composer.addPass(boostPass);
      composer.addPass(outputPass);
      composer.addPass(fxaaPass);

      if (bw !== targetW || bh !== targetH) {
        bloomPass.setSize(bw, bh);
      }
      fxaaPass.setSize(targetW, targetH);

      this.composer = composer;
      this.renderPass = renderPass;
      this.gtaoPass = gtaoPass;
      this.bloomPass = bloomPass;
      this.boostPass = boostPass;
      this.outputPass = outputPass;
      this.fxaaPass = fxaaPass;
      this.composerFailed = false;
    } catch {
      this.teardownComposer();
      this.composerFailed = true;
    }
  }

  private teardownComposer(): void {
    if (this.gtaoPass) {
      this.gtaoPass.dispose();
      this.gtaoPass = null;
    }
    if (this.bloomPass) {
      // UnrealBloomPass.dispose() frees all 11 mip targets + blur/composite/blend materials,
      // and we also dispose its high-pass material to guarantee zero GPU leaks.
      this.bloomPass.materialHighPassFilter?.dispose();
      this.bloomPass.dispose();
      this.bloomPass = null;
    }
    if (this.boostPass) {
      this.boostPass.dispose();
      this.boostPass = null;
    }
    if (this.fxaaPass) {
      this.fxaaPass.dispose();
      this.fxaaPass = null;
    }
    if (this.outputPass) {
      this.outputPass.dispose();
      this.outputPass = null;
    }
    if (this.renderPass) {
      this.renderPass.dispose();
      this.renderPass = null;
    }
    if (this.composer) {
      this.composer.dispose();
      this.composer = null;
    }
  }
}
