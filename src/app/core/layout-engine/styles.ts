import {
  ALL_LAYOUT_STYLES,
  GenerationPreferences,
  LayoutStyleId,
  activeStylesOf,
} from '../../shared/models/track';

export interface LayoutStyleMeta {
  id: LayoutStyleId;
  labelKey: string;
  hintKey: string;
  /** Can this style shine with the given inventory? */
  fitness: (inventory: Record<string, number>, prefs: GenerationPreferences) => number;
}

function switchesOf(inv: Record<string, number>): number {
  return (inv['switch-left'] ?? 0) + (inv['switch-right'] ?? 0);
}

export const LAYOUT_STYLE_META: Record<LayoutStyleId, LayoutStyleMeta> = {
  'double-track': {
    id: 'double-track',
    labelKey: 'style.double-track.name',
    hintKey: 'style.double-track.hint',
    fitness: (inv, prefs) => {
      const c = inv['curve-22'] ?? 0;
      const xo = inv['double-crossover'] ?? 0;
      const sw = switchesOf(inv);
      if (c < 28 || (xo === 0 && sw - prefs.targetParkingSpots < 2)) {
        return 0;
      }
      return xo > 0 ? 1.2 : 0.9;
    },
  },
  'twin-loops': {
    id: 'twin-loops',
    labelKey: 'style.twin-loops.name',
    hintKey: 'style.twin-loops.hint',
    fitness: (inv) => {
      const c = inv['curve-22'] ?? 0;
      const xo = inv['double-crossover'] ?? 0;
      const cr = inv['crossing-90'] ?? 0;
      if (c < 28 || (xo === 0 && cr === 0)) {
        return 0;
      }
      return 1.2;
    },
  },
  serpentine: {
    id: 'serpentine',
    labelKey: 'style.serpentine.name',
    hintKey: 'style.serpentine.hint',
    fitness: (inv) => {
      const c = inv['curve-22'] ?? 0;
      if (c < 16) {
        return 0.5;
      }
      return c >= 24 ? 1.15 : 0.9;
    },
  },
  'split-corridors': {
    id: 'split-corridors',
    labelKey: 'style.split-corridors.name',
    hintKey: 'style.split-corridors.hint',
    fitness: (inv, prefs) => {
      const c = inv['curve-22'] ?? 0;
      const sw = switchesOf(inv);
      if (c < 20 || sw - prefs.targetParkingSpots < 2) {
        return 0;
      }
      return 1.15;
    },
  },
  'reversing-branch': {
    id: 'reversing-branch',
    labelKey: 'style.reversing-branch.name',
    hintKey: 'style.reversing-branch.hint',
    fitness: (inv, prefs) => {
      const c = inv['curve-22'] ?? 0;
      const sw = switchesOf(inv);
      if (c < 24) {
        return 0;
      }
      if (prefs.targetParkingSpots === 0 && sw >= 1) {
        return 1.15;
      }
      return c >= 32 ? 1.0 : 0.5;
    },
  },
  'station-yard': {
    id: 'station-yard',
    labelKey: 'style.station-yard.name',
    hintKey: 'style.station-yard.hint',
    fitness: (inv, prefs) => {
      const c = inv['curve-22'] ?? 0;
      const s = inv['straight-16'] ?? 0;
      const sw = switchesOf(inv);
      const xo = inv['double-crossover'] ?? 0;
      if (c < 16 || s < 6 || (sw === 0 && xo === 0)) {
        return 0;
      }
      if (prefs.targetParkingSpots > 0 && sw >= 1) {
        return 1.25;
      }
      return sw >= 2 || xo > 0 ? 0.95 : 0;
    },
  },
};

/**
 * Pick an ordered list of styles to try for a given seed.
 * Consecutive seeds rotate the primary style so every click surprises the user.
 */
export function selectStylesForSeed(
  seed: number,
  inventory: Record<string, number>,
  prefs: GenerationPreferences,
): LayoutStyleId[] {
  const enabled = activeStylesOf(prefs);
  const scored = enabled
    .map((id) => ({ id, fit: LAYOUT_STYLE_META[id].fitness(inventory, prefs) }))
    .filter((item) => item.fit > 0);
  const pool = scored.length > 0 ? scored.map((item) => item.id) : [...enabled];
  if (pool.length <= 1) {
    return pool;
  }
  // Rotate starting style deterministically by seed so seeds 1..6 visit all 6 styles.
  const start = ((Math.abs(Math.floor(seed)) - 1) % pool.length + pool.length) % pool.length;
  const rotated = [...pool.slice(start), ...pool.slice(0, start)];
  // Make sure the rotated order stays within enabled styles and covers fallback options.
  return rotated.filter((id, idx) => rotated.indexOf(id) === idx);
}

export function isValidStyle(id: string | undefined): id is LayoutStyleId {
  return !!id && (ALL_LAYOUT_STYLES as readonly string[]).includes(id);
}
