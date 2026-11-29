import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addRegion, openStore, seed, saveProfile, saveReading, consumption } from './store.mjs';
import { clipRoomToOutline, projectOpening, roomConflicts, templates, validatePlan } from './plans.mjs';
import { wallPath, wallPoints, zoneFromPoints } from './plan-geometry.mjs';
import { editRoomBounds, expandFloorToOutline, resizeAgainstWall, resizeLinkedRoom, scaleFloor } from './plan-tools.mjs';

test('synthetic consumption, tariff and chronological readings', () => {
  const db = openStore(':memory:');
  try {
    seed(db);
    seed(db);
    const meter = db.prepare("SELECT id FROM meters WHERE branch = 1 AND resource = 'electric'").get().id;
    const baseline = consumption(db);
    assert.equal(baseline.length, 24);
    assert.equal(baseline.find(row => row.branch === 1 && row.resource_id === 'electric').cost, 12_775);
    const reading = { meter, day: '2026-11-01', value: 4000 };
    saveReading(db, reading);
    saveReading(db, reading);
    assert.equal(consumption(db).length, 25);
    assert.equal(consumption(db)[0].used, 150);
    assert.equal(consumption(db)[0].cost, 1095);
    assert.throws(() => saveReading(db, { ...reading, value: 4001 }), /уже внесено/);
    assert.throws(() => saveReading(db, { ...reading, day: '2026-09-15', value: 4200 }), /соседним/);
    assert.throws(() => saveReading(db, { ...reading, day: '2026-11-31' }), /существующую дату/);
  } finally {
    db.close();
  }
});

test('region names are reused and worker readings belong to their department', () => {
  const db = openStore(':memory:');
  try {
    seed(db);
    assert.equal(addRegion(db, '  Новый   регион  '), 'Новый регион');
    assert.equal(addRegion(db, 'НОВЫЙ РЕГИОН'), 'Новый регион');
    assert.throws(() => addRegion(db, '   '), /название региона/);
    db.prepare('INSERT INTO workers VALUES (?,?,?,?)').run('worker-a', 'Работник', 'Оператор', 1);
    const worker = db.prepare('SELECT * FROM workers WHERE id=?').get('worker-a');
    const otherMeter = db.prepare("SELECT id FROM meters WHERE branch = 2 AND resource = 'electric'").get().id;
    const meter = db.prepare("SELECT id FROM meters WHERE branch = 1 AND resource = 'electric'").get().id;
    const day = '2026-11-01';
    assert.throws(() => saveReading(db, { meter: otherMeter, day, value: 4000 }, worker), /своего отделения/);
    saveReading(db, { meter, day, value: 4000 }, worker);
    saveReading(db, { meter, day, value: 4000 }, worker);
    const record = db.prepare('SELECT meter, day, worker FROM worker_readings').all();
    assert.equal(record.length, 1);
    assert.deepEqual({ ...record[0] }, { meter, day, worker: 'worker-a' });
  } finally {
    db.close();
  }
});

test('door and window positions project to walls and cannot overlap on a wall', () => {
  for (const { floors } of Object.values(templates)) assert.doesNotThrow(() => validatePlan(floors, floors.length));
  const floor = { width: 9, length: 5, rooms: [] };
  const door = { type: 'door', x: 3, y: 0.2, width: 1 };
  const window = { type: 'window', x: 4.5, y: 0, width: 1.2 };
  const projection = projectOpening(floor, door);
  assert.equal(projection.y, 0);
  assert.equal(projection.angle, 0);
  assert.deepEqual(validatePlan([{ ...floor, openings: [door, window] }], 1)[0].openings, [door, window]);
  assert.throws(() => validatePlan([{ ...floor, openings: [door, { ...window, x: 3.4 }] }], 1), /Проёмы пересекаются/);
});

test('room edges snap to adjoining zones and outward wall moves expand the floor', () => {
  const room = { x: 1, y: 1, width: 2, length: 2 };
  const floor = { width: 10, length: 8, rooms: [room, { x: 4, y: 1, width: 2, length: 2 }],
    outline: [[-0.2, 0], [1, 0], [1, 1], [-0.2, 1]] };
  const resized = editRoomBounds({ ...room, room }, floor, 'e', [0.96, 0], { grid: false, magnet: true, threshold: [0.1, 0.1] });
  assert.equal(resized.bounds.width, 3);
  assert.deepEqual(resized.guides, [['x', 4]]);
  assert.equal(expandFloorToOutline(floor), true);
  assert.equal(floor.width, 12);
  assert.equal(room.x, 3);
  assert.equal(floor.outline[0][0], 0);
});

