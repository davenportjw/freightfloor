/**
 * Client preference persistence (localStorage + URL query overrides).
 *
 * All reads fail gracefully when storage or `window.location` is unavailable
 * (Node unit tests, private browsing, sandboxed iframes).
 */
import { FORKLIFT_CLASSES, type ForkliftClass } from '@warehouse/protocol';
import type { DriveCameraMode } from '../render/iso.js';
import type { CameraViewMode, GfxOverride, GraphicsQuality, HudStyle } from '../ui/types.js';

export const HUD_MINIMAL_KEY = 'warehouse.hud.minimal';
export const HUD_STYLE_KEY = 'warehouse.hud.style';
export const ARCADE_ISO_STEER_KEY = 'warehouse.input.arcadeIso';
export const RACK_LIFT_KEY = 'warehouse.feature.rackLift';
export const DRIVE_CAMERA_KEY = 'warehouse.camera.driveMode';
export const CAB_VIEW_KEY = 'warehouse.camera.cabView';
export const CAMERA_VIEW_KEY = 'warehouse.camera.viewMode';
export const CHASSIS_KEY = 'warehouse.chassis';

/** Subtle architectural shift lighting (default ON). */
export const SHIFT_LIGHTING_KEY = 'warehouse.gfx.shiftLighting';
/** Client-side particles & cargo stack lean (default ON). */
export const VISUAL_FX_KEY = 'warehouse.gfx.fx';
/** Bloom & Post-FX pipeline toggle (default ON). */
export const POST_FX_KEY = 'warehouse.gfx.postFx';
/** 3D WebGL graphics quality preset (`low` | `medium` | `high` | `ultra`; default `'high'`). */
export const GRAPHICS_QUALITY_KEY = 'warehouse.gfx.quality';
export const GRAPHICS_QUALITY_LEVELS = ['low', 'medium', 'high', 'ultra'] as const;
/** Procedural Web Audio soundscape toggle (default OFF — muted by default). */
export const SOUND_ENABLED_KEY = 'warehouse.audio.enabled';
/** Procedural Web Audio master volume (default 0.45, clamped 0..1). */
export const SOUND_VOLUME_KEY = 'warehouse.audio.volume';
export const DEFAULT_SOUND_VOLUME = 0.45;

export function clampSoundVolume(v: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return DEFAULT_SOUND_VOLUME;
  return Math.min(1, Math.max(0, v));
}

/** Parse `?gfx=2d` or `?gfx=3d` renderer override without adding a Settings toggle. */
export function resolveGfxOverride(search?: string): GfxOverride {
  try {
    const raw = search ?? (typeof window !== 'undefined' ? (window.location?.search ?? '') : '');
    if (!raw) return null;
    const q = (new URLSearchParams(raw).get('gfx') ?? '').trim().toLowerCase();
    if (q === '2d') return '2d';
    if (q === '3d') return '3d';
  } catch {
    /* ignore URL parsing errors */
  }
  return null;
}

export function readDriveCameraMode(storage?: Pick<Storage, 'getItem'> | null): DriveCameraMode {
  try {
    if (typeof window !== 'undefined' && window.location?.search) {
      const params = new URLSearchParams(window.location.search);
      const q = (params.get('driveCamera') ?? params.get('camera') ?? params.get('cam') ?? '').toLowerCase();
      if (q === 'headingup' || q === 'heading-up' || q === 'rotate' || q === 'chase' || q === 'up') {
        return 'headingUp';
      }
      if (q === 'fixed' || q === 'iso' || q === 'locked') {
        return 'fixed';
      }
    }
  } catch {
    /* ignore URL parsing errors */
  }
  try {
    const s = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    if (s) {
      const v = s.getItem(DRIVE_CAMERA_KEY);
      if (v === 'headingUp') return 'headingUp';
      if (v === 'fixed') return 'fixed';
    }
  } catch {
    /* storage unavailable */
  }
  return 'fixed';
}

export function saveDriveCameraMode(mode: DriveCameraMode): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(DRIVE_CAMERA_KEY, mode);
  } catch {
    /* storage unavailable */
  }
}

export function readHudMinimal(storage?: Pick<Storage, 'getItem'> | null): boolean {
  try {
    const s = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    return s?.getItem(HUD_MINIMAL_KEY) === '1';
  } catch {
    return false;
  }
}

/** Persist the HUD Full / Minimal choice (best effort; private mode may refuse storage). */
export function saveHudMinimal(on: boolean): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(HUD_MINIMAL_KEY, on ? '1' : '0');
  } catch {
    /* storage unavailable: the choice lasts for this tab only */
  }
}

