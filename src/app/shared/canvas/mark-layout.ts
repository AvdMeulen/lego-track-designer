import { openPorts } from '../../core/layout-engine/connections';
import {
  allFootprints,
  boundsOf,
  degToRad,
  distance,
  headingDelta,
  polygonsOverlap,
  transformPolygon,
} from '../../core/layout-engine/geometry';
import { distanceToSegment, pointInPolygon } from '../../core/floor-plan/space';
import { FloorPlan } from '../models/floor-plan';
import { LayoutMark, PlacedPart, Point, TrackLayout, TrackPart } from '../models/track';

export const MARK_FONT_SIZE = 4.1;
export const MARK_PILL_HEIGHT = 7.4;
export const MARK_PILL_RADIUS = MARK_PILL_HEIGHT / 2;
const MARK_PILL_MIN_WIDTH = 10.6;
const MARK_PILL_PADDING_X = 5.2;
const BADGE_RADIUS = 3.2;

export interface PlacedMark {
  id: string;
  kind: LayoutMark['kind'];
  text: string;
  anchorX: number;
  anchorY: number;
  pillX: number;
  pillY: number;
  pillWidth: number;
  pillHeight: number;
  pillRadius: number;
  atTrackEnd: boolean;
}

interface Box {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface RigidObstacle {
  kind: 'polygon';
  instanceId: string;
  polygon: Point[];
  box: Box;
}

interface FlexObstacle {
  kind: 'flex';
  instanceId: string;
  path: Point[];
  box: Box;
}

type TrackObstacle = RigidObstacle | FlexObstacle;

interface ResolvedAnchor {
  x: number;
  y: number;
  angle?: number;
  partInstanceId?: string;
  atTrackEnd: boolean;
}

const END_ANGLE_OFFSETS = [0, -25, 25, -50, 50, -75, 75, -95, 95, -120, 120, -150, 150, 180];
const BODY_ANGLE_OFFSETS = [0, -22.5, 22.5, -45, 45, -67.5, 67.5, -90, 90, -112.5, 112.5, -135, 135, -157.5, 157.5, 180];
const END_GAPS = [3.2, 5.5, 8.5, 12, 16, 21, 28, 36, 46];
const BODY_GAPS = [6.5, 9.5, 13, 17, 22, 29, 37, 46];

export function estimateMarkTextWidth(text: string, fontSize = MARK_FONT_SIZE): number {
  let width = 0;
  for (const ch of text) {
    if ('ilIjt1.,:!| '.includes(ch)) {
      width += fontSize * 0.4;
    } else if ('WMwm@%'.includes(ch)) {
      width += fontSize * 0.88;
    } else if (ch >= 'A' && ch <= 'Z') {
      width += fontSize * 0.7;
    } else if (ch >= '0' && ch <= '9') {
      width += fontSize * 0.64;
    } else {
      width += fontSize * 0.6;
    }
  }
  return width;
}

export function markPillWidth(text: string): number {
  const raw = estimateMarkTextWidth(text, MARK_FONT_SIZE) + MARK_PILL_PADDING_X;
  return Math.max(MARK_PILL_MIN_WIDTH, Math.ceil(raw * 10) / 10);
}

export function layoutMarks(input: {
  layout: TrackLayout;
  catalog: Record<string, TrackPart>;
  partCenters: ReadonlyMap<string, Point>;
  floorPlan: FloorPlan | null;
  translate: (key: string) => string;
}): PlacedMark[] {
  const { layout, catalog, partCenters, floorPlan, translate } = input;
  if (!layout.marks.length) {
    return [];
  }

  const obstacles = buildTrackObstacles(layout.parts, catalog);
  const badges = Array.from(partCenters.entries()).map(([instanceId, point]) => ({
    instanceId,
    x: point.x,
    y: point.y,
  }));
  const needsLegacyLookup = layout.marks.some((mark) => !mark.partInstanceId);
  const cachedOpens = needsLegacyLookup ? openPorts(layout.parts, catalog) : [];

  const placedBoxes: Box[] = [];
  const results: PlacedMark[] = [];

  layout.marks.forEach((mark, index) => {
    const label = translate(mark.text);
    const pillWidth = markPillWidth(label);
    const pillHeight = MARK_PILL_HEIGHT;
    const hw = pillWidth / 2;
    const hh = pillHeight / 2;
    const anchor = resolveAnchor(mark, layout, partCenters, cachedOpens);

    const baseAngle = anchor.angle ?? -90;
    const angleOffsets = anchor.atTrackEnd ? END_ANGLE_OFFSETS : BODY_ANGLE_OFFSETS;
    const gaps = anchor.atTrackEnd ? END_GAPS : BODY_GAPS;

    let best: {
      score: number;
      pillX: number;
      pillY: number;
      anchorX: number;
      anchorY: number;
    } | null = null;

    for (const gap of gaps) {
      for (const offset of angleOffsets) {
        const angle = baseAngle + offset;
        const rad = degToRad(angle);
        const ux = Math.cos(rad);
        const uy = Math.sin(rad);
        const halfExtent = rayBoxHalfExtent(ux, uy, hw, hh);
        const pillX = anchor.x + ux * (gap + halfExtent);
        const pillY = anchor.y + uy * (gap + halfExtent);
        const leaderStart = computeLeaderStart(anchor, { x: pillX, y: pillY }, halfExtent);
        const pillEdge = { x: pillX - ux * halfExtent, y: pillY - uy * halfExtent };

        const score = scoreCandidate({
          pillX,
          pillY,
          hw,
          hh,
          gap,
          angleDiff: anchor.angle !== undefined ? headingDelta(angle, anchor.angle) : Math.abs(offset),
          hasPreferredAngle: anchor.angle !== undefined,
          leaderStart,
          pillEdge,
          anchor,
          obstacles,
          badges,
          placedBoxes,
          floorPlan,
        });

        if (!best || score < best.score) {
          best = {
            score,
            pillX,
            pillY,
            anchorX: leaderStart.x,
            anchorY: leaderStart.y,
          };
        }
      }
      // Early exit once we have a completely clean, near-anchor spot inside the room.
      if (best && best.score < 85 && gap >= gaps[1]) {
        break;
      }
    }

    const chosen = best ?? {
      pillX: anchor.x,
      pillY: anchor.y - hh - 4,
      anchorX: anchor.x,
      anchorY: anchor.y,
    };

    placedBoxes.push({
      minX: chosen.pillX - hw,
      minY: chosen.pillY - hh,
      maxX: chosen.pillX + hw,
      maxY: chosen.pillY + hh,
    });

    results.push({
      id: `${index}-${mark.kind}-${mark.text}`,
      kind: mark.kind,
      text: label,
      anchorX: chosen.anchorX,
      anchorY: chosen.anchorY,
      pillX: chosen.pillX,
      pillY: chosen.pillY,
      pillWidth,
      pillHeight,
      pillRadius: MARK_PILL_RADIUS,
      atTrackEnd: anchor.atTrackEnd,
    });
  });

  return results;
}

function buildTrackObstacles(parts: PlacedPart[], catalog: Record<string, TrackPart>): TrackObstacle[] {
  const obstacles: TrackObstacle[] = [];
  for (const part of parts) {
    if (part.flexPath && part.flexPath.length >= 2) {
      const raw = boundsOf(part.flexPath);
      obstacles.push({
        kind: 'flex',
        instanceId: part.instanceId,
        path: part.flexPath,
        box: {
          minX: raw.minX - 4.2,
          minY: raw.minY - 4.2,
          maxX: raw.maxX + 4.2,
          maxY: raw.maxY + 4.2,
        },
      });
      continue;
    }
    const spec = catalog[part.partId];
    if (!spec) {
      continue;
    }
    for (const localPoly of allFootprints(spec)) {
      const polygon = transformPolygon(localPoly, part);
      obstacles.push({
        kind: 'polygon',
        instanceId: part.instanceId,
        polygon,
        box: boundsOf(polygon),
      });
    }
  }
  return obstacles;
}

function resolveAnchor(
  mark: LayoutMark,
  layout: TrackLayout,
  partCenters: ReadonlyMap<string, Point>,
  opens: ReturnType<typeof openPorts>,
): ResolvedAnchor {
  const atTrackEnd = mark.kind === 'parking' || mark.kind === 'unfinished';
  if (mark.partInstanceId) {
    return {
      x: mark.x,
      y: mark.y,
      angle: mark.angle,
      partInstanceId: mark.partInstanceId,
      atTrackEnd,
    };
  }

  // Upgrade legacy stored/imported layouts that lack partInstanceId/angle.
  if (mark.kind === 'parking') {
    const match = /^P(\d+)$/.exec(mark.text);
    const spotIndex = match ? Number(match[1]) - 1 : -1;
    const spot = layout.parkingSpots[spotIndex];
    if (spot) {
      const openPort = opens.find((port) => port.instanceId === spot.endInstanceId);
      if (openPort) {
        return {
          x: openPort.x,
          y: openPort.y,
          angle: openPort.heading,
          partInstanceId: spot.endInstanceId,
          atTrackEnd: true,
        };
      }
      const center = partCenters.get(spot.endInstanceId);
      if (center) {
        return {
          x: center.x,
          y: center.y,
          partInstanceId: spot.endInstanceId,
          atTrackEnd: false,
        };
      }
    }
  }

  if (mark.kind === 'unfinished' && opens.length) {
    const legacyTarget = { x: mark.x, y: mark.y + 6 };
    let nearest = opens[0];
    let nearestDist = distance(legacyTarget, nearest);
    for (const port of opens) {
      const d = distance(legacyTarget, port);
      if (d < nearestDist) {
        nearest = port;
        nearestDist = d;
      }
    }
    if (nearestDist <= 14) {
      return {
        x: nearest.x,
        y: nearest.y,
        angle: nearest.heading,
        partInstanceId: nearest.instanceId,
        atTrackEnd: true,
      };
    }
  }

  if (mark.kind === 'reverse') {
    const expectedKind = mark.text === 'mark.wye' ? 'wye' : 'reversing-loop';
    const option = layout.reverseOptions.find((item) => item.kind === expectedKind);
    const partId = option?.partIds[0];
    const center = partId ? partCenters.get(partId) : undefined;
    if (partId && center) {
      return {
        x: center.x,
        y: center.y,
        partInstanceId: partId,
        atTrackEnd: false,
      };
    }
  }

  if (mark.kind === 'flex') {
    const legacyTarget = { x: mark.x, y: mark.y + 7 };
    let bestPart: PlacedPart | null = null;
    let bestDist = Infinity;
    for (const part of layout.parts) {
      if (part.partId !== 'flex-track') {
        continue;
      }
      const center = partCenters.get(part.instanceId) ?? part;
      const d = distance(legacyTarget, center);
      if (d < bestDist) {
        bestDist = d;
        bestPart = part;
      }
    }
    if (bestPart && bestDist <= 16) {
      const center = partCenters.get(bestPart.instanceId) ?? bestPart;
      return {
        x: center.x,
        y: center.y,
        partInstanceId: bestPart.instanceId,
        atTrackEnd: false,
      };
    }
  }

  return {
    x: mark.x,
    y: mark.y,
    angle: mark.angle,
    atTrackEnd,
  };
}

function rayBoxHalfExtent(ux: number, uy: number, hw: number, hh: number): number {
  const rx = Math.abs(ux) > 1e-6 ? hw / Math.abs(ux) : Infinity;
  const ry = Math.abs(uy) > 1e-6 ? hh / Math.abs(uy) : Infinity;
  return Math.min(rx, ry);
}

function computeLeaderStart(anchor: ResolvedAnchor, pillCenter: Point, halfExtent: number): Point {
  if (anchor.atTrackEnd) {
    return { x: anchor.x, y: anchor.y };
  }
  const dx = pillCenter.x - anchor.x;
  const dy = pillCenter.y - anchor.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) {
    return { x: anchor.x, y: anchor.y };
  }
  const push = Math.min(4.2, Math.max(0, len - halfExtent - 0.6));
  return {
    x: anchor.x + (dx / len) * push,
    y: anchor.y + (dy / len) * push,
  };
}

