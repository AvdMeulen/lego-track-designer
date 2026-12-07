import { CITY_TRACKS_BY_ID } from '../../core/catalog/city-tracks';
import { analyzeLayout } from '../../core/layout-analysis/analyze';
import { openPorts } from '../../core/layout-engine/connections';
import { parkingSidingFixture, reversingLoopFixture } from '../../core/layout-engine/fixtures';
import {
  allFootprints,
  CURVE_ANGLE,
  CURVE_RADIUS,
  curveEnd,
  distance,
  polygonCenter,
  polygonsOverlap,
  transformPolygon,
} from '../../core/layout-engine/geometry';
import { FloorPlan } from '../models/floor-plan';
import { PlacedPart, Point, TrackLayout } from '../models/track';
import { layoutMarks, markPillWidth, PlacedMark } from './mark-layout';

function partCentersOf(parts: PlacedPart[]): Map<string, Point> {
  const map = new Map<string, Point>();
  for (const part of parts) {
    const spec = CITY_TRACKS_BY_ID[part.partId];
    const local =
      spec.category === 'curve'
        ? curveEnd(CURVE_RADIUS, CURVE_ANGLE / 2)
        : spec.category === 'double-crossover'
          ? { x: 0, y: 8 }
          : polygonCenter(spec.footprint);
    map.set(part.instanceId, transformPolygon([local], part)[0]);
  }
  return map;
}

function pillPolygon(mark: PlacedMark): Point[] {
  const hw = mark.pillWidth / 2;
  const hh = mark.pillHeight / 2;
  return [
    { x: mark.pillX - hw, y: mark.pillY - hh },
    { x: mark.pillX + hw, y: mark.pillY - hh },
    { x: mark.pillX + hw, y: mark.pillY + hh },
    { x: mark.pillX - hw, y: mark.pillY + hh },
  ];
}

function overlapsAnyTrack(mark: PlacedMark, parts: PlacedPart[]): boolean {
  const pill = pillPolygon(mark);
  for (const part of parts) {
    const spec = CITY_TRACKS_BY_ID[part.partId];
    for (const local of allFootprints(spec)) {
      const poly = transformPolygon(local, part);
      if (polygonsOverlap(pill, poly, 0)) {
        return true;
      }
    }
  }
  return false;
}

function overlapsAnyBadge(mark: PlacedMark, centers: Map<string, Point>): boolean {
  const hw = mark.pillWidth / 2;
  const hh = mark.pillHeight / 2;
  for (const center of centers.values()) {
    const dx = Math.max(mark.pillX - hw - center.x, 0, center.x - (mark.pillX + hw));
    const dy = Math.max(mark.pillY - hh - center.y, 0, center.y - (mark.pillY + hh));
    if (Math.hypot(dx, dy) < 3.4) {
      return true;
    }
  }
  return false;
}

