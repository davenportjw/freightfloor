/**
 * Procedural top-down warehouse floor painter producing paired color + PBR roughness + grayscale
 * bump canvases (up to 64 px/tile, capped at 4096 px) shared by Cab View and Three.js PBR rendering.
 *
 * Includes:
 * - Site-specific regional floor character (`den-1` industrial concrete, `slc-2` greenhouse slate
 *   + drainage grates, `phx-3` ESD cleanroom grid, `abq-4` warm adobe terracotta concrete)
 * - Concrete slab expansion joints + deterministic per-tile micro-grain
 * - Subtle rubber tyre-wear tracks along `map.hwyY`, `map.hwyX`, and the main west apron
 * - Safety-yellow hazard hatching around west docks, east shipping bays, and charger pads
 * - Painted `FREIGHT FLOOR` apron stencil (matching `WarehouseRenderer.drawFloorBrandStencil`)
 * - Baked soft ambient occlusion halos under racks & structures
 * - Matching grayscale roughness map (smooth glossy highways & PHX cleanroom vs matte concrete
 *   joints & hazard paint) for `THREE.MeshStandardMaterial.roughnessMap`
 * - Matching grayscale height/bump map embossing concrete slab expansion joints, SLC-2 drainage
 *   grates, PHX-3 ESD micro-grid seams, and hazard-stripe edges for `THREE.MeshStandardMaterial.bumpMap`
 */
import { getCanonicalBaseSiteId } from '@warehouse/protocol';
import { getSiteTheme, laneDir, type WorldMap } from '@warehouse/sim';
import { getSiteVisuals } from './scenery.js';

export const MAX_FLOOR_PX_PER_TILE = 64;
export const MAX_FLOOR_TEX_DIM = 4096;

export interface FloorCanvasOptions {
  /** Target pixels per tile (up to 64, auto-clamped so max(w, h) * pxPerTile <= maxTextureSize). */
  pxPerTile?: number;
  /** Maximum canvas width/height in pixels (default 4096). */
  maxTextureSize?: number;
  /** Optional canvas factory (defaults to `document.createElement('canvas')`), useful in headless tests. */
  createCanvas?: (width: number, height: number) => HTMLCanvasElement;
}

export interface WarehouseFloorTextures {
  colorCanvas: HTMLCanvasElement;
  roughnessCanvas: HTMLCanvasElement;
  bumpCanvas: HTMLCanvasElement;
  pxPerTile: number;
}

interface RegionalRoughness {
  /** Base ambient floor roughness byte (0 = mirror smooth, 255 = completely matte). */
  ambient: number;
  /** Burnished highway concrete/epoxy roughness byte. */
  highway: number;
  /** Expansion joint & seam roughness byte. */
  joint: number;
  /** Rubber tyre-wear lane roughness byte. */
  tireWear: number;
  /** Painted hazard stripe & stencil roughness byte. */
  paint: number;
  /** Cold/wet or metallic accent roughness byte (e.g. drainage grates). */
  glossAccent: number;
}

const SITE_ROUGHNESS: Record<'den-1' | 'slc-2' | 'phx-3' | 'abq-4', RegionalRoughness> = {
  'den-1': { ambient: 176, highway: 122, joint: 236, tireWear: 162, paint: 214, glossAccent: 98 },
  'slc-2': { ambient: 192, highway: 142, joint: 232, tireWear: 168, paint: 216, glossAccent: 88 },
  'phx-3': { ambient: 92, highway: 74, joint: 178, tireWear: 108, paint: 186, glossAccent: 60 },
  'abq-4': { ambient: 206, highway: 156, joint: 240, tireWear: 176, paint: 222, glossAccent: 112 },
};