function scoreCandidate(ctx: {
  pillX: number;
  pillY: number;
  hw: number;
  hh: number;
  gap: number;
  angleDiff: number;
  hasPreferredAngle: boolean;
  leaderStart: Point;
  pillEdge: Point;
  anchor: ResolvedAnchor;
  obstacles: TrackObstacle[];
  badges: { instanceId: string; x: number; y: number }[];
  placedBoxes: Box[];
  floorPlan: FloorPlan | null;
}): number {
  const {
    pillX,
    pillY,
    hw,
    hh,
    gap,
    angleDiff,
    hasPreferredAngle,
    leaderStart,
    pillEdge,
    anchor,
    obstacles,
    badges,
    placedBoxes,
    floorPlan,
  } = ctx;

  let penalty = gap * 3.2 + (hasPreferredAngle ? (angleDiff / 180) * 18 : (angleDiff / 180) * 4);

  const hardMargin = 1.6;
  const softMargin = 2.8;
  const hardBox: Box = {
    minX: pillX - hw - hardMargin,
    minY: pillY - hh - hardMargin,
    maxX: pillX + hw + hardMargin,
    maxY: pillY + hh + hardMargin,
  };
  const softBox: Box = {
    minX: pillX - hw - softMargin,
    minY: pillY - hh - softMargin,
    maxX: pillX + hw + softMargin,
    maxY: pillY + hh + softMargin,
  };
  const hardPoly = boxPolygon(hardBox);
  const softPoly = boxPolygon(softBox);

  // 1. Track piece footprints (hard collision + gentle breathing room).
  for (const obstacle of obstacles) {
    if (!boxesOverlap(softBox, obstacle.box)) {
      continue;
    }
    if (boxesOverlap(hardBox, obstacle.box) && hitsObstacle(hardBox, hardPoly, obstacle, hardMargin)) {
      penalty += 10_000;
      continue;
    }
    if (hitsObstacle(softBox, softPoly, obstacle, softMargin)) {
      penalty += 35;
    }
  }

  // 2. Piece number badges (pill overlap + leader crossing).
  const pillBox: Box = {
    minX: pillX - hw,
    minY: pillY - hh,
    maxX: pillX + hw,
    maxY: pillY + hh,
  };
  for (const badge of badges) {
    const distToPill = pointToBoxDistance(badge, pillBox);
    if (distToPill < BADGE_RADIUS + 2.0) {
      penalty += 20_000;
    }
    const distToLeader = distanceToSegment(badge, leaderStart, pillEdge);
    if (distToLeader < BADGE_RADIUS + 0.9) {
      penalty += 500;
    }
  }

  // 3. Previously placed mark pills.
  const pillMargin = 2.2;
  const paddedPill: Box = {
    minX: pillBox.minX - pillMargin,
    minY: pillBox.minY - pillMargin,
    maxX: pillBox.maxX + pillMargin,
    maxY: pillBox.maxY + pillMargin,
  };
  for (const other of placedBoxes) {
    if (boxesOverlap(paddedPill, other)) {
      penalty += 15_000;
    }
  }

  // 4. Discourage leader lines cutting across other track pieces.
  for (const t of [0.25, 0.5, 0.75]) {
    const sample = {
      x: leaderStart.x + (pillEdge.x - leaderStart.x) * t,
      y: leaderStart.y + (pillEdge.y - leaderStart.y) * t,
    };
    for (const obstacle of obstacles) {
      if (!anchor.atTrackEnd && obstacle.instanceId === anchor.partInstanceId) {
        continue;
      }
      if (!pointInBox(sample, obstacle.box)) {
        continue;
      }
      if (pointHitsObstacle(sample, obstacle)) {
        penalty += 350;
        break;
      }
    }
  }

  // 5. Soft preference for staying inside the room floor and outside furniture.
  if (floorPlan) {
    const samples: Point[] = [
      { x: pillX, y: pillY },
      { x: pillBox.minX, y: pillBox.minY },
      { x: pillBox.maxX, y: pillBox.minY },
      { x: pillBox.maxX, y: pillBox.maxY },
      { x: pillBox.minX, y: pillBox.maxY },
    ];
    for (const pt of samples) {
      if (!pointInPolygon(pt, floorPlan.outer.points, true)) {
        penalty += 28;
      }
      for (const obstacle of floorPlan.obstacles) {
        if (pointInPolygon(pt, obstacle.points, false)) {
          penalty += 40;
          break;
        }
      }
    }
  }

  return penalty;
}

