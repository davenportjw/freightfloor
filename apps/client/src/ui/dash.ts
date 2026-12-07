/**
 * DRIVE HUD → `#dash` (bottom centre): battery track · driving keys legend (WASD Drive / E Pick·Drop)
 * · boost (hold, Shift) · separator · key hints (C Co-Pilot / ↵ Chat / Tab Standings / ? Controls).
 * Minimal HUD hides the legend and the hints.
 *
 * Boost has no meter of its own in the sim — it drains the battery — so the boost track shows
 * whether boost is engaged (held) and is disabled on a flat battery.
 */
import type { CameraViewMode } from './types.js';
import type { UiCtx, UiModule } from './context.js';
import { el, kbd, setText } from './dom.js';
import { LOW_BATTERY_PCT } from './objective.js';
import { showBatteryMeter } from './runOne.js';

export type SwayTone = 'ok' | 'warn' | 'bad';

export interface DashView {
  battery: number;
  /** Progressive disclosure: the battery meter shows only below 50% or while charging. */
  showBattery: boolean;
  low: boolean;
  boosting: boolean;
  boostDisabled: boolean;
  cargoRisk: boolean;
  autopilot: boolean;
  /** Shown only when carrying >= 2 pallets or any fragile pallet. */
  showSway: boolean;
  hasFragile: boolean;
  /** Normalized lateral stack sway (-1..1). */
  sway: number;
  /** Normalized tip warning (0..1). */
  swayWarn: number;
  swayTone: SwayTone;
}

export function dashView(me: {
  battery: number;
  humanCharging?: boolean;
  autopilot?: boolean;
  input?: { boost?: boolean };
  cargo?: ReadonlyArray<{ trait?: string } | unknown> | null;
  sway?: number;
  swayWarn?: number;
}): DashView {
  const rawBat = Math.max(0, Math.min(100, me.battery));
  const battery = rawBat <= 0 ? 0 : rawBat < 100 ? Math.max(1, Math.floor(rawBat)) : 100;
  const boosting = Boolean(me.input?.boost) && battery > 0;
  const cargo = me.cargo ?? [];
  const hasFragile = cargo.some(
    (item) => typeof item === 'object' && item !== null && (item as { trait?: unknown }).trait === 'fragile',
  );
  const showSway = cargo.length >= 2 || hasFragile;
  const sway =
    typeof me.sway === 'number' && Number.isFinite(me.sway) ? Math.max(-1, Math.min(1, me.sway)) : 0;
  const swayWarn =
    typeof me.swayWarn === 'number' && Number.isFinite(me.swayWarn)
      ? Math.max(0, Math.min(1, me.swayWarn))
      : Math.min(1, Math.abs(sway));
  const swayTone: SwayTone = swayWarn >= 0.78 ? 'bad' : swayWarn >= 0.48 ? 'warn' : 'ok';
  return {
    battery,
    showBattery: showBatteryMeter({ battery, humanCharging: me.humanCharging, boosting }),
    low: battery < LOW_BATTERY_PCT,
    boosting,
    boostDisabled: battery <= 0,
    cargoRisk: boosting && cargo.length > 0,
    autopilot: Boolean(me.autopilot),
    showSway,
    hasFragile,
    sway,
    swayWarn,
    swayTone,
  };
}

const VIEW_MODE_LABEL: Record<CameraViewMode, string> = {
  iso: 'Iso',
  chase: 'Chase',
  cab: 'Cab',
};