/** Drive HUD style preference (`'arcade'` default, or `'dispatch'`). */
export function readHudStyle(storage?: Pick<Storage, 'getItem'> | null): HudStyle {
  try {
    const s = storage !== undefined ? storage : typeof localStorage !== 'undefined' ? localStorage : null;
    const v = s?.getItem(HUD_STYLE_KEY);
    if (v === 'dispatch') return 'dispatch';
    if (v === 'arcade') return 'arcade';
  } catch {
    /* storage unavailable */
  }
  return 'arcade';
}

export function saveHudStyle(style: HudStyle): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(HUD_STYLE_KEY, style === 'dispatch' ? 'dispatch' : 'arcade');
    }
  } catch {
    /* storage unavailable */
  }
}

/** Arcade directional WASD/arrow steering in Fixed-Floor Iso (opt-in, default false = classic steering). */
export function readArcadeIsoSteerPref(storage?: Pick<Storage, 'getItem'> | null): boolean {
  try {
    const s = storage !== undefined ? storage : typeof localStorage !== 'undefined' ? localStorage : null;
    const v = s?.getItem(ARCADE_ISO_STEER_KEY);
    if (v === '1' || v === 'true') return true;
    if (v === '0' || v === 'false') return false;
  } catch {
    /* storage unavailable */
  }
  return false;
}

export function saveArcadeIsoSteerPref(on: boolean): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(ARCADE_ISO_STEER_KEY, on ? '1' : '0');
    }
  } catch {
    /* storage unavailable */
  }
}

export function readRackLiftOverride(storage?: Pick<Storage, 'getItem'> | null): boolean | null {
  try {
    if (typeof window !== 'undefined' && window.location?.search) {
      const params = new URLSearchParams(window.location.search);
      const q = params.get('rackLift') ?? params.get('liftMode') ?? params.get('lift');
      if (q === '1' || q === 'true') return true;
      if (q === '0' || q === 'false') return false;
    }
  } catch {
    /* ignore URL parsing errors */
  }
  try {
    const s = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    if (s) {
      const v = s.getItem(RACK_LIFT_KEY);
      if (v === '1') return true;
      if (v === '0') return false;
    }
  } catch {
    /* storage unavailable */
  }
  return null;
}

export function saveRackLiftPref(on: boolean): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(RACK_LIFT_KEY, on ? '1' : '0');
  } catch {
    /* storage unavailable */
  }
}

/** Cab View preference: `?view=cab|iso` (also `?cab=1|0`) beats localStorage; default off. */
export function readCabViewPref(storage?: Pick<Storage, 'getItem'> | null): boolean {
  return readCameraViewMode(storage) === 'cab';
}

export function saveCabViewPref(on: boolean): void {
  saveCameraViewMode(on ? 'cab' : 'iso');
}

/** 3-mode camera view preference: `?view=iso|chase|cab` (or `?cab=1` / `?chase=1`) beats localStorage; default `'iso'`. */
export function readCameraViewMode(storage?: Pick<Storage, 'getItem'> | null): CameraViewMode {
  try {
    if (typeof window !== 'undefined' && window.location?.search) {
      const params = new URLSearchParams(window.location.search);
      const view = (params.get('view') ?? '').toLowerCase();
      if (view === 'cab' || view === 'fpv' || view === 'first-person') return 'cab';
      if (view === 'chase' || view === 'follow' || view === '3p') return 'chase';
      if (view === 'iso') return 'iso';
      const cab = params.get('cab');
      if (cab === '1' || cab === 'true') return 'cab';
      if (cab === '0' || cab === 'false') return 'iso';
      const chase = params.get('chase');
      if (chase === '1' || chase === 'true') return 'chase';
      if (chase === '0' || chase === 'false') return 'iso';
    }
  } catch {
    /* ignore URL parsing errors */
  }
  try {
    const s = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    if (s) {
      const v = s.getItem(CAMERA_VIEW_KEY);
      if (v === 'iso' || v === 'chase' || v === 'cab') return v;
      if (s.getItem(CAB_VIEW_KEY) === '1') return 'cab';
    }
  } catch {
    /* storage unavailable */
  }
  return 'iso';
}

export function saveCameraViewMode(mode: CameraViewMode): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(CAMERA_VIEW_KEY, mode);
      localStorage.setItem(CAB_VIEW_KEY, mode === 'cab' ? '1' : '0');
    }
  } catch {
    /* storage unavailable */
  }
}

/** Forklift chassis class preference (`counterbalance` | `reach` | `speedster`), default `'counterbalance'`. */
export function readChassisPref(storage?: Pick<Storage, 'getItem'> | null): ForkliftClass {
  try {
    const s = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    const v = s?.getItem(CHASSIS_KEY);
    if (v && (FORKLIFT_CLASSES as readonly string[]).includes(v)) return v as ForkliftClass;
  } catch {
    /* storage unavailable */
  }
  return 'counterbalance';
}

export function saveChassisPref(chassis: ForkliftClass): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(CHASSIS_KEY, chassis);
  } catch {
    /* storage unavailable */
  }
}

