import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createWorld } from '@warehouse/sim';
import { WarehouseRenderer } from '../src/renderer.js';
import { PresentationState } from '../src/render/presentationState.js';
import { resolveGfxOverride } from '../src/state/storage.js';
import type { Prim } from '../src/fpv/boxSink.js';
import { MIDDAY_REFERENCE_MIN } from '../src/webgl/environment.js';
import {
  bucketPrimsByFinish,
  CAB_CANVAS_ARIA_LABEL,
  computeSmoothShiftTime,
  describeGlCanvasDom,
  effectiveNightFactor,
  ISO_CANVAS_ARIA_LABEL,
  shouldUseWebGL,
  syncGlCanvasDom,
} from '../src/webgl/unifiedRenderer.js';

function createFakeGlCanvas() {
  const classes = new Set<string>();
  const attrs = new Map<string, string>();
  const dataset: Record<string, string | undefined> = {};
  const classList = {
    add: (...names: string[]) => {
      for (const n of names) classes.add(n);
    },
    remove: (...names: string[]) => {
      for (const n of names) classes.delete(n);
    },
    toggle: (name: string, force?: boolean) => {
      const next = force === undefined ? !classes.has(name) : Boolean(force);
      if (next) classes.add(name);
      else classes.delete(name);
      return next;
    },
    contains: (name: string) => classes.has(name),
  };
  return {
    classes,
    attrs,
    el: {
      classList: classList as unknown as DOMTokenList,
      dataset: dataset as DOMStringMap,
      setAttribute: (k: string, v: string) => {
        attrs.set(k, v);
      },
    },
  };
}

function createHeadlessCanvas2D() {
  const noop = () => {};
  const ctx = {
    save: noop,
    restore: noop,
    setTransform: noop,
    transform: noop,
    translate: noop,
    rotate: noop,
    scale: noop,
    beginPath: noop,
    closePath: noop,
    moveTo: noop,
    lineTo: noop,
    arc: noop,
    rect: noop,
    roundRect: noop,
    fill: noop,
    stroke: noop,
    fillRect: noop,
    strokeRect: noop,
    clearRect: noop,
    fillText: noop,
    strokeText: noop,
    setLineDash: noop,
    measureText: (t: string) => ({ width: t.length * 7 }),
    createLinearGradient: () => ({ addColorStop: noop }),
    globalAlpha: 1,
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    shadowColor: '',
    shadowBlur: 0,
    shadowOffsetY: 0,
  };
  const canvas = {
    width: 0,
    height: 0,
    clientWidth: 1280,
    clientHeight: 760,
    style: { width: '', height: '', cursor: '' },
    parentElement: { clientWidth: 1280, clientHeight: 760 },
    getContext: (kind: string) => (kind === '2d' ? ctx : null),
    addEventListener: noop,
    removeEventListener: noop,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 760 }),
    setPointerCapture: noop,
    releasePointerCapture: noop,
    hasPointerCapture: () => false,
  };
  return canvas as unknown as HTMLCanvasElement;
}

