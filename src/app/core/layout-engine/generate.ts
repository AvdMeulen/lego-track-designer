import { FloorPlan } from '../../shared/models/floor-plan';
import { CITY_TRACKS_BY_ID } from '../catalog/city-tracks';
import { analyzeLayout, preferenceNotes } from '../layout-analysis/analyze';
import {
  DEFAULT_PREFERENCES,
  GenerationPreferences,
  LayoutStyleId,
  PlacedPart,
  TrackLayout,
} from '../../shared/models/track';
import {
  buildPointToPoint,
  createArchetypeContext,
  runArchetype,
} from './archetypes';
import { openPorts, remainingInventory, unusedItems } from './connections';
import { approachThenFlex, closeWithFlex } from './flex-closer';
import { inventoryMap, rng } from './place';
import { hasPartOverlaps, layoutIsValid, scoreLayout } from './score';
import { buildRoomField, coveredZoneCount, roomCoverage, RoomField } from './state';
import { selectStylesForSeed } from './styles';
import { planTopology } from './topology';

export type GeneratePhase =
  | 'core'
  | 'guides'
  | 'paths'
  | 'switches'
  | 'join'
  | 'crossover'
  | 'routes'
  | 'inflate'
  | 'parking'
  | 'keerlus'
  | 'candidate'
  | 'done';

export interface GeneratePhaseSnapshot {
  phase: GeneratePhase;
  attempt: number;
  layout: TrackLayout;
}

export interface GenerateOptions {
  seed?: number;
  timeoutMs?: number;
  previous?: PlacedPart[];
  floorPlan?: FloorPlan | null;
  onPhase?: (snapshot: GeneratePhaseSnapshot) => void | Promise<void>;
}

interface GenerateStep {
  phase: GeneratePhase;
  attempt: number;
  parts?: PlacedPart[];
  layout?: TrackLayout;
  style?: LayoutStyleId;
}

interface ScoredCandidate {
  layout: TrackLayout;
  isPrimaryStyle: boolean;
}

function finalize(
  parts: PlacedPart[],
  inventory: Record<string, number>,
  prefs: GenerationPreferences,
  message?: string,
  floorPlan?: FloorPlan | null,
  style?: LayoutStyleId,
  roomField?: RoomField | null,
): TrackLayout {
  const catalog = CITY_TRACKS_BY_ID;
  const allowFlex = (inventory['curve-22'] ?? 0) !== 15;
  let ready = parts;
  const leftover = remainingInventory(inventory, parts);
  if (allowFlex && (leftover['flex-track'] ?? 0) > 0) {
    const opens = openPorts(parts, catalog).filter((port) => !port.instanceId.startsWith('sid'));
    if (opens.length === 2) {
      ready =
        approachThenFlex(parts, opens[0], opens[1], inventory, {
          catalog,
          random: () => 0.5,
          deadline: Date.now() + 400,
          seq: 9000,
          floorPlan,
        }) ?? parts;
    }
  }
  const withFlex = closeWithFlex(
    ready,
    catalog,
    remainingInventory(inventory, ready),
    allowFlex,
    floorPlan,
  );
  const labeled = withFlex.map((part, index) => ({ ...part, label: index + 1 }));
  const layout = analyzeLayout(labeled, catalog, unusedItems(inventory, labeled), message, prefs);
  if (style) {
    layout.style = style;
  }
  layout.notes = preferenceNotes(layout, prefs, inventory);
  if (layout.notes.length) {
    layout.message = layout.notes.join(' ');
  }
  layout.score.total = Math.round(scoreLayout(layout, prefs, roomField) * 10) / 10;
  return layout;
}

function previewLayout(
  parts: PlacedPart[],
  inventory: Record<string, number>,
  prefs: GenerationPreferences,
  message: string,
  style?: LayoutStyleId,
  roomField?: RoomField | null,
): TrackLayout {
  const labeled = parts.map((part, index) => ({ ...part, label: index + 1 }));
  const layout = analyzeLayout(labeled, CITY_TRACKS_BY_ID, unusedItems(inventory, labeled), message, prefs);
  if (style) {
    layout.style = style;
  }
  layout.score.total = Math.round(scoreLayout(layout, prefs, roomField) * 10) / 10;
  return layout;
}

