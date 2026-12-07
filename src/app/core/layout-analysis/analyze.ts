import { detectConnections, openPorts } from '../layout-engine/connections';
import {
  CURVE_ANGLE,
  CURVE_RADIUS,
  WorldPort,
  curveEnd,
  distance,
  polygonCenter,
  transformPolygon,
} from '../layout-engine/geometry';
import {
  GenerationPreferences,
  LayoutMark,
  ParkingSpot,
  PlacedPart,
  ReverseOption,
  TrackLayout,
  TrackPart,
} from '../../shared/models/track';

interface NodeEdge {
  to: string;
  via: string;
}

export function analyzeLayout(
  parts: PlacedPart[],
  catalog: Record<string, TrackPart>,
  unusedInventory: { partId: string; quantity: number }[],
  message?: string,
  prefs?: GenerationPreferences,
): TrackLayout {
  const connections = detectConnections(parts, catalog);
  const graph = buildGraph(parts, connections);
  const parkingSpots = publishedParking(findParkingSpots(parts, catalog, graph), prefs);
  const reverseOptions = findReverseOptions(parts, catalog, graph, parkingSpots);
  const opens = openPorts(parts, catalog);
  const parkingEnds = new Set(parkingSpots.map((spot) => spot.endInstanceId));
  const unfinished = opens.filter((port) => !parkingEnds.has(port.instanceId));
  const marks = buildMarks(parts, catalog, parkingSpots, reverseOptions, opens, unfinished);
  const score = {
    total: 0,
    parkingMatches: parkingSpots.length,
    reverseBonus: reverseOptions.reduce((sum, option) => sum + (option.kind === 'dead-end' ? 1 : 3), 0),
    routeBonus: countCycles(graph),
    piecesUsed: parts.length,
    compactness: compactness(parts),
    unfinishedPenalty: unfinished.length,
    specialsBonus: parts.filter((part) =>
      ['switch', 'crossing', 'double-crossover'].includes(catalog[part.partId]?.category),
    ).length,
    flexPenalty: parts.filter((part) => part.partId === 'flex-track').length,
  };

  return {
    parts,
    connections,
    unusedInventory,
    parkingSpots,
    reverseOptions,
    unfinishedPorts: unfinished.length,
    marks,
    notes: [],
    score,
    message,
  };
}

/** Recompute keerlus/wye marks on a stored layout without changing the track. */
export function refreshReverseAnalysis(
  layout: TrackLayout,
  catalog: Record<string, TrackPart>,
  prefs?: GenerationPreferences,
): TrackLayout {
  if (layout.parts.length === 0) {
    return layout;
  }
  const next = analyzeLayout(layout.parts, catalog, layout.unusedInventory, layout.message, prefs);
  return {
    ...layout,
    reverseOptions: next.reverseOptions,
    marks: [
      ...layout.marks.filter((mark) => mark.kind !== 'reverse'),
      ...next.marks.filter((mark) => mark.kind === 'reverse'),
    ],
    score: { ...layout.score, reverseBonus: next.score.reverseBonus },
  };
}

export function preferenceNotes(
  layout: TrackLayout,
  prefs: GenerationPreferences,
  inventory: Record<string, number>,
): string[] {
  const notes: string[] = [];
  const unusedFlex = layout.unusedInventory.find((item) => item.partId === 'flex-track')?.quantity ?? 0;

  if ((inventory['curve-22'] ?? 0) === 15 && layout.score.routeBonus === 0) {
    notes.push('note.fifteenCurves');
  }
  if (prefs.targetParkingSpots > 0 && layout.parkingSpots.length === 0) {
    notes.push('note.noSpareSwitch');
  }
  if (unusedFlex > 0 && layout.unfinishedPorts > 0) {
    notes.push('note.gapTooLarge');
  }
  if (prefs.targetParkingSpots > layout.parkingSpots.length && layout.parkingSpots.length > 0) {
    notes.push('note.fewerParking');
  }
  return notes;
}