/** Fast deterministic hash in [0, 1) for repeatable concrete/slate grain without PRNG drift. */
function hash2d(x: number, y: number, salt = 0): number {
  let h = (x * 374761393 + y * 668265263 + salt * 1442695041) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function gray(v: number): string {
  const b = Math.max(0, Math.min(255, Math.round(v)));
  return `rgb(${b},${b},${b})`;
}

function makeCanvas(
  w: number,
  h: number,
  factory?: (width: number, height: number) => HTMLCanvasElement,
): HTMLCanvasElement {
  if (factory) return factory(w, h);
  const cv = document.createElement('canvas');
  cv.width = w;
  cv.height = h;
  return cv;
}

/** Paint diagonal safety-yellow / slate hazard hatching clipped to a rectangle in pixel coords. */
function paintHazardHatch(
  cg: CanvasRenderingContext2D,
  rg: CanvasRenderingContext2D,
  bg: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  S: number,
  roughPaint: string,
): void {
  if (w <= 0 || h <= 0) return;
  const stripe = Math.max(3, S * 0.16);

  cg.save();
  cg.beginPath();
  cg.rect(x, y, w, h);
  cg.clip();
  cg.fillStyle = 'rgba(251, 191, 36, 0.78)';
  cg.fillRect(x, y, w, h);
  cg.strokeStyle = 'rgba(30, 41, 59, 0.62)';
  cg.lineWidth = stripe * 0.48;
  const span = w + h;
  cg.beginPath();
  for (let d = -h; d < span; d += stripe * 1.45) {
    cg.moveTo(x + d, y);
    cg.lineTo(x + d - h, y + h);
  }
  cg.stroke();
  cg.restore();

  cg.save();
  cg.strokeStyle = 'rgba(180, 83, 9, 0.78)';
  cg.lineWidth = Math.max(1, S * 0.045);
  cg.strokeRect(x + 0.5, y + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
  cg.restore();

  // Hazard paint is visibly matte on the roughness map.
  rg.fillStyle = roughPaint;
  rg.fillRect(x, y, w, h);

  // Emboss painted hazard-stripe edges & diagonal safety tape ribs onto bump map.
  bg.save();
  bg.beginPath();
  bg.rect(x, y, w, h);
  bg.clip();
  bg.fillStyle = gray(148);
  bg.fillRect(x, y, w, h);
  bg.strokeStyle = gray(110);
  bg.lineWidth = Math.max(1, stripe * 0.46);
  bg.beginPath();
  for (let d = -h; d < span; d += stripe * 1.45) {
    bg.moveTo(x + d, y);
    bg.lineTo(x + d - h, y + h);
  }
  bg.stroke();
  bg.restore();

  bg.save();
  bg.strokeStyle = gray(192);
  bg.lineWidth = Math.max(1.2, S * 0.05);
  bg.strokeRect(x + 0.5, y + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
  bg.strokeStyle = gray(86);
  bg.lineWidth = Math.max(0.8, S * 0.025);
  bg.strokeRect(x - 0.5, y - 0.5, Math.max(0, w + 1), Math.max(0, h + 1));
  bg.restore();
}

/** Paint the top-down `FREIGHT FLOOR` apron stencil (matching `renderer.ts`'s `drawFloorBrandStencil`). */
function paintFloorBrandStencil(
  cg: CanvasRenderingContext2D,
  rg: CanvasRenderingContext2D,
  bg: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  S: number,
  roughPaint: string,
): void {
  const rx = 1.18;
  const ry = 1.05;
  const x0 = (cx - rx) * S;
  const y0 = (cy - ry) * S;
  const w = rx * 2 * S;
  const h = ry * 2 * S;
  const scale = S / 32;

  cg.save();
  cg.fillStyle = 'rgba(248, 250, 252, 0.80)';
  cg.fillRect(x0, y0, w, h);
  cg.strokeStyle = 'rgba(217, 119, 6, 0.70)';
  cg.lineWidth = Math.max(1.2, 1.8 * scale);
  cg.strokeRect(x0, y0, w, h);

  // Top safety-amber header strip inside the stencil pad.
  cg.fillStyle = 'rgba(254, 243, 199, 0.92)';
  cg.fillRect((cx - rx + 0.1) * S, (cy - ry + 0.1) * S, (rx * 2 - 0.2) * S, 0.32 * S);

  cg.translate(cx * S, cy * S);
  cg.scale(scale, scale);
  cg.textAlign = 'center';
  cg.textBaseline = 'middle';

  cg.fillStyle = '#B45309';
  cg.font = '900 6.5px Inter, system-ui, sans-serif';
  cg.fillText('▲ SHIFT RUN ▲', 0, -24);

  cg.fillStyle = '#0F172A';
  cg.font = '900 13px Inter, system-ui, sans-serif';
  cg.fillText('FREIGHT', 0, -4);

  cg.fillStyle = '#D97706';
  cg.font = '900 13px Inter, system-ui, sans-serif';
  cg.fillText('FLOOR', 0, 12);

  cg.fillStyle = '#64748B';
  cg.font = '800 5.5px "JetBrains Mono", monospace';
  cg.fillText('GRAB · THREAD · DROP', 0, 25);
  cg.restore();

  rg.fillStyle = roughPaint;
  rg.fillRect(x0, y0, w, h);

  // Subtle painted epoxy pad coat + border lip on bump map.
  bg.save();
  bg.fillStyle = gray(136);
  bg.fillRect(x0, y0, w, h);
  bg.strokeStyle = gray(162);
  bg.lineWidth = Math.max(1.2, 1.8 * scale);
  bg.strokeRect(x0, y0, w, h);
  bg.restore();
}

/**
 * Paint paired top-down diffuse color, grayscale PBR roughness, and grayscale bump canvases for `map`.
 * Resolution scales up to 64 px/tile while keeping both dimensions <= 4096 px.
 */
export function paintWarehouseFloor(
  map: WorldMap,
  siteId: string | undefined,
  opts: FloorCanvasOptions = {},
): WarehouseFloorTextures {
  const theme = getSiteTheme(siteId);
  const baseSite = getCanonicalBaseSiteId(theme.id);
  const vis = getSiteVisuals(siteId);
  const rough = SITE_ROUGHNESS[baseSite];

  const W = Math.max(1, map.w);
  const H = Math.max(1, map.h);
  const targetPx = Math.max(8, Math.min(MAX_FLOOR_PX_PER_TILE, Math.floor(opts.pxPerTile ?? MAX_FLOOR_PX_PER_TILE)));
  const maxDim = Math.max(256, Math.min(MAX_FLOOR_TEX_DIM, Math.floor(opts.maxTextureSize ?? MAX_FLOOR_TEX_DIM)));
  const pxPerTile = Math.max(8, Math.min(targetPx, Math.floor(maxDim / Math.max(W, H))));
  const S = pxPerTile;

  const colorCanvas = makeCanvas(W * S, H * S, opts.createCanvas);
  const roughnessCanvas = makeCanvas(W * S, H * S, opts.createCanvas);
  const bumpCanvas = makeCanvas(W * S, H * S, opts.createCanvas);
  const cg = colorCanvas.getContext('2d');
  const rg = roughnessCanvas.getContext('2d');
  const bg = bumpCanvas.getContext('2d');
  if (!cg || !rg || !bg) {
    throw new Error('paintWarehouseFloor: Canvas2D context unavailable');
  }

  const rectColor = (x0: number, y0: number, x1: number, y1: number, col: string) => {
    cg.fillStyle = col;
    cg.fillRect(x0 * S, y0 * S, (x1 - x0) * S, (y1 - y0) * S);
  };
  const rectRough = (x0: number, y0: number, x1: number, y1: number, col: string) => {
    rg.fillStyle = col;
    rg.fillRect(x0 * S, y0 * S, (x1 - x0) * S, (y1 - y0) * S);
  };
  const rectBump = (x0: number, y0: number, x1: number, y1: number, col: string) => {
    bg.fillStyle = col;
    bg.fillRect(x0 * S, y0 * S, (x1 - x0) * S, (y1 - y0) * S);
  };

  // 1. Base border, ambient floor, district regions, and highways (color + roughness + bump).
  rectColor(0, 0, W, H, vis.floorBorder);
  rectRough(0, 0, W, H, gray(228));
  rectBump(0, 0, W, H, gray(120));

  const hwyRough = gray(rough.highway);
  const ambRough = gray(rough.ambient);
  const jointRough = gray(rough.joint);
  const tireRough = gray(rough.tireWear);
  const paintRough = gray(rough.paint);

  if (W > 2 && H > 2) {
    rectColor(1, 1, W - 1, H - 1, vis.kfloor.ambient);
    rectRough(1, 1, W - 1, H - 1, ambRough);
    rectBump(1, 1, W - 1, H - 1, gray(128));

    for (const a of map.areas) {
      const x0 = Math.max(1, a.x);
      const y0 = Math.max(1, a.y);
      const x1 = Math.min(W - 1, a.x + a.w);
      const y1 = Math.min(H - 1, a.y + a.h);
      const col = vis.kfloor[a.kind];
      if (col && col !== vis.kfloor.ambient) {
        rectColor(x0, y0, x1, y1, col);
      }
      // Subtle roughness differences by zone (cold / cleanroom staging slightly slicker).
      if (a.kind === 'cold' || a.kind === 'staging') {
        rectRough(x0, y0, x1, y1, gray(Math.max(58, rough.ambient - 24)));
      } else if (a.kind === 'office') {
        rectRough(x0, y0, x1, y1, gray(Math.max(96, rough.ambient - 16)));
      }
    }

    for (const h of map.hwyY) {
      if (h >= 1 && h + 2 <= H - 1) {
        rectColor(1, h, W - 1, h + 2, vis.hwyFill);
        rectRough(1, h, W - 1, h + 2, hwyRough);
      }
    }
    if (W > 6) {
      rectColor(4, 1, 6, H - 1, vis.hwyFill);
      rectRough(4, 1, 6, H - 1, hwyRough);
    }
    for (const hx of map.hwyX) {
      if (hx >= 1 && hx + 1 <= W - 1) {
        rectColor(hx, 1, hx + 1, H - 1, vis.hwyFill);
        rectRough(hx, 1, hx + 1, H - 1, hwyRough);
      }
    }
  }

  // 2. Deterministic per-tile surface grain & regional floor character.
  if (W > 2 && H > 2) {
    for (let y = 1; y < H - 1; y++) {
      for (let x = 1; x < W - 1; x++) {
        const n = hash2d(x, y, 1);
        const m = hash2d(x, y, 2);
        if (baseSite === 'slc-2') {
          // Greenhouse slate variation (cool botanical stone modulation).
          const delta = (n - 0.5) * 0.065;
          cg.fillStyle = delta > 0 ? `rgba(255,255,255,${delta.toFixed(3)})` : `rgba(20,58,38,${(-delta).toFixed(3)})`;
          cg.fillRect(x * S, y * S, S, S);
        } else if (baseSite === 'abq-4') {
          // Warm adobe terracotta concrete tonal slabs.
          const delta = (n - 0.5) * 0.07;
          cg.fillStyle = delta > 0 ? `rgba(254,243,199,${delta.toFixed(3)})` : `rgba(124,45,18,${(-delta).toFixed(3)})`;
          cg.fillRect(x * S, y * S, S, S);
        } else if (baseSite === 'phx-3') {
          // Crisp low-variance cleanroom epoxy tile modulation.
          if (n > 0.65) {
            cg.fillStyle = `rgba(186,230,253,${((n - 0.65) * 0.08).toFixed(3)})`;
            cg.fillRect(x * S, y * S, S, S);
          }
        } else {
          // DEN-1 industrial poured concrete tonal micro-variation.
          const delta = (n - 0.5) * 0.055;
          cg.fillStyle = delta > 0 ? `rgba(255,255,255,${delta.toFixed(3)})` : `rgba(15,23,42,${(-delta).toFixed(3)})`;
          cg.fillRect(x * S, y * S, S, S);
        }

        // Subtle deterministic concrete / adobe aggregate speckle dots (4 per tile when S >= 24).
        if (S >= 24 && baseSite !== 'phx-3') {
          const dotAlpha = baseSite === 'abq-4' ? 0.065 : 0.045;
          cg.fillStyle =
            baseSite === 'abq-4'
              ? `rgba(120,53,15,${dotAlpha})`
              : baseSite === 'slc-2'
                ? `rgba(20,83,45,${dotAlpha})`
                : `rgba(30,41,59,${dotAlpha})`;
          const dotSz = Math.max(1, S * 0.045);
          for (let k = 0; k < 3; k++) {
            const dx = hash2d(x * 7 + k, y * 11 + k, 3);
            const dy = hash2d(x * 13 + k, y * 5 + k, 4);
            cg.fillRect((x + dx) * S, (y + dy) * S, dotSz, dotSz);
          }
        }

        // Subtle roughness & bump relief jitter per tile so PBR reflections break up naturally.
        if (Math.abs(m - 0.5) > 0.18) {
          rg.fillStyle = m > 0.5 ? 'rgba(255,255,255,0.045)' : 'rgba(0,0,0,0.045)';
          rg.fillRect(x * S, y * S, S, S);
          if (baseSite !== 'phx-3') {
            bg.fillStyle = m > 0.5 ? gray(133) : gray(123);
            bg.fillRect(x * S, y * S, S, S);
          }
        }
      }
    }

    // Regional architectural floor details:
    if (baseSite === 'phx-3') {
      // ESD cleanroom conductive micro-grid (sub-tile lines + copper/cyan grounding nodes).
      cg.save();
      cg.strokeStyle = 'rgba(2, 132, 199, 0.10)';
      cg.lineWidth = Math.max(0.75, S * 0.02);
      cg.beginPath();
      for (let x = 1; x < W - 1; x++) {
        const mx = (x + 0.5) * S;
        cg.moveTo(mx, S);
        cg.lineTo(mx, (H - 1) * S);
      }
      for (let y = 1; y < H - 1; y++) {
        const my = (y + 0.5) * S;
        cg.moveTo(S, my);
        cg.lineTo((W - 1) * S, my);
      }
      cg.stroke();
      cg.fillStyle = 'rgba(14, 165, 233, 0.28)';
      const rNode = Math.max(1, S * 0.04);
      for (let y = 2; y < H - 1; y += 2) {
        for (let x = 2; x < W - 1; x += 2) {
          cg.fillRect(x * S - rNode, y * S - rNode, rNode * 2, rNode * 2);
        }
      }
      cg.restore();

      // Emboss PHX-3 ESD micro-grid seams (recessed lines) and slightly raised grounding nodes on bump map.
      bg.save();
      bg.strokeStyle = gray(84);
      bg.lineWidth = Math.max(1, S * 0.028);
      bg.beginPath();
      for (let x = 1; x < W - 1; x++) {
        const mx = (x + 0.5) * S;
        bg.moveTo(mx, S);
        bg.lineTo(mx, (H - 1) * S);
      }
      for (let y = 1; y < H - 1; y++) {
        const my = (y + 0.5) * S;
        bg.moveTo(S, my);
        bg.lineTo((W - 1) * S, my);
      }
      bg.stroke();
      bg.fillStyle = gray(172);
      for (let y = 2; y < H - 1; y += 2) {
        for (let x = 2; x < W - 1; x += 2) {
          bg.fillRect(x * S - rNode, y * S - rNode, rNode * 2, rNode * 2);
        }
      }
      bg.restore();
    } else if (baseSite === 'slc-2') {
      // Greenhouse metallic floor drainage grates along highway margins.
      cg.save();
      bg.save();
      const slatStep = Math.max(2, S * 0.11);
      for (const h of map.hwyY) {
        if (h < 1 || h + 2 > H - 1) continue;
        for (let x = 3; x < W - 2; x += 5) {
          const gx = (x + 0.15) * S;
          const gy = (h + 0.05) * S;
          const gw = 0.7 * S;
          const gh = 0.22 * S;
          cg.fillStyle = '#334155';
          cg.fillRect(gx, gy, gw, gh);
          cg.fillStyle = '#94A3B8';
          // Deep recessed drain channel + raised metallic grate slats on bump map.
          bg.fillStyle = gray(34);
          bg.fillRect(gx, gy, gw, gh);
          bg.fillStyle = gray(212);
          for (let sx = gx + slatStep * 0.5; sx < gx + gw - 1; sx += slatStep) {
            const slatW = Math.max(1, slatStep * 0.42);
            const slatH = Math.max(1, gh - 2);
            cg.fillRect(sx, gy + 1, slatW, slatH);
            bg.fillRect(sx, gy + 1, slatW, slatH);
          }
          bg.strokeStyle = gray(176);
          bg.lineWidth = Math.max(1, S * 0.025);
          bg.strokeRect(gx, gy, gw, gh);
          rg.fillStyle = gray(rough.glossAccent);
          rg.fillRect(gx, gy, gw, gh);
        }
      }
      bg.restore();
      cg.restore();
    } else if (baseSite === 'abq-4') {
      // Adobe terracotta trim strip framing the interior warehouse perimeter.
      cg.save();
      cg.strokeStyle = 'rgba(154, 52, 18, 0.22)';
      cg.lineWidth = Math.max(2, S * 0.12);
      cg.strokeRect(1.12 * S, 1.12 * S, (W - 2.24) * S, (H - 2.24) * S);
      cg.restore();

      bg.save();
      bg.strokeStyle = gray(152);
      bg.lineWidth = Math.max(2, S * 0.12);
      bg.strokeRect(1.12 * S, 1.12 * S, (W - 2.24) * S, (H - 2.24) * S);
      bg.restore();
    }
  }

  // 3. Concrete slab expansion joints (every 3 tiles) + subtle tile grid lines.
  cg.save();
  cg.strokeStyle = vis.gridStroke;
  cg.lineWidth = Math.max(0.75, S * 0.022);
  cg.beginPath();
  for (let x = 0; x <= W; x++) {
    cg.moveTo(x * S + 0.5, 0);
    cg.lineTo(x * S + 0.5, H * S);
  }
  for (let y = 0; y <= H; y++) {
    cg.moveTo(0, y * S + 0.5);
    cg.lineTo(W * S, y * S + 0.5);
  }
  cg.stroke();

  const slabStep = baseSite === 'phx-3' ? 2 : 3;
  const jointWidth = Math.max(1.2, S * 0.042);
  cg.strokeStyle =
    baseSite === 'abq-4'
      ? 'rgba(120, 53, 15, 0.16)'
      : baseSite === 'slc-2'
        ? 'rgba(20, 83, 45, 0.16)'
        : baseSite === 'phx-3'
          ? 'rgba(14, 116, 144, 0.16)'
          : 'rgba(15, 23, 42, 0.14)';
  cg.lineWidth = jointWidth;
  cg.beginPath();
  for (let x = slabStep; x < W; x += slabStep) {
    cg.moveTo(x * S, S);
    cg.lineTo(x * S, (H - 1) * S);
  }
  for (let y = slabStep; y < H; y += slabStep) {
    cg.moveTo(S, y * S);
    cg.lineTo((W - 1) * S, y * S);
  }
  cg.stroke();
  cg.restore();

  // Mirror expansion joints onto roughness map as matte grooves and onto bump map as embossed channels.
  rg.save();
  rg.strokeStyle = jointRough;
  rg.lineWidth = Math.max(1.5, jointWidth * 1.25);
  rg.beginPath();
  for (let x = slabStep; x < W; x += slabStep) {
    rg.moveTo(x * S, S);
    rg.lineTo(x * S, (H - 1) * S);
  }
  for (let y = slabStep; y < H; y += slabStep) {
    rg.moveTo(S, y * S);
    rg.lineTo((W - 1) * S, y * S);
  }
  rg.stroke();
  rg.restore();

  bg.save();
  // Subtle per-tile floor seam hairline
  bg.strokeStyle = gray(112);
  bg.lineWidth = Math.max(0.75, S * 0.02);
  bg.beginPath();
  for (let x = 1; x < W; x++) {
    bg.moveTo(x * S + 0.5, S);
    bg.lineTo(x * S + 0.5, (H - 1) * S);
  }
  for (let y = 1; y < H; y++) {
    bg.moveTo(S, y * S + 0.5);
    bg.lineTo((W - 1) * S, y * S + 0.5);
  }
  bg.stroke();

  // Raised chamfer shoulder + deep recessed concrete expansion joint groove
  const shoulderOff = Math.max(1, jointWidth * 0.7);
  bg.strokeStyle = gray(148);
  bg.lineWidth = Math.max(1, jointWidth * 0.65);
  bg.beginPath();
  for (let x = slabStep; x < W; x += slabStep) {
    bg.moveTo(x * S + shoulderOff, S);
    bg.lineTo(x * S + shoulderOff, (H - 1) * S);
  }
  for (let y = slabStep; y < H; y += slabStep) {
    bg.moveTo(S, y * S + shoulderOff);
    bg.lineTo((W - 1) * S, y * S + shoulderOff);
  }
  bg.stroke();

  bg.strokeStyle = gray(44);
  bg.lineWidth = Math.max(1.5, jointWidth * 1.2);
  bg.beginPath();
  for (let x = slabStep; x < W; x += slabStep) {
    bg.moveTo(x * S, S);
    bg.lineTo(x * S, (H - 1) * S);
  }
  for (let y = slabStep; y < H; y += slabStep) {
    bg.moveTo(S, y * S);
    bg.lineTo((W - 1) * S, y * S);
  }
  bg.stroke();
  bg.restore();

  // 4. Subtle rubber tyre-wear streaks along horizontal and vertical highways.
  if (W > 2 && H > 2) {
    const streakColor =
      baseSite === 'phx-3' ? 'rgba(30, 58, 95, 0.055)' : 'rgba(15, 23, 42, 0.075)';
    const trackW = Math.max(1.5, S * 0.13);
    cg.save();
    cg.fillStyle = streakColor;
    rg.save();
    rg.fillStyle = tireRough;

    for (const h of map.hwyY) {
      if (h < 1 || h + 2 > H - 1) continue;
      // Dual wheel tracks in both westbound and eastbound lanes.
      for (const off of [0.3, 0.72, 1.28, 1.7]) {
        const ty = (h + off) * S - trackW / 2;
        cg.fillRect(1.2 * S, ty, (W - 2.4) * S, trackW);
        rg.fillRect(1.2 * S, ty, (W - 2.4) * S, trackW * 0.85);
      }
    }
    if (W > 6) {
      for (const off of [4.3, 4.72, 5.28, 5.7]) {
        const tx = off * S - trackW / 2;
        cg.fillRect(tx, 1.2 * S, trackW, (H - 2.4) * S);
        rg.fillRect(tx, 1.2 * S, trackW * 0.85, (H - 2.4) * S);
      }
    }
    for (const hx of map.hwyX) {
      if (hx < 1 || hx + 1 > W - 1) continue;
      for (const off of [0.28, 0.72]) {
        const tx = (hx + off) * S - trackW / 2;
        cg.fillRect(tx, 1.2 * S, trackW, (H - 2.4) * S);
        rg.fillRect(tx, 1.2 * S, trackW * 0.85, (H - 2.4) * S);
      }
    }
    cg.restore();
    rg.restore();
  }

  // 5. Baked multi-stage ambient occlusion halos under racks & structures + overhead luminaire light pools.
  //    Tight dark contact shadow + wider soft bounce trough grounds static geometry cleanly.
  cg.save();
  const offPx = W * S + S * 4;
  cg.shadowOffsetX = offPx;
  cg.fillStyle = '#000';
  // Wide soft architectural under-rack ambient trough
  cg.shadowColor = 'rgba(15,23,42,0.34)';
  cg.shadowBlur = S * 0.56;
  for (const r of map.racks) {
    cg.fillRect(-offPx + (r.x + 0.03) * S, (r.y + 0.03) * S, S * 0.94, S * 0.94);
  }
  for (const st of map.structs) {
    cg.fillRect(-offPx + st.x * S, st.y * S, st.w * S, st.h * S);
  }
  // Tight crisp baseplate contact crease
  cg.shadowColor = 'rgba(15,23,42,0.52)';
  cg.shadowBlur = S * 0.16;
  for (const r of map.racks) {
    cg.fillRect(-offPx + (r.x + 0.04) * S, (r.y + 0.04) * S, S * 0.92, S * 0.92);
  }
  for (const st of map.structs) {
    cg.fillRect(-offPx + st.x * S, st.y * S, st.w * S, st.h * S);
  }
  cg.restore();

  // Subtle baked overhead high-bay luminaire floor pools aligned with the ceiling truss grid
  // so aisles have organic light-and-shadow rhythm instead of uniform flat grey concrete.
  if (typeof cg.createRadialGradient === 'function' && W > 6 && H > 6) {
    const trussRows = Math.max(4, Math.min(8, Math.round((H * 1.5) / 7.5)));
    const lampCols = Math.max(3, Math.min(7, Math.round((W * 1.5) / 9.5)));
    const poolRadius = S * 3.4;
    const poolRgb =
      baseSite === 'phx-3'
        ? '214,244,255'
        : baseSite === 'abq-4'
          ? '255,238,206'
          : baseSite === 'slc-2'
            ? '234,255,240'
            : '248,252,255';

    cg.save();
    for (let row = 0; row < trussRows; row++) {
      const py = H * ((row + 0.5) / trussRows) * S;
      for (let col = 0; col < lampCols; col++) {
        const px = W * (0.1 + ((col + 0.5) / lampCols) * 0.8) * S;
        const grad = cg.createRadialGradient(px, py, S * 0.35, px, py, poolRadius);
        grad.addColorStop(0.0, `rgba(${poolRgb},0.095)`);
        grad.addColorStop(0.45, `rgba(${poolRgb},0.04)`);
        grad.addColorStop(1.0, `rgba(${poolRgb},0.0)`);
        cg.fillStyle = grad;
        cg.fillRect(px - poolRadius, py - poolRadius, poolRadius * 2, poolRadius * 2);
      }
    }
    cg.restore();
  }

  // 6. Painted FREIGHT FLOOR apron stencils (matching `renderer.ts`'s `drawFloorBrandStencil`).
  if (W >= 20 && H >= 20) {
    paintFloorBrandStencil(cg, rg, bg, 2.5, 2.7, S, paintRough);
    paintFloorBrandStencil(cg, rg, bg, 2.5, 11.2, S, paintRough);
  }

  // 7. One-way lane chevrons.
  cg.save();
  cg.strokeStyle = 'rgba(71,85,105,0.55)';
  cg.lineWidth = Math.max(1, S * 0.05);
  cg.lineJoin = 'round';
  cg.beginPath();
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      if ((x + y) % 3) continue;
      const d = laneDir(map, x, y);
      if (!d) continue;
      const cx = x + 0.5;
      const cy = y + 0.5;
      const px = -d[1];
      const py = d[0];
      cg.moveTo((cx - d[0] * 0.1 + px * 0.15) * S, (cy - d[1] * 0.1 + py * 0.15) * S);
      cg.lineTo((cx + d[0] * 0.2) * S, (cy + d[1] * 0.2) * S);
      cg.lineTo((cx - d[0] * 0.1 - px * 0.15) * S, (cy - d[1] * 0.1 - py * 0.15) * S);
    }
  }
  cg.stroke();
  cg.restore();

  // 8. Dashed highway centre lines & district outlines.
  cg.save();
  cg.setLineDash([S * 0.25, S * 0.25]);
  cg.strokeStyle = vis.hwyLaneDash;
  cg.lineWidth = Math.max(1, S * 0.05);
  cg.beginPath();
  for (const h of map.hwyY) {
    cg.moveTo(1 * S, (h + 1) * S);
    cg.lineTo((W - 1) * S, (h + 1) * S);
  }
  if (W > 6) {
    cg.moveTo(5 * S, 1 * S);
    cg.lineTo(5 * S, (H - 1) * S);
  }
  cg.stroke();

  cg.setLineDash([S * 0.22, S * 0.18]);
  cg.lineWidth = Math.max(1.5, S * 0.07);
  for (const a of map.areas) {
    if (a.kind === 'office') continue;
    cg.strokeStyle = vis.kout[a.kind];
    cg.strokeRect(a.x * S, a.y * S, a.w * S, a.h * S);
  }
  cg.restore();

  // 9. Safety-yellow hazard hatching around west docks, east shipping bays, and charger pads.
  const hatchBand = 0.2 * S;
  for (const dk of map.westDocks) {
    paintHazardHatch(cg, rg, bg, 1.0 * S, (dk.y - 0.15) * S, 0.28 * S, 1.3 * S, S, paintRough);
  }

  for (const b of map.bays) {
    if (!b.tiles.length) continue;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const t of b.tiles) {
      if (t.x < minX) minX = t.x;
      if (t.x + 1 > maxX) maxX = t.x + 1;
      if (t.y < minY) minY = t.y;
      if (t.y + 1 > maxY) maxY = t.y + 1;
    }
    paintHazardHatch(
      cg,
      rg,
      bg,
      minX * S - hatchBand,
      minY * S - hatchBand,
      (maxX - minX) * S + hatchBand * 2,
      (maxY - minY) * S + hatchBand * 2,
      S,
      paintRough,
    );
  }

  // East bay drop pads (drawn crisp inside their hazard frame).
  for (const b of map.bays) {
    const isRet = b.id === 'RET';
    const net = b.isTransferBay;
    for (const t of b.tiles) {
      cg.fillStyle = isRet ? '#FEF3C7' : net ? '#C7D2FE' : '#BFD3F2';
      cg.fillRect(t.x * S, t.y * S, S, S);
      cg.strokeStyle = isRet ? '#D97706' : net ? '#6366F1' : '#3B82F6';
      cg.lineWidth = Math.max(1.5, S * 0.045);
      cg.strokeRect(t.x * S + 1, t.y * S + 1, S - 2, S - 2);
      rg.fillStyle = gray(Math.max(100, rough.ambient - 18));
      rg.fillRect(t.x * S, t.y * S, S, S);
      bg.fillStyle = gray(132);
      bg.fillRect(t.x * S, t.y * S, S, S);
      bg.strokeStyle = gray(162);
      bg.lineWidth = Math.max(1.2, S * 0.04);
      bg.strokeRect(t.x * S + 1, t.y * S + 1, S - 2, S - 2);
    }
  }

  // Charger pads + perimeter safety hatching.
  cg.save();
  cg.textAlign = 'center';
  cg.textBaseline = 'middle';
  cg.font = `700 ${Math.round(S * 0.5)}px sans-serif`;
  for (const c of map.chargers) {
    paintHazardHatch(
      cg,
      rg,
      bg,
      c.x * S - hatchBand * 0.85,
      c.y * S - hatchBand * 0.85,
      S + hatchBand * 1.7,
      S + hatchBand * 1.7,
      S,
      paintRough,
    );
    cg.fillStyle = '#BBF7D0';
    cg.fillRect(c.x * S, c.y * S, S, S);
    cg.strokeStyle = '#16A34A';
    cg.lineWidth = Math.max(1.5, S * 0.05);
    cg.strokeRect(c.x * S + 1, c.y * S + 1, S - 2, S - 2);
    cg.fillStyle = '#15803D';
    cg.fillText('⚡', (c.x + 0.5) * S, (c.y + 0.5) * S);
    rg.fillStyle = gray(Math.max(108, rough.ambient - 14));
    rg.fillRect(c.x * S, c.y * S, S, S);
    bg.fillStyle = gray(134);
    bg.fillRect(c.x * S, c.y * S, S, S);
    bg.strokeStyle = gray(168);
    bg.lineWidth = Math.max(1.2, S * 0.045);
    bg.strokeRect(c.x * S + 1, c.y * S + 1, S - 2, S - 2);
  }
  cg.restore();

  return { colorCanvas, roughnessCanvas, bumpCanvas, pxPerTile };
}
