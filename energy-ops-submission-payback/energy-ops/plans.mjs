import { floorPieces, piecesOverlap, signedArea, turn, wallPoints, zonePieces } from './plan-geometry.mjs';

function room(name, x, y, width, length, type = 'staff') {
  return { name, x, y, width, length, type };
}

export const roomTypes = {
  public: 'Клиентская зона', entry: 'Вход', service: 'Стойки обслуживания',
  passage: 'Проход', stock: 'Хранение', staff: 'Служебная зона'
};

export const openingTypes = { door: 'Дверь', window: 'Окно' };

export const outlines = {
  rectangle: [[0, 0], [1, 0], [1, 1], [0, 1]],
  lshape: [[0, 0], [1, 0], [1, 0.48], [0.57, 0.48], [0.57, 1], [0, 1]],
  curved: [
    [0, 1], [0, 0.46],
    ...Array.from({ length: 15 }, (_, index) => {
      const angle = Math.PI * (1 - (index + 1) / 16);
      return [0.5 + 0.5 * Math.cos(angle), 0.46 - 0.46 * Math.sin(angle)];
    }),
    [1, 0.46], [1, 1]
  ]
};

const cross = turn;
const onSegment = (a, b, p) => Math.abs(cross(a, b, p)) < 1e-10 &&
  p[0] >= Math.min(a[0], b[0]) - 1e-10 && p[0] <= Math.max(a[0], b[0]) + 1e-10 &&
  p[1] >= Math.min(a[1], b[1]) - 1e-10 && p[1] <= Math.max(a[1], b[1]) + 1e-10;
const edges = outline => outline.map((point, index) => [point, outline[(index + 1) % outline.length]]);

export function projectOpening(floor, { x, y, width = 0 }) {
  let nearest;
  for (const [edge, [a, b]] of edges(floor.outline ?? outlines.rectangle).entries()) {
    const [ax, ay] = [a[0] * floor.width, a[1] * floor.length];
    const [dx, dy] = [(b[0] - a[0]) * floor.width, (b[1] - a[1]) * floor.length];
    const length = Math.hypot(dx, dy);
    if (length < 1e-8) continue;
    const ratio = ((x - ax) * dx + (y - ay) * dy) / (length * length);
    const raw = Math.max(0, Math.min(1, ratio));
    const distance = Math.hypot(x - ax - raw * dx, y - ay - raw * dy);
    if (!nearest || distance < nearest.distance - 1e-8) {
      const margin = Math.min(0.5, width / (length * 2));
      const center = Math.max(margin, Math.min(1 - margin, ratio));
      nearest = { edge, distance, length, offset: center * length, x: ax + center * dx, y: ay + center * dy,
        angle: Math.atan2(dy, dx) * 180 / Math.PI };
    }
  }
  return nearest;
}

export function validateOutline(outline, title = 'Контур', limit = 64) {
  if (!Array.isArray(outline) || outline.length < 3 || outline.length > limit || outline.some(point =>
    !Array.isArray(point) || point.length !== 2 || point.some(value => !Number.isFinite(value) || value < 0 || value > 1))) {
    throw new Error(title + ' · укажите от 3 до ' + limit + ' точек в границах фигуры.');
  }
  const segments = edges(outline);
  const area = segments.reduce((sum, [a, b]) => sum + a[0] * b[1] - b[0] * a[1], 0);
  if (Math.abs(area) < 1e-6 || segments.some(([a, b]) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-6)) {
    throw new Error(title + ' · совпадающие точки или нулевая площадь.');
  }
  for (const [index, [a, b]] of segments.entries()) {
    for (let next = index + 2; next < segments.length; next++) {
      if (index === 0 && next === segments.length - 1) continue;
      const [c, d] = segments[next];
      if ((cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0) ||
          onSegment(a, b, c) || onSegment(a, b, d) || onSegment(c, d, a) || onSegment(c, d, b)) {
        throw new Error(title + ' · линии пересекаются. Передвиньте точки на плане.');
      }
    }
  }
}

