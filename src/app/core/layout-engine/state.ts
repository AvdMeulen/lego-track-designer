import { FloorPlan } from '../../shared/models/floor-plan';
import { Connection, PlacedPart, Point, TrackPart } from '../../shared/models/track';
import {
  distanceToFloorEdge,
  floorBounds,
  placementHitsRoom,
  pointInPolygon,
  seedInsideFloor,
} from '../floor-plan/space';
import {
  allFootprints,
  attachPart,
  boundsOf,
  distance,
  polygonsOverlap,
  portsConnect,
  transformPolygon,
  WorldPort,
  worldPorts,
} from './geometry';

export interface AABB {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface SequenceStep {
  partId: string;
  portId?: string;
}

export interface RoomCell {
  x: number;
  y: number;
  clearance: number;
  zone: number;
}

export interface RoomField {
  plan: FloorPlan;
  bounds: AABB;
  cells: RoomCell[];
  zoneCenters: Point[];
  spaciousAnchors: RoomCell[];
}

function aabbFromPolys(polys: Point[][]): AABB {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const poly of polys) {
    for (const p of poly) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
  }
  return { minX, minY, maxX, maxY };
}

function aabbOverlap(a: AABB, b: AABB, margin = 0.25): boolean {
  return !(
    a.maxX - margin < b.minX ||
    b.maxX - margin < a.minX ||
    a.maxY - margin < b.minY ||
    b.maxY - margin < a.minY
  );
}

export function portKey(instanceId: string, portId: string): string {
  return `${instanceId}:${portId}`;
}

/**
 * Fast incremental track state with cached world polygons, AABB culling,
 * O(openPorts) connection tracking, and cheap cloning/rollback.
 */
export class TrackState {
  readonly catalog: Record<string, TrackPart>;
  readonly floorPlan: FloorPlan | null;
  parts: PlacedPart[] = [];
  private polys: Point[][][] = [];
  private aabbs: AABB[] = [];
  private idIndex = new Map<string, number>();
  private neighbors = new Map<string, Set<string>>();
  openPorts = new Map<string, WorldPort>();
  connections: Connection[] = [];
  stock: Record<string, number>;
  seq: number;

  constructor(
    inventory: Record<string, number>,
    catalog: Record<string, TrackPart>,
    floorPlan?: FloorPlan | null,
    seq = 1,
  ) {
    this.catalog = catalog;
    this.floorPlan = floorPlan ?? null;
    this.stock = { ...inventory };
    this.seq = seq;
  }

  clone(): TrackState {
    const copy = new TrackState(this.stock, this.catalog, this.floorPlan, this.seq);
    copy.parts = [...this.parts];
    copy.polys = [...this.polys];
    copy.aabbs = [...this.aabbs];
    copy.idIndex = new Map(this.idIndex);
    copy.neighbors = new Map();
    for (const [k, set] of this.neighbors) {
      copy.neighbors.set(k, new Set(set));
    }
    copy.openPorts = new Map(this.openPorts);
    copy.connections = [...this.connections];
    return copy;
  }

  nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}${this.seq}`;
  }

  remaining(partId: string): number {
    return this.stock[partId] ?? 0;
  }

  remainingRigid(): number {
    return (this.stock['straight-16'] ?? 0) + (this.stock['curve-22'] ?? 0);
  }

  openPortList(): WorldPort[] {
    return [...this.openPorts.values()];
  }

  nonSidingOpenPorts(): WorldPort[] {
    const out: WorldPort[] = [];
    for (const port of this.openPorts.values()) {
      if (!port.instanceId.startsWith('sid')) {
        out.push(port);
      }
    }
    return out;
  }

  livePort(port: WorldPort): WorldPort | undefined {
    return this.openPorts.get(portKey(port.instanceId, port.id));
  }

  neighborsOf(instanceId: string): Set<string> {
    return this.neighbors.get(instanceId) ?? new Set<string>();
  }

  partById(instanceId: string): PlacedPart | undefined {
    const idx = this.idIndex.get(instanceId);
    return idx != null ? this.parts[idx] : undefined;
  }

  /** Fast AABB + SAT collision & room check without mutating state. */
  canPlace(candidate: PlacedPart, ignoreIds?: Iterable<string>): boolean {
    if ((this.stock[candidate.partId] ?? 0) <= 0) {
      return false;
    }
    const spec = this.catalog[candidate.partId];
    if (!spec) {
      return false;
    }
    if (this.floorPlan && placementHitsRoom(candidate, this.catalog, this.floorPlan)) {
      return false;
    }
    const candPolys = allFootprints(spec).map((fp) => transformPolygon(fp, candidate));
    const candBox = aabbFromPolys(candPolys);

    let ignore: Set<string> | null = null;
    if (ignoreIds) {
      ignore = ignoreIds instanceof Set ? ignoreIds : new Set(ignoreIds);
    }

    for (let i = 0; i < this.parts.length; i += 1) {
      const other = this.parts[i];
      if (other.instanceId === candidate.instanceId) {
        continue;
      }
      if (ignore && ignore.has(other.instanceId)) {
        continue;
      }
      if (!aabbOverlap(candBox, this.aabbs[i])) {
        continue;
      }
      const otherPolys = this.polys[i];
      for (const poly of candPolys) {
        for (const otherPoly of otherPolys) {
          if (polygonsOverlap(poly, otherPoly)) {
            return false;
          }
        }
      }
    }
    return true;
  }

  /** Place a part directly (caller may pass ignoreIds for ports being connected). */
  place(candidate: PlacedPart, ignoreIds?: Iterable<string>): WorldPort[] | null {
    if (!this.canPlace(candidate, ignoreIds)) {
      return null;
    }
    const spec = this.catalog[candidate.partId];
    const candPolys = allFootprints(spec).map((fp) => transformPolygon(fp, candidate));
    const candBox = aabbFromPolys(candPolys);

    const idx = this.parts.length;
    this.parts.push(candidate);
    this.polys.push(candPolys);
    this.aabbs.push(candBox);
    this.idIndex.set(candidate.instanceId, idx);
    this.neighbors.set(candidate.instanceId, new Set());
    this.stock[candidate.partId] = (this.stock[candidate.partId] ?? 0) - 1;

    const ports = worldPorts(spec, candidate);
    const free: WorldPort[] = [];
    for (const port of ports) {
      let matched: WorldPort | null = null;
      for (const existing of this.openPorts.values()) {
        if (existing.instanceId === candidate.instanceId) {
          continue;
        }
        if (portsConnect(port, existing)) {
          matched = existing;
          break;
        }
      }
      if (matched) {
        this.openPorts.delete(portKey(matched.instanceId, matched.id));
        this.connections.push({
          fromInstanceId: matched.instanceId,
          fromPortId: matched.id,
          toInstanceId: port.instanceId,
          toPortId: port.id,
        });
        this.neighbors.get(matched.instanceId)?.add(port.instanceId);
        this.neighbors.get(port.instanceId)?.add(matched.instanceId);
      } else {
        this.openPorts.set(portKey(port.instanceId, port.id), port);
        free.push(port);
      }
    }
    return free;
  }

  /** Build a candidate pose attached to targetPort, check collision, and commit. */
  attach(
    partId: string,
    localPortId: string,
    target: WorldPort,
    prefix: string,
    extraIgnore?: Iterable<string>,
  ): { part: PlacedPart; free: WorldPort[] } | null {
    if ((this.stock[partId] ?? 0) <= 0) {
      return null;
    }
    const spec = this.catalog[partId];
    if (!spec) {
      return null;
    }
    const pose = attachPart(spec, localPortId, target);
    const candidate: PlacedPart = {
      instanceId: this.nextId(prefix),
      partId,
      label: 1,
      ...pose,
    };
    const ignore = new Set<string>([target.instanceId]);
    for (const n of this.neighborsOf(target.instanceId)) {
      ignore.add(n);
    }
    if (extraIgnore) {
      for (const id of extraIgnore) {
        ignore.add(id);
      }
    }
    // Also ignore any other open port's owner that this candidate directly snaps to!
    const candPorts = worldPorts(spec, candidate);
    for (const cp of candPorts) {
      for (const open of this.openPorts.values()) {
        if (portsConnect(cp, open)) {
          ignore.add(open.instanceId);
          for (const n of this.neighborsOf(open.instanceId)) {
            ignore.add(n);
          }
        }
      }
    }
    const free = this.place(candidate, ignore);
    return free ? { part: candidate, free } : null;
  }

  /**
   * Atomically attach a 2-port sequence starting from `start`.
   * Returns a cloned state with the sequence attached (or null on failure).
   */
  trySequence(
    start: WorldPort,
    sequence: SequenceStep[],
    prefix: string,
    targetToClose?: WorldPort | null,
  ): { state: TrackState; head: WorldPort; closedTarget: boolean } | null {
    const next = this.clone();
    let head = next.livePort(start);
    if (!head) {
      return null;
    }
    const extraIgnore = targetToClose ? [targetToClose.instanceId] : [];
    for (const step of sequence) {
      const spec = next.catalog[step.partId];
      if (!spec) {
        return null;
      }
      const localPort = step.portId ?? spec.ports[0].id;
      const placed = next.attach(step.partId, localPort, head, prefix, extraIgnore);
      if (!placed) {
        return null;
      }
      if (targetToClose && !next.livePort(targetToClose)) {
        return { state: next, head: placed.free[0] ?? head, closedTarget: true };
      }
      if (placed.free.length === 0) {
        return { state: next, head, closedTarget: targetToClose ? !next.livePort(targetToClose) : false };
      }
      head = placed.free[0];
      if (targetToClose && portsConnect(head, targetToClose)) {
        return { state: next, head, closedTarget: true };
      }
    }
    const closed = targetToClose ? !next.livePort(targetToClose) || portsConnect(head, targetToClose) : false;
    return { state: next, head, closedTarget: closed };
  }

  /** Rebuild a TrackState from an existing PlacedPart[] (e.g. after removing a span for sculpting). */
  static fromParts(
    parts: PlacedPart[],
    inventory: Record<string, number>,
    catalog: Record<string, TrackPart>,
    floorPlan?: FloorPlan | null,
    seq = 1,
  ): TrackState {
    const state = new TrackState(inventory, catalog, floorPlan, seq);
    for (const part of parts) {
      const spec = catalog[part.partId];
      if (!spec) {
        continue;
      }
      const candPolys = allFootprints(spec).map((fp) => transformPolygon(fp, part));
      const candBox = aabbFromPolys(candPolys);
      const idx = state.parts.length;
      state.parts.push(part);
      state.polys.push(candPolys);
      state.aabbs.push(candBox);
      state.idIndex.set(part.instanceId, idx);
      state.neighbors.set(part.instanceId, new Set());
      state.stock[part.partId] = (state.stock[part.partId] ?? 0) - 1;

      const ports = worldPorts(spec, part);
      for (const port of ports) {
        let matched: WorldPort | null = null;
        for (const existing of state.openPorts.values()) {
          if (existing.instanceId === part.instanceId) {
            continue;
          }
          if (portsConnect(port, existing)) {
            matched = existing;
            break;
          }
        }
        if (matched) {
          state.openPorts.delete(portKey(matched.instanceId, matched.id));
          state.connections.push({
            fromInstanceId: matched.instanceId,
            fromPortId: matched.id,
            toInstanceId: port.instanceId,
            toPortId: port.id,
          });
          state.neighbors.get(matched.instanceId)?.add(port.instanceId);
          state.neighbors.get(port.instanceId)?.add(matched.instanceId);
        } else {
          state.openPorts.set(portKey(port.instanceId, port.id), port);
        }
      }
    }
    return state;
  }

  /** Remove parts by id set and return a clean TrackState. */
  withoutIds(removeIds: Set<string>): TrackState {
    const kept = this.parts.filter((part) => !removeIds.has(part.instanceId));
    // Reconstruct total inventory from current stock + placed parts.
    const totalInv: Record<string, number> = { ...this.stock };
    for (const part of this.parts) {
      totalInv[part.partId] = (totalInv[part.partId] ?? 0) + 1;
    }
    return TrackState.fromParts(kept, totalInv, this.catalog, this.floorPlan, this.seq);
  }
}

/** Precompute playable floor cells, clearances, and spatial zones once per room. */
export function buildRoomField(plan?: FloorPlan | null): RoomField | null {
  if (!plan || plan.outer.points.length < 3) {
    return null;
  }
  const bounds = floorBounds(plan);
  const step = 20;
  const rawCells: Array<{ x: number; y: number; clearance: number }> = [];
  for (let y = bounds.minY + 12; y <= bounds.maxY - 12; y += step) {
    for (let x = bounds.minX + 12; x <= bounds.maxX - 12; x += step) {
      const p = { x, y };
      if (!pointInPolygon(p, plan.outer.points, false)) {
        continue;
      }
      if (plan.obstacles.some((obs) => pointInPolygon(p, obs.points, true))) {
        continue;
      }
      const clearance = distanceToFloorEdge(p, plan);
      if (clearance >= 6) {
        rawCells.push({ x, y, clearance });
      }
    }
  }
  if (rawCells.length === 0) {
    const seed = seedInsideFloor(plan);
    rawCells.push({ x: seed.x, y: seed.y, clearance: 12 });
  }

  // Partition playable floor into up to 4 spatial zones via farthest-point seeding
  // so L-arms, U-wings, and bays around furniture each get their own zone.
  const zoneCenters: Point[] = [];
  const first = rawCells.reduce((best, c) => (c.clearance > best.clearance ? c : best), rawCells[0]);
  zoneCenters.push({ x: first.x, y: first.y });
  const wantZones = Math.min(4, Math.max(2, Math.floor(rawCells.length / 25)));
  while (zoneCenters.length < wantZones) {
    let bestCell: { x: number; y: number; clearance: number } | null = null;
    let bestScore = -1;
    for (const cell of rawCells) {
      if (cell.clearance < 16) {
        continue;
      }
      const minD = zoneCenters.reduce((m, z) => Math.min(m, distance(cell, z)), Infinity);
      const score = minD + cell.clearance * 0.4;
      if (score > bestScore) {
        bestScore = score;
        bestCell = cell;
      }
    }
    if (!bestCell || bestScore < 70) {
      break;
    }
    zoneCenters.push({ x: bestCell.x, y: bestCell.y });
  }

  const cells: RoomCell[] = rawCells.map((cell) => {
    let zone = 0;
    let bestD = Infinity;
    for (let i = 0; i < zoneCenters.length; i += 1) {
      const d = distance(cell, zoneCenters[i]);
      if (d < bestD) {
        bestD = d;
        zone = i;
      }
    }
    return { ...cell, zone };
  });

  // Collect well-spaced spacious anchor candidates across the whole room.
  const sorted = [...cells].sort((a, b) => b.clearance - a.clearance);
  const spaciousAnchors: RoomCell[] = [];
  for (const cell of sorted) {
    if (cell.clearance < 20) {
      break;
    }
    if (spaciousAnchors.every((other) => distance(cell, other) >= 52)) {
      spaciousAnchors.push(cell);
    }
    if (spaciousAnchors.length >= 16) {
      break;
    }
  }
  if (spaciousAnchors.length === 0) {
    spaciousAnchors.push(...sorted.slice(0, 4));
  }

  return {
    plan,
    bounds,
    cells,
    zoneCenters,
    spaciousAnchors,
  };
}

/** Measure fraction of playable room cells within `radius` studs of any placed part. */
export function roomCoverage(parts: PlacedPart[], field: RoomField | null, radius = 64): number {
  if (!field || field.cells.length === 0 || parts.length === 0) {
    return 0;
  }
  let covered = 0;
  const r2 = radius * radius;
  for (const cell of field.cells) {
    for (const part of parts) {
      const dx = part.x - cell.x;
      const dy = part.y - cell.y;
      if (dx * dx + dy * dy <= r2) {
        covered += 1;
        break;
      }
    }
  }
  return covered / field.cells.length;
}

/** Return the most uncovered floor cell (great target for expanding into empty bays / L-arms). */
export function farthestUncoveredCell(parts: PlacedPart[], field: RoomField | null): { cell: RoomCell; dist: number } | null {
  if (!field || field.cells.length === 0) {
    return null;
  }
  let best: { cell: RoomCell; dist: number } | null = null;
  for (const cell of field.cells) {
    if (cell.clearance < 16) {
      continue;
    }
    let minD = Infinity;
    for (const part of parts) {
      const d = distance(part, cell);
      if (d < minD) {
        minD = d;
      }
    }
    if (!best || minD > best.dist) {
      best = { cell, dist: minD };
    }
  }
  return best;
}

/** Return up to `maxCount` well-separated uncovered floor cells (one per empty bay / L-arm). */
export function uncoveredTargets(
  parts: PlacedPart[],
  field: RoomField | null,
  minDistFromTrack = 56,
  maxCount = 3,
): Array<{ cell: RoomCell; dist: number }> {
  if (!field || field.cells.length === 0) {
    return [];
  }
  const scored: Array<{ cell: RoomCell; dist: number }> = [];
  for (const cell of field.cells) {
    if (cell.clearance < 16) {
      continue;
    }
    let minD = Infinity;
    for (const part of parts) {
      const d = distance(part, cell);
      if (d < minD) {
        minD = d;
      }
    }
    if (minD >= minDistFromTrack) {
      scored.push({ cell, dist: minD });
    }
  }
  scored.sort((a, b) => b.dist - a.dist);
  const picked: Array<{ cell: RoomCell; dist: number }> = [];
  for (const item of scored) {
    if (picked.every((other) => distance(other.cell, item.cell) >= 88)) {
      picked.push(item);
      if (picked.length >= maxCount) {
        break;
      }
    }
  }
  return picked;
}

/** Count how many distinct room zones have track inside them. */
export function coveredZoneCount(parts: PlacedPart[], field: RoomField | null, radius = 64): number {
  if (!field || field.zoneCenters.length === 0 || parts.length === 0) {
    return 0;
  }
  let count = 0;
  for (const center of field.zoneCenters) {
    if (parts.some((p) => distance(p, center) <= radius)) {
      count += 1;
    }
  }
  return count;
}

/** Compute centroid of placed parts (or room center if empty). */
export function partsCentroid(parts: PlacedPart[], field?: RoomField | null): Point {
  if (parts.length > 0) {
    const sx = parts.reduce((sum, p) => sum + p.x, 0);
    const sy = parts.reduce((sum, p) => sum + p.y, 0);
    return { x: sx / parts.length, y: sy / parts.length };
  }
  if (field) {
    return {
      x: (field.bounds.minX + field.bounds.maxX) / 2,
      y: (field.bounds.minY + field.bounds.maxY) / 2,
    };
  }
  return { x: 0, y: 0 };
}

export function layoutBounds(parts: PlacedPart[]): AABB {
  return boundsOf(parts.map((p) => ({ x: p.x, y: p.y })));
}
