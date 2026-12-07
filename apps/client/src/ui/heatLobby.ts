/**
 * Synchronized 3-Min Blitz Heats UI (Wave 2 Lane 2B):
 * - Workspace-tight Blitz Heats modal (`mountHeatLobbyModal`):
 *   - Create Private Room (with shareable `?room=XXXX` copy link)
 *   - Join by Code input (click- and focus-safe across 10 Hz updates)
 *   - Join Next Public Heat live UTC 4-min countdown
 *   - Live room roster with host `Start heat` button & synced 3-2-1 countdown
 *   - Post-heat Podium summary (Top 3 + P4–P8 standings)
 * - Floating in-run P1–P8 Mario-Kart position ticker (`mountHeatTicker`)
 */
import {
  HeatRoomCodeSchema,
  type HeatRoomState,
} from '@warehouse/protocol';
import { button, el, KeyedView, setText } from './dom.js';
import { createFocusTrap, type TrapContainer } from './focusTrap.js';

/** Public scheduled Blitz Heats fire every 4 min on `:00/:04/:08…` UTC. */
export const HEAT_PUBLIC_INTERVAL_MS = 4 * 60 * 1000;

/** Max rows shown in the floating P1–P8 position ticker. */
export const HEAT_TICKER_MAX_ROWS = 8;

export interface PublicHeatCountdown {
  nextAtMs: number;
  remainingSec: number;
  label: string;
}

