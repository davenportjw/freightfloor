import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CAMERA_VIEW_KEY,
  CHASSIS_KEY,
  ClientStore,
  clampSoundVolume,
  DEFAULT_SOUND_VOLUME,
  GRAPHICS_QUALITY_KEY,
  POST_FX_KEY,
  readCameraViewMode,
  readChassisPref,
  readGraphicsQualityPref,
  readPostFxPref,
  readShiftLightingPref,
  readSoundEnabledPref,
  readSoundVolumePref,
  readVisualFxPref,
  resolveGfxOverride,
  SHIFT_LIGHTING_KEY,
  SOUND_ENABLED_KEY,
  SOUND_VOLUME_KEY,
  VISUAL_FX_KEY,
} from '../src/state.js';

function createMemoryStorage(seed: Record<string, string> = {}): Storage {
  const map = new Map<string, string>(Object.entries(seed));
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
    removeItem(key: string) {
      map.delete(key);
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('ClientStore visual and audio preference defaults', () => {
  it('defaults shiftLighting=true, visualFx=true, postFx=true, soundEnabled=false (muted), soundVolume=0.45', () => {
    vi.stubGlobal('localStorage', createMemoryStorage());

    const store = new ClientStore();
    expect(store.isShiftLightingEnabled()).toBe(true);
    expect(store.isVisualFxEnabled()).toBe(true);
    expect(store.isPostFxEnabled()).toBe(true);
    expect(store.isSoundEnabled()).toBe(false);
    expect(store.soundVolume()).toBe(0.45);
    expect(DEFAULT_SOUND_VOLUME).toBe(0.45);
    expect(store.gfxOverride()).toBeNull();
    expect(store.cameraViewMode()).toBe('iso');
    expect(store.chassis()).toBe('counterbalance');
    expect(store.visualPrefs()).toEqual({
      shiftLighting: true,
      visualFx: true,
      postFx: true,
      graphicsQuality: 'high',
      soundEnabled: false,
      soundVolume: 0.45,
      gfxOverride: null,
    });
  });

  it('falls back to safe defaults when storage throws or is unavailable', () => {
    const throwing: Pick<Storage, 'getItem'> = {
      getItem() {
        throw new Error('SecurityError');
      },
    };
    expect(readShiftLightingPref(throwing)).toBe(true);
    expect(readVisualFxPref(throwing)).toBe(true);
    expect(readPostFxPref(throwing)).toBe(true);
    expect(readGraphicsQualityPref(throwing, '')).toBe('high');
    expect(readSoundEnabledPref(throwing)).toBe(false);
    expect(readSoundVolumePref(throwing)).toBe(0.45);
    expect(readCameraViewMode(throwing)).toBe('iso');
    expect(readChassisPref(throwing)).toBe('counterbalance');

    expect(readShiftLightingPref(null)).toBe(true);
    expect(readVisualFxPref(null)).toBe(true);
    expect(readPostFxPref(null)).toBe(true);
    expect(readSoundEnabledPref(null)).toBe(false);
    expect(readSoundVolumePref(null)).toBe(0.45);
    expect(readCameraViewMode(null)).toBe('iso');
    expect(readChassisPref(null)).toBe('counterbalance');
  });
});

describe('ClientStore visual and audio persistence round-trip', () => {
  it('persists preference mutations to localStorage and restores them in a fresh ClientStore', () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);

    const store1 = new ClientStore();
    const notify = vi.fn();
    store1.subscribe(notify);

    store1.setShiftLighting(false);
    store1.setVisualFx(false);
    store1.setPostFx(false);
    store1.setGraphicsQuality('ultra');
    store1.setSoundEnabled(true);
    store1.setSoundVolume(0.72);
    store1.setCameraViewMode('chase');
    store1.setChassis('reach');

    expect(notify).toHaveBeenCalledTimes(8);
    expect(storage.getItem(SHIFT_LIGHTING_KEY)).toBe('0');
    expect(storage.getItem(VISUAL_FX_KEY)).toBe('0');
    expect(storage.getItem(POST_FX_KEY)).toBe('0');
    expect(storage.getItem(GRAPHICS_QUALITY_KEY)).toBe('ultra');
    expect(storage.getItem(SOUND_ENABLED_KEY)).toBe('1');
    expect(storage.getItem(SOUND_VOLUME_KEY)).toBe('0.72');
    expect(storage.getItem(CAMERA_VIEW_KEY)).toBe('chase');
    expect(storage.getItem(CHASSIS_KEY)).toBe('reach');

    // Fresh store instance hydrates the persisted preferences from storage.
    const store2 = new ClientStore();
    expect(store2.isShiftLightingEnabled()).toBe(false);
    expect(store2.isVisualFxEnabled()).toBe(false);
    expect(store2.isPostFxEnabled()).toBe(false);
    expect(store2.graphicsQuality()).toBe('ultra');
    expect(store2.isSoundEnabled()).toBe(true);
    expect(store2.soundVolume()).toBeCloseTo(0.72, 9);
    expect(store2.cameraViewMode()).toBe('chase');
    expect(store2.chassis()).toBe('reach');

    // Round-trip toggling back restores original booleans and updated volume.
    store2.setShiftLighting(true);
    store2.setVisualFx(true);
    store2.setPostFx(true);
    store2.setSoundEnabled(false);
    store2.setSoundVolume(0.15);
    store2.setCameraViewMode('cab');
    store2.setChassis('speedster');

    const store3 = new ClientStore();
    expect(store3.isShiftLightingEnabled()).toBe(true);
    expect(store3.isVisualFxEnabled()).toBe(true);
    expect(store3.isPostFxEnabled()).toBe(true);
    expect(store3.isSoundEnabled()).toBe(false);
    expect(store3.soundVolume()).toBeCloseTo(0.15, 9);
    expect(store3.cameraViewMode()).toBe('cab');
    expect(store3.isCabViewPref()).toBe(true);
    expect(store3.chassis()).toBe('speedster');
  });

  it('clamps soundVolume to [0, 1] on write, read, and helper calls', () => {
    expect(clampSoundVolume(-10)).toBe(0);
    expect(clampSoundVolume(-0.01)).toBe(0);
    expect(clampSoundVolume(0)).toBe(0);
    expect(clampSoundVolume(0.45)).toBe(0.45);
    expect(clampSoundVolume(1)).toBe(1);
    expect(clampSoundVolume(1.5)).toBe(1);
    expect(clampSoundVolume(Number.NaN)).toBe(0.45);
    expect(clampSoundVolume(Number.POSITIVE_INFINITY)).toBe(0.45);
    expect(clampSoundVolume(Number.NEGATIVE_INFINITY)).toBe(0.45);

    const storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);

    const store = new ClientStore();
    store.setSoundVolume(-0.5);
    expect(store.soundVolume()).toBe(0);
    expect(storage.getItem(SOUND_VOLUME_KEY)).toBe('0');

    store.setSoundVolume(2.4);
    expect(store.soundVolume()).toBe(1);
    expect(storage.getItem(SOUND_VOLUME_KEY)).toBe('1');

    store.setSoundVolume(Number.NaN);
    expect(store.soundVolume()).toBe(0.45);
    expect(storage.getItem(SOUND_VOLUME_KEY)).toBe('0.45');

    // Out-of-range or corrupt persisted values are clamped/defaulted on read.
    expect(readSoundVolumePref(createMemoryStorage({ [SOUND_VOLUME_KEY]: '-0.3' }))).toBe(0);
    expect(readSoundVolumePref(createMemoryStorage({ [SOUND_VOLUME_KEY]: '3.7' }))).toBe(1);
    expect(readSoundVolumePref(createMemoryStorage({ [SOUND_VOLUME_KEY]: 'not-a-number' }))).toBe(0.45);
    expect(readSoundVolumePref(createMemoryStorage({ [SOUND_VOLUME_KEY]: '   ' }))).toBe(0.45);
  });
});

