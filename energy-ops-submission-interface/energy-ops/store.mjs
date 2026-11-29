import { DatabaseSync } from 'node:sqlite';
import { validatePlan } from './plans.mjs';

export function openStore(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS branches (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, region TEXT NOT NULL,
      type TEXT NOT NULL, address TEXT NOT NULL, area REAL NOT NULL CHECK(area > 0),
      floors INTEGER NOT NULL CHECK(floors > 0), hours TEXT NOT NULL,
      contact TEXT NOT NULL, photo TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS resources (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, unit TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS meters (
      id INTEGER PRIMARY KEY, branch INTEGER NOT NULL REFERENCES branches,
      resource TEXT NOT NULL REFERENCES resources, label TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tariffs (
      resource TEXT NOT NULL REFERENCES resources, region TEXT NOT NULL,
      starts TEXT NOT NULL, kopecks INTEGER NOT NULL CHECK(kopecks >= 0),
      PRIMARY KEY(resource, region, starts)
    );
    CREATE TABLE IF NOT EXISTS readings (
      meter INTEGER NOT NULL REFERENCES meters, day TEXT NOT NULL,
      value REAL NOT NULL CHECK(value >= 0), PRIMARY KEY(meter, day)
    );
    CREATE TABLE IF NOT EXISTS branch_profiles (
      branch INTEGER PRIMARY KEY REFERENCES branches, climate TEXT NOT NULL,
      power_hours TEXT NOT NULL, comfort TEXT NOT NULL, temperature REAL,
      notes TEXT NOT NULL, layout TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS branch_documents (
      id INTEGER PRIMARY KEY, branch INTEGER NOT NULL REFERENCES branches,
      title TEXT NOT NULL, category TEXT NOT NULL, day TEXT NOT NULL, notes TEXT NOT NULL,
      filename TEXT NOT NULL, file BLOB, created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS regions (key TEXT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS workers (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, position TEXT NOT NULL,
      branch INTEGER NOT NULL REFERENCES branches
    );
    CREATE TABLE IF NOT EXISTS worker_readings (
      meter INTEGER NOT NULL, day TEXT NOT NULL, worker TEXT NOT NULL REFERENCES workers,
      PRIMARY KEY (meter, day), FOREIGN KEY (meter, day) REFERENCES readings(meter, day)
    );
    INSERT OR IGNORE INTO resources VALUES ('electric','Электричество','кВт·ч'),('heat','Тепло','Гкал'),
      ('water','Вода','м³'),('gas','Газ','м³');
  `);
  syncRegions(db);
  return db;
}

export function addRegion(db, input) {
  if (typeof input !== 'string' || input.length > 160 || /[\u0000-\u001f]/.test(input)) {
    throw new Error('Укажите название региона длиной до 160 символов.');
  }
  const name = input.trim().replace(/\s+/g, ' ');
  if (!name) throw new Error('Укажите название региона.');
  const key = name.normalize('NFKC').toLocaleLowerCase('ru');
  db.prepare('INSERT OR IGNORE INTO regions VALUES (?,?)').run(key, name);
  return db.prepare('SELECT name FROM regions WHERE key = ?').get(key).name;
}

export function syncRegions(db) {
  for (const { region } of db.prepare('SELECT DISTINCT region FROM branches').all()) {
    const key = region.trim().replace(/\s+/g, ' ').normalize('NFKC').toLocaleLowerCase('ru');
    db.prepare('INSERT OR IGNORE INTO regions VALUES (?,?)').run(key, region);
  }
}

export function saveProfile(db, id, input, inBatch = false) {
  const branch = db.prepare('SELECT * FROM branches WHERE id = ?').get(id);
  if (!branch) throw new Error('Отделение не найдено.');
  const limits = { hours: 200, climate: 200, power_hours: 200, comfort: 50, notes: 1000 };
  const fields = {};
  for (const [key, limit] of Object.entries(limits)) {
    if (typeof input[key] !== 'string' || input[key].length > limit) throw new Error('Проверьте поля карточки.');
    fields[key] = input[key].trim();
  }
  if (!fields.hours || !['', 'Жарко', 'Комфортно', 'Холодно', 'Зависит от зоны'].includes(fields.comfort)) {
    throw new Error('Проверьте рабочие часы и условия в помещении.');
  }
  const basics = { ...branch };
  for (const field of ['name', 'type', 'address', 'contact', 'region']) {
    if (input[field] === undefined) continue;
    if (typeof input[field] !== 'string' || !input[field].trim() || input[field].length > 200) {
      throw new Error('Проверьте основные сведения об отделении.');
    }
    basics[field] = input[field].trim();
  }
  if (input.area !== undefined) {
    if (!Number.isFinite(input.area) || input.area <= 0) throw new Error('Укажите положительную площадь.');
    basics.area = input.area;
  }
  if (input.photo !== undefined) {
    if (typeof input.photo !== 'string' || input.photo.length > 360_000 ||
        (input.photo !== '' && !/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(input.photo))) {
      throw new Error('Не удалось сохранить фото отделения.');
    }
    basics.photo = input.photo;
  }
  const temperature = input.temperature;
  if (temperature !== null && (!Number.isFinite(temperature) || temperature < -50 || temperature > 70)) {
    throw new Error('Температура должна быть от −50 до 70 °C.');
  }
  let layout = db.prepare('SELECT layout FROM branch_profiles WHERE branch = ?').get(id)?.layout ?? '';
  const floors = input.floors ?? branch.floors;
  if (!Number.isSafeInteger(floors) || floors < branch.floors ||
      (floors > branch.floors && (floors > 24 || !Array.isArray(input.plan) || input.plan.length !== floors))) {
    throw new Error('Для добавления этажа сохраните его план.');
  }
  if (input.plan !== undefined) {
    layout = JSON.stringify(validatePlan(input.plan, floors));
  } else if (input.layout !== undefined) {
    if (typeof input.layout !== 'string' || input.layout.length > 2000) throw new Error('Проверьте поля карточки.');
    const zones = input.layout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    for (const line of zones) {
      const floor = /^(\d+):\s*\S/.exec(line);
      if (!floor || Number(floor[1]) < 1 || Number(floor[1]) > branch.floors) {
        throw new Error('Укажите зону в формате «этаж: название» в пределах этажности отделения.');
      }
    }
    layout = zones.join('\n');
  }
  if (!inBatch) db.exec('BEGIN IMMEDIATE');
  try {
    const region = basics.region === branch.region ? branch.region : addRegion(db, basics.region);
    db.prepare('UPDATE branches SET hours=?,floors=?,name=?,region=?,type=?,address=?,area=?,contact=?,photo=? WHERE id=?')
      .run(fields.hours, floors, basics.name, region, basics.type, basics.address, basics.area, basics.contact, basics.photo, id);
    db.prepare(`
      INSERT INTO branch_profiles VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(branch) DO UPDATE SET climate=excluded.climate, power_hours=excluded.power_hours,
        comfort=excluded.comfort, temperature=excluded.temperature, notes=excluded.notes, layout=excluded.layout
    `).run(id, fields.climate, fields.power_hours, fields.comfort, temperature, fields.notes, layout);
    if (!inBatch) db.exec('COMMIT');
  } catch (error) {
    if (!inBatch) db.exec('ROLLBACK');
    throw error;
  }
}

export function seedProfiles(db) {
  const samples = [
    [1, 'ОПС Северное', 'Холодная зима', 'Освещение 08:45–19:15', 'Холодно', 17.5, 'Сквозняк у входа',
      '1: Тамбур\n1: Операционный зал\n1: Щитовая\n1: Служебный проход\n1: Склад\n1: Санузел'],
    [2, 'ОПС Центральное', 'Умеренный климат', 'Освещение 07:45–20:15, сервер круглосуточно', 'Зависит от зоны', 23, 'В серверной отдельное охлаждение',
      '1: Тамбур\n1: Операционный зал\n1: Лестница\n1: Служебный проход\n1: Склад\n1: Санузел\n2: Лестница\n2: Кабинет\n2: Санузел\n2: Служебный коридор\n2: Серверная\n2: Архив'],
    [3, 'ОПС Заречное', 'Влажное лето', 'Освещение 08:45–18:15', 'Жарко', 27, 'Окна операционного зала выходят на юг',
      '1: Тамбур\n1: Операционный зал\n1: Подсобное помещение\n1: Служебный проход\n1: Склад\n1: Санузел']
  ];
  const insert = db.prepare(`
    INSERT OR IGNORE INTO branch_profiles
    SELECT id, ?, ?, ?, ?, ?, ? FROM branches WHERE id = ? AND name = ?
  `);
  for (const [id, name, ...profile] of samples) insert.run(...profile, id, name);
  if (db.prepare('PRAGMA user_version').get().user_version >= 1) return;
  const previousLayouts = [
    '1: Тамбур\n1: Операционный зал\n1: Склад',
    '1: Операционный зал\n1: Склад\n2: Кабинет\n2: Серверная',
    '1: Тамбур\n1: Операционный зал\n1: Подсобное помещение'
  ];
  const update = db.prepare('UPDATE branch_profiles SET layout = ? WHERE branch = ? AND layout = ? AND EXISTS (SELECT 1 FROM branches WHERE id = branch AND name = ?)');
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const sample of samples) {
      const [id, name] = sample;
      update.run(sample.at(-1), id, previousLayouts[id - 1], name);
    }
    db.exec('PRAGMA user_version = 1; COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function seed(db) {
  if (db.prepare('SELECT 1 FROM branches LIMIT 1').get()) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!db.prepare('SELECT 1 FROM branches LIMIT 1').get()) {
      db.exec(`
        INSERT INTO branches VALUES
          (1,'ОПС Северное','Северный регион','Городское','ул. Учебная, 12',180,1,'09:00–19:00','Мария Соколова',''),
          (2,'ОПС Центральное','Северный регион','Городское','ул. Примерная, 8',200,2,'08:00–20:00','Илья Волков',''),
          (3,'ОПС Заречное','Восточный регион','Районное','ул. Макетная, 4',120,1,'09:00–18:00','Анна Белова','');
        INSERT INTO meters (branch, resource, label)
          SELECT branches.id, resources.id, resources.name FROM branches CROSS JOIN resources;
        INSERT INTO tariffs
          SELECT resources.id, regions.region, '2025-01-01',
            CASE resources.id WHEN 'electric' THEN 730 WHEN 'heat' THEN 267000
              WHEN 'water' THEN 5900 ELSE 880 END
          FROM resources CROSS JOIN (SELECT DISTINCT region FROM branches) AS regions;
        INSERT INTO readings SELECT id,'2026-08-01',1000 FROM meters;
        INSERT INTO readings SELECT id,'2026-09-01',1000 + CASE resource
          WHEN 'electric' THEN 1100 WHEN 'heat' THEN 6 WHEN 'water' THEN 18 ELSE 30 END FROM meters;
        INSERT INTO readings SELECT id,'2026-10-01',value + CASE resource
          WHEN 'electric' THEN CASE branch WHEN 1 THEN 1750 ELSE 1120 END
          WHEN 'heat' THEN 9 WHEN 'water' THEN 20 ELSE 35 END
          FROM readings JOIN meters ON meters.id = readings.meter WHERE day = '2026-09-01';
      `);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function saveReading(db, { meter, day, value }, worker = null, inBatch = false) {
  if (!Number.isSafeInteger(meter) || !Number.isFinite(value) || value < 0 ||
      typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    throw new Error('Укажите счётчик, дату и неотрицательное показание.');
  }
  const calendarDate = new Date(day + 'T00:00:00Z');
  if (Number.isNaN(+calendarDate) || calendarDate.toISOString().slice(0, 10) !== day) {
    throw new Error('Укажите существующую дату.');
  }
  if (!inBatch) db.exec('BEGIN IMMEDIATE');
  try {
    const device = db.prepare('SELECT branch FROM meters WHERE id = ?').get(meter);
    if (!device) throw new Error('Счётчик не найден.');
    if (worker && device.branch !== worker.branch) throw new Error('Выберите счётчик своего отделения.');
    const existing = db.prepare('SELECT value FROM readings WHERE meter = ? AND day = ?').get(meter, day);
    if (existing && existing.value !== value) throw new Error('На эту дату уже внесено другое показание.');
    const previous = db.prepare('SELECT value FROM readings WHERE meter = ? AND day < ? ORDER BY day DESC LIMIT 1').get(meter, day);
    const next = db.prepare('SELECT value FROM readings WHERE meter = ? AND day > ? ORDER BY day LIMIT 1').get(meter, day);
    if ((previous && previous.value > value) || (next && next.value < value)) {
      throw new Error('Показание противоречит соседним записям счётчика.');
    }
    if (!existing) {
      db.prepare('INSERT INTO readings VALUES (?,?,?)').run(meter, day, value);
      if (worker) db.prepare('INSERT INTO worker_readings VALUES (?,?,?)').run(meter, day, worker.id);
    }
    if (!inBatch) db.exec('COMMIT');
    return !existing;
  } catch (error) {
    if (!inBatch) db.exec('ROLLBACK');
    throw error;
  }
}

export function consumption(db, meter = null) {
  return db.prepare(`
    WITH readings_with_previous AS (
      SELECT *, LAG(value) OVER sequence AS previous,
        LAG(day) OVER sequence AS starts
      FROM readings ${meter == null ? '' : 'WHERE meter = ?'} WINDOW sequence AS (PARTITION BY meter ORDER BY day)
    ), intervals AS (
      SELECT branch, meter, meters.label AS meter_label, value, previous, branches.name, branches.region, branches.area, resources.name AS resource,
        resources.id AS resource_id, unit, starts, day, ROUND(value-previous, 6) AS used,
        (SELECT kopecks FROM tariffs WHERE tariffs.resource = meters.resource
          AND tariffs.region = branches.region AND tariffs.starts <= readings_with_previous.starts
          AND NOT EXISTS (SELECT 1 FROM tariffs AS change WHERE change.resource = meters.resource
            AND change.region = branches.region AND change.starts > readings_with_previous.starts AND change.starts < day)
          ORDER BY tariffs.starts DESC LIMIT 1) AS rate
      FROM readings_with_previous JOIN meters ON meters.id = meter
        JOIN branches ON branches.id = branch JOIN resources ON resources.id = meters.resource
      WHERE previous IS NOT NULL
    )
    SELECT *, ROUND(used * rate) / 100 AS cost, ROUND(used / area, 3) AS per_area
    FROM intervals ORDER BY day DESC, branch, resource_id
  `).all(...(meter == null ? [] : [meter]));
}
