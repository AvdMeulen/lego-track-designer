import { FloorPlan } from '../../shared/models/floor-plan';
import { LayoutStyleId, PlacedPart, Point, TrackPart } from '../../shared/models/track';
import { seedInsideFloor } from '../floor-plan/space';
import {
  CURVE_ANGLE,
  distance,
  normalizeHeading,
  portsConnect,
  WorldPort,
  worldPorts,
} from './geometry';
import { pushCurves, pushStraights, routeBetween, solveAnalytic } from './router';
import {
  attachParking,
  growParkingSiding,
  sculptClosedLayout,
  SculptContext,
  spliceCrossing,
  spliceCrossover,
  spliceRouteSwitchPair,
  stretchUTurns,
  switchQueueFrom,
  waveStraightRuns,
} from './sculpt';
import { buildRoomField, roomCoverage, RoomField, SequenceStep, TrackState } from './state';
import { TopologyPlan } from './topology';

export interface ArchetypeContext {
  catalog: Record<string, TrackPart>;
  floorPlan: FloorPlan | null;
  roomField: RoomField | null;
  plan: TopologyPlan;
  random: () => number;
  deadline: number;
  seed: number;
  attempt: number;
}

function snapHeading(deg: number): number {
  return normalizeHeading(Math.round(deg / CURVE_ANGLE) * CURVE_ANGLE);
}