/** Bloom & Post-FX preference (default true). */
export function readPostFxPref(storage?: Pick<Storage, 'getItem'> | null): boolean {
  try {
    const s = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    const v = s?.getItem(POST_FX_KEY);
    if (v === '0' || v === 'false') return false;
    if (v === '1' || v === 'true') return true;
  } catch {
    /* storage unavailable */
  }
  return true;
}

export function savePostFxPref(on: boolean): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(POST_FX_KEY, on ? '1' : '0');
  } catch {
    /* storage unavailable */
  }
}

/** 3D graphics quality preset (`?quality=low|medium|high|ultra` beats localStorage; default `'high'`). */
export function readGraphicsQualityPref(
  storage?: Pick<Storage, 'getItem'> | null,
  search?: string,
): GraphicsQuality {
  try {
    const rawSearch = search ?? (typeof window !== 'undefined' ? (window.location?.search ?? '') : '');
    if (rawSearch) {
      const q = (new URLSearchParams(rawSearch).get('quality') ?? '').trim().toLowerCase();
      if (q === 'low' || q === 'medium' || q === 'high' || q === 'ultra') return q;
    }
  } catch {
    /* ignore URL parsing errors */
  }
  try {
    const s = storage !== undefined ? storage : typeof localStorage !== 'undefined' ? localStorage : null;
    const v = s?.getItem(GRAPHICS_QUALITY_KEY)?.trim().toLowerCase();
    if (v === 'low' || v === 'medium' || v === 'high' || v === 'ultra') return v;
  } catch {
    /* storage unavailable */
  }
  return 'high';
}

export function saveGraphicsQualityPref(quality: GraphicsQuality): void {
  try {
    if (typeof localStorage !== 'undefined') {
      const clean: GraphicsQuality =
        quality === 'low' || quality === 'medium' || quality === 'ultra' ? quality : 'high';
      localStorage.setItem(GRAPHICS_QUALITY_KEY, clean);
    }
  } catch {
    /* storage unavailable */
  }
}

/** Subtle architectural shift lighting preference (default true). */
export function readShiftLightingPref(storage?: Pick<Storage, 'getItem'> | null): boolean {
  try {
    const s = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    const v = s?.getItem(SHIFT_LIGHTING_KEY);
    if (v === '0' || v === 'false') return false;
    if (v === '1' || v === 'true') return true;
  } catch {
    /* storage unavailable */
  }
  return true;
}

export function saveShiftLightingPref(on: boolean): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(SHIFT_LIGHTING_KEY, on ? '1' : '0');
  } catch {
    /* storage unavailable */
  }
}

/** Particles & cargo lean visual FX preference (default true). */
export function readVisualFxPref(storage?: Pick<Storage, 'getItem'> | null): boolean {
  try {
    const s = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    const v = s?.getItem(VISUAL_FX_KEY);
    if (v === '0' || v === 'false') return false;
    if (v === '1' || v === 'true') return true;
  } catch {
    /* storage unavailable */
  }
  return true;
}

export function saveVisualFxPref(on: boolean): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(VISUAL_FX_KEY, on ? '1' : '0');
  } catch {
    /* storage unavailable */
  }
}

/** Sound FX preference (default false — muted by default). */
export function readSoundEnabledPref(storage?: Pick<Storage, 'getItem'> | null): boolean {
  try {
    const s = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    const v = s?.getItem(SOUND_ENABLED_KEY);
    return v === '1' || v === 'true';
  } catch {
    return false;
  }
}

export function saveSoundEnabledPref(on: boolean): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(SOUND_ENABLED_KEY, on ? '1' : '0');
  } catch {
    /* storage unavailable */
  }
}

/** Sound master volume preference (default 0.45, clamped 0..1). */
export function readSoundVolumePref(storage?: Pick<Storage, 'getItem'> | null): number {
  try {
    const s = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    const raw = s?.getItem(SOUND_VOLUME_KEY);
    if (raw !== null && raw !== undefined && raw.trim() !== '') {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) return clampSoundVolume(parsed);
    }
  } catch {
    /* storage unavailable */
  }
  return DEFAULT_SOUND_VOLUME;
}

export function saveSoundVolumePref(v: number): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(SOUND_VOLUME_KEY, String(clampSoundVolume(v)));
    }
  } catch {
    /* storage unavailable */
  }
}

export function defaultContractsCollapsed(viewport?: { width: number; height: number } | null): boolean {
  if (viewport) {
    return viewport.width <= 900 || viewport.height <= 500;
  }
  try {
    if (typeof window !== 'undefined' && typeof window.innerWidth === 'number' && window.innerWidth > 0) {
      if (window.innerWidth <= 900 || window.innerHeight <= 500) return true;
    }
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      return window.matchMedia('(max-width: 900px), (max-height: 500px), (pointer: coarse)').matches;
    }
  } catch {
    /* non-DOM environment */
  }
  return false;
}
