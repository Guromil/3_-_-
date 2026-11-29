import { clipRoomToOutline, conflictingNames, openingTypes, outlines, projectOpening, roomConflicts, roomTypes, templates,
  validPartition, validateOutline, validatePlan } from './plans.mjs';
import { floorPieces, signedArea, wallPath, wallPoints, worldZone, zoneFromPoints } from './plan-geometry.mjs';
import {
  editRoomBounds, expandFloorToOutline, installDrawing, installPan, pointOnPlan,
  resizeAgainstWall, resizeLinkedRoom, scaleFloor, snapCoordinate
} from './plan-tools.mjs';

const number = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
const dimensions = [['x', 'X от левого края'], ['y', 'Y от верхнего края'], ['width', 'Ширина'], ['length', 'Длина']];
const shortRoomLabels = { entry: 'Вход', passage: 'Проход', service: 'Окна', stock: 'Склад' };
let clipSequence = 0;

function labelPosition(points) {
  let best = { x: 0.5, y: 0.5, score: 0 };
  for (const y of [0.5, 0.35, 0.65, 0.2, 0.8, 0.1, 0.9]) {
    const cuts = points.flatMap(([x1, y1], index) => {
      const [x2, y2] = points[(index + 1) % points.length];
      return (y1 > y) !== (y2 > y) ? [x1 + (x2 - x1) * (y - y1) / (y2 - y1)] : [];
    }).sort((a, b) => a - b);
    for (let index = 0; index + 1 < cuts.length; index += 2) {
      const score = cuts[index + 1] - cuts[index] - Math.abs(y - 0.5) * 0.4;
      if (score > best.score) best = { x: (cuts[index] + cuts[index + 1]) / 2, y, score };
    }
  }
  return best;
}

function node(tag, text, className) {
  const result = document.createElement(tag);
  if (text != null) result.textContent = text;
  if (className) result.className = className;
  return result;
}

function bindDrag(handle, map, move, finish) {
  handle.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const bounds = map.getBoundingClientRect();
    const start = [event.clientX, event.clientY];
    let moved = false;
    const onMove = next => {
      if (next.pointerId !== event.pointerId) return;
      const offset = [(next.clientX - start[0]) / bounds.width, (next.clientY - start[1]) / bounds.height];
      if (Math.hypot(next.clientX - start[0], next.clientY - start[1]) > 2) moved = true;
      if (moved) move(offset, next, bounds);
    };
    const onUp = end => {
      if (end.pointerId !== event.pointerId) return;
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      handle.removeEventListener('pointercancel', onUp);
      finish(moved);
    };
    handle.setPointerCapture(event.pointerId);
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onUp);
  });
}

const clamp = (value, max) => Math.max(0, Math.min(max, value));
const round = value => Math.round(value * 10000) / 10000;

