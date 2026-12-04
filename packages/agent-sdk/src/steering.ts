export interface SteeringTarget {
  x: number;
  y: number;
}

export interface SteeringControls {
  up: boolean;
  down: boolean;
  left: boolean;
  right: boolean;
  moveAngle?: number;
}

const HWY_Y_CENTERS = [
  3.0, 12.0, 21.0, 30.0, 39.0, 44.0, 53.0, 62.0, 71.0, 80.0, 89.0, 98.0,
];

const OPEN_AISLE_X_CENTERS = [
  2.5, 4.5, 6.5, 9.5, 10.5, 11.5, 14.5, 15.5, 16.5, 19.5, 20.5, 21.5, 24.5,
  25.5, 26.5, 29.5, 30.5, 31.5, 34.5, 35.5, 40.5, 45.5, 49.5, 50.5, 51.5, 55.5,
];

function normalizeAngle(rad: number): number {
  let a = rad;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function nearestHighwayY(y: number, targetY: number): number {
  let best = HWY_Y_CENTERS[0];
  let bestScore = Infinity;
  for (const hy of HWY_Y_CENTERS) {
    const score = Math.abs(y - hy) + Math.abs(targetY - hy) * 0.5;
    if (score < bestScore) {
      bestScore = score;
      best = hy;
    }
  }
  return best;
}

function nearestOpenAisleX(x: number): number {
  let best = OPEN_AISLE_X_CENTERS[0];
  let bestDist = Infinity;
  for (const ax of OPEN_AISLE_X_CENTERS) {
    const d = Math.abs(x - ax);
    if (d < bestDist) {
      bestDist = d;
      best = ax;
    }
  }
  return best;
}

/**
 * Client-side waypoint + heading controller for Freight Floor forklifts.
 * Routes along warehouse horizontal highways and open aisles using only wire coordinates.
 */
export function computeSteeringControls(params: {
  vx: number;
  vy: number;
  angle: number;
  speedNow: number;
  targetX: number;
  targetY: number;
  stuckTicks: number;
  /** Arrival radius in tiles where steering stops (default 1.25; use ~0.4 for chargers). */
  arrivalRadius?: number;
  /** Optional positions of other forklifts to sidestep around. */
  obstacles?: ReadonlyArray<{ x: number; y: number }>;
  /** Optional floor hazards (spills) to steer around. */
  hazards?: ReadonlyArray<{ x: number; y: number }>;
  /** True while the forklift is stunned (pauses stuckTicks accumulation). */
  stunned?: boolean;
}): {
  controls: SteeringControls;
  distance: number;
  nextStuckTicks: number;
  /** True only on clear, aligned straight legs where boost will not cause a contact crash. */
  clearAhead: boolean;
  /** True while running a stuck-escape maneuver. */
  inEscape: boolean;
} {
  const { vx, vy, angle, speedNow, targetX, targetY, stuckTicks, obstacles, hazards, stunned } = params;
  const arrivalRadius = params.arrivalRadius ?? 1.25;
  const tx = targetX + 0.5;
  const ty = targetY + 0.5;
  const distance = Math.hypot(tx - vx, ty - vy);

  if (distance <= arrivalRadius) {
    return {
      controls: { up: false, down: false, left: false, right: false },
      distance,
      nextStuckTicks: 0,
      clearAhead: false,
      inEscape: false,
    };
  }

  // Sim counts any vehicle contact above 1.65 tiles/min as a crash even without boost.
  // Cap forward throttle whenever another vehicle sits within 1.85 tiles so we creep safely (< 1.3).
  const hasCloseVehicle = (checkAngle?: number): boolean => {
    if (!obstacles || obstacles.length === 0) return false;
    const ux = checkAngle !== undefined ? Math.cos(checkAngle) : 0;
    const uy = checkAngle !== undefined ? Math.sin(checkAngle) : 0;
    for (const o of obstacles) {
      const rx = o.x - vx;
      const ry = o.y - vy;
      const d = Math.hypot(rx, ry);
      if (d > 1.85) continue;
      if (checkAngle === undefined) return true;
      const fwd = rx * ux + ry * uy;
      if (fwd > -0.35) return true;
    }
    return false;
  };

  if (stunned) {
    return {
      controls: { up: false, down: false, left: false, right: false },
      distance,
      nextStuckTicks: 0,
      clearAhead: false,
      inEscape: false,
    };
  }

  const nextStuckTicks = Math.abs(speedNow) < 0.05 ? stuckTicks + 1 : 0;

  if (nextStuckTicks >= 4 && nextStuckTicks <= 15) {
    // Phase 1 (ticks 4..9): reverse without `moveAngle` so the sim applies reverse throttle
    // (moveAngle clamps speed >= 0 and cannot back out of a charger or rack box-in).
    if (nextStuckTicks <= 9) {
      let nearestBlockerLat = 0;
      let nearestBlockerDist = Infinity;
      if (obstacles) {
        const hx = Math.cos(angle);
        const hy = Math.sin(angle);
        for (const o of obstacles) {
          const rx = o.x - vx;
          const ry = o.y - vy;
          const d = Math.hypot(rx, ry);
          if (d < 3.0 && d < nearestBlockerDist) {
            nearestBlockerDist = d;
            nearestBlockerLat = -rx * hy + ry * hx;
          }
        }
      }
      const steerLeft = nearestBlockerDist < Infinity ? nearestBlockerLat >= 0 : nextStuckTicks % 2 === 0;
      return {
        controls: {
          up: false,
          down: true,
          left: steerLeft,
          right: !steerLeft,
        },
        distance,
        nextStuckTicks,
        clearAhead: false,
        inEscape: true,
      };
    }

    // Phase 2 (ticks 10..15): pull laterally/away from nearest blocker toward the nearest open highway.
    const safeX = nearestOpenAisleX(vx);
    const safeY = nearestHighwayY(vy, vy);
    let escapeAngle = Math.atan2(safeY - vy, safeX - vx);
    if (obstacles && obstacles.length > 0) {
      let closestDist = Infinity;
      let blockerAngle = 0;
      for (const o of obstacles) {
        const d = Math.hypot(o.x - vx, o.y - vy);
        if (d < 2.6 && d < closestDist) {
          closestDist = d;
          blockerAngle = Math.atan2(o.y - vy, o.x - vx);
        }
      }
      if (closestDist < Infinity && Math.abs(normalizeAngle(escapeAngle - blockerAngle)) < 0.85) {
        const dodgeSign = normalizeAngle(escapeAngle - blockerAngle) >= 0 ? 1 : -1;
        escapeAngle = normalizeAngle(blockerAngle + dodgeSign * (Math.PI * 0.65));
      }
    }
    const escapeCloseCap = hasCloseVehicle(escapeAngle) && speedNow >= 1.3;
    const escDiff = normalizeAngle(escapeAngle - angle);
    return {
      controls: escapeCloseCap
        ? {
            up: false,
            down: speedNow > 1.5,
            left: escDiff < -0.11,
            right: escDiff > 0.11,
          }
        : {
            up: true,
            down: false,
            left: false,
            right: false,
            moveAngle: escapeAngle,
          },
      distance,
      nextStuckTicks: nextStuckTicks >= 15 ? 0 : nextStuckTicks,
      clearAhead: false,
      inEscape: true,
    };
  }

  let wx = tx;
  let wy = ty;
  const dxAbs = Math.abs(tx - vx);
  const dyAbs = Math.abs(ty - vy);

  if (tx >= 56 && vx >= 53.5 && dyAbs > 0.65) {
    wx = Math.abs(vx - 55.5) > 0.55 ? 55.5 : tx;
    wy = ty;
  } else if (dxAbs > 0.45) {
    const hwyY = nearestHighwayY(vy, ty);
    if (Math.abs(vy - hwyY) > 1.75) {
      // Outside the 4-tile highway band: align vertically along nearest open aisle to reach it
      wx = nearestOpenAisleX(vx);
      wy = hwyY;
    } else {
      // Inside the 4-tile highway band: cruise horizontally to the target aisle X (or East lane)
      wx = tx >= 56 && dyAbs > 0.65 ? 55.5 : tx;
      wy = hwyY;
    }
  }

  let desiredAngle = Math.atan2(wy - vy, wx - vx);

  // Smooth collision + hazard avoidance: if another forklift or floor spill sits directly ahead,
  // steer around it perpendicular to our heading (preferring the clearer side / highway center).
  const avoidList: Array<{ x: number; y: number; range: number; latMax: number }> = [];
  if (obstacles) {
    for (const o of obstacles) avoidList.push({ x: o.x, y: o.y, range: 2.8, latMax: 1.35 });
  }
  if (hazards) {
    for (const h of hazards) avoidList.push({ x: h.x + 0.5, y: h.y + 0.5, range: 2.4, latMax: 1.2 });
  }
  let dodged = false;
  let boostBlockedByProximity = false;
  if (avoidList.length > 0) {
    const ux = Math.cos(desiredAngle);
    const uy = Math.sin(desiredAngle);
    let closestAhead = Infinity;
    let closestLat = 0;
    for (const o of avoidList) {
      const rx = o.x - vx;
      const ry = o.y - vy;
      const d = Math.hypot(rx, ry);
      const fwd = rx * ux + ry * uy;
      const lat = -rx * uy + ry * ux;
      if (d < 2.2 || (fwd > -0.5 && fwd < 3.8 && Math.abs(lat) < 1.65)) {
        boostBlockedByProximity = true;
      }
      if (fwd > 0.1 && fwd < o.range && Math.abs(lat) < o.latMax) {
        if (fwd < closestAhead) {
          closestAhead = fwd;
          closestLat = lat;
        }
      }
    }
    if (closestAhead < Infinity) {
      dodged = true;
      // Prefer dodging toward the highway center when moving horizontally so we don't drift into a rack wall
      const nearestHwy = nearestHighwayY(vy, vy);
      let dodgeSign = closestLat >= 0 ? -1 : 1;
      if (Math.abs(uy) < 0.4 && Math.abs(vy - nearestHwy) > 0.7) {
        const wantNorth = vy > nearestHwy;
        dodgeSign = ux >= 0 ? (wantNorth ? -1 : 1) : (wantNorth ? 1 : -1);
      }
      const dodgeAngle = closestAhead < 1.5 ? Math.PI * 0.45 : Math.PI * 0.28;
      desiredAngle = normalizeAngle(desiredAngle + dodgeSign * dodgeAngle);
    }
  }

  const diff = normalizeAngle(desiredAngle - angle);

  const closeVehicleSpeedCap = hasCloseVehicle(desiredAngle) && speedNow >= 1.3;
  const left = diff < -0.11;
  const right = diff > 0.11;
  const up = !closeVehicleSpeedCap && (Math.abs(diff) < 1.15 || Math.abs(speedNow) < 0.15);
  const down =
    (closeVehicleSpeedCap && speedNow > 1.5) || (Math.abs(diff) >= 1.85 && speedNow > 0.5);

  const nearestHwy = nearestHighwayY(vy, vy);
  const nearestAisle = nearestOpenAisleX(vx);
  const onStraightHighway =
    Math.abs(Math.sin(desiredAngle)) < 0.25 && Math.abs(vy - nearestHwy) <= 1.25;
  const onStraightAisle =
    Math.abs(Math.cos(desiredAngle)) < 0.25 && Math.abs(vx - nearestAisle) <= 0.45;
  const clearAhead =
    !dodged &&
    !boostBlockedByProximity &&
    !closeVehicleSpeedCap &&
    nextStuckTicks === 0 &&
    distance > 4.0 &&
    Math.abs(diff) < 0.35 &&
    speedNow > 1.5 &&
    (onStraightHighway || onStraightAisle);

  return {
    controls: closeVehicleSpeedCap
      ? { up: false, down, left, right }
      : { up, down, left, right, moveAngle: desiredAngle },
    distance,
    nextStuckTicks,
    clearAhead,
    inEscape: false,
  };
}
