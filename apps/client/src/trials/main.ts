/// <reference types="vite/client" />
/**
 * Floor Trials: multi-site level select + gameplay in one pane.
 *
 * Runs the deterministic trial sim (`@warehouse/sim` trials.ts) locally at a fixed 10 Hz across
 * all 4 regional warehouse maps (`den-1`, `slc-2`, `phx-3`, `abq-4`) plus Custom share-code
 * trials, rendering through `UnifiedWebGLRenderer` (with Canvas2D fallback).
 *
 * Progress (best stars, time, Platinum medal) is kept in `ff.trials.v1`. Ghost runs (ghosts.ts)
 * record every attempt, keep your fastest locally, and share / fetch other players' runs for all
 * 36 built-in levels through `/api/trials/:levelId/*`.
 */
import type { TrialPackId } from '@warehouse/protocol';
import {
  ALL_TRIAL_LEVELS,
  IMPACT_DROP,
  IMPACT_REST,
  PLATINUM_MULT,
  TRIAL_LEVELS,
  TRIAL_MAX_STRIKES,
  TRIAL_PACK_CATALOG,
  TRIAL_SECTIONS,
  computeTrialMedal,
  createTrial,
  decodeTrialShareCode,
  encodeTrialShareCode,
  stepTrial,
  trialGuide,
  trialInteract,
  trialLevel,
  trialLevelsForPack,
  trialPackId,
  trialSection,
  trialSiteId,
  weeklyFeaturedTrialFor,
  type DriverInput,
  type Trial,
  type TrialEvent,
  type TrialLevel,
} from '@warehouse/sim';
import { WarehouseRenderer } from '../renderer.js';
import { PresentationState } from '../render/presentationState.js';
import type { Pose } from '../render/motion.js';
import { forkHeightM, isoZ } from '../render/liftGeometry.js';
import { CARGO_TIER_Z, cargoOffset } from '../render/vehicles.js';
import { Soundscape } from '../audio/soundscape.js';
import {
  readGraphicsQualityPref,
  readPostFxPref,
  readShiftLightingPref,
  readSoundEnabledPref,
  readSoundVolumePref,
  readVisualFxPref,
  resolveGfxOverride,
} from '../state/storage.js';
import type { UnifiedRenderOptions, UnifiedWebGLRenderer } from '../webgl/unifiedRenderer.js';
import { StackWhip, TrialFx } from './fx.js';
import { batteryHud, challengeIntent, drawChallengeWorld, drawFog, mechanicTags, stackSummary } from './challenges.js';
import { TrialGhosts } from './ghosts.js';
import {
  bestMedalFor,
  loadSavedCustomTrials,
  loadTrialProgress,
  mergeTrialWin,
  removeCustomTrialCode,
  saveCustomTrialCode,
  saveTrialProgress,
  summarizeTrialProgress,
  type SavedCustomTrial,
} from './progress.js';

const STEP_MS = 100; // 1 tick = 0.1 game-min = 100 ms real time (matches TICK_MIN)

const storage = (() => {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
})();

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Floor Trials: missing #${id}`);
  return el as T;
};

const els = {
  canvas: $<HTMLCanvasElement>('trCanvas'),
  packTabs: $('trPackTabs'),
  weekly: $('trWeekly'),
  packHead: $('trPackHead'),
  levels: $<HTMLOListElement>('trLevels'),
  total: $('trTotal'),
  shareBtn: $<HTMLButtonElement>('trShareBtn'),
  sharePopover: $('trSharePopover'),
  shareClose: $<HTMLButtonElement>('trShareClose'),
  shareOut: $<HTMLInputElement>('trShareOut'),
  copyCode: $<HTMLButtonElement>('trCopyCode'),
  copyLink: $<HTMLButtonElement>('trCopyLink'),
  shareStatus: $('trShareStatus'),
  importIn: $<HTMLInputElement>('trImportIn'),
  importBtn: $<HTMLButtonElement>('trImportBtn'),
  importErr: $('trImportErr'),
  siteBadge: $('trSiteBadge'),
  levelName: $('trLevelName'),
  timer: $('trTimer'),
  strikes: $('trStrikes'),
  stack: $('trStack'),
  battery: $('trBattery'),
  meter: $('trMeter'),
  meterFill: $('trMeterFill'),
  intent: $('trIntent'),
  toasts: $('trToasts'),
  result: $('trResult'),
  resStars: $('trResStars'),
  resMedal: $('trResMedal'),
  resTitle: $('trResTitle'),
  resLine: $('trResLine'),
  retry: $<HTMLButtonElement>('trRetry'),
  next: $<HTMLButtonElement>('trNext'),
};

