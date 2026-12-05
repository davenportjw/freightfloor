import { TILE_QUANT_SCALE } from './constants.js';

// ============================================================================
// Quantisation Helpers (1/32 tile precision)
// ============================================================================

export function quantiseCoord(v: number): number {
  return Math.round(v * TILE_QUANT_SCALE);
}

export function dequantiseCoord(q: number): number {
  return q / TILE_QUANT_SCALE;
}

export const quantizeCoord = quantiseCoord;
export const dequantizeCoord = dequantiseCoord;