export function drawPlan(plan, target, editing) {
  target.replaceChildren();
  for (const [index, floor] of plan.entries()) {
    if (![floor.width, floor.length].every(value => Number.isFinite(value) && value > 0)) continue;
    target.append(node('h3', 'Этаж ' + (index + 1) + ' · ' + number.format(floor.width) + ' × ' + number.format(floor.length) + ' м'));
    const scroll = node('div', null, 'plan-scroll');
    const map = node('div', null, 'building-plan');
    const ratio = floor.width / floor.length;
    map.style.aspectRatio = String(ratio);
    map.style.setProperty('--floor-ratio', String(ratio));
    if (editing) {
      map.style.width = 'min(' + editing.zoom + '%, ' + (ratio * editing.zoom * 0.49) + 'vh)';
      map.style.minWidth = '0';
      const step = Math.max(floor.width, floor.length) > 40 ? 5 : 1;
      map.style.backgroundSize = (step / floor.width * 100) + '% ' + (step / floor.length * 100) + '%';
      installPan(scroll, editing.mode === 'pan');
    }
    const outline = floor.outline ?? outlines.rectangle;
    if (floor.reference) {
      const image = node('img', null, 'floor-reference');
      image.alt = 'Загруженный план этажа';
      image.src = floor.reference.image;
      image.style.opacity = floor.reference.opacity;
      map.classList.add('has-floor-reference');
      map.append(image);
    }
    const ns = 'http://www.w3.org/2000/svg';
    const line = document.createElementNS(ns, 'svg');
    line.setAttribute('class', 'plan-outline');
    line.setAttribute('viewBox', '0 0 100 100');
    line.setAttribute('preserveAspectRatio', 'none');
    line.setAttribute('aria-hidden', 'true');
    const boundary = document.createElementNS(ns, 'polygon');
    const redrawOutline = () => boundary.setAttribute('points', outline.map(([x, y]) => x * 100 + ',' + y * 100).join(' '));
    redrawOutline();
    line.append(boundary);
    map.append(line);
    const guides = node('div', null, 'plan-guides');
    const geometryUpdates = [];
    const roomUpdates = [];
    const roomNodes = [];
    let boundaryPieces;
    const redrawRooms = () => {
      boundaryPieces = undefined;
      for (const updateRoom of roomUpdates) updateRoom();
      if (!editing) return;
      const pairs = roomConflicts(floor);
      const marked = new Set(pairs.flat());
      roomNodes.forEach((room, index) => room.classList.toggle('overlapping-room', marked.has(index)));
      editing.reportConflicts(floor, pairs);
    };
    function showGuides(alignments = []) {
      guides.replaceChildren(...alignments.filter(([, value]) => Number.isFinite(value)).map(([axis, value]) => {
        const guide = node('span', null, 'plan-guide guide-' + axis);
        guide.style[axis === 'x' ? 'left' : 'top'] = value / (axis === 'x' ? floor.width : floor.length) * 100 + '%';
        return guide;
      }));
    }
    if (editing) map.append(guides);
    for (const [roomIndex, room] of floor.rooms.entries()) {
      if (![room.x, room.y, room.width, room.length].every(Number.isFinite)) continue;
      const zone = node('div', null, 'plan-room');
      const face = node('div', null, 'room-face');
      const caption = node('div', null, 'room-caption');
      zone.dataset.type = room.type;
      const sizeText = node('small');
      const name = room.name || 'Новая зона';
      const shortLabel = node('strong', shortRoomLabels[room.type] ?? name.split(' ')[0], 'room-short');
      shortLabel.setAttribute('aria-hidden', 'true');
      zone.setAttribute('role', 'group');
      zone.setAttribute('aria-label', name);
      caption.append(node('strong', name, 'room-name'), shortLabel, sizeText);
      face.append(caption);
      zone.append(face);
      const vertices = [];
      let clipShape;
      let roomStroke;
      if (room.points) {
        const svg = document.createElementNS(ns, 'svg');
        svg.classList.add('plan-clip-def');
        svg.setAttribute('aria-hidden', 'true');
        const definition = document.createElementNS(ns, 'clipPath');
        definition.id = 'plan-room-clip-' + (++clipSequence);
        definition.setAttribute('clipPathUnits', 'objectBoundingBox');
        clipShape = document.createElementNS(ns, 'path');
        definition.append(clipShape);
        svg.append(definition);
        zone.append(svg);
        face.style.clipPath = 'url(#' + definition.id + ')';
        const border = document.createElementNS(ns, 'svg');
        border.classList.add('room-border');
        border.setAttribute('viewBox', '0 0 1 1');
        border.setAttribute('preserveAspectRatio', 'none');
        border.setAttribute('aria-hidden', 'true');
        roomStroke = document.createElementNS(ns, 'polygon');
        border.append(roomStroke);
        face.prepend(border);
      }
      function positionRoom() {
        zone.style.left = room.x / floor.width * 100 + '%';
        zone.style.top = room.y / floor.length * 100 + '%';
        zone.style.width = room.width / floor.width * 100 + '%';
        zone.style.height = room.length / floor.length * 100 + '%';
        if (room.points) boundaryPieces ??= floorPieces(outline, floor.width, floor.length);
        const clipped = clipRoomToOutline(floor, room, boundaryPieces);
        const recoverable = editing?.mode === 'rooms';
        zone.hidden = !clipped.area && !recoverable;
        zone.classList.toggle('cut-room', clipped.partial || Boolean(room.points));
        zone.classList.toggle('polygon-room', Boolean(room.points));
        zone.classList.toggle('outside-room', !clipped.area);
        if (clipShape) {
          const paths = clipped.parts?.length ? clipped.parts : [room.points];
          clipShape.setAttribute('d', paths.map(points => 'M' + points.map(pair => pair.join(' ')).join(' L') + ' Z').join(' '));
          roomStroke.setAttribute('points', room.points.map(pair => pair.join(',')).join(' '));
          for (const [index, vertex] of vertices.entries()) {
            vertex.style.left = room.points[index][0] * 100 + '%';
            vertex.style.top = room.points[index][1] * 100 + '%';
          }
        } else {
          face.style.clipPath = clipped.partial && clipped.points.length
            ? 'polygon(' + clipped.points.map(([x, y]) => x * 100 + '% ' + y * 100 + '%').join(',') + ')' : '';
        }
        const anchor = (room.points || clipped.partial) && clipped.area ? labelPosition(clipped.points) : { x: 0.5, y: 0.5 };
        caption.style.left = anchor.x * 100 + '%';
        caption.style.top = anchor.y * 100 + '%';
        sizeText.textContent = room.points || clipped.partial ? number.format(clipped.area) + ' м²'
          : number.format(room.width) + ' × ' + number.format(room.length) + ' м';
        zone.title = room.name + ' · ' + sizeText.textContent;
      }
      roomUpdates.push(positionRoom);
      roomNodes[roomIndex] = zone;
      if (editing?.mode === 'rooms') {
        zone.classList.add('movable-room');
        const selected = editing.room === roomIndex;
        zone.classList.toggle('selected-room', selected);
        const directions = [['n', 'верхняя сторона'], ['ne', 'верхний правый угол'], ['e', 'правая сторона'],
          ['se', 'нижний правый угол'], ['s', 'нижняя сторона'], ['sw', 'нижний левый угол'],
          ['w', 'левая сторона'], ['nw', 'верхний левый угол']];
        const handles = [[zone, 'move']];
        if (selected && !room.points) for (const [direction, label] of directions) {
          const resize = node('button', null, 'resize-room handle-' + direction);
          resize.type = 'button';
          resize.setAttribute('aria-label', name + ' · ' + label);
          zone.append(resize);
          handles.push([resize, direction]);
        }
        if (selected && room.points) for (const [index] of room.points.entries()) {
          const handle = node('button', null, 'room-vertex');
          handle.type = 'button';
          handle.setAttribute('aria-label', name + ' · вершина ' + (index + 1));
          vertices.push(handle);
          let original;
          let moved;
          handle.addEventListener('pointerdown', () => { original = worldZone(room); moved = false; });
          const changeVertex = (points, next) => {
            const candidate = zoneFromPoints(points.map((point, position) => position === index ? next : point));
            if (!candidate) return false;
            try { validateOutline(candidate.points, 'Зона', 32); } catch { return false; }
            if (!moved) editing.remember();
            moved = true;
            Object.assign(room, candidate);
            redrawRooms();
            return true;
          };
          bindDrag(handle, map, ([x, y], event) => {
            const next = [snapCoordinate(original[index][0] + x * floor.width, floor.width, editing.snap && !event.altKey),
              snapCoordinate(original[index][1] + y * floor.length, floor.length, editing.snap && !event.altKey)];
            changeVertex(original, next);
          }, () => editing.selectRoom(roomIndex, moved));
          handle.addEventListener('keydown', event => {
            const delta = { ArrowLeft: [-0.1, 0], ArrowRight: [0.1, 0], ArrowUp: [0, -0.1], ArrowDown: [0, 0.1] }[event.key];
            if (!delta) return;
            event.preventDefault();
            original = worldZone(room);
            moved = false;
            if (changeVertex(original, original[index].map((value, axis) => snapCoordinate(value + delta[axis], axis ? floor.length : floor.width, false)))) {
              editing.selectRoom(roomIndex, true, index);
            }
          });
          zone.append(handle);
        }
        for (const [handle, direction] of handles) {
          let initial;
          let originalRooms;
          let edited;
          handle.addEventListener('pointerdown', event => {
            if (handle === zone && event.target.closest('.resize-room, .room-vertex')) return;
            initial = { ...room, room };
            originalRooms = floor.rooms.map(item => ({ ...item }));
            edited = false;
          });
          const update = ([x, y], event, bounds) => {
            if (!edited) editing.remember();
            edited = true;
            for (const [index, original] of originalRooms.entries()) Object.assign(floor.rooms[index], original);
            const result = editRoomBounds(initial, floor, direction, [x * floor.width, y * floor.length], {
              grid: editing.snap && !event.altKey, magnet: !event.altKey,
              threshold: [7 * floor.width / bounds.width, 7 * floor.length / bounds.height]
            });
            if (direction === 'move') Object.assign(room, result.bounds);
            else resizeLinkedRoom(floor.rooms, originalRooms, roomIndex, result.bounds);
            showGuides(result.guides);
            redrawRooms();
          };
          bindDrag(handle, map, update, changed => { showGuides(); editing.selectRoom(roomIndex, changed); });
        }
      }
      map.append(zone);
    }
    redrawRooms();
    if (editing?.mode === 'outline') {
      const walls = document.createElementNS(ns, 'svg');
      walls.setAttribute('class', 'plan-wall-targets');
      walls.setAttribute('viewBox', '0 0 100 100');
      walls.setAttribute('preserveAspectRatio', 'none');
      const redraw = () => {
        redrawOutline();
        for (const update of geometryUpdates) update();
        redrawRooms();
      };
      const orientation = Math.sign(outline.reduce((sum, [x, y], index) => {
        const [nextX, nextY] = outline[(index + 1) % outline.length];
        return sum + x * nextY - nextX * y;
      }, 0));
      const movementTip = node('output', null, 'wall-movement');
      movementTip.hidden = true;
      scroll.append(movementTip);
      for (const [index, a] of outline.entries()) {
        const b = outline[(index + 1) % outline.length];
        const hit = document.createElementNS(ns, 'line');
        const positionWall = () => {
          Object.entries({ x1: a[0], y1: a[1], x2: b[0], y2: b[1] }).forEach(([key, value]) => hit.setAttribute(key, value * 100));
        };
        hit.classList.add('wall-target');
        positionWall();
        geometryUpdates.push(positionWall);
        walls.append(hit);
        let start;
        let normal;
        let originalRooms;
        let edited;
        hit.addEventListener('pointerdown', () => {
          start = [[a[0] * floor.width, a[1] * floor.length], [b[0] * floor.width, b[1] * floor.length]];
          const [dx, dy] = [start[1][0] - start[0][0], start[1][1] - start[0][1]];
          const length = Math.hypot(dx, dy);
          normal = length > 1e-8 ? [-dy / length, dx / length] : [0, 0];
          originalRooms = floor.rooms.map(room => ({ ...room }));
          edited = false;
        });
        bindDrag(hit, map, ([x, y], event) => {
          const offset = x * floor.width * normal[0] + y * floor.length * normal[1];
          let movement = editing.snap && !event.altKey ? Math.round(offset * 4) / 4 : offset;
          if (!edited && Math.abs(movement) < 1e-8) return;
          if (!edited) editing.remember();
          edited = true;
          for (const [position, original] of originalRooms.entries()) Object.assign(floor.rooms[position], original);
          movement = resizeAgainstWall(floor.rooms, originalRooms, start, normal, movement, orientation);
          for (const [position, point] of [a, b].entries()) {
            point[0] = (start[position][0] + movement * normal[0]) / floor.width;
            point[1] = (start[position][1] + movement * normal[1]) / floor.length;
          }
          movementTip.hidden = false;
          movementTip.textContent = 'Смещение стены · ' + number.format(Math.abs(movement)) + ' м';
          redraw();
        }, () => {
          movementTip.hidden = true;
          editing.finishWall(index, edited);
        });
      }
      map.append(walls);
      for (const [index, point] of outline.entries()) {
        const handle = node('button', null, 'outline-point');
        handle.type = 'button';
        handle.setAttribute('aria-label', 'Точка контура ' + (index + 1));
        handle.setAttribute('aria-pressed', String(index === editing.selected));
        function positionPoint() {
          handle.style.left = point[0] * 100 + '%';
          handle.style.top = point[1] * 100 + '%';
        }
        positionPoint();
        geometryUpdates.push(positionPoint);
        let start;
        let edited;
        handle.addEventListener('pointerdown', () => { start = [...point]; edited = false; });
        bindDrag(handle, map, ([x, y]) => {
          if (!edited) editing.remember();
          edited = true;
          point[0] = snapCoordinate((start[0] + x) * floor.width, floor.width, editing.snap) / floor.width;
          point[1] = snapCoordinate((start[1] + y) * floor.length, floor.length, editing.snap) / floor.length;
          redraw();
        }, changed => editing.select(index, changed));
        handle.addEventListener('click', () => editing.select(index, false));
        handle.addEventListener('keydown', event => {
          const delta = { ArrowLeft: [-0.01, 0], ArrowRight: [0.01, 0], ArrowUp: [0, -0.01], ArrowDown: [0, 0.01] }[event.key];
          if (!delta) return;
          event.preventDefault();
          editing.remember();
          point[0] = round(clamp(point[0] + delta[0], 1));
          point[1] = round(clamp(point[1] + delta[1], 1));
          redraw();
          editing.select(index, true, true);
        });
        map.append(handle);
      }
    }
    if (floor.walls?.length) {
      const layer = document.createElementNS(ns, 'svg');
      layer.setAttribute('class', 'partition-layer');
      layer.setAttribute('viewBox', `0 0 ${floor.width} ${floor.length}`);
      layer.setAttribute('preserveAspectRatio', 'none');
      for (const [index, wall] of floor.walls.entries()) {
        const line = document.createElementNS(ns, 'path');
        const isEditing = editing?.mode === 'partitions';
        const active = isEditing && editing.partition === index;
        line.classList.add('partition-wall');
        line.classList.toggle('selected-partition', active);
        const handles = [];
        const position = () => {
          line.setAttribute('d', wallPath(wall));
          for (const [key, handle] of handles) {
            handle.style.left = wall[key][0] / floor.width * 100 + '%';
            handle.style.top = wall[key][1] / floor.length * 100 + '%';
          }
        };
        const dragWall = (target, endpoints) => {
          let original;
          let moved;
          target.addEventListener('pointerdown', () => { original = structuredClone(wall); moved = false; });
          bindDrag(target, map, ([dx, dy], event) => {
            const current = { ...original };
            const spans = [floor.width, floor.length];
            const delta = [dx * spans[0], dy * spans[1]];
            const snap = editing.snap && !event.altKey;
            if (endpoints.length === 2) {
              const points = wallPoints(original);
              for (const [axis, limit] of spans.entries()) {
                const values = points.map(point => point[axis]);
                const step = snap ? Math.round(delta[axis] * 4) / 4 : round(delta[axis]);
                delta[axis] = Math.max(-Math.min(...values), Math.min(limit - Math.max(...values), step));
              }
            }
            for (const key of endpoints) {
              current[key] = original[key].map((value, axis) => endpoints.length === 2
                ? value + delta[axis] : snapCoordinate(value + delta[axis], spans[axis], snap));
            }
            if (!validPartition(floor, current)) return;
            if (!moved) editing.remember();
            moved = true;
            Object.assign(wall, current);
            position();
          }, () => editing.selectPartition(index, moved));
        };
        if (isEditing) {
          line.classList.add('interactive-partition');
          line.setAttribute('tabindex', '0');
          line.setAttribute('role', 'button');
          line.setAttribute('aria-label', (wall.side ? 'Полукруглая стена ' : 'Прямая стена ') + (index + 1));
          line.addEventListener('keydown', event => {
            if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); editing.selectPartition(index, false); }
          });
          dragWall(line, ['start', 'end']);
        }
        if (active) for (const [key, label] of [['start', 'Начало стены'], ['end', 'Конец стены']]) {
          const handle = node('button', null, 'outline-point partition-point');
          handle.type = 'button';
          handle.setAttribute('aria-label', label);
          handles.push([key, handle]);
          dragWall(handle, [key]);
          map.append(handle);
        }
        position();
        layer.append(line);
      }
      map.append(layer);
    }
    for (const [index, opening] of (floor.openings ?? []).entries()) {
      const interactive = editing?.mode === 'openings';
      const marker = node(interactive ? 'button' : 'span', null, 'plan-opening');
      marker.dataset.type = opening.type;
      if (interactive) marker.type = 'button';
      const direction = node('span', null, 'opening-symbol');
      direction.setAttribute('aria-hidden', 'true');
      marker.append(direction);
      function position() {
        const placement = projectOpening(floor, opening);
        if (!placement) return;
        marker.style.left = placement.x / floor.width * 100 + '%';
        marker.style.top = placement.y / floor.length * 100 + '%';
        marker.style.width = opening.width / floor.width * 100 + '%';
        marker.style.transform = 'translate(-50%, -50%) rotate(' + placement.angle + 'deg)';
        marker.title = openingTypes[opening.type] + ' · ' + number.format(opening.width) + ' м';
        if (interactive) marker.setAttribute('aria-label', marker.title);
      }
      position();
      geometryUpdates.push(position);
      if (interactive) {
        marker.setAttribute('aria-pressed', String(index === editing.opening));
        let original;
        let moved;
        marker.addEventListener('pointerdown', () => { original = projectOpening(floor, opening); moved = false; });
        bindDrag(marker, map, ([x, y]) => {
          if (!original) return;
          if (!moved) editing.remember();
          moved = true;
          const wall = projectOpening(floor, {
            x: snapCoordinate(original.x + x * floor.width, floor.width, editing.snap),
            y: snapCoordinate(original.y + y * floor.length, floor.length, editing.snap), width: opening.width
          });
          if (!wall) return;
          opening.x = clamp(wall.x, floor.width);
          opening.y = clamp(wall.y, floor.length);
          position();
        }, changed => editing.selectOpening(index, changed));
        marker.addEventListener('keydown', event => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            editing.selectOpening(index, false);
          }
        });
      }
      map.append(marker);
    }
    if (editing?.draft) {
      if (editing.draft.kind !== 'opening') installDrawing(map, floor, editing.draft, editing);
      else {
        map.classList.add('drawing-canvas');
        map.addEventListener('click', event => {
          const [x, y] = pointOnPlan(event, map, floor, false);
          const wall = projectOpening(floor, { x, y });
          const bounds = map.getBoundingClientRect();
          const near = wall && wall.distance * (bounds.width / floor.width) <= 24;
          if (near) editing.placeOpening({ x, y }, wall);
          else editing.openingHint('Щёлкните по линии наружной стены.');
        });
      }
    }
    scroll.append(map);
    target.append(scroll);
    if (target.classList.contains('printed-plan')) {
      const dimensionsList = node('ul', null, 'plan-dimensions');
      for (const room of floor.rooms) {
        if (!room.name) continue;
        const clipped = clipRoomToOutline(floor, room);
        const measurement = room.points || clipped.partial ? number.format(clipped.area) + ' м²'
          : number.format(room.width) + ' × ' + number.format(room.length) + ' м';
        dimensionsList.append(node('li', room.name + ' · ' + measurement));
      }
      for (const opening of floor.openings ?? []) {
        dimensionsList.append(node('li', openingTypes[opening.type] + ' · ' + number.format(opening.width) + ' м'));
      }
      target.append(dimensionsList);
    }
  }
}