let progress = loadTrialProgress(storage);
let customTrials: SavedCustomTrial[] = loadSavedCustomTrials(storage);
let activePack: TrialPackId = 'den-1';
const weeklyFeatured = weeklyFeaturedTrialFor();

let trial: Trial = createTrial(TRIAL_LEVELS[0].id);
let prevPose: Pose = poseOf(trial);
let acc = 0;
let lastFrame = 0;
let seenSeq = 0;
const keys = new Set<string>();
/** Brief sim pause after a hard impact (hit-stop); the level clock is sim time, so it's free. */
const HITSTOP_MS = 70;
let freezeUntil = 0;
const motionQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)');
const reducedMotion = (): boolean => Boolean(motionQuery?.matches);
const whip = new StackWhip();
const fx = new TrialFx(reducedMotion);
const ghosts = new TrialGhosts({
  stage: els.canvas.parentElement ?? document.body,
  storage,
  reducedMotion,
});
/** Ghost opacity factor under Lights Out fog (still visible: they are the teaching aid). */
const GHOST_FOG_DIM = 0.75;
/** Ghost clock (level seconds): follows the drawn player pose, keeps running after the finish. */
let ghostT = 0;

const presentation = new PresentationState({
  visualSettings: {
    shiftLighting: readShiftLightingPref(),
    visualFx: readVisualFxPref(),
    postFx: readPostFxPref(),
    graphicsQuality: readGraphicsQualityPref(),
  },
});
const soundscape = new Soundscape({
  enabled: readSoundEnabledPref(),
  volume: readSoundVolumePref(),
});
const unlockSound = (): void => soundscape.unlock();
window.addEventListener('pointerdown', unlockSound, { passive: true });
window.addEventListener('keydown', unlockSound, { passive: true });

const renderer = new WarehouseRenderer({
  canvas: els.canvas,
  presentation,
  onSelectVehicle: () => {},
  onClickTile: () => {},
});

const preferWebGL = resolveGfxOverride() !== '2d';
let unified: UnifiedWebGLRenderer | null = null;
if (preferWebGL) {
  import('../webgl/unifiedRenderer.js')
    .then((m) => {
      const engine = new m.UnifiedWebGLRenderer({
        container: els.canvas.parentElement ?? document.body,
        anchorCanvas: els.canvas,
        presentation,
        initialViewMode: 'iso',
        visualSettings: {
          shiftLighting: readShiftLightingPref(),
          visualFx: readVisualFxPref(),
          postFx: readPostFxPref(),
          graphicsQuality: readGraphicsQualityPref(),
        },
        onSelectVehicle: () => {},
        onClickTile: () => {},
      });
      const snap = renderer.cameraSnapshot();
      if (snap.x !== 0 || snap.y !== 0) {
        const w = trial.world;
        engine.syncCameraFrom(snap, `${w.siteId}:${w.map.w}x${w.map.h}`);
      }
      els.canvas.style.display = 'none';
      engine.setVisible(true);
      unified = engine;
    })
    .catch((err: unknown) => {
      els.canvas.style.display = 'block';
      console.warn('Floor Trials WebGL unavailable; using Canvas2D fallback.', err);
    });
}
window.addEventListener('resize', () => {
  renderer.resize();
  unified?.resize();
});
let lastSoundFork: number | null = null;

function poseOf(tr: Trial): Pose {
  return { x: tr.vehicle.px, y: tr.vehicle.py, a: tr.vehicle.angle };
}

function packLevels(pack: TrialPackId): readonly TrialLevel[] {
  if (pack === 'custom') return customTrials.map((entry) => entry.level);
  return trialLevelsForPack(pack);
}

function unlocked(level: TrialLevel): boolean {
  const pack = trialPackId(level);
  if (pack === 'custom') return true;
  if (level.id === weeklyFeatured.levelId) return true;
  if (level.num <= 1) return true;
  const levels = trialLevelsForPack(pack);
  const prev = levels.find((l) => l.num === level.num - 1);
  return !!prev && (progress[prev.id]?.stars ?? 0) > 0;
}

function nextLevelAfter(level: TrialLevel): TrialLevel | null {
  const pack = trialPackId(level);
  if (pack === 'custom') {
    const idx = customTrials.findIndex((c) => c.level.id === level.id);
    return idx >= 0 && idx + 1 < customTrials.length ? customTrials[idx + 1].level : null;
  }
  const levels = trialLevelsForPack(pack);
  return levels.find((l) => l.num === level.num + 1) ?? null;
}

