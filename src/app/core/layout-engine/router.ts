import { Point } from '../../shared/models/track';
import {
  CONNECT_TOLERANCE,
  CURVE_ANGLE,
  CURVE_RADIUS,
  degToRad,
  distance,
  headingDelta,
  normalizeHeading,
  portsConnect,
  WorldPort,
} from './geometry';
import { RoomField, SequenceStep, TrackState } from './state';

export type RouteProfile = 'direct' | 'curvy' | 'scenic' | 'wide';

export interface RouteOptions {
  profile?: RouteProfile;
  prefix?: string;
  waypoints?: Point[];
  minParts?: number;
  maxParts?: number;
  /** Target preferred length so routes fill the room instead of closing tiny shortcuts. */
  targetParts?: number;
  /** Reserve at least this many straights/curves in stock (not spent by this route). */
  reserveStraights?: number;
  reserveCurves?: number;
  beamWidth?: number;
  maxDepth?: number;
  deadline: number;
  random: () => number;
  roomField?: RoomField | null;
}

interface Pose {
  x: number;
  y: number;
  heading: number;
}

const STRAIGHT_LEN = 16;

export function headingSteps(fromDeg: number, toDeg: number): number {
  let delta = normalizeHeading(toDeg - fromDeg);
  if (delta > 180) {
    delta -= 360;
  }
  return Math.round(delta / CURVE_ANGLE);
}

export function turnPort(sign: 1 | -1): 'a' | 'b' {
  return sign > 0 ? 'a' : 'b';
}

function unitVec(headingDeg: number): Point {
  const rad = degToRad(headingDeg);
  return { x: Math.cos(rad), y: Math.sin(rad) };
}

/** Exact displacement of `count` curves turning by `sign * 22.5°` starting from `headingDeg`. */
export function curveArcDisplacement(headingDeg: number, count: number, sign: 1 | -1): Point {
  if (count <= 0) {
    return { x: 0, y: 0 };
  }
  const h1 = degToRad(headingDeg);
  const h2 = degToRad(headingDeg + sign * count * CURVE_ANGLE);
  return {
    x: sign * CURVE_RADIUS * (Math.sin(h2) - Math.sin(h1)),
    y: sign * CURVE_RADIUS * (Math.cos(h1) - Math.cos(h2)),
  };
}

function advancePose(pose: Pose, steps: SequenceStep[]): Pose {
  let x = pose.x;
  let y = pose.y;
  let heading = pose.heading;
  for (const step of steps) {
    if (step.partId === 'straight-16') {
      const u = unitVec(heading);
      x += u.x * STRAIGHT_LEN;
      y += u.y * STRAIGHT_LEN;
    } else if (step.partId === 'curve-22') {
      const sign: 1 | -1 = step.portId === 'b' ? -1 : 1;
      const d = curveArcDisplacement(heading, 1, sign);
      x += d.x;
      y += d.y;
      heading = normalizeHeading(heading + sign * CURVE_ANGLE);
    }
  }
  return { x, y, heading };
}

export function pushStraights(out: SequenceStep[], count: number): void {
  for (let i = 0; i < count; i += 1) {
    out.push({ partId: 'straight-16', portId: 'a' });
  }
}

export function pushCurves(out: SequenceStep[], count: number, sign: 1 | -1): void {
  const portId = turnPort(sign);
  for (let i = 0; i < count; i += 1) {
    out.push({ partId: 'curve-22', portId });
  }
}

function seqCost(seq: SequenceStep[]): { s: number; c: number } {
  let s = 0;
  let c = 0;
  for (const step of seq) {
    if (step.partId === 'straight-16') s += 1;
    else if (step.partId === 'curve-22') c += 1;
  }
  return { s, c };
}

function fitsBudget(seq: SequenceStep[], maxS: number, maxC: number, minParts: number, maxParts: number): boolean {
  if (seq.length < minParts || seq.length > maxParts) {
    return false;
  }
  const { s, c } = seqCost(seq);
  return s <= maxS && c <= maxC;
}

