import { moscowDay, validDay } from './operations.mjs';

const selectEquipment = `SELECT e.*, b.name AS branch_name, d.label AS kind_name FROM equipment e
  JOIN branches b ON b.id=e.branch JOIN dictionaries d ON d.kind='equipment' AND d.key=e.kind`;

export function equipmentList(db, allowed) {
  return db.prepare(`${selectEquipment} ORDER BY e.retired IS NOT NULL,b.name,e.name,e.id`).all()
    .filter(item => allowed.has(item.branch));
}

export function equipmentCard(db, id) {
  const item = db.prepare(`${selectEquipment} WHERE e.id=?`).get(id);
  if (!item) return null;
  const successor = db.prepare('SELECT id,name,inventory,installed FROM equipment WHERE replaces=?').get(id) ?? null;
  const predecessor = item.replaces == null ? null : db.prepare('SELECT id,name,inventory,retired,retirement_reason FROM equipment WHERE id=?').get(item.replaces);
  const works = db.prepare(`SELECT w.id,w.title,w.due,w.assignee,w.notes,w.completed,k.label AS kind_name FROM work_orders w
    JOIN work_details d ON d.work=w.id JOIN dictionaries k ON k.kind='work' AND k.key=w.kind
    WHERE d.equipment=? ORDER BY w.due DESC,w.id DESC`).all(id);
  const events = db.prepare(`SELECT e.work,e.action,e.at,e.actor,w.title FROM work_events e JOIN work_orders w ON w.id=e.work
    JOIN work_details d ON d.work=w.id WHERE d.equipment=? ORDER BY e.at DESC,e.id DESC`).all(id);
  return { ...item, predecessor, successor, works, events };
}

function fields(db, input) {
  const { kind, name, inventory, model = '', serial = '', location = '', installed = null, notes = '' } = input;
  if (typeof kind !== 'string' || !db.prepare("SELECT 1 FROM dictionaries WHERE kind='equipment' AND key=?").get(kind) ||
      ![[name, 120], [inventory, 80], [model, 120], [serial, 80], [location, 160], [notes, 1000]]
        .every(([value, max]) => typeof value === 'string' && value.length <= max) || !name.trim() || !inventory.trim() ||
      (installed != null && (!validDay(installed) || installed > moscowDay()))) {
    throw new Error('Проверьте название, инвентарный номер, тип и дату установки.');
  }
  return [kind, name.trim(), inventory.trim(), inventory.trim().toLocaleLowerCase('ru'), model.trim(), serial.trim(), location.trim(), installed, notes.trim()];
}

function insert(db, branch, values, actor, replaces = null) {
  return Number(db.prepare(`INSERT INTO equipment (branch,kind,name,inventory,inventory_key,model,serial,location,installed,notes,replaces,registered_by,registered)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(branch, ...values, replaces, actor, new Date().toISOString()).lastInsertRowid);
}

function assertInventory(db, branch, key, except = null) {
  const used = db.prepare('SELECT id FROM equipment WHERE branch=? AND inventory_key=? AND retired IS NULL').get(branch, key);
  if (used && used.id !== except) throw new Error('Этот инвентарный номер уже используется действующим прибором в отделении.');
}

export function saveEquipment(db, branch, input, actor, id = null) {
  const values = fields(db, input);
  db.exec('BEGIN IMMEDIATE');
  try {
    if (id != null && !db.prepare('SELECT 1 FROM equipment WHERE id=? AND branch=? AND retired IS NULL').get(id, branch)) {
      throw new Error('Редактировать можно действующий прибор.');
    }
    assertInventory(db, branch, values[3], id);
    if (id == null) id = insert(db, branch, values, actor);
    else {
      const previous = db.prepare('SELECT retired FROM equipment WHERE id=(SELECT replaces FROM equipment WHERE id=?)').get(id)?.retired;
      if (previous && values[7] !== previous) throw new Error('Дата установки прибора совпадает с датой его замены.');
      db.prepare(`UPDATE equipment SET kind=?,name=?,inventory=?,inventory_key=?,model=?,serial=?,location=?,installed=?,notes=? WHERE id=?`)
        .run(...values, id);
    }
    db.exec('COMMIT');
    return id;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function replaceEquipment(db, id, input, actor) {
  const { date, reason } = input;
  if (!validDay(date) || date > moscowDay() || typeof reason !== 'string' || !reason.trim() || reason.length > 500) {
    throw new Error('Укажите прошедшую или текущую дату и причину замены.');
  }
  const values = fields(db, { ...input, installed: date });
  db.exec('BEGIN IMMEDIATE');
  try {
    const before = db.prepare('SELECT branch,installed,retired FROM equipment WHERE id=?').get(id);
    if (!before || before.retired) throw new Error('Прибор уже выведен из эксплуатации.');
    if (before.installed && date < before.installed) throw new Error('Дата замены должна быть не раньше установки предыдущего прибора.');
    assertInventory(db, before.branch, values[3], id);
    db.prepare('UPDATE equipment SET retired=?,retirement_reason=? WHERE id=?').run(date, reason.trim(), id);
    const successor = insert(db, before.branch, values, actor, id);
    db.exec('COMMIT');
    return successor;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function seedEquipment(db, branch, planned) {
  db.exec('BEGIN IMMEDIATE');
  try {
    if (db.prepare("INSERT OR IGNORE INTO demo_migrations VALUES ('equipment-v1')").run().changes) {
      const label = 'ДЕМО-Т42';
      const existing = db.prepare('SELECT id FROM equipment WHERE branch=? AND inventory_key=? AND retired IS NULL')
        .get(branch, label.toLocaleLowerCase('ru'));
      const id = existing?.id ?? insert(db, branch, ['heat_meter', 'Теплосчётчик входного узла', label, label.toLocaleLowerCase('ru'),
        'Т42', 'TEST-042', 'Тепловой узел', '2025-05-15', 'Демонстрационный прибор.'], 'Демо');
      db.prepare('INSERT OR IGNORE INTO work_details (work,equipment) VALUES (?,?)').run(planned, id);
      const at = '2026-10-08T09:00:00.000Z';
      const past = db.prepare(`INSERT INTO work_orders (branch,kind,title,due,assignee,notes,completed,source)
        VALUES (?,'maintenance','Осмотр теплосчётчика','2026-10-08','Инженер ОПС','Проверили пломбу и соединения.',?,'demo-equipment-service')
        ON CONFLICT(branch,source) DO NOTHING`).run(branch, at);
      if (past.changes) {
        db.prepare('INSERT INTO work_details (work,equipment) VALUES (?,?)').run(past.lastInsertRowid, id);
        db.prepare("INSERT INTO work_events (work,action,at,actor) VALUES (?,'completed',?,'Инженер ОПС')").run(past.lastInsertRowid, at);
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
