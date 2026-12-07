import { describe, expect, it } from 'vitest';
import { createWorld } from '@warehouse/sim';
import { MAX_FLOOR_TEX_DIM, paintWarehouseFloor } from '../../src/render/floorCanvas.js';

interface RecordedCanvas {
  width: number;
  height: number;
  fills: string[];
  strokes: string[];
  fillRectCount: number;
  strokeCount: number;
  strokeRectCount: number;
}

function createRecordingCanvasFactory() {
  const created: RecordedCanvas[] = [];
  const createCanvas = (width: number, height: number): HTMLCanvasElement => {
    const rec: RecordedCanvas = {
      width,
      height,
      fills: [],
      strokes: [],
      fillRectCount: 0,
      strokeCount: 0,
      strokeRectCount: 0,
    };
    created.push(rec);

    const noop = () => {};
    let fillStyle = '';
    let strokeStyle = '';
    const ctx = {
      save: noop,
      restore: noop,
      translate: noop,
      scale: noop,
      beginPath: noop,
      closePath: noop,
      moveTo: noop,
      lineTo: noop,
      rect: noop,
      clip: noop,
      setLineDash: noop,
      fillText: noop,
      fillRect: () => {
        rec.fillRectCount++;
        rec.fills.push(String(fillStyle));
      },
      stroke: () => {
        rec.strokeCount++;
        rec.strokes.push(String(strokeStyle));
      },
      strokeRect: () => {
        rec.strokeRectCount++;
        rec.strokes.push(String(strokeStyle));
      },
      get fillStyle() {
        return fillStyle;
      },
      set fillStyle(v: string) {
        fillStyle = v;
      },
      get strokeStyle() {
        return strokeStyle;
      },
      set strokeStyle(v: string) {
        strokeStyle = v;
      },
      lineWidth: 1,
      lineJoin: 'miter',
      font: '',
      textAlign: 'left',
      textBaseline: 'alphabetic',
      shadowColor: '',
      shadowBlur: 0,
      shadowOffsetX: 0,
    };

    return {
      width,
      height,
      getContext: (kind: string) => (kind === '2d' ? ctx : null),
    } as unknown as HTMLCanvasElement;
  };

  return { createCanvas, created };
}

describe('paintWarehouseFloor paired color + roughness + bump canvases', () => {
  it('generates paired colorCanvas, roughnessCanvas, and bumpCanvas with matching clamped dimensions', () => {
    const world = createWorld({ seed: 17, siteId: 'den-1' });
    const { createCanvas, created } = createRecordingCanvasFactory();

    const out = paintWarehouseFloor(world.map, 'den-1', {
      pxPerTile: 32,
      createCanvas,
    });

    expect(created).toHaveLength(3);
    expect(out.colorCanvas).toBeDefined();
    expect(out.roughnessCanvas).toBeDefined();
    expect(out.bumpCanvas).toBeDefined();
    expect(out.pxPerTile).toBeGreaterThanOrEqual(8);
    expect(out.colorCanvas.width).toBe(out.bumpCanvas.width);
    expect(out.colorCanvas.height).toBe(out.bumpCanvas.height);
    expect(out.roughnessCanvas.width).toBe(out.bumpCanvas.width);
    expect(out.bumpCanvas.width).toBeLessThanOrEqual(MAX_FLOOR_TEX_DIM);
    expect(out.bumpCanvas.height).toBeLessThanOrEqual(MAX_FLOOR_TEX_DIM);

    // Bump canvas records neutral base, recessed concrete slab expansion joints, and embossed hazard-stripe edges.
    const bumpRec = created[2]!;
    expect(bumpRec.fills).toContain('rgb(128,128,128)');
    expect(bumpRec.strokes).toContain('rgb(44,44,44)'); // recessed expansion joints
    expect(bumpRec.strokes).toContain('rgb(192,192,192)'); // embossed hazard-stripe edges
    expect(bumpRec.fills).toContain('rgb(148,148,148)'); // hazard hatch base relief
  });

  it('embosses regional architectural floor relief on SLC-2 grates and PHX-3 ESD micro-grid seams', () => {
    // SLC-2 drainage grates: deep drain trough rgb(34,34,34) + raised metal slats rgb(212,212,212)
    const slcWorld = createWorld({ seed: 19, siteId: 'slc-2' });
    const slcRec = createRecordingCanvasFactory();
    paintWarehouseFloor(slcWorld.map, 'slc-2', { pxPerTile: 24, createCanvas: slcRec.createCanvas });
    const slcBump = slcRec.created[2]!;
    expect(slcBump.fills).toContain('rgb(34,34,34)');
    expect(slcBump.fills).toContain('rgb(212,212,212)');

    // PHX-3 ESD micro-grid seams: recessed sub-tile grooves rgb(84,84,84) + raised nodes rgb(172,172,172)
    const phxWorld = createWorld({ seed: 23, siteId: 'phx-3' });
    const phxRec = createRecordingCanvasFactory();
    paintWarehouseFloor(phxWorld.map, 'phx-3', { pxPerTile: 24, createCanvas: phxRec.createCanvas });
    const phxBump = phxRec.created[2]!;
    expect(phxBump.strokes).toContain('rgb(84,84,84)');
    expect(phxBump.fills).toContain('rgb(172,172,172)');

    // ABQ-4 warm adobe terracotta perimeter trim relief rgb(152,152,152)
    const abqWorld = createWorld({ seed: 31, siteId: 'abq-4' });
    const abqRec = createRecordingCanvasFactory();
    paintWarehouseFloor(abqWorld.map, 'abq-4', { pxPerTile: 24, createCanvas: abqRec.createCanvas });
    const abqBump = abqRec.created[2]!;
    expect(abqBump.strokes).toContain('rgb(152,152,152)');
  });
});