/**
 * Pure O(1) math solver: returns exact rigid sequences joining `from` to `to`
 * (arriving at `to.heading + 180°` within CONNECT_TOLERANCE) without touching collision yet.
 */
function analyticSequences(
  from: Pose,
  to: Pose,
  maxS: number,
  maxC: number,
  profile: RouteProfile,
): SequenceStep[][] {
  const targetH = normalizeHeading(to.heading + 180);
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const u0 = unitVec(from.heading);
  const along = dx * u0.x + dy * u0.y;
  const lateral = -dx * u0.y + dy * u0.x;
  const dH = headingSteps(from.heading, targetH); // -7..+8

  const results: SequenceStep[][] = [];

  // 1. Direct straight line (dH === 0)
  if (dH === 0 && Math.abs(lateral) <= CONNECT_TOLERANCE && along >= -CONNECT_TOLERANCE) {
    const n = Math.round(along / STRAIGHT_LEN);
    if (n >= 0 && n <= maxS && Math.abs(n * STRAIGHT_LEN - along) <= CONNECT_TOLERANCE) {
      // For curvy/wide profiles, try pure-curve wave replacement first when n >= 10 and curves >= 16!
      if (profile !== 'direct' && n >= 10 && maxC >= 16) {
        const rem = n - 10;
        const leftHalf = Math.floor(rem / 2);
        const rightHalf = rem - leftHalf;
        for (const sign of [1, -1] as const) {
          const wave: SequenceStep[] = [];
          pushStraights(wave, leftHalf);
          pushCurves(wave, 4, sign);
          pushCurves(wave, 4, sign === 1 ? -1 : 1);
          pushCurves(wave, 4, sign === 1 ? -1 : 1);
          pushCurves(wave, 4, sign);
          pushStraights(wave, rightHalf);
          results.push(wave);
        }
      }
      const seq: SequenceStep[] = [];
      pushStraights(seq, n);
      results.push(seq);
    }
  }

  // 2. Arbitrary-angle 2-segment L-bend: s1*S + k*C + s2*S (exact 2x2 linear system!)
  if (dH !== 0 && Math.abs(dH) !== 8) {
    const u1 = unitVec(targetH);
    const det = u0.x * u1.y - u0.y * u1.x;
    if (Math.abs(det) > 1e-4) {
      const shortSign: 1 | -1 = dH > 0 ? 1 : -1;
      const shortCount = Math.abs(dH);
      const turns: Array<{ count: number; sign: 1 | -1 }> = [
        { count: shortCount, sign: shortSign },
        { count: 16 - shortCount, sign: shortSign === 1 ? -1 : 1 },
      ];
      for (const turn of turns) {
        if (turn.count > maxC) {
          continue;
        }
        const arc = curveArcDisplacement(from.heading, turn.count, turn.sign);
        const rx = dx - arc.x;
        const ry = dy - arc.y;
        const s1f = (rx * u1.y - ry * u1.x) / (STRAIGHT_LEN * det);
        const s2f = (u0.x * ry - u0.y * rx) / (STRAIGHT_LEN * det);
        const s1 = Math.round(s1f);
        const s2 = Math.round(s2f);
        if (s1 >= 0 && s2 >= 0 && s1 + s2 <= maxS) {
          const ex = s1 * STRAIGHT_LEN * u0.x + arc.x + s2 * STRAIGHT_LEN * u1.x - dx;
          const ey = s1 * STRAIGHT_LEN * u0.y + arc.y + s2 * STRAIGHT_LEN * u1.y - dy;
          if (Math.hypot(ex, ey) <= CONNECT_TOLERANCE) {
            const seq: SequenceStep[] = [];
            pushStraights(seq, s1);
            pushCurves(seq, turn.count, turn.sign);
            pushStraights(seq, s2);
            results.push(seq);
          }
        }
      }
    }
  }

  // 3. 180-degree U-turn (|dH| === 8): s1*S + 4*turn + s2*S + 4*turn + s3*S
  if (Math.abs(dH) === 8 && maxC >= 8) {
    const preferredSigns: Array<1 | -1> = lateral >= 0 ? [1, -1] : [-1, 1];
    for (const sign of preferredSigns) {
      const signedLat = lateral * sign;
      const s2f = (signedLat - 2 * CURVE_RADIUS) / STRAIGHT_LEN;
      const s2 = Math.round(s2f);
      if (s2 >= 0 && Math.abs(s2 * STRAIGHT_LEN + 2 * CURVE_RADIUS - signedLat) <= CONNECT_TOLERANCE) {
        const diffF = along / STRAIGHT_LEN;
        const diff = Math.round(diffF);
        if (Math.abs(diff * STRAIGHT_LEN - along) <= CONNECT_TOLERANCE) {
          const baseS1 = Math.max(0, diff);
          const baseS3 = Math.max(0, -diff);
          const pads = profile === 'wide' ? [6, 4, 2, 0] : profile === 'direct' ? [0, 1, 2] : [2, 0, 4, 1];
          for (const pad of pads) {
            const s1 = baseS1 + pad;
            const s3 = baseS3 + pad;
            if (s1 + s2 + s3 <= maxS) {
              const seq: SequenceStep[] = [];
              pushStraights(seq, s1);
              pushCurves(seq, 4, sign);
              pushStraights(seq, s2);
              pushCurves(seq, 4, sign);
              pushStraights(seq, s3);
              results.push(seq);
            }
          }
        }
      }
    }
    // Tight/balloon 180° turnaround: k*other + m*S + (8+2k)*turn + m*S + k*other
    for (const k of [1, 2, 3]) {
      if (8 + 4 * k > maxC) {
        continue;
      }
      for (const sign of [1, -1] as const) {
        const other: 1 | -1 = sign === 1 ? -1 : 1;
        for (const m of [0, 1, 2]) {
          if (2 * m > maxS) {
            continue;
          }
          const testSeq: SequenceStep[] = [];
          pushCurves(testSeq, k, other);
          pushStraights(testSeq, m);
          pushCurves(testSeq, 8 + 2 * k, sign);
          pushStraights(testSeq, m);
          pushCurves(testSeq, k, other);
          const end = advancePose({ x: 0, y: 0, heading: 0 }, testSeq);
          if (Math.abs(end.y - lateral) <= CONNECT_TOLERANCE) {
            const remAlong = along - end.x;
            const diff = Math.round(remAlong / STRAIGHT_LEN);
            if (Math.abs(diff * STRAIGHT_LEN - remAlong) <= CONNECT_TOLERANCE) {
              const s1 = Math.max(0, diff);
              const s3 = Math.max(0, -diff);
              if (s1 + s3 + 2 * m <= maxS) {
                const seq: SequenceStep[] = [];
                pushStraights(seq, s1);
                seq.push(...testSeq);
                pushStraights(seq, s3);
                results.push(seq);
              }
            }
          }
        }
      }
    }
  }

  // 4. Parallel dogleg / S-bend jog (dH === 0, lateral !== 0): s1*S + k*turn + s2*S + k*other + s3*S
  if (dH === 0 && Math.abs(lateral) > CONNECT_TOLERANCE) {
    const sign: 1 | -1 = lateral > 0 ? 1 : -1;
    const other: 1 | -1 = sign === 1 ? -1 : 1;
    for (const k of [1, 2, 3, 4]) {
      if (2 * k > maxC) {
        continue;
      }
      const ang = degToRad(k * CURVE_ANGLE);
      const curveLat = 2 * CURVE_RADIUS * (1 - Math.cos(ang));
      const curveAlong = 2 * CURVE_RADIUS * Math.sin(ang);
      const stepLat = STRAIGHT_LEN * Math.sin(ang);
      const stepAlong = STRAIGHT_LEN * Math.cos(ang);
      const s2f = (Math.abs(lateral) - curveLat) / stepLat;
      const s2 = Math.round(s2f);
      if (s2 >= 0 && Math.abs(curveLat + s2 * stepLat - Math.abs(lateral)) <= CONNECT_TOLERANCE) {
        const remAlong = along - (curveAlong + s2 * stepAlong);
        const sTotal = Math.round(remAlong / STRAIGHT_LEN);
        if (sTotal >= 0 && sTotal + s2 <= maxS && Math.abs(sTotal * STRAIGHT_LEN - remAlong) <= CONNECT_TOLERANCE) {
          const splits =
            sTotal === 0
              ? [[0, 0]]
              : [
                  [Math.floor(sTotal / 2), Math.ceil(sTotal / 2)],
                  [0, sTotal],
                  [sTotal, 0],
                ];
          for (const [s1, s3] of splits) {
            const seq: SequenceStep[] = [];
            pushStraights(seq, s1);
            pushCurves(seq, k, sign);
            pushStraights(seq, s2);
            pushCurves(seq, k, other);
            pushStraights(seq, s3);
            results.push(seq);
          }
        }
      }
    }
  }

  // 5. Full loop-around (dH === 0 and behind start, e.g. closing crossover a->b or switch through->stem)
  if (dH === 0 && along <= CONNECT_TOLERANCE && maxC >= 16) {
    const span = Math.round(-along / STRAIGHT_LEN);
    const latOffset = Math.round(Math.abs(lateral) / STRAIGHT_LEN);
    if (
      Math.abs(-span * STRAIGHT_LEN - along) <= CONNECT_TOLERANCE &&
      Math.abs(latOffset * STRAIGHT_LEN - Math.abs(lateral)) <= CONNECT_TOLERANCE
    ) {
      const signs: Array<1 | -1> = lateral >= 0 ? [1, -1] : [-1, 1];
      const maxDepth = Math.min(16, Math.floor((maxS - span) / 2));
      const depths =
        profile === 'wide'
          ? [maxDepth, Math.max(4, Math.floor(maxDepth * 0.7)), 4, 2, 0]
          : profile === 'direct'
            ? [0, 1, 2, 4]
            : [Math.min(8, maxDepth), Math.min(5, maxDepth), 3, 1, 0];
      const uniqueDepths = [...new Set(depths.filter((d) => d >= 0 && d <= maxDepth))];
      for (const sign of signs) {
        const extraA = lateral * sign > 0 ? latOffset : 0;
        const extraB = lateral * sign < 0 ? latOffset : 0;
        for (const depth of uniqueDepths) {
          const side1 = depth + extraA;
          const side2 = depth + extraB;
          if (side1 + side2 + span > maxS) {
            continue;
          }
          const seq: SequenceStep[] = [];
          pushCurves(seq, 4, sign);
          pushStraights(seq, side1);
          pushCurves(seq, 4, sign);
          pushStraights(seq, span);
          pushCurves(seq, 4, sign);
          pushStraights(seq, side2);
          pushCurves(seq, 4, sign);
          results.push(seq);
        }
      }
    }
  }

  return results;
}

