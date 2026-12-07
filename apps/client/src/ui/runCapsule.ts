/**
 * DRIVE HUD → `#run` capsule (top centre): run clock (Blitz / Daily Shift, with the day's modifier) or
 * PPM (Free Range) · points + 🔥 streak ·
 * combo multiplier with 4 pips · position P n/total with ▲/▼ vs the start of the run.
 * Every number is read from the driven vehicle / live leaderboard; nothing is invented.
 */
import type { ActiveCrisis, CoopWaveState, FloorCrisisKind } from '@warehouse/protocol';
import { computeDriverPpm, leaderboard, type Vehicle, type World } from '@warehouse/sim';
import { comboMeter, formatBlitzRemaining } from './commandBar.js';
import type { UiCtx, UiModule } from './context.js';
import { filterCoopWaveForPlayer, formatWaveClock } from './coopHud.js';
import { el, KeyedView } from './dom.js';
import { DASH } from './format.js';
import { showComboMeter } from './runOne.js';
import { dailyOf, dailyTitle } from './daily.js';

/** Final countdown seconds (1 game-min = 1 real s) for the Act 3 Last Truck climax. */
export const LAST_TRUCK_SEC = 45;

export interface CrisisPillView {
  kind: FloorCrisisKind;
  text: string;
  title: string;
}

/** Format an active Act 2 floor crisis as a single compact HUD pill, or null when inactive. */
export function formatCrisisPill(crisis: ActiveCrisis | null | undefined, nowT: number): CrisisPillView | null {
  if (!crisis || !Number.isFinite(crisis.endsAt) || crisis.endsAt <= nowT) return null;
  const secs = Math.max(1, Math.ceil(crisis.endsAt - nowT));
  const mul = crisis.multiplier > 1 ? `${Number.isInteger(crisis.multiplier) ? crisis.multiplier : crisis.multiplier.toFixed(1)}×` : '';
  const bays = crisis.targetBays.length ? crisis.targetBays.join('/') : '';
  switch (crisis.kind) {
    case 'express_convoy': {
      const label = crisis.label || 'Express Convoy';
      const detail = [bays, mul].filter(Boolean).join(' ');
      return {
        kind: crisis.kind,
        text: `⚡ ${label}${detail ? ` · ${detail}` : ''} · ${secs}s`,
        title: `${label}: priority bays${bays ? ` (${bays})` : ''} pay ${mul || '2×'} for the next ${secs}s`,
      };
    }
    case 'brownout': {
      const label = crisis.label || 'Brownout';
      return {
        kind: crisis.kind,
        text: `💡 ${label} · P0 ${mul || '2×'} · ${secs}s`,
        title: `${label}: dim floor lighting, faster chargers, and P0 orders pay ${mul || '2×'} (${secs}s left)`,
      };
    }
    case 'xdock_surge': {
      const label = crisis.label || 'Cross-Dock Surge';
      return {
        kind: crisis.kind,
        text: `📦 ${label} · +15 · ${secs}s`,
        title: `${label}: rapid inbound dock drops with extended cross-dock bonus (${secs}s left)`,
      };
    }
    case 'hazmat_leak': {
      const label = crisis.label || 'Hazmat Leak';
      return {
        kind: crisis.kind,
        text: `☣ ${label} · RET ${mul || '2×'} · ${secs}s`,
        title: `${label}: active floor spills with boosted RET containment bonus (${secs}s left)`,
      };
    }
  }
}

export interface CoopCapsulePillView {
  wave: number;
  delivered: number;
  quota: number;
  clock: string;
  pct: number;
  urgent: boolean;
  text: string;
}

