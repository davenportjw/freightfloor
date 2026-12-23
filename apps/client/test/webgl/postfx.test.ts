import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import {
  BOOST_VIGNETTE_SHADER,
  CINEMATIC_GRADE_SHADER,
  computePostFxParams,
  DEFAULT_BLOOM_RADIUS,
  DEFAULT_BLOOM_STRENGTH,
  DEFAULT_BLOOM_THRESHOLD,
  DEFAULT_GTAO_INTENSITY,
  DEFAULT_POSTFX_EXPOSURE,
  getSiteColorGrade,
  PostFxPipeline,
} from '../../src/webgl/postfx.js';

function createMockWebGLRenderer(opts: { throwOnComposer?: boolean; isWebGL2?: boolean } = {}) {
  let renderTarget: THREE.WebGLRenderTarget | null = null;
  let clearColor = new THREE.Color(0x000000);
  let clearAlpha = 1;
  const calls = {
    render: 0,
    clear: 0,
    setRenderTarget: 0,
  };

  const gl = {
    toneMapping: THREE.NoToneMapping as THREE.ToneMapping,
    toneMappingExposure: 1,
    outputColorSpace: THREE.SRGBColorSpace,
    autoClear: false,
    autoClearColor: true,
    autoClearDepth: true,
    autoClearStencil: true,
    capabilities: {
      isWebGL2: opts.isWebGL2 ?? true,
      maxSamples: 4,
    },
    getSize: (target: THREE.Vector2) => target.set(1280, 720),
    getPixelRatio: () => {
      if (opts.throwOnComposer) throw new Error('Mock GL context unavailable');
      return 2;
    },
    getRenderTarget: () => renderTarget,
    setRenderTarget: (rt: THREE.WebGLRenderTarget | null) => {
      calls.setRenderTarget++;
      renderTarget = rt;
    },
    getClearColor: (target: THREE.Color) => target.copy(clearColor),
    getClearAlpha: () => clearAlpha,
    setClearColor: (col: THREE.ColorRepresentation, alpha?: number) => {
      clearColor = new THREE.Color(col);
      if (alpha !== undefined) clearAlpha = alpha;
    },
    setClearAlpha: (alpha: number) => {
      clearAlpha = alpha;
    },
    clear: () => {
      calls.clear++;
    },
    clearDepth: () => {},
    render: () => {
      calls.render++;
    },
    state: {
      buffers: {
        stencil: { setTest: () => {}, setFunc: () => {} },
      },
    },
    getContext: () => ({ NOTEQUAL: 0, EQUAL: 1 }),
  };

  return {
    gl: gl as unknown as THREE.WebGLRenderer,
    calls,
  };
}

describe('computePostFxParams', () => {
  it('returns AgX defaults with selective bloom threshold > 1.0 when enabled', () => {
    const p = computePostFxParams();
    expect(p.useComposer).toBe(true);
    expect(p.toneMapping).toBe(THREE.AgXToneMapping);
    expect(p.toneMappingExposure).toBeCloseTo(DEFAULT_POSTFX_EXPOSURE, 4);
    expect(p.bloomThreshold).toBeCloseTo(DEFAULT_BLOOM_THRESHOLD, 4);
    expect(p.bloomStrength).toBeCloseTo(DEFAULT_BLOOM_STRENGTH, 4);
    expect(p.bloomRadius).toBeCloseTo(DEFAULT_BLOOM_RADIUS, 4);
    expect(p.useGtao).toBe(true);
    expect(p.gtaoIntensity).toBeCloseTo(DEFAULT_GTAO_INTENSITY, 4);
    expect(p.boostIntensity).toBe(0);
    expect(getSiteColorGrade('abq-4').highlightGain[0]).toBeGreaterThan(
      getSiteColorGrade('phx-3').highlightGain[0],
    );
  });

  it('bypasses composer and zeros bloom/boost when postFxEnabled is false or reducedMotion is true', () => {
    const disabled = computePostFxParams({ postFxEnabled: false, boost: 0.9 });
    expect(disabled.useComposer).toBe(false);
    expect(disabled.toneMapping).toBe(THREE.AgXToneMapping);
    expect(disabled.bloomStrength).toBe(0);
    expect(disabled.boostIntensity).toBe(0);

    const reduced = computePostFxParams({ postFxEnabled: true, reducedMotion: true, boost: 1.0 });
    expect(reduced.useComposer).toBe(false);
    expect(reduced.toneMapping).toBe(THREE.AgXToneMapping);
    expect(reduced.bloomStrength).toBe(0);
    expect(reduced.boostIntensity).toBe(0);
  });

  it('clamps boost, exposure, and bloom overrides cleanly', () => {
    const p = computePostFxParams({
      boost: 2.5,
      exposure: 10,
      bloomThreshold: -5,
      bloomStrength: 5,
      bloomRadius: 3,
    });
    expect(p.boostIntensity).toBe(1);
    expect(p.toneMappingExposure).toBeLessThanOrEqual(2.5);
    expect(p.bloomThreshold).toBe(0);
    expect(p.bloomStrength).toBeLessThanOrEqual(2);
    expect(p.bloomRadius).toBe(1);

    const nan = computePostFxParams({
      boost: Number.NaN,
      exposure: Number.NaN,
      bloomThreshold: Number.POSITIVE_INFINITY,
    });
    expect(nan.boostIntensity).toBe(0);
    expect(nan.toneMappingExposure).toBe(DEFAULT_POSTFX_EXPOSURE);
    expect(nan.bloomThreshold).toBe(DEFAULT_BLOOM_THRESHOLD);
  });
});