function pickAnchors(ctx: ArchetypeContext): Point[] {
  const anchors: Point[] = [];
  if (ctx.roomField) {
    const pool = [...ctx.roomField.spaciousAnchors];
    // Deterministic shuffle per attempt so different seeds/attempts try different spots.
    for (let i = pool.length - 1; i > 0; i -= 1) {
      const j = Math.floor(ctx.random() * (i + 1));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    for (const cell of pool.slice(0, 8)) {
      anchors.push({ x: cell.x, y: cell.y });
    }
    for (const zc of ctx.roomField.zoneCenters) {
      anchors.push(zc);
    }
    anchors.push(seedInsideFloor(ctx.roomField.plan, 24));
  } else {
    anchors.push({ x: 0, y: 0 });
  }
  return anchors;
}

function zoneWaypoints(ctx: ArchetypeContext, awayFrom?: Point): Point[] {
  if (!ctx.roomField || ctx.roomField.zoneCenters.length === 0) {
    return [];
  }
  const zones = [...ctx.roomField.zoneCenters];
  if (awayFrom) {
    zones.sort((a, b) => distance(b, awayFrom) - distance(a, awayFrom));
  }
  return zones;
}

/**
 * Order room zone centers into a non-self-intersecting cyclic tour around the room's centroid,
 * starting from the direction `head` is pointing! Guarantees loops visit every L-arm & bay cleanly.
 */
function cyclicZoneTour(ctx: ArchetypeContext, anchor: Point, head: WorldPort, maxCount = 3): Point[] {
  if (!ctx.roomField || ctx.roomField.zoneCenters.length === 0) {
    return [];
  }
  const zones = ctx.roomField.zoneCenters.filter((z) => distance(z, anchor) > 44);
  if (zones.length <= 1) {
    return zones;
  }
  const cx = ctx.roomField.zoneCenters.reduce((s, z) => s + z.x, 0) / ctx.roomField.zoneCenters.length;
  const cy = ctx.roomField.zoneCenters.reduce((s, z) => s + z.y, 0) / ctx.roomField.zoneCenters.length;
  const startAngle = Math.atan2(anchor.y - cy, anchor.x - cx);
  // Determine whether `head` goes clockwise or counter-clockwise around the centroid
  const rad = (head.heading * Math.PI) / 180;
  const cross = (anchor.x - cx) * Math.sin(rad) - (anchor.y - cy) * Math.cos(rad);
  const ccw = cross >= 0;

  const angleDelta = (z: Point): number => {
    const a = Math.atan2(z.y - cy, z.x - cx);
    let d = ccw ? a - startAngle : startAngle - a;
    while (d <= 0) d += Math.PI * 2;
    while (d > Math.PI * 2) d -= Math.PI * 2;
    return d;
  };

  return [...zones].sort((a, b) => angleDelta(a) - angleDelta(b)).slice(0, maxCount);
}

function makeSculptCtx(ctx: ArchetypeContext): SculptContext {
  return {
    random: ctx.random,
    deadline: ctx.deadline,
    roomField: ctx.roomField,
  };
}

function placeAnchorPart(
  inventory: Record<string, number>,
  partId: string,
  pos: Point,
  rotation: number,
  prefix: string,
  ctx: ArchetypeContext,
): { state: TrackState; part: PlacedPart; ports: WorldPort[] } | null {
  if ((inventory[partId] ?? 0) <= 0) {
    return null;
  }
  const state = new TrackState(inventory, ctx.catalog, ctx.floorPlan, ctx.attempt * 1000);
  const part: PlacedPart = {
    instanceId: state.nextId(prefix),
    partId,
    label: 1,
    x: pos.x,
    y: pos.y,
    rotation: snapHeading(rotation),
  };
  const ports = state.place(part);
  return ports ? { state, part, ports } : null;
}

function parkReserves(plan: TopologyPlan, inventory?: Record<string, number>): { s: number; c: number; sw: number } {
  const totalS = inventory?.['straight-16'] ?? 58;
  // Keep enough straights for real train-length parking sidings (7-8 straights per spot on large collections),
  // while never reserving more than ~55% of total straights when many parking spots are requested.
  const perSpotS = plan.parking > 0 ? Math.min(8, Math.max(4, Math.floor(totalS / (plan.parking * 3 + 2)))) : 4;
  return {
    s: Math.min(plan.parking * perSpotS, Math.floor(totalS * 0.55)),
    c: plan.parking,
    sw: plan.parking,
  };
}

/**
 * Shared post-processing after an archetype has created its signature core:
 * complete unplaced specials, sculpt into empty space / burn excess curves, then attach parking.
 */
function finishArchetype(
  state: TrackState,
  ctx: ArchetypeContext,
  options: { skipSpecials?: boolean; skipParking?: boolean; sculptRounds?: number } = {},
): TrackState {
  // Always give finishArchetype at least 280ms even if core routing ran close to its budget.
  const finishDeadline = Math.max(ctx.deadline, Date.now() + 280);
  const sCtx: SculptContext = {
    random: ctx.random,
    deadline: finishDeadline,
    roomField: ctx.roomField,
  };
  const totalS = state.remaining('straight-16') + state.parts.filter((p) => p.partId === 'straight-16').length;
  const res = parkReserves(ctx.plan, { 'straight-16': totalS });
  let cur = state;

  // Reserve extra straights/curves during pre-sculpt if unplaced crossover/route switches still need splicing.
  const needXo = !options.skipSpecials && cur.remaining('double-crossover') > 0;
  const needSwPair = !options.skipSpecials && switchQueueFrom(cur).length - res.sw >= 2;
  const preResS = res.s + (needXo ? 4 : 0) + (needSwPair ? 4 : 0);
  const preResC = res.c + (needXo ? 16 : 0) + (needSwPair ? 8 : 0);

  // Pass 1 (O(1) straight-preserving): Stretch U-turns into empty room wings BEFORE splicing specials,
  // creating longer straight runs so crossovers & route switches splice cleanly across the whole room!
  if (cur.nonSidingOpenPorts().length === 0 && Date.now() < finishDeadline - 140) {
    cur = stretchUTurns(cur, sCtx, preResS, 4);
    // If large wings left few straights relative to abundant curves, wave 1-2 long straight walls (10S -> 16C)
    // BEFORE route switches split those long runs, freeing +10..20 straights while making corridors scenic!
    if (cur.remaining('straight-16') - res.s < 18 && cur.remaining('curve-22') - res.c >= 32) {
      cur = waveStraightRuns(cur, sCtx, res.c + 12, 2);
    }
  }

  if (!options.skipSpecials && cur.nonSidingOpenPorts().length === 0) {
    if (cur.remaining('double-crossover') > 0 && Date.now() < finishDeadline - 100) {
      cur = spliceCrossover(cur, sCtx, res.s, res.c);
    }
    if (cur.remaining('crossing-90') > 0 && Date.now() < finishDeadline - 100) {
      cur = spliceCrossing(cur, sCtx, res.s, res.c);
    }
    if (switchQueueFrom(cur).length - res.sw >= 2) {
      for (let pairRound = 0; pairRound < 2 && switchQueueFrom(cur).length - res.sw >= 2; pairRound += 1) {
        const swCtx: SculptContext = { ...sCtx, deadline: Math.max(finishDeadline, Date.now() + 260) };
        // First pair prefers a true direction-reversing chord (~65% of the time, or always on reversing-branch),
        // second pair uses 'any' so remaining switches always fit cleanly!
        const mode = pairRound === 0 && ctx.random() < 0.65 ? 'reversing' : 'any';
        const next = spliceRouteSwitchPair(cur, swCtx, res.sw, res.s, res.c, mode);
        if (next.parts.length <= cur.parts.length) {
          break;
        }
        cur = next;
      }
    }
  }

  // Pass 2: Burn remaining straights & curves into waves, bays, lobes, and uncovered floor expansions,
  // reserving minimal track if any crossover/switch pair still needs retrying right after!
  const stillNeedXo = !options.skipSpecials && cur.remaining('double-crossover') > 0;
  const stillNeedSw = !options.skipSpecials && switchQueueFrom(cur).length - res.sw >= 2;
  const pass2ResS = res.s + (stillNeedXo ? 4 : 0) + (stillNeedSw ? 2 : 0);
  const pass2ResC = res.c + (stillNeedXo ? 16 : 0) + (stillNeedSw ? 8 : 0);
  if (cur.nonSidingOpenPorts().length === 0 && Date.now() < finishDeadline - 40) {
    cur = sculptClosedLayout(cur, sCtx, pass2ResS, pass2ResC, Math.max(10, options.sculptRounds ?? 12));
  }

  // Retry any still-unplaced crossover/switches after sculpting freed/rearranged straights.
  if (!options.skipSpecials && cur.nonSidingOpenPorts().length === 0) {
    if (cur.remaining('double-crossover') > 0 && Date.now() < finishDeadline) {
      cur = spliceCrossover(cur, { ...sCtx, deadline: Math.max(finishDeadline, Date.now() + 180) }, res.s, res.c);
    }
    let placedLateSw = false;
    for (let r = 0; r < 2 && switchQueueFrom(cur).length - res.sw >= 2; r += 1) {
      const next = spliceRouteSwitchPair(
        cur,
        { ...sCtx, deadline: Math.max(finishDeadline, Date.now() + 240) },
        res.sw,
        res.s,
        res.c,
        'any',
      );
      if (next.parts.length <= cur.parts.length) {
        break;
      }
      cur = next;
      placedLateSw = true;
    }
    if (placedLateSw && cur.remaining('curve-22') - res.c >= 16 && Date.now() < finishDeadline - 40) {
      cur = sculptClosedLayout(cur, sCtx, res.s, res.c, 4);
    }
  }

  // Always run parking attachment (it's O(runs) and fast!) so targetParkingSpots is met reliably.
  if (!options.skipParking && ctx.plan.parking > 0 && cur.nonSidingOpenPorts().length === 0) {
    const parkCtx: SculptContext = { ...sCtx, deadline: Math.max(finishDeadline, Date.now() + 120) };
    cur = attachParking(cur, ctx.plan.parking, parkCtx);
  }

  return cur;
}

// ---------------------------------------------------------------------------
// 1. DOUBLE-TRACK MAINLINE ('double-track')
//    True concentric parallel two-track railroad (16 studs apart) anchored on
//    the 7996 double crossover (or a switch-left + switch-right crossover).
// ---------------------------------------------------------------------------

export function buildDoubleTrack(
  inventory: Record<string, number>,
  ctx: ArchetypeContext,
): TrackState | null {
  const curves = inventory['curve-22'] ?? 0;
  if (curves < 28) {
    return null;
  }
  const hasXo = (inventory['double-crossover'] ?? 0) > 0;
  const res = parkReserves(ctx.plan, inventory);
  const anchors = pickAnchors(ctx);
  const angles = ctx.floorPlan ? [0, 90, 180, 270, 45, 315, 22.5] : [0, 22.5, 45];
  const shift = (ctx.seed + ctx.attempt) % angles.length;
  const orderedAngles = [...angles.slice(shift), ...angles.slice(0, shift)];

  // Pass 1: Fast O(1) exact concentric double-track across spacious anchors & angles (< 120ms total, no routing!).
  if (hasXo) {
    let bestConcentric: TrackState | null = null;
    let bestConcentricMetric = -Infinity;
    let bestConcentricAnchor: { state: TrackState; a: WorldPort; b: WorldPort; c: WorldPort; d: WorldPort } | null = null;
    const scanEnd = Math.min(ctx.deadline - 380, Date.now() + 140);
    const fastAngles = [0, 90, 180, 270, 45, 315];
    for (const anchor of anchors.slice(0, 10)) {
      if (Date.now() >= scanEnd) {
        break;
      }
      for (const rot of fastAngles) {
        if (Date.now() >= scanEnd) {
          break;
        }
        const seeded = placeAnchorPart(inventory, 'double-crossover', anchor, rot, 'xo', ctx);
        if (!seeded) {
          continue;
        }
        const a = seeded.ports.find((p) => p.id === 'a');
        const b = seeded.ports.find((p) => p.id === 'b');
        const c = seeded.ports.find((p) => p.id === 'c');
        const d = seeded.ports.find((p) => p.id === 'd');
        if (!a || !b || !c || !d) {
          continue;
        }
        const concentric = tryConcentricDoubleTrack(seeded.state, a, b, c, d, ctx, res, false);
        if (concentric) {
          const cov = ctx.roomField ? roomCoverage(concentric.parts, ctx.roomField, 68) : 0;
          const metric = cov * 450 + concentric.parts.length;
          if (metric > bestConcentricMetric) {
            bestConcentricMetric = metric;
            bestConcentric = concentric;
            bestConcentricAnchor = { state: seeded.state, a, b, c, d };
          }
          if (!ctx.roomField || cov >= 0.84) {
            break;
          }
        }
      }
      if (bestConcentric && (!ctx.roomField || bestConcentricMetric >= 0.84 * 450)) {
        break;
      }
    }
    if (bestConcentric) {
      // Optional scenic outer loop ONLY on the winning hub (1 single bounded call, never inside the scan loop!)
      if (bestConcentricAnchor && ctx.roomField && Date.now() < ctx.deadline - 320) {
        const scenic = tryConcentricDoubleTrack(
          bestConcentricAnchor.state,
          bestConcentricAnchor.a,
          bestConcentricAnchor.b,
          bestConcentricAnchor.c,
          bestConcentricAnchor.d,
          ctx,
          res,
          true,
        );
        if (scenic) {
          const cov = roomCoverage(scenic.parts, ctx.roomField, 68);
          if (cov * 450 + scenic.parts.length > bestConcentricMetric) {
            bestConcentric = scenic;
          }
        }
      }
      return finishArchetype(bestConcentric, ctx, { sculptRounds: 6 });
    }

    // Pass 2: Routed double-track fallback when no exact concentric double-track fits.
    for (const anchor of anchors.slice(0, 5)) {
      for (const rot of orderedAngles.slice(0, 4)) {
        if (Date.now() >= ctx.deadline - 300) {
          return null;
        }
        const seeded = placeAnchorPart(inventory, 'double-crossover', anchor, rot, 'xo', ctx);
        if (!seeded) {
          continue;
        }
        const a = seeded.ports.find((p) => p.id === 'a');
        const b = seeded.ports.find((p) => p.id === 'b');
        const c = seeded.ports.find((p) => p.id === 'c');
        const d = seeded.ports.find((p) => p.id === 'd');
        if (!a || !b || !c || !d) {
          continue;
        }

        // Route inner loop (a<->b) and outer loop (c<->d) through different room zones!
        const tour1 = cyclicZoneTour(ctx, anchor, a, 2);
        const loop1 = routeBetween(seeded.state, a, b, {
          profile: 'curvy',
          prefix: 'dt',
          waypoints: tour1.slice(0, 1),
          minParts: 20,
          targetParts: 36,
          maxParts: 54,
          reserveStraights: res.s + 6,
          reserveCurves: res.c + 16,
          beamWidth: 26,
          maxDepth: 16,
          deadline: Math.min(ctx.deadline - 220, Date.now() + 260),
          random: ctx.random,
          roomField: ctx.roomField,
        });
        if (!loop1) {
          continue;
        }
        const liveC = loop1.livePort(c);
        const liveD = loop1.livePort(d);
        if (!liveC || !liveD) {
          continue;
        }
        const tour2 = cyclicZoneTour(ctx, anchor, liveC, 2);
        const loop2 = routeBetween(loop1, liveC, liveD, {
          profile: 'wide',
          prefix: 'dt',
          waypoints: tour2.length > 0 ? tour2 : tour1.slice(1, 2),
          minParts: 20,
          targetParts: 46,
          maxParts: 66,
          reserveStraights: res.s,
          reserveCurves: res.c,
          beamWidth: 28,
          maxDepth: 18,
          deadline: Math.min(ctx.deadline - 160, Date.now() + 280),
          random: ctx.random,
          roomField: ctx.roomField,
        });
        if (loop2 && loop2.nonSidingOpenPorts().length === 0) {
          return finishArchetype(loop2, ctx, { sculptRounds: 5 });
        }
      }
    }
  }

  // Strategy B: No crossover -> pair of switches forming a parallel 2-track mainline!
  const swQueue = switchQueueFrom(new TrackState(inventory, ctx.catalog, ctx.floorPlan));
  if (swQueue.length - res.sw >= 2) {
    return buildSplitCorridors(inventory, ctx);
  }
  return null;
}

/**
 * Exact concentric LEGO City double-track:
 * Inner loop: a -> (4C + depth*S + 4C + span*S + 4C + depth*S + 4C) -> b (radius R40)
 * Outer loop: c -> (1S + 4C + (depth+2)*S + 4C + (span+2)*S + 4C + (depth+2)*S + 4C + 1S) -> d
 * (with optional S-wave / L-arm swing on the outer track!).
 * Note: Crossover a/b is at y=0, c/d is at y=+16 (length 48 = 3 straights).
 * So turning toward -Y puts a/b on the OUTER side and c/d on the INNER side;
 * turning toward +Y puts c/d on the OUTER side and a/b on the INNER side!
 */
function tryConcentricDoubleTrack(
  base: TrackState,
  a: WorldPort,
  b: WorldPort,
  c: WorldPort,
  d: WorldPort,
  ctx: ArchetypeContext,
  res: { s: number; c: number },
  allowScenicOuter = true,
): TrackState | null {
  const availS = Math.max(0, base.remaining('straight-16') - res.s);
  const availC = Math.max(0, base.remaining('curve-22') - res.c);
  if (availC < 32) {
    return null;
  }

  // Test both sides:
  // If curves turn +1 (toward +Y in crossover local space):
  //   c/d is at y=+16 (inner!), a/b is at y=0 (outer, 16 studs outside!)
  // If curves turn -1 (toward -Y in crossover local space):
  //   a/b is at y=0 (inner!), c/d is at y=+16 (outer, 16 studs outside!)
  const configs: Array<{ innerStart: WorldPort; innerEnd: WorldPort; outerStart: WorldPort; outerEnd: WorldPort; sign: 1 | -1 }> = [
    { innerStart: d, innerEnd: c, outerStart: b, outerEnd: a, sign: 1 },
    { innerStart: b, innerEnd: a, outerStart: d, outerEnd: c, sign: -1 },
  ];
  if (ctx.random() < 0.5) {
    configs.reverse();
  }

  // Fast greedy asymmetric probing for independent (wR, wL, depth) so each wing stretches wall-to-wall!
  const buildWingSeq = (wR: number, wL: number, d: number, sign: 1 | -1): SequenceStep[] => {
    const seq: SequenceStep[] = [];
    pushStraights(seq, wR);
    pushCurves(seq, 4, sign);
    pushStraights(seq, d);
    pushCurves(seq, 4, sign);
    pushStraights(seq, 3 + wR + wL);
    pushCurves(seq, 4, sign);
    pushStraights(seq, d);
    pushCurves(seq, 4, sign);
    pushStraights(seq, wL);
    return seq;
  };

  let bestState: TrackState | null = null;
  let bestMetric = -Infinity;

  for (const cfg of configs) {
    const maxDepth = Math.min(10, Math.floor((availS - 12) / 4));
    const sideSteps = [12, 9, 7, 5, 3, 2, 1, 0];
    const depthSteps = [maxDepth, Math.max(2, Math.floor(maxDepth * 0.65)), 4, 2, 1, 0].filter(
      (v, i, arr) => v >= 0 && arr.indexOf(v) === i,
    );

    const tryCombo = (wR: number, wL: number, depth: number): TrackState | null => {
      const innerS = 2 * (wR + wL) + 2 * depth + 3;
      const outerS = 2 * (wR + wL + 2) + 2 * (depth + 2) + 5;
      if (innerS + outerS > availS) {
        return null;
      }
      const placedInner = base.trySequence(cfg.innerStart, buildWingSeq(wR, wL, depth, cfg.sign), 'dt', cfg.innerEnd);
      if (!placedInner || !placedInner.closedTarget) {
        return null;
      }
      const liveOutStart = placedInner.state.livePort(cfg.outerStart);
      const liveOutEnd = placedInner.state.livePort(cfg.outerEnd);
      if (!liveOutStart || !liveOutEnd) {
        return null;
      }
      const placedOuter = placedInner.state.trySequence(
        liveOutStart,
        buildWingSeq(wR + 1, wL + 1, depth + 2, cfg.sign),
        'dt',
        liveOutEnd,
      );
      if (!placedOuter || !placedOuter.closedTarget || placedOuter.state.nonSidingOpenPorts().length !== 0) {
        return null;
      }
      return placedOuter.state;
    };

    // Quick feasibility check on smallest ring (0, 0, 0).
    if (!tryCombo(0, 0, 0)) {
      continue;
    }

    // Probe widest right wing, then left wing, then depth (and reverse order) in O(20) checks!
    let bestWR = 0;
    for (const wR of sideSteps) {
      if (tryCombo(wR, 0, 0)) {
        bestWR = wR;
        break;
      }
    }
    let bestWL = 0;
    for (const wL of sideSteps) {
      if (tryCombo(bestWR, wL, 0)) {
        bestWL = wL;
        break;
      }
    }
    let bestWL2 = 0;
    for (const wL of sideSteps) {
      if (tryCombo(0, wL, 0)) {
        bestWL2 = wL;
        break;
      }
    }
    let bestWR2 = 0;
    for (const wR of sideSteps) {
      if (tryCombo(wR, bestWL2, 0)) {
        bestWR2 = wR;
        break;
      }
    }

    const wingPairs: Array<[number, number]> = [
      [bestWR, bestWL],
      [bestWR2, bestWL2],
      [Math.floor(bestWR * 0.6), Math.floor(bestWL * 0.6)],
      [0, 0],
    ];
    for (const [wR, wL] of wingPairs) {
      for (const depth of depthSteps) {
        const placed = tryCombo(wR, wL, depth);
        if (!placed) {
          continue;
        }
        const cov = ctx.roomField ? roomCoverage(placed.parts, ctx.roomField, 68) : 0;
        const metric = cov * 300 + placed.parts.length;
        if (metric > bestMetric) {
          bestMetric = metric;
          bestState = placed;
        }
        break;
      }
    }

    // Also try scenic routed outer loop around the best inner ring so L-arms get visited!
    const bestInner = allowScenicOuter
      ? base.trySequence(cfg.innerStart, buildWingSeq(Math.min(bestWR, 4), Math.min(bestWL, 4), 2, cfg.sign), 'dt', cfg.innerEnd)
      : null;
    if (bestInner && bestInner.closedTarget) {
      const liveOutStart = bestInner.state.livePort(cfg.outerStart);
      const liveOutEnd = bestInner.state.livePort(cfg.outerEnd);
      const tourOut = liveOutStart ? cyclicZoneTour(ctx, { x: base.parts[0].x, y: base.parts[0].y }, liveOutStart, 2) : [];
      if (liveOutStart && liveOutEnd && tourOut.length >= 1 && ctx.random() < 0.72) {
        const scenicOuter = routeBetween(bestInner.state, liveOutStart, liveOutEnd, {
          profile: 'wide',
          prefix: 'dt',
          waypoints: tourOut,
          minParts: 24,
          targetParts: 56,
          maxParts: 80,
          reserveStraights: res.s,
          reserveCurves: res.c,
          beamWidth: 26,
          maxDepth: 17,
          deadline: Math.min(ctx.deadline - 200, Date.now() + 220),
          random: ctx.random,
          roomField: ctx.roomField,
        });
        if (scenicOuter && scenicOuter.nonSidingOpenPorts().length === 0) {
          const cov = ctx.roomField ? roomCoverage(scenicOuter.parts, ctx.roomField, 68) : 0;
          const metric = cov * 300 + scenicOuter.parts.length;
          if (metric > bestMetric) {
            bestMetric = metric;
            bestState = scenicOuter;
          }
        }
      }
    }
  }
  return bestState;
}

// ---------------------------------------------------------------------------
// 2. TWIN LOOPS / FIGURE-8 ('twin-loops')
//    Two distinct, large loops in opposite halves/arms of the room joined at
//    a central double-crossover, 90° crossing, or back-to-back switch hub.
// ---------------------------------------------------------------------------

function sideClearance(anchor: Point, angleDeg: number, dist: number, ctx: ArchetypeContext): number {
  if (!ctx.roomField) {
    return 120;
  }
  const rad = (angleDeg * Math.PI) / 180;
  const p = { x: anchor.x + Math.cos(rad) * dist, y: anchor.y + Math.sin(rad) * dist };
  // Check closest playable cell in RoomField — negative if outside room or inside obstacle!
  let best = Infinity;
  for (const cell of ctx.roomField.cells) {
    const d = distance(cell, p);
    if (d < best) {
      best = d;
      if (d <= 15) {
        return cell.clearance;
      }
    }
  }
  return -best;
}

export function buildTwinLoops(
  inventory: Record<string, number>,
  ctx: ArchetypeContext,
): TrackState | null {
  const curves = inventory['curve-22'] ?? 0;
  if (curves < 28) {
    return null;
  }
  const res = parkReserves(ctx.plan, inventory);
  const anchors = pickAnchors(ctx);
  const zones = zoneWaypoints(ctx);
  const angles = [0, 90, 45, 135, 22.5, 67.5];

  // Rank (anchor, rot) pairs where BOTH sides of the hub (+normal and -normal) have generous open floor,
  // preferring hubs near the room's central waist so the two wings bloom across the whole room!
  const midX = zones.length > 0 ? zones.reduce((s, z) => s + z.x, 0) / zones.length : 0;
  const midY = zones.length > 0 ? zones.reduce((s, z) => s + z.y, 0) / zones.length : 0;
  const poses: Array<{ anchor: Point; rot: number; score: number }> = [];
  for (const anchor of anchors.slice(0, 12)) {
    const centerDist = zones.length >= 2 ? Math.hypot(anchor.x - midX, anchor.y - midY) : 0;
    for (const rot of angles) {
      const cNeg = sideClearance(anchor, rot - 90, 64, ctx);
      const cPos = sideClearance(anchor, rot + 90, 64, ctx);
      const score = Math.min(cNeg, cPos) * 2 + (cNeg + cPos) * 0.4 - centerDist * 0.28 + ctx.random() * 18;
      poses.push({ anchor, rot, score });
    }
  }
  poses.sort((a, b) => b.score - a.score);

  const hubKinds: string[] = [];
  if ((inventory['crossing-90'] ?? 0) > 0) hubKinds.push('crossing-90');
  if ((inventory['double-crossover'] ?? 0) > 0) hubKinds.push('double-crossover');

  let bestButterfly: TrackState | null = null;
  let bestButterflyScore = -Infinity;
  let butterflyHits = 0;

  // Pass 1: Fast O(1) exact asymmetric butterfly across clearance-ranked poses (max 2 angles per anchor so
  // hubs on EVERY side of furniture/obstacles get evaluated cleanly within 220ms before any slow routing!).
  if ((inventory['double-crossover'] ?? 0) > 0) {
    const scanEnd = Math.min(ctx.deadline - 300, Date.now() + 220);
    const seenAnchors = new Map<Point, number>();
    const diversePoses: typeof poses = [];
    for (const p of poses) {
      const cnt = seenAnchors.get(p.anchor) ?? 0;
      if (cnt < 2) {
        seenAnchors.set(p.anchor, cnt + 1);
        diversePoses.push(p);
      }
    }
    for (const pose of diversePoses.slice(0, 20)) {
      if (Date.now() >= scanEnd) {
        break;
      }
      const seeded = placeAnchorPart(inventory, 'double-crossover', pose.anchor, pose.rot, 'tl', ctx);
      if (!seeded) {
        continue;
      }
      const a = seeded.ports.find((p) => p.id === 'a')!;
      const b = seeded.ports.find((p) => p.id === 'b')!;
      const c = seeded.ports.find((p) => p.id === 'c')!;
      const d = seeded.ports.find((p) => p.id === 'd')!;
      const butterfly = tryButterflyTwinLoops(seeded.state, a, b, c, d, ctx, res);
      if (butterfly) {
        const cov = ctx.roomField ? roomCoverage(butterfly.parts, ctx.roomField, 68) : 0;
        const metric = cov * 450 + butterfly.parts.length;
        if (metric > bestButterflyScore) {
          bestButterflyScore = metric;
          bestButterfly = butterfly;
        }
        butterflyHits += 1;
        if (!ctx.roomField || cov >= 0.84 || butterflyHits >= 8) {
          return finishArchetype(bestButterfly!, ctx, { sculptRounds: 12 });
        }
      }
    }
    if (bestButterfly) {
      return finishArchetype(bestButterfly, ctx, { sculptRounds: 12 });
    }
  }

  for (const hubId of hubKinds) {
    for (const pose of poses.slice(0, 14)) {
      if (Date.now() >= ctx.deadline - 260) {
        break;
      }
      const seeded = placeAnchorPart(inventory, hubId, pose.anchor, pose.rot, 'tl', ctx);
      if (!seeded) {
        continue;
      }
      if (hubId === 'double-crossover') {
        const a = seeded.ports.find((p) => p.id === 'a')!;
        const b = seeded.ports.find((p) => p.id === 'b')!;
        const c = seeded.ports.find((p) => p.id === 'c')!;
        const d = seeded.ports.find((p) => p.id === 'd')!;

        // Routed butterfly fallback (curves strictly away on opposite sides so Loop 1 never cages Loop 2)
        const rad = ((pose.rot + 90) * Math.PI) / 180;
        const nx = Math.cos(rad);
        const ny = Math.sin(rad);
        const negZones = zones.filter((z) => (z.x - pose.anchor.x) * nx + (z.y - pose.anchor.y) * ny < -10);
        const posZones = zones.filter((z) => (z.x - pose.anchor.x) * nx + (z.y - pose.anchor.y) * ny > 10);

        const kick1: SequenceStep[] = [];
        pushCurves(kick1, 2, 1); // From 'a' (180°), +1 turns toward -Y
        const k1 = seeded.state.trySequence(a, kick1, 'tl');
        const loop1 = routeBetween(k1 ? k1.state : seeded.state, k1 ? k1.head : a, b, {
          profile: 'curvy',
          prefix: 'tl',
          waypoints: negZones.slice(0, 2),
          minParts: 14,
          targetParts: 32,
          maxParts: 54,
          reserveStraights: res.s + 6,
          reserveCurves: res.c + 16,
          beamWidth: 24,
          maxDepth: 15,
          deadline: Math.min(ctx.deadline - 220, Date.now() + 200),
          random: ctx.random,
          roomField: ctx.roomField,
        });
        if (!loop1) {
          continue;
        }
        const liveC = loop1.livePort(c);
        const liveD = loop1.livePort(d);
        if (!liveC || !liveD) {
          continue;
        }
        const kick2: SequenceStep[] = [];
        pushCurves(kick2, 2, -1); // From 'c' (180°), -1 turns toward +Y
        const k2 = loop1.trySequence(liveC, kick2, 'tl');
        const loop2 = routeBetween(k2 ? k2.state : loop1, k2 ? k2.head : liveC, liveD, {
          profile: 'curvy',
          prefix: 'tl',
          waypoints: posZones.slice(0, 2),
          minParts: 14,
          targetParts: 36,
          maxParts: 58,
          reserveStraights: res.s,
          reserveCurves: res.c,
          beamWidth: 26,
          maxDepth: 16,
          deadline: Math.min(ctx.deadline - 160, Date.now() + 220),
          random: ctx.random,
          roomField: ctx.roomField,
        });
        if (loop2 && loop2.nonSidingOpenPorts().length === 0) {
          return finishArchetype(loop2, ctx, { sculptRounds: 6 });
        }
      } else {
        // 90° crossing figure-8
        const n = seeded.ports.find((p) => p.id === 'north')!;
        const s = seeded.ports.find((p) => p.id === 'south')!;
        const e = seeded.ports.find((p) => p.id === 'east')!;
        const w = seeded.ports.find((p) => p.id === 'west')!;
        const loop1 = routeBetween(seeded.state, n, e, {
          profile: 'curvy',
          prefix: 'tl',
          minParts: 14,
          targetParts: 32,
          maxParts: 52,
          reserveStraights: res.s + 6,
          reserveCurves: res.c + 16,
          beamWidth: 24,
          maxDepth: 15,
          deadline: Math.min(ctx.deadline - 220, Date.now() + 220),
          random: ctx.random,
          roomField: ctx.roomField,
        });
        if (!loop1) continue;
        const ls = loop1.livePort(s);
        const lw = loop1.livePort(w);
        if (!ls || !lw) continue;
        const loop2 = routeBetween(loop1, ls, lw, {
          profile: 'curvy',
          prefix: 'tl',
          minParts: 14,
          targetParts: 36,
          maxParts: 56,
          reserveStraights: res.s,
          reserveCurves: res.c,
          beamWidth: 26,
          maxDepth: 16,
          deadline: Math.min(ctx.deadline - 160, Date.now() + 220),
          random: ctx.random,
          roomField: ctx.roomField,
        });
        if (loop2 && loop2.nonSidingOpenPorts().length === 0) {
          return finishArchetype(loop2, ctx, { sculptRounds: 10 });
        }
      }
    }
  }

  if (bestButterfly) {
    return finishArchetype(bestButterfly, ctx, { sculptRounds: 12 });
  }
  return null;
}

/**
 * Fast greedy O(1) exact asymmetric wing on a double-crossover side (~25 checks, < 5ms!):
 * Independently probes max `wR`, `wL`, and `depth` so wings stretch wall-to-wall on BOTH sides!
 */
function bestExactWing(
  state: TrackState,
  start: WorldPort,
  end: WorldPort,
  sign: 1 | -1,
  maxStraights: number,
  ctx: ArchetypeContext,
): TrackState | null {
  const tryWing = (wR: number, wL: number, d: number): TrackState | null => {
    const needS = 2 * (wR + wL) + 2 * d + 3;
    if (needS > maxStraights) {
      return null;
    }
    const seq: SequenceStep[] = [];
    pushStraights(seq, wR);
    pushCurves(seq, 4, sign);
    pushStraights(seq, d);
    pushCurves(seq, 4, sign);
    pushStraights(seq, 3 + wR + wL);
    pushCurves(seq, 4, sign);
    pushStraights(seq, d);
    pushCurves(seq, 4, sign);
    pushStraights(seq, wL);
    const placed = state.trySequence(start, seq, 'tl', end);
    return placed && placed.closedTarget ? placed.state : null;
  };

  if (!tryWing(0, 0, 0)) {
    return null;
  }

  const sideVals = [18, 13, 9, 6, 4, 2, 1, 0];
  const depthVals = [8, 5, 3, 2, 1, 0];

  // Probe Order 1: max wR first, then max wL
  let r1 = 0;
  for (const wR of sideVals) {
    if (tryWing(wR, 0, 0)) {
      r1 = wR;
      break;
    }
  }
  let l1 = 0;
  for (const wL of sideVals) {
    if (tryWing(r1, wL, 0)) {
      l1 = wL;
      break;
    }
  }

  // Probe Order 2: max wL first, then max wR
  let l2 = 0;
  for (const wL of sideVals) {
    if (tryWing(0, wL, 0)) {
      l2 = wL;
      break;
    }
  }
  let r2 = 0;
  for (const wR of sideVals) {
    if (tryWing(wR, l2, 0)) {
      r2 = wR;
      break;
    }
  }

  const candidates: Array<[number, number]> = [
    [r1, l1],
    [r2, l2],
    [Math.floor(r1 * 0.6), Math.floor(l1 * 0.6)],
    [0, 0],
  ];

  let best: TrackState | null = null;
  let bestScore = -Infinity;
  for (const [wR, wL] of candidates) {
    for (const d of depthVals) {
      const placed = tryWing(wR, wL, d);
      if (!placed) {
        continue;
      }
      const cov = ctx.roomField ? roomCoverage(placed.parts, ctx.roomField, 68) : 0;
      const sc = cov * 350 + (placed.parts.length - state.parts.length) * 2;
      if (sc > bestScore) {
        bestScore = sc;
        best = placed;
      }
      break;
    }
  }
  return best;
}

/**
 * O(1) exact asymmetric butterfly / twin-wing loops on opposite sides of a double-crossover:
 * Wing 1 (a<->b) loops into -Y; Wing 2 (c<->d) loops into +Y, each stretching independently
 * to the left/right walls and L-arms in < 5ms!
 */
function tryButterflyTwinLoops(
  base: TrackState,
  a: WorldPort,
  b: WorldPort,
  c: WorldPort,
  d: WorldPort,
  ctx: ArchetypeContext,
  res: { s: number; c: number },
): TrackState | null {
  const availS = Math.max(0, base.remaining('straight-16') - res.s);
  const availC = Math.max(0, base.remaining('curve-22') - res.c);
  if (availC < 32) {
    return null;
  }

  // Reserve enough straights for Wing 2 (~40% of straight stock) while letting Wing 1 span wide!
  const budget1 = Math.max(10, Math.floor(availS * 0.6));
  const wing1 = bestExactWing(base, b, a, -1, budget1, ctx);
  if (!wing1) {
    return null;
  }
  const liveC = wing1.livePort(c);
  const liveD = wing1.livePort(d);
  if (!liveC || !liveD) {
    return null;
  }

  const remS = Math.max(0, wing1.remaining('straight-16') - res.s);
  return bestExactWing(wing1, liveD, liveC, 1, remS, ctx);
}

// ---------------------------------------------------------------------------
// 3. ORGANIC SERPENTINE ('serpentine')
//    Multi-axis curvy railroad with 22.5°/45° diagonals, S-bends, and flowing
//    curves that burns through curve-heavy collections with zero boxy walls.
// ---------------------------------------------------------------------------

/**
 * Generate a mathematically exact 0.000-error multi-axis organic ring with S-bends!
 * Every opposing pair of sides has identical straight count AND identical S-bend/wiggle count,
 * guaranteeing exact closure for ANY 4/6/8-sided polygon (octagons, oblique hexagons, wavy loops).
 */
function buildBalancedOrganicSequence(
  maxStraights: number,
  maxCurves: number,
  random: () => number,
  variant: number,
): SequenceStep[] | null {
  if (maxCurves < 16) {
    return null;
  }
  // Choose polygon symmetry:
  // 8-corner octagon (2 curves per corner = 45° diagonals!)
  // 8-corner asymmetric (3,1,3,1,3,1,3,1 = 67.5° / 22.5°!)
  // 6-corner organic hexagon (3,3,2,3,3,2 = 67.5° / 45°!)
  const shapes: number[][] = [
    [2, 2, 2, 2, 2, 2, 2, 2],
    [3, 1, 3, 1, 3, 1, 3, 1],
    [3, 2, 3, 3, 2, 3],
    [2, 3, 1, 2, 2, 3, 1, 2],
    [5, 3, 5, 3],
  ];
  const turns = shapes[((variant % shapes.length) + shapes.length) % shapes.length];
  const corners = turns.length;
  const half = corners / 2;

  // Allocate straights in opposing pairs (at least 1-3 per side so specials fit nicely).
  const sides = Array.from({ length: corners }, () => 0);
  let sLeft = Math.min(maxStraights, 28 + Math.floor(random() * 14));
  sLeft -= sLeft % 2;

  // Give at least one pair length 4-6 so double-crossover / switches can sit cleanly.
  const mainPair = Math.floor(random() * half);
  const mainLen = Math.min(6, Math.floor(sLeft / 2));
  if (mainLen >= 2) {
    sides[mainPair] += mainLen;
    sides[mainPair + half] += mainLen;
    sLeft -= mainLen * 2;
  }
  while (sLeft >= 2) {
    const p = Math.floor(random() * half);
    if (sides[p] < 7) {
      sides[p] += 1;
      sides[p + half] += 1;
      sLeft -= 2;
    } else {
      break;
    }
  }

  // Allocate extra curves as opposing S-bends (L+R) and waves (L+R+R+L) — exact 0.000 closure!
  const extraCurves = Math.min(maxCurves - 16, 24 + Math.floor(random() * 20));
  let pairsLeft = Math.floor(extraCurves / 2); // each unit = 2 curves
  const waves = Array.from({ length: corners }, () => 0);
  const sbends = Array.from({ length: corners }, () => 0);

  // Add full S-waves (4 curves per side = 8 curves per opposing pair)
  while (pairsLeft >= 4) {
    const p = Math.floor(random() * half);
    if (waves[p] < 2) {
      waves[p] += 1;
      waves[p + half] += 1;
      pairsLeft -= 4;
    } else {
      break;
    }
  }
  // Add gentle S-bends (2 curves per side = 4 curves per opposing pair)
  while (pairsLeft >= 2) {
    const p = Math.floor(random() * half);
    if (sbends[p] < 2) {
      sbends[p] += 1;
      sbends[p + half] += 1;
      pairsLeft -= 2;
    } else {
      break;
    }
  }

  const hand: 1 | -1 = random() < 0.5 ? 1 : -1;
  const other: 1 | -1 = hand === 1 ? -1 : 1;
  const seq: SequenceStep[] = [];
  for (let i = 0; i < corners; i += 1) {
    pushStraights(seq, sides[i]);
    for (let w = 0; w < waves[i]; w += 1) {
      pushCurves(seq, 1, hand);
      pushCurves(seq, 1, other);
      pushCurves(seq, 1, other);
      pushCurves(seq, 1, hand);
    }
    for (let sb = 0; sb < sbends[i]; sb += 1) {
      pushCurves(seq, 1, hand);
      pushCurves(seq, 1, other);
    }
    pushCurves(seq, turns[i], 1);
  }
  return seq;
}

export function buildSerpentine(
  inventory: Record<string, number>,
  ctx: ArchetypeContext,
): TrackState | null {
  const curves = inventory['curve-22'] ?? 0;
  const straights = inventory['straight-16'] ?? 0;
  if (curves < 16) {
    return null;
  }
  const res = parkReserves(ctx.plan, inventory);
  const specialReserveC =
    ctx.plan.crossovers * 16 + ctx.plan.crossings * 12 + ctx.plan.dualRoutes * 10 + res.c;
  const specialReserveS =
    ctx.plan.crossovers * 4 + ctx.plan.dualRoutes * 4 + res.s;
  const coreC = Math.max(16, curves - Math.min(specialReserveC, Math.max(0, curves - 20)));
  const coreS = Math.max(0, straights - Math.min(specialReserveS, Math.max(0, straights - 6)));

  const anchors = pickAnchors(ctx);
  const obliqueAngles = [22.5, 45, 67.5, 112.5, 135, 0, 90];
  const shift = (ctx.seed + ctx.attempt) % obliqueAngles.length;
  const orderedAngles = [...obliqueAngles.slice(shift), ...obliqueAngles.slice(0, shift)];

  // Strategy A: Route a curvy loop through the room's zones in cyclic polar order!
  if (ctx.roomField && ctx.roomField.zoneCenters.length >= 2 && curves >= 24) {
    for (const anchor of anchors.slice(0, 5)) {
      for (const rot of orderedAngles.slice(0, 3)) {
        if (Date.now() >= ctx.deadline - 300) {
          break;
        }
        const startId = coreS >= 4 ? 'straight-16' : 'curve-22';
        const seeded = placeAnchorPart(inventory, startId, anchor, rot, 'sp', ctx);
        if (!seeded || seeded.ports.length < 2) {
          continue;
        }
        const [tail, head] = seeded.ports;
        // Visit all distinct room zones in smooth cyclic order around the room & central obstacle!
        const wps = cyclicZoneTour(ctx, anchor, head, 3);
        const closed = routeBetween(seeded.state, head, tail, {
          profile: 'curvy',
          prefix: 'sp',
          waypoints: wps,
          minParts: Math.min(44, Math.max(20, Math.floor((coreC + coreS) * 0.45))),
          targetParts: Math.min(82, Math.max(40, Math.floor((coreC + coreS) * 0.72))),
          maxParts: Math.min(104, coreC + coreS),
          reserveStraights: Math.max(0, straights - coreS),
          reserveCurves: Math.max(0, curves - coreC),
          beamWidth: 32,
          maxDepth: 22,
          deadline: Math.min(ctx.deadline - 220, Date.now() + 340),
          random: ctx.random,
          roomField: ctx.roomField,
        });
        if (closed && closed.nonSidingOpenPorts().length === 0) {
          return finishArchetype(closed, ctx, { sculptRounds: 6 });
        }
      }
    }
  }

  // Strategy B: Exact balanced multi-axis organic ring (works both without a room and in spacious rooms!)
  for (let v = 0; v < 6 && Date.now() < ctx.deadline - 220; v += 1) {
    const scale = v < 3 ? 1 : v < 5 ? 0.65 : 0.4;
    const seq = buildBalancedOrganicSequence(
      Math.floor(coreS * scale),
      Math.max(16, Math.floor(coreC * scale)),
      ctx.random,
      ctx.seed + ctx.attempt + v,
    );
    if (!seq || seq.length < 16) {
      continue;
    }
    for (const anchor of anchors.slice(0, 5)) {
      for (const rot of orderedAngles.slice(0, 3)) {
        const first = seq[0];
        const seeded = placeAnchorPart(inventory, first.partId, anchor, rot, 'sp', ctx);
        if (!seeded || seeded.ports.length < 2) {
          continue;
        }
        const startPortId = first.portId ?? 'a';
        const tail = seeded.ports.find((p) => p.id === startPortId);
        const head = seeded.ports.find((p) => p.id !== startPortId);
        if (!tail || !head) {
          continue;
        }
        const placed = seeded.state.trySequence(head, seq.slice(1), 'sp', tail);
        if (placed && placed.closedTarget && placed.state.nonSidingOpenPorts().length === 0) {
          return finishArchetype(placed.state, ctx, { sculptRounds: 5 });
        }
      }
    }
  }

  // Fallback for tiny curve-only inventories (e.g., exactly 16 curves)
  if (curves >= 16) {
    for (const anchor of anchors.slice(0, 4)) {
      const seeded = placeAnchorPart(inventory, 'curve-22', anchor, 0, 'sp', ctx);
      if (!seeded) {
        continue;
      }
      const tail = seeded.ports.find((p) => p.id === 'a')!;
      const head = seeded.ports.find((p) => p.id === 'b')!;
      const seq: SequenceStep[] = [];
      pushCurves(seq, 15, 1);
      const placed = seeded.state.trySequence(head, seq, 'sp', tail);
      if (placed && placed.closedTarget) {
        return finishArchetype(placed.state, ctx, { sculptRounds: 4 });
      }
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// 4. SPLIT CORRIDORS ('split-corridors')
//    Two switches placed far apart in opposite areas of the room, splitting
//    the railroad into two genuinely independent full-scale corridors!
// ---------------------------------------------------------------------------

export function buildSplitCorridors(
  inventory: Record<string, number>,
  ctx: ArchetypeContext,
): TrackState | null {
  const res = parkReserves(ctx.plan, inventory);
  const swQueue = switchQueueFrom(new TrackState(inventory, ctx.catalog, ctx.floorPlan));
  if (swQueue.length - res.sw < 2 || (inventory['curve-22'] ?? 0) < 20) {
    return null;
  }

  const anchors = pickAnchors(ctx);
  const zones = zoneWaypoints(ctx);
  const angles = [0, 90, 45, 22.5, 180, 270, 315];
  const shift = (ctx.seed + ctx.attempt) % angles.length;
  const orderedAngles = [...angles.slice(shift), ...angles.slice(0, shift)];

  // Build Corridor A DIRECTLY from sw1.through (8..10 pieces on large stock so full trains fit comfortably!)
  // and attach sw2.through at its tip! Rank poses by forward clearance so Corridor A heads down open floor.
  const longCorridors = (inventory['straight-16'] ?? 0) >= 24;
  const corridorTemplates: SequenceStep[][] = longCorridors
    ? [
        (() => { const s: SequenceStep[] = []; pushStraights(s, 8); return s; })(),
        (() => { const s: SequenceStep[] = []; pushStraights(s, 10); return s; })(),
        (() => { const s: SequenceStep[] = []; pushStraights(s, 3); pushCurves(s, 2, 1); pushStraights(s, 4); return s; })(),
        (() => { const s: SequenceStep[] = []; pushStraights(s, 3); pushCurves(s, 2, -1); pushStraights(s, 4); return s; })(),
        (() => { const s: SequenceStep[] = []; pushStraights(s, 2); pushCurves(s, 1, 1); pushCurves(s, 1, -1); pushStraights(s, 5); return s; })(),
      ]
    : [
        (() => { const s: SequenceStep[] = []; pushStraights(s, 6); return s; })(),
        (() => { const s: SequenceStep[] = []; pushStraights(s, 4); return s; })(),
        (() => { const s: SequenceStep[] = []; pushStraights(s, 2); pushCurves(s, 2, 1); pushStraights(s, 2); return s; })(),
        (() => { const s: SequenceStep[] = []; pushStraights(s, 2); pushCurves(s, 2, -1); pushStraights(s, 2); return s; })(),
      ];
  const fallbackCorridor: SequenceStep[] = (() => {
    const s: SequenceStep[] = [];
    pushStraights(s, 6);
    return s;
  })();

  const poses: Array<{ anchor: Point; rot: number; score: number }> = [];
  for (const anchor of anchors.slice(0, 10)) {
    for (const rot of orderedAngles) {
      const fwd = sideClearance(anchor, rot, longCorridors ? 136 : 80, ctx);
      poses.push({ anchor, rot, score: fwd + ctx.random() * 20 });
    }
  }
  poses.sort((a, b) => b.score - a.score);

  for (const pose of poses.slice(0, 12)) {
    if (Date.now() >= ctx.deadline - 260) {
      return null;
    }
    const sw1Id = swQueue[0];
    const sw2Id = swQueue[1];
    const seeded = placeAnchorPart(inventory, sw1Id, pose.anchor, pose.rot, 'scsw', ctx);
    if (!seeded) {
      continue;
    }
    const stem1 = seeded.ports.find((p) => p.id === 'stem')!;
    const through1 = seeded.ports.find((p) => p.id === 'through')!;
    const diverge1 = seeded.ports.find((p) => p.id === 'diverge')!;

    const tmpl = corridorTemplates[(ctx.seed + ctx.attempt + Math.floor(ctx.random() * corridorTemplates.length)) % corridorTemplates.length];
    const corrA = seeded.state.trySequence(through1, tmpl, 'rte') ?? seeded.state.trySequence(through1, fallbackCorridor, 'rte');
    if (!corrA) {
      continue;
    }
    const sw2 = corrA.state.attach(sw2Id, 'through', corrA.head, 'scsw');
    if (!sw2) {
      continue;
    }
    const stem2 = sw2.free.find((p) => p.id === 'stem');
    const diverge2 = sw2.free.find((p) => p.id === 'diverge');
    if (!stem2 || !diverge2) {
      continue;
    }

    // Corridor B: diverge1 <-> diverge2 (wide/curvy independent train-length scenic route!)
    const ld1 = corrA.state.livePort(diverge1);
    if (!ld1) {
      continue;
    }
    const farZones = zones.filter(
      (z) => distance(z, pose.anchor) > 48 && distance(z, sw2.part) > 48,
    );
    const cB = routeBetween(corrA.state, ld1, diverge2, {
      profile: 'curvy',
      prefix: 'rte',
      waypoints: farZones.length > 0 ? [farZones[0]] : [],
      minParts: longCorridors ? 10 : 8,
      targetParts: longCorridors ? 28 : 24,
      maxParts: 48,
      reserveStraights: res.s + 4,
      reserveCurves: res.c + 16,
      beamWidth: 26,
      maxDepth: 16,
      deadline: Math.min(ctx.deadline - 180, Date.now() + 220),
      random: ctx.random,
      roomField: ctx.roomField,
    });
    if (!cB) {
      continue;
    }

    // Return Mainline: stem1 <-> stem2 (sweeping outer loop through remaining room zones!)
    const ls1 = cB.livePort(stem1);
    const ls2 = cB.livePort(stem2);
    if (!ls1 || !ls2) {
      continue;
    }
    const returnWps = farZones.length > 1 ? farZones.slice(1, 3) : cyclicZoneTour(ctx, pose.anchor, ls1, 2);
    const closed = routeBetween(cB, ls1, ls2, {
      profile: 'wide',
      prefix: 'sp',
      waypoints: returnWps,
      minParts: 16,
      targetParts: 44,
      maxParts: 68,
      reserveStraights: res.s,
      reserveCurves: res.c,
      beamWidth: 28,
      maxDepth: 18,
      deadline: Math.min(ctx.deadline - 140, Date.now() + 260),
      random: ctx.random,
      roomField: ctx.roomField,
    });
    if (closed && closed.nonSidingOpenPorts().length === 0) {
      return finishArchetype(closed, ctx, { sculptRounds: 6 });
    }
  }

  // Strategy B (Guaranteed Room-Spanning Split):
  // Build a wide scenic mainline sweeping through all room zones, then carve a long switch-to-switch
  // alternate corridor across the middle BEFORE adding crossover/parking!
  const sCtx = makeSculptCtx(ctx);
  for (const pose of poses.slice(0, 6)) {
    if (Date.now() >= ctx.deadline - 220) {
      break;
    }
    const seeded = placeAnchorPart(inventory, 'straight-16', pose.anchor, pose.rot, 'sp', ctx);
    if (!seeded || seeded.ports.length < 2) {
      continue;
    }
    const [tail, head] = seeded.ports;
    const wps = cyclicZoneTour(ctx, pose.anchor, head, 3);
    const ring = routeBetween(seeded.state, head, tail, {
      profile: 'wide',
      prefix: 'sp',
      waypoints: wps,
      minParts: 26,
      targetParts: 56,
      maxParts: 76,
      reserveStraights: res.s + 6,
      reserveCurves: res.c + 20,
      beamWidth: 28,
      maxDepth: 20,
      deadline: Math.min(ctx.deadline - 200, Date.now() + 240),
      random: ctx.random,
      roomField: ctx.roomField,
    });
    if (!ring || ring.nonSidingOpenPorts().length !== 0) {
      continue;
    }
    const withSplit = spliceRouteSwitchPair(ring, { ...sCtx, deadline: Math.max(ctx.deadline, Date.now() + 260) }, res.sw, res.s, res.c);
    if (withSplit.parts.length > ring.parts.length) {
      return finishArchetype(withSplit, ctx, { sculptRounds: 6 });
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// 5. REVERSING LOOP / DOGBONE ('reversing-branch')
//    Dramatic bulb/teardrop turning loops at opposite ends of a pinched waist
//    (or a genuine reversing balloon loop when plan.keerlussen > 0).
// ---------------------------------------------------------------------------

/**
 * Exact 0.000-error Dogbone / Barbell loop:
 * Two matching keyhole/bulb ends: (kR + m*S + (8+2k)L + m*S + kR) connected by
 * two parallel waist runs of length `waist` (eating 24–32 curves right in the bulbs!).
 */
function dogboneSequence(waist: number, k: 1 | 2, bulbStretch: number, hand: 1 | -1): SequenceStep[] {
  const other: 1 | -1 = hand === 1 ? -1 : 1;
  const seq: SequenceStep[] = [];
  for (let end = 0; end < 2; end += 1) {
    pushStraights(seq, waist);
    pushCurves(seq, k, other);
    pushStraights(seq, bulbStretch);
    pushCurves(seq, 8 + 2 * k, hand);
    pushStraights(seq, bulbStretch);
    pushCurves(seq, k, other);
  }
  return seq;
}

export function buildReversingBranch(
  inventory: Record<string, number>,
  ctx: ArchetypeContext,
): TrackState | null {
  const curves = inventory['curve-22'] ?? 0;
  const straights = inventory['straight-16'] ?? 0;
  if (curves < 24) {
    return null;
  }
  const res = parkReserves(ctx.plan, inventory);
  const anchors = pickAnchors(ctx);
  const angles = [0, 45, 90, 22.5, 135, 67.5];
  const shift = (ctx.seed + ctx.attempt * 2) % angles.length;
  const orderedAngles = [...angles.slice(shift), ...angles.slice(0, shift)];

  // Mode A: True reversing loop (keerlus) when topology plan calls for one (parking===0, odd spare switch)
  if (ctx.plan.keerlussen > 0 && ctx.plan.parking === 0) {
    const swQueue = switchQueueFrom(new TrackState(inventory, ctx.catalog, ctx.floorPlan));
    if (swQueue.length > 0) {
      for (const anchor of anchors.slice(0, 4)) {
        for (const rot of orderedAngles.slice(0, 3)) {
          const seeded = placeAnchorPart(inventory, swQueue[0], anchor, rot, 'kel', ctx);
          if (!seeded) {
            continue;
          }
          const through = seeded.ports.find((p) => p.id === 'through')!;
          const diverge = seeded.ports.find((p) => p.id === 'diverge')!;
          const stem = seeded.ports.find((p) => p.id === 'stem')!;
          // Balloon loop from diverge back to through (true reversing loop!)
          const balloon = routeBetween(seeded.state, diverge, through, {
            profile: 'curvy',
            prefix: 'kel',
            minParts: 10,
            maxParts: 36,
            reserveStraights: 4,
            reserveCurves: 16,
            beamWidth: 24,
            maxDepth: 14,
            deadline: Math.min(ctx.deadline - 220, Date.now() + 240),
            random: ctx.random,
            roomField: ctx.roomField,
          });
          if (!balloon) {
            continue;
          }
          // Close stem back if another switch exists, or if 1-switch reversing loop, connect stem->through instead.
          const liveStem = balloon.livePort(stem);
          if (!liveStem) {
            return finishArchetype(balloon, ctx, { sculptRounds: 4 });
          }
        }
      }
    }
  }

  // Mode B: Dramatic Dogbone / Twin-Bulb circuit (0.000 exact closure, burns 24-32 curves in the bulbs!)
  const ks: Array<1 | 2> = curves >= 32 ? [2, 1] : [1];
  const waists = [14, 12, 10, 8, 6, 4, 3, 2].filter((w) => w * 2 <= Math.max(0, straights - res.s));
  const stretches = [3, 2, 1, 0];

  for (const k of ks) {
    if (16 + 8 * k > curves - res.c) {
      continue;
    }
    for (const waist of waists) {
      for (const stretch of stretches) {
        if (2 * waist + 4 * stretch > Math.max(0, straights - res.s)) {
          continue;
        }
        const seq = dogboneSequence(waist, k, stretch, ctx.random() < 0.5 ? 1 : -1);
        for (const anchor of anchors.slice(0, 5)) {
          for (const rot of orderedAngles.slice(0, 4)) {
            if (Date.now() >= ctx.deadline - 240) {
              return null;
            }
            const first = seq[0];
            const seeded = placeAnchorPart(inventory, first.partId, anchor, rot, 'db', ctx);
            if (!seeded || seeded.ports.length < 2) {
              continue;
            }
            const startPort = first.portId ?? 'a';
            const tail = seeded.ports.find((p) => p.id === startPort);
            const head = seeded.ports.find((p) => p.id !== startPort);
            if (!tail || !head) {
              continue;
            }
            const placed = seeded.state.trySequence(head, seq.slice(1), 'db', tail);
            if (placed && placed.closedTarget && placed.state.nonSidingOpenPorts().length === 0) {
              return finishArchetype(placed.state, ctx, { sculptRounds: 6 });
            }
          }
        }
      }
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// 6. STATION & YARD ('station-yard')
//    Purposeful station & grouped parallel parking yard along a spacious run,
//    feeding out into a sweeping curvy scenic circuit through the whole room!
// ---------------------------------------------------------------------------

export function buildStationYard(
  inventory: Record<string, number>,
  ctx: ArchetypeContext,
): TrackState | null {
  const curves = inventory['curve-22'] ?? 0;
  const straights = inventory['straight-16'] ?? 0;
  if (curves < 16 || straights < 6) {
    return null;
  }
  const sCtx = makeSculptCtx(ctx);
  const anchors = pickAnchors(ctx);
  const zones = zoneWaypoints(ctx);
  const angles = [0, 90, 180, 270, 45, 315];
  const shift = (ctx.seed + ctx.attempt) % angles.length;
  const orderedAngles = [...angles.slice(shift), ...angles.slice(0, shift)];

  const swQueue = switchQueueFrom(new TrackState(inventory, ctx.catalog, ctx.floorPlan));
  const wantPark = Math.min(ctx.plan.parking, swQueue.length);

  // Rank (anchor, rot) poses by forward clearance so the station spine aims along open floor!
  const poses: Array<{ anchor: Point; rot: number; score: number }> = [];
  for (const anchor of anchors.slice(0, 10)) {
    for (const rot of orderedAngles) {
      const fwd = sideClearance(anchor, rot, 64, ctx);
      poses.push({ anchor, rot, score: fwd + ctx.random() * 18 });
    }
  }
  poses.sort((a, b) => b.score - a.score);

  for (const pose of poses.slice(0, 12)) {
    const anchor = pose.anchor;
    const rot = pose.rot;
    if (Date.now() >= ctx.deadline - 260) {
      return null;
    }

    // Build a compact, realistic station spine (~80-96 studs):
    // [ParkSwitch1] -- 1..2 straights -- [ParkSwitch2]
    // (Double-crossover & spare route switches are spliced onto the sweeping mainline by finishArchetype!)
    let state: TrackState;
    let leftEnd: WorldPort;
    let rightEnd: WorldPort;
    const yardDiverges: WorldPort[] = [];

    if (wantPark >= 1) {
      const seeded = placeAnchorPart(inventory, swQueue[0], anchor, rot, 'stsw', ctx);
      if (!seeded) {
        continue;
      }
      state = seeded.state;
      leftEnd = seeded.ports.find((p) => p.id === 'stem')!;
      rightEnd = seeded.ports.find((p) => p.id === 'through')!;
      const div1 = seeded.ports.find((p) => p.id === 'diverge');
      if (div1) yardDiverges.push(div1);

      // Extend 1..2 straights for station platform
      for (let i = 0; i < 2; i += 1) {
        const st = state.attach('straight-16', 'a', rightEnd, 'st');
        if (!st || st.free.length !== 1) {
          break;
        }
        rightEnd = st.free[0];
      }

      // Place second parking switch on the opposite end of the station spine if wantPark >= 2!
      if (wantPark >= 2 && swQueue.length >= 2) {
        const sw2 = state.attach(swQueue[1], 'through', rightEnd, 'stsw');
        if (sw2) {
          const newEnd = sw2.free.find((p) => p.id === 'stem');
          const div2 = sw2.free.find((p) => p.id === 'diverge');
          if (newEnd) rightEnd = newEnd;
          if (div2) yardDiverges.push(div2);
        }
      }
    } else if (swQueue.length >= 2 && straights >= 12) {
      // No dead-end parking requested -> build a true double-platform station throat
      // (sw1 -- 8..10 straight platform A -- sw2, plus parallel platform B between diverges)!
      const seeded = placeAnchorPart(inventory, swQueue[0], anchor, rot, 'stsw', ctx);
      if (!seeded) {
        continue;
      }
      const stem1 = seeded.ports.find((p) => p.id === 'stem')!;
      const through1 = seeded.ports.find((p) => p.id === 'through')!;
      const div1 = seeded.ports.find((p) => p.id === 'diverge')!;
      const platLen = straights >= 28 ? 8 : 6;
      const platSeq: SequenceStep[] = [];
      pushStraights(platSeq, platLen);
      const plat = seeded.state.trySequence(through1, platSeq, 'st');
      if (!plat) {
        continue;
      }
      const sw2 = plat.state.attach(swQueue[1], 'through', plat.head, 'stsw');
      if (!sw2) {
        continue;
      }
      const stem2 = sw2.free.find((p) => p.id === 'stem');
      const div2 = sw2.free.find((p) => p.id === 'diverge');
      const liveDiv1 = plat.state.livePort(div1);
      if (!stem2 || !div2 || !liveDiv1) {
        continue;
      }
      // Connect parallel station platform B between div1 and div2
      const parallelPlat = routeBetween(plat.state, liveDiv1, div2, {
        profile: 'direct',
        prefix: 'st',
        minParts: platLen,
        targetParts: platLen + 4,
        maxParts: platLen + 14,
        reserveStraights: 6,
        reserveCurves: 16,
        beamWidth: 22,
        maxDepth: 14,
        deadline: Math.min(ctx.deadline - 220, Date.now() + 140),
        random: ctx.random,
        roomField: ctx.roomField,
      });
      if (!parallelPlat) {
        continue;
      }
      state = parallelPlat;
      leftEnd = stem1;
      rightEnd = stem2;
    } else {
      const seeded = placeAnchorPart(inventory, 'straight-16', anchor, rot, 'st', ctx);
      if (!seeded || seeded.ports.length < 2) {
        continue;
      }
      state = seeded.state;
      leftEnd = seeded.ports[0];
      rightEnd = seeded.ports[1];
    }

    // Grow the grouped parallel yard sidings right next to the station first!
    for (const div of yardDiverges) {
      const grown = growParkingSiding(state, div, sCtx);
      if (grown) {
        state = grown;
      }
    }
    const openYardDiverges = state
      .nonSidingOpenPorts()
      .filter((p) => p.id === 'diverge' && state.partById(p.instanceId)?.partId.startsWith('switch-'));
    if (openYardDiverges.length > 0) {
      continue;
    }

    // Route the main scenic loop out of the station ends through the room's zones in cyclic order!
    const liveLeft = state.livePort(leftEnd);
    const liveRight = state.livePort(rightEnd);
    if (!liveLeft || !liveRight) {
      continue;
    }
    const wps = cyclicZoneTour(ctx, anchor, liveRight, 3);
    const looped = routeBetween(state, liveRight, liveLeft, {
      profile: 'curvy',
      prefix: 'st',
      waypoints: wps,
      minParts: 24,
      targetParts: Math.min(82, Math.max(48, Math.floor((curves + straights) * 0.68))),
      maxParts: 96,
      reserveStraights: ctx.plan.crossovers > 0 ? 4 : 0,
      reserveCurves: ctx.plan.crossovers > 0 ? 16 : 0,
      beamWidth: 30,
      maxDepth: 20,
      deadline: Math.min(ctx.deadline - 180, Date.now() + 280),
      random: ctx.random,
      roomField: ctx.roomField,
    });
    if (looped && looped.nonSidingOpenPorts().length === 0) {
      return finishArchetype(looped, ctx, { sculptRounds: 7 });
    }
  }

  // Strategy B (Compact Single-Switch Station Seed):
  // Place a single station switch + parallel siding (fits almost any bay), sweep the scenic mainline
  // across ALL room zones, and let finishArchetype attach the 2nd parking siding + crossover + branches!
  for (const pose of poses.slice(0, 8)) {
    if (Date.now() >= ctx.deadline - 220) {
      break;
    }
    const partId = wantPark >= 1 ? swQueue[0] : 'straight-16';
    const seeded = placeAnchorPart(inventory, partId, pose.anchor, pose.rot, 'stsw', ctx);
    if (!seeded) {
      continue;
    }
    let state = seeded.state;
    const leftEnd = seeded.ports.find((p) => p.id === 'stem' || p.id === 'a');
    const rightEnd = seeded.ports.find((p) => p.id === 'through' || p.id === 'b');
    const div1 = seeded.ports.find((p) => p.id === 'diverge');
    if (!leftEnd || !rightEnd) {
      continue;
    }
    if (div1) {
      const grown = growParkingSiding(state, div1, sCtx);
      if (!grown) {
        continue;
      }
      state = grown;
    }
    const liveL = state.livePort(leftEnd);
    const liveR = state.livePort(rightEnd);
    if (!liveL || !liveR) {
      continue;
    }
    const wps = cyclicZoneTour(ctx, pose.anchor, liveR, 3);
    const looped = routeBetween(state, liveR, liveL, {
      profile: 'scenic',
      prefix: 'st',
      waypoints: wps,
      minParts: 24,
      targetParts: Math.min(82, Math.max(48, Math.floor((curves + straights) * 0.68))),
      maxParts: 96,
      reserveStraights: Math.min(Math.floor(straights * 0.5), Math.max(4, wantPark * 4)),
      reserveCurves: ctx.plan.crossovers > 0 ? 16 : 4,
      beamWidth: 28,
      maxDepth: 20,
      deadline: Math.min(ctx.deadline - 160, Date.now() + 260),
      random: ctx.random,
      roomField: ctx.roomField,
    });
    if (looped && looped.nonSidingOpenPorts().length === 0) {
      return finishArchetype(looped, ctx, { sculptRounds: 7 });
    }
  }

  // Strategy C (Guaranteed O(1) Station Circuit Fallback):
  // Never fail to a broken point-to-point stub when a clean closed circuit fits in the room!
  // Compare across spacious poses so we pick the widest room-spanning oval (never a tiny corner loop).
  let bestFallback: TrackState | null = null;
  let bestFallbackMetric = -Infinity;
  for (const pose of poses.slice(0, 10)) {
    const seeded = placeAnchorPart(inventory, 'straight-16', pose.anchor, pose.rot, 'st', ctx);
    if (!seeded || seeded.ports.length < 2) {
      continue;
    }
    const [tail, head] = seeded.ports;
    for (const [w, d] of [
      [14, 5],
      [12, 4],
      [10, 4],
      [8, 3],
      [6, 2],
      [4, 1],
      [2, 0],
    ] as const) {
      if (2 * w + 2 * d > straights) {
        continue;
      }
      const seq: SequenceStep[] = [];
      pushStraights(seq, w - 1);
      pushCurves(seq, 4, 1);
      pushStraights(seq, d);
      pushCurves(seq, 4, 1);
      pushStraights(seq, w);
      pushCurves(seq, 4, 1);
      pushStraights(seq, d);
      pushCurves(seq, 4, 1);
      const placed = seeded.state.trySequence(head, seq, 'st', tail);
      if (placed && placed.closedTarget && placed.state.nonSidingOpenPorts().length === 0) {
        const cov = ctx.roomField ? roomCoverage(placed.state.parts, ctx.roomField, 68) : 0;
        const metric = cov * 450 + placed.state.parts.length;
        if (metric > bestFallbackMetric) {
          bestFallbackMetric = metric;
          bestFallback = placed.state;
        }
        break;
      }
    }
  }
  if (bestFallback) {
    return finishArchetype(bestFallback, ctx, { sculptRounds: 12 });
  }

  return null;
}

// ---------------------------------------------------------------------------
// Dispatcher + Small-Inventory / Point-to-Point Fallback
// ---------------------------------------------------------------------------

export function runArchetype(
  style: LayoutStyleId,
  inventory: Record<string, number>,
  ctx: ArchetypeContext,
): TrackState | null {
  switch (style) {
    case 'double-track':
      return buildDoubleTrack(inventory, ctx);
    case 'twin-loops':
      return buildTwinLoops(inventory, ctx);
    case 'serpentine':
      return buildSerpentine(inventory, ctx);
    case 'split-corridors':
      return buildSplitCorridors(inventory, ctx);
    case 'reversing-branch':
      return buildReversingBranch(inventory, ctx);
    case 'station-yard':
      return buildStationYard(inventory, ctx);
  }
}

/** Fallback for small/open inventories (e.g. 15 curves or 8 curves + 8 straights). */
export function buildPointToPoint(
  inventory: Record<string, number>,
  ctx: ArchetypeContext,
): TrackState {
  const startId =
    (inventory['straight-16'] ?? 0) > 0
      ? 'straight-16'
      : (inventory['curve-22'] ?? 0) > 0
        ? 'curve-22'
        : '';
  const empty = new TrackState(inventory, ctx.catalog, ctx.floorPlan, ctx.attempt * 1000);
  if (!startId) {
    return empty;
  }
  const anchors = pickAnchors(ctx);
  let seeded: { state: TrackState; part: PlacedPart; ports: WorldPort[] } | null = null;
  for (const anchor of anchors) {
    for (const rot of [0, 22.5, 45, 90, 135, 180]) {
      seeded = placeAnchorPart(inventory, startId, anchor, rot, 'ptp', ctx);
      if (seeded) break;
    }
    if (seeded) break;
  }
  if (!seeded || seeded.ports.length === 0) {
    return empty;
  }
  const state = seeded.state;
  let head = seeded.ports[seeded.ports.length - 1];
  const fifteenCurves = (inventory['curve-22'] ?? 0) === 15;

  for (let step = 0; step < 80 && Date.now() < ctx.deadline; step += 1) {
    const s = state.remaining('straight-16');
    const c = state.remaining('curve-22');
    if (s + c === 0) {
      break;
    }
    const choices: Array<{ partId: string; portId: string }> = [];
    if (s > 0) choices.push({ partId: 'straight-16', portId: 'a' });
    if (c > 0) {
      choices.push({ partId: 'curve-22', portId: 'a' });
      choices.push({ partId: 'curve-22', portId: 'b' });
    }
    // Shuffle
    for (let i = choices.length - 1; i > 0; i -= 1) {
      const j = Math.floor(ctx.random() * (i + 1));
      [choices[i], choices[j]] = [choices[j], choices[i]];
    }
    let moved = false;
    for (const pick of choices) {
      const next = state.clone();
      const placed = next.attach(pick.partId, pick.portId, head, 'ptp');
      if (!placed || placed.free.length === 0) {
        continue;
      }
      // For 15-curve refusal, never close a loop!
      if (fifteenCurves && next.openPorts.size === 0) {
        continue;
      }
      const commit = state.attach(pick.partId, pick.portId, head, 'ptp');
      if (commit && commit.free.length > 0) {
        head = commit.free[0];
        moved = true;
        break;
      }
    }
    if (!moved) {
      break;
    }
  }
  return state;
}

export function createArchetypeContext(
  catalog: Record<string, TrackPart>,
  floorPlan: FloorPlan | null | undefined,
  plan: TopologyPlan,
  random: () => number,
  deadline: number,
  seed: number,
  attempt: number,
  roomField?: RoomField | null,
): ArchetypeContext {
  const fp = floorPlan ?? null;
  return {
    catalog,
    floorPlan: fp,
    roomField: roomField !== undefined ? roomField : buildRoomField(fp),
    plan,
    random,
    deadline,
    seed,
    attempt,
  };
}