export function clipRoomToOutline(floor, room, pieces) {
  const { x, y, width, length } = room;
  if (!(width > 0 && length > 0)) return { points: [], area: 0, partial: true };
  if (room.points) {
    const clipped = zonePieces(room, pieces ?? floorPieces(floor.outline ?? outlines.rectangle, floor.width, floor.length));
    const area = clipped.reduce((sum, piece) => sum + Math.abs(signedArea(piece.points)), 0);
    const partial = area < Math.abs(signedArea(room.points)) * width * length - 1e-8;
    const parts = clipped.map(piece => piece.points.map(([px, py]) => [(px - x) / width, (py - y) / length]));
    const largest = clipped.reduce((best, piece, index) => best < 0 || Math.abs(signedArea(piece.points)) > Math.abs(signedArea(clipped[best].points)) ? index : best, -1);
    return { area, partial, points: partial ? parts[largest] ?? [] : room.points, parts: partial ? parts : [room.points] };
  }
  let points = (floor.outline ?? outlines.rectangle).map(([px, py]) =>
    [(px * floor.width - x) / width, (py * floor.length - y) / length]);
  for (const [axis, edge, sign] of [[0, 0, 1], [0, 1, -1], [1, 0, 1], [1, 1, -1]]) {
    if (!points.length) break;
    const result = [];
    const inside = point => (point[axis] - edge) * sign >= 0;
    for (const [start, end] of edges(points)) {
      if (inside(start) !== inside(end)) {
        const fraction = (edge - start[axis]) / (end[axis] - start[axis]);
        result.push(start.map((value, index) => index === axis ? edge : value + (end[index] - value) * fraction));
      }
      if (inside(end)) result.push(end);
    }
    points = result;
  }
  const twiceArea = edges(points).reduce((sum, [[ax, ay], [bx, by]]) => sum + ax * by - ay * bx, 0);
  const fraction = Math.min(1, Math.abs(twiceArea) / 2);
  return { points, area: width * length * fraction, partial: fraction < 1 - 1e-8 };
}

export function roomConflicts(floor) {
  const pairs = [];
  const shapes = new Map();
  let boundary;
  const shape = index => {
    boundary ??= floorPieces(floor.outline ?? outlines.rectangle, floor.width, floor.length);
    if (!shapes.has(index)) shapes.set(index, zonePieces(floor.rooms[index], boundary));
    return shapes.get(index);
  };
  for (const [i, first] of floor.rooms.entries()) {
    for (let j = i + 1; j < floor.rooms.length; j++) {
      const second = floor.rooms[j];
      const x = Math.max(first.x, second.x);
      const y = Math.max(first.y, second.y);
      const width = Math.min(first.x + first.width, second.x + second.width) - x;
      const length = Math.min(first.y + first.length, second.y + second.length) - y;
      if (!(width > 1e-8 && length > 1e-8)) continue;
      const overlaps = first.points || second.points ? piecesOverlap(shape(i), shape(j))
        : clipRoomToOutline(floor, { x, y, width, length }).area > 1e-8;
      if (overlaps) pairs.push([i, j]);
    }
  }
  return pairs;
}

export function conflictingNames(floor, pairs) {
  return pairs.map(pair => pair.map(index => '«' + (floor.rooms[index].name.trim() || 'Зона ' + (index + 1)) + '»').join(' и '));
}

export function validPartition(floor, wall) {
  const inside = point => Array.isArray(point) && point.length === 2 && point.every((value, axis) =>
    Number.isFinite(value) && value >= -1e-8 && value <= (axis ? floor.length : floor.width) + 1e-8);
  return wall && [0, 1, -1].includes(wall.side) && inside(wall.start) && inside(wall.end) &&
    Math.hypot(wall.end[0] - wall.start[0], wall.end[1] - wall.start[1]) >= 0.1 - 1e-8 && wallPoints(wall).every(inside);
}

