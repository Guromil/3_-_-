import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { openStore, seed, saveReading, consumption, saveProfile, seedProfiles, addRegion, syncRegions } from './store.mjs';
import { recognizeReading } from './ocr.mjs';
import { benchmark, chargeAlerts, compareHeatEffect, demoReviewReadings, explainWithLocalModel, forecast, initAnalytics, regionalReview,
  saveBenchmark, saveMonth, seedBenchmark, seedDemoReviewContext } from './analytics.mjs';
import { importReadings, parseReadings, workbook } from './exchange.mjs';
import { addWork, createDictionaryItem, createField, getDictionaries, initOperations, reminderRecipients, saveFieldValues, setCompleted, validDay, workList } from './operations.mjs';
import { branchScope, changePassword, closeSession, createAccount, hasAdministrator, initRoles, openSession, readAccount, roles, seedAccounts } from './roles.mjs';
import { initReconciliation, reconcileBill, reconciliationHistory } from './reconciliation.mjs';
import { accountDetails, initAccountDetails, saveAccountProfile, savePreferences } from './account.mjs';
import { equipmentCard, equipmentList, replaceEquipment, saveEquipment, seedEquipment } from './equipment.mjs';
import { smtpTransport, startReminders } from './reminders.mjs';
import { calculatePayback } from './payback.mjs';

const demo = process.argv.includes('--demo');
const host = process.env.ENERGY_HOST || '127.0.0.1';
const localOnly = ['127.0.0.1', '::1', 'localhost'].includes(host);
const secureCookie = process.env.ENERGY_SESSION_SECURE === '1';
const sessionCookie = demo ? 'energy_demo_session' : 'energy_session';
const db = openStore(process.env.ENERGY_DB || fileURLToPath(new URL(demo ? './energy.sqlite' : './workspace.sqlite', import.meta.url)));
initAnalytics(db);
initRoles(db);
initOperations(db);
initAccountDetails(db);
initReconciliation(db);
if (demo) {
  seed(db);
  seedProfiles(db);
  seedBenchmark(db);
  seedDemoReviewContext(db);
  syncRegions(db);
  const branch = db.prepare("SELECT id FROM branches WHERE name='ОПС Кедровое'").get().id;
  const planned = addWork(db, { branch, kind: 'calibration', title: 'Поверка теплосчётчика', due: '2026-12-01', assignee: 'Инженер ОПС',
    notes: 'Учебная задача', source: 'demo-calibration' });
  seedEquipment(db, branch, planned);
}
if (demo || process.env.ENERGY_ADMIN_PASSWORD || !localOnly) seedAccounts(db, demo, process.env.ENERGY_ADMIN_PASSWORD);
let sendReminder;
try { sendReminder = smtpTransport(process.env); }
catch (error) { console.error(error.message); }
function registrationMode(req) {
  if (demo) return 'demo';
  const hostHeader = req.headers.host ?? '';
  const localAddress = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
  const localHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(hostHeader);
  const origin = (secureCookie ? 'https://' : 'http://') + hostHeader;
  return localOnly && localAddress && localHost && (!req.headers.origin || req.headers.origin === origin) && !hasAdministrator(db) ? 'setup' : null;
}
function getWorker(db, account) {
  return db.prepare('SELECT workers.* FROM workers JOIN account_workers ON account_workers.worker=workers.id WHERE login=?').get(account.login);
}
const staticFiles = {
  '/': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'],
  '/plans.mjs': ['plans.mjs', 'text/javascript'],
  '/plan-editor.mjs': ['plan-editor.mjs', 'text/javascript'],
  '/workspace.mjs': ['workspace.mjs', 'text/javascript'],
  '/plan-tools.mjs': ['plan-tools.mjs', 'text/javascript'],
  '/plan-geometry.mjs': ['plan-geometry.mjs', 'text/javascript'],
  '/management.mjs': ['management.mjs', 'text/javascript'],
  '/billing-ui.mjs': ['billing-ui.mjs', 'text/javascript'],
  '/account-ui.mjs': ['account-ui.mjs', 'text/javascript'],
  '/equipment-ui.mjs': ['equipment-ui.mjs', 'text/javascript'],
  '/management.css': ['management.css', 'text/css']
};