function applyPause(clock: { deadline: number }, pause: number | void): void {
  if (typeof pause === 'number' && pause > 0) {
    clock.deadline += pause;
  }
}

function* generateLayoutSteps(
  items: { partId: string; quantity: number }[],
  prefs: GenerationPreferences,
  options: GenerateOptions,
): Generator<GenerateStep, TrackLayout, number | void> {
  const inventory = inventoryMap(items);
  const seed = options.seed ?? 1;
  const clock = { deadline: Date.now() + (options.timeoutMs ?? 4000) };
  const catalog = CITY_TRACKS_BY_ID;
  const floorPlan = options.floorPlan ?? null;
  const roomField = buildRoomField(floorPlan);

  if (Object.values(inventory).every((qty) => !qty)) {
    return finalize([], inventory, prefs, 'layout.noPieces', floorPlan, undefined, roomField);
  }

  const fifteenCurves = (inventory['curve-22'] ?? 0) === 15;
  const plan = planTopology(inventory, prefs);
  const previousKey = options.previous?.length ? poseKey(options.previous) : '';
  const candidates: ScoredCandidate[] = [];

  // Special case: 15 curves or fewer than 16 curves -> open point-to-point route (never close 15 curves).
  if (fifteenCurves || (inventory['curve-22'] ?? 0) < 16) {
    const ctx = createArchetypeContext(
      catalog,
      floorPlan,
      plan,
      rng(seed * 7919 + 1),
      clock.deadline,
      seed,
      1,
      roomField,
    );
    const ptp = buildPointToPoint(inventory, ctx);
    applyPause(clock, yield { phase: 'core', attempt: 1, parts: ptp.parts });
    const layout = finalize(ptp.parts, inventory, prefs, 'layout.pointToPoint', floorPlan, undefined, roomField);
    applyPause(clock, yield { phase: 'candidate', attempt: 1, layout });
    applyPause(clock, yield { phase: 'done', attempt: 1, layout });
    return layout;
  }

  const orderedStyles = selectStylesForSeed(seed, inventory, prefs);
  const primaryStyle = orderedStyles[0];

  // Build attempt schedule:
  // Give the primary style 2 attempts with different seeds/anchors, then try up to 3 other enabled styles
  // (ensuring at least one crossover-native style is included when a double-crossover is in stock!).
  const schedule: LayoutStyleId[] = [];
  if (primaryStyle) {
    schedule.push(primaryStyle, primaryStyle);
    const alts = orderedStyles.slice(1, 4);
    if (
      (inventory['double-crossover'] ?? 0) > 0 &&
      !schedule.includes('twin-loops') &&
      !schedule.includes('double-track')
    ) {
      const xoIdx = alts.findIndex((s) => s === 'twin-loops' || s === 'double-track');
      if (xoIdx > 0) {
        const [xoStyle] = alts.splice(xoIdx, 1);
        alts.unshift(xoStyle);
      } else if (xoIdx < 0) {
        const xoStyle = orderedStyles.find((s) => s === 'twin-loops' || s === 'double-track');
        if (xoStyle && alts.length > 0) {
          alts.pop();
          alts.unshift(xoStyle);
        }
      }
    }
    for (const style of alts) {
      schedule.push(style);
    }
    if (orderedStyles.length === 1) {
      schedule.push(primaryStyle, primaryStyle);
    } else {
      schedule.push(primaryStyle);
    }
  }

  let attempts = 0;
  for (const style of schedule) {
    if (Date.now() >= clock.deadline - 120) {
      break;
    }
    attempts += 1;
    const perAttemptBudget = Math.min(820, Math.max(320, Math.floor((clock.deadline - Date.now()) * 0.42)));
    const attemptDeadline = Math.min(clock.deadline - 80, Date.now() + perAttemptBudget);
    const attemptRandom = rng((seed * 2654435761 + attempts * 9973 + style.length * 31) >>> 0);
    const ctx = createArchetypeContext(
      catalog,
      floorPlan,
      plan,
      attemptRandom,
      attemptDeadline,
      seed,
      attempts,
      roomField,
    );

    const built = runArchetype(style, inventory, ctx);
    if (!built || built.parts.length === 0) {
      continue;
    }

    if (attempts === 1 || candidates.length === 0) {
      applyPause(clock, yield { phase: 'core', attempt: attempts, parts: built.parts, style });
    }

    const layout = finalize(
      built.parts,
      inventory,
      prefs,
      `style.${style}.name`,
      floorPlan,
      style,
      roomField,
    );
    candidates.push({ layout, isPrimaryStyle: style === primaryStyle });
    applyPause(clock, yield { phase: 'candidate', attempt: attempts, layout, style });

    // Early exit once we have a strong, closed, distinct layout in the primary style!
    const primaryStrong =
      style === primaryStyle &&
      layout.score.routeBonus > 0 &&
      layout.unfinishedPorts === 0 &&
      layout.parkingSpots.length === plan.parking &&
      poseKey(layout.parts) !== previousKey &&
      unusedSpecials(layout) === 0 &&
      unusedRigidTrack(layout) <= 36;
    if (primaryStrong && attempts >= 2) {
      break;
    }
  }

  // Always guarantee at least a point-to-point fallback if no closed archetype fit.
  if (candidates.length === 0) {
    const ctx = createArchetypeContext(
      catalog,
      floorPlan,
      plan,
      rng(seed * 31337 + 7),
      Date.now() + 400,
      seed,
      attempts + 1,
      roomField,
    );
    const fallback = buildPointToPoint(inventory, ctx);
    const layout = finalize(
      fallback.parts,
      inventory,
      prefs,
      'layout.pointToPoint',
      floorPlan,
      undefined,
      roomField,
    );
    candidates.push({ layout, isPrimaryStyle: false });
  }

  const best = pickBest(candidates, inventory, fifteenCurves, previousKey, prefs, plan.parking, roomField);
  applyPause(clock, yield { phase: 'done', attempt: Math.max(1, attempts), layout: best, style: best.style });
  return best;
}

