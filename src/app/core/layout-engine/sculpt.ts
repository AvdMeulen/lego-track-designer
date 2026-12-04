import { PlacedPart, Point } from '../../shared/models/track';
import { distanceToFloorEdge } from '../floor-plan/space';
import {
  distance,
  headingDelta,
  portsConnect,
  WorldPort,
  worldPorts,
} from './geometry';
import { pushCurves, pushStraights, routeBetween, RouteProfile } from './router';
import { farthestUncoveredCell, partsCentroid, RoomField, SequenceStep, TrackState } from './state';

export interface SculptContext {
  random: () => number;
  deadline: number;
  roomField: RoomField | null;
}

export function switchQueueFrom(state: TrackState): string[] {
  const nL = state.remaining('switch-left');
  const nR = state.remaining('switch-right');
  const out: string[] = [];
  const pairs = Math.min(nL, nR);
  for (let i = 0; i < pairs; i += 1) {
    out.push('switch-left', 'switch-right');
  }
  for (let i = 0; i < nL - pairs; i += 1) out.push('switch-left');
  for (let i = 0; i < nR - pairs; i += 1) out.push('switch-right');
  return out;
}

/** Find maximal colinear runs of straight-16 pieces (excluding parking sidings). */
export function colinearStraightRuns(state: TrackState): PlacedPart[][] {
  const straightIds = new Set(
    state.parts
      .filter((p) => p.partId === 'straight-16' && !p.instanceId.startsWith('sid'))
      .map((p) => p.instanceId),
  );
  const adj = new Map<string, string[]>();
  for (const id of straightIds) {
    adj.set(id, []);
  }
  for (const conn of state.connections) {
    if (!straightIds.has(conn.fromInstanceId) || !straightIds.has(conn.toInstanceId)) {
      continue;
    }
    const a = state.partById(conn.fromInstanceId);
    const b = state.partById(conn.toInstanceId);
    if (!a || !b) {
      continue;
    }
    if (headingDelta(a.rotation, b.rotation) > 6 && headingDelta(a.rotation, b.rotation + 180) > 6) {
      continue;
    }
    adj.get(a.instanceId)?.push(b.instanceId);
    adj.get(b.instanceId)?.push(a.instanceId);
  }

  const seen = new Set<string>();
  const runs: PlacedPart[][] = [];
  const ordered = [...straightIds].sort((a, b) => (adj.get(a)?.length ?? 0) - (adj.get(b)?.length ?? 0));
  for (const start of ordered) {
    if (seen.has(start) || (adj.get(start)?.length ?? 0) > 1) {
      continue;
    }
    const run: PlacedPart[] = [];
    let prev: string | null = null;
    let cur: string | null = start;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const part = state.partById(cur);
      if (part) {
        run.push(part);
      }
      const next: string | null = (adj.get(cur) ?? []).find((id) => id !== prev && !seen.has(id)) ?? null;
      prev = cur;
      cur = next;
    }
    if (run.length >= 2) {
      runs.push(run);
    }
  }
  return runs;
}

function spanExposedPorts(without: TrackState, removed: PlacedPart[]): WorldPort[] {
  const removedPorts = removed.flatMap((part) => worldPorts(without.catalog[part.partId], part));
  return without
    .nonSidingOpenPorts()
    .filter((port) => removedPorts.some((rp) => portsConnect(port, rp)));
}

function clearanceAt(p: Point, field: RoomField | null): number {
  if (!field) {
    return 100;
  }
  return distanceToFloorEdge(p, field.plan);
}

/**
 * Replace a pair of colinear straights with a switch using exact port attachment
 * (immune to straight orientation), returning ALL valid orientations (stem-first and through-first),
 * sorted best-clearance first.
 */
