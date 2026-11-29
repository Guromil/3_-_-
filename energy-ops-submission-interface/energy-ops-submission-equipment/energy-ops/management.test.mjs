import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { workbook } from './exchange.mjs';
import { receiptFields } from './ocr.mjs';
import { benchmark, initAnalytics, saveBenchmark, saveMonth } from './analytics.mjs';
import { consumption, openStore, saveReading } from './store.mjs';
import { initReconciliation, reconcileBill, reconciliationHistory } from './reconciliation.mjs';

async function startServer(t, args = ['--demo']) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url)), ...args], {
    env: { ...process.env, ENERGY_HOST: '127.0.0.1', ENERGY_PORT: '0', ENERGY_DB: ':memory:', ENERGY_SESSION_SECURE: '0', ENERGY_ADMIN_PASSWORD: '' }
  });
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  t.after(async () => {
    if (child.exitCode == null && child.signalCode == null) {
      const closed = once(child, 'exit');
      child.kill();
      await closed;
    }
  });
  return Promise.race([
    new Promise(resolve => child.stdout.on('data', chunk => {
      const match = String(chunk).match(/http:\/\/127\.0\.0\.1:\d+\//);
      if (match) resolve(match[0].slice(0, -1));
    })),
    once(child, 'exit').then(() => { throw new Error('Не запустился тестовый сервис: ' + errors); })
  ]);
}

