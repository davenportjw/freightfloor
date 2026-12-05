/**
 * Cab View compatibility wrapper delegating to the unified Three.js WebGL engine
 * (`UnifiedWebGLRenderer`) locked in `'cab'` view mode.
 *
 * Preserves the full public `CabRenderer` / `CabRendererInit` contract so any existing caller
 * or test importing `./fpv/cabRenderer.js` continues to work seamlessly while benefiting from
 * PBR materials, shift lighting, `CabBackdrop`, `Fx3DLayer`, and WebGL context recovery.
 */
import type { World } from '@warehouse/sim';
import type { RenderOptions } from '../renderer.js';
import type { Callout, RivalBubble } from '../render/fx.js';
import type { PresentationState } from '../render/presentationState.js';
import { UnifiedWebGLRenderer } from '../webgl/unifiedRenderer.js';

export interface CabRendererInit {
  /** Element the cab canvases are stacked into (the iso canvas's parent, `#stage`). */
  container: HTMLElement;
  /** Optional shared client presentation state; a private instance is created when omitted. */
  presentation?: PresentationState;
}

export class CabRenderer {
  private readonly engine: UnifiedWebGLRenderer;

  constructor(o: CabRendererInit) {
    this.engine = new UnifiedWebGLRenderer({
      container: o.container,
      presentation: o.presentation,
      initialViewMode: 'cab',
      onSelectVehicle: () => {},
      onClickTile: () => {},
    });
    this.engine.setVisible(false);
  }

  /** Shared (or private) presentation state backing this renderer. */
  getPresentation(): PresentationState {
    return this.engine.getPresentation();
  }

  setVisible(on: boolean): void {
    this.engine.setVisible(on);
  }

  isVisible(): boolean {
    return this.engine.isVisible();
  }

  /** Force a static-scene rebuild (map version changed). */
  onMapRebuilt(): void {
    this.engine.onMapRebuilt();
  }

  pushCallout(c: Callout, nowMs: number): void {
    this.engine.pushCallout(c, nowMs);
  }

  pushBubble(b: RivalBubble, nowMs: number): void {
    this.engine.pushBubble(b, nowMs);
  }

  resize(): void {
    this.engine.resize();
  }

  destroy(): void {
    this.engine.destroy();
  }

  render(world: World, opts: RenderOptions, nowMs: number): void {
    this.engine.render(world, opts, nowMs);
  }

  /** Grid `(gx, gy)` at height `zM` metres → overlay CSS px; `null` when behind the camera. */
  worldToScreen(gx: number, gy: number, zM: number): [number, number] | null {
    return this.engine.worldToScreen(gx, gy, zM);
  }
}