function spliceSwitchOrientations(
  state: TrackState,
  pair: [PlacedPart, PlacedPart],
  switchId: string,
  prefix: string,
  ctx: SculptContext,
  preferPoint?: Point | null,
): Array<{ state: TrackState; switchPart: PlacedPart; diverge: WorldPort; score: number }> {
  if (state.remaining(switchId) <= 0) {
    return [];
  }
  const without = state.withoutIds(new Set([pair[0].instanceId, pair[1].instanceId]));
  const exposed = spanExposedPorts(without, [pair[0], pair[1]]);
  if (exposed.length !== 2) {
    return [];
  }
  const ignore = [exposed[0].instanceId, exposed[1].instanceId];
  const openBefore = state.nonSidingOpenPorts().length;

  const out: Array<{ state: TrackState; switchPart: PlacedPart; diverge: WorldPort; score: number }> = [];
  for (const localPort of ['stem', 'through'] as const) {
    const attempt = without.clone();
    const placed = attempt.attach(switchId, localPort, exposed[0], prefix, ignore);
    if (!placed) {
      continue;
    }
    const diverge = placed.free.find((p) => p.id === 'diverge');
    if (!diverge || placed.free.length !== 1 || attempt.nonSidingOpenPorts().length !== openBefore + 1) {
      continue;
    }
    const rad = (diverge.heading * Math.PI) / 180;
    const probe = { x: diverge.x + Math.cos(rad) * 28, y: diverge.y + Math.sin(rad) * 28 };
    const clear = clearanceAt(probe, ctx.roomField);
    const goalBonus = preferPoint ? -distance(probe, preferPoint) * 0.15 : 0;
    const score = clear + goalBonus + ctx.random() * 4;
    out.push({ state: attempt, switchPart: placed.part, diverge, score });
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

export function spliceSwitchOnPair(
  state: TrackState,
  pair: [PlacedPart, PlacedPart],
  switchId: string,
  prefix: string,
  ctx: SculptContext,
  preferPoint?: Point | null,
): { state: TrackState; switchPart: PlacedPart; diverge: WorldPort } | null {
  const best = spliceSwitchOrientations(state, pair, switchId, prefix, ctx, preferPoint)[0];
  return best ? { state: best.state, switchPart: best.switchPart, diverge: best.diverge } : null;
}

/**
 * Verify that two switches on a loop face OPPOSITE directions along the loop
 * (through1 connects to through2 along one arc, stem1 to stem2 along the other),
 * so joining diverge1 <-> diverge2 forms a true passing corridor instead of an accidental reversing loop!
 */
function switchesFormPassingPair(state: TrackState, sw1Id: string, sw2Id: string): boolean {
  const startConn = state.connections.find(
    (c) =>
      (c.fromInstanceId === sw1Id && c.fromPortId === 'through') ||
      (c.toInstanceId === sw1Id && c.toPortId === 'through'),
  );
  if (!startConn) {
    return false;
  }
  const firstNeighbor = startConn.fromInstanceId === sw1Id ? startConn.toInstanceId : startConn.fromInstanceId;
  const visited = new Set<string>([sw1Id]);
  const queue: string[] = [firstNeighbor];
  visited.add(firstNeighbor);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur === sw2Id) {
      return false;
    }
    for (const c of state.connections) {
      let nextId: string | null = null;
      let nextPort: string | null = null;
      if (c.fromInstanceId === cur) {
        nextId = c.toInstanceId;
        nextPort = c.toPortId;
      } else if (c.toInstanceId === cur) {
        nextId = c.fromInstanceId;
        nextPort = c.fromPortId;
      }
      if (!nextId) continue;
      if (nextId === sw2Id) {
        // Reaching sw2 via 'through' means through1<->through2 => clean opposing passing pair!
        return nextPort === 'through';
      }
      if (!visited.has(nextId)) {
        visited.add(nextId);
        queue.push(nextId);
      }
    }
  }
  return false;
}

/**
 * Splice a double-crossover onto 3 colinear straights, then route its two free parallel ports
 * into a scenic/curvy loop that closes cleanly.
 */