test('authorized demo: benchmarking, transactional import, work and branch permissions', { timeout: 30_000 }, async t => {
  const base = await startServer(t);
  const json = async (route, options) => {
    const response = await fetch(base + route, options);
    return { status: response.status, data: await response.json(), cookie: response.headers.get('set-cookie') };
  };
  const post = (value, cookie = '') => ({ method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify(value) });
  const auth = async role => {
    const response = await json('/api/session', post({ login: role, password: 'Energy-demo-2026' }));
    assert.equal(response.status, 200);
    return response.cookie.split(';')[0];
  };
  assert.equal((await json('/api/network')).status, 401);
  const admin = await auth('admin');
  const network = (await json('/api/network', { headers: { Cookie: admin } })).data;
  assert.equal(network.branches.length, 10);
  assert.deepEqual(network.resources.map(row => row.id).sort(), ['electric', 'heat', 'water']);
  assert.ok(network.meters.every(row => row.resource !== 'gas'));
  assert.ok(network.intervals.every(row => row.resource_id !== 'gas'));
  const site = network.branches.find(item => item.name === 'ОПС Кедровое');
  const other = network.branches.find(item => item.name === 'ОПС Степное');
  const analyzed = (await json('/api/branches/' + site.id + '/benchmark?resource=heat&month=2026-10-01',
    { headers: { Cookie: admin } })).data;
  assert.equal(analyzed.flagged, true);
  assert.equal(analyzed.peers.length, 5);
  assert.ok(analyzed.actual > analyzed.threshold);
  assert.ok(analyzed.savings > 0);
  assert.ok(analyzed.peers.every(peer => peer.id !== other.id));
  const chargeReport = (await json('/api/branches/' + site.id + '/charge-alerts?from=2026-10-01&to=2026-11-01', { headers: { Cookie: admin } })).data;
  assert.deepEqual(chargeReport.alerts.map(row => [row.month, row.resourceName, row.deviation, row.excessCost]),
    [['2026-10-01', 'Тепло', 55.1, 8248.57]]);
  const review = async (month, cookie = admin) => (await json('/api/alerts?resource=heat&scope=region&month=' + month,
    { headers: { Cookie: cookie } })).data;
  const october = await review('2026-10-01');
  assert.equal(october.rows[0].branch, site.id);
  assert.equal(october.rows[0].rank, 1);
  assert.ok(october.rows[0].excessCost > analyzed.savings);
  assert.ok(october.regions.some(region => region.alerts === 1 && region.complete < region.branches));
  assert.equal((await review('2026-11-01')).rows.find(row => row.branch === site.id).state, 'incomplete');
  assert.equal((await json('/api/alerts?resource=heat&month=2026-11-01&previous=2026-12-01', { headers: { Cookie: admin } })).status, 400);
  const employee = await auth('employee');
  const scoped = (await json('/api/network', { headers: { Cookie: employee } })).data;
  assert.deepEqual(scoped.branches.map(branch => branch.id), [site.id]);
  assert.equal((await json('/api/branches/' + other.id + '/context', { headers: { Cookie: employee } })).status, 403);
  assert.equal((await json('/api/regions', post({ name: 'Недоступно' }, employee))).status, 403);
  const regional = await auth('regional');
  assert.ok((await json('/api/network', { headers: { Cookie: regional } })).data.branches.every(item => item.region === site.region));
  assert.ok((await review('2026-10-01', regional)).rows.every(item => item.region === site.region));
  const director = await auth('director');
  assert.equal((await json('/api/work', post({}, director))).status, 403);
  const bills = '/api/branches/' + site.id + '/reconciliations';
  const heatMeter = scoped.meters.find(item => item.resource === 'heat');
  const invoice = { meter: heatMeter.id, supplier: 'Демо · Теплосеть', reference: 'Т-1026-04',
    starts: '2026-10-01', ends: '2026-11-01', volume: 9.1, amount: 24297, tariff: 2670 };
  assert.equal((await json(bills, post({ invoice, commit: false }, director))).status, 403);
  assert.equal((await json('/api/branches/' + other.id + '/reconciliations', { headers: { Cookie: employee } })).status, 403);
  const preview = await json(bills, post({ invoice, commit: false }, employee));
  assert.equal(preview.status, 200);
  assert.equal(preview.data.status, 'mismatch');
  assert.deepEqual(preview.data.checks.find(row => row.key === 'amount'),
    { key: 'amount', billed: 24297, recorded: 23212.98, difference: 1084.02, status: 'mismatch' });
  const approve = { invoice, commit: true, fingerprint: preview.data.fingerprint };
  const savedBill = await json(bills, post(approve, employee));
  assert.equal(savedBill.status, 201);
  assert.equal((await json(bills, post(approve, employee))).data.id, savedBill.data.id);
  assert.deepEqual((await json(bills, { headers: { Cookie: director } })).data.map(row => row.id), [savedBill.data.id]);
  const operations = await auth('operations');
  const order = { branch: site.id, kind: 'maintenance', title: 'Проверить окна и отопление', due: '2026-12-02', assignee: 'Инженер',
    notes: 'Учебный сценарий', source: 'heat:2026-10-01' };
  const created = (await json('/api/work', post(order, operations))).data;
  assert.equal((await json('/api/work', post(order, admin))).data.id, created.id);
  assert.equal((await json('/api/work/' + created.id, post({ completed: true }, operations))).status, 200);
  const equipment = (await json('/api/equipment', { headers: { Cookie: employee } })).data;
  assert.ok(equipment.length && equipment.every(item => item.branch === site.id));
  const foreign = await json('/api/equipment', post({ branch: other.id, kind: 'heat_meter', name: 'Прибор другого ОПС', inventory: 'OTHER-01' }, operations));
  assert.equal(foreign.status, 201);
  assert.equal((await json('/api/equipment/' + foreign.data.id, { headers: { Cookie: employee } })).status, 403);
  assert.equal((await json('/api/equipment', post({ branch: site.id, kind: 'heat_meter', name: 'Прибор', inventory: 'READONLY' }, director))).status, 403);
  assert.equal((await json('/api/work', post({ ...order, source: null, equipment: foreign.data.id }, operations))).status, 400);
  const ownEquipment = equipment[0];
  const service = await json('/api/work', post({ ...order, title: 'Проверка прибора', source: null, equipment: ownEquipment.id }, operations));
  assert.equal(service.status, 201);
  assert.equal((await json('/api/work/' + service.data.id, post({ completed: true }, operations))).status, 200);
  assert.ok((await json('/api/equipment/' + ownEquipment.id, { headers: { Cookie: admin } })).data.events
    .some(row => row.work === service.data.id && row.action === 'completed'));
  const replacement = await json('/api/equipment/' + ownEquipment.id + '/replacement', post({ kind: 'heat_meter', name: 'Новый теплосчётчик',
    inventory: ownEquipment.inventory, date: '2026-10-15', reason: 'Замена после поверки' }, operations));
  assert.equal(replacement.status, 201);
  const retired = (await json('/api/equipment/' + ownEquipment.id, { headers: { Cookie: admin } })).data;
  assert.equal(retired.successor.id, replacement.data.id);
  assert.ok(retired.works.some(row => row.id === service.data.id));
  assert.equal((await json('/api/work/' + service.data.id, post({ completed: false }, operations))).status, 400);
  const meter = scoped.meters.find(item => item.resource === 'electric');
  const rows = [['meter', 'day', 'value'], [meter.id, '2026-12-01', meter.latest + 100]];
  const excel = await workbook(rows, 'xlsx');
  const send = (buffer, filename, commit) => json('/api/import?' + new URLSearchParams({ filename, commit }),
    { method: 'POST', body: buffer, headers: { Cookie: employee } });
  assert.equal((await send(excel, 'readings.xlsx', '0')).data.results[0].status, 'new');
  const invalid = await workbook([...rows, [999999, '2026-12-01', 300]], 'csv');
  assert.equal((await send(invalid, 'readings.csv', '1')).data.saved, false);
  assert.equal((await send(excel, 'readings.xlsx', '0')).data.results[0].status, 'new');
  assert.equal((await send(excel, 'readings.xlsx', '1')).data.saved, true);
  assert.equal((await send(excel, 'readings.xlsx', '0')).data.results[0].status, 'duplicate');
  const demoFile = await fetch(base + '/api/demo/next-month.csv', { headers: { Cookie: admin } });
  assert.equal(demoFile.status, 200);
  const afterImport = await json('/api/import?filename=demo-november-2026.csv&commit=1',
    { method: 'POST', body: Buffer.from(await demoFile.arrayBuffer()), headers: { Cookie: admin } });
  assert.equal(afterImport.data.saved, true);
  const november = (await review('2026-11-01')).rows.find(row => row.branch === site.id);
  assert.equal(november.rankBefore, 1);
  assert.equal(november.rank, 2);
  assert.equal(november.flagged, false);
});