function networkData(allowed, account) {
  const branches = db.prepare('SELECT branches.*, climate, power_hours, comfort, temperature, notes, layout FROM branches LEFT JOIN branch_profiles ON branch_profiles.branch = branches.id ORDER BY id').all()
    .filter(branch => allowed.has(branch.id));
  const meters = db.prepare('SELECT meters.*, readings.value AS latest FROM meters LEFT JOIN readings ON readings.meter = meters.id AND readings.day = (SELECT MAX(day) FROM readings WHERE meter = meters.id)').all()
    .filter(meter => allowed.has(meter.branch) && meter.resource !== 'gas');
  const meterIds = new Set(meters.map(meter => meter.id));
  const regions = account.role === 'employee' ? [...new Set(branches.map(branch => branch.region))]
    : account.role === 'regional' ? [account.region] : db.prepare('SELECT name FROM regions').all().map(row => row.name);
  return { demo, regions: regions.sort((a, b) => a.localeCompare(b, 'ru')), branches, meters,
    resources: db.prepare("SELECT * FROM resources WHERE id <> 'gas' ORDER BY name").all(),
    readings: db.prepare('SELECT readings.* FROM readings ORDER BY day DESC, meter').all().filter(row => meterIds.has(row.meter)),
    intervals: consumption(db).filter(row => meterIds.has(row.meter)) };
}