function boxPolygon(box: Box): Point[] {
  return [
    { x: box.minX, y: box.minY },
    { x: box.maxX, y: box.minY },
    { x: box.maxX, y: box.maxY },
    { x: box.minX, y: box.maxY },
  ];
}

function boxesOverlap(a: Box, b: Box): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
}

function pointInBox(point: Point, box: Box): boolean {
  return point.x >= box.minX && point.x <= box.maxX && point.y >= box.minY && point.y <= box.maxY;
}

function pointToBoxDistance(point: Point, box: Box): number {
  const dx = Math.max(box.minX - point.x, 0, point.x - box.maxX);
  const dy = Math.max(box.minY - point.y, 0, point.y - box.maxY);
  return Math.hypot(dx, dy);
}

function hitsObstacle(box: Box, boxPoly: Point[], obstacle: TrackObstacle, margin: number): boolean {
  if (obstacle.kind === 'polygon') {
    return polygonsOverlap(boxPoly, obstacle.polygon, 0);
  }
  const threshold = 4 + margin;
  const corners = boxPolygon(box);
  const center = { x: (box.minX + box.maxX) / 2, y: (box.minY + box.maxY) / 2 };
  for (let i = 0; i < obstacle.path.length - 1; i += 1) {
    const a = obstacle.path[i];
    const b = obstacle.path[i + 1];
    if (
      pointToBoxDistance(a, box) < threshold ||
      pointToBoxDistance(b, box) < threshold ||
      distanceToSegment(center, a, b) < threshold ||
      corners.some((corner) => distanceToSegment(corner, a, b) < threshold)
    ) {
      return true;
    }
  }
  return false;
}

function pointHitsObstacle(point: Point, obstacle: TrackObstacle): boolean {
  if (obstacle.kind === 'polygon') {
    return pointInPolygon(point, obstacle.polygon, true);
  }
  for (let i = 0; i < obstacle.path.length - 1; i += 1) {
    if (distanceToSegment(point, obstacle.path[i], obstacle.path[i + 1]) <= 4.1) {
      return true;
    }
  }
  return false;
}
