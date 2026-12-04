export const SIZE = 128;
export const MAX_STROKES = 160;
export const MAX_POINTS = 256;
export const TOOLS = ["pen", "line", "rectangle", "ellipse"];

export function validStroke(stroke) {
  if (!stroke || !TOOLS.includes(stroke.tool) || !Array.isArray(stroke.points)) return false;
  const { tool, points } = stroke;
  if (tool === "pen" ? points.length < 1 || points.length > MAX_POINTS : points.length !== 2) {
    return false;
  }
  return points.every(point => Array.isArray(point) && point.length === 2 &&
    point.every(value => Number.isInteger(value) && value >= 0 && value < SIZE));
}

const brushes = new Map();
for (const size of [1, 3, 5, 9]) {
  const radius = (size - 1) / 2;
  const offsets = [];
  for (let y = -radius; y <= radius; y++) {
    for (let x = -radius; x <= radius; x++) {
      if (x * x + y * y <= radius * radius) offsets.push([x, y]);
    }
  }
  brushes.set(size, offsets);
}
const brush = brushes.get(3);

function stamp(mask, x, y, offsets = brush) {
  x = Math.round(x);
  y = Math.round(y);
  for (const [dx, dy] of offsets) {
    const col = x + dx;
    const row = y + dy;
    if (col >= 0 && col < SIZE && row >= 0 && row < SIZE) mask[row * SIZE + col] = 1;
  }
}

function segment(mask, [x, y], [endX, endY], offsets = brush) {
  const dx = endX - x;
  const dy = endY - y;
  const steps = Math.max(1, Math.abs(dx), Math.abs(dy));
  for (let step = 0; step <= steps; step++) {
    stamp(mask, x + dx * step / steps, y + dy * step / steps, offsets);
  }
}

export function paintBrush(mask, previous, next, size) {
  segment(mask, previous, next, brushes.get(size) ?? brush);
}

function addInk(mask, { tool, points }) {
  const [[x, y], end = points[0]] = points;
  const [endX, endY] = end;
  switch (tool) {
    case "rectangle": {
      const corners = [[x, y], [endX, y], end, [x, endY], [x, y]];
      for (let i = 1; i < corners.length; i++) segment(mask, corners[i - 1], corners[i]);
      break;
    }
    case "ellipse": {
      const radiusX = (endX - x) / 2;
      const radiusY = (endY - y) / 2;
      const steps = Math.max(1, Math.ceil(4 * Math.PI * Math.max(Math.abs(radiusX), Math.abs(radiusY))));
      for (let i = 0; i < steps; i++) {
        const angle = i * 2 * Math.PI / steps;
        stamp(mask, x + radiusX * (1 + Math.cos(angle)), y + radiusY * (1 + Math.sin(angle)));
      }
      break;
    }
    default:
      stamp(mask, x, y);
      for (let i = 1; i < points.length; i++) segment(mask, points[i - 1], points[i]);
  }
}

export function rasterize(strokes) {
  const mask = new Uint8Array(SIZE * SIZE);
  for (const stroke of strokes) addInk(mask, stroke);
  return mask;
}

export function packInk(mask) {
  const packed = new Uint8Array(SIZE * SIZE / 8);
  for (let cell = 0; cell < mask.length; cell++) {
    if (mask[cell]) packed[cell >> 3] |= 1 << (cell & 7);
  }
  return btoa(String.fromCharCode(...packed));
}

export function unpackInk(encoded) {
  const byteCount = SIZE * SIZE / 8;
  if (typeof encoded !== "string" || encoded.length !== 4 * Math.ceil(byteCount / 3)) return;
  let packed;
  try {
    packed = atob(encoded);
  } catch {
    return;
  }
  if (packed.length !== byteCount) return;
  const mask = new Uint8Array(SIZE * SIZE);
  for (let cell = 0; cell < mask.length; cell++) {
    mask[cell] = (packed.charCodeAt(cell >> 3) >> (cell & 7)) & 1;
  }
  return mask;
}

const MAX_SHIFT = 10;
const TOLERANCE = 2;
// Empty space around the canvas keeps translated ink in the score at the edges.
const PADDING = MAX_SHIFT + TOLERANCE;
const STRIDE = SIZE + 2 * PADDING;
const nearOffsets = [];
for (let y = -TOLERANCE; y <= TOLERANCE; y++) {
  for (let x = -TOLERANCE; x <= TOLERANCE; x++) {
    if (x * x + y * y <= TOLERANCE * TOLERANCE) nearOffsets.push(y * STRIDE + x);
  }
}

function prepareInk(mask) {
  const cells = [];
  const exact = new Uint8Array(STRIDE * STRIDE);
  const nearby = new Uint8Array(exact.length);
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue;
    const index = (Math.floor(i / SIZE) + PADDING) * STRIDE + i % SIZE + PADDING;
    cells.push(index);
    exact[index] = 1;
    for (const offset of nearOffsets) nearby[index + offset] = 1;
  }
  return { cells, exact, nearby };
}

function scoreAt(reference, drawing, offset) {
  let exact = 0;
  let matchedDrawing = 0;
  let matchedReference = 0;
  for (const cell of drawing.cells) {
    exact += reference.exact[cell + offset];
    matchedDrawing += reference.nearby[cell + offset];
  }
  for (const cell of reference.cells) matchedReference += drawing.nearby[cell - offset];
  const precision = matchedDrawing / drawing.cells.length;
  const recall = matchedReference / reference.cells.length;
  const tolerant = precision + recall ? 2 * precision * recall / (precision + recall) : 0;
  return 80 * tolerant + 20 * (2 * exact / (reference.cells.length + drawing.cells.length));
}

export function compareInk(referenceMask, drawingMask) {
  const reference = prepareInk(referenceMask);
  const drawing = prepareInk(drawingMask);
  let best = { score: 0, dx: 0, dy: 0 };
  if (!reference.cells.length || !drawing.cells.length) return best;

  for (let dy = -MAX_SHIFT; dy <= MAX_SHIFT; dy++) {
    for (let dx = -MAX_SHIFT; dx <= MAX_SHIFT; dx++) {
      const score = scoreAt(reference, drawing, dy * STRIDE + dx);
      const closer = dx * dx + dy * dy < best.dx * best.dx + best.dy * best.dy;
      if (score > best.score || (score === best.score && closer)) best = { score, dx, dy };
    }
  }
  return best;
}

export function shiftInk(mask, dx, dy) {
  const shifted = new Uint8Array(mask.length);
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue;
    const x = i % SIZE + dx;
    const y = Math.floor(i / SIZE) + dy;
    if (x >= 0 && x < SIZE && y >= 0 && y < SIZE) shifted[y * SIZE + x] = 1;
  }
  return shifted;
}