function partCenter(part: PlacedPart, spec?: TrackPart): { x: number; y: number } {
  if (!spec) {
    return { x: part.x, y: part.y };
  }
  const local =
    spec.category === 'curve'
      ? curveEnd(CURVE_RADIUS, CURVE_ANGLE / 2)
      : spec.category === 'double-crossover'
        ? { x: 0, y: 8 }
        : polygonCenter(spec.footprint);
  return transformPolygon([local], part)[0];
}

function buildMarks(
  parts: PlacedPart[],
  catalog: Record<string, TrackPart>,
  parking: ParkingSpot[],
  reverse: ReverseOption[],
  opens: WorldPort[],
  unfinished: WorldPort[],
): LayoutMark[] {
  const byId = Object.fromEntries(parts.map((part) => [part.instanceId, part]));
  const marks: LayoutMark[] = [];

  parking.forEach((spot, index) => {
    const part = byId[spot.endInstanceId];
    if (!part) {
      return;
    }
    const openPort = opens.find((port) => port.instanceId === spot.endInstanceId);
    const anchor = openPort ?? partCenter(part, catalog[part.partId]);
    marks.push({
      kind: 'parking',
      x: anchor.x,
      y: anchor.y,
      text: `P${index + 1}`,
      ...(openPort ? { angle: openPort.heading } : {}),
      partInstanceId: spot.endInstanceId,
    });
  });

  for (const option of reverse) {
    if (option.kind === 'dead-end') {
      continue;
    }
    const part = byId[option.partIds[0]];
    if (part) {
      const anchor = partCenter(part, catalog[part.partId]);
      marks.push({
        kind: 'reverse',
        x: anchor.x,
        y: anchor.y,
        text: option.kind === 'wye' ? 'mark.wye' : 'mark.reverseLoop',
        partInstanceId: part.instanceId,
      });
    }
  }

  for (const part of parts) {
    if (part.partId !== 'flex-track') {
      continue;
    }
    const path = part.flexPath;
    const midIndex = path?.length ? Math.floor(path.length / 2) : -1;
    const point = midIndex >= 0 && path ? path[midIndex] : partCenter(part, catalog[part.partId]);
    let angle: number | undefined;
    if (path && path.length >= 2) {
      const prev = path[Math.max(0, midIndex - 1)];
      const next = path[Math.min(path.length - 1, midIndex + 1)];
      if (next.x !== prev.x || next.y !== prev.y) {
        angle = (Math.atan2(next.y - prev.y, next.x - prev.x) * 180) / Math.PI - 90;
      }
    }
    marks.push({
      kind: 'flex',
      x: point.x,
      y: point.y,
      text: 'mark.flex',
      ...(angle !== undefined ? { angle } : {}),
      partInstanceId: part.instanceId,
    });
  }

  for (const port of unfinished) {
    marks.push({
      kind: 'unfinished',
      x: port.x,
      y: port.y,
      text: 'mark.open',
      angle: port.heading,
      partInstanceId: port.instanceId,
    });
  }

  return marks;
}

function buildGraph(parts: PlacedPart[], connections: TrackLayout['connections']): Map<string, NodeEdge[]> {
  const graph = new Map<string, NodeEdge[]>();
  for (const part of parts) {
    graph.set(part.instanceId, []);
  }
  for (const connection of connections) {
    graph.get(connection.fromInstanceId)?.push({ to: connection.toInstanceId, via: connection.fromPortId });
    graph.get(connection.toInstanceId)?.push({ to: connection.fromInstanceId, via: connection.toPortId });
  }
  return graph;
}

function publishedParking(spots: ParkingSpot[], prefs?: GenerationPreferences): ParkingSpot[] {
  if (!prefs) {
    return spots;
  }
  if (prefs.targetParkingSpots <= 0) {
    return [];
  }
  return [...spots]
    .sort((a, b) => b.clearLengthStuds - a.clearLengthStuds)
    .slice(0, prefs.targetParkingSpots);
}