function buildStarsEl(stars: number, bestTime?: number, isPlatinum = false): HTMLDivElement {
  const wrap = document.createElement('div');
  wrap.className = 'tr-level__stars';
  const earned = document.createElement('b');
  earned.textContent = '★'.repeat(Math.max(0, Math.min(3, stars)));
  wrap.appendChild(earned);
  const empty = Math.max(0, 3 - stars);
  if (empty > 0) wrap.appendChild(document.createTextNode('★'.repeat(empty)));
  if (isPlatinum) {
    const plat = document.createElement('span');
    plat.className = 'tr-medal-badge';
    plat.textContent = '◆ Platinum';
    wrap.appendChild(plat);
  }
  if (bestTime !== undefined && bestTime > 0) {
    const t = document.createElement('span');
    t.className = 'tr-level__best';
    t.textContent = `${bestTime.toFixed(1)}s`;
    wrap.appendChild(t);
  }
  return wrap;
}

function renderPackTabs(): void {
  const summary = summarizeTrialProgress(storage);
  els.packTabs.innerHTML = '';
  for (const meta of TRIAL_PACK_CATALOG) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tr-pack-tab';
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', String(activePack === meta.id));
    btn.title = `${meta.title} — ${meta.subtitle}`;
    const codeSpan = document.createElement('span');
    codeSpan.textContent = meta.shortCode;
    const metaSpan = document.createElement('span');
    metaSpan.className = 'tr-pack-tab__meta';
    if (meta.siteId) {
      const p = summary.byPack[meta.siteId];
      metaSpan.textContent = `${p.earnedStars}/${p.totalStars}★`;
    } else {
      metaSpan.textContent = String(customTrials.length);
    }
    btn.append(codeSpan, metaSpan);
    btn.addEventListener('click', () => {
      activePack = meta.id;
      renderRail();
    });
    els.packTabs.appendChild(btn);
  }
  const platPart = summary.platinumCount > 0 ? ` · ${summary.platinumCount} ◆` : '';
  els.total.textContent = `${summary.earnedStars} / ${summary.totalStars} ★${platPart}`;
}

function renderWeeklyBanner(): void {
  els.weekly.innerHTML = '';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'tr-weekly__btn';
  const left = document.createElement('div');
  const kicker = document.createElement('div');
  kicker.className = 'tr-weekly__kicker';
  kicker.textContent = `Weekly · ${weeklyFeatured.weekKey}`;
  const title = document.createElement('div');
  title.className = 'tr-weekly__title';
  title.textContent = weeklyFeatured.label;
  left.append(kicker, title);

  const cta = document.createElement('span');
  cta.className = 'tr-weekly__cta';
  cta.textContent = trial.level.id === weeklyFeatured.levelId ? 'Playing' : 'Play';
  btn.append(left, cta);
  btn.addEventListener('click', () => {
    activePack = trialPackId(weeklyFeatured.level);
    startLevel(weeklyFeatured.level);
  });
  els.weekly.appendChild(btn);
}

function appendLevelItem(level: TrialLevel, showTags: boolean, removable = false): void {
  const best = progress[level.id];
  const medal = bestMedalFor(best);
  const li = document.createElement('li');
  li.className = 'tr-level-row';

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'tr-level';
  const isUnlocked = unlocked(level);
  btn.disabled = !isUnlocked;
  btn.setAttribute('aria-current', String(level.id === trial.level.id));

  const numEl = document.createElement('span');
  numEl.className = 'tr-level__num';
  numEl.textContent = trialPackId(level) === 'custom' ? trialSiteId(level).slice(0, 3).toUpperCase() : String(level.num);

  const body = document.createElement('span');
  const top = document.createElement('div');
  top.className = 'tr-level__top';
  const nameEl = document.createElement('div');
  nameEl.className = 'tr-level__name';
  nameEl.textContent = level.name;
  top.appendChild(nameEl);

  if (level.id === weeklyFeatured.levelId) {
    const wk = document.createElement('span');
    wk.className = 'tr-level__weekly';
    wk.textContent = 'Weekly';
    top.appendChild(wk);
  }
  body.appendChild(top);

  const blurbEl = document.createElement('div');
  blurbEl.className = 'tr-level__blurb';
  blurbEl.textContent = isUnlocked ? level.blurb : 'Clear the previous level to unlock.';
  body.appendChild(blurbEl);

  const tags = showTags && isUnlocked ? mechanicTags(level) : [];
  if (tags.length) {
    const tagRow = document.createElement('div');
    tagRow.className = 'tr-level__tags';
    for (const tagText of tags) {
      const sp = document.createElement('span');
      sp.textContent = tagText;
      tagRow.appendChild(sp);
    }
    body.appendChild(tagRow);
  }

  body.appendChild(buildStarsEl(best?.stars ?? 0, best?.time, medal === 'platinum'));
  btn.append(numEl, body);
  btn.addEventListener('click', () => startLevel(level));
  li.appendChild(btn);

  if (removable) {
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'tr-level__remove';
    rm.title = 'Remove custom trial';
    rm.setAttribute('aria-label', `Remove ${level.name}`);
    rm.textContent = '×';
    rm.addEventListener('click', () => {
      customTrials = removeCustomTrialCode(storage, level.id);
      renderRail();
    });
    li.appendChild(rm);
  }

  els.levels.appendChild(li);
}