export const templates = {
  compact: {
    label: 'Компактное ОПС · 12 × 10 м',
    floors: [{ width: 12, length: 10, openings: [
      { type: 'door', x: 10, y: 10, width: 0.9 },
      { type: 'window', x: 4, y: 10, width: 1.4 }
    ], rooms: [
      room('Склад посылок', 0, 0, 6, 3, 'stock'),
      room('Подсобка', 6, 0, 3, 3),
      room('Санузел', 9, 0, 3, 3),
      room('Служебный проход', 0, 3, 12, 1.4, 'passage'),
      room('Окно 1 · Окно 2', 0, 4.4, 8, 1.4, 'service'),
      room('Операционный зал', 0, 5.8, 8, 4.2, 'public'),
      room('Зона ожидания', 8, 4.4, 4, 3.6, 'public'),
      room('Тамбур · вход с улицы', 8, 8, 4, 2, 'entry')
    ] }]
  },
  urban: {
    label: 'Городское ОПС · 18 × 10 м',
    floors: [{ width: 18, length: 10,
      outline: [[2.5 / 18, 0], [1, 0], [1, 1], [0, 1], [0, 0.35], [2.5 / 18, 0.35]],
      openings: [
        { type: 'door', x: 0, y: 5, width: 1 },
        { type: 'door', x: 11, y: 10, width: 0.9 },
        { type: 'window', x: 6, y: 0, width: 1.6 },
        { type: 'window', x: 6, y: 10, width: 1.6 }
      ],
      rooms: [
      room('Тамбур · вход с улицы', 0, 3.5, 2.5, 3, 'entry'),
      room('Клиентский зал и очередь', 2.5, 0, 7.5, 10, 'public'),
      room('Окно 1 · Окно 2 · Окно 3', 10, 0, 2, 8, 'service'),
      room('Служебный проход', 12, 0, 1.6, 10, 'passage'),
      room('Сортировка и склад', 13.6, 0, 4.4, 6, 'stock'),
      room('Щитовая', 13.6, 6, 4.4, 2),
      room('Санузел', 13.6, 8, 4.4, 2),
      room('Служебный вход', 10, 8, 2, 2, 'entry')
    ] }]
  },
  central: {
    label: 'Двухэтажное ОПС · 2 × 100 м²',
    floors: [
      { width: 10, length: 10, rooms: [
        room('Склад и выдача', 0, 0, 5, 3, 'stock'),
        room('Санузел', 5, 0, 2.5, 3),
        room('Лестница', 7.5, 0, 2.5, 3, 'passage'),
        room('Служебный коридор', 0, 3, 10, 1.5, 'passage'),
        room('Окно 1 · Окно 2 · Окно 3', 0, 4.5, 10, 1.5, 'service'),
        room('Операционный зал', 0, 6, 6.5, 4, 'public'),
        room('Ожидание', 6.5, 6, 3.5, 2, 'public'),
        room('Тамбур · вход с улицы', 6.5, 8, 3.5, 2, 'entry')
      ] },
      { width: 10, length: 10, rooms: [
        room('Архив', 0, 0, 4.5, 3, 'stock'),
        room('Санузел', 4.5, 0, 3, 3),
        room('Лестница', 7.5, 0, 2.5, 3, 'passage'),
        room('Служебный коридор', 0, 3, 10, 1.5, 'passage'),
        room('Кабинет', 0, 4.5, 6.5, 5.5),
        room('Серверная', 6.5, 4.5, 3.5, 5.5)
      ] }
    ]
  }
};

const demoPresets = { 'ОПС Заречное': 'compact', 'ОПС Северное': 'urban', 'ОПС Центральное': 'central' };
const previousDemoLayouts = {
  'ОПС Заречное': '1: Тамбур\n1: Операционный зал\n1: Подсобное помещение\n1: Служебный проход\n1: Склад\n1: Санузел',
  'ОПС Северное': '1: Тамбур\n1: Операционный зал\n1: Щитовая\n1: Служебный проход\n1: Склад\n1: Санузел',
  'ОПС Центральное': '1: Тамбур\n1: Операционный зал\n1: Лестница\n1: Служебный проход\n1: Склад\n1: Санузел\n2: Лестница\n2: Кабинет\n2: Санузел\n2: Служебный коридор\n2: Серверная\n2: Архив'
};

export function readPlan(branch) {
  if (branch.layout === previousDemoLayouts[branch.name] && Object.hasOwn(demoPresets, branch.name)) {
    return structuredClone(templates[demoPresets[branch.name]].floors);
  }
  return branch.layout?.startsWith('[') ? JSON.parse(branch.layout) : [];
}

