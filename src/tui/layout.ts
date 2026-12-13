export type TuiLayoutMode = 'wide' | 'compact' | 'minimal';

export interface TuiDimensions {
  columns: number;
  rows: number;
}

export function tuiLayoutMode({ columns, rows }: TuiDimensions): TuiLayoutMode {
  if (columns < 56 || rows < 16) return 'minimal';
  if (columns < 96 || rows < 25) return 'compact';
  return 'wide';
}

export function visibleRange(total: number, selected: number, capacity: number): { start: number; end: number } {
  if (total <= 0 || capacity <= 0) return { start: 0, end: 0 };
  const safeSelected = Math.max(0, Math.min(total - 1, selected));
  const safeCapacity = Math.min(total, capacity);
  const start = Math.max(0, Math.min(total - safeCapacity, safeSelected - Math.floor(safeCapacity / 2)));
  return { start, end: start + safeCapacity };
}