function renderRail(): void {
  renderPackTabs();
  renderWeeklyBanner();

  const packMeta = TRIAL_PACK_CATALOG.find((p) => p.id === activePack) ?? TRIAL_PACK_CATALOG[0];
  els.packHead.innerHTML = '';
  const phTitle = document.createElement('span');
  phTitle.className = 'tr-pack-head__title';
  phTitle.textContent = packMeta.title;
  const phSub = document.createElement('span');
  phSub.className = 'tr-pack-head__sub';
  phSub.textContent = packMeta.subtitle;
  els.packHead.append(phTitle, phSub);

  els.levels.innerHTML = '';
  if (activePack === 'den-1') {
    for (const section of TRIAL_SECTIONS) {
      const head = document.createElement('li');
      head.className = 'tr-levels__section';
      head.textContent = section.title;
      els.levels.appendChild(head);
      for (const level of TRIAL_LEVELS.filter((l) => trialSection(l) === section.id)) {
        appendLevelItem(level, section.id === 'challenge');
      }
    }
  } else if (activePack === 'custom') {
    if (customTrials.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'tr-custom-empty';
      const p = document.createElement('p');
      p.textContent = 'No custom trials yet. Paste a share code (ff-t1_…) or copy a code from any built-in level.';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tr-share-pop__btn tr-share-pop__btn--primary';
      btn.textContent = 'Import code';
      btn.addEventListener('click', () => setSharePopoverOpen(true, true));
      empty.append(p, btn);
      els.levels.appendChild(empty);
    } else {
      for (const entry of customTrials) {
        appendLevelItem(entry.level, true, true);
      }
    }
  } else {
    for (const level of trialLevelsForPack(activePack)) {
      appendLevelItem(level, true);
    }
  }
}

function refreshShareCodeField(): void {
  try {
    els.shareOut.value = encodeTrialShareCode(trial.level);
  } catch {
    els.shareOut.value = '';
  }
}

function setSharePopoverOpen(open: boolean, focusImport = false): void {
  els.sharePopover.hidden = !open;
  els.shareBtn.setAttribute('aria-expanded', String(open));
  els.importErr.textContent = '';
  els.shareStatus.textContent = '';
  if (open) {
    refreshShareCodeField();
    if (focusImport) els.importIn.focus();
  }
}

function startLevel(levelOrId: string | TrialLevel): void {
  trial = createTrial(levelOrId);
  activePack = trialPackId(trial.level);
  const siteId = trialSiteId(trial.level);
  document.body.dataset.site = siteId;

  prevPose = poseOf(trial);
  acc = 0;
  seenSeq = 0;
  freezeUntil = 0;
  whip.reset();
  fx.clear();
  presentation.clear();
  lastSoundFork = null;
  renderer.onMapRebuilt();
  unified?.onMapRebuilt();
  els.toasts.innerHTML = '';
  els.result.hidden = true;
  els.siteBadge.textContent = siteId.toUpperCase();
  els.levelName.textContent =
    activePack === 'custom' ? trial.level.name : `${trial.level.num}. ${trial.level.name}`;
  ghostT = 0;
  ghosts.startLevel(trial, progress[trial.level.id]?.time ?? null);
  refreshShareCodeField();
  renderRail();
  toast({ seq: 0, t: 0, kind: 'hint', text: trial.level.tip });
}

function input(): DriverInput {
  return {
    up: keys.has('KeyW') || keys.has('ArrowUp'),
    down: keys.has('KeyS') || keys.has('ArrowDown'),
    left: keys.has('KeyA') || keys.has('ArrowLeft'),
    right: keys.has('KeyD') || keys.has('ArrowRight'),
    boost: keys.has('ShiftLeft') || keys.has('ShiftRight') || keys.has('Space'),
  };
}