export function validatePlan(plan, floorCount) {
  if (!Array.isArray(plan) || (plan.length && plan.length !== floorCount) || plan.length > 24) {
    throw new Error('Укажите размеры для каждого этажа, максимум 24 этажа.');
  }
  const dimension = value => Number.isFinite(value) && value >= 0.1 && value <= 1000;
  const within = (start, size, limit) => Number.isFinite(start) && start >= 0 && start + size <= limit + 1e-8;
  return plan.map((floor, index) => {
    if (!floor || !dimension(floor.width) || !dimension(floor.length) || !Array.isArray(floor.rooms) || floor.rooms.length > 50) {
      throw new Error('Проверьте габариты этажа ' + (index + 1) + '. Допустимо до 50 помещений.');
    }
    if (floor.outline != null) validateOutline(floor.outline);
    const rooms = [];
    for (const item of floor.rooms) {
      if (!item || typeof item.name !== 'string' || !item.name.trim() || item.name.length > 80 ||
          !Object.hasOwn(roomTypes, item.type) || !dimension(item.width) || !dimension(item.length) ||
          !within(item.x, item.width, floor.width) || !within(item.y, item.length, floor.length)) {
        throw new Error('Проверьте названия и размеры помещений на этаже ' + (index + 1) + '. Зоны должны помещаться на плане.');
      }
      if (item.points != null) validateOutline(item.points, 'Зона «' + item.name.trim() + '»', 32);
      if (clipRoomToOutline(floor, item).area <= 1e-8) {
        throw new Error('Зона «' + item.name + '» целиком за контуром этажа ' + (index + 1) + '.');
      }
      const { name, type, x, y, width, length } = item;
      rooms.push({ name: name.trim(), type, x, y, width, length, ...(item.points ? { points: item.points } : {}) });
    }
    const conflicts = roomConflicts({ ...floor, rooms });
    if (conflicts.length) throw new Error('Пересекаются зоны на этаже ' + (index + 1) + ' · ' + conflictingNames({ rooms }, conflicts).join(', ') + '.');
    const walls = floor.walls ?? [];
    if (!Array.isArray(walls) || walls.length > 100) throw new Error('Допустимо до 100 нарисованных стен на этаж.');
    const savedWalls = walls.map((wall, position) => {
      if (!validPartition(floor, wall)) throw new Error('Стена ' + (position + 1) + ' на этаже ' + (index + 1) + ' слишком короткая или выходит за габариты.');
      return { start: wall.start, end: wall.end, side: wall.side };
    });
    const openings = floor.openings ?? [];
    if (!Array.isArray(openings) || openings.length > 100) throw new Error('Допустимо до 100 проёмов на этаж.');
    const placements = [];
    const verified = openings.map(item => {
      if (!item || !Object.hasOwn(openingTypes, item.type) || !dimension(item.width) ||
          !Number.isFinite(item.x) || item.x < 0 || item.x > floor.width ||
          !Number.isFinite(item.y) || item.y < 0 || item.y > floor.length) {
        throw new Error('Проверьте положение и ширину проёмов на этаже ' + (index + 1) + '.');
      }
      const wall = projectOpening(floor, item);
      if (!wall || item.width > wall.length + 1e-8 || placements.some(other => other.edge === wall.edge &&
        Math.abs(other.offset - wall.offset) + 1e-8 < (item.width + other.width) / 2)) {
        throw new Error('Проёмы пересекаются или шире стены на этаже ' + (index + 1) + '.');
      }
      placements.push({ ...wall, width: item.width });
      return { type: item.type, x: item.x, y: item.y, width: item.width };
    });
    const reference = floor.reference;
    if (reference != null && (typeof reference.image !== 'string' || reference.image.length > 360_000 ||
      !/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(reference.image) ||
      !Number.isFinite(reference.opacity) || reference.opacity < 0.1 || reference.opacity > 1)) {
      throw new Error('Не удалось сохранить подложку этажа ' + (index + 1) + '.');
    }
    return { width: floor.width, length: floor.length, rooms, ...(floor.outline ? { outline: floor.outline } : {}),
      ...(savedWalls.length ? { walls: savedWalls } : {}),
      ...(verified.length ? { openings: verified } : {}),
      ...(reference != null ? { reference: { image: reference.image, opacity: reference.opacity } } : {}) };
  });
}

