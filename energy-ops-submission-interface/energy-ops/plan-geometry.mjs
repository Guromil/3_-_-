const epsilon = 1e-9;

export const turn = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

export function signedArea(points) {
  return points.reduce((sum, [x, y], index) => {
    const [xx, yy] = points[(index + 1) % points.length];
    return sum + x * yy - y * xx;
  }, 0) / 2;
}

export function zoneFromPoints(points) {
  const xs = points.map(point => point[0]);
  const ys = points.map(point => point[1]);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  const width = Math.max(...xs) - x;
  const length = Math.max(...ys) - y;
  if (width < 0.1 || length < 0.1) return null;
  return { x, y, width, length, points: points.map(([px, py]) => [(px - x) / width, (py - y) / length]) };
}

export function worldZone(zone) {
  return (zone.points ?? [[0, 0], [1, 0], [1, 1], [0, 1]]).map(([x, y]) => [zone.x + x * zone.width, zone.y + y * zone.length]);
}

function decompose(outline) {
  const points = [...outline];
  const orientation = Math.sign(signedArea(points));
  const pieces = [];
  while (points.length > 3) {
    const index = points.findIndex((b, i) => {
      const a = points[(i + points.length - 1) % points.length];
      const c = points[(i + 1) % points.length];
      const corner = turn(a, b, c) * orientation;
      if (Math.abs(corner) <= epsilon) return true;
      return corner > 0 && !points.some(point => point !== a && point !== b && point !== c &&
        turn(a, b, point) * orientation >= -epsilon && turn(b, c, point) * orientation >= -epsilon && turn(c, a, point) * orientation >= -epsilon);
    });
    if (index === -1) return [];
    const triangle = [points[(index + points.length - 1) % points.length], points[index], points[(index + 1) % points.length]];
    if (Math.abs(signedArea(triangle)) > epsilon) pieces.push(triangle);
    points.splice(index, 1);
  }
  if (Math.abs(signedArea(points)) > epsilon) pieces.push(points);
  return pieces;
}

function clipConvex(subject, boundary) {
  let points = subject;
  const orientation = Math.sign(signedArea(boundary));
  for (const [index, a] of boundary.entries()) {
    const b = boundary[(index + 1) % boundary.length];
    const next = [];
    for (const [i, end] of points.entries()) {
      const start = points[(i + points.length - 1) % points.length];
      const d1 = turn(a, b, start) * orientation;
      const d2 = turn(a, b, end) * orientation;
      if ((d1 < -epsilon) !== (d2 < -epsilon)) {
        const part = d1 / (d1 - d2);
        next.push(start.map((value, axis) => value + (end[axis] - value) * part));
      }
      if (d2 >= -epsilon) next.push(end);
    }
    points = next;
    if (points.length < 3) return [];
  }
  return points;
}

const extremes = points => points.reduce(([left, top, right, bottom], [x, y]) =>
  [Math.min(left, x), Math.min(top, y), Math.max(right, x), Math.max(bottom, y)], [Infinity, Infinity, -Infinity, -Infinity]);
const boxesOverlap = (a, b) => Math.min(a[2], b[2]) - Math.max(a[0], b[0]) > epsilon &&
  Math.min(a[3], b[3]) - Math.max(a[1], b[1]) > epsilon;
const withBounds = points => ({ points, bounds: extremes(points) });

export function floorPieces(outline, width, length) {
  return decompose(outline.map(([x, y]) => [x * width, y * length])).map(withBounds);
}

export function zonePieces(zone, boundary) {
  const shape = worldZone(zone);
  const pieces = (zone.points ? decompose(shape) : [shape]).map(withBounds);
  return pieces.flatMap(left => boundary.flatMap(right => {
    if (!boxesOverlap(left.bounds, right.bounds)) return [];
    const points = clipConvex(left.points, right.points);
    return Math.abs(signedArea(points)) > epsilon ? [withBounds(points)] : [];
  }));
}

export function piecesOverlap(a, b) {
  return a.some(left => b.some(right => boxesOverlap(left.bounds, right.bounds) &&
    Math.abs(signedArea(clipConvex(left.points, right.points))) > 1e-8));
}

export function wallPoints({ start, end, side }, segments = 24) {
  if (!side) return [start, end];
  const [dx, dy] = end.map((value, axis) => (value - start[axis]) / 2);
  const [x, y] = [start[0] + dx, start[1] + dy];
  const angles = Array.from({ length: segments - 1 }, (_, index) => Math.PI * (index + 1) / segments);
  for (const [a, b] of [[-dx, -dy * side], [-dy, dx * side]]) {
    let angle = Math.atan2(b, a);
    if (angle < 0) angle += Math.PI;
    if (angle > 1e-7 && angle < Math.PI - 1e-7 && !angles.some(value => Math.abs(value - angle) < 1e-7)) angles.push(angle);
  }
  angles.sort((a, b) => a - b);
  return [start, ...angles.map(angle => [x - dx * Math.cos(angle) - side * dy * Math.sin(angle),
    y - dy * Math.cos(angle) + side * dx * Math.sin(angle)]), end];
}

export function wallPath({ start, end, side }) {
  const radius = Math.hypot(end[0] - start[0], end[1] - start[1]) / 2;
  return 'M' + start.join(' ') + (side ? ` A${radius} ${radius} 0 0 ${side === 1 ? 0 : 1} ` : ' L') + end.join(' ');
}