function inputField(label, value, change, numeric = false, min = 0.1, eventName = 'input') {
  const wrapper = node('label', label);
  const input = node('input');
  input.type = numeric ? 'number' : 'text';
  if (numeric) {
    input.min = min;
    input.max = 1000;
    input.step = 'any';
  } else {
    input.maxLength = 80;
  }
  input.value = value ?? '';
  input.addEventListener(eventName, () => change(numeric ? (input.value === '' ? null : Number(input.value)) : input.value));
  wrapper.append(input);
  return wrapper;
}

const blankFloor = () => ({ width: 10, length: 10, rooms: [] });

export async function readFloorImage(file) {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || !file.size || file.size > 12_000_000) {
    throw new Error('Выберите JPG, PNG или WebP размером до 12 МБ.');
  }
  const url = URL.createObjectURL(file);
  const image = new Image();
  try {
    image.src = url;
    await image.decode();
    const scratch = document.createElement('canvas');
    const limit = Math.min(1, 1500 / Math.max(image.naturalWidth, image.naturalHeight));
    const ctx = scratch.getContext('2d');
    if (!ctx) throw new Error('Браузер не смог обработать изображение.');
    for (const resize of [1, 0.8, 0.6]) {
      scratch.width = Math.max(1, Math.round(image.naturalWidth * limit * resize));
      scratch.height = Math.max(1, Math.round(image.naturalHeight * limit * resize));
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, scratch.width, scratch.height);
      ctx.drawImage(image, 0, 0, scratch.width, scratch.height);
      const data = scratch.toDataURL('image/jpeg', 0.86);
      if (data.startsWith('data:image/jpeg;') && data.length <= 360_000) {
        return { data, ratio: image.naturalHeight / image.naturalWidth };
      }
    }
    throw new Error('Выберите изображение с меньшим разрешением.');
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function createPlanEditor(target, { canvas, floorCount, setSize, onFloorCount, matchingTemplates = false }) {
  const lifecycle = new AbortController();
  let plan = [];
  let floorIndex = 0;
  let selected = 0;
  let activeRoom = 0;
  let activeOpening = 0;
  let activePartition = 0;
  let editMode = 'rooms';
  let draft = null;
  let snap = false;
  let zoom = 100;
  let history = [];
  let future = [];
  const mode = node('select');
  const fields = node('div', null, 'plan-fields');
  const preview = node('div', null, 'plan-preview');
  const tools = node('div', null, 'canvas-tools');
  const validation = node('p', null, 'plan-validation');
  const overlaps = node('p', null, 'plan-validation plan-overlaps');
  const uploadStatus = node('p', null, 'plan-upload-status');
  uploadStatus.setAttribute('role', 'status');
  const upload = node('input');
  upload.type = 'file';
  upload.accept = 'image/jpeg,image/png,image/webp';
  upload.hidden = true;
  validation.setAttribute('role', 'status');
  overlaps.setAttribute('role', 'status');
  mode.append(new Option('Без плана', ''), ...Object.entries(templates).map(([id, template]) => new Option(template.label, id)),
    new Option('Своя планировка с размерами', 'custom'));
  const label = node('label', 'Вариант планировки');
  label.append(mode);
  target.append(label, fields);
  canvas.append(tools, uploadStatus, preview, upload);

  upload.addEventListener('change', async () => {
    const file = upload.files[0];
    upload.value = '';
    if (!file) return;
    const currentPlan = plan;
    const index = floorIndex;
    uploadStatus.textContent = 'Загружаем изображение…';
    try {
      const { data, ratio } = await readFloorImage(file);
      if (currentPlan !== plan) return;
      remember();
      if (!plan.length) {
        plan = Array.from({ length: Math.min(24, Math.max(1, floorCount() || 1)) }, blankFloor);
        plan[index].length = Math.min(1000, Math.max(0.1, Math.round(plan[index].width * ratio * 100) / 100));
      }
      plan[index].reference = { image: data, opacity: plan[index].rooms.length ? 0.6 : 1 };
      draft = null;
      mode.value = 'custom';
      uploadStatus.textContent = 'План загружен.';
      render();
    } catch (error) {
      uploadStatus.textContent = error.message;
    }
  });

  function uploadButton(text) {
    const button = node('button', text);
    button.type = 'button';
    button.addEventListener('click', () => upload.click());
    return button;
  }

  function remember() {
    history.push(structuredClone(plan));
    if (history.length > 25) history.shift();
    const undo = tools.querySelector('[data-undo]');
    if (undo) undo.disabled = false;
    future = [];
    const redo = tools.querySelector('[data-redo]');
    if (redo) redo.disabled = true;
  }

  function traverse(back) {
    const source = back ? history : future;
    const destination = back ? future : history;
    if (!source.length || draft) return;
    destination.push(structuredClone(plan));
    plan = source.pop();
    if (plan.length) onFloorCount?.(plan.length);
    floorIndex = Math.min(floorIndex, Math.max(0, plan.length - 1));
    selected = 0;
    activeRoom = 0;
    activeOpening = 0;
    activePartition = 0;
    mode.value = 'custom';
    render();
  }

  function changeZoom(next) {
    zoom = Math.max(50, Math.min(300, next));
    const percent = tools.querySelector('[data-zoom]');
    if (percent) percent.textContent = zoom + '%';
    renderPreview({ keepCenter: true });
  }

  function addZone(floor, zone) {
    remember();
    floor.rooms.push({ ...zone, name: 'Зона ' + (floor.rooms.length + 1), type: 'staff' });
    activeRoom = floor.rooms.length - 1;
    draft = null;
    mode.value = 'custom';
    render();
    fields.querySelector('.plan-zone input')?.focus({ preventScroll: true });
  }

  function finishPolygon() {
    if (!draft?.points || draft.points.length < 3) return;
    const floor = plan[floorIndex];
    if (draft.kind === 'polygon') {
      const zone = zoneFromPoints(draft.points);
      if (!zone) { validation.textContent = 'Размер зоны должен быть не менее 10 см по каждой стороне.'; return; }
      try { validateOutline(zone.points, 'Зона', 32); }
      catch (error) { validation.textContent = error.message; return; }
      addZone(floor, zone);
      return;
    }
    if (draft.kind !== 'contour') return;
    const outline = draft.points.map(([x, y]) => [x / floor.width, y / floor.length]);
    try { validatePlan([{ ...floor, outline, rooms: [], openings: [] }], 1); }
    catch (error) { validation.textContent = error.message; return; }
    remember();
    floor.outline = outline;
    draft = null;
    selected = 0;
    mode.value = 'custom';
    render();
  }

  function finishWallDrawing(wall) {
    const floor = plan[floorIndex];
    if (draft.kind === 'outer-arc') {
      const candidate = structuredClone(floor);
      const curve = wallPoints(wall, 16).slice(1, -1).map(([x, y]) => [x / floor.width, y / floor.length]);
      candidate.outline.splice(draft.edge + 1, 0, ...curve);
      expandFloorToOutline(candidate);
      try { validatePlan([{ ...candidate, rooms: [] }], 1); }
      catch (error) { validation.textContent = error.message; return; }
      remember();
      plan[floorIndex] = candidate;
    } else {
      if (!validPartition(floor, wall)) {
        validation.textContent = 'Стена выходит за габариты этажа. Попробуйте другую сторону дуги.';
        return;
      }
      remember();
      floor.walls ??= [];
      floor.walls.push(wall);
      activePartition = floor.walls.length - 1;
    }
    draft = null;
    mode.value = 'custom';
    render();
  }

  function reportConflicts(floor, pairs) {
    const message = pairs.length ? 'Пересекаются зоны · ' + conflictingNames(floor, pairs).join(', ') + '.' : '';
    if (overlaps.textContent !== message) overlaps.textContent = message;
  }

  function checkPlan() {
    validation.textContent = '';
    canvas.classList.remove('invalid-plan');
    if (!plan.length || draft) return;
    try { validatePlan(plan, plan.length); }
    catch (error) {
      if (!overlaps.textContent || !error.message.startsWith('Пересекаются зоны на этаже ' + (floorIndex + 1) + ' ·')) {
        validation.textContent = error.message;
      }
      canvas.classList.add('invalid-plan');
    }
  }

  function renderPreview({ keepCenter = false } = {}) {
    const floor = plan[floorIndex];
    overlaps.textContent = '';
    const previous = preview.querySelector('.plan-scroll');
    const oldWidth = previous?.querySelector('.building-plan')?.offsetWidth;
    const x = previous?.scrollLeft ?? 0;
    const y = previous?.scrollTop ?? 0;
    drawPlan(floor ? [floor] : [], preview, {
      mode: draft ? 'draft' : editMode, selected, room: activeRoom, opening: activeOpening, partition: activePartition, draft, snap, zoom, remember,
      finishPolygon, finishWallDrawing, reportConflicts,
      updateDraft() {
        const finish = tools.querySelector('[data-finish]');
        const back = tools.querySelector('[data-back-point]');
        if (finish) finish.disabled = draft.points.length < 3;
        if (back) back.disabled = !draft.points.length;
        validation.textContent = '';
        const hint = tools.querySelector('[data-draw-instructions]');
        if (hint) hint.textContent = instructions();
      },
      finishRoom(zone) { addZone(floor, zone); },
      placeOpening(point, wall) {
        const type = draft.type;
        const width = Math.min(type === 'door' ? 0.9 : 1.2, Math.floor(wall.length * 100) / 100);
        if (width < 0.1) { validation.textContent = 'Выбранный участок стены слишком короткий.'; return; }
        const center = projectOpening(floor, { ...point, width });
        const opening = { type, x: clamp(center.x, floor.width), y: clamp(center.y, floor.length), width };
        try { validatePlan([{ ...floor, rooms: [], openings: [...(floor.openings ?? []), opening] }], 1); }
        catch (error) { validation.textContent = error.message; return; }
        remember();
        floor.openings ??= [];
        floor.openings.push(opening);
        activeOpening = floor.openings.length - 1;
        draft = null;
        mode.value = 'custom';
        render();
      },
      openingHint(message) { validation.textContent = message; },
      selectOpening(index, changed) {
        if (!changed && index === activeOpening) return;
        activeOpening = index;
        if (changed) mode.value = 'custom';
        render();
      },
      selectRoom(index, changed, vertex) {
        if (!changed && index === activeRoom) return;
        activeRoom = index;
        if (changed) mode.value = 'custom';
        render();
        if (vertex != null) preview.querySelectorAll('.selected-room .room-vertex')[vertex]?.focus({ preventScroll: true });
      },
      selectPartition(index, changed) {
        if (!changed && index === activePartition) return;
        activePartition = index;
        if (changed) mode.value = 'custom';
        render();
      },
      finishWall(index, changed) {
        selected = index;
        if (changed) {
          expandFloorToOutline(floor);
          mode.value = 'custom';
        }
        render();
      },
      select(index, changed, keyboard) {
        selected = index;
        if (changed) {
          mode.value = 'custom';
          checkPlan();
        }
        for (const [position, handle] of [...preview.querySelectorAll('.outline-point')].entries()) {
          handle.setAttribute('aria-pressed', String(position === index));
          if (keyboard && position === index) handle.focus();
        }
      }
    });
    const viewport = preview.querySelector('.plan-scroll');
    const newMap = viewport?.querySelector('.building-plan');
    if (viewport && oldWidth && newMap) {
      const ratio = keepCenter ? newMap.offsetWidth / oldWidth : 1;
      viewport.scrollLeft = (x + viewport.clientWidth / 2) * ratio - viewport.clientWidth / 2;
      viewport.scrollTop = (y + viewport.clientHeight / 2) * ratio - viewport.clientHeight / 2;
    }
    if (!floor) {
      const empty = node('div', null, 'canvas-empty');
      const start = node('button', 'Создать план');
      start.type = 'button';
      start.addEventListener('click', () => {
        mode.value = 'custom';
        mode.dispatchEvent(new Event('change'));
      });
      const actions = node('div', null, 'actions');
      actions.append(start, uploadButton('Загрузить план'));
      empty.append(node('p', 'Начните с пустого плана, шаблона или изображения.'), actions);
      preview.append(empty);
    }
    const heading = preview.querySelector('h3');
    if (heading && floorIndex) heading.textContent = heading.textContent.replace('Этаж 1', 'Этаж ' + (floorIndex + 1));
    checkPlan();
  }

  function instructions() {
    if (draft?.kind === 'contour' || draft?.kind === 'polygon') return 'Отметьте углы щелчками. Для замыкания нажмите на первую точку.';
    if (draft?.kind === 'room') return 'Протяните от одного угла зоны до противоположного.';
    if (draft?.kind === 'opening') return 'Щёлкните по наружной стене.';
    if (draft?.kind === 'outer-arc' || draft?.kind === 'arc' && draft.points.length === 2) return 'Щёлкните с той стороны, куда должен выгибаться полукруг.';
    if (draft?.kind === 'wall' || draft?.kind === 'arc') return draft.points.length ? 'Щёлкните на конце стены.' : 'Щёлкните в точке начала стены.';
    if (editMode === 'outline') return 'Перетащите наружную стену или её угол. Чтобы закруглить участок, выберите его начало.';
    if (editMode === 'partitions') return 'Добавьте прямую или полукруглую стену. Перетаскивайте стену или её концы.';
    if (editMode === 'openings') return 'Выберите или перетащите проём на плане.';
    if (editMode === 'pan') return 'Перетащите полотно, чтобы увидеть другую часть плана.';
    return 'Перетащите зону или измените её форму за ручки. Alt отключает привязку.';
  }

  function render() {
    fields.replaceChildren();
    tools.replaceChildren();
    if (plan.length) {
      const floor = plan[floorIndex];
      floor.outline ??= structuredClone(outlines.rectangle);
      const floorSelect = node('select');
      floorSelect.append(...plan.map((_, index) => new Option('Этаж ' + (index + 1), index)));
      floorSelect.value = floorIndex;
      floorSelect.addEventListener('change', () => {
        floorIndex = Number(floorSelect.value); selected = 0; activeRoom = 0; activeOpening = 0; activePartition = 0; draft = null; render();
      });
      const floorLabel = node('label', 'Этаж');
      floorLabel.append(floorSelect);
      const addFloor = node('button', 'Добавить этаж', 'secondary-button');
      addFloor.type = 'button';
      addFloor.disabled = plan.length >= 24 || Boolean(draft);
      addFloor.addEventListener('click', () => {
        remember();
        plan.push(blankFloor());
        floorIndex = plan.length - 1;
        onFloorCount?.(plan.length);
        selected = 0;
        activeRoom = 0;
        activeOpening = 0;
        activePartition = 0;
        editMode = 'rooms';
        mode.value = 'custom';
        uploadStatus.textContent = '';
        render();
      });
      const floorActions = node('div', null, 'floor-actions');
      floorActions.append(floorLabel, addFloor);
      fields.append(floorActions);
      const sizing = node('div', null, 'plan-inputs');
      for (const [key, text] of dimensions.slice(2)) {
        const dimension = inputField(text + ' этажа, м', floor[key], value => {
          if (!Number.isFinite(value) || value < 0.1 || value > 1000 || value === floor[key]) return;
          remember();
          scaleFloor(floor, key, value);
          mode.value = 'custom';
          syncZoneMeasurements();
          renderPreview();
        }, true);
        dimension.querySelector('input').required = true;
        dimension.querySelector('input').disabled = Boolean(draft);
        sizing.append(dimension);
      }
      fields.append(sizing);
      const reference = node('details', null, 'editor-extras');
      reference.append(node('summary', 'Подложка этажа'));
      const referenceFields = node('div', null, 'editor-extra-fields');
      referenceFields.append(uploadButton(floor.reference ? 'Заменить изображение' : 'Загрузить план'));
      if (floor.reference) {
        const opacity = node('input');
        opacity.type = 'range';
        opacity.min = '10';
        opacity.max = '100';
        opacity.value = Math.round(floor.reference.opacity * 100);
        opacity.addEventListener('change', () => {
          remember();
          floor.reference.opacity = Number(opacity.value) / 100;
          renderPreview();
        });
        const opacityLabel = node('label', 'Видимость подложки');
        opacityLabel.append(opacity);
        const remove = node('button', 'Убрать подложку', 'secondary-button');
        remove.type = 'button';
        remove.addEventListener('click', () => {
          remember();
          delete floor.reference;
          uploadStatus.textContent = '';
          render();
        });
        referenceFields.append(opacityLabel, remove);
      }
      reference.append(referenceFields);
      fields.append(reference);
      const toolbar = node('div', null, 'plan-toolbar');
      const contextual = node('div', null, 'plan-toolbar contextual-tools');
      const tool = (text, handler, disabled = false, pressed) => {
        const control = node('button', text);
        control.type = 'button';
        control.disabled = disabled;
        if (typeof pressed === 'boolean') control.setAttribute('aria-pressed', String(pressed));
        control.addEventListener('click', handler);
        toolbar.append(control);
        return control;
      };
      tools.append(toolbar, contextual);
      if (draft) {
        if (['contour', 'polygon'].includes(draft.kind)) {
          tool(draft.kind === 'contour' ? 'Замкнуть контур' : 'Замкнуть зону', finishPolygon, draft.points.length < 3).dataset.finish = '';
        }
        if (draft.points && draft.kind !== 'outer-arc') {
          tool('Убрать последнюю точку', () => { draft.points.pop(); render(); }, !draft.points.length).dataset.backPoint = '';
        }
        if (draft.kind === 'outer-arc') {
          const [start, end] = draft.points;
          const inside = Math.sign(signedArea(floor.outline)) || 1;
          tool('Выгнуть наружу', () => finishWallDrawing({ start, end, side: -inside }));
          tool('Выгнуть внутрь', () => finishWallDrawing({ start, end, side: inside }));
        }
        tool('Отменить рисование', () => { draft = null; render(); });
      } else {
        for (const [key, label] of [['rooms', 'Зоны'], ['outline', 'Контур'], ['partitions', 'Стены'], ['openings', 'Проёмы'], ['pan', 'Рука']]) {
          tool(label, () => { editMode = key; render(); }, false, editMode === key);
        }
        const undo = tool('Отменить', () => traverse(true), !history.length);
        undo.dataset.undo = '';
        undo.title = 'Отменить (Ctrl+Z)';
        const redo = tool('Повторить', () => traverse(false), !future.length);
        redo.dataset.redo = '';
        redo.title = 'Повторить (Ctrl+Shift+Z)';
      }
      if (editMode === 'outline' && !draft) {
        contextual.append(tool('Нарисовать контур', () => { draft = { kind: 'contour', points: [] }; render(); }));
        contextual.append(tool('Полукруг на контуре', () => {
          const edge = selected;
          const points = [floor.outline[edge], floor.outline[(edge + 1) % floor.outline.length]].map(([x, y]) => [x * floor.width, y * floor.length]);
          draft = { kind: 'outer-arc', edge, points };
          render();
        }, floor.outline.length > 47));
        const shapes = node('select');
        shapes.append(new Option('Выбрать форму…', ''), new Option('Прямоугольная', 'rectangle'),
          new Option('Г-образная', 'lshape'), new Option('Полукруглая', 'curved'));
        shapes.setAttribute('aria-label', 'Форма контура');
        shapes.addEventListener('change', () => {
          if (!shapes.value) return;
          remember();
          floor.outline = structuredClone(outlines[shapes.value]);
          selected = 0;
          mode.value = 'custom';
          render();
        });
        contextual.append(shapes);
        contextual.append(tool('Добавить точку', () => {
          remember();
          const first = floor.outline[selected];
          const next = floor.outline[(selected + 1) % floor.outline.length];
          floor.outline.splice(++selected, 0, [(first[0] + next[0]) / 2, (first[1] + next[1]) / 2]);
          mode.value = 'custom';
          render();
        }, floor.outline.length >= 64));
        contextual.append(tool('Удалить точку', () => {
          remember();
          floor.outline.splice(selected, 1);
          selected = Math.min(selected, floor.outline.length - 1);
          mode.value = 'custom';
          render();
        }, floor.outline.length <= 3));
      }
      if (editMode === 'partitions' && !draft) {
        for (const [kind, label] of [['wall', 'Нарисовать стену'], ['arc', 'Полукруглая стена']]) {
          contextual.append(tool(label, () => { draft = { kind, points: [] }; render(); }, (floor.walls?.length ?? 0) >= 100));
        }
      }
      if (!draft) {
        if (editMode === 'rooms') for (const [kind, text] of [['room', 'Прямоугольная зона'], ['polygon', 'Многоугольная зона']]) {
          contextual.append(tool(text, () => {
            draft = kind === 'room' ? { kind } : { kind, points: [] };
            render();
          }, floor.rooms.length >= 50));
        }
        if (editMode === 'openings') {
          for (const [type, label] of [['door', 'Поставить дверь'], ['window', 'Поставить окно']]) {
            contextual.append(tool(label, () => {
              draft = { kind: 'opening', type };
              render();
            }, (floor.openings?.length ?? 0) >= 100));
          }
        }
      }
      const snapToggle = node('input');
      snapToggle.type = 'checkbox';
      snapToggle.checked = snap;
      snapToggle.addEventListener('change', () => { snap = snapToggle.checked; renderPreview(); snapToggle.focus(); });
      const snapLabel = node('label', 'Привязка 25 см', 'snap-control');
      snapLabel.prepend(snapToggle);
      const viewOptions = node('div', null, 'canvas-view-options');
      const out = tool('−', () => changeZoom(zoom - 25));
      const inButton = tool('+', () => changeZoom(zoom + 25));
      out.setAttribute('aria-label', 'Уменьшить масштаб');
      inButton.setAttribute('aria-label', 'Увеличить масштаб');
      const percent = node('output', zoom + '%');
      percent.dataset.zoom = '';
      const fit = tool('Вписать', () => changeZoom(100));
      viewOptions.append(out, percent, inButton, fit, snapLabel);
      const hint = node('p', instructions());
      hint.dataset.drawInstructions = '';
      tools.append(viewOptions, hint, overlaps, validation);
      if (floor.rooms.length && editMode === 'rooms' && !draft) {
        const chooser = node('select');
        chooser.append(...floor.rooms.map((item, index) => new Option(item.name || 'Новая зона', index)));
        chooser.value = activeRoom;
        chooser.addEventListener('change', () => { activeRoom = Number(chooser.value); render(); });
        const pick = node('label', 'Зона');
        pick.append(chooser);
        fields.append(pick);
        const room = floor.rooms[activeRoom];
        const section = node('fieldset', null, 'plan-zone');
        section.append(node('legend', 'Свойства зоны'));
        const inputs = node('div', null, 'plan-inputs');
        const update = (key, value) => {
          if (value !== room[key]) remember();
          if (['width', 'length'].includes(key) && value >= 0.1) {
            resizeLinkedRoom(floor.rooms, floor.rooms.map(item => ({ ...item })), activeRoom, { ...room, [key]: value });
            syncZoneMeasurements();
          } else {
            room[key] = value;
          }
          mode.value = 'custom';
          if (key === 'name') chooser.options[activeRoom].text = value || 'Новая зона';
          renderPreview();
        };
        inputs.append(inputField('Название', room.name, value => update('name', value)));
        const roomType = node('select');
        roomType.append(...Object.entries(roomTypes).map(([value, text]) => new Option(text, value)));
        roomType.value = room.type;
        roomType.addEventListener('change', () => update('type', roomType.value));
        const typeLabel = node('label', 'Назначение');
        typeLabel.append(roomType);
        inputs.append(typeLabel);
        const precise = node('details');
        precise.append(node('summary', 'Точные размеры и положение'));
        const measurements = node('div', null, 'plan-inputs');
        for (const [key, text] of dimensions) {
          const field = inputField(text + ', м', room[key], value => update(key, value), true,
            key === 'x' || key === 'y' ? 0 : 0.1, ['width', 'length'].includes(key) ? 'change' : 'input');
          field.querySelector('input').dataset.roomDimension = key;
          measurements.append(field);
        }
        precise.append(measurements);
        const remove = node('button', 'Удалить зону');
        remove.type = 'button';
        remove.addEventListener('click', () => {
          remember();
          floor.rooms.splice(activeRoom, 1);
          activeRoom = Math.max(0, Math.min(activeRoom, floor.rooms.length - 1));
          mode.value = 'custom';
          render();
        });
        section.append(inputs, precise, remove);
        fields.append(section);
      }
      if (editMode === 'partitions' && !draft && floor.walls?.length) {
        const chooser = node('select');
        chooser.append(...floor.walls.map((item, index) => new Option((item.side ? 'Полукруглая стена ' : 'Прямая стена ') + (index + 1), index)));
        chooser.value = activePartition;
        chooser.addEventListener('change', () => { activePartition = Number(chooser.value); render(); });
        const pick = node('label', 'Стена');
        pick.append(chooser);
        const wall = floor.walls[activePartition];
        const section = node('fieldset', null, 'plan-zone');
        section.append(node('legend', 'Свойства стены'), pick);
        if (wall.side) section.append(tool('Развернуть полукруг', () => {
          const reflected = { ...wall, side: -wall.side };
          if (!validPartition(floor, reflected)) { validation.textContent = 'После разворота дуга выйдет за габариты этажа.'; return; }
          remember();
          wall.side = reflected.side;
          render();
        }));
        section.append(tool('Удалить стену', () => {
          remember();
          floor.walls.splice(activePartition, 1);
          activePartition = Math.max(0, Math.min(activePartition, floor.walls.length - 1));
          render();
        }));
        fields.append(section);
      }
      if (editMode === 'openings' && !draft && floor.openings?.length) {
        const chooser = node('select');
        chooser.append(...floor.openings.map((item, index) => new Option(openingTypes[item.type] + ' ' + (index + 1), index)));
        chooser.value = activeOpening;
        chooser.addEventListener('change', () => { activeOpening = Number(chooser.value); render(); });
        const pick = node('label', 'Проём');
        pick.append(chooser);
        const opening = floor.openings[activeOpening];
        const size = inputField('Ширина проёма, м', opening.width, value => {
          if (value !== opening.width) remember();
          opening.width = value;
          mode.value = 'custom';
          renderPreview();
        }, true);
        const remove = tool('Удалить проём', () => {
          remember();
          floor.openings.splice(activeOpening, 1);
          activeOpening = Math.max(0, activeOpening - 1);
          mode.value = 'custom';
          render();
        });
        const section = node('fieldset', null, 'plan-zone');
        section.append(node('legend', 'Свойства проёма'), pick, size, remove);
        fields.append(section);
      }
    }
    renderPreview();
  }

  function syncZoneMeasurements() {
    const room = plan[floorIndex]?.rooms[activeRoom];
    if (!room) return;
    for (const input of fields.querySelectorAll('[data-room-dimension]')) {
      input.value = room[input.dataset.roomDimension];
    }
  }

  mode.addEventListener('change', () => {
    const template = templates[mode.value];
    if (template && setSize) {
      plan = structuredClone(template.floors);
      setSize(plan.length, plan.reduce((sum, floor) => sum + floor.width * floor.length, 0));
    } else if (template && template.floors.length === floorCount()) {
      plan = structuredClone(template.floors);
    } else if (mode.value) {
      mode.value = 'custom';
      if (!plan.length) plan = Array.from({ length: Math.min(24, Math.max(1, floorCount() || 1)) }, blankFloor);
    } else {
      plan = [];
    }
    floorIndex = 0;
    selected = 0;
    activeRoom = 0;
    activeOpening = 0;
    activePartition = 0;
    draft = null;
    history = [];
    future = [];
    editMode = 'rooms';
    zoom = 100;
    render();
  });
  if (!setSize) {
    for (const [id, template] of Object.entries(templates)) {
      if (!matchingTemplates || template.floors.length !== floorCount()) mode.querySelector('option[value="' + id + '"]').remove();
    }
  }
  document.addEventListener('keydown', event => {
    if (!canvas.getClientRects().length || document.querySelector('dialog[open]')) return;
    if (event.key === 'Escape' && draft) {
      event.preventDefault();
      draft = null;
      render();
    }
    if (event.target.matches?.('input,textarea,select,[contenteditable]') || !(event.ctrlKey || event.metaKey)) return;
    const key = event.key.toLowerCase();
    if (key === 'z' || key === 'y') {
      event.preventDefault();
      traverse(key === 'z' && !event.shiftKey);
    }
  }, { signal: lifecycle.signal });
  render();
  return {
    destroy() {
      lifecycle.abort();
      target.replaceChildren();
      canvas.replaceChildren();
    },
    resize() {
      const count = floorCount();
      if (!plan.length || !Number.isSafeInteger(count) || count < 1 || count > 24) return;
      if (count < plan.length && plan.slice(count).some(floor => floor.rooms.length || floor.openings?.length || floor.walls?.length || floor.reference)) return;
      while (plan.length < count) plan.push(blankFloor());
      plan.length = count;
      history = [];
      future = [];
      draft = null;
      floorIndex = Math.min(floorIndex, count - 1);
      activeRoom = 0;
      activeOpening = 0;
      activePartition = 0;
      mode.value = 'custom';
      render();
    },
    load(value) {
      plan = structuredClone(value);
      mode.value = plan.length ? 'custom' : '';
      floorIndex = 0;
      selected = 0;
      activeRoom = 0;
      activeOpening = 0;
      activePartition = 0;
      editMode = 'rooms';
      history = [];
      future = [];
      draft = null;
      zoom = 100;
      render();
    },
    value() {
      if (draft) throw new Error('Завершите рисование на плане или отмените его перед сохранением.');
      return plan;
    }
  };
}