function toast(ev: TrialEvent): void {
  const el = document.createElement('div');
  el.className = 'tr-toast';
  el.dataset.kind = ev.kind;
  el.textContent = ev.text;
  els.toasts.prepend(el);
  while (els.toasts.children.length > 4) els.toasts.lastElementChild?.remove();
  window.setTimeout(() => el.remove(), 2700);
}

function drainEvents(now: number): void {
  for (const ev of trial.state.events) {
    if (ev.seq <= seenSeq) continue;
    seenSeq = ev.seq;
    if (ev.kind !== 'won' && ev.kind !== 'failed') toast(ev);
    if (ev.kind === 'pick') soundscape.playPickDrop('pick');
    if (ev.kind === 'drop' || ev.kind === 'stow') {
      soundscape.playPickDrop('drop');
      if (!reducedMotion() && readVisualFxPref()) {
        const px = ev.x != null ? ev.x + 0.5 : trial.vehicle.px;
        const py = ev.y != null ? ev.y + 0.5 : trial.vehicle.py;
        presentation.particles.emitBurst('delivery', px, py, 0.9);
      }
    }
    if (ev.kind === 'won') {
      soundscape.playEvent(
        { seq: ev.seq, t: ev.t, type: 'trailer_closer', vid: trial.vehicle.id, text: ev.text },
        trial.vehicle.id,
      );
    }
    if (ev.kind === 'topple') {
      soundscape.playEvent(
        { seq: ev.seq, t: ev.t, type: 'hazard', vid: trial.vehicle.id, text: ev.text },
        trial.vehicle.id,
      );
    }
    if (ev.kind === 'rack_warn') fx.kick(4, now);
    if (ev.kind === 'rack_fall' && ev.x != null && ev.y != null) {
      fx.kick(10, now);
      fx.dust(ev.x + 0.5, ev.y + 0.5, 1.8, now);
      soundscape.playEvent(
        { seq: ev.seq, t: ev.t, type: 'incident', vid: trial.vehicle.id, text: ev.text },
        trial.vehicle.id,
      );
    }
    if (ev.kind === 'crash') {
      fx.kick(11, now);
      soundscape.playEvent(
        { seq: ev.seq, t: ev.t, type: 'incident', vid: trial.vehicle.id, text: ev.text },
        trial.vehicle.id,
      );
    }
    if (ev.kind === 'traffic') {
      fx.kick(8, now);
      soundscape.playEvent(
        { seq: ev.seq, t: ev.t, type: 'incident', vid: trial.vehicle.id, text: ev.text },
        trial.vehicle.id,
      );
    }
    if (ev.kind === 'shatter' && ev.x != null && ev.y != null) {
      fx.kick(9, now);
      fx.dust(ev.x + 0.5, ev.y + 0.5, 1.4, now);
      soundscape.playEvent(
        { seq: ev.seq, t: ev.t, type: 'incident', vid: trial.vehicle.id, text: ev.text },
        trial.vehicle.id,
      );
    }
  }
}

/**
 * One sim step plus the client-side reactions it implies: a hard impact shakes the screen (and
 * briefly hit-stops), and every pallet that left the forks without being delivered tumbles from
 * its place in the stack to the floor tile the sim put it on.
 */
function stepWithFx(now: number): void {
  const v = trial.vehicle;
  const before = v.cargo.map((o) => o.id);
  const prevSpeed = Math.abs(v.speedNow);
  const pose = poseOf(trial);
  const forkZ = isoZ(forkHeightM(Number.isFinite(v.fork) ? v.fork : 0)) + 2;
  const side = Math.sign(trial.state.sway) || 1;
  stepTrial(trial, input());
  ghosts.record(trial);
  const drop = prevSpeed - Math.abs(v.speedNow);
  if (drop > IMPACT_DROP && Math.abs(v.speedNow) < IMPACT_REST) {
    fx.kick(3 + prevSpeed * 2.2, now);
    if (!reducedMotion()) freezeUntil = now + HITSTOP_MS;
  } else if (drop > IMPACT_DROP && v.cargo.length) {
    // Letting go of boost: a light lurch, no hitstop.
    fx.kick(1.5 + drop * 0.4, now);
  }
  const ca = Math.cos(pose.a);
  const sa = Math.sin(pose.a);
  const ox = cargoOffset(v.type);
  before.forEach((id, i) => {
    if (v.cargo.some((o) => o.id === id)) return;
    const o = trial.world.orders.find((x) => x.id === id);
    if (!o || o.state !== 'open') return;
    const lat = whip.tiers[i] ?? 0;
    fx.tumble({
      orderId: id,
      from: { x: pose.x + ca * ox - sa * lat, y: pose.y + sa * ox + ca * lat, z: forkZ + i * CARGO_TIER_Z },
      to: { x: o.slot.ax + 0.5, y: o.slot.ay + 0.5 },
      angle: pose.a,
      side,
      startMs: now,
    });
  });
}