function pickBest(
  candidates: ScoredCandidate[],
  inventory: Record<string, number>,
  fifteenCurves: boolean,
  previousKey: string,
  prefs: GenerationPreferences,
  targetParking: number,
  roomField: RoomField | null,
): TrackLayout {
  if (candidates.length === 0) {
    return finalize([], inventory, prefs, 'layout.couldNotPlace');
  }
  const usableRaw = fifteenCurves
    ? candidates.filter((c) => c.layout.score.routeBonus === 0)
    : candidates;
  const noOverlap = usableRaw.filter((c) => !hasPartOverlaps(c.layout));
  const usable = noOverlap.length ? noOverlap : usableRaw;
  const looped = usable.filter((c) => c.layout.score.routeBonus > 0);
  const closedWell = looped.filter((c) => c.layout.unfinishedPorts === 0);
  const parked = closedWell.filter((c) => c.layout.parkingSpots.length === targetParking);
  const preferred = parked.length ? parked : closedWell.length ? closedWell : looped;
  const valid = preferred.filter((c) => layoutIsValid(c.layout, inventory));
  const pool = valid.length
    ? valid
    : preferred.length
      ? preferred
      : closedWell.length
        ? closedWell
        : looped.length
          ? looped
          : usable.length
            ? usable
            : candidates;
  const distinct = previousKey ? pool.filter((c) => poseKey(c.layout.parts) !== previousKey) : pool;
  const ranked = [...(distinct.length ? distinct : pool)];

  // Rank primarily by total creativity+coverage+stock score, with a modest preference
  // for this seed's rotated primary style so consecutive clicks genuinely surprise with varied styles!
  ranked.sort((a, b) => {
    const unf = a.layout.unfinishedPorts - b.layout.unfinishedPorts;
    if (unf !== 0) {
      return unf;
    }
    const park =
      Math.abs(a.layout.parkingSpots.length - targetParking) -
      Math.abs(b.layout.parkingSpots.length - targetParking);
    if (park !== 0) {
      return park;
    }
    const bonusOf = (c: ScoredCandidate): number => {
      if (!c.isPrimaryStyle) {
        return 0;
      }
      if (unusedSpecials(c.layout) >= 2) {
        return 0;
      }
      if (roomField && roomField.zoneCenters.length >= 3) {
        const covered = coveredZoneCount(c.layout.parts, roomField, 60);
        const cov = roomCoverage(c.layout.parts, roomField, 68);
        if (covered < Math.min(3, roomField.zoneCenters.length) || cov < 0.65) {
          return 0;
        }
      }
      // Keep the primary-style bonus strong for variety, but don't let a sparse attempt
      // (leaving >58 rigid pieces unused) override a much richer candidate under CI load.
      return unusedRigidTrack(c.layout) > 58 ? 90 : 210;
    };
    const scoreA = a.layout.score.total + bonusOf(a);
    const scoreB = b.layout.score.total + bonusOf(b);
    return scoreB - scoreA;
  });

  const best = ranked[0].layout;
  if (best.parts.length === 0) {
    best.message = 'layout.couldNotPlace';
  }
  return best;
}

