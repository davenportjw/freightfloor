/**
 * Lightweight WebGL2 post-processing pipeline for FreightFloor's unified Iso + Cab renderer:
 * - `THREE.AgXToneMapping` (`toneMappingExposure = 1.04`) applied cleanly in both composer and
 *   direct bypass modes so color/contrast stays consistent regardless of post-FX settings.
 * - `EffectComposer` (HalfFloat linear HDR buffers with WebGL2 MSAA when available)
 * - `RenderPass` -> half-res selective `UnrealBloomPass` (`threshold: 1.05`, `strength: 0.28`,
 *   `radius: 0.35`) -> lightweight boost radial speed-vignette `ShaderPass` (`uBoost` in `0..1`,
 *   automatically skipped when `uBoost <= 0.001`) -> `OutputPass` (AgX + sRGB transfer).
 * - Cleanly bypasses the composer (direct `gl.render` with AgX) when `postFxEnabled === false`,
 *   `reducedMotion === true`, or composer initialization/rendering fails.
 * - Supports `resize(w, h, dpr)`, `rebuild()` after `webglcontextrestored`, and full `dispose()`
 *   with zero leaked render targets or pass materials.
 */
import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';

export const DEFAULT_POSTFX_EXPOSURE = 1.04;
export const DEFAULT_BLOOM_THRESHOLD = 1.05;
export const DEFAULT_BLOOM_STRENGTH = 0.28;
export const DEFAULT_BLOOM_RADIUS = 0.35;

/** Minimum full-res input dimension fed to UnrealBloomPass so its half-res 5-mip chain stays >= 1 px. */
const MIN_BLOOM_INPUT_RES = 64;

export interface PostFxOptions {
  /** Master toggle for composer post-processing (default `true`). */
  postFxEnabled?: boolean;
  /** When `true`, disables composer/bloom/boost-vignette and renders directly with AgX. */
  reducedMotion?: boolean;
  /** Smooth twilight ramp (`0..1`). */
  nightFactor?: number;
  /** Boost intensity (`0..1`) driving the radial speed-vignette `ShaderPass`. */
  boost?: number;
  /** Tone mapping exposure override (default `1.04`). */
  exposure?: number;
  /** Selective bloom luminance threshold override (default `1.05`). */
  bloomThreshold?: number;
  /** Selective bloom strength override (default `0.28`). */
  bloomStrength?: number;
  /** Selective bloom radius override (default `0.35`). */
  bloomRadius?: number;
}