describe('PostFxPipeline', () => {
  it('configures AgX tone mapping and runs EffectComposer when enabled, bypassing cleanly on reducedMotion/disabled', () => {
    const { gl, calls } = createMockWebGLRenderer();
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 100);

    const pipe = new PostFxPipeline(gl, scene, camera, { width: 1280, height: 720, dpr: 2 });
    expect(pipe.hasComposer()).toBe(true);
    expect(gl.toneMapping).toBe(THREE.AgXToneMapping);
    expect(gl.toneMappingExposure).toBeCloseTo(DEFAULT_POSTFX_EXPOSURE, 4);

    // Active render uses composer (multiple internal pass render calls).
    pipe.render(scene, camera, { postFxEnabled: true, reducedMotion: false, boost: 0.65 });
    expect(pipe.isComposerActive()).toBe(true);
    expect(calls.render).toBeGreaterThan(1);

    // Reduced motion bypasses composer and executes exactly 1 direct gl.render with AgX intact.
    calls.render = 0;
    pipe.render(scene, camera, { postFxEnabled: true, reducedMotion: true, boost: 1 });
    expect(pipe.isComposerActive()).toBe(false);
    expect(calls.render).toBe(1);
    expect(gl.toneMapping).toBe(THREE.AgXToneMapping);

    // Disabled postFx bypasses composer with exactly 1 direct gl.render.
    calls.render = 0;
    pipe.render(scene, camera, { postFxEnabled: false, reducedMotion: false, boost: 0.8 });
    expect(pipe.isComposerActive()).toBe(false);
    expect(calls.render).toBe(1);

    // Resize & tiny edge dimensions do not throw.
    pipe.resize(800, 600, 1.5);
    pipe.resize(0, 0, Number.NaN);
    expect(pipe.hasComposer()).toBe(true);

    pipe.dispose();
    expect(pipe.hasComposer()).toBe(false);
    // Double dispose is idempotent.
    pipe.dispose();
  });

  it('gracefully falls back to direct AgX gl.render when composer init fails', () => {
    const { gl, calls } = createMockWebGLRenderer({ throwOnComposer: true });
    const scene = new THREE.Scene();
    const camera = new THREE.OrthographicCamera(-10, 10, 10, -10, 0.5, 100);

    const pipe = new PostFxPipeline(gl, scene, camera, { width: 640, height: 480, dpr: 1 });
    expect(pipe.hasComposer()).toBe(false);
    expect(gl.toneMapping).toBe(THREE.AgXToneMapping);

    pipe.render(scene, camera, { postFxEnabled: true, reducedMotion: false, boost: 0.5 });
    expect(pipe.isComposerActive()).toBe(false);
    expect(calls.render).toBe(1);
    expect(gl.toneMapping).toBe(THREE.AgXToneMapping);

    pipe.dispose();
  });

  it('disposes every allocated WebGLRenderTarget cleanly on rebuild() and dispose()', () => {
    const { gl } = createMockWebGLRenderer();
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);

    const disposeSpy = vi.spyOn(THREE.WebGLRenderTarget.prototype, 'dispose');
    try {
      const pipe = new PostFxPipeline(gl, scene, camera, { width: 1024, height: 768, dpr: 2 });
      // Zero transient reallocations during init when dpr matches gl.getPixelRatio()!
      expect(disposeSpy.mock.calls.length).toBe(0);

      // EffectComposer (2) + FilteredGTAOPass (3) + UnrealBloomPass (11) = 16 targets.
      expect(pipe.hasGtao()).toBe(true);
      expect(pipe.rebuild(scene, camera)).toBe(true);
      const afterRebuild = disposeSpy.mock.calls.length;
      expect(afterRebuild).toBe(16);

      pipe.dispose();
      const afterDispose = disposeSpy.mock.calls.length - afterRebuild;
      expect(afterDispose).toBe(16);
    } finally {
      disposeSpy.mockRestore();
    }
  });

  it('exposes CINEMATIC_GRADE_SHADER / BOOST_VIGNETTE_SHADER with uBoost & grading uniforms and zero wall-clock calls', () => {
    expect(CINEMATIC_GRADE_SHADER).toBe(BOOST_VIGNETTE_SHADER);
    expect(BOOST_VIGNETTE_SHADER.uniforms.uBoost.value).toBe(0);
    expect(BOOST_VIGNETTE_SHADER.fragmentShader).toContain('uBoost');
    expect(BOOST_VIGNETTE_SHADER.fragmentShader).toContain('uShadowLift');
    expect(BOOST_VIGNETTE_SHADER.fragmentShader).toContain('uHighlightGain');

    const srcPath = fileURLToPath(new URL('../../src/webgl/postfx.ts', import.meta.url));
    const src = readFileSync(srcPath, 'utf8');
    expect(src).not.toMatch(/performance\.now\s*\(/);
    expect(src).not.toMatch(/\bDate\.now\s*\(/);
  });
});
