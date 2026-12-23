/**
 * Half-resolution exact `y = 0` Planar Wet-Floor Reflection Pass (`PlanarReflectionPass`):
 *
 * Exploits the flat warehouse floor plane (`y = 0`) to render pixel-accurate real-time mirror
 * reflections of forklifts, racks, beacons, headlights, office facades, and overhead luminaires
 * for BOTH Orthographic Iso and Perspective Chase/Cab cameras with zero inverted triangle winding:
 * - Mirror camera reflects `position.y -> -position.y` and Euler `(-pitch, yaw, -roll)` in `'YXZ'`
 *   order (`det = +1`, preserving front-face culling!).
 * - Screen-space floor/puddle shaders sample `uPlanarTex` at `vec2(uv.x, 1.0 - uv.y)` modulated
 *   by roughness, Fresnel, and puddle normal ripple perturbation.
 *
 * Zero external assets, zero per-frame allocations, clean `resize` / `rebuild` / `dispose`, and
 * completely safe in headless/mocked WebGL tests.
 */
import * as THREE from 'three';

const MIN_PLANAR_RES = 128;
const PLANAR_SCALE = 0.45;

export interface PlanarReflectionUniforms {
  uPlanarTex: { value: THREE.Texture | null };
  uPlanarEnabled: { value: number };
  uPlanarViewport: { value: THREE.Vector2 };
  uPlanarStrength: { value: number };
}

/**
 * Pure mirror-camera synchronizer across `y = 0` for both `OrthographicCamera` and
 * `PerspectiveCamera` (requires `'YXZ'` Euler order, matching `UnifiedWebGLRenderer`).
 */
export function syncPlanarMirrorCamera(
  mainCam: THREE.Camera,
  mirrorOrtho: THREE.OrthographicCamera,
  mirrorPersp: THREE.PerspectiveCamera,
): THREE.Camera {
  if ((mainCam as THREE.OrthographicCamera).isOrthographicCamera) {
    const src = mainCam as THREE.OrthographicCamera;
    mirrorOrtho.left = src.left;
    mirrorOrtho.right = src.right;
    mirrorOrtho.top = src.top;
    mirrorOrtho.bottom = src.bottom;
    mirrorOrtho.zoom = src.zoom;
    mirrorOrtho.near = src.near;
    mirrorOrtho.far = src.far;
    mirrorOrtho.position.set(src.position.x, -src.position.y, src.position.z);
    mirrorOrtho.rotation.order = 'YXZ';
    mirrorOrtho.rotation.set(-src.rotation.x, src.rotation.y, -src.rotation.z);
    mirrorOrtho.layers.mask = src.layers.mask;
    mirrorOrtho.updateProjectionMatrix();
    mirrorOrtho.updateMatrixWorld(true);
    return mirrorOrtho;
  }

  const src = mainCam as THREE.PerspectiveCamera;
  mirrorPersp.fov = src.fov;
  mirrorPersp.aspect = src.aspect;
  mirrorPersp.near = src.near;
  mirrorPersp.far = src.far;
  mirrorPersp.position.set(src.position.x, -src.position.y, src.position.z);
  mirrorPersp.rotation.order = 'YXZ';
  mirrorPersp.rotation.set(-src.rotation.x, src.rotation.y, -src.rotation.z);
  mirrorPersp.layers.mask = src.layers.mask;
  mirrorPersp.updateProjectionMatrix();
  mirrorPersp.updateMatrixWorld(true);
  return mirrorPersp;
}

/**
 * Patch a warehouse floor `MeshStandardMaterial` / `MeshPhysicalMaterial` to blend subtle,
 * roughness-gated & Fresnel-weighted real-time `y = 0` planar reflections (strongest on glossy
 * highways, cold rooms, and PHX-3 cleanroom epoxy; zero on matte concrete joints & hazard paint).
 */