/** Format non-negative seconds as `M:SS` (e.g. `125` -> `"2:05"`). */
export function formatHeatClock(seconds: number): string {
  const s = Math.max(0, Math.ceil(Number.isFinite(seconds) ? seconds : 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

/** Countdown to the next `:00/:04/:08…` UTC scheduled public Blitz Heat. */
export function nextPublicHeatCountdown(nowMs: number = Date.now()): PublicHeatCountdown {
  const nextAtMs = (Math.floor(nowMs / HEAT_PUBLIC_INTERVAL_MS) + 1) * HEAT_PUBLIC_INTERVAL_MS;
  const remainingSec = Math.max(0, Math.ceil((nextAtMs - nowMs) / 1000));
  return {
    nextAtMs,
    remainingSec,
    label: formatHeatClock(remainingSec),
  };
}

/** Build a shareable `?room=XXXX` join URL preserving origin/path when provided. */
export function buildHeatShareUrl(roomCode: string, originHref?: string): string {
  const clean = roomCode.trim().toUpperCase();
  const fallback = `?room=${encodeURIComponent(clean)}`;
  if (!originHref) return fallback;
  try {
    const u = new URL(originHref);
    u.searchParams.set('room', clean);
    return u.toString();
  } catch {
    return fallback;
  }
}

/** Normalize and validate a user-entered room code; returns `null` if malformed. */
export function parseRoomCodeInput(raw: string): string | null {
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  if (!HeatRoomCodeSchema.safeParse(cleaned).success) return null;
  return cleaned;
}

export interface HeatTickerRow {
  rank: number;
  posLabel: string;
  publicId: string;
  name: string;
  pts: number;
  deliveries: number;
  isMe: boolean;
  gapToLeader: number;
  finished: boolean;
}

/** Pure projection of a heat room's standings into Mario-Kart `P1–P8` ticker rows. */
export function heatTickerRows(
  room: HeatRoomState | null | undefined,
  myPublicId?: string | null,
  limit: number = HEAT_TICKER_MAX_ROWS,
): HeatTickerRow[] {
  if (!room || !room.players.length) return [];
  const sorted = [...room.players].sort(
    (a, b) =>
      a.rank - b.rank ||
      b.pts - a.pts ||
      b.deliveries - a.deliveries ||
      a.publicId.localeCompare(b.publicId),
  );
  const leaderPts = sorted[0]?.pts ?? 0;
  return sorted.slice(0, Math.max(1, limit)).map((p, idx) => {
    const rank = idx + 1;
    return {
      rank,
      posLabel: `P${rank}`,
      publicId: p.publicId,
      name: p.name,
      pts: Math.round(p.pts),
      deliveries: p.deliveries,
      isMe: Boolean(myPublicId && p.publicId === myPublicId),
      gapToLeader: Math.round(p.pts - leaderPts),
      finished: Boolean(p.finished),
    };
  });
}

export interface HeatPodiumView {
  roomCode: string;
  top3: HeatTickerRow[];
  rest: HeatTickerRow[];
  myRow: HeatTickerRow | null;
  winnerName: string | null;
  totalPlayers: number;
}

/** Pure projection of a finished heat room into Top-3 podium + remaining finishers. */
export function heatPodiumView(
  room: HeatRoomState,
  myPublicId?: string | null,
): HeatPodiumView {
  const all = heatTickerRows(room, myPublicId, Math.max(HEAT_TICKER_MAX_ROWS, room.players.length));
  return {
    roomCode: room.roomCode,
    top3: all.slice(0, 3),
    rest: all.slice(3),
    myRow: all.find((r) => r.isMe) ?? null,
    winnerName: all[0]?.name ?? null,
    totalPlayers: all.length,
  };
}

export interface HeatLobbyState {
  open: boolean;
  room: HeatRoomState | null;
  myPublicId: string | null;
  /** Current world game-time (`world.t`) for synced countdown & live clock. */
  worldT: number;
  /** Current host wall-clock ms for Next Public Heat countdown (defaults to `Date.now()`). */
  nowMs?: number;
  busy?: boolean;
  error?: string | null;
  /** Optional `window.location.href` for building absolute `?room=XXXX` links. */
  shareOrigin?: string;
}

export interface HeatLobbyCallbacks {
  onCreatePrivateRoom: () => void | Promise<void>;
  onJoinByCode: (roomCode: string) => void | Promise<void>;
  onJoinPublicHeat: () => void | Promise<void>;
  onStartHeat: (roomCode: string) => void;
  onLeaveRoom: (roomCode: string) => void;
  onClose: () => void;
  onCopyLink?: (url: string) => void | Promise<boolean | void>;
}

export interface HeatLobbyController {
  update(state: HeatLobbyState): void;
  destroy(): void;
}

/**
 * Mount the Workspace-tight Blitz Heats modal into `overlay`.
 * Keeps the Join-by-Code `<input>` mounted stably so typing is never clobbered by 10 Hz updates.
 */
export function mountHeatLobbyModal(
  overlay: HTMLElement,
  callbacks: HeatLobbyCallbacks,
): HeatLobbyController {
  const focusTrap = createFocusTrap(overlay as unknown as TrapContainer<HTMLElement>);

  const onBackdropClick = (ev: MouseEvent) => {
    if (ev.target === overlay) callbacks.onClose();
  };
  overlay.addEventListener('click', onBackdropClick);

  let latestState: HeatLobbyState = {
    open: false,
    room: null,
    myPublicId: null,
    worldT: 0,
  };
  let localValidationError: string | null = null;
  let copiedCode: string | null = null;
  let copiedResetTimer: ReturnType<typeof setTimeout> | null = null;

  // Stable persistent controls for the entry screen so typing never loses focus.
  const codeInput = el('input', {
    class: 'heat-code-input',
    attrs: {
      type: 'text',
      name: 'heatRoomCode',
      maxlength: '12',
      placeholder: 'Enter room code',
      autocomplete: 'off',
      spellcheck: 'false',
      'aria-label': 'Room code',
      'data-role': 'heat-code-input',
    },
  });

  const submitJoinCode = () => {
    const parsed = parseRoomCodeInput(codeInput.value ?? '');
    if (!parsed) {
      localValidationError = 'Enter a 4–12 character room code.';
      renderError();
      return;
    }
    localValidationError = null;
    renderError();
    void callbacks.onJoinByCode(parsed);
  };

  codeInput.addEventListener('keydown', (ev: KeyboardEvent) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      submitJoinCode();
    }
  });
  codeInput.addEventListener('input', () => {
    if (localValidationError) {
      localValidationError = null;
      renderError();
    }
  });

  const joinCodeBtn = button('Join room', 'btn small primary', submitJoinCode, 'Join private room by code');
  joinCodeBtn.setAttribute('data-role', 'heat-join-code-btn');

  const createBtn = button(
    'Create room',
    'btn small',
    () => {
      localValidationError = null;
      void callbacks.onCreatePrivateRoom();
    },
    'Create a private Blitz Heat room with a shareable link',
  );
  createBtn.setAttribute('data-role', 'heat-create-btn');

  const publicCountdownVal = el('span', {
    class: 'heat-pub-timer',
    text: '0:00',
    attrs: { 'data-role': 'heat-public-countdown' },
  });

  const joinPublicBtn = button(
    'Join heat',
    'btn primary small',
    () => {
      localValidationError = null;
      void callbacks.onJoinPublicHeat();
    },
    'Join the next synchronized public Blitz Heat',
  );
  joinPublicBtn.setAttribute('data-role', 'heat-join-public-btn');

  const entrySection = el('div', { class: 'heat-entry', attrs: { 'data-view': 'entry' } }, [
    el('section', { class: 'heat-card heat-card--public' }, [
      el('div', { class: 'heat-card__head' }, [
        el('div', {}, [
          el('h3', { text: 'Next Public Heat' }),
          el('div', { class: 'heat-card__sub', text: 'Synced 3-min Blitz every 4 min UTC · identical cards' }),
        ]),
        el('div', { class: 'heat-pub-badge' }, [
          el('span', { class: 'heat-pub-badge__lbl', text: 'Starts in' }),
          publicCountdownVal,
        ]),
      ]),
      el('div', { class: 'heat-card__actions' }, [joinPublicBtn]),
    ]),
    el('section', { class: 'heat-card' }, [
      el('div', { class: 'heat-card__head' }, [
        el('div', {}, [
          el('h3', { text: 'Private Friend Room' }),
          el('div', { class: 'heat-card__sub', text: 'Up to 8 drivers on one shard with a shareable link' }),
        ]),
        createBtn,
      ]),
      el('div', { class: 'heat-join-row' }, [codeInput, joinCodeBtn]),
    ]),
  ]);

  const errorBanner = el('div', {
    class: 'heat-error',
    attrs: { role: 'alert', 'data-role': 'heat-error' },
  });
  errorBanner.hidden = true;

  const dynamicSection = el('div', { class: 'heat-dynamic', attrs: { 'data-role': 'heat-dynamic' } });
  const dynamicKeyed = new KeyedView(dynamicSection);

  const closeBtn = el('button', {
    class: 'x',
    text: '✕',
    title: 'Close Blitz Heats (Esc)',
    attrs: { type: 'button', 'aria-label': 'Close Blitz Heats', 'data-role': 'heat-close' },
    onClick: () => callbacks.onClose(),
  });

  const dialog = el(
    'div',
    {
      class: 'card heat-modal',
      attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Blitz Heats' },
    },
    [
      el('div', { class: 'heat-modal__head' }, [
        el('div', { class: 'heat-modal__titles' }, [
          el('h2', { text: 'Blitz Heats' }),
          el('div', { class: 'heat-modal__sub', text: 'Synchronized 3-minute head-to-head shifts' }),
        ]),
        closeBtn,
      ]),
      errorBanner,
      entrySection,
      dynamicSection,
    ],
  );

  overlay.replaceChildren(dialog);

  function renderError(): void {
    const msg = latestState.error || localValidationError;
    if (msg) {
      errorBanner.hidden = false;
      setText(errorBanner, msg);
    } else {
      errorBanner.hidden = true;
      setText(errorBanner, '');
    }
  }

  function handleCopyLink(roomCode: string): void {
    const shareUrl = buildHeatShareUrl(roomCode, latestState.shareOrigin);
    if (callbacks.onCopyLink) {
      void callbacks.onCopyLink(shareUrl);
    } else if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(shareUrl).catch(() => {});
    }
    copiedCode = roomCode;
    if (copiedResetTimer) clearTimeout(copiedResetTimer);
    copiedResetTimer = setTimeout(() => {
      copiedCode = null;
      dynamicKeyed.invalidate();
      renderDynamic(latestState);
    }, 1800);
    dynamicKeyed.invalidate();
    renderDynamic(latestState);
  }

  function renderDynamic(state: HeatLobbyState): void {
    const room = state.room;
    if (!room) {
      dynamicSection.hidden = true;
      return;
    }
    dynamicSection.hidden = false;

    const myId = state.myPublicId;
    const isHost = Boolean(myId && room.hostPublicId === myId);
    const countdownSec = room.phase === 'countdown' ? Math.max(0, Math.ceil(room.startsAt - state.worldT)) : 0;
    const liveLeftSec = room.phase === 'live' ? Math.max(0, Math.ceil(room.endsAt - state.worldT)) : 0;
    const isCopied = copiedCode === room.roomCode;
    const playersSig = room.players
      .map((p) => `${p.publicId}:${p.name}:${Math.round(p.pts)}:${p.deliveries}:${p.rank}:${p.finished ? 1 : 0}`)
      .join(',');
    const key = `${room.roomCode}|${room.phase}|${room.isPublic ? 1 : 0}|${room.hostPublicId ?? ''}|${myId ?? ''}|${countdownSec}|${liveLeftSec}|${isCopied ? 1 : 0}|${state.busy ? 1 : 0}|${playersSig}`;

    dynamicKeyed.render(key, () => {
      const shareUrl = buildHeatShareUrl(room.roomCode, state.shareOrigin);
      const copyBtn = button(
        isCopied ? 'Copied' : 'Copy link',
        isCopied ? 'btn small on' : 'btn small',
        () => handleCopyLink(room.roomCode),
        `Copy share link (${shareUrl})`,
      );
      copyBtn.setAttribute('data-role', 'heat-copy-link');

      const roomBar = el('div', { class: 'heat-room-bar' }, [
        el('div', { class: 'heat-room-bar__id' }, [
          el('span', { class: 'heat-room-code', text: room.roomCode, attrs: { 'data-role': 'heat-room-code' } }),
          el('span', {
            class: 'heat-pill',
            text: room.isPublic ? 'Public heat' : 'Private room',
          }),
          el('span', { class: 'heat-pill heat-pill--muted', text: `${room.players.length} / ${room.maxPlayers}` }),
        ]),
        copyBtn,
      ]);

      const shareLine = el('div', { class: 'heat-share-line' }, [
        el('span', { class: 'heat-share-line__lbl', text: 'Invite link:' }),
        el('code', { class: 'heat-share-line__url', text: shareUrl, attrs: { 'data-role': 'heat-share-url' } }),
      ]);

      // ---- Podium Summary ----
      if (room.phase === 'podium') {
        const pod = heatPodiumView(room, myId);
        const topCards = pod.top3.map((r) =>
          el(
            'div',
            {
              class: `heat-podium-slot heat-podium-slot--p${r.rank}${r.isMe ? ' me' : ''}`,
              attrs: { 'data-rank': String(r.rank) },
            },
            [
              el('span', { class: 'heat-podium-slot__pos', text: r.posLabel }),
              el('span', { class: 'heat-podium-slot__name', text: r.isMe ? `${r.name} (You)` : r.name }),
              el('strong', { class: 'heat-podium-slot__pts', text: `${r.pts} pts` }),
              el('span', { class: 'heat-podium-slot__del', text: `${r.deliveries} deliv.` }),
            ],
          ),
        );

        const restList = pod.rest.length
          ? el(
              'ol',
              { class: 'heat-roster heat-roster--podium' },
              pod.rest.map((r) =>
                el('li', { class: `heat-roster-row${r.isMe ? ' me' : ''}` }, [
                  el('span', { class: 'heat-pos-chip', text: r.posLabel }),
                  el('span', { class: 'heat-roster-row__name', text: r.isMe ? `${r.name} (You)` : r.name }),
                  el('span', { class: 'heat-roster-row__pts', text: `${r.pts} pts · ${r.deliveries} del` }),
                ]),
              ),
            )
          : null;

        const mySummary = pod.myRow
          ? el('div', { class: 'heat-podium-mine', attrs: { 'data-role': 'heat-podium-mine' } }, [
              `You finished `,
              el('b', { text: pod.myRow.posLabel }),
              ` of ${pod.totalPlayers} · ${pod.myRow.pts} pts`,
            ])
          : null;

        const actions = el('div', { class: 'heat-footer' }, [
          button('Join next heat', 'btn primary small', () => void callbacks.onJoinPublicHeat()),
          button('Create room', 'btn small', () => void callbacks.onCreatePrivateRoom()),
          button('Leave', 'btn ghost small', () => callbacks.onLeaveRoom(room.roomCode)),
        ]);

        return [
          el('div', { class: 'heat-podium', attrs: { 'data-view': 'podium' } }, [
            roomBar,
            el('div', { class: 'heat-podium__banner', text: pod.winnerName ? `Podium · ${pod.winnerName} wins` : 'Heat finished' }),
            el('div', { class: 'heat-podium__grid' }, topCards),
            mySummary,
            restList,
            actions,
          ]),
        ];
      }

      // ---- Lobby / Countdown / Live ----
      const statusBanner =
        room.phase === 'countdown'
          ? el('div', { class: 'heat-status heat-status--countdown', attrs: { 'data-role': 'heat-countdown' } }, [
              el('strong', { text: countdownSec <= 3 && countdownSec > 0 ? String(countdownSec) : formatHeatClock(countdownSec) }),
              el('span', { text: countdownSec <= 3 ? 'Get ready — synced Blitz start!' : 'Synced countdown to live start' }),
            ])
          : room.phase === 'live'
            ? el('div', { class: 'heat-status heat-status--live', attrs: { 'data-role': 'heat-live-banner' } }, [
                el('strong', { text: `LIVE · ${formatHeatClock(liveLeftSec)}` }),
                el('span', { text: 'Race is underway on the floor' }),
              ])
            : null;

      const rows = heatTickerRows(room, myId, room.maxPlayers);
      const roster = el(
        'ul',
        { class: 'heat-roster', attrs: { 'data-role': 'heat-roster' } },
        rows.map((r) => {
          const rowIsHost = room.hostPublicId === r.publicId;
          return el('li', { class: `heat-roster-row${r.isMe ? ' me' : ''}` }, [
            el('span', { class: 'heat-pos-chip', text: room.phase === 'live' ? r.posLabel : `#${r.rank}` }),
            el('span', { class: 'heat-roster-row__name', text: r.isMe ? `${r.name} (You)` : r.name }),
            rowIsHost ? el('span', { class: 'heat-host-tag', text: 'Host' }) : null,
            room.phase === 'live'
              ? el('span', { class: 'heat-roster-row__pts', text: `${r.pts} pts` })
              : null,
          ]);
        }),
      );

      const footerChildren: Array<HTMLElement | null> = [];
      if (room.phase === 'lobby') {
        if (isHost) {
          const startBtn = button(
            'Start heat',
            'btn primary small',
            () => callbacks.onStartHeat(room.roomCode),
            'Start 5-second synced countdown for all players in this room',
          );
          startBtn.setAttribute('data-role', 'heat-start-btn');
          startBtn.disabled = Boolean(state.busy) || room.players.length === 0;
          footerChildren.push(startBtn);
        } else {
          footerChildren.push(
            el('span', { class: 'heat-wait-note', text: 'Waiting for host to start…' }),
          );
        }
      } else if (room.phase === 'live') {
        footerChildren.push(button('Back to floor', 'btn primary small', () => callbacks.onClose()));
      }

      const leaveBtn = button(
        'Leave',
        'btn ghost small',
        () => callbacks.onLeaveRoom(room.roomCode),
        'Leave this Blitz Heat room',
      );
      leaveBtn.setAttribute('data-role', 'heat-leave-btn');
      footerChildren.push(leaveBtn);

      return [
        el('div', { class: 'heat-room-view', attrs: { 'data-view': room.phase } }, [
          roomBar,
          shareLine,
          statusBanner,
          roster,
          el('div', { class: 'heat-footer' }, footerChildren),
        ]),
      ];
    });
  }

  return {
    update(state: HeatLobbyState) {
      latestState = state;
      const wasHidden = overlay.hidden;
      overlay.hidden = !state.open;
      if (!state.open) {
        if (!wasHidden) focusTrap.deactivate();
        return;
      }
      if (wasHidden) {
        focusTrap.activate(closeBtn);
      }

      renderError();

      const inRoom = Boolean(state.room);
      entrySection.hidden = inRoom;
      if (!inRoom) {
        const cd = nextPublicHeatCountdown(state.nowMs ?? Date.now());
        setText(publicCountdownVal, cd.label);
        joinPublicBtn.disabled = Boolean(state.busy);
        createBtn.disabled = Boolean(state.busy);
        joinCodeBtn.disabled = Boolean(state.busy);
      }
      renderDynamic(state);
    },
    destroy() {
      if (copiedResetTimer) clearTimeout(copiedResetTimer);
      focusTrap.deactivate();
      overlay.removeEventListener('click', onBackdropClick);
    },
  };
}

