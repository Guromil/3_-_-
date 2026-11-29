import { turn, wallPath } from './plan-geometry.mjs';

const svgNS = 'http://www.w3.org/2000/svg';

export function snapCoordinate(value, span, snap) {
  const fixed = snap ? Math.round(value * 4) / 4 : value;
  return Math.max(0, Math.min(span, Math.round(fixed * 10000) / 10000));
}

export function editRoomBounds(initial, floor, direction, [dx, dy], { grid, magnet, threshold }) {
  const minimum = 0.1;
  const guides = [];
  const result = {};
  for (const [axis, dimension, delta, span, before, after, tolerance] of [
    ['x', 'width', dx, floor.width, 'w', 'e', threshold[0]],
    ['y', 'length', dy, floor.length, 'n', 's', threshold[1]]
  ]) {
    const near = initial[axis];
    const far = near + initial[dimension];
    const anchors = [0, span, ...floor.rooms.filter(room => room !== initial.room)
      .flatMap(room => [room[axis], room[axis] + room[dimension]])];
    const atStart = direction.includes(before);
    const atEnd = direction.includes(after);
    if (direction === 'move') {
      let position = snapCoordinate(near + delta, span - initial[dimension], grid);
      if (magnet) {
        let choice = tolerance;
        for (const anchor of anchors) {
          for (const offset of [0, initial[dimension]]) {
            const candidate = anchor - offset;
            const distance = Math.abs(candidate - (near + delta));
            if (candidate >= 0 && candidate <= span - initial[dimension] && distance < choice) {
              position = candidate;
              choice = distance;
            }
          }
        }
        if (choice < tolerance) {
          const anchor = anchors.find(value => value === position || Math.abs(value - position - initial[dimension]) < 1e-8);
          guides.push([axis, anchor]);
        }
      }
      result[axis] = position;
      result[dimension] = initial[dimension];
    } else if (atStart || atEnd) {
      const min = atStart ? 0 : near + minimum;
      const max = atStart ? far - minimum : span;
      const raw = (atStart ? near : far) + delta;
      let edge = Math.max(min, snapCoordinate(raw, max, grid));
      if (magnet) {
        let choice = tolerance;
        for (const anchor of anchors) {
          const distance = Math.abs(anchor - raw);
          if (anchor >= min && anchor <= max && distance < choice) {
            edge = anchor;
            choice = distance;
          }
        }
        if (choice < tolerance) guides.push([axis, edge]);
      }
      result[axis] = atStart ? edge : near;
      result[dimension] = atStart ? far - edge : edge - near;
    } else {
      result[axis] = near;
      result[dimension] = initial[dimension];
    }
  }
  return { bounds: result, guides };
}

const linkedTolerance = 0.0001;
const minZoneSize = 0.1;

function touchingEdges(original, axis, side, at, from, to, exclude = -1) {
  const size = axis === 'x' ? 'width' : 'length';
  const across = axis === 'x' ? 'y' : 'x';
  const acrossSize = axis === 'x' ? 'length' : 'width';
  return original.flatMap((zone, index) => {
    const edge = zone[axis] + (side === 'end' ? zone[size] : 0);
    const overlap = Math.min(to, zone[across] + zone[acrossSize]) - Math.max(from, zone[across]);
    return !zone.points && index !== exclude && Math.abs(edge - at) <= linkedTolerance && overlap > linkedTolerance
      ? [{ index, side }] : [];
  });
}

function moveEdges(rooms, original, axis, edges, delta) {
  const size = axis === 'x' ? 'width' : 'length';
  for (const { index, side } of edges) {
    const available = Math.max(0, original[index][size] - minZoneSize);
    delta = side === 'start' ? Math.min(delta, available) : Math.max(delta, -available);
  }
  for (const { index, side } of edges) {
    if (side === 'start') rooms[index][axis] = original[index][axis] + delta;
    rooms[index][size] = original[index][size] + (side === 'end' ? delta : -delta);
  }
  return delta;
}

export function resizeLinkedRoom(rooms, original, index, requested) {
  const room = original[index];
  if (room.points) {
    const { x, y, width, length } = requested;
    Object.assign(rooms[index], { x, y, width, length });
    return;
  }
  const changedAxis = (axis, size) => Math.abs(requested[axis] - room[axis]) > linkedTolerance ||
    Math.abs(requested[size] - room[size]) > linkedTolerance;
  const corner = changedAxis('x', 'width') && changedAxis('y', 'length');
  for (const [axis, size, across, acrossSize] of [['x', 'width', 'y', 'length'], ['y', 'length', 'x', 'width']]) {
    const startChange = requested[axis] - room[axis];
    const endChange = requested[axis] + requested[size] - room[axis] - room[size];
    const side = Math.abs(startChange) > linkedTolerance ? 'start' : 'end';
    const delta = side === 'start' ? startChange : endChange;
    if (Math.abs(delta) <= linkedTolerance) continue;
    const at = room[axis] + (side === 'end' ? room[size] : 0);
    const connected = [{ index, side }];
    const visited = new Set([index]);
    for (const edge of connected) {
      const zone = original[edge.index];
      const beyond = corner ? linkedTolerance * 2 : 0;
      const neighbours = touchingEdges(original, axis, edge.side === 'start' ? 'end' : 'start', at,
        zone[across] - beyond, zone[across] + zone[acrossSize] + beyond, edge.index);
      for (const neighbour of neighbours) {
        if (visited.has(neighbour.index)) continue;
        connected.push(neighbour);
        visited.add(neighbour.index);
      }
    }
    moveEdges(rooms, original, axis, connected, delta);
  }
}

