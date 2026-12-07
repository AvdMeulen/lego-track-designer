export type PartCategory =
  | 'straight'
  | 'curve'
  | 'switch'
  | 'crossing'
  | 'double-crossover'
  | 'flex';

export interface Point {
  x: number;
  y: number;
}

export interface Port {
  id: string;
  x: number;
  y: number;
  heading: number;
}

export interface FlexLimits {
  lengthStuds: number;
  minChordStuds: number;
  maxBendDegrees: number;
}

export interface TrackPart {
  id: string;
  name: string;
  category: PartCategory;
  hint: string;
  legoIds?: string[];
  ports: Port[];
  footprint: Point[];
  extraFootprints?: Point[][];
  color: string;
  flex?: FlexLimits;
}

export interface InventoryItem {
  partId: string;
  quantity: number;
}

export interface PlacedPart {
  instanceId: string;
  partId: string;
  label: number;
  x: number;
  y: number;
  rotation: number;
  flexPath?: Point[];
}

export interface Connection {
  fromInstanceId: string;
  fromPortId: string;
  toInstanceId: string;
  toPortId: string;
}

export interface ParkingSpot {
  id: string;
  endInstanceId: string;
  clearLengthStuds: number;
  switchInstanceId?: string;
}

export type ReverseKind = 'dead-end' | 'reversing-loop' | 'wye';

export interface ReverseOption {
  kind: ReverseKind;
  partIds: string[];
}

export interface LayoutMark {
  kind: 'parking' | 'reverse' | 'flex' | 'unfinished';
  x: number;
  y: number;
  text: string;
  angle?: number;
  partInstanceId?: string;
}

export interface LayoutScore {
  total: number;
  parkingMatches: number;
  reverseBonus: number;
  routeBonus: number;
  piecesUsed: number;
  compactness: number;
  unfinishedPenalty: number;
  specialsBonus: number;
  flexPenalty: number;
}

export type LayoutStyleId =
  | 'double-track'
  | 'twin-loops'
  | 'serpentine'
  | 'split-corridors'
  | 'reversing-branch'
  | 'station-yard';

export const ALL_LAYOUT_STYLES: readonly LayoutStyleId[] = [
  'double-track',
  'twin-loops',
  'serpentine',
  'split-corridors',
  'reversing-branch',
  'station-yard',
];

export interface GenerationPreferences {
  targetParkingSpots: number;
  /** Styles allowed during generation. Undefined or full list means all styles ("Surprise me"). */
  enabledStyles?: LayoutStyleId[];
}

export interface TrackLayout {
  parts: PlacedPart[];
  connections: Connection[];
  unusedInventory: InventoryItem[];
  parkingSpots: ParkingSpot[];
  reverseOptions: ReverseOption[];
  unfinishedPorts: number;
  marks: LayoutMark[];
  notes: string[];
  score: LayoutScore;
  message?: string;
  style?: LayoutStyleId;
}

export const DEFAULT_PREFERENCES: GenerationPreferences = {
  targetParkingSpots: 0,
};

export function maxParkingSpots(switchCount: number): number {
  if (!Number.isFinite(switchCount) || switchCount <= 0) {
    return 0;
  }
  return Math.floor(switchCount);
}

export function clampParkingSpots(target: number, switchCount: number): number {
  if (!Number.isFinite(target)) {
    return 0;
  }
  const max = maxParkingSpots(switchCount);
  return Math.min(Math.max(0, Math.floor(target)), max);
}

export function switchCountOf(items: { partId: string; quantity: number }[]): number {
  return items
    .filter((item) => item.partId === 'switch-left' || item.partId === 'switch-right')
    .reduce((sum, item) => sum + item.quantity, 0);
}

export function normalizeEnabledStyles(raw: unknown): LayoutStyleId[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const allowed = new Set<string>(ALL_LAYOUT_STYLES);
  const cleaned = [...new Set(raw.filter((item): item is LayoutStyleId => typeof item === 'string' && allowed.has(item)))];
  if (cleaned.length === 0 || cleaned.length === ALL_LAYOUT_STYLES.length) {
    return undefined;
  }
  return ALL_LAYOUT_STYLES.filter((id) => cleaned.includes(id));
}

export function activeStylesOf(prefs?: GenerationPreferences): LayoutStyleId[] {
  return prefs?.enabledStyles?.length ? [...prefs.enabledStyles] : [...ALL_LAYOUT_STYLES];
}

export function normalizePreferences(raw?: unknown, switchCount = Number.MAX_SAFE_INTEGER): GenerationPreferences {
  const spots =
    raw && typeof raw === 'object' && 'targetParkingSpots' in raw
      ? Number((raw as { targetParkingSpots: unknown }).targetParkingSpots)
      : DEFAULT_PREFERENCES.targetParkingSpots;
  const enabledStyles =
    raw && typeof raw === 'object' && 'enabledStyles' in raw
      ? normalizeEnabledStyles((raw as { enabledStyles: unknown }).enabledStyles)
      : undefined;
  return {
    targetParkingSpots: clampParkingSpots(spots, switchCount),
    ...(enabledStyles ? { enabledStyles } : {}),
  };
}

export const INVENTORY_STORAGE_KEY = 'lego-track-designer.inventory.v1';
export const LAYOUT_STORAGE_KEY = 'lego-track-designer.layout.v1';