describe('mark-layout', () => {
  it('places a vertical siding parking pill clear of the siding badge and nearby curves', () => {
    // Reproduces a vertical siding pointing straight up (rotation 270) with a tight parallel track on its right.
    const parts: PlacedPart[] = [
      { instanceId: 'sw1', partId: 'switch-left', label: 1, x: 0, y: 64, rotation: 270 },
      { instanceId: 'sid1', partId: 'straight-16', label: 145, x: 0, y: 16, rotation: 270 },
      { instanceId: 'sid2', partId: 'straight-16', label: 146, x: 0, y: 0, rotation: 270 },
      // Close neighboring track on the right of sid2.
      { instanceId: 'adj1', partId: 'straight-16', label: 38, x: 10, y: 0, rotation: 270 },
    ];
    const layout: TrackLayout = {
      ...analyzeLayout(parts, CITY_TRACKS_BY_ID, [], 'test.vertical'),
      parkingSpots: [{ id: 'p2', endInstanceId: 'sid2', clearLengthStuds: 32, switchInstanceId: 'sw1' }],
      marks: [
        {
          kind: 'parking',
          x: 0,
          y: -16,
          angle: 270,
          text: 'P2',
          partInstanceId: 'sid2',
        },
      ],
    };

    const centers = partCentersOf(parts);
    const placed = layoutMarks({
      layout,
      catalog: CITY_TRACKS_BY_ID,
      partCenters: centers,
      floorPlan: null,
      translate: (key) => key,
    });

    expect(placed.length).toBe(1);
    expect(placed[0].text).toBe('P2');
    expect(placed[0].anchorX).toBeCloseTo(0, 3);
    expect(placed[0].anchorY).toBeCloseTo(-16, 3);
    expect(placed[0].pillY).toBeLessThan(-16);
    expect(overlapsAnyTrack(placed[0], parts)).toBeFalse();
    expect(overlapsAnyBadge(placed[0], centers)).toBeFalse();
  });

  it('upgrades legacy parking marks stored at the inner seam to the open dead-end tip', () => {
    const fixture = parkingSidingFixture();
    // Simulate a legacy saved mark with no partInstanceId/angle and old (part.x, part.y - 7) coords.
    const sidEnd = fixture.parts.find((part) => part.instanceId === fixture.parkingSpots[0].endInstanceId)!;
    const legacy: TrackLayout = {
      ...fixture,
      marks: [
        {
          kind: 'parking',
          x: sidEnd.x,
          y: sidEnd.y - 7,
          text: 'P1',
        },
      ],
    };
    const expectedOpen = openPorts(fixture.parts, CITY_TRACKS_BY_ID).find(
      (port) => port.instanceId === sidEnd.instanceId,
    )!;
    const centers = partCentersOf(fixture.parts);

    const placed = layoutMarks({
      layout: legacy,
      catalog: CITY_TRACKS_BY_ID,
      partCenters: centers,
      floorPlan: null,
      translate: (key) => key,
    });

    expect(placed.length).toBe(1);
    expect(distance({ x: placed[0].anchorX, y: placed[0].anchorY }, expectedOpen)).toBeLessThan(0.5);
    expect(overlapsAnyTrack(placed[0], fixture.parts)).toBeFalse();
    expect(overlapsAnyBadge(placed[0], centers)).toBeFalse();
  });

  it('keeps reverse loop pills and their anchors clear of track pieces and badges', () => {
    const layout = reversingLoopFixture();
    const centers = partCentersOf(layout.parts);
    const placed = layoutMarks({
      layout,
      catalog: CITY_TRACKS_BY_ID,
      partCenters: centers,
      floorPlan: null,
      translate: (key) => (key === 'mark.reverseLoop' ? 'Reverse loop' : key),
    });

    const rev = placed.find((mark) => mark.kind === 'reverse');
    expect(rev).toBeTruthy();
    expect(rev!.pillWidth).toBeGreaterThan(markPillWidth('P1'));
    expect(overlapsAnyTrack(rev!, layout.parts)).toBeFalse();
    expect(overlapsAnyBadge(rev!, centers)).toBeFalse();
    // Leader starts outside the 3.2-stud badge radius so the piece number remains unobstructed.
    const targetPartId = layout.reverseOptions.find((o) => o.kind === 'reversing-loop')!.partIds[0];
    const targetCenter = centers.get(targetPartId)!;
    expect(distance({ x: rev!.anchorX, y: rev!.anchorY }, targetCenter)).toBeGreaterThanOrEqual(3.8);
  });

  it('separates multiple nearby marks so pills never overlap each other or tracks', () => {
    const parts: PlacedPart[] = [
      { instanceId: 's1', partId: 'straight-16', label: 1, x: 0, y: 0, rotation: 0 },
      { instanceId: 's2', partId: 'straight-16', label: 2, x: 0, y: 12, rotation: 0 },
    ];
    const layout: TrackLayout = {
      ...analyzeLayout(parts, CITY_TRACKS_BY_ID, [], 'test.two'),
      marks: [
        { kind: 'parking', x: 16, y: 0, angle: 0, text: 'P1', partInstanceId: 's1' },
        { kind: 'parking', x: 16, y: 12, angle: 0, text: 'P2', partInstanceId: 's2' },
      ],
    };
    const centers = partCentersOf(parts);
    const placed = layoutMarks({
      layout,
      catalog: CITY_TRACKS_BY_ID,
      partCenters: centers,
      floorPlan: null,
      translate: (key) => key,
    });

    expect(placed.length).toBe(2);
    expect(polygonsOverlap(pillPolygon(placed[0]), pillPolygon(placed[1]), 0)).toBeFalse();
    for (const mark of placed) {
      expect(overlapsAnyTrack(mark, parts)).toBeFalse();
      expect(overlapsAnyBadge(mark, centers)).toBeFalse();
    }
  });

  it('prefers placing pills inside the room floor when clear space exists inside', () => {
    const parts: PlacedPart[] = [
      { instanceId: 's1', partId: 'straight-16', label: 1, x: 0, y: 0, rotation: 270 },
    ];
    // Outer wall runs right along y = -18 (just 2 studs past the top open end at y = -16).
    const floorPlan: FloorPlan = {
      id: 'room',
      name: 'Room',
      outer: {
        id: 'outer',
        points: [
          { x: -60, y: -18 },
          { x: 60, y: -18 },
          { x: 60, y: 40 },
          { x: -60, y: 40 },
        ],
      },
      obstacles: [],
    };
    const layout: TrackLayout = {
      ...analyzeLayout(parts, CITY_TRACKS_BY_ID, [], 'test.wall'),
      marks: [{ kind: 'parking', x: 0, y: -16, angle: 270, text: 'P1', partInstanceId: 's1' }],
    };
    const centers = partCentersOf(parts);
    const placed = layoutMarks({
      layout,
      catalog: CITY_TRACKS_BY_ID,
      partCenters: centers,
      floorPlan,
      translate: (key) => key,
    });

    expect(placed.length).toBe(1);
    expect(overlapsAnyTrack(placed[0], parts)).toBeFalse();
    // Stays below the y = -18 wall by sliding cleanly to the left or right of the tip.
    expect(placed[0].pillY - placed[0].pillHeight / 2).toBeGreaterThanOrEqual(-18);
  });
});