export function resizeAgainstWall(rooms, original, [a, b], normal, distance, orientation = 1) {
  // Rectangular zones can share a boundary only with horizontal or vertical walls.
  const axisIndex = Math.abs(a[0] - b[0]) <= linkedTolerance ? 0
    : Math.abs(a[1] - b[1]) <= linkedTolerance ? 1 : -1;
  if (axisIndex === -1 || Math.abs(normal[axisIndex]) < linkedTolerance) return distance;
  const start = a[axisIndex];
  const from = Math.min(a[1 - axisIndex], b[1 - axisIndex]);
  const to = Math.max(a[1 - axisIndex], b[1 - axisIndex]);
  const axis = axisIndex === 0 ? 'x' : 'y';
  const side = normal[axisIndex] * orientation > 0 ? 'start' : 'end';
  const adjacent = touchingEdges(original, axis, side, start, from, to);
  return moveEdges(rooms, original, axis, adjacent, distance * normal[axisIndex]) / normal[axisIndex];
}

export function scaleFloor(floor, dimension, value) {
  const axis = dimension === 'width' ? 'x' : 'y';
  const ratio = value / floor[dimension];
  for (const room of floor.rooms) {
    room[axis] *= ratio;
    room[dimension] *= ratio;
  }
  for (const opening of floor.openings ?? []) opening[axis] *= ratio;
  for (const wall of floor.walls ?? []) {
    const at = axis === 'x' ? 0 : 1;
    wall.start[at] *= ratio;
    wall.end[at] *= ratio;
  }
  floor[dimension] = value;
}

export function expandFloorToOutline(floor) {
  const points = floor.outline.map(([x, y]) => [x * floor.width, y * floor.length]);
  const xs = points.map(point => point[0]);
  const ys = points.map(point => point[1]);
  const left = Math.min(0, ...xs);
  const top = Math.min(0, ...ys);
  const width = Math.max(floor.width, ...xs) - left;
  const length = Math.max(floor.length, ...ys) - top;
  if (width === floor.width && length === floor.length) return false;
  floor.width = width;
  floor.length = length;
  floor.outline = points.map(([x, y]) => [(x - left) / width, (y - top) / length]);
  for (const item of [...floor.rooms, ...(floor.openings ?? [])]) {
    item.x -= left;
    item.y -= top;
  }
  for (const wall of floor.walls ?? []) {
    for (const point of [wall.start, wall.end]) {
      point[0] -= left;
      point[1] -= top;
    }
  }
  return true;
}

export function pointOnPlan(event, canvas, floor, snap) {
  const rect = canvas.getBoundingClientRect();
  return [snapCoordinate((event.clientX - rect.left) / rect.width * floor.width, floor.width, snap),
    snapCoordinate((event.clientY - rect.top) / rect.height * floor.length, floor.length, snap)];
}

export function installPan(viewport, active) {
  viewport.classList.toggle('pan-active', active);
  viewport.addEventListener('pointerdown', event => {
    if (event.button !== 1 && !(active && event.button === 0)) return;
    event.preventDefault();
    viewport.setPointerCapture(event.pointerId);
    const start = { x: event.clientX + viewport.scrollLeft, y: event.clientY + viewport.scrollTop };
    const move = next => {
      if (next.pointerId === event.pointerId) viewport.scrollTo(start.x - next.clientX, start.y - next.clientY);
    };
    const stop = next => {
      if (next.pointerId !== event.pointerId) return;
      viewport.removeEventListener('pointermove', move);
      viewport.removeEventListener('pointerup', stop);
      viewport.removeEventListener('pointercancel', stop);
    };
    viewport.addEventListener('pointermove', move);
    viewport.addEventListener('pointerup', stop);
    viewport.addEventListener('pointercancel', stop);
  }, { capture: true });
}

