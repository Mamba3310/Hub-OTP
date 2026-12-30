// Two-face swap helpers: per-face lock keys and second-face selection.
export const DUO_DEFAULTS = { enabled: false, faceId: '' };

export function normalizeDuo(input) {
  const out = { ...DUO_DEFAULTS };
  if (!input || typeof input !== 'object') return out;
  if (typeof input.enabled === 'boolean') out.enabled = input.enabled;
  if (typeof input.faceId === 'string') out.faceId = input.faceId.slice(0, 48);
  return out;
}

export function lockKeyFor(which, faceId) {
  const base = typeof faceId === 'string' && faceId ? faceId : 'default';
  return which === 'second' ? '2:' + base : base;
}

// Pick a second face that exists and differs from the primary face, keeping the preferred one when valid.
export function pickSecondFace(slots, primaryId, preferredId) {
  const list = Array.isArray(slots) ? slots.filter((s) => s && s.id) : [];
  if (!list.length) return '';
  if (preferredId && preferredId !== primaryId && list.some((s) => s.id === preferredId)) return preferredId;
  const other = list.find((s) => s.id !== primaryId);
  if (other) return other.id;
  return list[0].id;
}

function meanX(lm) {
  let sum = 0;
  for (const p of lm) sum += p.x;
  return sum / lm.length;
}

// Stable left-to-right ordering for up to two detected faces.
export function orderFaces(landmarksList) {
  const list = (Array.isArray(landmarksList) ? landmarksList : []).filter((lm) => Array.isArray(lm) && lm.length >= 400);
  return list.slice().sort((a, b) => meanX(a) - meanX(b));
}

// Assign up to two detections to the primary/secondary faces, keeping continuity with the previous frame.
// When only one face is visible in two-face mode, it goes to whichever person it is closer to.
export function assignFaces(ordered, prevFirst, prevSecond, duo = false) {
  const list = Array.isArray(ordered) ? ordered.filter((lm) => Array.isArray(lm) && lm.length >= 400) : [];
  let first = list[0] || null;
  let second = duo ? (list[1] || null) : null;
  if (duo && prevFirst && prevSecond) {
    const p1 = meanX(prevFirst), p2 = meanX(prevSecond);
    if (list.length >= 2) {
      const dDirect = Math.abs(meanX(list[0]) - p1) + Math.abs(meanX(list[1]) - p2);
      const dCross = Math.abs(meanX(list[1]) - p1) + Math.abs(meanX(list[0]) - p2);
      if (dCross < dDirect) { first = list[1]; second = list[0]; }
    } else if (list.length === 1) {
      const d1 = Math.abs(meanX(list[0]) - p1);
      const d2 = Math.abs(meanX(list[0]) - p2);
      if (d2 < d1) { first = null; second = list[0]; }
    }
  }
  return { first, second };
}