test('shared partitions, outside walls and floor dimensions resize connected zones', () => {
  const original = [
    { x: 0, y: 0, width: 4, length: 3 }, { x: 4, y: 0, width: 6, length: 3 },
    { x: 0, y: 3, width: 4, length: 2 }, { x: 4, y: 3, width: 6, length: 2 }
  ];
  const floor = { width: 10, length: 5, rooms: structuredClone(original), openings: [{ x: 10, y: 2, width: 1 }] };
  resizeLinkedRoom(floor.rooms, original, 0, { x: 0, y: 0, width: 5, length: 4 });
  assert.deepEqual(floor.rooms.map(({ x, y, width, length }) => [x, y, width, length]),
    [[0, 0, 5, 4], [5, 0, 5, 4], [0, 4, 5, 1], [5, 4, 5, 1]]);
  const beforeWall = structuredClone(floor.rooms);
  resizeAgainstWall(floor.rooms, beforeWall, [[0, 5], [0, 0]], [1, 0], 1);
  assert.deepEqual(floor.rooms[0], { x: 1, y: 0, width: 4, length: 4 });
  assert.deepEqual(floor.rooms[2], { x: 1, y: 4, width: 4, length: 1 });
  scaleFloor(floor, 'width', 20);
  assert.deepEqual(floor.rooms[1], { x: 10, y: 0, width: 10, length: 4 });
  assert.equal(floor.openings[0].x, 20);
  assert.equal(floor.openings[0].width, 1);
});

test('a diagonal wall clips a room and a new floor is saved with the branch', () => {
  const db = openStore(':memory:');
  try {
    seed(db);
    const room = { name: 'Тамбур', type: 'entry', x: 0, y: 0, width: 4, length: 4 };
    const ground = { width: 4, length: 4, outline: [[0, 0], [1, 0], [0, 1]], rooms: [room] };
    assert.equal(clipRoomToOutline(ground, room).area, 8);
    const plan = [ground, { width: 4, length: 4, rooms: [] }];
    saveProfile(db, 1, { hours: '09:00–19:00', climate: '', power_hours: '', comfort: '', temperature: null,
      notes: '', floors: 2, plan });
    assert.equal(db.prepare('SELECT floors FROM branches WHERE id=1').get().floors, 2);
    assert.equal(JSON.parse(db.prepare('SELECT layout FROM branch_profiles WHERE branch=1').get().layout).length, 2);
  } finally {
    db.close();
  }
});

test('free walls and concave zones survive validation and overlap by shape', () => {
  const shape = { ...zoneFromPoints([[1, 1], [7, 1], [7, 3], [3, 3], [3, 7], [1, 7]]), name: 'Г-образный склад', type: 'stock' };
  const neighbour = { x: 3, y: 3, width: 2, length: 2, name: 'Соседняя зона', type: 'staff' };
  const arc = { start: [2, 5], end: [8, 5], side: -1 };
  const straight = { start: [1, 8], end: [8, 8], side: 0 };
  const floor = { width: 10, length: 10, rooms: [shape, neighbour], walls: [arc, straight] };
  assert.equal(clipRoomToOutline(floor, shape).area, 20);
  assert.deepEqual(roomConflicts(floor), []);
  assert.deepEqual(validatePlan([floor], 1), [floor]);
  assert.equal(wallPoints(arc).find(([x]) => Math.abs(x - 5) < 1e-9)[1], 2);
  assert.equal(wallPath(arc), 'M2 5 A3 3 0 0 1 8 5');
  const conflict = { ...neighbour, x: 2.9 };
  assert.deepEqual(roomConflicts({ ...floor, rooms: [shape, conflict] }), [[0, 1]]);
  assert.throws(() => validatePlan([{ ...floor, rooms: [shape, conflict] }], 1), /«Г-образный склад» и «Соседняя зона»/);
  assert.throws(() => validatePlan([{ ...floor, walls: [{ ...arc, start: [2, 1], end: [8, 1] }] }], 1), /выходит за габариты/);
});