export function installDrawing(canvas, floor, draft, { snap, updateDraft, finishRoom, finishPolygon, finishWallDrawing, openingHint }) {
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('class', 'drawing-layer');
  const wallDrawing = ['wall', 'arc', 'outer-arc'].includes(draft.kind);
  svg.setAttribute('viewBox', wallDrawing ? `0 0 ${floor.width} ${floor.length}` : '0 0 100 100');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const outline = document.createElementNS(svgNS, wallDrawing ? 'path' : draft.points ? 'polyline' : 'rect');
  svg.append(outline);
  canvas.classList.add('drawing-canvas');
  canvas.append(svg);
  const point = event => pointOnPlan(event, canvas, floor, snap && !event.altKey);
  const percentages = ([x, y]) => [x / floor.width * 100, y / floor.length * 100];
  if (wallDrawing) {
    function redraw(hover) {
      const [start, end] = draft.points;
      const target = end ?? hover;
      const side = start && end && hover ? Math.sign(turn(start, end, hover)) : 0;
      outline.setAttribute('d', start && target ? wallPath({ start, end: target, side }) : '');
      svg.replaceChildren(outline);
      for (const [x, y] of draft.points) {
        const anchor = document.createElementNS(svgNS, 'circle');
        anchor.setAttribute('cx', x);
        anchor.setAttribute('cy', y);
        anchor.setAttribute('r', Math.min(floor.width, floor.length) / 85);
        svg.append(anchor);
      }
    }
    canvas.addEventListener('pointermove', event => redraw(point(event)));
    canvas.addEventListener('pointerleave', () => redraw());
    canvas.addEventListener('click', event => {
      const next = point(event);
      const [start, end] = draft.points;
      if (!start) {
        draft.points.push(next);
      } else if (!end) {
        if (Math.hypot(start[0] - next[0], start[1] - next[1]) < 0.1) {
          openingHint('Отметьте конец стены не ближе 10 см от начала.');
          return;
        }
        if (draft.kind === 'wall') { finishWallDrawing({ start, end: next, side: 0 }); return; }
        draft.points.push(next);
      } else {
        const side = Math.sign(turn(start, end, next));
        if (!side || Math.abs(turn(start, end, next)) < 1e-6) {
          openingHint('Выберите сторону полукруга, щёлкнув вне линии между точками.');
          return;
        }
        finishWallDrawing({ start, end, side });
        return;
      }
      redraw();
      updateDraft();
    });
    redraw();
    return;
  }
  if (draft.points) {
    const redraw = hover => {
      const points = [...draft.points, ...(hover ? [hover] : [])].map(percentages);
      outline.setAttribute('points', points.map(pair => pair.join(',')).join(' '));
      svg.replaceChildren(outline);
      for (const [x, y] of draft.points.map(percentages)) {
        const anchor = document.createElementNS(svgNS, 'circle');
        anchor.setAttribute('cx', x);
        anchor.setAttribute('cy', y);
        anchor.setAttribute('r', '1');
        svg.append(anchor);
      }
    };
    canvas.addEventListener('pointermove', event => redraw(point(event)));
    canvas.addEventListener('pointerleave', () => redraw());
    canvas.addEventListener('click', event => {
      const next = point(event);
      const last = draft.points.at(-1);
      if (draft.points.length >= 3) {
        const rect = canvas.getBoundingClientRect();
        const [x, y] = draft.points[0];
        if (Math.hypot(rect.left + x / floor.width * rect.width - event.clientX,
          rect.top + y / floor.length * rect.height - event.clientY) < 12) {
          finishPolygon();
          return;
        }
      }
      if (draft.points.length >= (draft.kind === 'contour' ? 64 : 32) || (last && last[0] === next[0] && last[1] === next[1])) return;
      draft.points.push(next);
      redraw();
      updateDraft();
    });
    redraw();
    return;
  }
  const measurements = document.createElement('output');
  measurements.className = 'draw-measurement';
  measurements.hidden = true;
  canvas.append(measurements);
  let drag = null;
  function rectangle(end) {
    const [x, y] = drag.start;
    return { x: Math.min(x, end[0]), y: Math.min(y, end[1]),
      width: Math.abs(x - end[0]), length: Math.abs(y - end[1]) };
  }
  canvas.addEventListener('pointerdown', event => {
    if (event.button !== 0 || drag) return;
    drag = { id: event.pointerId, start: point(event) };
    canvas.setPointerCapture(event.pointerId);
  });
  canvas.addEventListener('pointermove', event => {
    if (!drag || drag.id !== event.pointerId) return;
    const { x, y, width, length } = rectangle(point(event));
    const format = value => value.toLocaleString('ru-RU', { maximumFractionDigits: 2 });
    measurements.hidden = false;
    measurements.textContent = format(width) + ' × ' + format(length) + ' м';
    measurements.style.left = Math.min(86, (x + width / 2) / floor.width * 100) + '%';
    measurements.style.top = (y + length / 2) / floor.length * 100 + '%';
    for (const [name, value] of Object.entries({
      x: x / floor.width, y: y / floor.length, width: width / floor.width, height: length / floor.length
    })) outline.setAttribute(name, value * 100);
  });
  canvas.addEventListener('pointerup', event => {
    if (!drag || drag.id !== event.pointerId) return;
    const zone = rectangle(point(event));
    drag = null;
    measurements.hidden = true;
    if (zone.width >= 0.1 && zone.length >= 0.1) finishRoom(zone);
  });
  canvas.addEventListener('pointercancel', () => {
    drag = null;
    measurements.hidden = true;
    outline.setAttribute('width', '0');
    outline.setAttribute('height', '0');
  });
}