/**
 * Try exact analytic closures directly OR after a 1-bend prefix (navigates corners/obstacles in O(1) math).
 */
export function solveAnalytic(
  state: TrackState,
  from: WorldPort,
  to: WorldPort,
  options: RouteOptions,
): TrackState | null {
  const liveFrom = state.livePort(from);
  const liveTo = state.livePort(to);
  if (!liveFrom || !liveTo) {
    return null;
  }
  if (portsConnect(liveFrom, liveTo)) {
    return (options.minParts ?? 0) <= 0 ? state : null;
  }

  const maxS = Math.max(0, state.remaining('straight-16') - (options.reserveStraights ?? 0));
  const maxC = Math.max(0, state.remaining('curve-22') - (options.reserveCurves ?? 0));
  const minParts = options.minParts ?? 0;
  const maxParts = options.maxParts ?? 110;
  const profile = options.profile ?? 'scenic';
  const prefix = options.prefix ?? 'rt';

  const tryList = (seqs: SequenceStep[][]): TrackState | null => {
    for (const seq of seqs) {
      if (Date.now() >= options.deadline) {
        return null;
      }
      if (!fitsBudget(seq, maxS, maxC, minParts, maxParts)) {
        continue;
      }
      const placed = state.trySequence(liveFrom, seq, prefix, liveTo);
      if (placed && placed.closedTarget) {
        return placed.state;
      }
    }
    return null;
  };

  const direct = tryList(analyticSequences(liveFrom, liveTo, maxS, maxC, profile));
  if (direct) {
    return direct;
  }

  // 1-bend prefix + O(1) analytic solver (unlocks 22.5°/45°/90° Z-bends & obstacle detours)
  const turnChoices = profile === 'curvy' ? [2, -2, 1, -1, 4, -4, 3, -3] : [4, -4, 2, -2, 1, -1];
  const leadChoices = [0, 1, 2, 4, 6];
  const midChoices = [0, 1, 2, 4];
  let checked = 0;

  for (const lead of leadChoices) {
    if (lead > maxS || Date.now() >= options.deadline) {
      break;
    }
    for (const turn of turnChoices) {
      const k = Math.abs(turn);
      if (k > maxC) {
        continue;
      }
      const sign: 1 | -1 = turn > 0 ? 1 : -1;
      for (const mid of midChoices) {
        if (lead + mid > maxS) {
          continue;
        }
        checked += 1;
        if (checked > 130 || Date.now() >= options.deadline) {
          return null;
        }
        const pre: SequenceStep[] = [];
        pushStraights(pre, lead);
        pushCurves(pre, k, sign);
        pushStraights(pre, mid);
        const midPose = advancePose(liveFrom, pre);
        const tails = analyticSequences(midPose, liveTo, maxS - lead - mid, maxC - k, profile);
        for (const tail of tails) {
          const full = [...pre, ...tail];
          if (!fitsBudget(full, maxS, maxC, minParts, maxParts)) {
            continue;
          }
          const placed = state.trySequence(liveFrom, full, prefix, liveTo);
          if (placed && placed.closedTarget) {
            return placed.state;
          }
        }
      }
    }
  }

  return null;
}

