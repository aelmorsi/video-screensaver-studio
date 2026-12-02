// Shared placement math (SPEC 5.3). The C++ player implements the same three steps and both are
// checked against tests/golden/preview-math.json.
import type { Fit } from './config';

export interface Rect { x: number; y: number; w: number; h: number }

export function placeItem(
  W: number, H: number, w: number, h: number,
  fit: Fit, zoom: number, offsetX: number, offsetY: number,
): Rect {
  // 1. fit -> base rect, centered in the output
  let bw: number, bh: number;
  if (fit === 'stretch') {
    bw = W; bh = H;
  } else {
    const s = fit === 'cover' ? Math.max(W / w, H / h) : Math.min(W / w, H / h);
    bw = w * s; bh = h * s;
  }
  let x = (W - bw) / 2;
  let y = (H - bh) / 2;
  // 2. scale around the output center by zoom
  const cx = W / 2, cy = H / 2;
  x = cx + (x - cx) * zoom;
  y = cy + (y - cy) * zoom;
  bw *= zoom; bh *= zoom;
  // 3. translate by a fraction of the output size
  x += offsetX * W;
  y += offsetY * H;
  return { x, y, w: bw, h: bh };
}
