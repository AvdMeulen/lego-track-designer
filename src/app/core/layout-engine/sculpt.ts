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
import {
  farthestUncoveredCell,
  roomCoverage,
  RoomField,
  SequenceStep,
  TrackState,
  uncoveredTargets,
} from './state';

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

export type SwitchPairMode = 'passing' | 'reversing' | 'any';

function availableSwitchPairs(state: TrackState, preferSameHand: boolean): Array<[string, string]> {
  const nL = state.remaining('switch-left');
  const nR = state.remaining('switch-right');
  const same: Array<[string, string]> = [];
  const opp: Array<[string, string]> = [];
  if (nL >= 2) same.push(['switch-left', 'switch-left']);
  if (nR >= 2) same.push(['switch-right', 'switch-right']);
  if (nL >= 1 && nR >= 1) opp.push(['switch-left', 'switch-right'], ['switch-right', 'switch-left']);
  return preferSameHand ? [...same, ...opp] : [...opp, ...same];
}

/**
 * Splice a pair of well-separated route switches and connect their diverges with a substantial branch.
 * - `'reversing'` prefers same-direction loop orientations (`!switchesFormPassingPair`, same-hand L+L / R+R)
 *   so trains can continuously reverse their travel direction across the layout!
 * - `'passing'` builds a classic opposing passing corridor / shortcut (`switchesFormPassingPair`).
 * - `'any'` allows both (preferring reversing or passing depending on the seed).
 */
export function spliceRouteSwitchPair(
  state: TrackState,
  ctx: SculptContext,
  reserveSwitches: number,
  reserveStraights = 0,
  reserveCurves = 0,
  mode: SwitchPairMode = 'any',
): TrackState {
  const queue = switchQueueFrom(state);
  if (queue.length - reserveSwitches < 2) {
    return state;
  }
  const openBefore = state.nonSidingOpenPorts().length;
  const runs = colinearStraightRuns(state);
  const pairs: Array<{ pair: [PlacedPart, PlacedPart]; runIdx: number }> = [];
  runs.forEach((run, runIdx) => {
    for (let i = 0; i + 1 < run.length; i += 2) {
      pairs.push({ pair: [run[i], run[i + 1]], runIdx });
    }
  });
  if (pairs.length < 2) {
    return state;
  }

  // Pick well-separated candidate pairs (prefer >= 64 studs apart so we never build a tiny 2-curve bump).
  const existingSwitches = state.parts.filter((p) => p.partId.startsWith('switch-'));
  const filtered = pairs.filter((entry) =>
    existingSwitches.every((sw) => distance(sw, entry.pair[0]) >= 40),
  );
  const pool = filtered.length >= 2 ? filtered : pairs;

  const compact = state.remaining('curve-22') - reserveCurves < 18;
  const spacious = !compact && state.remaining('straight-16') - reserveStraights >= 8;
  const minSep = compact ? 30 : 48;
  const targetSep = compact ? 96 : spacious ? 196 : 148;
  const rawCandidates: Array<[[PlacedPart, PlacedPart], [PlacedPart, PlacedPart], number, string]> = [];
  for (let i = 0; i < pool.length; i += 1) {
    for (let j = i + 1; j < pool.length; j += 1) {
      const sep = distance(pool[i].pair[0], pool[j].pair[0]);
      if (sep < minSep || sep > 400) {
        continue;
      }
      // Prefer full train-length separation (~160-240 studs = 8-12 straights between switches) when spacious!
      const shortPenalty = spacious && sep < 160 ? (160 - sep) * 1.8 : 0;
      const score = -Math.abs(sep - targetSep) - shortPenalty + ctx.random() * 25;
      const runKey =
        pool[i].runIdx <= pool[j].runIdx
          ? `${pool[i].runIdx}:${pool[j].runIdx}`
          : `${pool[j].runIdx}:${pool[i].runIdx}`;
      rawCandidates.push([pool[i].pair, pool[j].pair, score, runKey]);
    }
  }
  rawCandidates.sort((a, b) => b[2] - a[2]);
  // Spread candidate pairs across distinct straight-run corridors first so one blocked gap never hogs all slots!
  const candidates: Array<[[PlacedPart, PlacedPart], [PlacedPart, PlacedPart], number]> = [];
  const seenRunKeys = new Map<string, number>();
  const deferred: Array<[[PlacedPart, PlacedPart], [PlacedPart, PlacedPart], number]> = [];
  for (const [p1, p2, sc, rk] of rawCandidates) {
    const count = seenRunKeys.get(rk) ?? 0;
    if (count < 1) {
      seenRunKeys.set(rk, count + 1);
      candidates.push([p1, p2, sc]);
    } else if (count < 2) {
      seenRunKeys.set(rk, count + 1);
      deferred.push([p1, p2, sc]);
    }
  }
  candidates.push(...deferred);

  const onlySameHand = state.remaining('switch-left') === 0 || state.remaining('switch-right') === 0;
  const wantReverse =
    mode === 'reversing' || (mode === 'any' && (onlySameHand || ctx.random() < 0.55));
  const switchCombos = availableSwitchPairs(state, wantReverse);
  if (switchCombos.length === 0) {
    return state;
  }

  // Try preferred orientation (reversing or passing) first across candidate pairs, then fallback if mode !== 'passing'.
  const passes: Array<boolean> =
    mode === 'passing' ? [true] : wantReverse ? [false, true] : [true, false];

  for (let passIdx = 0; passIdx < passes.length; passIdx += 1) {
    const requirePassing = passes[passIdx];
    const orderedCombos = availableSwitchPairs(state, !requirePassing);
    const pairLimit = passes.length > 1 && passIdx === 0 ? 5 : 8;
    const now = Date.now();
    const passDeadline =
      passes.length > 1 && passIdx === 0
        ? Math.min(ctx.deadline - 20, now + Math.max(90, Math.floor((ctx.deadline - now) * 0.52)))
        : ctx.deadline - 20;
    for (const [p1, p2] of candidates.slice(0, pairLimit)) {
      if (Date.now() >= passDeadline) {
        break;
      }
      for (const [sw1Id, sw2Id] of orderedCombos.slice(0, 2)) {
        if (Date.now() >= passDeadline) {
          break;
        }
        const firstOpts = spliceSwitchOrientations(state, p1, sw1Id, 'rte', ctx, p2[0]);
        for (const first of firstOpts) {
          if (Date.now() >= passDeadline) {
            break;
          }
          const secondOpts = spliceSwitchOrientations(first.state, p2, sw2Id, 'rte', ctx, p1[0]);
          const second = secondOpts.find(
            (opt) =>
              switchesFormPassingPair(opt.state, first.switchPart.instanceId, opt.switchPart.instanceId) ===
              requirePassing,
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
            minParts: compact ? 2 : spacious ? 8 : 5,
            targetParts: compact ? 8 : spacious ? 20 : 16,
            maxParts: 52,
            reserveStraights,
            reserveCurves,
            beamWidth: 24,
            maxDepth: 15,
            deadline: Math.min(passDeadline, Date.now() + 55),
            random: ctx.random,
            roomField: ctx.roomField,
          });
          if (routed && routed.nonSidingOpenPorts().length === openBefore) {
            return routed;
          }
        }
      }
    }
  }
  return state;
}