/** Result-card copy for a failed run, from the sim's last events. */
function failReason(tr: Trial): { title: string; advice: string } {
  const kinds = new Set(tr.state.events.slice(-3).map((e) => e.kind));
  if (kinds.has('shatter')) return { title: 'Glass broke', advice: 'Corner gently with glass aboard.' };
  if (tr.state.battery === 0) return { title: 'Battery flat', advice: 'Stop at a green charger sooner.' };
  return { title: 'Three strikes', advice: 'Ease off in the turns.' };
}

function finish(): void {
  const st = trial.state;
  const won = st.status === 'won';
  const medal = won ? computeTrialMedal(st.t, st.par, st.strikes) : 'none';
  ghosts.finish(trial);
  if (won) {
    const merged = mergeTrialWin(progress, trial.level.id, st.stars, st.t, medal);
    if (merged.improved) {
      progress = merged.next;
      saveTrialProgress(storage, progress);
    }
  }
  els.resStars.innerHTML = '';
  const earnedB = document.createElement('b');
  earnedB.textContent = '★'.repeat(won ? st.stars : 0);
  els.resStars.append(earnedB, document.createTextNode('★'.repeat(Math.max(0, 3 - (won ? st.stars : 0)))));

  const platTarget = (st.par * PLATINUM_MULT).toFixed(1);
  if (won && medal === 'platinum') {
    els.resMedal.hidden = false;
    els.resMedal.textContent = '◆ Platinum Medal';
  } else {
    els.resMedal.hidden = true;
    els.resMedal.textContent = '';
  }

  const why = failReason(trial);
  els.resTitle.textContent = won ? `${trial.level.name} clear` : why.title;
  const platHint = won && medal === 'gold' ? ` · Platinum ≤ ${platTarget}s` : '';
  els.resLine.textContent = won
    ? `${st.t.toFixed(1)}s · par ${st.par.toFixed(1)}s · ${st.strikes} strike${st.strikes === 1 ? '' : 's'}${platHint}`
    : `${st.delivered}/${st.total} delivered. ${why.advice}`;
  const next = nextLevelAfter(trial.level);
  els.next.disabled = !next || !unlocked(next);
  els.result.hidden = false;
  renderRail();
}

function updateHud(): void {
  const st = trial.state;
  const v = trial.vehicle;
  els.timer.textContent = `${st.t.toFixed(1)}s`;
  els.strikes.innerHTML = `<b>${'✖'.repeat(st.strikes)}</b>${'✖'.repeat(Math.max(0, TRIAL_MAX_STRIKES - st.strikes))}`;
  els.stack.textContent = stackSummary(trial);
  const bat = batteryHud(trial);
  els.battery.hidden = !bat;
  if (bat) {
    els.battery.textContent = bat.text;
    els.battery.dataset.tone = bat.tone;
  }
  const s = Math.max(-1, Math.min(1, st.sway));
  const pct = Math.abs(s) * 50;
  els.meterFill.style.width = `${pct}%`;
  els.meterFill.style.left = s >= 0 ? '50%' : `${50 - pct}%`;
  els.meter.dataset.level = Math.abs(s) > 0.75 ? 'danger' : Math.abs(s) > 0.45 ? 'warn' : 'ok';
  const g = trialGuide(trial);
  let intent = challengeIntent(trial, g) ?? '';
  if (intent) {
    // Challenge copy (charging, stow, shut door, glass) wins over the basics.
  } else if (st.status === 'ready') intent = 'Drive to start the clock';
  else if (g?.inRange && Math.abs(v.speedNow) < 1) intent = g.kind === 'pick' ? 'E · Lift pallet' : `E · Drop at Bay ${g.order.bay}`;
  else if (Math.abs(s) > 0.75) intent = 'Load tipping! Straighten up';
  els.intent.textContent = intent;
}

