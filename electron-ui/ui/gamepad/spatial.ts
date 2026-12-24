export type Direction = 'up' | 'down' | 'left' | 'right';
export interface Box { left: number; top: number; right: number; bottom: number }

const EPSILON = 1;
const ORTHOGONAL_WEIGHT = 2;

function gap(startA: number, endA: number, startB: number, endB: number): number {
  return Math.max(0, startB - endA, startA - endB);
}

/**
 * Score a candidate box for a move from `from` in `direction`. Lower is better;
 * `undefined` means the candidate does not lie in that direction.
 */
export function directionalScore(from: Box, to: Box, direction: Direction): number | undefined {
  const vertical = direction === 'up' || direction === 'down';
  // The candidate must lie further along the axis, judged by its far and near
  // edges so overlapping or nested boxes do not qualify in both directions.
  if (direction === 'down' && !(to.top >= from.top + EPSILON && to.bottom > from.bottom + EPSILON)) return undefined;
  if (direction === 'up' && !(to.bottom <= from.bottom - EPSILON && to.top < from.top - EPSILON)) return undefined;
  if (direction === 'right' && !(to.left >= from.left + EPSILON && to.right > from.right + EPSILON)) return undefined;
  if (direction === 'left' && !(to.right <= from.right - EPSILON && to.left < from.left - EPSILON)) return undefined;
  const primary = direction === 'down' ? Math.max(0, to.top - from.bottom)
    : direction === 'up' ? Math.max(0, from.top - to.bottom)
    : direction === 'right' ? Math.max(0, to.left - from.right)
    : Math.max(0, from.left - to.right);
  const orthogonal = vertical ? gap(from.left, from.right, to.left, to.right) : gap(from.top, from.bottom, to.top, to.bottom);
  // Break ties between aligned candidates by how far their centers drift apart.
  const drift = vertical
    ? Math.abs((from.left + from.right) / 2 - (to.left + to.right) / 2)
    : Math.abs((from.top + from.bottom) / 2 - (to.top + to.bottom) / 2);
  return primary + ORTHOGONAL_WEIGHT * orthogonal + drift / 1000;
}

/** Return the index of the best candidate in `direction`, or -1 when none qualifies. */
export function nearestInDirection(from: Box, candidates: readonly Box[], direction: Direction): number {
  let best = -1, bestScore = Infinity;
  candidates.forEach((box, index) => {
    const score = directionalScore(from, box, direction);
    if (score !== undefined && score < bestScore) { best = index; bestScore = score; }
  });
  return best;
}