function findParkingSpots(
  parts: PlacedPart[],
  catalog: Record<string, TrackPart>,
  graph: Map<string, NodeEdge[]>,
): ParkingSpot[] {
  const byId = Object.fromEntries(parts.map((part) => [part.instanceId, part]));
  const spots: ParkingSpot[] = [];

  for (const part of parts) {
    const degree = graph.get(part.instanceId)?.length ?? 0;
    if (degree !== 1) {
      continue;
    }
    const { length, switchId } = walkClearLength(part.instanceId, graph, byId, catalog);
    if (switchId && length >= 16 && length <= 160) {
      spots.push({
        id: `park-${part.instanceId}`,
        endInstanceId: part.instanceId,
        clearLengthStuds: length,
        switchInstanceId: switchId,
      });
    }
  }
  return spots;
}

function walkClearLength(
  start: string,
  graph: Map<string, NodeEdge[]>,
  byId: Record<string, PlacedPart>,
  catalog: Record<string, TrackPart>,
): { length: number; switchId?: string } {
  let length = 0;
  let current = start;
  let previous: string | null = null;
  let switchId: string | undefined;
  const visited = new Set<string>();

  while (current && !visited.has(current)) {
    visited.add(current);
    const part = byId[current];
    const category = catalog[part.partId]?.category;
    if (category === 'straight' || category === 'flex' || category === 'curve') {
      length += 16;
    }
    if (category === 'switch') {
      const inbound = (graph.get(current) ?? []).find((edge) => edge.to === previous);
      if (inbound?.via === 'diverge') {
        switchId = current;
      }
      break;
    }
    const neighbors = (graph.get(current) ?? []).map((edge) => edge.to).filter((id) => id !== previous);
    if (neighbors.length !== 1) {
      break;
    }
    previous = current;
    current = neighbors[0];
  }
  return { length, switchId };
}

function nodesOnCycles(graph: Map<string, NodeEdge[]>): Set<string> {
  const onCycle = new Set<string>();
  const visited = new Set<string>();

  const dfs = (node: string, parent: string | null, stack: string[]) => {
    visited.add(node);
    stack.push(node);
    for (const edge of graph.get(node) ?? []) {
      if (edge.to === parent) {
        continue;
      }
      const seenAt = stack.indexOf(edge.to);
      if (seenAt >= 0) {
        for (const id of stack.slice(seenAt)) {
          onCycle.add(id);
        }
        continue;
      }
      if (!visited.has(edge.to)) {
        dfs(edge.to, node, stack);
      }
    }
    stack.pop();
  };

  for (const node of graph.keys()) {
    if (!visited.has(node)) {
      dfs(node, null, []);
    }
  }
  return onCycle;
}

function findReverseOptions(
  parts: PlacedPart[],
  catalog: Record<string, TrackPart>,
  graph: Map<string, NodeEdge[]>,
  parking: ParkingSpot[],
): ReverseOption[] {
  const options: ReverseOption[] = parking.map((spot) => ({
    kind: 'dead-end' as const,
    partIds: [spot.endInstanceId],
  }));

  const switchIds = parts
    .filter((part) => catalog[part.partId]?.category === 'switch')
    .map((part) => part.instanceId);
  const junctionIds = parts
    .filter((part) => ['switch', 'double-crossover'].includes(catalog[part.partId]?.category))
    .map((part) => part.instanceId);
  const balloon = switchIds.filter((id) => hasLocalBalloon(id, graph, junctionIds));
  if (balloon.length) {
    options.push({ kind: 'reversing-loop', partIds: balloon });
  }

  const switches = parts.filter((part) => catalog[part.partId]?.category === 'switch');
  const wyeIds = findTrueWye(switches, graph, junctionIds);
  if (wyeIds) {
    options.push({ kind: 'wye', partIds: wyeIds });
  }

  return options;
}

/**
 * Detect a genuine 3-switch wye (keerdriehoek):
 * either 3 switches whose 3 pairs are each joined by a junction-free track leg (a triangle),
 * or a compact 3-switch wye cluster where one switch connects directly to two other switches.
 * Two separate passing pairs on opposite sides of a crossover do NOT form a wye.
 */
