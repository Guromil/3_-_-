import { createHash } from 'node:crypto';
import { validDay } from './operations.mjs';
import { consumption } from './store.mjs';

export function initReconciliation(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS supplier_checks (
      id INTEGER PRIMARY KEY, branch INTEGER NOT NULL REFERENCES branches, meter INTEGER NOT NULL REFERENCES meters,
      fingerprint TEXT UNIQUE NOT NULL, snapshot TEXT NOT NULL, reviewer TEXT NOT NULL,
      created TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE INDEX IF NOT EXISTS supplier_checks_by_branch ON supplier_checks(branch, id DESC);
  `);
}

const round = (value, digits = 6) => Number(value.toFixed(digits));

function invoiceFields(data) {
  const { meter, supplier, reference, starts, ends, previous, current, volume, amount, tariff } = data;
  if (!Number.isSafeInteger(meter) || meter <= 0 || ![supplier, reference].every(value =>
    typeof value === 'string' && value.trim() && value.length <= 120)) {
    throw new Error('Укажите счётчик, поставщика и номер документа.');
  }
  if (!validDay(starts) || !validDay(ends) || starts >= ends) throw new Error('Конечный замер должен быть позже начального.');
  const quantities = [previous, current, volume];
  if (quantities.some(value => value != null && (!Number.isFinite(value) || value < 0 || value > 100_000_000_000 || round(value) !== value))) {
    throw new Error('Расход и показания должны быть неотрицательными числами с точностью до шести знаков.');
  }
  const money = [amount, tariff];
  if (amount == null || money.some(value => value != null && (!Number.isFinite(value) || value < 0 || value > 100_000_000_000 || round(value, 2) !== value))) {
    throw new Error('Укажите начисление и, при наличии, тариф с точностью до копеек.');
  }
  if (previous != null && current != null && current < previous) throw new Error('Конечное показание поставщика должно быть не меньше начального.');
  if (volume == null && (previous == null || current == null)) throw new Error('Укажите расход из квитанции или оба показания поставщика.');
  return { meter, supplier: supplier.trim(), reference: reference.trim(), starts, ends,
    previous: previous ?? null, current: current ?? null, volume: volume ?? null, amount, tariff: tariff ?? null };
}

function measureCheck(key, billed, recorded) {
  if (recorded == null) return { key, billed, recorded: null, difference: null, status: 'pending' };
  const monetary = key === 'amount' || key === 'tariff';
  const difference = round(billed - recorded, monetary ? 2 : 6);
  const tolerance = key === 'amount' ? 0.01 : 0;
  return { key, billed, recorded, difference, status: Math.abs(difference) <= tolerance ? 'match' : 'mismatch' };
}

function compare(db, branch, raw) {
  const invoice = invoiceFields(raw);
  const meter = db.prepare(`SELECT meters.id, meters.label, resources.name AS resource, resources.unit
    FROM meters JOIN resources ON meters.resource=resources.id WHERE meters.id=? AND meters.branch=? AND resources.id <> 'gas'`).get(invoice.meter, branch);
  if (!meter) throw new Error('Выберите счётчик этого отделения.');
  const readings = db.prepare('SELECT day,value FROM readings WHERE meter=? AND day IN (?,?)')
    .all(meter.id, invoice.starts, invoice.ends);
  const previous = readings.find(row => row.day === invoice.starts)?.value ?? null;
  const current = readings.find(row => row.day === invoice.ends)?.value ?? null;
  const volume = previous != null && current != null ? round(current - previous) : null;
  const intervals = volume == null ? [] : consumption(db, meter.id).filter(row => row.starts >= invoice.starts && row.day <= invoice.ends);
  const priced = intervals.length > 0 && intervals.every(row => row.rate != null);
  const amount = priced ? intervals.reduce((total, row) => total + Math.round(row.cost * 100), 0) / 100 : null;
  const rates = new Set(intervals.map(row => row.rate));
  const tariff = priced && rates.size === 1 ? intervals[0].rate / 100 : null;
  const derivedVolume = invoice.previous != null && invoice.current != null ? round(invoice.current - invoice.previous) : null;
  const checks = [];
  for (const [key, billed, recorded] of [['previous', invoice.previous, previous], ['current', invoice.current, current],
    ['volume', invoice.volume ?? derivedVolume, volume], ['amount', invoice.amount, amount], ['tariff', invoice.tariff, tariff]]) {
    if (billed != null) checks.push(measureCheck(key, billed, recorded));
  }
  const issues = [];
  if (previous == null) issues.push('В журнале нет показания на дату начального замера.');
  if (current == null) issues.push('В журнале нет показания на дату конечного замера.');
  if (volume != null && !priced) issues.push('Проверьте тарифы за период и наличие замера на каждую дату смены тарифа.');
  if (priced && rates.size > 1 && invoice.tariff != null) issues.push('В учёте действовало несколько тарифов. Единый тариф из документа требует проверки, а сумма рассчитана по отдельным интервалам.');
  const inconsistentVolume = invoice.volume != null && derivedVolume != null && round(invoice.volume - derivedVolume) !== 0;
  if (inconsistentVolume) issues.push('Расход в квитанции отличается от разницы указанных в ней показаний.');
  const deferred = checks.some(row => row.status === 'pending');
  const status = inconsistentVolume || checks.some(row => row.status === 'mismatch') ? 'mismatch' : deferred ? 'pending' : 'match';
  return { branch, meter, invoice, checks, issues, status };
}

export function reconcileBill(db, branch, invoice, { commit, fingerprint, reviewer }) {
  db.exec(commit ? 'BEGIN IMMEDIATE' : 'BEGIN');
  try {
    const result = compare(db, branch, invoice);
    const snapshot = JSON.stringify(result);
    const key = createHash('sha256').update(snapshot).digest('hex');
    if (!commit) {
      db.exec('COMMIT');
      return { ...result, fingerprint: key };
    }
    if (fingerprint !== key) {
      db.exec('ROLLBACK');
      return null;
    }
    const inserted = db.prepare(`INSERT INTO supplier_checks (branch, meter, fingerprint, snapshot, reviewer) VALUES (?,?,?,?,?)
      ON CONFLICT(fingerprint) DO NOTHING`).run(branch, result.meter.id, key, snapshot, reviewer);
    const id = Number(inserted.changes ? inserted.lastInsertRowid : db.prepare('SELECT id FROM supplier_checks WHERE fingerprint=?').get(key).id);
    db.exec('COMMIT');
    return { ...result, id };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function reconciliationHistory(db, branch) {
  return db.prepare('SELECT id, snapshot, reviewer, created FROM supplier_checks WHERE branch=? ORDER BY id DESC LIMIT 100').all(branch)
    .map(({ id, snapshot, reviewer, created }) => ({ id, ...JSON.parse(snapshot), reviewer, created }));
}