function frame(now: number): void {
  const dt = lastFrame ? Math.min(250, now - lastFrame) : 0;
  lastFrame = now;
  const live = trial.state.status === 'ready' || trial.state.status === 'running';
  if (live) {
    if (now >= freezeUntil) acc += dt;
    while (acc >= STEP_MS) {
      prevPose = poseOf(trial);
      stepWithFx(now);
      acc -= STEP_MS;
      if (trial.state.status === 'won' || trial.state.status === 'failed') {
        acc = 0;
        break;
      }
    }
    drainEvents(now);
    if (trial.state.status === 'won' || trial.state.status === 'failed') finish();
  }
  whip.step(trial.state.sway, trial.vehicle.cargo.length, dt, reducedMotion());
  const shake = fx.shakeOffset(now);
  const shakeTf = shake.x || shake.y ? `translate(${shake.x.toFixed(1)}px, ${shake.y.toFixed(1)}px)` : '';
  if (unified) {
    unified.setCanvasTransform(shakeTf);
  } else {
    els.canvas.style.transform = shakeTf;
  }
  const curFork = presentation.fork(trial.vehicle.id, trial.vehicle.fork);
  const forkRate = lastSoundFork !== null && dt > 0 ? (curFork - lastSoundFork) / (dt / 1000) : 0;
  lastSoundFork = curFork;
  const boosting = keys.has('ShiftLeft') || keys.has('ShiftRight') || keys.has('Space');
  soundscape.updateMotion(live ? Math.abs(trial.vehicle.speedNow) : 0, live && boosting, forkRate, now);
  const cur = poseOf(trial);
  const k = Math.min(1, acc / STEP_MS);
  let da = cur.a - prevPose.a;
  while (da > Math.PI) da -= 2 * Math.PI;
  while (da < -Math.PI) da += 2 * Math.PI;
  const pose: Pose = {
    x: prevPose.x + (cur.x - prevPose.x) * k,
    y: prevPose.y + (cur.y - prevPose.y) * k,
    a: prevPose.a + da * k,
  };
  if (trial.state.status === 'running') ghostT = Math.max(0, trial.state.t - 0.1 + 0.1 * k);
  else if (trial.state.status !== 'ready') ghostT += dt / 1000;
  const guide = trialGuide(trial);
  const dark = trial.level.visibility;
  const simT = trial.state.t + (trial.state.status === 'running' ? k * 0.1 : 0);
  const opts: UnifiedRenderOptions = {
    layers: { routes: false, traffic: false, labels: !dark, ghost: false },
    highlightStrategy: null,
    selectedVid: null,
    myVid: trial.vehicle.id,
    coneMode: false,
    overlays: new Map(),
    guide:
      guide && !(guide.kind === 'pick' && fx.hidden.has(guide.order.id)) && !(guide.kind === 'charge' && guide.inRange)
        ? guide
        : null,
    myPose: pose,
    cargoLean: whip.lean(trial.state.sway),
    hiddenOrders: fx.hidden,
    darkVisibility: dark,
    // Ghost trails are floor paint (under racks and trucks). Under Lights Out fog they and the ghost
    // trucks are drawn over the fog, slightly dimmer, so the teaching ghost still shows the line.
    floorFx: dark ? undefined : (pt) => ghosts.drawFloor(pt, ghostT),
    worldFx: (pt, nowMs) => {
      drawChallengeWorld(pt, trial, nowMs, fx.hidden, reducedMotion(), simT);
      fx.draw(pt, nowMs);
      if (dark) {
        drawFog(pt, pose, dark);
        ghosts.drawFloor(pt, ghostT, GHOST_FOG_DIM);
      }
      ghosts.draw(pt, ghostT, dark ? GHOST_FOG_DIM : 1);
    },
    minimalChrome: true,
    markerFilter: (m) => !fx.landingOn(m.x, m.y),
  };
  (unified ?? renderer).render(trial.world, opts, now);
  updateHud();
  requestAnimationFrame(frame);
}

const DRIVE_KEYS = new Set([
  'KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'ShiftLeft', 'ShiftRight', 'Space',
]);

function isTextInputFocused(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || target.isContentEditable;
}