describe('UnifiedWebGLRenderer DOM & viewMode contract', () => {
  it('enforces .world-gl always present and toggles .cab-canvas strictly with viewMode', () => {
    const fake = createFakeGlCanvas();

    syncGlCanvasDom(fake.el, 'iso', false);
    expect(fake.classes.has('world-gl')).toBe(true);
    expect(fake.classes.has('cab-canvas')).toBe(false);
    expect(fake.classes.has('cone-mode')).toBe(false);
    expect(fake.el.dataset.view).toBe('iso');
    expect(fake.attrs.get('aria-label')).toBe(ISO_CANVAS_ARIA_LABEL);

    // Entering Cab View adds .cab-canvas and suppresses .cone-mode.
    syncGlCanvasDom(fake.el, 'cab', true);
    expect(fake.classes.has('world-gl')).toBe(true);
    expect(fake.classes.has('cab-canvas')).toBe(true);
    expect(fake.classes.has('cone-mode')).toBe(false);
    expect(fake.el.dataset.view).toBe('cab');
    expect(fake.attrs.get('aria-label')).toBe(CAB_CANVAS_ARIA_LABEL);

    // Exiting Cab View back to Iso removes .cab-canvas immediately and restores data-view="iso".
    syncGlCanvasDom(fake.el, 'iso', true);
    expect(fake.classes.has('world-gl')).toBe(true);
    expect(fake.classes.has('cab-canvas')).toBe(false);
    expect(fake.classes.has('cone-mode')).toBe(true);
    expect(fake.el.dataset.view).toBe('iso');
    expect(fake.attrs.get('aria-label')).toBe(ISO_CANVAS_ARIA_LABEL);
  });

  it('describeGlCanvasDom matches syncGlCanvasDom cleanly for iso and cab', () => {
    expect(describeGlCanvasDom('iso')).toEqual({
      classes: ['world-gl'],
      datasetView: 'iso',
      ariaLabel: ISO_CANVAS_ARIA_LABEL,
      hasCabClass: false,
    });
    expect(describeGlCanvasDom('iso', true).classes).toEqual(['world-gl', 'cone-mode']);
    expect(describeGlCanvasDom('cab', true)).toEqual({
      classes: ['world-gl', 'cab-canvas'],
      datasetView: 'cab',
      ariaLabel: CAB_CANVAS_ARIA_LABEL,
      hasCabClass: true,
    });
  });
});

describe('?gfx=2d fallback selection', () => {
  it('defaults to WebGL (3D) and selects Canvas2D fallback strictly when ?gfx=2d is set', () => {
    expect(shouldUseWebGL(resolveGfxOverride(''))).toBe(true);
    expect(shouldUseWebGL(resolveGfxOverride('?site=den-1&view=cab'))).toBe(true);
    expect(shouldUseWebGL(resolveGfxOverride('?gfx=3d'))).toBe(true);
    expect(shouldUseWebGL(resolveGfxOverride('?gfx=2d'))).toBe(false);
    expect(shouldUseWebGL(resolveGfxOverride('?site=phx-3&gfx=2D'))).toBe(false);
    expect(shouldUseWebGL(null)).toBe(true);
    expect(shouldUseWebGL(undefined)).toBe(true);
  });
});

describe('Shared PresentationState across Canvas2D -> WebGL renderer handover', () => {
  it('preserves poses, smoothT, callouts, bubbles, and particles seamlessly without touching world clocks', () => {
    const world = createWorld({ seed: 11, siteId: 'den-1' });
    const initialT = world.t;
    const initialShiftTime = world.shiftTime;
    const myVehicle = world.vehicles[0]!;
    const rival = world.vehicles[1]!;

    const shared = new PresentationState({
      reducedMotion: false,
      visualSettings: { shiftLighting: true, visualFx: true },
    });

    // Boot-frame Canvas2D renderer drives the shared PresentationState first.
    const canvas2d = new WarehouseRenderer({
      canvas: createHeadlessCanvas2D(),
      presentation: shared,
      onSelectVehicle: () => {},
      onClickTile: () => {},
    });

    const baseOpts = {
      layers: { routes: false, traffic: false, labels: true, ghost: false },
      highlightStrategy: null,
      selectedVid: null,
      myVid: myVehicle.id,
      coneMode: false,
      overlays: new Map(),
    };

    canvas2d.render(world, baseOpts, 1000);
    canvas2d.pushCallout({ text: '+120 SPEEDY', tone: 'good' }, 1050);
    canvas2d.pushBubble({ vid: rival.id, text: 'On my way!' }, 1050);
    shared.onSimEvent(
      { seq: 1, t: world.t, type: 'fare', vid: myVehicle.id, combo: 2, rating: 'speedy', text: 'Fast drop' },
      world,
      myVehicle.id,
      1050,
    );
    canvas2d.render(world, baseOpts, 1100);

    expect(canvas2d.getPresentation()).toBe(shared);
    expect(shared.poses.get(myVehicle.id)).toBeDefined();
    expect(shared.callouts.some((c) => c.text === '+120 SPEEDY')).toBe(true);
    expect(shared.bubbles.some((b) => b.vid === rival.id)).toBe(true);
    expect(shared.particles.particles.length).toBeGreaterThan(0);

    // Handover: unified WebGL renderer steps the exact same PresentationState at the next frame.
    const nextFrame = shared.step(world, baseOpts, 1116);
    expect(nextFrame.poses.get(myVehicle.id)).toEqual(shared.poses.get(myVehicle.id));
    expect(nextFrame.callouts.some((c) => c.text === '+120 SPEEDY')).toBe(true);
    expect(nextFrame.bubbles.some((b) => b.vid === rival.id)).toBe(true);
    expect(nextFrame.particles.length).toBeGreaterThan(0);

    // Strictly read-only on simulation clocks.
    expect(world.t).toBe(initialT);
    expect(world.shiftTime).toBe(initialShiftTime);

    canvas2d.destroy();
    // Owned externally: destroying Canvas2D renderer must NOT clear the shared PresentationState!
    expect(shared.callouts.some((c) => c.text === '+120 SPEEDY')).toBe(true);
    shared.destroy();
  });
});

