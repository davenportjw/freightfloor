/**
 * Procedural PBR Micro-Surface Detail Atlas (`pbrAtlas.ts`):
 * Generates tileable 256×256 canvas normal/bump & micro-albedo detail textures once per WebGL
 * context so 3D crates, pallets, painted forklifts, steel racks, and trailers catch authentic
 * grazing light micro-relief instead of uniform flat solid fills.
 *
 * Zero external assets, deterministic output, and strictly Node-safe (returns nulls when DOM
 * canvas is unavailable).
 */
import * as THREE from 'three';

export interface PbrDetailTextures {
  /** Subtle kraft/corrugated fiber bump map for `matte` cardboard & wood props. */
  matteBump: THREE.CanvasTexture | null;
  /** Subtle industrial powder-coat / painted metal micro-relief bump map for `satin`. */
  satinBump: THREE.CanvasTexture | null;
  /** Brushed galvanized steel / slotted perforation bump map for `metal` masts & racks. */
  metalBump: THREE.CanvasTexture | null;
  dispose(): void;
}

function hash2(x: number, y: number, salt: number): number {
  let h = (Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) + Math.imul(salt | 0, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function makeTileTex(cv: HTMLCanvasElement, repeatX = 1, repeatY = 1): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.NoColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

/** Synthesize tileable procedural PBR micro-bump textures for `matte`, `satin`, and `metal`. */
export function createPbrDetailTextures(): PbrDetailTextures {
  if (typeof document === 'undefined') {
    return { matteBump: null, satinBump: null, metalBump: null, dispose: () => {} };
  }

  const S = 256;

  // 1. Matte kraft corrugated cardboard / wood slat micro-grain bump.
  const mCv = document.createElement('canvas');
  mCv.width = S;
  mCv.height = S;
  const mg = mCv.getContext('2d');
  if (mg) {
    mg.fillStyle = 'rgb(128,128,128)';
    mg.fillRect(0, 0, S, S);
    // Fine corrugated vertical fluting ribs + fiber streaks
    for (let x = 0; x < S; x += 4) {
      mg.fillStyle = x % 8 === 0 ? 'rgba(255,255,255,0.14)' : 'rgba(0,0,0,0.12)';
      mg.fillRect(x, 0, 2, S);
    }
    for (let y = 0; y < S; y += 2) {
      const n = hash2(y, 17, 1);
      if (n > 0.55) {
        mg.fillStyle = `rgba(255,255,255,${((n - 0.55) * 0.22).toFixed(3)})`;
        mg.fillRect(0, y, S, 1);
      } else if (n < 0.35) {
        mg.fillStyle = `rgba(0,0,0,${((0.35 - n) * 0.24).toFixed(3)})`;
        mg.fillRect(0, y, S, 1);
      }
    }
    // Subtle center tape seam band across boxes
    mg.fillStyle = 'rgba(215,215,215,0.28)';
    mg.fillRect(S * 0.44, 0, S * 0.12, S);
    mg.fillStyle = 'rgba(60,60,60,0.25)';
    mg.fillRect(S * 0.44, 0, 1.5, S);
    mg.fillRect(S * 0.56, 0, 1.5, S);
  }

  // 2. Satin painted steel orange-peel + faint panel seam relief.
  const sCv = document.createElement('canvas');
  sCv.width = S;
  sCv.height = S;
  const sg = sCv.getContext('2d');
  if (sg) {
    sg.fillStyle = 'rgb(128,128,128)';
    sg.fillRect(0, 0, S, S);
    for (let i = 0; i < 2400; i++) {
      const x = Math.floor(hash2(i, 3, 2) * S);
      const y = Math.floor(hash2(i, 7, 3) * S);
      const bright = hash2(i, 11, 4) > 0.5;
      sg.fillStyle = bright ? 'rgba(255,255,255,0.09)' : 'rgba(0,0,0,0.09)';
      sg.fillRect(x, y, 2, 2);
    }
    // Crisp inset recessed industrial panel line near edge
    sg.strokeStyle = 'rgba(40,40,40,0.38)';
    sg.lineWidth = 2;
    sg.strokeRect(8, 8, S - 16, S - 16);
    sg.strokeStyle = 'rgba(230,230,230,0.26)';
    sg.lineWidth = 1;
    sg.strokeRect(10, 10, S - 20, S - 20);
  }

  // 3. Brushed structural steel + slotted rack bolt perforations.
  const tCv = document.createElement('canvas');
  tCv.width = S;
  tCv.height = S;
  const tg = tCv.getContext('2d');
  if (tg) {
    tg.fillStyle = 'rgb(128,128,128)';
    tg.fillRect(0, 0, S, S);
    // Horizontal brushed mill grain
    for (let y = 0; y < S; y++) {
      const v = hash2(y, 31, 5);
      tg.fillStyle = v > 0.5 ? `rgba(255,255,255,${((v - 0.5) * 0.28).toFixed(3)})` : `rgba(0,0,0,${((0.5 - v) * 0.28).toFixed(3)})`;
      tg.fillRect(0, y, S, 1);
    }
    // Faint recessed structural rivet/slot pattern
    tg.fillStyle = 'rgba(32,32,32,0.42)';
    for (let y = 16; y < S; y += 32) {
      for (let x = 16; x < S; x += 32) {
        tg.fillRect(x - 2, y - 3, 4, 6);
      }
    }
  }

  const matteBump = makeTileTex(mCv, 1, 1);
  const satinBump = makeTileTex(sCv, 1, 1);
  const metalBump = makeTileTex(tCv, 1, 1);

  return {
    matteBump,
    satinBump,
    metalBump,
    dispose() {
      matteBump.dispose();
      satinBump.dispose();
      metalBump.dispose();
    },
  };
}