window.addEventListener('keydown', (e) => {
  if (e.code === 'Escape' && !els.sharePopover.hidden) {
    setSharePopoverOpen(false);
    e.preventDefault();
    return;
  }
  if (isTextInputFocused(e.target)) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (DRIVE_KEYS.has(e.code)) {
    keys.add(e.code);
    e.preventDefault();
    return;
  }
  if (e.repeat) return;
  if (e.code === 'KeyE') {
    trialInteract(trial);
    ghosts.record(trial);
    drainEvents(performance.now());
    if (trial.state.status === 'won') finish();
  } else if (e.code === 'KeyG') {
    ghosts.cycle();
  } else if (e.code === 'KeyR') {
    startLevel(trial.level);
  } else if (e.code === 'Enter' && !els.result.hidden && !els.next.disabled) {
    els.next.click();
  } else if (/^Digit[1-9]$/.test(e.code)) {
    const level = packLevels(activePack).find((l) => l.num === Number(e.code.slice(5)));
    if (level && unlocked(level)) startLevel(level);
  }
});
window.addEventListener('keyup', (e) => keys.delete(e.code));
window.addEventListener('blur', () => keys.clear());

// Share / Import popover wiring
els.shareBtn.addEventListener('click', () => setSharePopoverOpen(els.sharePopover.hidden));
els.shareClose.addEventListener('click', () => setSharePopoverOpen(false));

async function copyText(text: string, label: string): Promise<void> {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    els.shareStatus.textContent = label;
  } catch {
    els.shareOut.select();
    els.shareStatus.textContent = 'Select & copy';
  }
}

els.copyCode.addEventListener('click', () => {
  void copyText(els.shareOut.value, 'Code copied!');
});

els.copyLink.addEventListener('click', () => {
  const code = els.shareOut.value;
  if (!code) return;
  const url = `${window.location.origin}${window.location.pathname}?code=${encodeURIComponent(code)}`;
  void copyText(url, 'Link copied!');
});

function handleImportSubmit(): void {
  const raw = els.importIn.value.trim();
  const res = decodeTrialShareCode(raw);
  if (!res.ok) {
    els.importErr.textContent = res.error;
    return;
  }
  els.importErr.textContent = '';
  customTrials = saveCustomTrialCode(storage, raw);
  els.importIn.value = '';
  setSharePopoverOpen(false);
  activePack = 'custom';
  startLevel(res.level);
}

els.importBtn.addEventListener('click', handleImportSubmit);
els.importIn.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    handleImportSubmit();
  }
});

// Touch controls: hold a pad button = hold its key; E taps interact.
for (const btn of document.querySelectorAll<HTMLButtonElement>('#trTouch button')) {
  const key = btn.dataset.key;
  const release = (): void => {
    if (key) keys.delete(key);
    btn.setAttribute('aria-pressed', 'false');
  };
  btn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    btn.setPointerCapture?.(e.pointerId);
    btn.setAttribute('aria-pressed', 'true');
    if (key) keys.add(key);
    else if (btn.dataset.act === 'interact') {
      trialInteract(trial);
      ghosts.record(trial);
      drainEvents(performance.now());
      if (trial.state.status === 'won') finish();
    }
  });
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) btn.addEventListener(ev, release);
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
}

els.retry.addEventListener('click', () => startLevel(trial.level));
els.next.addEventListener('click', () => {
  const next = nextLevelAfter(trial.level);
  if (next && unlocked(next)) startLevel(next);
});

// Deep-link boot (?code=ff-t1_… | ?level=<id> | ?pack=<packId>) or resume first uncleared level.
function pickInitialLevel(): TrialLevel {
  const params = new URLSearchParams(window.location.search);
  const codeParam = params.get('code');
  if (codeParam) {
    const dec = decodeTrialShareCode(codeParam);
    if (dec.ok) {
      customTrials = saveCustomTrialCode(storage, codeParam);
      activePack = 'custom';
      return dec.level;
    }
  }
  const levelParam = params.get('level');
  if (levelParam) {
    const found = trialLevel(levelParam);
    if (found && unlocked(found)) {
      activePack = trialPackId(found);
      return found;
    }
  }
  const packParam = params.get('pack') as TrialPackId | null;
  if (packParam && TRIAL_PACK_CATALOG.some((p) => p.id === packParam)) {
    activePack = packParam;
    const list = packLevels(packParam);
    const first = list.find((l) => unlocked(l) && !progress[l.id]) ?? list[0];
    if (first) return first;
  }
  const resume =
    ALL_TRIAL_LEVELS.find((l) => unlocked(l) && !progress[l.id]) ?? TRIAL_LEVELS[TRIAL_LEVELS.length - 1];
  activePack = trialPackId(resume);
  return resume;
}

startLevel(pickInitialLevel());
requestAnimationFrame(frame);

// Dev server only (stripped from production builds): lets the Playwright visual check stage a loaded stack.
if (import.meta.env.DEV) {
  (window as unknown as { __trials?: unknown }).__trials = { get trial() { return trial; }, interact: trialInteract };
}