interface MacroMove {
  steps: SequenceStep[];
  curveWeight: number;
}

function macroMovesFor(profile: RouteProfile, curvesLeft: number, straightsLeft: number, far: boolean): MacroMove[] {
  const moves: MacroMove[] = [];
  const add = (steps: SequenceStep[], curveWeight: number) => {
    const cost = seqCost(steps);
    if (cost.s <= straightsLeft && cost.c <= curvesLeft) {
      moves.push({ steps, curveWeight });
    }
  };

  if (profile === 'curvy') {
    add([{ partId: 'curve-22', portId: 'a' }, { partId: 'curve-22', portId: 'a' }], 3);
    add([{ partId: 'curve-22', portId: 'b' }, { partId: 'curve-22', portId: 'b' }], 3);
    add([{ partId: 'curve-22', portId: 'a' }, { partId: 'curve-22', portId: 'b' }], 4);
    add([{ partId: 'curve-22', portId: 'b' }, { partId: 'curve-22', portId: 'a' }], 4);
    add(Array.from({ length: 4 }, () => ({ partId: 'curve-22', portId: 'a' })), 4);
    add(Array.from({ length: 4 }, () => ({ partId: 'curve-22', portId: 'b' })), 4);
    if (far) {
      // Sweeping 4-curve S-wave (eats curves while advancing ~61 studs!)
      add(
        [
          { partId: 'curve-22', portId: 'a' },
          { partId: 'curve-22', portId: 'b' },
          { partId: 'curve-22', portId: 'b' },
          { partId: 'curve-22', portId: 'a' },
        ],
        6,
      );
      add(
        [
          { partId: 'curve-22', portId: 'b' },
          { partId: 'curve-22', portId: 'a' },
          { partId: 'curve-22', portId: 'a' },
          { partId: 'curve-22', portId: 'b' },
        ],
        6,
      );
      // Fast 45° diagonal stride
      add(
        [
          { partId: 'straight-16', portId: 'a' },
          { partId: 'straight-16', portId: 'a' },
          { partId: 'straight-16', portId: 'a' },
        ],
        0,
      );
    }
    add([{ partId: 'curve-22', portId: 'a' }], 2);
    add([{ partId: 'curve-22', portId: 'b' }], 2);
    add([{ partId: 'straight-16', portId: 'a' }], 0);
    add([{ partId: 'straight-16', portId: 'a' }, { partId: 'straight-16', portId: 'a' }], -0.5);
  } else {
    if (far) {
      add(
        [
          { partId: 'straight-16', portId: 'a' },
          { partId: 'straight-16', portId: 'a' },
          { partId: 'straight-16', portId: 'a' },
          { partId: 'straight-16', portId: 'a' },
        ],
        0.5,
      );
      add(
        [
          { partId: 'straight-16', portId: 'a' },
          { partId: 'straight-16', portId: 'a' },
          { partId: 'straight-16', portId: 'a' },
        ],
        0.5,
      );
    }
    add([{ partId: 'straight-16', portId: 'a' }, { partId: 'straight-16', portId: 'a' }], 0);
    add([{ partId: 'straight-16', portId: 'a' }], 0);
    add(Array.from({ length: 4 }, () => ({ partId: 'curve-22', portId: 'a' })), 2);
    add(Array.from({ length: 4 }, () => ({ partId: 'curve-22', portId: 'b' })), 2);
    add([{ partId: 'curve-22', portId: 'a' }, { partId: 'curve-22', portId: 'a' }], 1.5);
    add([{ partId: 'curve-22', portId: 'b' }, { partId: 'curve-22', portId: 'b' }], 1.5);
    add([{ partId: 'curve-22', portId: 'a' }, { partId: 'curve-22', portId: 'b' }], 2.5);
    add([{ partId: 'curve-22', portId: 'b' }, { partId: 'curve-22', portId: 'a' }], 2.5);
    add([{ partId: 'curve-22', portId: 'a' }], 1);
    add([{ partId: 'curve-22', portId: 'b' }], 1);
  }
  return moves;
}