test('registration scopes accounts, stores personal preferences and revokes sessions after password change', { timeout: 30_000 }, async t => {
  const base = await startServer(t);
  const request = async (path, { method = 'GET', body, cookie, origin } = {}) => {
    const headers = { ...(cookie ? { Cookie: cookie } : {}), ...(origin ? { Origin: origin } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) };
    const response = await fetch(base + path, { method, headers, body: body && JSON.stringify(body) });
    return { status: response.status, cookie: response.headers.get('Set-Cookie')?.split(';')[0], data: await response.json() };
  };
  const open = await request('/api/session');
  assert.equal(open.data.account, null);
  assert.equal(open.data.requireAuth, true);
  assert.equal(open.data.registration, 'demo');
  const password = 'Demo-test-Password-2026';
  const signup = await request('/api/register', { method: 'POST', body: { name: 'Учётная запись', login: 'profile-test', password } });
  assert.equal(signup.status, 201);
  const cookie = signup.cookie;
  assert.match(cookie, /^energy_demo_session=/);
  assert.equal((await request('/api/session', { cookie })).data.account.role, 'employee');
  assert.equal((await request('/api/network', { cookie })).data.branches.length, 1);
  const profile = { fullName: 'Тестовый Пользователь', nickname: 'Профиль', position: 'Инженер', birthday: '1990-01-02',
    email: 'profile@example.test', social: ['https://example.test/profile'] };
  assert.equal((await request('/api/me', { cookie, method: 'POST', body: profile })).data.fullName, profile.fullName);
  const preferences = { font: 'serif', size: 'large', theme: 'light', work: false, anomalies: true, emailWork: false };
  assert.deepEqual((await request('/api/preferences', { cookie, method: 'POST', body: preferences })).data, preferences);
  const recollected = (await request('/api/me', { cookie })).data;
  assert.deepEqual(recollected.profile, { ...profile, photo: '' });
  assert.deepEqual(recollected.preferences, preferences);
  const second = await request('/api/session', { method: 'POST', body: { login: 'profile-test', password } });
  const nextPassword = 'Demo-test-Updated-2026';
  assert.equal((await request('/api/password', { method: 'POST', cookie, body: { current: password, password: nextPassword } })).status, 200);
  assert.equal((await request('/api/me', { cookie: second.cookie })).status, 401);
  assert.equal((await request('/api/session', { method: 'POST', body: { login: 'profile-test', password } })).status, 401);
  assert.equal((await request('/api/session', { method: 'POST', body: { login: 'profile-test', password: nextPassword } })).status, 200);
});

test('first working account can be set up locally once', { timeout: 30_000 }, async t => {
  const base = await startServer(t, []);
  const profile = { login: 'owner-test', name: 'Локальный администратор', password: 'Test-local-owner-2026' };
  const register = origin => fetch(base + '/api/register', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(profile) });
  assert.equal((await (await fetch(base + '/api/session')).json()).registration, 'setup');
  assert.equal((await register('https://outside.example')).status, 403);
  const initial = await register(base);
  assert.equal(initial.status, 201);
  const cookie = initial.headers.get('Set-Cookie').split(';')[0];
  const session = await (await fetch(base + '/api/session', { headers: { Cookie: cookie } })).json();
  assert.equal(session.registration, null);
  assert.equal(session.account.role, 'admin');
  assert.equal((await register(base)).status, 403);
});