async function readBytes(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('Слишком большой запрос.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const canConfigure = new Set(['admin', 'regional', 'operations']);
const canReadings = new Set(['admin', 'regional', 'operations', 'employee']);
const loginAttempts = new Map();
function allowAttempt(key, limit) {
  const now = Date.now();
  for (const [id, attempts] of loginAttempts) if (attempts.at(-1) <= now - 60_000) loginAttempts.delete(id);
  const recent = (loginAttempts.get(key) ?? []).filter(time => time > now - 60_000);
  if (recent.length >= limit) return false;
  recent.push(now);
  loginAttempts.set(key, recent);
  return true;
}
let assistantBusy = false;
const server = createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url, 'http://localhost');
  const respond = (status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
  };
  try {
    if (req.method === 'GET' && Object.hasOwn(staticFiles, pathname)) {
      const [file, type] = staticFiles[pathname];
      const content = await readFile(new URL(file, import.meta.url));
      res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
      return res.end(content);
    }
    const account = readAccount(db, req, sessionCookie);
    if (req.method === 'GET' && pathname === '/api/session') {
      res.setHeader('Cache-Control', 'no-store');
      return respond(200, { account, requireAuth: true, registration: registrationMode(req), demo, roles,
        emailReminders: Boolean(sendReminder), assistant: Boolean(process.env.ENERGY_OLLAMA_MODEL) });
    }
    if (req.method === 'POST' && pathname === '/api/session') {
      if (!allowAttempt('login:' + req.socket.remoteAddress, 20)) return respond(429, { error: 'Слишком много попыток. Подождите минуту.' });
      if (!openSession(db, req, res, JSON.parse(await readBytes(req, 8000)), secureCookie, sessionCookie)) {
        return respond(401, { error: 'Неверный логин или пароль.' });
      }
      return respond(200, { saved: true });
    }
    if (req.method === 'POST' && pathname === '/api/register') {
      if (!allowAttempt('registration:' + req.socket.remoteAddress, 8)) return respond(429, { error: 'Слишком много попыток. Подождите минуту.' });
      if (!registrationMode(req)) return respond(403, { error: 'Обратитесь к администратору для создания учётной записи.' });
      const { name, login, password } = JSON.parse(await readBytes(req, 8000));
      db.exec('BEGIN IMMEDIATE');
      try {
        const mode = registrationMode(req);
        if (!mode) throw new Error('Первый администратор уже создан. Войдите в систему.');
        const branch = mode === 'demo' ? db.prepare("SELECT id FROM branches WHERE name='ОПС Кедровое'").get()?.id : null;
        createAccount(db, { name, login, password, role: mode === 'setup' ? 'admin' : 'employee', branch });
        if (mode === 'setup') {
          const previous = (req.headers.cookie ?? '').match(/(?:^|;\s*)energy_worker=([a-f0-9-]{36})(?:;|$)/u)?.[1];
          if (previous) db.prepare('INSERT OR IGNORE INTO account_workers SELECT ?, id FROM workers WHERE id=?').run(login, previous);
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      openSession(db, req, res, { login, password }, secureCookie, sessionCookie);
      return respond(201, { saved: true });
    }
    if (req.method === 'DELETE' && pathname === '/api/session') {
      closeSession(db, req, res, secureCookie, sessionCookie);
      return respond(200, { saved: true });
    }
    if (!account) return respond(401, { error: 'Войдите в систему.' });
    if (pathname.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'GET' && pathname === '/api/me') return respond(200, accountDetails(db, account));
    if (req.method === 'POST' && pathname === '/api/me') {
      const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' }).format();
      return respond(200, saveAccountProfile(db, account, JSON.parse(await readBytes(req, 400000)), date));
    }
    if (req.method === 'POST' && pathname === '/api/preferences') {
      return respond(200, savePreferences(db, account.login, JSON.parse(await readBytes(req, 8000))));
    }
    if (req.method === 'POST' && pathname === '/api/password') {
      if (!allowAttempt('password:' + account.login, 8)) return respond(429, { error: 'Слишком много попыток. Подождите минуту.' });
      changePassword(db, account.login, JSON.parse(await readBytes(req, 8000)));
      closeSession(db, req, res, secureCookie, sessionCookie);
      return respond(200, { saved: true });
    }
    const allowed = branchScope(db, account);
    const configure = canConfigure.has(account.role);
    const readingAccess = canReadings.has(account.role);
    const deny = () => respond(403, { error: 'Недостаточно прав для этого действия.' });
    const canReadMeter = meter => allowed.has(db.prepare("SELECT branch FROM meters WHERE id=? AND resource <> 'gas'").get(Number(meter))?.branch);
    if (req.method === 'GET' && pathname === '/api/network') {
      return respond(200, networkData(allowed, account));
    }
    const branchManagement = /^\/api\/branches\/(\d+)\/(benchmark|context|custom|forecast|effect|assistant|payback)$/.exec(pathname);
    const reconciliation = /^\/api\/branches\/(\d+)\/reconciliations$/.exec(pathname);
    const chargeReport = /^\/api\/branches\/(\d+)\/charge-alerts$/.exec(pathname);
    const task = /^\/api\/work\/(\d+)$/.exec(pathname);
    const comparison = { regional: searchParams.get('scope') === 'region' };
    if (branchManagement && !allowed.has(Number(branchManagement[1]))) return deny();
    if (branchManagement?.[2] === 'payback') {
      if (req.method !== 'POST') return respond(405, { error: 'Метод не поддерживается.' });
      const input = JSON.parse(await readBytes(req, 8000));
      return respond(200, calculatePayback(input, input?.source === 'history' ? networkData(allowed, account) : null,
        Number(branchManagement[1]), searchParams.get('resource'), searchParams.get('month')));
    }
    if (req.method === 'GET' && pathname === '/api/dictionaries') return respond(200, getDictionaries(db));
    if (req.method === 'GET' && pathname === '/api/work') return respond(200, workList(db, allowed));
    if (req.method === 'GET' && pathname === '/api/work/recipients') {
      const branch = Number(searchParams.get('branch'));
      if (!configure || !allowed.has(branch)) return deny();
      return respond(200, reminderRecipients(db, branch).map(({ login, name }) => ({ login, name })));
    }
    const equipmentPath = /^\/api\/equipment(?:\/(\d+)(\/replacement)?)?$/.exec(pathname);
    if (equipmentPath) {
      const id = equipmentPath[1] ? Number(equipmentPath[1]) : null;
      const replacement = Boolean(equipmentPath[2]);
      const device = id != null ? db.prepare('SELECT branch FROM equipment WHERE id=?').get(id) : null;
      if (id != null && (!device || !allowed.has(device.branch))) return deny();
      if (req.method === 'GET' && !replacement) {
        return respond(200, id == null ? equipmentList(db, allowed) : equipmentCard(db, id));
      }
      if (req.method !== 'POST') return respond(405, { error: 'Метод не поддерживается.' });
      if (!configure) return deny();
      const input = JSON.parse(await readBytes(req, 16000));
      const branch = device?.branch ?? input.branch;
      if (!allowed.has(branch)) return deny();
      const saved = replacement ? replaceEquipment(db, id, input, account.name) : saveEquipment(db, branch, input, account.name, id);
      return respond(replacement || id == null ? 201 : 200, { id: saved });
    }
    if (req.method === 'GET' && chargeReport) {
      const branch = Number(chargeReport[1]);
      if (!allowed.has(branch)) return deny();
      const from = searchParams.get('from') || '';
      const to = searchParams.get('to') || '';
      if ((from && !validDay(from)) || (to && !validDay(to)) || (from && to && from >= to)) return respond(400, { error: 'Проверьте даты отчёта.' });
      return respond(200, chargeAlerts(db, networkData(allowed, account), branch, from, to));
    }
    if (reconciliation) {
      const branch = Number(reconciliation[1]);
      if (!allowed.has(branch)) return deny();
      if (req.method === 'GET') return respond(200, reconciliationHistory(db, branch));
      if (req.method !== 'POST') return respond(405, { error: 'Метод не поддерживается.' });
      if (!readingAccess) return deny();
      const { invoice, commit, fingerprint } = JSON.parse(await readBytes(req, 12000));
      if (invoice == null || typeof invoice !== 'object' || typeof commit !== 'boolean') {
        return respond(400, { error: 'Проверьте данные квитанции и режим сверки.' });
      }
      const result = reconcileBill(db, branch, invoice, { commit, fingerprint, reviewer: account.name });
      if (!result) return respond(409, { error: 'Данные для сверки изменились. Выполните проверку ещё раз.' });
      return respond(commit ? 201 : 200, result);
    }
    if (req.method === 'GET' && pathname === '/api/alerts') {
      const data = networkData(allowed, account);
      try {
        return respond(200, regionalReview(db, data, searchParams.get('resource'), searchParams.get('month'),
          searchParams.get('previous'), searchParams.get('region'), comparison));
      } catch (error) {
        if (error.code?.startsWith('ERR_SQLITE')) throw error;
        return respond(400, { error: error.message });
      }
    }
    if (req.method === 'GET' && pathname === '/api/demo/next-month.csv' && demo) {
      if (!readingAccess) return deny();
      const rows = demoReviewReadings(db, allowed);
      if (rows.length === 1) return respond(404, { error: 'Для доступных отделений нет синтетического примера.' });
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="demo-november-2026.csv"' });
      return res.end(await workbook(rows, 'csv'));
    }
    if (req.method === 'GET' && branchManagement) {
      const branch = Number(branchManagement[1]);
      if (branchManagement[2] === 'context') return respond(200, db.prepare('SELECT * FROM monthly_context WHERE branch=? ORDER BY month DESC').all(branch));
      if (branchManagement[2] === 'custom') {
        return respond(200, Object.fromEntries(db.prepare('SELECT field,value FROM custom_values WHERE branch=?').all(branch)
          .map(row => [row.field, JSON.parse(row.value)])));
      }
      const resource = searchParams.get('resource');
      const month = searchParams.get('month');
      const data = networkData(allowed, account);
      try {
        if (branchManagement[2] === 'assistant') return respond(405, { error: 'Метод не поддерживается.' });
        if (branchManagement[2] === 'effect') return respond(200, compareHeatEffect(db, data, branch, {
          before: searchParams.get('before'), after: searchParams.get('after'), months: Number(searchParams.get('months'))
        }, comparison));
        if (branchManagement[2] === 'forecast') {
          if (!data.resources.some(item => item.id === resource)) return respond(400, { error: 'Выберите действующий ресурс.' });
          return respond(200, forecast(db, data, branch, resource, month,
            Number(searchParams.get('hdd')), Number(searchParams.get('reduction'))));
        }
        return respond(200, benchmark(db, data, branch, resource, month, comparison));
      } catch (error) { return respond(400, { error: error.message }); }
    }
    if (req.method === 'POST' && branchManagement?.[2] === 'assistant') {
      if (assistantBusy) return respond(429, { error: 'Ассистент занят. Попробуйте чуть позже.' });
      const { question } = JSON.parse(await readBytes(req, 8000));
      const result = benchmark(db, networkData(allowed, account), Number(branchManagement[1]),
        searchParams.get('resource'), searchParams.get('month'), comparison);
      assistantBusy = true;
      try {
        return respond(200, { answer: await explainWithLocalModel(process.env.ENERGY_OLLAMA_MODEL, result, question) });
      } finally { assistantBusy = false; }
    }
    if (req.method === 'POST' && pathname === '/api/import') {
      if (!readingAccess) return deny();
      const meters = new Set(db.prepare("SELECT id,branch FROM meters WHERE resource <> 'gas'").all().filter(item => allowed.has(item.branch)).map(item => item.id));
      const buffer = await readBytes(req, 2_000_000);
      const rows = await parseReadings(searchParams.get('filename') ?? '', buffer);
      rows.sort((a, b) => (a.day ?? '').localeCompare(b.day ?? '') || a.row - b.row);
      const result = importReadings(db, rows, { commit: searchParams.get('commit') === '1', allowed: meters });
      result.results.sort((a, b) => a.row - b.row);
      return respond(200, result);
    }
    if (req.method === 'GET' && pathname === '/api/export') {
      const format = searchParams.get('format') ?? 'csv';
      if (!['csv', 'xlsx'].includes(format)) return respond(400, { error: 'Доступны CSV и XLSX.' });
      const data = networkData(allowed, account);
      const kind = searchParams.get('kind');
      const branches = new Map(data.branches.map(branch => [branch.id, branch.name]));
      const rows = kind === 'meters' ? [['meter', 'branch', 'resource'], ...data.meters.map(row => [row.id, branches.get(row.branch), row.label])]
        : kind === 'template' ? [['meter', 'day', 'value']]
        : [['Отделение', 'Регион', 'Ресурс', 'Начало', 'Конец', 'Расход', 'Единица', 'На м²', 'Стоимость ₽'],
          ...data.intervals.map(row => [row.name, row.region, row.resource, row.starts, row.day, row.used, row.unit, row.per_area, row.cost])];
      const file = await workbook(rows, format);
      res.writeHead(200, { 'Content-Type': format === 'csv' ? 'text/csv; charset=utf-8' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': 'attachment; filename="energy-' + (kind === 'template' || kind === 'meters' ? kind : 'report') + '.' + format + '"' });
      return res.end(file);
    }
    if (req.method === 'POST' && (branchManagement || task || ['/api/work', '/api/dictionaries', '/api/fields', '/api/accounts'].includes(pathname))) {
      if (!configure || (['/api/dictionaries', '/api/fields', '/api/accounts'].includes(pathname) && account.role !== 'admin')) return deny();
      const payload = JSON.parse(await readBytes(req, 50_000));
      if (pathname === '/api/accounts') createAccount(db, payload);
      else if (pathname === '/api/dictionaries') createDictionaryItem(db, payload);
      else if (pathname === '/api/fields') createField(db, payload);
      else if (pathname === '/api/work') {
        if (!allowed.has(payload.branch)) return deny();
        return respond(201, { id: addWork(db, payload) });
      } else if (task) {
        const order = db.prepare('SELECT branch FROM work_orders WHERE id=?').get(Number(task[1]));
        if (!order || !allowed.has(order.branch)) return deny();
        setCompleted(db, Number(task[1]), payload.completed, account.name);
      } else {
        const branch = Number(branchManagement[1]);
        if (branchManagement[2] === 'benchmark') saveBenchmark(db, branch, payload);
        else if (branchManagement[2] === 'context') saveMonth(db, branch, payload);
        else if (branchManagement[2] === 'custom') saveFieldValues(db, branch, payload);
        else return respond(405, { error: 'Метод не поддерживается.' });
      }
      return respond(200, { saved: true });
    }
    if (req.method === 'GET' && pathname === '/api/worker') {
      res.setHeader('Cache-Control', 'no-store');
      const worker = getWorker(db, account);
      if (!worker || !allowed.has(worker.branch)) return respond(200, { profile: null, readings: [] });
      const { id, name, position, branch } = worker;
      const readings = db.prepare(`
        SELECT r.day, r.value, m.label, b.id AS branch_id, b.name AS branch, resource.unit
        FROM worker_readings AS entry JOIN readings r USING (meter,day)
        JOIN meters m ON m.id=r.meter JOIN branches b ON b.id=m.branch
        JOIN resources resource ON resource.id=m.resource
        WHERE entry.worker=? AND m.resource <> 'gas' ORDER BY r.day DESC,m.id
      `).all(id);
      return respond(200, { profile: { name, position, branch }, readings: readings.filter(row => allowed.has(row.branch_id)) });
    }
    const documents = /^\/api\/branches\/(\d+)\/documents(?:\/(\d+)(\/file)?)?$/.exec(pathname);
    if (req.method === 'GET' && documents && (!documents[2] || documents[3])) {
      const branch = Number(documents[1]);
      if (!allowed.has(branch)) return deny();
      if (!documents[2]) return respond(200, db.prepare(
        'SELECT id,title,category,day,notes,filename,created FROM branch_documents WHERE branch = ? ORDER BY day DESC,id DESC'
      ).all(branch));
      const entry = db.prepare('SELECT filename,file FROM branch_documents WHERE branch = ? AND id = ?').get(branch, Number(documents[2]));
      if (!entry?.file) return respond(404, { error: 'Вложение не найдено.' });
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(entry.filename).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16)),
        'X-Content-Type-Options': 'nosniff'
      });
      return res.end(Buffer.from(entry.file));
    }
    if (req.method === 'POST' && ['/api/readings/recognize', '/api/readings/receipt'].includes(pathname)) {
      if (!readingAccess) return deny();
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 2_000_000) return respond(413, { error: 'Фото слишком большое.' });
        chunks.push(chunk);
      }
      const image = Buffer.concat(chunks);
      if (image[0] !== 0xff || image[1] !== 0xd8 || image[2] !== 0xff) {
        return respond(415, { error: 'Не удалось прочитать фото в формате JPEG.' });
      }
      try {
        const result = await recognizeReading(image, pathname.endsWith('/receipt'));
        return respond(result.status, result.data);
      } catch (error) {
        console.error(error);
        return respond(422, { error: 'Не удалось обработать фото. Попробуйте другой снимок или введите число вручную.' });
      }
    }
    const profile = /^\/api\/branches\/(\d+)\/profile$/.exec(pathname);
    const tariff = /^\/api\/branches\/(\d+)\/tariffs$/.exec(pathname);
    if (req.method === 'POST' && (profile || tariff || (documents && !documents[3]) ||
      ['/api/readings', '/api/branches', '/api/worker', '/api/regions'].includes(pathname))) {
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body += chunk;
        const limit = profile || pathname === '/api/branches' ? 10_000_000 : documents ? 7_000_000 : 250_000;
        if (body.length > limit) return respond(413, { error: 'Слишком большой запрос.' });
      }
      const payload = JSON.parse(body);
      if (pathname === '/api/regions') {
        if (account.role !== 'admin') return deny();
        return respond(201, { name: addRegion(db, payload.name) });
      }
      if (pathname === '/api/worker') {
        const { branch, name, position } = payload;
        if (![name, position].every(value => typeof value === 'string' && value.trim() && value.length <= 120) ||
          !Number.isSafeInteger(branch) || !db.prepare('SELECT 1 FROM branches WHERE id=?').get(branch)) {
          return respond(400, { error: 'Укажите имя, должность и существующее отделение.' });
        }
        if (!allowed.has(branch) || !readingAccess) return deny();
        db.exec('BEGIN IMMEDIATE');
        try {
          const id = getWorker(db, account)?.id ?? randomUUID();
          db.prepare(`INSERT INTO workers VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET
            name=excluded.name, position=excluded.position, branch=excluded.branch`).run(id, name.trim(), position.trim(), branch);
          db.prepare('INSERT OR IGNORE INTO account_workers (login,worker) VALUES (?,?)').run(account.login, id);
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
        return respond(200, { saved: true });
      }
      if (documents) {
        const branch = Number(documents[1]);
        if (!configure || !allowed.has(branch)) return deny();
        const { title, category, day, notes, filename, file } = payload;
        if (!db.prepare('SELECT 1 FROM branches WHERE id = ?').get(branch)) return respond(404, { error: 'Отделение не найдено.' });
        if (![title, category].every(value => typeof value === 'string' && value.trim() && value.length <= 160) ||
            !validDay(day) || typeof notes !== 'string' || notes.length > 4000 ||
            typeof filename !== 'string' || filename.length > 250 || /[\u0000-\u001f/\\]/.test(filename) ||
            typeof file !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(file) || Boolean(file) !== Boolean(filename)) {
          return respond(400, { error: 'Проверьте реквизиты документа и вложение.' });
        }
        const bytes = file ? Buffer.from(file, 'base64') : null;
        if (bytes && (bytes.length > 5_000_000 || bytes.toString('base64') !== file)) return respond(400, { error: 'Допустимое вложение — до 5 МБ.' });
        if (documents[2]) {
          const id = Number(documents[2]);
          const result = db.prepare(`UPDATE branch_documents SET title=?, category=?, day=?, notes=?,
            filename=CASE WHEN ? <> '' THEN ? ELSE filename END, file=COALESCE(?, file)
            WHERE branch=? AND id=?`).run(title.trim(), category.trim(), day, notes.trim(), filename, filename, bytes, branch, id);
          return result.changes ? respond(200, { id }) : respond(404, { error: 'Документ не найден.' });
        }
        const result = db.prepare('INSERT INTO branch_documents (branch,title,category,day,notes,filename,file) VALUES (?,?,?,?,?,?,?)')
          .run(branch, title.trim(), category.trim(), day, notes.trim(), filename, bytes);
        return respond(201, { id: Number(result.lastInsertRowid) });
      }
      if (tariff) {
        if (!configure || !allowed.has(Number(tariff[1]))) return deny();
        const branch = db.prepare('SELECT region FROM branches WHERE id = ?').get(Number(tariff[1]));
        const { resource, starts, rate } = payload;
        if (!branch) return respond(404, { error: 'Отделение не найдено.' });
        const kopecks = Math.round(rate * 100);
        if (!db.prepare("SELECT 1 FROM resources WHERE id = ? AND id <> 'gas'").get(typeof resource === 'string' ? resource : '') ||
            !validDay(starts) || typeof rate !== 'number' || !Number.isSafeInteger(kopecks) || rate < 0 ||
            Math.abs(rate * 100 - kopecks) > 1e-6) return respond(400, { error: 'Проверьте ресурс, дату и тариф с точностью до копеек.' });
        const existing = db.prepare('SELECT kopecks FROM tariffs WHERE resource = ? AND region = ? AND starts = ?').get(resource, branch.region, starts);
        if (existing && existing.kopecks !== kopecks) return respond(409, { error: 'На эту дату уже задан другой тариф региона.' });
        db.prepare('INSERT OR IGNORE INTO tariffs VALUES (?,?,?,?)').run(resource, branch.region, starts, kopecks);
        return respond(201, { saved: true });
      }
      if (profile) {
        if (!configure || !allowed.has(Number(profile[1]))) return deny();
        if (account.role === 'regional' && payload.region !== undefined && payload.region !== account.region) return deny();
        saveProfile(db, Number(profile[1]), payload);
        return respond(200, { saved: true });
      }
      if (pathname === '/api/readings') {
        if (!readingAccess || (Number.isSafeInteger(payload.meter) && !canReadMeter(payload.meter))) return deny();
        const worker = payload.worker === true ? getWorker(db, account) : null;
        if (payload.worker === true && !worker) return respond(403, { error: 'Сначала настройте кабинет работника.' });
        saveReading(db, payload, worker);
      } else {
        if (!configure || (account.role === 'regional' && payload.region !== account.region)) return deny();
        const fields = ['name', 'region', 'type', 'address', 'hours', 'contact'];
        if (fields.some(field => typeof payload[field] !== 'string' || !payload[field].trim()) ||
            !Number.isFinite(payload.area) || payload.area <= 0 ||
            !Number.isSafeInteger(payload.floors) || payload.floors <= 0 || payload.floors > 24) throw new Error('Проверьте поля карточки.');
        db.exec('BEGIN IMMEDIATE');
        try {
          const region = addRegion(db, payload.region);
          const result = db.prepare('INSERT INTO branches (name,region,type,address,area,floors,hours,contact) VALUES (?,?,?,?,?,?,?,?)')
            .run(payload.name.trim(), region, payload.type.trim(), payload.address.trim(),
              payload.area, payload.floors, payload.hours.trim(), payload.contact.trim());
          db.prepare("INSERT INTO meters (branch,resource,label) SELECT ?,id,name FROM resources WHERE id <> 'gas'").run(result.lastInsertRowid);
          saveProfile(db, Number(result.lastInsertRowid), { ...payload, climate: payload.climate ?? '', power_hours: payload.power_hours ?? '',
            comfort: payload.comfort ?? '', temperature: payload.temperature ?? null, notes: payload.notes ?? '', plan: payload.plan ?? [] }, true);
          db.exec('COMMIT');
          return respond(201, { saved: true, id: Number(result.lastInsertRowid) });
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      }
      return respond(201, { saved: true });
    }
    respond(404, { error: 'Страница не найдена.' });
  } catch (error) {
    if (error.code?.startsWith('ERR_SQLITE') || req.method !== 'POST') {
      console.error(error);
      return respond(500, { error: 'Ошибка сервера.' });
    }
    respond(400, { error: error.message });
  }
});
server.listen(Number(process.env.ENERGY_PORT || 3010), host, () => {
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  console.log('Energy Ops: ' + url);
  startReminders(db, sendReminder);
  if (process.platform === 'win32' && process.argv.includes('--open')) {
    const browser = spawn('explorer.exe', [url], { stdio: 'ignore', windowsHide: true });
    browser.on('error', () => console.log('Open this address in your browser: ' + url));
  }
});