export function patchFloorWithPlanarReflection(
  mat: THREE.MeshStandardMaterial,
  uniforms: PlanarReflectionUniforms,
): void {
  const prevKey = mat.customProgramCacheKey?.bind(mat);
  mat.customProgramCacheKey = () => `${prevKey ? prevKey() : 'std'}-planar-refl-v1`;

  const prevCompile = mat.onBeforeCompile;
  mat.onBeforeCompile = (shader, renderer) => {
    if (prevCompile) prevCompile(shader, renderer);
    shader.uniforms['uPlanarTex'] = uniforms.uPlanarTex;
    shader.uniforms['uPlanarEnabled'] = uniforms.uPlanarEnabled;
    shader.uniforms['uPlanarViewport'] = uniforms.uPlanarViewport;
    shader.uniforms['uPlanarStrength'] = uniforms.uPlanarStrength;

    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vFloorWorldPos;')
      .replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\nvFloorWorldPos = (modelMatrix * vec4(position, 1.0)).xyz;',
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        [
          '#include <common>',
          'uniform sampler2D uPlanarTex;',
          'uniform float uPlanarEnabled;',
          'uniform vec2 uPlanarViewport;',
          'uniform float uPlanarStrength;',
          'varying vec3 vFloorWorldPos;',
        ].join('\n'),
      )
      .replace(
        '#include <dithering_fragment>',
        [
          'if (uPlanarEnabled > 0.5 && uPlanarStrength > 0.002) {',
          '  vec2 screenUv = gl_FragCoord.xy / max(uPlanarViewport, vec2(1.0));',
          '  vec2 reflUv = vec2(screenUv.x, 1.0 - screenUv.y);',
          '  // Grazing-angle roughness-gated 5-tap reflection blur: matte concrete stays crisp while',
          '  // polished highways, cleanroom epoxy, and Chase/Cab grazing angles gleam clearly.',
          '  float smoothMask = smoothstep(0.74, 0.16, roughnessFactor);',
          '  if (smoothMask > 0.01) {',
          '    vec2 texel = (1.2 + roughnessFactor * 4.2) / max(uPlanarViewport, vec2(1.0));',
          '    vec3 r0 = texture2D(uPlanarTex, clamp(reflUv, 0.002, 0.998)).rgb;',
          '    vec3 r1 = texture2D(uPlanarTex, clamp(reflUv + vec2(texel.x, texel.y), 0.002, 0.998)).rgb;',
          '    vec3 r2 = texture2D(uPlanarTex, clamp(reflUv + vec2(-texel.x, texel.y), 0.002, 0.998)).rgb;',
          '    vec3 r3 = texture2D(uPlanarTex, clamp(reflUv + vec2(texel.x, -texel.y), 0.002, 0.998)).rgb;',
          '    vec3 r4 = texture2D(uPlanarTex, clamp(reflUv + vec2(-texel.x, -texel.y), 0.002, 0.998)).rgb;',
          '    vec3 reflCol = (r0 * 0.44 + (r1 + r2 + r3 + r4) * 0.14);',
          '    vec3 viewV = normalize(cameraPosition - vFloorWorldPos);',
          '    float fresnel = 0.28 + 0.72 * pow(1.0 - clamp(abs(viewV.y), 0.0, 1.0), 2.1);',
          '    float weight = clamp(smoothMask * fresnel * uPlanarStrength, 0.0, 0.56);',
          '    gl_FragColor.rgb = mix(gl_FragColor.rgb, reflCol, weight);',
          '  }',
          '}',
          '#include <dithering_fragment>',
        ].join('\n'),
      );
  };
  mat.needsUpdate = true;
}

export class PlanarReflectionPass {
  readonly uniforms: PlanarReflectionUniforms;

  private target: THREE.WebGLRenderTarget | null = null;
  private readonly mirrorOrtho = new THREE.OrthographicCamera(-10, 10, 10, -10, 0.5, 1000);
  private readonly mirrorPersp = new THREE.PerspectiveCamera(58, 1, 0.1, 160);
  private width = 1;
  private height = 1;
  private dpr = 1;
  private scale = PLANAR_SCALE;
  private shadowMapsReady = false;
  private disposed = false;

  constructor(width = 1280, height = 720, dpr = 1) {
    this.width = Math.max(1, Math.floor(width));
    this.height = Math.max(1, Math.floor(height));
    this.dpr = Math.max(1, Math.min(3, dpr));

    this.uniforms = {
      uPlanarTex: { value: null },
      uPlanarEnabled: { value: 0 },
      uPlanarViewport: { value: new THREE.Vector2(this.width * this.dpr, this.height * this.dpr) },
      uPlanarStrength: { value: 0.28 },
    };

    this.buildTarget();
  }

  hasTarget(): boolean {
    return this.target !== null && !this.disposed;
  }

  getTexture(): THREE.Texture | null {
    return this.target?.texture ?? null;
  }

  /** Adjust reflection resolution scale (`0.45` High vs `0.65` Ultra) without unnecessary reallocations. */
  setScale(scale: number): void {
    const clean = Math.max(0.25, Math.min(0.85, Number.isFinite(scale) ? scale : PLANAR_SCALE));
    if (Math.abs(clean - this.scale) < 1e-4) return;
    this.scale = clean;
    if (!this.target || this.disposed) return;
    const [rw, rh] = this.computeRes();
    if (this.target.width !== rw || this.target.height !== rh) {
      this.target.setSize(rw, rh);
    }
  }

