export const dictionaryKinds = {
  building: 'Типы отделений', equipment: 'Оборудование', resource: 'Ресурсы', work: 'Виды работ'
};
const dataTypes = new Set(['text', 'number', 'date', 'boolean']);
const dayPattern = /^\d{4}-\d{2}-\d{2}$/;
export function validDay(date) {
  if (typeof date !== 'string' || !dayPattern.test(date)) return false;
  const parsed = new Date(date + 'T00:00:00Z');
  return Number.isFinite(+parsed) && parsed.toISOString().slice(0, 10) === date;
}

export function initOperations(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS dictionaries (
      kind TEXT NOT NULL, key TEXT NOT NULL, label TEXT NOT NULL, PRIMARY KEY(kind,key)
    );
    CREATE TABLE IF NOT EXISTS custom_fields (
      id INTEGER PRIMARY KEY, label TEXT NOT NULL COLLATE NOCASE UNIQUE, kind TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS custom_values (
      branch INTEGER NOT NULL REFERENCES branches, field INTEGER NOT NULL REFERENCES custom_fields,
      value TEXT NOT NULL, PRIMARY KEY(branch,field)
    );
    CREATE TABLE IF NOT EXISTS work_orders (
      id INTEGER PRIMARY KEY, branch INTEGER NOT NULL REFERENCES branches, kind TEXT NOT NULL, title TEXT NOT NULL,
      due TEXT NOT NULL, assignee TEXT NOT NULL, notes TEXT NOT NULL, completed TEXT,
      source TEXT, UNIQUE(branch, source)
    );
    INSERT OR IGNORE INTO dictionaries VALUES
      ('work','cleaning','Уборка'),('work','maintenance','Техническое обслуживание'),
      ('work','calibration','Поверка счётчика'),('work','repair','Ремонт'),
      ('building','urban','Городское'),('building','district','Районное'),
      ('equipment','standard','Стандартное ОПС'),('equipment','weather_control','Погодозависимая автоматика');
    INSERT OR IGNORE INTO dictionaries SELECT 'resource',id,name FROM resources;
  `);
}

export function getDictionaries(db) {
  return { entries: db.prepare("SELECT * FROM dictionaries WHERE kind <> 'resource' OR key <> 'gas'").all(),
    fields: db.prepare('SELECT * FROM custom_fields ORDER BY id').all() };
}

export function createDictionaryItem(db, { kind, key, label, unit }) {
  if (!Object.hasOwn(dictionaryKinds, kind) || typeof label !== 'string' || !label.trim() || label.length > 100 ||
      typeof key !== 'string' || !/^[a-z0-9_]{2,35}$/.test(key) ||
      (kind === 'resource' && (typeof unit !== 'string' || !unit.trim() || unit.length > 20))) {
    throw new Error('Проверьте название и код (2–35 латинских букв, цифр или знаков подчёркивания).');
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    if (db.prepare('SELECT 1 FROM dictionaries WHERE kind=? AND key=?').get(kind, key)) throw new Error('Этот код уже используется.');
    db.prepare('INSERT INTO dictionaries VALUES (?,?,?)').run(kind, key, label.trim());
    if (kind === 'resource') {
      db.prepare('INSERT INTO resources VALUES (?,?,?)').run(key, label.trim(), unit.trim());
      db.prepare('INSERT INTO meters (branch,resource,label) SELECT id,?,? FROM branches').run(key, label.trim());
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function createField(db, { label, kind }) {
  if (!dataTypes.has(kind) || typeof label !== 'string' || !label.trim() || label.length > 100) throw new Error('Проверьте имя и тип поля.');
  const normalized = label.trim().toLocaleLowerCase('ru');
  if (db.prepare('SELECT label FROM custom_fields').all().some(field => field.label.toLocaleLowerCase('ru') === normalized)) {
    throw new Error('Поле с таким именем уже существует.');
  }
  return db.prepare('INSERT INTO custom_fields (label,kind) VALUES (?,?)').run(label.trim(), kind).lastInsertRowid;
}

export function saveFieldValues(db, branch, values) {
  const fields = db.prepare('SELECT * FROM custom_fields').all();
  const updates = fields.filter(field => Object.hasOwn(values, field.id)).map(field => {
    const value = values[field.id];
    if (value === '' || value === null) return [field.id, ''];
    const passes = { text: typeof value === 'string' && value.length <= 400,
      number: typeof value === 'number' && Number.isFinite(value), date: validDay(value),
      boolean: typeof value === 'boolean' };
    if (!passes[field.kind]) throw new Error('Проверьте значение поля «' + field.label + '».');
    return [field.id, JSON.stringify(value)];
  });
  const insert = db.prepare('INSERT INTO custom_values VALUES (?,?,?) ON CONFLICT(branch,field) DO UPDATE SET value=excluded.value');
  const remove = db.prepare('DELETE FROM custom_values WHERE branch=? AND field=?');
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const [id, value] of updates) {
      if (value === '') remove.run(branch, id);
      else insert.run(branch, id, value);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function workList(db, allowed) {
  return db.prepare(`SELECT w.*, b.name AS branch_name, d.label AS kind_name FROM work_orders w
    JOIN branches b ON b.id=w.branch JOIN dictionaries d ON d.kind='work' AND d.key=w.kind
    ORDER BY w.due,w.id`).all().filter(row => allowed.has(row.branch));
}

export function addWork(db, body) {
  const { branch, kind, title, due, assignee, notes, source } = body;
  if (!Number.isSafeInteger(branch) || !db.prepare('SELECT 1 FROM branches WHERE id=?').get(branch) ||
      typeof kind !== 'string' || !db.prepare("SELECT 1 FROM dictionaries WHERE kind='work' AND key=?").get(kind) ||
      !validDay(due) || ![title, assignee, notes].every(value => typeof value === 'string' && value.length <= 1000) ||
      !title.trim() || !assignee.trim() || (source != null && (typeof source !== 'string' || source.length > 100))) {
    throw new Error('Укажите отделение, вид работы, задачу, срок и исполнителя.');
  }
  const insert = db.prepare('INSERT OR IGNORE INTO work_orders (branch,kind,title,due,assignee,notes,source) VALUES (?,?,?,?,?,?,?)')
    .run(branch, kind, title.trim(), due, assignee.trim(), notes.trim(), source ?? null);
  return insert.changes ? Number(insert.lastInsertRowid) : db.prepare('SELECT id FROM work_orders WHERE branch=? AND source=?').get(branch, source).id;
}

export function setCompleted(db, id, completed) {
  if (typeof completed !== 'boolean') throw new Error('Укажите статус выполнения.');
  db.prepare('UPDATE work_orders SET completed=? WHERE id=?').run(completed ? new Date().toISOString() : null, id);
}