export interface PostFxParams {
  /** True only when `postFxEnabled` is true and `reducedMotion` is false. */
  useComposer: boolean;
  /** Always `THREE.AgXToneMapping`. */
  toneMapping: THREE.ToneMapping;
  /** Clamped AgX tone mapping exposure (default `1.04`). */
  toneMappingExposure: number;
  /** Selective bloom luminance threshold (default `1.05`). */
  bloomThreshold: number;
  /** Effective bloom strength (`0` when composer bypassed, else default `0.28`). */
  bloomStrength: number;
  /** Effective bloom radius (default `0.35`). */
  bloomRadius: number;
  /** Clamped `0..1` radial speed-vignette uniform (`0` when bypassed or reducedMotion). */
  boostIntensity: number;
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
 * Guarantees AgX tone mapping is always active while gating bloom & boost speed-vignette
 * strictly behind `postFxEnabled && !reducedMotion`.
 */
export function computePostFxParams(opts: PostFxOptions = {}): PostFxParams {
  const postFxEnabled = opts.postFxEnabled !== false;
  const reducedMotion = Boolean(opts.reducedMotion);
  const useComposer = postFxEnabled && !reducedMotion;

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

  const boostIntensity = useComposer ? clamp01(opts.boost ?? 0) : 0;

  return {
    useComposer,
    toneMapping: THREE.AgXToneMapping,
    toneMappingExposure,
    bloomThreshold,
    bloomStrength: useComposer ? rawStrength : 0,
    bloomRadius,
    boostIntensity,
  };
}

/**
 * Lightweight linear-HDR radial speed-vignette shader activated only while boosting (`uBoost > 0`).
 * Performs a subtle 3-tap outward radial pull near viewport corners plus a faint cyan/amber
 * velocity rim so boost feels snappy without obscuring centre-screen forklift readability.
 */
export const BOOST_VIGNETTE_SHADER = {
  name: 'FreightFloorBoostVignetteShader',
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uBoost: { value: 0.0 },
    uTint: { value: new THREE.Color(0x38bdf8) },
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
    varying vec2 vUv;

    void main() {
      vec4 base = texture2D(tDiffuse, vUv);
      if (uBoost <= 0.001) {
        gl_FragColor = base;
        return;
      }

      vec2 centered = vUv - 0.5;
      float r = length(centered) * 2.0;
      float vig = smoothstep(0.55, 1.38, r);
      vec2 dir = centered * (0.0065 * uBoost * vig);

      vec3 s1 = texture2D(tDiffuse, clamp(vUv - dir, 0.0, 1.0)).rgb;
      vec3 s2 = texture2D(tDiffuse, clamp(vUv - dir * 2.0, 0.0, 1.0)).rgb;
      vec3 streak = base.rgb * 0.54 + s1 * 0.30 + s2 * 0.16;

      // Subtle cool rim sheen + gentle corner framing (stays readable under AgX).
      float darken = 1.0 - vig * 0.15 * uBoost;
      vec3 col = streak * darken + uTint * (vig * 0.055 * uBoost);
      gl_FragColor = vec4(col, base.a);
    }
  `,
};

function computeBloomInputRes(w: number, h: number, dpr: number): [number, number] {
  const bw = Math.max(MIN_BLOOM_INPUT_RES, Math.round(w * dpr));
  const bh = Math.max(MIN_BLOOM_INPUT_RES, Math.round(h * dpr));
  return [bw, bh];
}

/**
 * Post-processing pipeline wrapper owning `EffectComposer`, `RenderPass`, half-res thresholded
 * `UnrealBloomPass`, boost radial speed-vignette `ShaderPass`, and `OutputPass`.
 *
 * Safe to construct and use in headless/mocked environments: if `EffectComposer` initialization
 * fails or WebGL lacks required capabilities, every `render()` call cleanly falls back to
 * `gl.render(scene, camera)` with `THREE.AgXToneMapping`.
 */
export class PostFxPipeline {
  readonly gl: THREE.WebGLRenderer;

  private composer: EffectComposer | null = null;
  private renderPass: RenderPass | null = null;
  private bloomPass: UnrealBloomPass | null = null;
  private boostPass: ShaderPass | null = null;
  private outputPass: OutputPass | null = null;

  private sceneRef: THREE.Scene;
  private cameraRef: THREE.Camera;
  private width: number;
  private height: number;
  private dpr: number;
  private composerPixelRatio = 1;
  private defaultEnabled: boolean;
  private defaultExposure: number;
  private defaultThreshold: number;
  private defaultStrength: number;
  private defaultRadius: number;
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
    this.defaultExposure = init.exposure ?? DEFAULT_POSTFX_EXPOSURE;
    this.defaultThreshold = init.bloomThreshold ?? DEFAULT_BLOOM_THRESHOLD;
    this.defaultStrength = init.bloomStrength ?? DEFAULT_BLOOM_STRENGTH;
    this.defaultRadius = init.bloomRadius ?? DEFAULT_BLOOM_RADIUS;

    this.applyToneMapping(THREE.AgXToneMapping, this.defaultExposure);
    this.buildComposer();
  }

  /** True when the internal `EffectComposer` & passes were built without error. */
  hasComposer(): boolean {
    return this.composer !== null && !this.composerFailed && !this.disposed;
  }

  /** True if the most recent `render()` executed through `EffectComposer` (not bypassed). */
  isComposerActive(): boolean {
    return this.lastUsedComposer && this.hasComposer();
  }

  /** Toggle default composer enablement when `opts.postFxEnabled` is omitted on `render()`. */
  setEnabled(enabled: boolean): void {
    this.defaultEnabled = Boolean(enabled);
  }

  /** Update viewport dimensions & pixel ratio across composer and half-res bloom targets. */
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
   * allowed — selective bloom + boost speed-vignette via `EffectComposer`.
   */
  render(scene: THREE.Scene, camera: THREE.Camera, opts: PostFxRenderOptions = {}): void {
    if (this.disposed) return;
    this.sceneRef = scene;
    this.cameraRef = camera;

    const params = computePostFxParams({
      postFxEnabled: opts.postFxEnabled ?? this.defaultEnabled,
      reducedMotion: opts.reducedMotion,
      nightFactor: opts.nightFactor,
      boost: opts.boost,
      exposure: opts.exposure ?? this.defaultExposure,
      bloomThreshold: opts.bloomThreshold ?? this.defaultThreshold,
      bloomStrength: opts.bloomStrength ?? this.defaultStrength,
      bloomRadius: opts.bloomRadius ?? this.defaultRadius,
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

      this.bloomPass.threshold = params.bloomThreshold;
      this.bloomPass.strength = params.bloomStrength;
      this.bloomPass.radius = params.bloomRadius;
      this.bloomPass.enabled = params.bloomStrength > 0.001;

      const uBoost = this.boostPass.uniforms?.['uBoost'] as { value: number } | undefined;
      if (uBoost) uBoost.value = params.boostIntensity;
      this.boostPass.enabled = params.boostIntensity > 0.001;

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
      // UnrealBloomPass internally halves the supplied resolution for its bright + 5-mip chain.
      const [bw, bh] = computeBloomInputRes(this.width, this.height, this.dpr);
      const bloomPass = new UnrealBloomPass(
        new THREE.Vector2(bw, bh),
        this.defaultStrength,
        this.defaultRadius,
        this.defaultThreshold,
      );
      const boostPass = new ShaderPass(BOOST_VIGNETTE_SHADER);
      boostPass.enabled = false;
      const outputPass = new OutputPass();

      composer.addPass(renderPass);
      composer.addPass(bloomPass);
      composer.addPass(boostPass);
      composer.addPass(outputPass);
      if (bw !== targetW || bh !== targetH) {
        bloomPass.setSize(bw, bh);
      }

      this.composer = composer;
      this.renderPass = renderPass;
      this.bloomPass = bloomPass;
      this.boostPass = boostPass;
      this.outputPass = outputPass;
      this.composerFailed = false;
    } catch {
      this.teardownComposer();
      this.composerFailed = true;
    }
  }

  private teardownComposer(): void {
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