export function spliceCrossover(
  state: TrackState,
  ctx: SculptContext,
  reserveStraights = 0,
  reserveCurves = 0,
): TrackState {
  if (state.remaining('double-crossover') <= 0) {
    return state;
  }
  if (state.remaining('curve-22') - reserveCurves < 16) {
    return state;
  }
  const runs = colinearStraightRuns(state)
    .filter((r) => r.length >= 3)
    .sort((a, b) => b.length - a.length);
  const openBefore = state.nonSidingOpenPorts().length;

  for (const run of runs) {
    if (Date.now() >= ctx.deadline) {
      break;
    }
    const midStart = Math.max(0, Math.floor((run.length - 3) / 2));
    const starts = [...new Set([midStart, 0, Math.max(0, run.length - 3)])];
    for (const startIdx of starts) {
      const triple = run.slice(startIdx, startIdx + 3);
      if (triple.length < 3) {
        continue;
      }
      const without = state.withoutIds(new Set(triple.map((p) => p.instanceId)));
      const exposed = spanExposedPorts(without, triple);
      if (exposed.length !== 2) {
        continue;
      }
      const attachTarget = exposed[0];
      const ignore = exposed.map((p) => p.instanceId);

      // Try attaching each of the 4 crossover ports so it can project to either side of the line.
      const ports: Array<'a' | 'b' | 'c' | 'd'> = ctx.random() < 0.5 ? ['a', 'c', 'b', 'd'] : ['c', 'a', 'd', 'b'];
      for (const localPort of ports) {
        if (Date.now() >= ctx.deadline) {
          return state;
        }
        const attempt = without.clone();
        const placed = attempt.attach('double-crossover', localPort, attachTarget, 'xo', ignore);
        if (!placed) {
          continue;
        }
        // Two ports of the crossover should have closed `exposed`, leaving 2 free ports.
        if (placed.free.length !== 2 || attempt.nonSidingOpenPorts().length !== openBefore + 2) {
          continue;
        }
        const uncovered = farthestUncoveredCell(attempt.parts, ctx.roomField);
        const waypoints = uncovered && uncovered.dist > 56 ? [uncovered.cell] : [];
        const routed = routeBetween(attempt, placed.free[0], placed.free[1], {
          profile: ctx.random() < 0.6 ? 'curvy' : 'scenic',
          prefix: 'xo',
          waypoints,
          minParts: 16,
          maxParts: 48,
          reserveStraights,
          reserveCurves,
          beamWidth: 24,
          maxDepth: 14,
          deadline: Math.min(ctx.deadline, Date.now() + 260),
          random: ctx.random,
          roomField: ctx.roomField,
        });
        if (routed && routed.nonSidingOpenPorts().length === openBefore) {
          return routed;
        }
      }
    }
  }
  return state;
}

/**
 * Splice a 90° crossing onto a straight and close its perpendicular ports.
 */
export function spliceCrossing(
  state: TrackState,
  ctx: SculptContext,
  reserveStraights = 0,
  reserveCurves = 0,
): TrackState {
  if (state.remaining('crossing-90') <= 0 || state.remaining('curve-22') - reserveCurves < 12) {
    return state;
  }
  const openBefore = state.nonSidingOpenPorts().length;
  const straights = state.parts.filter(
    (p) => p.partId === 'straight-16' && !p.instanceId.startsWith('sid'),
  );
  for (const st of straights.slice(0, 12)) {
    if (Date.now() >= ctx.deadline) {
      break;
    }
    const without = state.withoutIds(new Set([st.instanceId]));
    const exposed = spanExposedPorts(without, [st]);
    if (exposed.length !== 2) {
      continue;
    }
    const attempt = without.clone();
    const placed = attempt.attach('crossing-90', 'west', exposed[0], 'cr', exposed.map((p) => p.instanceId));
    if (!placed || placed.free.length !== 2 || attempt.nonSidingOpenPorts().length !== openBefore + 2) {
      continue;
    }
    const routed = routeBetween(attempt, placed.free[0], placed.free[1], {
      profile: 'curvy',
      prefix: 'cr',
      minParts: 12,
      maxParts: 40,
      reserveStraights,
      reserveCurves,
      beamWidth: 22,
      maxDepth: 12,
      deadline: Math.min(ctx.deadline, Date.now() + 220),
      random: ctx.random,
      roomField: ctx.roomField,
    });
    if (routed && routed.nonSidingOpenPorts().length === openBefore) {
      return routed;
    }
  }
  return state;
}