describe('Unified lookdev & material bucketing helpers', () => {
  it('computeSmoothShiftTime reads world.shiftTime + clamped SimClock fractional offset safely', () => {
    expect(computeSmoothShiftTime({ shiftTime: 180, t: 50 }, 50.08)).toBeCloseTo(180.08, 6);
    expect(computeSmoothShiftTime({ shiftTime: 180, t: 50 }, 49.5)).toBe(180);
    expect(computeSmoothShiftTime({ shiftTime: 180, t: 50 }, 55)).toBeCloseTo(180.5, 6);
    expect(computeSmoothShiftTime({ shiftTime: Number.NaN, t: 0 }, 0)).toBe(MIDDAY_REFERENCE_MIN);
  });

  it('effectiveNightFactor preserves shift lighting and boosts headlights for dark Floor Trials', () => {
    expect(effectiveNightFactor(0)).toBe(0);
    expect(effectiveNightFactor(0.45)).toBe(0.45);
    expect(effectiveNightFactor(0.1, 4.5)).toBeGreaterThanOrEqual(0.92);
    expect(effectiveNightFactor(0.96, 4.5)).toBe(0.96);
  });

  it('bucketPrimsByFinish routes prims by finish, shape, glass, and own-cab faint', () => {
    const prim = (over: Partial<Prim>): Prim => ({
      kind: 'box',
      cx: 1,
      cy: 1,
      sx: 1,
      sz: 1,
      z0: 0,
      h: 5,
      a: 0,
      r: 1,
      g: 1,
      b: 1,
      alpha: 1,
      ...over,
    });

    const prims: Prim[] = [
      prim({ material: undefined }), // default -> satin box
      prim({ material: 'matte', kind: 'wheel' }),
      prim({ material: 'metal', kind: 'box' }),
      prim({ material: 'emissive', kind: 'cyl' }),
      prim({ alpha: 0.4, kind: 'box' }), // glass
      prim({ alpha: 0.2, kind: 'box' }), // faint when splitFaint=true
    ];

    const dyn = bucketPrimsByFinish(prims);
    expect(dyn.opaqueBox.satin).toHaveLength(1);
    expect(dyn.opaqueBox.metal).toHaveLength(1);
    expect(dyn.opaqueWheel.matte).toHaveLength(1);
    expect(dyn.opaqueCyl.emissive).toHaveLength(1);
    expect(dyn.glassBox).toHaveLength(2);
    expect(dyn.faintBox).toHaveLength(0);

    const me = bucketPrimsByFinish(prims, { splitFaint: true });
    expect(me.glassBox).toHaveLength(1);
    expect(me.faintBox).toHaveLength(1);
  });
});

describe('Clock-safety source guardrails', () => {
  it('unifiedRenderer.ts contains zero performance.now() calls', () => {
    const srcPath = fileURLToPath(new URL('../src/webgl/unifiedRenderer.ts', import.meta.url));
    const src = readFileSync(srcPath, 'utf8');
    expect(src).not.toMatch(/performance\.now\s*\(/);
    expect(src).not.toMatch(/\bDate\.now\s*\(/);
  });
});