interface BeamNode {
  state: TrackState;
  head: WorldPort;
  wpIndex: number;
  added: number;
  curvesAdded: number;
  score: number;
}

/**
 * Universal LEGO City track router:
 * Uses exact analytic closure when possible, or style-guided beam search through waypoints
 * snapping shut via the analytic solver whenever a frontier state aligns with `to`.
 */
export function routeBetween(
  state: TrackState,
  from: WorldPort,
  to: WorldPort,
  options: RouteOptions,
): TrackState | null {
  const liveFrom = state.livePort(from);
  const liveTo = state.livePort(to);
  if (!liveFrom || !liveTo) {
    return null;
  }
  if (portsConnect(liveFrom, liveTo)) {
    return (options.minParts ?? 0) <= 0 ? state : null;
  }

  const waypoints = options.waypoints ?? [];
  const profile = options.profile ?? 'scenic';
  const prefix = options.prefix ?? 'rt';
  const minParts = options.minParts ?? 0;
  const maxParts = options.maxParts ?? 110;
  const targetParts = options.targetParts ?? Math.max(minParts + 12, profile === 'wide' ? 42 : 28);
  const reserveS = options.reserveStraights ?? 0;
  const reserveC = options.reserveCurves ?? 0;

  if (waypoints.length === 0 && (profile === 'direct' || minParts <= 4)) {
    const direct = solveAnalytic(state, liveFrom, liveTo, options);
    if (direct) {
      return direct;
    }
  }

  const beamWidth = options.beamWidth ?? 26;
  const maxDepth = options.maxDepth ?? 20;

  let frontier: BeamNode[] = [
    {
      state,
      head: liveFrom,
      wpIndex: 0,
      added: 0,
      curvesAdded: 0,
      score: 0,
    },
  ];

  let bestClosed: { state: TrackState; score: number; added: number } | null = null;
  const seen = new Set<string>();

  for (let depth = 0; depth < maxDepth && frontier.length > 0 && Date.now() < options.deadline; depth += 1) {
    const nextFrontier: BeamNode[] = [];

    for (const node of frontier) {
      if (Date.now() >= options.deadline) {
        break;
      }
      const reachedWaypoints = node.wpIndex >= waypoints.length;

      // Attempt exact analytic closure once all waypoints are reached.
      if (reachedWaypoints && node.added >= Math.max(0, minParts - 28)) {
        const closed = solveAnalytic(node.state, node.head, liveTo, {
          ...options,
          minParts: Math.max(0, minParts - node.added),
          maxParts: Math.max(0, maxParts - node.added),
          deadline: Math.min(options.deadline, Date.now() + 22),
        });
        if (closed) {
          const totalAdded = closed.parts.length - state.parts.length;
          const curvesAdded =
            closed.parts.filter((p) => p.partId === 'curve-22').length -
            state.parts.filter((p) => p.partId === 'curve-22').length;
          const quality =
            totalAdded * (profile === 'wide' ? 3.2 : 1.6) +
            curvesAdded * (profile === 'curvy' ? 4.5 : 2.0) +
            options.random() * 2;
          if (!bestClosed || quality > bestClosed.score) {
            bestClosed = { state: closed, score: quality, added: totalAdded };
          }
          // Only early-exit if we've reached our desired room-spanning target length!
          if (profile === 'direct' || (bestClosed && bestClosed.added >= targetParts)) {
            return bestClosed.state;
          }
        }
      }

      const maxS = Math.max(0, node.state.remaining('straight-16') - reserveS);
      const maxC = Math.max(0, node.state.remaining('curve-22') - reserveC);
      if (maxS + maxC === 0 || node.added >= maxParts) {
        continue;
      }

      const activeGoal = node.wpIndex < waypoints.length ? waypoints[node.wpIndex] : liveTo;
      const far = distance(node.head, activeGoal) > 88;
      const moves = macroMovesFor(profile, maxC, maxS, far);

      for (const move of moves) {
        if (node.added + move.steps.length > maxParts) {
          continue;
        }
        const placed = node.state.trySequence(node.head, move.steps, prefix, liveTo);
        if (!placed) {
          continue;
        }
        if (placed.closedTarget) {
          const totalAdded = placed.state.parts.length - state.parts.length;
          if (totalAdded >= minParts && reachedWaypoints) {
            const curvesAdded =
              placed.state.parts.filter((p) => p.partId === 'curve-22').length -
              state.parts.filter((p) => p.partId === 'curve-22').length;
            const quality = totalAdded * 1.6 + curvesAdded * (profile === 'curvy' ? 4.5 : 2.0);
            if (!bestClosed || quality > bestClosed.score) {
              bestClosed = { state: placed.state, score: quality, added: totalAdded };
            }
          }
          continue;
        }

        const newHead = placed.head;
        let nextWp = node.wpIndex;
        while (nextWp < waypoints.length && distance(newHead, waypoints[nextWp]) < 56) {
          nextWp += 1;
        }
        const key = `${Math.round(newHead.x / 10)}:${Math.round(newHead.y / 10)}:${Math.round(newHead.heading / CURVE_ANGLE)}:${nextWp}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);

        const nextGoal = nextWp < waypoints.length ? waypoints[nextWp] : liveTo;
        const dist = distance(newHead, nextGoal);
        const bear = (Math.atan2(nextGoal.y - newHead.y, nextGoal.x - newHead.x) * 180) / Math.PI;
        const aim = headingDelta(newHead.heading, bear);
        const isOblique = Math.round(newHead.heading / CURVE_ANGLE) % 4 !== 0;
        const obliqueBonus = profile === 'curvy' && isOblique ? 14 : 0;
        const addedCurves = move.steps.filter((s) => s.partId === 'curve-22').length;

        const score =
          nextWp * 220 -
          dist * 1.2 -
          aim * 0.4 +
          move.curveWeight * (profile === 'curvy' ? 6 : 2.2) +
          obliqueBonus +
          options.random() * 5;

        nextFrontier.push({
          state: placed.state,
          head: newHead,
          wpIndex: nextWp,
          added: node.added + move.steps.length,
          curvesAdded: node.curvesAdded + addedCurves,
          score,
        });
      }
    }

    nextFrontier.sort((a, b) => b.score - a.score);
    frontier = nextFrontier.slice(0, beamWidth);
  }

  if (bestClosed) {
    return bestClosed.state;
  }

  // Fallback: direct analytic close ignoring waypoints so we still close cleanly if waypoints were blocked.
  return solveAnalytic(state, liveFrom, liveTo, { ...options, waypoints: [] });
}