/**
 * Splice a pair of well-separated route switches and connect their diverges with a substantial branch (>= 8 parts).
 */
export function spliceRouteSwitchPair(
  state: TrackState,
  ctx: SculptContext,
  reserveSwitches: number,
  reserveStraights = 0,
  reserveCurves = 0,
): TrackState {
  const queue = switchQueueFrom(state);
  if (queue.length - reserveSwitches < 2) {
    return state;
  }
  const openBefore = state.nonSidingOpenPorts().length;
  const runs = colinearStraightRuns(state);
  const pairs: Array<[PlacedPart, PlacedPart]> = [];
  for (const run of runs) {
    for (let i = 0; i + 1 < run.length; i += 2) {
      pairs.push([run[i], run[i + 1]]);
    }
  }
  if (pairs.length < 2) {
    return state;
  }

  // Pick well-separated candidate pairs (prefer >= 64 studs apart so we never build a tiny 2-curve bump).
  const existingSwitches = state.parts.filter((p) => p.partId.startsWith('switch-'));
  const filtered = pairs.filter((pair) =>
    existingSwitches.every((sw) => distance(sw, pair[0]) >= 40),
  );
  const pool = filtered.length >= 2 ? filtered : pairs;
  const center = partsCentroid(state.parts, ctx.roomField);

  const compact = state.remaining('curve-22') - reserveCurves < 18;
  const minSep = compact ? 30 : 40;
  const candidates: Array<[[PlacedPart, PlacedPart], [PlacedPart, PlacedPart], number]> = [];
  for (let i = 0; i < pool.length; i += 1) {
    for (let j = i + 1; j < pool.length; j += 1) {
      const sep = distance(pool[i][0], pool[j][0]);
      if (sep < minSep || sep > 360) {
        continue;
      }
      // Prefer medium-long separation (80-220 studs) for genuine alternate corridors.
      const score = -Math.abs(sep - (compact ? 96 : 130)) + ctx.random() * 25;
      candidates.push([pool[i], pool[j], score]);
    }
  }
  candidates.sort((a, b) => b[2] - a[2]);

  for (const [p1, p2] of candidates.slice(0, 12)) {
    if (Date.now() >= ctx.deadline - 40) {
      break;
    }
    // Try orientations of sw1 & sw2 that form a true opposing passing pair (never an accidental keerlus!)
    const firstOpts = spliceSwitchOrientations(state, p1, queue[0], 'rte', ctx, p2[0]);
    for (const first of firstOpts) {
      const secondOpts = spliceSwitchOrientations(first.state, p2, queue[1], 'rte', ctx, p1[0]);
      const second = secondOpts.find((opt) =>
        switchesFormPassingPair(opt.state, first.switchPart.instanceId, opt.switchPart.instanceId),
      );
      if (!second) {
        continue;
      }
      const d1 = second.state.livePort(first.diverge);
      const d2 = second.state.livePort(second.diverge);
      if (!d1 || !d2) {
        continue;
      }
      const uncovered = farthestUncoveredCell(second.state.parts, ctx.roomField);
      const useWp = uncovered && uncovered.dist > 56 && distance(uncovered.cell, d1) < 220;
      const routed = routeBetween(second.state, d1, d2, {
        profile: compact ? 'direct' : ctx.random() < 0.65 ? 'curvy' : 'scenic',
        prefix: 'rte',
        waypoints: useWp ? [uncovered.cell] : [],
        minParts: compact ? 2 : 4,
        targetParts: compact ? 8 : 18,
        maxParts: 48,
        reserveStraights,
        reserveCurves,
        beamWidth: 26,
        maxDepth: 16,
        deadline: Math.min(ctx.deadline - 20, Date.now() + 240),
        random: ctx.random,
        roomField: ctx.roomField,
      });
      if (routed && routed.nonSidingOpenPorts().length === openBefore) {
        return routed;
      }
    }
  }
  return state;
}