export interface RunCapsuleView {
  mode: 'blitz' | 'freerange' | 'daily' | 'coop' | 'heat' | 'commander';
  /** Big text of the first segment: "04:12" (Blitz) or "3.4" (PPM). */
  clock: string;
  clockSub: string;
  /** Daily Shift modifier tooltip (daily runs only). */
  dailyTip: string | null;
  /** Last minute of a Blitz. */
  overdrive: boolean;
  /** Act 3 Last Truck climax (final 45 s of a timed run). */
  lastTruck: boolean;
  /** Buzzer Beater grace active past runEndsAt while approaching target bay with cargo. */
  buzzerGrace: boolean;
  /** Active Act 2 mid-shift floor crisis pill (null when none is live). */
  crisis: CrisisPillView | null;
  /** Active Co-Op wave progress merged inline when driving in Arcade HUD. */
  coopPill: CoopCapsulePillView | null;
  pts: string;
  streak: number;
  /** Progressive disclosure: combo pips appear after the first delivery of the run. */
  showCombo: boolean;
  /** True when live combo multiplier is >= 1.2x (triggers arcade popping combo badge). */
  comboHot: boolean;
  combo: ReturnType<typeof comboMeter>;
  comboText: string;
  pos: string;
  posSub: string;
  /** Positions gained (+) / lost (−) since the run started; null when unknown. */
  delta: number | null;
}

export function formatCoopCapsulePill(
  wave: CoopWaveState | null | undefined,
  nowT: number,
): CoopCapsulePillView | null {
  if (!wave || !wave.active || wave.intermissionEndsAt !== null) return null;
  const safeNow = Number.isFinite(nowT) ? nowT : 0;
  const rem = Math.max(0, wave.waveEndsAt - safeNow);
  const secs = Math.max(0, Math.ceil(rem));
  const quota = Math.max(1, wave.quota);
  const delivered = Math.max(0, wave.delivered);
  const pct = Math.min(100, Math.round((delivered / quota) * 100));
  const clock = formatWaveClock(rem);
  return {
    wave: wave.wave,
    delivered,
    quota: Math.max(0, wave.quota),
    clock,
    pct,
    urgent: secs <= 15,
    text: `W${wave.wave} · ${delivered}/${Math.max(0, wave.quota)} · ${clock}`,
  };
}

export function runCapsuleView(
  me: Vehicle,
  w: Pick<World, 't'> & { activeCrisis?: ActiveCrisis | null; coopWave?: CoopWaveState | null },
  rows: ReadonlyArray<{ id: string }>,
  startRank: number | null,
  activeCoopWave?: CoopWaveState | null,
): RunCapsuleView {
  const mode: RunCapsuleView['mode'] =
    me.runMode === 'freerange'
      ? 'freerange'
      : me.runMode === 'daily'
        ? 'daily'
        : me.runMode === 'coop'
          ? 'coop'
          : me.runMode === 'heat'
            ? 'heat'
            : me.runMode === 'commander'
              ? 'commander'
              : 'blitz';
  const timed = mode === 'blitz' || mode === 'daily' || mode === 'heat';
  const daily = mode === 'daily' ? dailyOf(me) : null;
  const rem = me.runEndsAt != null ? Math.max(0, me.runEndsAt - w.t) : null;
  const buzzerGrace =
    timed &&
    me.runEndsAt != null &&
    me.buzzerGraceUntil != null &&
    w.t >= me.runEndsAt &&
    w.t < me.buzzerGraceUntil;
  const buzzerSecs = buzzerGrace && me.buzzerGraceUntil != null ? Math.max(1, Math.ceil(me.buzzerGraceUntil - w.t)) : 0;
  const lastTruck = !buzzerGrace && timed && rem != null && rem > 0 && rem <= LAST_TRUCK_SEC;
  const idx = rows.findIndex((r) => r.id === me.id);
  const rank = idx >= 0 ? idx + 1 : null;
  const streak = me.streak ?? 0;
  const combo = comboMeter(me.combo);
  const clockSub = buzzerGrace
    ? 'Buzzer Beater!'
    : daily
      ? me.runEndsAt != null
        ? lastTruck
          ? `Daily #${daily.number} · Last Truck`
          : dailyTitle(daily)
        : `Daily #${daily.number} · starts on move`
      : mode === 'heat'
        ? me.runEndsAt != null
          ? lastTruck
            ? 'Blitz Heat · Last Truck'
            : 'Blitz Heat'
          : 'Blitz Heat · waiting'
        : mode === 'coop'
          ? 'PPM · Co-Op Waves'
          : mode === 'commander'
            ? 'Shift Commander'
            : timed
              ? me.runEndsAt != null
                ? lastTruck
                  ? 'Last Truck · +50% closer'
                  : 'Blitz'
                : 'Blitz · starts on move'
              : 'PPM · Free Range';
  return {
    mode,
    clock: buzzerGrace
      ? `+${buzzerSecs}s`
      : timed
        ? me.runEndsAt != null
          ? formatBlitzRemaining(me, w.t)
          : DASH
        : computeDriverPpm(me, w.t).toFixed(1),
    clockSub,
    dailyTip: daily ? `Daily Shift #${daily.number} · ${daily.modifier.label}: ${daily.modifier.blurb}` : null,
    overdrive: timed && (buzzerGrace || (rem != null && rem <= 60)),
    lastTruck,
    buzzerGrace,
    crisis: formatCrisisPill(w.activeCrisis, w.t),
    coopPill: formatCoopCapsulePill(activeCoopWave ?? w.coopWave, w.t),
    pts: String(Math.round(me.runPts ?? me.sPts ?? 0)),
    streak,
    showCombo: showComboMeter(me),
    comboHot: Number.isFinite(me.combo) && (me.combo ?? 1) >= 1.2,
    combo,
    comboText: combo.label.replace(/^COMBO\s*/, ''),
    pos: rank ? `P${rank}` : DASH,
    posSub: rank ? `of ${rows.length}` : 'position',
    delta: rank && startRank ? startRank - rank : null,
  };
}