/**
 * Fast O(1) pre-pass: stretches 180° U-turns outward into empty room wings / L-arms
 * BEFORE switches & crossovers are spliced (adds straight runs without consuming curves!).
 */
export function stretchUTurns(
  state: TrackState,
  ctx: SculptContext,
  reserveStraights = 0,
  maxPasses = 4,
): TrackState {
  let current = state;
  const openTarget = current.nonSidingOpenPorts().length;
  for (let i = 0; i < maxPasses && Date.now() < ctx.deadline - 40; i += 1) {
    const next = tryUTurnStretch(current, ctx, reserveStraights, openTarget);
    if (!next) {
      break;
    }
    current = next;
  }
  return current;
}

/**
 * Topology-preserving sculpting: spends remaining curves & straights to fill empty room space
 * (using fast exact O(1) U-turn stretches, deep bays, corner lobes, and curve waves plus routed
 * expansions into uncovered zones) without ever breaking closure.
 */
export function sculptClosedLayout(
  state: TrackState,
  ctx: SculptContext,
  reserveStraights = 0,
  reserveCurves = 0,
  maxRounds = 12,
): TrackState {
  let current = state;
  const openTarget = current.nonSidingOpenPorts().length;

  for (let round = 0; round < maxRounds && Date.now() < ctx.deadline - 40; round += 1) {
    const availS = Math.max(0, current.remaining('straight-16') - reserveStraights);
    const availC = Math.max(0, current.remaining('curve-22') - reserveCurves);
    if (availS + availC < 4) {
      break;
    }

    let improved = false;

    // Move 0 (O(1) straight-refill): When curves are plentiful and straights are low, convert a 10-straight wall
    // into a 16-curve scenic S-wave FIRST — frees +10 straights for bays, lobes, U-turns, and switches!
    if (availC >= 16 && availS < 12) {
      const waved = tryPureCurveWave(current, ctx, openTarget);
      if (waved) {
        current = waved;
        improved = true;
        continue;
      }
    }

    // Move 1 (O(1)): Stretch any 180° U-turn outward into empty room wings / L-arms!
    if (availS >= 2) {
      const stretched = tryUTurnStretch(current, ctx, reserveStraights, openTarget);
      if (stretched) {
        current = stretched;
        improved = true;
        continue;
      }
    }

    // Move 2 (O(1)): Push a deep rounded 90° bay out of a long straight run into uncovered floor!
    if (availC >= 16) {
      const deepBay = tryDeepStraightBay(current, ctx, reserveStraights, reserveCurves, openTarget);
      if (deepBay) {
        current = deepBay;
        improved = true;
        continue;
      }
    }

    // Move 3 (O(1)): Launch a deep peninsula lobe out of any 90° corner + 5+ straights!
    if (availC >= 8) {
      const lobe = tryCornerLobe(current, ctx, reserveStraights, reserveCurves, openTarget);
      if (lobe) {
        current = lobe;
        improved = true;
        continue;
      }
    }

    // Move 3b (O(1)): Stepped U-turn [5S + 4C + M*S + 4C] that steps ±80 studs around furniture/obstacles!
    if (availC >= 8 && availS >= 4) {
      const stepped = trySteppedUTurn(current, ctx, reserveStraights, reserveCurves, openTarget);
      if (stepped) {
        current = stepped;
        improved = true;
        continue;
      }
    }

    // Move 4 (O(1)): Pure-curve wave replacement on long straight runs (10S -> 16 curves, frees 10 straights!)
    if (availC >= 16) {
      const waved = tryPureCurveWave(current, ctx, openTarget);
      if (waved) {
        current = waved;
        improved = true;
        continue;
      }
    }

    // Move 5: Routed expansion toward up to 3 distinct uncovered room bays / L-arms!
    if (availC >= 8 && ctx.roomField) {
      const targets = uncoveredTargets(current.parts, ctx.roomField, 56, 3);
      for (const target of targets) {
        if (Date.now() >= ctx.deadline - 40) {
          break;
        }
        const expanded = tryExpandToward(current, target.cell, ctx, reserveStraights, reserveCurves, openTarget);
        if (expanded) {
          current = expanded;
          improved = true;
          break;
        }
      }
      if (improved) {
        continue;
      }
    }

    // Move 6: Curvy pocket/bay replacement on shorter straight runs (4..10 straights)
    if (availC >= 12 && availS >= 2) {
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

/** Walk maximal 2-port chains of simple pieces (straight-16 / curve-22, excluding sidings). */
function simpleChains(state: TrackState): PlacedPart[][] {
  const simpleIds = new Set(
    state.parts
      .filter(
        (p) =>
          (p.partId === 'straight-16' || p.partId === 'curve-22') &&
          !p.instanceId.startsWith('sid') &&
          state.neighborsOf(p.instanceId).size === 2,
      )
      .map((p) => p.instanceId),
  );
  const visited = new Set<string>();
  const chains: PlacedPart[][] = [];

  const simpleNeighbors = (id: string): string[] =>
    [...state.neighborsOf(id)].filter((n) => simpleIds.has(n));

  // First trace open chains starting at endpoints (only 1 simple neighbor, other neighbor is a switch/crossover).
  for (const id of simpleIds) {
    if (visited.has(id) || simpleNeighbors(id).length === 2) {
      continue;
    }
    const chain: PlacedPart[] = [];
    let cur: string | undefined = id;
    let prev: string | null = null;
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      const part = state.partById(cur);
      if (part) chain.push(part);
      const next: string | undefined = simpleNeighbors(cur).find((n) => n !== prev);
      prev = cur;
      cur = next;
    }
    if (chain.length >= 6) {
      chains.push(chain);
    }
  }

  // Then trace pure closed simple loops (every node has 2 simple neighbors).
  for (const id of simpleIds) {
    if (visited.has(id)) {
      continue;
    }
    const chain: PlacedPart[] = [];
    let cur: string | undefined = id;
    let prev: string | null = null;
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      const part = state.partById(cur);
      if (part) chain.push(part);
      const next: string | undefined = simpleNeighbors(cur).find((n) => n !== prev);
      prev = cur;
      cur = next;
    }
    if (chain.length >= 8) {
      // Duplicate head pieces at tail so wrap-around U-turns/corners are found cleanly.
      chains.push([...chain, ...chain.slice(0, Math.min(12, chain.length - 1))]);
    }
  }
  return chains;
}

/**
 * O(1) exact 180° U-turn extension:
 * Replaces `[4C + M*S + 4C]` with `[K*S + 4C + M*S + 4C + K*S]` (0.000-stud exact, 0 extra curves!),
 * stretching loop wings wall-to-wall into empty room space and L-arms.
 */
function tryUTurnStretch(
  state: TrackState,
  ctx: SculptContext,
  reserveS: number,
  openTarget: number,
): TrackState | null {
  const availS = Math.max(0, state.remaining('straight-16') - reserveS);
  const maxK = Math.min(14, Math.floor(availS / 2));
  if (maxK < 1) {
    return null;
  }

  const baseCov = ctx.roomField ? roomCoverage(state.parts, ctx.roomField, 68) : 0;
  const targets = ctx.roomField ? uncoveredTargets(state.parts, ctx.roomField, 48, 4) : [];

  interface UTurnCandidate {
    span: PlacedPart[];
    m: number;
    score: number;
  }
  const candidates: UTurnCandidate[] = [];
  const seenKey = new Set<string>();

  for (const chain of simpleChains(state)) {
    for (let i = 0; i + 8 <= chain.length; i += 1) {
      if (
        chain[i].partId !== 'curve-22' ||
        chain[i + 1].partId !== 'curve-22' ||
        chain[i + 2].partId !== 'curve-22' ||
        chain[i + 3].partId !== 'curve-22'
      ) {
        continue;
      }
      let m = 0;
      while (i + 4 + m < chain.length && m <= 10 && chain[i + 4 + m].partId === 'straight-16') {
        m += 1;
      }
      if (i + 8 + m > chain.length) {
        continue;
      }
      if (
        chain[i + 4 + m].partId !== 'curve-22' ||
        chain[i + 5 + m].partId !== 'curve-22' ||
        chain[i + 6 + m].partId !== 'curve-22' ||
        chain[i + 7 + m].partId !== 'curve-22'
      ) {
        continue;
      }
      const span = chain.slice(i, i + 8 + m);
      const uniqueIds = new Set(span.map((p) => p.instanceId));
      if (uniqueIds.size !== span.length) {
        continue;
      }
      const key = [...uniqueIds].sort().join(',');
      if (seenKey.has(key)) {
        continue;
      }
      seenKey.add(key);

      const mid = span[Math.floor(span.length / 2)];
      // Score higher when an uncovered room target sits near/ahead of this U-turn!
      let score = ctx.random() * 10;
      if (targets.length > 0) {
        const minD = targets.reduce((best, t) => Math.min(best, distance(mid, t.cell)), Infinity);
        score += Math.max(0, 320 - minD);
      } else {
        score += m * 4;
      }
      candidates.push({ span, m, score });
    }
  }

  candidates.sort((a, b) => b.score - a.score);

  let bestState: TrackState | null = null;
  let bestGain = -Infinity;

  for (const cand of candidates.slice(0, 8)) {
    if (Date.now() >= ctx.deadline - 30) {
      break;
    }
    const without = state.withoutIds(new Set(cand.span.map((p) => p.instanceId)));
    const exposed = spanExposedPorts(without, cand.span);
    if (exposed.length !== 2) {
      continue;
    }
    // True 180° U-turn: both exposed ports face the EXACT same outward direction!
    if (headingDelta(exposed[0].heading, exposed[1].heading) > 2) {
      continue;
    }
    // Determine turn sign from cross product of exposed[0] heading and vector to exposed[1].
    const rad = (exposed[0].heading * Math.PI) / 180;
    const dx = exposed[1].x - exposed[0].x;
    const dy = exposed[1].y - exposed[0].y;
    const cross = Math.cos(rad) * dy - Math.sin(rad) * dx;
    const sign: 1 | -1 = cross >= 0 ? 1 : -1;

    // Try largest K first so the wing shoots all the way to the wall/obstacle in one shot!
    const kSteps = [...new Set([maxK, Math.floor(maxK * 0.75), Math.floor(maxK * 0.5), 6, 4, 3, 2, 1])].filter(
      (k) => k >= 1 && k <= maxK,
    );
    for (const k of kSteps) {
      const seq: SequenceStep[] = [];
      pushStraights(seq, k);
      pushCurves(seq, 4, sign);
      pushStraights(seq, cand.m);
      pushCurves(seq, 4, sign);
      pushStraights(seq, k);

      const placed = without.trySequence(exposed[0], seq, 'sc', exposed[1]);
      if (!placed || !placed.closedTarget || placed.state.nonSidingOpenPorts().length !== openTarget) {
        continue;
      }
      const newCov = ctx.roomField ? roomCoverage(placed.state.parts, ctx.roomField, 68) : 0;
      const gain = (newCov - baseCov) * 1000 + k * 6;
      if (gain > bestGain && (!ctx.roomField || newCov > baseCov + 0.008 || k >= 2)) {
        bestGain = gain;
        bestState = placed.state;
      }
      break; // Largest valid K for this U-turn found!
    }
  }
  return bestState;
}

/**
 * O(1) exact deep 90° bay on any straight run of length >= 10:
 * Replaces `(10 + M)` straights with `4C(s) + K*S + 4C(-s) + M*S + 4C(-s) + K*S + 4C(s)`,
 * burning 16 curves and pushing up to `80 + 16*K` studs into empty room space!
 */
function tryDeepStraightBay(
  state: TrackState,
  ctx: SculptContext,
  reserveS: number,
  reserveC: number,
  openTarget: number,
): TrackState | null {
  const availS = Math.max(0, state.remaining('straight-16') - reserveS);
  const availC = Math.max(0, state.remaining('curve-22') - reserveC);
  if (availC < 16) {
    return null;
  }
  const runs = colinearStraightRuns(state)
    .filter((r) => r.length >= 10)
    .sort((a, b) => b.length - a.length);
  if (runs.length === 0) {
    return null;
  }

  const baseCov = ctx.roomField ? roomCoverage(state.parts, ctx.roomField, 68) : 0;
  const targets = ctx.roomField ? uncoveredTargets(state.parts, ctx.roomField, 48, 3) : [];
  // Net straights = 2*k - 10, so k <= floor((availS + 10) / 2)!
  const maxK = Math.min(12, Math.floor((availS + 10) / 2));
  if (maxK < 1) {
    return null;
  }

  let bestState: TrackState | null = null;
  let bestGain = -Infinity;

  for (const run of runs.slice(0, 5)) {
    const mChoices = [...new Set([Math.min(4, run.length - 10), Math.min(2, run.length - 10), 0])].filter(
      (m) => m >= 0 && 10 + m <= run.length,
    );
    for (const m of mChoices) {
      const spanLen = 10 + m;
      const from = Math.floor((run.length - spanLen) / 2);
      const span = run.slice(from, from + spanLen);
      const without = state.withoutIds(new Set(span.map((p) => p.instanceId)));
      const exposed = spanExposedPorts(without, span);
      if (exposed.length !== 2) {
        continue;
      }
      // Prefer the side facing the nearest uncovered room target!
      const signs: Array<1 | -1> = [1, -1];
      if (targets.length > 0) {
        const rad = (exposed[0].heading * Math.PI) / 180;
        const near = targets[0].cell;
        const cross = Math.cos(rad) * (near.y - exposed[0].y) - Math.sin(rad) * (near.x - exposed[0].x);
        if (cross < 0) signs.reverse();
      } else if (ctx.random() < 0.5) {
        signs.reverse();
      }

      const kSteps = [...new Set([maxK, Math.floor(maxK * 0.7), 6, 4, 3, 2, 1])].filter(
        (k) => k >= 1 && k <= maxK,
      );
      for (const sign of signs) {
        const other: 1 | -1 = sign === 1 ? -1 : 1;
        for (const k of kSteps) {
          const seq: SequenceStep[] = [];
          pushCurves(seq, 4, sign);
          pushStraights(seq, k);
          pushCurves(seq, 4, other);
          pushStraights(seq, m);
          pushCurves(seq, 4, other);
          pushStraights(seq, k);
          pushCurves(seq, 4, sign);
          const placed = without.trySequence(exposed[0], seq, 'sc', exposed[1]);
          if (!placed || !placed.closedTarget || placed.state.nonSidingOpenPorts().length !== openTarget) {
            continue;
          }
          const newCov = ctx.roomField ? roomCoverage(placed.state.parts, ctx.roomField, 68) : 0;
          const gain = (newCov - baseCov) * 1000 + k * 8 + 16;
          if (gain > bestGain) {
            bestGain = gain;
            bestState = placed.state;
          }
          break;
        }
      }
      if (bestState && bestGain > 60) {
        return bestState;
      }
    }
  }
  return bestState;
}

/**
 * O(1) exact corner peninsula lobe:
 * Replaces `[4C(s) + (5+M)*S]` with `[K*S + 4C(s) + M*S + 4C(s) + (K-5)*S + 4C(-s)]` (K >= 5),
 * launching a `16*K`-stud arm straight out of any 90° corner into an empty room bay!
 */
function tryCornerLobe(
  state: TrackState,
  ctx: SculptContext,
  reserveS: number,
  reserveC: number,
  openTarget: number,
): TrackState | null {
  const availS = Math.max(0, state.remaining('straight-16') - reserveS);
  const availC = Math.max(0, state.remaining('curve-22') - reserveC);
  if (availC < 8) {
    return null;
  }
  const maxK = Math.min(13, Math.floor((availS + 10) / 2));
  if (maxK < 5) {
    return null;
  }

  const baseCov = ctx.roomField ? roomCoverage(state.parts, ctx.roomField, 68) : 0;
  const targets = ctx.roomField ? uncoveredTargets(state.parts, ctx.roomField, 52, 3) : [];
  if (ctx.roomField && targets.length === 0 && availC < 20) {
    return null;
  }

  let bestState: TrackState | null = null;
  let bestGain = -Infinity;
  const seen = new Set<string>();

  for (const chain of simpleChains(state)) {
    for (let i = 0; i + 9 <= chain.length; i += 1) {
      // Check both orientations: [4C + 5S] or [5S + 4C]
      const curvesFirst =
        chain[i].partId === 'curve-22' &&
        chain[i + 1].partId === 'curve-22' &&
        chain[i + 2].partId === 'curve-22' &&
        chain[i + 3].partId === 'curve-22' &&
        chain[i + 4].partId === 'straight-16' &&
        chain[i + 5].partId === 'straight-16' &&
        chain[i + 6].partId === 'straight-16' &&
        chain[i + 7].partId === 'straight-16' &&
        chain[i + 8].partId === 'straight-16';
      const straightsFirst =
        !curvesFirst &&
        chain[i].partId === 'straight-16' &&
        chain[i + 1].partId === 'straight-16' &&
        chain[i + 2].partId === 'straight-16' &&
        chain[i + 3].partId === 'straight-16' &&
        chain[i + 4].partId === 'straight-16' &&
        chain[i + 5].partId === 'curve-22' &&
        chain[i + 6].partId === 'curve-22' &&
        chain[i + 7].partId === 'curve-22' &&
        chain[i + 8].partId === 'curve-22';
      if (!curvesFirst && !straightsFirst) {
        continue;
      }

      const span = chain.slice(i, i + 9);
      const uniqueIds = new Set(span.map((p) => p.instanceId));
      if (uniqueIds.size !== 9) {
        continue;
      }
      const key = [...uniqueIds].sort().join(',');
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);

      const without = state.withoutIds(uniqueIds);
      const exposed = spanExposedPorts(without, span);
      if (exposed.length !== 2) {
        continue;
      }
      // Pick e0 = port connected to the curve end of the span, e1 = port connected to the straight end!
      const curveEndPart = curvesFirst ? span[0] : span[8];
      const curveEndPorts = worldPorts(state.catalog[curveEndPart.partId], curveEndPart);
      const e0Idx = exposed.findIndex((ep) => curveEndPorts.some((cp) => portsConnect(ep, cp)));
      if (e0Idx < 0) {
        continue;
      }
      const e0 = exposed[e0Idx];
      const e1 = exposed[1 - e0Idx];
      // Verify exact 90° turn between e0 and opposite of e1!
      const outHeading = (e1.heading + 180) % 360;
      let sign: 1 | -1 | null = null;
      if (headingDelta((e0.heading + 90) % 360, outHeading) < 2) {
        sign = 1;
      } else if (headingDelta((e0.heading + 270) % 360, outHeading) < 2) {
        sign = -1;
      }
      if (!sign) {
        continue;
      }
      const other: 1 | -1 = sign === 1 ? -1 : 1;

      const kSteps = [...new Set([maxK, Math.floor((maxK + 5) / 2), 8, 6, 5])].filter(
        (k) => k >= 5 && k <= maxK,
      );
      for (const k of kSteps) {
        const seq: SequenceStep[] = [];
        pushStraights(seq, k);
        pushCurves(seq, 4, sign);
        pushCurves(seq, 4, sign);
        pushStraights(seq, k - 5);
        pushCurves(seq, 4, other);
        const placed = without.trySequence(e0, seq, 'sc', e1);
        if (!placed || !placed.closedTarget || placed.state.nonSidingOpenPorts().length !== openTarget) {
          continue;
        }
        const newCov = ctx.roomField ? roomCoverage(placed.state.parts, ctx.roomField, 68) : 0;
        const gain = (newCov - baseCov) * 1000 + k * 6 + 8;
        if (gain > bestGain && (!ctx.roomField || newCov > baseCov + 0.01 || (availC >= 16 && newCov >= baseCov))) {
          bestGain = gain;
          bestState = placed.state;
        }
        break;
      }
    }
  }
  return bestState;
}