/**
 * Topology-preserving sculpting: spends remaining curves & straights to make the layout
 * curvier, reach empty room bays (like an unvisited L-arm), and eliminate boxy runs
 * without ever breaking closure.
 */
export function sculptClosedLayout(
  state: TrackState,
  ctx: SculptContext,
  reserveStraights = 0,
  reserveCurves = 0,
  maxRounds = 6,
): TrackState {
  let current = state;
  const openTarget = current.nonSidingOpenPorts().length;

  for (let round = 0; round < maxRounds && Date.now() < ctx.deadline - 40; round += 1) {
    const availS = Math.max(0, current.remaining('straight-16') - reserveStraights);
    const availC = Math.max(0, current.remaining('curve-22') - reserveCurves);
    if (availS + availC < 6) {
      break;
    }

    let improved = false;

    // Move 1: Expand a segment into the largest uncovered floor zone FIRST (fills empty L-arms & bays!)
    const uncovered = farthestUncoveredCell(current.parts, ctx.roomField);
    if (uncovered && uncovered.dist > 56 && availC >= 8) {
      const expanded = tryExpandToward(current, uncovered.cell, ctx, reserveStraights, reserveCurves, openTarget);
      if (expanded) {
        current = expanded;
        improved = true;
        continue;
      }
    }

    // Move 2: Pure-curve wave replacement on long straight runs (10S -> 16 curves, frees 10 straights!)
    if (availC >= 16) {
      const waved = tryPureCurveWave(current, ctx, openTarget);
      if (waved) {
        current = waved;
        improved = true;
        continue;
      }
    }

    // Move 3: Curvy pocket/bay replacement on a straight run (uses remaining curves + straights)
    if (availC >= 16 && availS >= 2) {
      const pocketed = tryCurvyBay(current, ctx, reserveStraights, reserveCurves, openTarget);
      if (pocketed) {
        current = pocketed;
        improved = true;
        continue;
      }
    }

    if (!improved) {
      break;
    }
  }
  return current;
}

function tryPureCurveWave(state: TrackState, ctx: SculptContext, openTarget: number): TrackState | null {
  const runs = colinearStraightRuns(state)
    .filter((r) => r.length >= 10)
    .sort((a, b) => b.length - a.length);
  for (const run of runs) {
    const from = Math.floor((run.length - 10) / 2);
    const span = run.slice(from, from + 10);
    const without = state.withoutIds(new Set(span.map((p) => p.instanceId)));
    const exposed = spanExposedPorts(without, span);
    if (exposed.length !== 2) {
      continue;
    }
    const signs: Array<1 | -1> = ctx.random() < 0.5 ? [1, -1] : [-1, 1];
    for (const sign of signs) {
      const other: 1 | -1 = sign === 1 ? -1 : 1;
      const seq: SequenceStep[] = [];
      pushCurves(seq, 4, sign);
      pushCurves(seq, 4, other);
      pushCurves(seq, 4, other);
      pushCurves(seq, 4, sign);
      const placed = without.trySequence(exposed[0], seq, 'sc', exposed[1]);
      if (placed && placed.closedTarget && placed.state.nonSidingOpenPorts().length === openTarget) {
        return placed.state;
      }
    }
  }
  return null;
}

