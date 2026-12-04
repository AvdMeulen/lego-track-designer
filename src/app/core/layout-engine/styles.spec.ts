import {
  ALL_LAYOUT_STYLES,
  LayoutStyleId,
  activeStylesOf,
  normalizePreferences,
} from '../../shared/models/track';
import { CITY_TRACKS_BY_ID } from '../catalog/city-tracks';
import { generateLayout } from './generate';
import { routeBetween } from './router';
import { TrackState } from './state';
import { selectStylesForSeed } from './styles';

const RICH_INVENTORY = [
  { partId: 'straight-16', quantity: 58 },
  { partId: 'curve-22', quantity: 97 },
  { partId: 'switch-left', quantity: 2 },
  { partId: 'switch-right', quantity: 2 },
  { partId: 'double-crossover', quantity: 1 },
];

describe('layout styles & preferences', () => {
  it('enables all 6 styles by default and normalizes subsets cleanly', () => {
    const def = normalizePreferences({ targetParkingSpots: 1 }, 4);
    expect(activeStylesOf(def)).toEqual([...ALL_LAYOUT_STYLES]);

    const subset = normalizePreferences(
      { targetParkingSpots: 1, enabledStyles: ['serpentine', 'twin-loops'] },
      4,
    );
    expect(activeStylesOf(subset)).toEqual(['twin-loops', 'serpentine']);

    // Selecting all styles collapses back to undefined ("surprise me")
    const allExplicit = normalizePreferences(
      { targetParkingSpots: 1, enabledStyles: [...ALL_LAYOUT_STYLES] },
      4,
    );
    expect(allExplicit.enabledStyles).toBeUndefined();
    expect(activeStylesOf(allExplicit)).toEqual([...ALL_LAYOUT_STYLES]);
  });

  it('rotates primary style across consecutive seeds for rich inventories', () => {
    const inv = Object.fromEntries(RICH_INVENTORY.map((i) => [i.partId, i.quantity]));
    const prefs = { targetParkingSpots: 2 as const };
    const primaries = [1, 2, 3, 4, 5, 6].map((seed) => selectStylesForSeed(seed, inv, prefs)[0]);
    expect(new Set(primaries).size).toBe(ALL_LAYOUT_STYLES.length);
  });

  it('honors enabledStyles when the user restricts to a single style', () => {
    const style: LayoutStyleId = 'serpentine';
    const layout = generateLayout(
      RICH_INVENTORY,
      { targetParkingSpots: 1, enabledStyles: [style] },
      { seed: 1, timeoutMs: 2500 },
    );
    expect(layout.style).toBe(style);
    expect(layout.score.routeBonus).toBeGreaterThan(0);
    expect(layout.unfinishedPorts).toBe(0);
  });

  it('produces varied styles across seeds when all styles are enabled', () => {
    const seen = new Set<string>();
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      const layout = generateLayout(
        RICH_INVENTORY,
        { targetParkingSpots: 2 },
        { seed, timeoutMs: 2500 },
      );
      expect(layout.score.routeBonus).toBeGreaterThan(0);
      expect(layout.unfinishedPorts).toBe(0);
      if (layout.style) {
        seen.add(layout.style);
      }
    }
    expect(seen.size).toBeGreaterThanOrEqual(4);
  });
});

describe('TrackState & universal router', () => {
  it('closes a clean loop between two ends of an anchor straight with zero open ports', () => {
    const state = new TrackState(
      { 'straight-16': 16, 'curve-22': 24 },
      CITY_TRACKS_BY_ID,
      null,
    );
    const ports = state.place({
      instanceId: 's1',
      partId: 'straight-16',
      label: 1,
      x: 0,
      y: 0,
      rotation: 0,
    });
    expect(ports?.length).toBe(2);
    const closed = routeBetween(state, ports![1], ports![0], {
      profile: 'curvy',
      prefix: 'r',
      minParts: 16,
      maxParts: 36,
      deadline: Date.now() + 1500,
      random: () => 0.5,
    });
    expect(closed).not.toBeNull();
    expect(closed!.openPorts.size).toBe(0);
    expect(closed!.parts.length).toBeGreaterThanOrEqual(17);
  });
});