test('heat estimate uses weather-weighted overlap and requires complete measured endpoints for rating', () => {
  const db = openStore(':memory:');
  try {
    initAnalytics(db);
    db.exec(`INSERT INTO branches VALUES (1,'ОПС 1','Регион','Городское','Адрес',100,1,'Дневной','Сотрудник','');
      INSERT INTO meters VALUES (1,1,'heat','Тепло');`);
    saveBenchmark(db, 1, { climate: 'Холодный', heat_source: 'Центральное', building: 'Кирпич', equipment: 'Типовое', weekly_hours: 40 });
    saveMonth(db, 1, { month: '2026-09-01', hdd: 30, visitors: 100 });
    saveMonth(db, 1, { month: '2026-10-01', hdd: 310, visitors: 100 });
    saveReading(db, { meter: 1, day: '2026-09-28', value: 50 });
    saveReading(db, { meter: 1, day: '2026-11-02', value: 373 });
    const evaluate = () => benchmark(db, {
      branches: db.prepare('SELECT * FROM branches').all(), meters: db.prepare('SELECT * FROM meters').all(),
      resources: db.prepare('SELECT * FROM resources').all(), intervals: consumption(db)
    }, 1, 'heat', '2026-10-01');
    assert.equal(evaluate().measurement, 'missing');
    saveMonth(db, 1, { month: '2026-11-01', hdd: 300, visitors: 100 });
    const estimated = evaluate();
    assert.equal(estimated.measurement, 'estimated');
    assert.equal(estimated.estimate, 310);
    assert.equal(estimated.measured, null);
    assert.equal(estimated.rank, undefined);
    saveReading(db, { meter: 1, day: '2026-10-01', value: 53 });
    saveReading(db, { meter: 1, day: '2026-11-01', value: 363 });
    assert.equal(evaluate().measured, 310);
    assert.equal(evaluate().estimate, null);
    assert.deepEqual(evaluate().gaps, []);
  } finally {
    db.close();
  }
});

test('receipt recognition requires an unambiguous current reading', () => {
  assert.equal(receiptFields('Лицевой счет: 921\nТекущие показания: 1 234,50').value, 1234.5);
  assert.equal(receiptFields('Текущие показания: 88\nТекущие показания: 95').value, null);
  assert.equal(receiptFields('Итого к оплате 15700').fields.amount, null);
  assert.deepEqual(receiptFields('Начальное показание: 8 400,50\nКонечное показание: 8 410,50\nРасход: 10 Гкал\nТариф: 2670 ₽\nНачислено за период: 26 700,00 ₽\nИтого к оплате: 30 000').fields,
    { current: 8410.5, previous: 8400.5, volume: 10, amount: 26700, tariff: 2670 });
});

test('reconciliation needs a confirmed snapshot and uses each applicable tariff', () => {
  const db = openStore(':memory:');
  try {
    initReconciliation(db);
    db.exec(`INSERT INTO branches VALUES (1,'ОПС 1','Регион','Городское','Адрес',100,1,'Дневной','Сотрудник','');
      INSERT INTO meters VALUES (1,1,'heat','Тепло');
      INSERT INTO tariffs VALUES ('heat','Регион','2026-10-01',110),('heat','Регион','2026-10-15',220);`);
    saveReading(db, { meter: 1, day: '2026-10-01', value: 100 });
    saveReading(db, { meter: 1, day: '2026-11-01', value: 125 });
    const invoice = { meter: 1, supplier: 'Теплосеть', reference: 'Октябрь', starts: '2026-10-01', ends: '2026-11-01',
      previous: 100, current: 125, amount: 44.01 };
    const pending = reconcileBill(db, 1, invoice, { commit: false });
    assert.equal(pending.status, 'pending');
    assert.equal(pending.checks.find(check => check.key === 'amount').recorded, null);
    saveReading(db, { meter: 1, day: '2026-10-15', value: 110 });
    assert.equal(reconcileBill(db, 1, invoice, { commit: true, fingerprint: pending.fingerprint, reviewer: 'Тест' }), null);
    assert.deepEqual(reconciliationHistory(db, 1), []);
    const draft = reconcileBill(db, 1, invoice, { commit: false });
    assert.equal(draft.status, 'match');
    assert.equal(draft.checks.find(check => check.key === 'amount').recorded, 44);
    const saved = reconcileBill(db, 1, invoice, { commit: true, fingerprint: draft.fingerprint, reviewer: 'Тест' });
    assert.equal(reconciliationHistory(db, 1)[0].id, saved.id);
    assert.equal(reconcileBill(db, 1, { ...invoice, amount: 44.02 }, { commit: false }).status, 'mismatch');
    assert.equal(reconcileBill(db, 1, { ...invoice, ends: '2026-11-02', amount: 44 }, { commit: false }).status, 'pending');
  } finally {
    db.close();
  }
});