function tryExpandToward(
  state: TrackState,
  target: Point,
  ctx: SculptContext,
  reserveS: number,
  reserveC: number,
  openTarget: number,
): TrackState | null {
  // Build candidate 2-port spans closest to `target` (both straight runs AND general curve/straight chains!).
  const spans: Array<{ span: PlacedPart[]; dist: number }> = [];

  for (const run of colinearStraightRuns(state)) {
    if (run.length < 3) {
      continue;
    }
    const spanLen = Math.min(run.length, Math.max(3, Math.min(8, run.length - 1)));
    const startIdx = Math.max(0, Math.floor((run.length - spanLen) / 2));
    const span = run.slice(startIdx, startIdx + spanLen);
    const mid = span[Math.floor(span.length / 2)];
    spans.push({ span, dist: distance(mid, target) });
  }

  // Also allow expanding from any 2-port piece (including curves!) nearest to the uncovered bay!
  const simpleParts = state.parts
    .filter(
      (p) =>
        (p.partId === 'straight-16' || p.partId === 'curve-22') &&
        !p.instanceId.startsWith('sid') &&
        state.neighborsOf(p.instanceId).size === 2,
    )
    .map((p) => ({ p, dist: distance(p, target) }))
    .sort((a, b) => a.dist - b.dist);

  for (const { p, dist } of simpleParts.slice(0, 3)) {
    // Walk 2 neighbors along the chain for a 3-5 piece span.
    const chain: PlacedPart[] = [p];
    const used = new Set<string>([p.instanceId]);
    for (const startN of state.neighborsOf(p.instanceId)) {
      const part = state.partById(startN);
      if (
        part &&
        (part.partId === 'straight-16' || part.partId === 'curve-22') &&
        !part.instanceId.startsWith('sid') &&
        !used.has(part.instanceId) &&
        state.neighborsOf(part.instanceId).size === 2
      ) {
        used.add(part.instanceId);
        chain.push(part);
      }
      if (chain.length >= 4) break;
    }
    spans.push({ span: chain, dist });
  }

  spans.sort((a, b) => a.dist - b.dist);

  for (const { span } of spans.slice(0, 4)) {
    if (Date.now() >= ctx.deadline - 30) {
      break;
    }
    const without = state.withoutIds(new Set(span.map((p) => p.instanceId)));
    const exposed = spanExposedPorts(without, span);
    if (exposed.length !== 2) {
      continue;
    }
    const routed = routeBetween(without, exposed[0], exposed[1], {
      profile: 'curvy',
      prefix: 'sc',
      waypoints: [target],
      minParts: span.length + 6,
      targetParts: Math.max(span.length + 14, 24),
      maxParts: 54,
      reserveStraights: reserveS,
      reserveCurves: reserveC,
      beamWidth: 24,
      maxDepth: 16,
      deadline: Math.min(ctx.deadline - 20, Date.now() + 180),
      random: ctx.random,
      roomField: ctx.roomField,
    });
    if (routed && routed.parts.length > state.parts.length + 4 && routed.nonSidingOpenPorts().length === openTarget) {
      return routed;
    }
  }
  return null;
}