  resize(width: number, height: number, dpr = this.dpr): void {
    const w = Math.max(1, Math.floor(Number.isFinite(width) ? width : this.width));
    const h = Math.max(1, Math.floor(Number.isFinite(height) ? height : this.height));
    const p = Math.max(1, Math.min(3, Number.isFinite(dpr) ? dpr : this.dpr));
    this.width = w;
    this.height = h;
    this.dpr = p;
    this.uniforms.uPlanarViewport.value.set(Math.max(1, Math.round(w * p)), Math.max(1, Math.round(h * p)));

    if (!this.target || this.disposed) return;
    const [rw, rh] = this.computeRes();
    if (this.target.width !== rw || this.target.height !== rh) {
      this.target.setSize(rw, rh);
    }
  }

  rebuild(): void {
    if (this.disposed) return;
    this.shadowMapsReady = false;
    this.target?.dispose();
    this.target = null;
    this.buildTarget();
  }

  /**
   * Render one half-res mirrored frame into `this.target`, temporarily hiding ground/floor/decal
   * layers (`hiddenObjects`) and disabling shadow map regeneration for speed.
   */
  render(
    gl: THREE.WebGLRenderer,
    scene: THREE.Scene,
    mainCam: THREE.Camera,
    hiddenObjects: ReadonlyArray<THREE.Object3D | null | undefined>,
    enabled: boolean,
    floorStrength = 0.28,
  ): void {
    if (this.disposed || !enabled || !this.target) {
      this.uniforms.uPlanarEnabled.value = 0;
      this.uniforms.uPlanarStrength.value = 0;
      return;
    }

    const mirrorCam = syncPlanarMirrorCamera(mainCam, this.mirrorOrtho, this.mirrorPersp);
    const prevVis: Array<[THREE.Object3D, boolean]> = [];
    for (let i = 0; i < hiddenObjects.length; i++) {
      const obj = hiddenObjects[i];
      if (obj && obj.visible) {
        prevVis.push([obj, true]);
        obj.visible = false;
      }
    }

    const prevTarget = typeof gl.getRenderTarget === 'function' ? gl.getRenderTarget() : null;
    const prevShadowAuto = gl.shadowMap?.autoUpdate ?? true;
    const prevXr = gl.xr?.enabled ?? false;
    const prevViewportW = Math.max(1, Math.round(this.width * this.dpr));
    const prevViewportH = Math.max(1, Math.round(this.height * this.dpr));
    this.uniforms.uPlanarViewport.value.set(prevViewportW, prevViewportH);

    // Cache shadow-map allocation readiness so we only check until Frame 1 allocates shadow maps
    // (avoiding per-frame scene graph traversals while preventing Frame-1 sampler2DShadow errors).
    if (!this.shadowMapsReady && gl.shadowMap?.enabled) {
      let ready = true;
      scene.traverse((obj) => {
        if (!ready) return;
        const light = obj as THREE.Light & { shadow?: { map?: unknown } };
        if (light.isLight && light.castShadow && light.shadow && !light.shadow.map) {
          ready = false;
        }
      });
      this.shadowMapsReady = ready;
    }

    try {
      if (gl.shadowMap && this.shadowMapsReady) gl.shadowMap.autoUpdate = false;
      if (gl.xr) gl.xr.enabled = false;
      gl.setRenderTarget(this.target);
      gl.clear(true, true, false);
      gl.render(scene, mirrorCam);
      this.uniforms.uPlanarTex.value = this.target.texture;
      this.uniforms.uPlanarEnabled.value = 1;
      this.uniforms.uPlanarStrength.value = Math.max(0, Math.min(0.75, floorStrength));
    } catch {
      this.uniforms.uPlanarEnabled.value = 0;
      this.uniforms.uPlanarStrength.value = 0;
    } finally {
      if (gl.shadowMap) gl.shadowMap.autoUpdate = prevShadowAuto;
      if (gl.xr) gl.xr.enabled = prevXr;
      gl.setRenderTarget(prevTarget);
      for (let i = 0; i < prevVis.length; i++) {
        prevVis[i]![0].visible = prevVis[i]![1];
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.shadowMapsReady = false;
    this.uniforms.uPlanarTex.value = null;
    this.uniforms.uPlanarEnabled.value = 0;
    this.target?.dispose();
    this.target = null;
  }

  private computeRes(): [number, number] {
    const rw = Math.max(MIN_PLANAR_RES, Math.round(this.width * this.dpr * this.scale));
    const rh = Math.max(MIN_PLANAR_RES, Math.round(this.height * this.dpr * this.scale));
    return [rw, rh];
  }

  private buildTarget(): void {
    const [rw, rh] = this.computeRes();
    this.target = new THREE.WebGLRenderTarget(rw, rh, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      type: THREE.HalfFloatType,
      depthBuffer: true,
      stencilBuffer: false,
    });
    this.target.texture.name = 'PlanarReflectionPass.rt';
    this.uniforms.uPlanarTex.value = this.target.texture;
  }
}