export interface HeatTickerController {
  update(room: HeatRoomState | null, myPublicId: string | null, worldT: number): void;
  destroy(): void;
}

export interface HeatTickerOptions {
  onOpenModal?: () => void;
}

/**
 * Floating live in-run Mario-Kart P1–P8 position ticker & synced 3-2-1 countdown badge.
 * Uses `KeyedView` so 10 Hz updates only mutate the DOM when rank, score, or clock second changes.
 */
export function mountHeatTicker(
  container: HTMLElement,
  opts: HeatTickerOptions = {},
): HeatTickerController {
  const keyed = new KeyedView(container);

  return {
    update(room, myPublicId, worldT) {
      if (!room || room.phase === 'lobby') {
        container.hidden = true;
        return;
      }
      container.hidden = false;

      if (room.phase === 'countdown') {
        const sec = Math.max(0, Math.ceil(room.startsAt - worldT));
        const key = `cd|${room.roomCode}|${sec}|${room.players.length}`;
        keyed.render(key, () => [
          el('div', { class: 'heat-ticker heat-ticker--countdown', attrs: { 'data-phase': 'countdown' } }, [
            el('span', { class: 'heat-ticker__code', text: `Heat ${room.roomCode}` }),
            el('strong', {
              class: `heat-ticker__cd${sec <= 3 ? ' final' : ''}`,
              text: sec <= 3 && sec > 0 ? String(sec) : formatHeatClock(sec),
              attrs: { 'data-role': 'heat-ticker-countdown' },
            }),
            el('span', { class: 'heat-ticker__meta', text: `${room.players.length} drivers` }),
          ]),
        ]);
        return;
      }

      const rows = heatTickerRows(room, myPublicId, HEAT_TICKER_MAX_ROWS);

      if (room.phase === 'podium') {
        const winner = rows[0] ?? null;
        const me = rows.find((r) => r.isMe) ?? null;
        const key = `pod|${room.roomCode}|${winner?.publicId ?? ''}:${winner?.pts ?? 0}|${me?.rank ?? ''}`;
        keyed.render(key, () => [
          el(
            'div',
            {
              class: 'heat-ticker heat-ticker--podium',
              attrs: { 'data-phase': 'podium' },
              onClick: opts.onOpenModal ? () => opts.onOpenModal?.() : undefined,
            },
            [
              el('span', { class: 'heat-ticker__code', text: `Heat ${room.roomCode} Final` }),
              el('strong', {
                text: winner ? `P1 ${winner.name} · ${winner.pts} pts` : 'Finished',
              }),
              me ? el('span', { class: 'heat-ticker__meta', text: `You: ${me.posLabel}` }) : null,
            ],
          ),
        ]);
        return;
      }

      // Live P1–P8 position ticker
      const leftSec = Math.max(0, Math.ceil(room.endsAt - worldT));
      const sig = `live|${room.roomCode}|${leftSec}|${myPublicId ?? ''}|${rows
        .map((r) => `${r.rank}:${r.publicId}:${r.pts}`)
        .join(',')}`;

      keyed.render(sig, () => [
        el('div', { class: 'heat-ticker heat-ticker--live', attrs: { 'data-phase': 'live' } }, [
          el('div', { class: 'heat-ticker__head' }, [
            el('span', { class: 'heat-ticker__code', text: `Heat ${room.roomCode}` }),
            el('span', {
              class: `heat-ticker__clock${leftSec <= 30 ? ' urgent' : ''}`,
              text: formatHeatClock(leftSec),
              attrs: { 'data-role': 'heat-ticker-clock' },
            }),
          ]),
          el(
            'ol',
            { class: 'heat-ticker__list', attrs: { 'data-role': 'heat-ticker-list' } },
            rows.map((r) =>
              el(
                'li',
                {
                  class: `heat-ticker__row${r.isMe ? ' me' : ''}${r.rank <= 3 ? ` top${r.rank}` : ''}`,
                  attrs: { 'data-pos': r.posLabel },
                },
                [
                  el('span', { class: 'heat-ticker__pos', text: r.posLabel }),
                  el('span', { class: 'heat-ticker__name', text: r.name }),
                  el('span', { class: 'heat-ticker__pts', text: `${r.pts}` }),
                ],
              ),
            ),
          ),
        ]),
      ]);
    },
    destroy() {
      container.replaceChildren();
    },
  };
}