export function mountRunCapsule(root: HTMLElement, ctx: UiCtx): UiModule {
  const view = new KeyedView(root);
  return {
    update() {
      const { store, actions } = ctx;
      const me = store.hudMode() === 'driving' ? store.myVehicle() : null;
      root.hidden = !me;
      if (!me) {
        view.invalidate();
        return;
      }
      const rows = leaderboard(store.world);
      const start = store.ui.runStartRank?.vid === me.id ? store.ui.runStartRank.rank : null;
      const inHeatRoom = Boolean(
        store.heatRoom &&
          (store.heatRoom.phase === 'lobby' ||
            store.heatRoom.phase === 'countdown' ||
            store.heatRoom.phase === 'live'),
      );
      const commanderActive = Boolean(store.commanderSquad?.active && !store.commanderSquad.finished);
      const visibleWave = filterCoopWaveForPlayer(store.coopWave ?? store.world.coopWave, store.world.t, {
        runMode: me.runMode ?? store.ui.runMode,
        inHeatRoom,
        commanderActive,
      });
      const arcadeHud =
        typeof store.hudStyle === 'function'
          ? store.hudStyle() === 'arcade'
          : (store.ui?.hudStyle ?? 'arcade') === 'arcade';
      const v = runCapsuleView(me, store.world, rows, start, arcadeHud ? visibleWave : null);
      // Run 1 (drive-first onboarding) keeps the timed mode it started in (Blitz, or the Daily
      // Shift when picked on the intro): the mode toggle is locked until Run 2.
      // Dedicated modes (Co-Op Waves, Blitz Heat, Shift Commander) also lock the quick toggle.
      const modeLocked =
        Boolean(store.driveFirst) || v.mode === 'coop' || v.mode === 'heat' || v.mode === 'commander';
      view.render(JSON.stringify([v, modeLocked, arcadeHud]), () => {
        const modeSeg = el(
          'button',
          {
            class: `seg seg-mode ${v.mode}${v.overdrive ? ' overdrive' : ''}${v.lastTruck ? ' last-truck' : ''}${v.buzzerGrace ? ' buzzer-grace' : ''}`,
            title: v.dailyTip
              ? `${v.dailyTip}${modeLocked ? '' : ' — click to switch to a regular 3-Minute Blitz'}`
              : v.mode === 'coop'
                ? 'Co-Op Shift Quota Waves — clear shared wave quotas with the floor'
                : v.mode === 'heat'
                  ? 'Synced 3-Minute Blitz Heat — competing in a synchronized heat room'
                  : v.mode === 'commander'
                    ? 'Shift Commander — directing a 3-truck AI squad'
                    : modeLocked
                      ? '3-Minute Blitz — Free Range unlocks after your first run'
                      : v.mode === 'blitz'
                        ? '3-Minute Blitz — click to switch to open-ended Free Range'
                        : 'Free Range (no timer, scored by pallets per minute) — click to start a 3-Minute Blitz',
            attrs: { type: 'button', 'data-role': 'run-mode-pill', ...(modeLocked ? { disabled: '' } : {}) },
            onClick: () => {
              if (!modeLocked) actions.setRunMode(v.mode === 'blitz' ? 'freerange' : 'blitz');
            },
          },
          [el('span', { class: 'big num', text: v.clock }), el('span', { class: 'sub', text: v.clockSub })],
        );
        const crisisSeg = v.crisis
          ? el(
              'div',
              {
                class: `seg seg-crisis crisis-${v.crisis.kind}`,
                title: v.crisis.title,
                attrs: { 'data-role': 'crisis-pill', role: 'status' },
              },
              [el('span', { class: 'crisis-pill__text num', text: v.crisis.text })],
            )
          : null;
        const coopSeg =
          arcadeHud && v.coopPill
            ? el(
                'div',
                {
                  class: `seg seg-coop${v.coopPill.urgent ? ' urgent' : ''}`,
                  title: `Co-Op Wave ${v.coopPill.wave}: ${v.coopPill.delivered}/${v.coopPill.quota} pallets delivered (${v.coopPill.clock} left)`,
                  attrs: { 'data-role': 'coop-capsule-pill' },
                },
                [
                  el('span', { class: 'coop-capsule__text num', text: v.coopPill.text }),
                  el('span', { class: 'coop-capsule__bar' }, [
                    el('i', { style: { width: `${v.coopPill.pct}%` } }),
                  ]),
                ],
              )
            : null;
        return [
          modeSeg,
          el('div', { class: 'seg' }, [
            el('span', { class: 'big num' }, [
              v.pts,
              v.streak > 0
                ? el('span', {
                    class: `streak${v.streak >= 3 ? ' hot' : ''}`,
                    attrs: { 'data-role': 'streak-pill' },
                    title: 'On-time streak: consecutive on-time deliveries. Resets on a late delivery, crash or pallet drop.',
                    text: ` 🔥${v.streak}`,
                  })
                : null,
            ]),
            el('span', { class: 'sub', text: v.streak > 0 ? `pts · ${v.streak} streak` : 'pts' }),
          ]),
          !v.showCombo
            ? null
            : el(
                'div',
                {
                  class: `seg seg-combo${v.comboHot ? ' combo-hot' : ''}${v.combo.max ? ' max' : ''}`,
                  attrs: {
                    'data-role': 'combo-meter',
                    ...(v.comboHot ? { 'data-combo-hot': 'true' } : {}),
                  },
                  title: 'Fare combo: SPEEDY/NORMAL trips climb ×1.0 → ×1.2 → ×1.5 → ×2.0; slow trips, crashes, drops and skids reset it.',
                },
                [
                  el('span', { class: 'big num combo-badge', text: v.comboText }),
                  el(
                    'span',
                    { class: 'pips', attrs: { 'aria-label': `combo ${v.comboText}` } },
                    v.combo.pips.map((p) => el('i', { class: p.on ? 'on' : '' })),
                  ),
                ],
              ),
          el('div', { class: 'seg', title: 'Your position on this floor’s live leaderboard' }, [
            el('span', { class: 'big num' }, [
              v.pos,
              v.delta
                ? el('span', { class: `delta ${v.delta > 0 ? 'up' : 'down'}`, text: v.delta > 0 ? ` ▲${v.delta}` : ` ▼${-v.delta}` })
                : null,
            ]),
            el('span', { class: 'sub', text: v.posSub }),
          ]),
          coopSeg,
          crisisSeg,
        ];
      });
    },
  };
}