function tryCurvyBay(
  state: TrackState,
  ctx: SculptContext,
  reserveS: number,
  reserveC: number,
  openTarget: number,
): TrackState | null {
  const runs = colinearStraightRuns(state)
    .filter((r) => r.length >= 4)
    .sort((a, b) => b.length - a.length);
  const availS = Math.max(0, state.remaining('straight-16') - reserveS);
  const availC = Math.max(0, state.remaining('curve-22') - reserveC);
  if (availC < 12) {
    return null;
  }

  for (const run of runs.slice(0, 4)) {
    const sizes = [...new Set([Math.min(run.length, 10), Math.min(run.length, 8), 6, 5, 4])].filter(
      (s) => s >= 4 && s <= run.length,
    );
    for (const size of sizes) {
      const from = Math.max(0, Math.floor((run.length - size) / 2));
      const span = run.slice(from, from + size);
      const without = state.withoutIds(new Set(span.map((p) => p.instanceId)));
      const exposed = spanExposedPorts(without, span);
      if (exposed.length !== 2) {
        continue;
      }
      const gap = distance(exposed[0], exposed[1]);
      if (headingDelta(exposed[0].heading, exposed[1].heading + 180) > 8) {
        continue;
      }
      // Standard exact pocket: 4*in + d*S + 4*out + mid*S + 4*out + d*S + 4*in
      // Advances exactly 160 + 16*mid studs when gap >= 160, or try routed wavy detour when gap < 160!
      if (gap >= 159.5) {
        const mid = Math.round((gap - 160) / 16);
        const signs: Array<1 | -1> = ctx.random() < 0.5 ? [1, -1] : [-1, 1];
        for (const sign of signs) {
          const other: 1 | -1 = sign === 1 ? -1 : 1;
          for (const depth of [4, 3, 2, 1, 5]) {
            if (mid + 2 * depth > availS + size) {
              continue;
            }
            const seq: SequenceStep[] = [];
            pushCurves(seq, 4, sign);
            pushStraights(seq, depth);
            pushCurves(seq, 4, other);
            pushStraights(seq, mid);
            pushCurves(seq, 4, other);
            pushStraights(seq, depth);
            pushCurves(seq, 4, sign);
            const placed = without.trySequence(exposed[0], seq, 'sc', exposed[1]);
            if (
              placed &&
              placed.closedTarget &&
              placed.state.parts.length > state.parts.length &&
              placed.state.nonSidingOpenPorts().length === openTarget
            ) {
              return placed.state;
            }
          }
        }
      } else {
        // Shorter run (5..9 straights): let the curvy router weave a scenic bulge!
        const routed = routeBetween(without, exposed[0], exposed[1], {
          profile: 'curvy',
          prefix: 'sc',
          minParts: size + 4,
          maxParts: 32,
          reserveStraights: reserveS,
          reserveCurves: reserveC,
          beamWidth: 18,
          maxDepth: 10,
          deadline: Math.min(ctx.deadline - 100, Date.now() + 140),
          random: ctx.random,
          roomField: ctx.roomField,
        });
        if (
          routed &&
          routed.parts.length > state.parts.length + 3 &&
          routed.nonSidingOpenPorts().length === openTarget
        ) {
          return routed;
        }
      }
    }
  }
  return null;
}

/**
 * Grow a clean parking siding from an open switch diverge.
 * Tries BOTH a classic parallel LEGO siding (1 completing curve + 3..5 straights)
 * and a straight angled spur (3..6 straights), choosing the longest clean fit!
 */
export function growParkingSiding(
  state: TrackState,
  diverge: WorldPort,
  ctx: SculptContext,
): TrackState | null {
  const sw = state.partById(diverge.instanceId);
  if (!sw) {
    return null;
  }
  const live = state.livePort(diverge);
  if (!live) {
    return null;
  }
  const openBefore = state.openPorts.size;

  // Determine completing curve port that brings switch diverge back parallel to the mainline:
  // switch-left diverges +22.5° -> turn -22.5° ('b'); switch-right diverges -22.5° -> turn +22.5° ('a').
  const parallelCurvePort: 'a' | 'b' = sw.partId === 'switch-left' ? 'b' : 'a';

  const candidates: TrackState[] = [];

  // Option A: Classic LEGO parallel siding (1 completing curve + 2..5 straights)
  if (state.remaining('curve-22') >= 1 && state.remaining('straight-16') >= 2) {
    let cur = state.clone();
    const first = cur.attach('curve-22', parallelCurvePort, live, 'sid');
    if (first && first.free.length === 1 && cur.openPorts.size === openBefore) {
      let head = first.free[0];
      let added = 1;
      const maxS = Math.min(5, cur.remaining('straight-16'));
      for (let i = 0; i < maxS; i += 1) {
        const next = cur.clone();
        const placed = next.attach('straight-16', 'a', head, 'sid');
        if (!placed || placed.free.length !== 1 || next.openPorts.size !== openBefore) {
          break;
        }
        cur = next;
        head = placed.free[0];
        added += 1;
      }
      if (added >= 3) {
        candidates.push(cur);
      }
    }
  }

  // Option B: Straight spur (3..6 straights directly off diverge)
  if (state.remaining('straight-16') >= 2) {
    let cur = state.clone();
    let head = cur.livePort(live);
    let added = 0;
    const maxS = Math.min(6, cur.remaining('straight-16'));
    for (let i = 0; i < maxS && head; i += 1) {
      const next = cur.clone();
      const placed = next.attach('straight-16', 'a', head, 'sid');
      if (!placed || placed.free.length !== 1 || next.openPorts.size !== openBefore) {
        break;
      }
      cur = next;
      head = placed.free[0];
      added += 1;
    }
    if (added >= 2) {
      candidates.push(cur);
    }
  }

  if (candidates.length === 0) {
    return null;
  }
  // Prefer parallel siding slightly (looks super authentic) and length 4-6 parts.
  candidates.sort((a, b) => {
    const lenA = a.parts.length - state.parts.length;
    const lenB = b.parts.length - state.parts.length;
    const scoreA = Math.min(6, lenA) * 10 + (ctx.random() < 0.5 ? 2 : 0);
    const scoreB = Math.min(6, lenB) * 10;
    return scoreB - scoreA;
  });
  return candidates[0];
}