function findTrueWye(
  switches: PlacedPart[],
  graph: Map<string, NodeEdge[]>,
  junctionIds: string[],
): string[] | null {
  if (switches.length < 3) {
    return null;
  }
  const switchIds = switches.map((sw) => sw.instanceId);
  const switchSet = new Set(switchIds);
  const junctionSet = new Set(junctionIds);

  // Case 1: Compact direct 3-switch wye (one switch directly adjacent to 2 other switches).
  for (const id of switchIds) {
    const directSwitches = (graph.get(id) ?? [])
      .map((edge) => edge.to)
      .filter((neighbor) => switchSet.has(neighbor) && neighbor !== id);
    const uniqueDirect = [...new Set(directSwitches)];
    if (uniqueDirect.length >= 2) {
      return [id, uniqueDirect[0], uniqueDirect[1]];
    }
  }

  // Case 2: 3 switches forming a true triangle via junction-free track legs between distinct ports.
  const directlyLegConnected = (a: string, b: string): boolean => {
    const blocked = new Set(junctionSet);
    blocked.delete(a);
    blocked.delete(b);
    for (const edge of graph.get(a) ?? []) {
      if (edge.to === b) {
        return true;
      }
      if (blocked.has(edge.to)) {
        continue;
      }
      if (reachesAvoiding(edge.to, b, graph, new Set([...blocked, a]))) {
        return true;
      }
    }
    return false;
  };

  for (let i = 0; i < switchIds.length; i += 1) {
    for (let j = i + 1; j < switchIds.length; j += 1) {
      if (!directlyLegConnected(switchIds[i], switchIds[j])) {
        continue;
      }
      for (let k = j + 1; k < switchIds.length; k += 1) {
        if (
          directlyLegConnected(switchIds[j], switchIds[k]) &&
          directlyLegConnected(switchIds[i], switchIds[k])
        ) {
          return [switchIds[i], switchIds[j], switchIds[k]];
        }
      }
    }
  }
  return null;
}

function hasLocalBalloon(
  switchId: string,
  graph: Map<string, NodeEdge[]>,
  switchIds: string[],
): boolean {
  const blocked = new Set(switchIds);
  const neighbors = (graph.get(switchId) ?? []).map((edge) => edge.to);
  for (let i = 0; i < neighbors.length; i += 1) {
    for (let j = i + 1; j < neighbors.length; j += 1) {
      const a = neighbors[i];
      const b = neighbors[j];
      if (a === b || blocked.has(a) || blocked.has(b)) {
        continue;
      }
      if (reachesAvoiding(a, b, graph, blocked)) {
        return true;
      }
    }
  }
  return false;
}

function reachesAvoiding(
  start: string,
  goal: string,
  graph: Map<string, NodeEdge[]>,
  blocked: Set<string>,
): boolean {
  const seen = new Set<string>(blocked);
  const queue = [start];
  seen.add(start);
  while (queue.length) {
    const id = queue.pop()!;
    if (id === goal) {
      return true;
    }
    for (const edge of graph.get(id) ?? []) {
      if (seen.has(edge.to)) {
        continue;
      }
      seen.add(edge.to);
      queue.push(edge.to);
    }
  }
  return false;
}

function countCycles(graph: Map<string, NodeEdge[]>): number {
  return nodesOnCycles(graph).size > 0 ? 1 : 0;
}

function compactness(parts: PlacedPart[]): number {
  if (parts.length === 0) {
    return 0;
  }
  const xs = parts.map((part) => part.x);
  const ys = parts.map((part) => part.y);
  const width = Math.max(...xs) - Math.min(...xs) + 16;
  const height = Math.max(...ys) - Math.min(...ys) + 16;
  return 1 / Math.max(1, (width * height) / 1000);
}

export function layoutUsesAll(parts: PlacedPart[], expected: Record<string, number>): boolean {
  const used: Record<string, number> = {};
  for (const part of parts) {
    used[part.partId] = (used[part.partId] ?? 0) + 1;
  }
  return Object.entries(expected).every(([id, qty]) => (used[id] ?? 0) === qty);
}

export function farthestOpenGap(parts: PlacedPart[], catalog: Record<string, TrackPart>): number {
  const opens = openPorts(parts, catalog);
  let max = 0;
  for (let i = 0; i < opens.length; i += 1) {
    for (let j = i + 1; j < opens.length; j += 1) {
      max = Math.max(max, distance(opens[i], opens[j]));
    }
  }
  return max;
}