export function generateLayout(
  items: { partId: string; quantity: number }[],
  prefs: GenerationPreferences = DEFAULT_PREFERENCES,
  options: GenerateOptions = {},
): TrackLayout {
  const steps = generateLayoutSteps(items, prefs, options);
  let step = steps.next();
  while (!step.done) {
    step = steps.next(0);
  }
  return step.value;
}

export async function generateLayoutAsync(
  items: { partId: string; quantity: number }[],
  prefs: GenerationPreferences = DEFAULT_PREFERENCES,
  options: GenerateOptions = {},
): Promise<TrackLayout> {
  const inventory = inventoryMap(items);
  const roomField = buildRoomField(options.floorPlan);
  const steps = generateLayoutSteps(items, prefs, options);
  let step = steps.next();
  while (!step.done) {
    const started = Date.now();
    if (options.onPhase) {
      await options.onPhase(toSnapshot(step.value, inventory, prefs, roomField));
    }
    step = steps.next(Date.now() - started);
  }
  return step.value;
}

function toSnapshot(
  step: GenerateStep,
  inventory: Record<string, number>,
  prefs: GenerationPreferences,
  roomField: RoomField | null,
): GeneratePhaseSnapshot {
  if (step.layout) {
    return { phase: step.phase, attempt: step.attempt, layout: step.layout };
  }
  return {
    phase: step.phase,
    attempt: step.attempt,
    layout: previewLayout(step.parts ?? [], inventory, prefs, `phase.${step.phase}`, step.style, roomField),
  };
}

function unusedRigidTrack(layout: TrackLayout): number {
  return layout.unusedInventory
    .filter((item) => item.partId === 'straight-16' || item.partId === 'curve-22')
    .reduce((sum, item) => sum + item.quantity, 0);
}

function unusedSpecials(layout: TrackLayout): number {
  return layout.unusedInventory
    .filter((item) =>
      ['switch-left', 'switch-right', 'double-crossover', 'crossing-90'].includes(item.partId),
    )
    .reduce((sum, item) => sum + item.quantity, 0);
}

function poseKey(parts: PlacedPart[]): string {
  return parts
    .map((part) => `${part.partId}:${Math.round(part.x)}:${Math.round(part.y)}:${Math.round(part.rotation)}`)
    .sort()
    .join('|');
}

export function emptyLayout(): TrackLayout {
  return finalize([], {}, DEFAULT_PREFERENCES, 'layout.noDesign');
}