/**
 * Attach up to `targetParking` switch-diverge parking sidings without ever leaving open diverges.
 */
export function attachParking(
  state: TrackState,
  targetParking: number,
  ctx: SculptContext,
): TrackState {
  if (targetParking <= 0) {
    return state;
  }
  let current = state;

  // Count sidings already placed (e.g. by station-yard).
  const countSidings = (s: TrackState) =>
    s.openPortList().filter((p) => p.instanceId.startsWith('sid')).length;

  // First grow any already-open switch diverges intended for parking.
  while (countSidings(current) < targetParking) {
    const openDiv = current
      .nonSidingOpenPorts()
      .find((p) => p.id === 'diverge' && current.partById(p.instanceId)?.partId.startsWith('switch-'));
    if (!openDiv) {
      break;
    }
    const grown = growParkingSiding(current, openDiv, ctx);
    if (!grown) {
      break;
    }
    current = grown;
  }

  // Otherwise splice switches onto spacious straight pairs and grow clean sidings.
  while (countSidings(current) < targetParking && Date.now() < ctx.deadline) {
    const queue = switchQueueFrom(current);
    if (queue.length === 0) {
      break;
    }
    const runs = colinearStraightRuns(current);
    const pairs: Array<[PlacedPart, PlacedPart]> = [];
    for (const run of runs) {
      for (let i = 0; i + 1 < run.length; i += 1) {
        pairs.push([run[i], run[i + 1]]);
      }
    }
    if (pairs.length === 0) {
      break;
    }
    const existingSwitches = current.parts.filter((p) => p.partId.startsWith('switch-'));
    // Rank pairs: away from existing switches (unless station-yard wants clustering), high floor clearance.
    const ranked = pairs
      .map((pair) => {
        const minSwDist = existingSwitches.reduce((m, sw) => Math.min(m, distance(sw, pair[0])), 200);
        const clear = clearanceAt(pair[0], ctx.roomField);
        return {
          pair,
          score: (minSwDist >= 40 ? 40 : -40) + clear * 0.6 + ctx.random() * 12,
        };
      })
      .sort((a, b) => b.score - a.score);

    let placedSpot = false;
    for (const { pair } of ranked.slice(0, 18)) {
      for (const swId of [...new Set(queue)]) {
        // NOTE: Prefix MUST NOT start with 'sid' — only the siding track pieces themselves use 'sid'!
        const spliced = spliceSwitchOnPair(current, pair, swId, 'psw', ctx);
        if (!spliced) {
          continue;
        }
        const grown = growParkingSiding(spliced.state, spliced.diverge, ctx);
        if (grown && grown.nonSidingOpenPorts().length === current.nonSidingOpenPorts().length) {
          current = grown;
          placedSpot = true;
          break;
        }
      }
      if (placedSpot) {
        break;
      }
    }
    if (!placedSpot) {
      break;
    }
  }

  return current;
}