describe('resolveGfxOverride', () => {
  it('parses ?gfx=2d, ?gfx=3d, and empty/invalid query strings', () => {
    expect(resolveGfxOverride('?gfx=2d')).toBe('2d');
    expect(resolveGfxOverride('?gfx=3d')).toBe('3d');
    expect(resolveGfxOverride('')).toBeNull();

    // Case-insensitive, whitespace-trimmed, and works alongside other query params.
    expect(resolveGfxOverride('?site=den-1&gfx=2D&view=cab')).toBe('2d');
    expect(resolveGfxOverride('?gfx=%203D%20')).toBe('3d');

    // Unknown or blank values resolve to null.
    expect(resolveGfxOverride('?gfx=webgl')).toBeNull();
    expect(resolveGfxOverride('?gfx=')).toBeNull();
    expect(resolveGfxOverride('?view=iso')).toBeNull();
  });

  it('hydrates ClientStore.gfxOverride() from window.location.search', () => {
    vi.stubGlobal('localStorage', createMemoryStorage());

    vi.stubGlobal('window', { location: { search: '?gfx=2d' } });
    expect(new ClientStore().gfxOverride()).toBe('2d');

    vi.stubGlobal('window', { location: { search: '?gfx=3d' } });
    expect(new ClientStore().gfxOverride()).toBe('3d');

    vi.stubGlobal('window', { location: { search: '' } });
    expect(new ClientStore().gfxOverride()).toBeNull();
  });
});