export function mountDash(root: HTMLElement, ctx: UiCtx): UiModule {
  const { actions } = ctx;
  const batFill = el('i');
  const batVal = el('b', { class: 'num', text: '—' });
  const battery = el('div', { class: 'meter', title: 'Battery — drive onto a ⚡ charger and press E to charge' }, [
    el('span', { class: 'sub', text: 'Battery' }),
    el('span', { class: 'track' }, [batFill]),
    batVal,
  ]);

  const swayLabel = el('span', { class: 'sub', text: 'Balance' });
  const swayPin = el('i', { class: 'sway-pin' });
  const swayMeter = el(
    'div',
    {
      class: 'meter sway',
      title: 'Load balance — ease off boost on hard turns to keep tall or fragile stacks steady',
      attrs: { 'data-role': 'sway-meter', role: 'meter', 'aria-label': 'Load balance' },
    },
    [swayLabel, el('span', { class: 'track sway-track' }, [swayPin])],
  );
  swayMeter.hidden = true;

  // Driving controls legend (left of Boost) so the core keys are visible right where you drive.
  const legend = (keys: string[], label: string, title: string) =>
    el('span', { class: 'drive-key', title }, [...keys.map((k) => kbd(k)), el('span', { text: label })]);
  const driveLegend = legend(['WASD'], 'Drive', 'W A S D or arrow keys to drive');
  const driveKeys = el('div', { class: 'drive-keys', attrs: { 'data-role': 'drive-keys' } }, [
    driveLegend,
    legend(['E'], 'Pick / Drop', 'E: pick up / drop pallets, or charge on a ⚡ charger'),
    el('span', { class: 'dash-sep' }),
  ]);

  const boostFill = el('i');
  const boostVal = el('b', { class: 'num kbd', text: 'Shift' });
  const boost = el(
    'button',
    {
      class: 'meter boost',
      title: 'Hold Shift / Space (or hold here) to boost: +120% speed, extra battery drain; collisions drop carried pallets',
      attrs: { type: 'button', 'data-role': 'boost-btn' },
    },
    [el('span', { class: 'sub', text: 'Boost' }), el('span', { class: 'track' }, [boostFill]), boostVal],
  );
  boost.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (!boost.disabled) actions.setBoost(true);
  });
  for (const name of ['pointerup', 'pointerleave', 'pointercancel'] as const) {
    boost.addEventListener(name, () => actions.setBoost(false));
  }

  const copilotLabel = el('span', { text: 'Co-Pilot' });
  const copilotKey = kbd('C');
  const copilot = el(
    'button',
    {
      class: 'hint-key',
      attrs: { type: 'button', 'data-role': 'copilot-toggle' },
      onClick: () => actions.setAutopilot(!ctx.store.isMyVehicleAutopilot()),
    },
    [copilotKey, copilotLabel],
  );
  const viewLabel = el('span', { text: 'Iso' });
  const viewKey = kbd('K');
  const viewBtn = el(
    'button',
    {
      class: 'hint-key',
      title: 'Camera view: Iso · Chase (K) · Cab (P) — click to cycle',
      attrs: {
        type: 'button',
        'data-role': 'camera-view-toggle',
        'data-act': 'cycle-camera-view',
      },
      onClick: () => {
        if (typeof actions.cycleCameraView === 'function') actions.cycleCameraView();
        else if (typeof ctx.store.cycleCameraViewMode === 'function') ctx.store.cycleCameraViewMode();
      },
    },
    [viewKey, viewLabel],
  );
  const cameraLabel = el('span', { text: 'Fixed floor' });
  const cameraBtn = el(
    'button',
    {
      class: 'hint-key',
      title: 'Drive camera (R): toggle between Fixed floor aspect and Forklift up (rotate floor beneath you)',
      attrs: {
        type: 'button',
        'data-role': 'drive-camera-toggle',
        'data-act': 'toggle-drive-camera',
      },
      onClick: () => {
        if (typeof actions.toggleDriveCamera === 'function') actions.toggleDriveCamera();
        else if (typeof ctx.store.toggleDriveCameraMode === 'function') ctx.store.toggleDriveCameraMode();
      },
    },
    [kbd('R'), cameraLabel],
  );
  const chat = el(
    'button',
    { class: 'hint-key', title: 'Chat with your Co-Pilot or the Floor', attrs: { type: 'button' }, onClick: () => actions.setOverlay('chat') },
    [kbd('↵'), el('span', { text: 'Chat' })],
  );
  const standings = el(
    'button',
    { class: 'hint-key', title: 'Hold Tab to show the Standings sheet', attrs: { type: 'button' }, onClick: () => actions.setOverlay('standings') },
    [kbd('Tab'), el('span', { text: 'Standings' })],
  );
  const allControls = el(
    'button',
    { class: 'hint-key', title: 'All controls (How to play)', attrs: { type: 'button', 'data-role': 'all-controls' }, onClick: () => actions.showHelp(true) },
    [kbd('?'), el('span', { text: 'Controls' })],
  );
  const hints = el('div', { class: 'hints' }, [el('span', { class: 'dash-sep' }), copilot, viewBtn, cameraBtn, chat, standings, allControls]);
  root.replaceChildren(battery, driveKeys, boost, hints);
  root.insertBefore(swayMeter, driveKeys);

  let last = '';
  let seenBoost = false;
  return {
    update() {
      const { store } = ctx;
      const me = store.hudMode() === 'driving' ? store.myVehicle() : null;
      const ov = store.activeOverlay();
      root.hidden = !me || ov === 'results' || ov === 'pick' || ov === 'chat';
      if (!me || root.hidden) {
        if (!me) seenBoost = false;
        last = '';
        return;
      }
      const v = dashView(me);
      if (v.boosting) seenBoost = true;
      else if (v.battery >= 100) seenBoost = false;
      const showBattery = v.showBattery || seenBoost;
      const camMode =
        typeof store.driveCameraMode === 'function'
          ? store.driveCameraMode()
          : (store.ui?.driveCameraMode ?? 'fixed');
      const viewMode: CameraViewMode =
        typeof store.cameraViewMode === 'function'
          ? store.cameraViewMode()
          : (store.ui?.cameraViewMode ?? (store.ui?.cabView ? 'cab' : 'iso'));
      const arcadeIsoActive =
        typeof store.isArcadeIsoSteerActive === 'function' ? store.isArcadeIsoSteerActive() : false;
      const swayQuant = Math.round(v.sway * 50) / 50;
      const key = JSON.stringify([
        v.battery,
        v.showBattery,
        v.low,
        v.boosting,
        v.boostDisabled,
        v.cargoRisk,
        v.autopilot,
        v.showSway,
        v.hasFragile,
        swayQuant,
        v.swayTone,
        showBattery,
        store.ui.hudMinimal,
        camMode,
        viewMode,
        arcadeIsoActive,
      ]);
      if (key === last) return;
      last = key;
      driveLegend.title = arcadeIsoActive
        ? 'Arcade Iso Steering: W A S D / arrows steer directly toward the screen direction you press'
        : 'Classic Steering: W forward · S brake/reverse · A / D turn';
      hints.hidden = store.ui.hudMinimal;
      driveKeys.hidden = store.ui.hudMinimal;
      battery.hidden = !showBattery;
      battery.classList.toggle('low', v.low);
      batFill.style.width = `${v.battery}%`;
      setText(batVal, `${v.battery}%`);
      swayMeter.hidden = !v.showSway;
      if (v.showSway) {
        swayMeter.classList.toggle('warn', v.swayTone === 'warn');
        swayMeter.classList.toggle('bad', v.swayTone === 'bad');
        setText(swayLabel, v.hasFragile ? 'Fragile' : 'Balance');
        swayPin.style.left = `${(50 + v.sway * 42).toFixed(1)}%`;
        swayMeter.setAttribute('aria-valuenow', String(Math.round(v.swayWarn * 100)));
      }
      boost.classList.toggle('on', v.boosting);
      boost.classList.toggle('risk', v.cargoRisk);
      boost.disabled = v.boostDisabled;
      boost.title = v.boostDisabled
        ? 'Battery flat — recharge at a ⚡ charger to boost'
        : v.cargoRisk
          ? 'Boosting with cargo — a collision drops your pallets!'
          : 'Hold Shift / Space (or hold here) to boost: +120% speed, extra battery drain; collisions drop carried pallets';
      boostFill.style.width = v.boosting ? `${v.battery}%` : '0%';
      setText(boostVal, v.boosting ? 'ON' : 'Shift');
      copilot.classList.toggle('on', v.autopilot);
      setText(copilotLabel, v.autopilot ? 'Take back control' : 'Co-Pilot');
      setText(copilotKey, v.autopilot ? 'WASD' : 'C');
      copilot.title = v.autopilot
        ? 'Co-Pilot is driving — click (or press W A S D) to take back control'
        : 'Hand the wheel to your Co-Pilot (C) — you keep your vehicle and score';
      viewBtn.classList.toggle('on', viewMode !== 'iso');
      viewBtn.setAttribute('aria-pressed', viewMode !== 'iso' ? 'true' : 'false');
      viewBtn.dataset.viewMode = viewMode;
      setText(viewLabel, VIEW_MODE_LABEL[viewMode]);
      setText(viewKey, viewMode === 'cab' ? 'P' : 'K');
      viewBtn.title = `Camera view: ${VIEW_MODE_LABEL[viewMode]} — click to cycle Iso / Chase (K) / Cab (P)`;
      const headingUp = camMode === 'headingUp';
      cameraBtn.classList.toggle('on', headingUp);
      cameraBtn.setAttribute('aria-pressed', headingUp ? 'true' : 'false');
      setText(cameraLabel, headingUp ? 'Forklift up' : 'Fixed floor');
      cameraBtn.title = headingUp
        ? 'Drive camera: Forklift up (floor rotates as you steer) — click or press R for Fixed floor'
        : 'Drive camera: Fixed floor aspect — click or press R for Forklift up (rotate floor as you steer)';
    },
  };
}