/**
 * O(1) exact obstacle-stepping 180° U-turn:
 * Replaces `[5S + 4C(s) + M*S + 4C(s)]` (or reversed) with a long wing that steps ±80 studs sideways
 * (`4C + 4C` S-jog) so a loop can duck cleanly above/below furniture and expand into open room wings!
 */
function trySteppedUTurn(
  state: TrackState,
  ctx: SculptContext,
  reserveS: number,
  reserveC: number,
  openTarget: number,
): TrackState | null {
  const availS = Math.max(0, state.remaining('straight-16') - reserveS);
  const availC = Math.max(0, state.remaining('curve-22') - reserveC);
  if (availC < 8) {
    return null;
  }
  const maxK = Math.min(18, Math.floor((availS + 5) / 2));
  if (maxK < 5) {
    return null;
  }

  const baseCov = ctx.roomField ? roomCoverage(state.parts, ctx.roomField, 68) : 0;
  const targets = ctx.roomField ? uncoveredTargets(state.parts, ctx.roomField, 52, 3) : [];
  if (ctx.roomField && targets.length === 0 && availC < 20) {
    return null;
  }

  let bestState: TrackState | null = null;
  let bestGain = -Infinity;
  const seen = new Set<string>();

  for (const chain of simpleChains(state)) {
    if (Date.now() >= ctx.deadline - 40) {
      break;
    }
    for (let i = 0; i + 13 <= chain.length; i += 1) {
      if (Date.now() >= ctx.deadline - 40) {
        break;
      }
      // Match [5S + 4C + M*S + 4C] OR [4C + M*S + 4C + 5S]
      const tryMatch = (startIsFiveS: boolean): { span: PlacedPart[]; m: number } | null => {
        if (startIsFiveS) {
          for (let k = 0; k < 5; k += 1) if (chain[i + k].partId !== 'straight-16') return null;
          for (let k = 0; k < 4; k += 1) if (chain[i + 5 + k].partId !== 'curve-22') return null;
          let m = 0;
          while (i + 9 + m < chain.length && m <= 10 && chain[i + 9 + m].partId === 'straight-16') m += 1;
          if (i + 13 + m > chain.length) return null;
          for (let k = 0; k < 4; k += 1) if (chain[i + 9 + m + k].partId !== 'curve-22') return null;
          return { span: chain.slice(i, i + 13 + m), m };
        }
        for (let k = 0; k < 4; k += 1) if (chain[i + k].partId !== 'curve-22') return null;
        let m = 0;
        while (i + 4 + m < chain.length && m <= 10 && chain[i + 4 + m].partId === 'straight-16') m += 1;
        if (i + 13 + m > chain.length) return null;
        for (let k = 0; k < 4; k += 1) if (chain[i + 4 + m + k].partId !== 'curve-22') return null;
        for (let k = 0; k < 5; k += 1) if (chain[i + 8 + m + k].partId !== 'straight-16') return null;
        return { span: chain.slice(i, i + 13 + m), m };
      };

      for (const startIsFiveS of [true, false]) {
        const match = tryMatch(startIsFiveS);
        if (!match) continue;
        const { span, m } = match;
        const uniqueIds = new Set(span.map((p) => p.instanceId));
        if (uniqueIds.size !== span.length) continue;
        const key = `${startIsFiveS ? 'S' : 'C'}:${[...uniqueIds].sort().join(',')}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const without = state.withoutIds(uniqueIds);
        const exposed = spanExposedPorts(without, span);
        if (exposed.length !== 2) continue;
        // Pick e0 = port connected to the 5-straight lead-in arm, e1 = port connected to the U-turn exit!
        const leadPart = startIsFiveS ? span[0] : span[span.length - 1];
        const leadPorts = worldPorts(state.catalog[leadPart.partId], leadPart);
        const e0Idx = exposed.findIndex((ep) => leadPorts.some((lp) => portsConnect(ep, lp)));
        if (e0Idx < 0) continue;
        const e0 = exposed[e0Idx];
        const e1 = exposed[1 - e0Idx];
        if (headingDelta(e0.heading, e1.heading) > 2) continue;

        const rad = (e0.heading * Math.PI) / 180;
        const cross = Math.cos(rad) * (e1.y - e0.y) - Math.sin(rad) * (e1.x - e0.x);
        const sign: 1 | -1 = cross >= 0 ? 1 : -1;
        const other: 1 | -1 = sign === 1 ? -1 : 1;

        const variants: Array<{ m2: number; jogFirst: 1 | -1; jogSecond: 1 | -1 }> = [
          { m2: m + 5, jogFirst: sign, jogSecond: other },
        ];
        if (m >= 5) {
          variants.push({ m2: m - 5, jogFirst: other, jogSecond: sign });
        }

        const kSteps = [...new Set([maxK, Math.floor((maxK + 5) / 2), 10, 7, 5])].filter(
          (k) => k >= 5 && k <= maxK,
        );
        for (const v of variants) {
          for (const k of kSteps) {
            if (2 * k + (v.m2 - m) > availS + 5) continue;
            const seq: SequenceStep[] = [];
            pushStraights(seq, k + 5);
            pushCurves(seq, 4, sign);
            pushStraights(seq, v.m2);
            pushCurves(seq, 4, sign);
            pushStraights(seq, k - 5);
            pushCurves(seq, 4, v.jogFirst);
            pushCurves(seq, 4, v.jogSecond);
            const placed = without.trySequence(e0, seq, 'sc', e1);
            if (!placed || !placed.closedTarget || placed.state.nonSidingOpenPorts().length !== openTarget) {
              continue;
            }
            const newCov = ctx.roomField ? roomCoverage(placed.state.parts, ctx.roomField, 68) : 0;
            const gain = (newCov - baseCov) * 1000 + k * 6 + 10;
            if (gain > bestGain && (!ctx.roomField || newCov > baseCov + 0.015)) {
              bestGain = gain;
              bestState = placed.state;
            }
            break;
          }
        }
      }
    }
  }
  return bestState;
}

export function waveStraightRuns(
  state: TrackState,
  ctx: SculptContext,
  reserveCurves = 0,
  maxWaves = 2,
): TrackState {
  let current = state;
  const openTarget = state.nonSidingOpenPorts().length;
  for (let i = 0; i < maxWaves; i += 1) {
    if (current.remaining('curve-22') - reserveCurves < 16 || Date.now() >= ctx.deadline - 40) {
      break;
    }
    const next = tryPureCurveWave(current, ctx, openTarget);
    if (!next) {
      break;
    }
    current = next;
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
      targetParts: Math.max(span.length + 18, 28),
      maxParts: 66,
      reserveStraights: reserveS,
      reserveCurves: reserveC,
      beamWidth: 26,
      maxDepth: 20,
      deadline: Math.min(ctx.deadline - 20, Date.now() + 200),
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
 * Tries BOTH a classic parallel LEGO siding (1 completing curve + up to 8 straights = ~144 studs)
 * and a straight angled spur (up to 9 straights = 144 studs), choosing the longest train-length fit!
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

  const candidates: Array<{ state: TrackState; parallel: boolean; len: number }> = [];

  // Option A: Classic LEGO parallel siding (1 completing curve + up to 8 straights = ~144 studs <= 160 cap)
  if (state.remaining('curve-22') >= 1 && state.remaining('straight-16') >= 2) {
    let cur = state.clone();
    const first = cur.attach('curve-22', parallelCurvePort, live, 'sid');
    if (first && first.free.length === 1 && cur.openPorts.size === openBefore) {
      let head = first.free[0];
      let added = 1;
      const maxS = Math.min(8, cur.remaining('straight-16'));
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
        candidates.push({ state: cur, parallel: true, len: added });
      }
    }
  }

  // Option B: Straight spur (up to 9 straights = 144 studs directly off diverge)
  if (state.remaining('straight-16') >= 2) {
    let cur = state.clone();
    let head = cur.livePort(live);
    let added = 0;
    const maxS = Math.min(9, cur.remaining('straight-16'));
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
      candidates.push({ state: cur, parallel: false, len: added });
    }
  }

  if (candidates.length === 0) {
    return null;
  }
  // Strongly prefer full train-length sidings (6-9 pieces = 96-144 studs) and parallel sidings slightly!
  candidates.sort((a, b) => {
    const scoreA = Math.min(9, a.len) * 10 + (a.parallel ? 4 : 0) + (ctx.random() < 0.5 ? 1 : 0);
    const scoreB = Math.min(9, b.len) * 10 + (b.parallel ? 4 : 0);
    return scoreB - scoreA;
  });
  return candidates[0].state;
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

    let bestGrown: TrackState | null = null;
    let bestAdded = 0;
    for (const { pair } of ranked.slice(0, 18)) {
      for (const swId of [...new Set(queue)]) {
        // NOTE: Prefix MUST NOT start with 'sid' — only the siding track pieces themselves use 'sid'!
        for (const spliced of spliceSwitchOrientations(current, pair, swId, 'psw', ctx)) {
          const grown = growParkingSiding(spliced.state, spliced.diverge, ctx);
          if (grown && grown.nonSidingOpenPorts().length === current.nonSidingOpenPorts().length) {
            const added = grown.parts.length - spliced.state.parts.length;
            if (added > bestAdded) {
              bestAdded = added;
              bestGrown = grown;
            }
            // Stop immediately once we get a full train-length siding (7+ pieces = 112+ studs)!
            if (bestAdded >= 7) {
              break;
            }
          }
        }
        if (bestAdded >= 7) {
          break;
        }
      }
      if (bestAdded >= 7) {
        break;
      }
    }
    if (bestGrown) {
      current = bestGrown;
    } else {
      break;
    }
  }

  return current;
}
