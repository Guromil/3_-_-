export const dictionaryKinds = {
  building: 'Типы отделений', equipment: 'Оборудование', resource: 'Ресурсы', work: 'Виды работ'
};
const dataTypes = new Set(['text', 'number', 'date', 'boolean']);
const dayPattern = /^\d{4}-\d{2}-\d{2}$/;
const moscowDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' });
export const moscowDay = (date = new Date()) => moscowDate.format(date);
export const validMailAddress = value => typeof value === 'string' && value.length <= 254 &&
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/u.test(value);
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
    CREATE TABLE IF NOT EXISTS equipment (
      id INTEGER PRIMARY KEY, branch INTEGER NOT NULL REFERENCES branches, kind TEXT NOT NULL, name TEXT NOT NULL,
      inventory TEXT NOT NULL, inventory_key TEXT NOT NULL, model TEXT NOT NULL, serial TEXT NOT NULL,
      location TEXT NOT NULL, installed TEXT, notes TEXT NOT NULL, retired TEXT, retirement_reason TEXT,
      replaces INTEGER UNIQUE REFERENCES equipment, registered_by TEXT NOT NULL, registered TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS equipment_active_inventory ON equipment(branch, inventory_key) WHERE retired IS NULL;
    CREATE INDEX IF NOT EXISTS equipment_branch ON equipment(branch, id);
    CREATE TABLE IF NOT EXISTS work_details (
      work INTEGER PRIMARY KEY REFERENCES work_orders, equipment INTEGER REFERENCES equipment,
      recipient TEXT REFERENCES accounts, reminder_days INTEGER CHECK (reminder_days BETWEEN 0 AND 30)
    );
    CREATE INDEX IF NOT EXISTS work_by_equipment ON work_details(equipment);
    CREATE TABLE IF NOT EXISTS work_events (
      id INTEGER PRIMARY KEY, work INTEGER NOT NULL REFERENCES work_orders,
      action TEXT NOT NULL CHECK (action IN ('completed','reopened')), at TEXT NOT NULL, actor TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS work_events_by_work ON work_events(work, at, id);
    CREATE TABLE IF NOT EXISTS work_mail (
      work INTEGER NOT NULL REFERENCES work_orders, recipient TEXT NOT NULL REFERENCES accounts, due TEXT NOT NULL,
      phase TEXT NOT NULL CHECK (phase IN ('upcoming','overdue')), attempts INTEGER NOT NULL, ready_at INTEGER NOT NULL,
      sent_at INTEGER, error_code TEXT, PRIMARY KEY(work,recipient,due,phase)
    );
    INSERT OR IGNORE INTO dictionaries VALUES
      ('work','cleaning','Уборка'),('work','maintenance','Техническое обслуживание'),
      ('work','calibration','Поверка счётчика'),('work','repair','Ремонт'),
      ('building','urban','Городское'),('building','district','Районное'),
      ('equipment','standard','Стандартное ОПС'),('equipment','weather_control','Погодозависимая автоматика'),
      ('equipment','heat_meter','Теплосчётчик'),('equipment','electric_meter','Электросчётчик'),
      ('equipment','water_meter','Счётчик воды'),('equipment','ventilation','Вентиляционная установка');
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
  return db.prepare(`SELECT w.*, b.name AS branch_name, d.label AS kind_name, details.equipment, details.recipient,
    details.reminder_days, e.name AS equipment_name, e.inventory AS equipment_inventory, e.retired AS equipment_retired,
    (SELECT MAX(sent_at) FROM work_mail WHERE work=w.id AND recipient=details.recipient AND due=w.due) AS reminder_sent,
    (SELECT error_code FROM work_mail WHERE work=w.id AND recipient=details.recipient AND due=w.due
      ORDER BY ready_at DESC LIMIT 1) AS reminder_error,
    (SELECT attempts FROM work_mail WHERE work=w.id AND recipient=details.recipient AND due=w.due
      ORDER BY ready_at DESC LIMIT 1) AS reminder_attempts
    FROM work_orders w
    JOIN branches b ON b.id=w.branch JOIN dictionaries d ON d.kind='work' AND d.key=w.kind
    LEFT JOIN work_details details ON details.work=w.id LEFT JOIN equipment e ON e.id=details.equipment
    ORDER BY w.due,w.id`).all().filter(row => allowed.has(row.branch));
}

export function reminderRecipients(db, branch) {
  return db.prepare(`SELECT a.login,a.name,json_extract(details.profile,'$.email') AS email FROM accounts a
    JOIN account_details details ON details.login=a.login JOIN branches b ON b.id=?
    WHERE json_extract(details.preferences,'$.emailWork')=1
      AND (a.role NOT IN ('employee','regional') OR (a.role='employee' AND a.branch=b.id) OR (a.role='regional' AND a.region=b.region))
    ORDER BY a.name,a.login`).all(branch).filter(row => validMailAddress(row.email));
}

export function addWork(db, body) {
  const { branch, kind, title, due, assignee, notes, source, equipment = null, recipient = null, reminder_days = 3 } = body;
  if (!Number.isSafeInteger(branch) || !db.prepare('SELECT 1 FROM branches WHERE id=?').get(branch) ||
      typeof kind !== 'string' || !db.prepare("SELECT 1 FROM dictionaries WHERE kind='work' AND key=?").get(kind) ||
      !validDay(due) || ![title, assignee, notes].every(value => typeof value === 'string' && value.length <= 1000) ||
      !title.trim() || !assignee.trim() || (source != null && (typeof source !== 'string' || source.length > 100))) {
    throw new Error('Укажите отделение, вид работы, задачу, срок и исполнителя.');
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    if (equipment != null && (!Number.isSafeInteger(equipment) ||
        !db.prepare('SELECT 1 FROM equipment WHERE id=? AND branch=? AND retired IS NULL').get(equipment, branch))) {
      throw new Error('Выберите действующий прибор этого отделения.');
    }
    if (recipient != null && (typeof recipient !== 'string' || !Number.isSafeInteger(reminder_days) || reminder_days < 0 || reminder_days > 30 ||
        !reminderRecipients(db, branch).some(item => item.login === recipient))) throw new Error('Выберите получателя с включёнными письмами и срок от 0 до 30 дней.');
    const insert = db.prepare(`INSERT INTO work_orders (branch,kind,title,due,assignee,notes,source) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(branch,source) DO NOTHING`).run(branch, kind, title.trim(), due, assignee.trim(), notes.trim(), source ?? null);
    const id = insert.changes ? Number(insert.lastInsertRowid) : db.prepare('SELECT id FROM work_orders WHERE branch=? AND source=?').get(branch, source).id;
    if (insert.changes && (equipment != null || recipient != null)) {
      db.prepare('INSERT INTO work_details VALUES (?,?,?,?)').run(id, equipment, recipient, recipient == null ? null : reminder_days);
    }
    db.exec('COMMIT');
    return id;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function setCompleted(db, id, completed, actor) {
  if (typeof completed !== 'boolean') throw new Error('Укажите статус выполнения.');
  db.exec('BEGIN IMMEDIATE');
  try {
    const item = db.prepare(`SELECT w.completed, e.retired FROM work_orders w
      LEFT JOIN work_details d ON d.work=w.id LEFT JOIN equipment e ON e.id=d.equipment WHERE w.id=?`).get(id);
    if (!item || item.retired) throw new Error('Работа недоступна. При замене прибора история сохраняется в его карточке.');
    if (Boolean(item.completed) !== completed) {
      const at = new Date().toISOString();
      db.prepare('UPDATE work_orders SET completed=? WHERE id=?').run(completed ? at : null, id);
      db.prepare('INSERT INTO work_events (work,action,at,actor) VALUES (?,?,?,?)').run(id, completed ? 'completed' : 'reopened', at, actor);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
