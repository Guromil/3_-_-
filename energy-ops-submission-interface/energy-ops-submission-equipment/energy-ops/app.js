import { readPlan } from './plans.mjs';
import { createPlanEditor, drawPlan, readFloorImage } from './plan-editor.mjs';
import { createConsumptionSort, createComparison, createPrintView, formatDay, showFacts, setupTariff } from './workspace.mjs';
import { setupManagement } from './management.mjs';
import { setupBilling } from './billing-ui.mjs';
import { setupAccount } from './account-ui.mjs';
import { setupEquipment } from './equipment-ui.mjs';

const byId = id => document.getElementById(id);
const filters = ['region', 'type'].map(byId);
const networkFilter = byId('network-filters');
const number = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 6 });
const money = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB' });
let network = { branches: [], regions: [], resources: [], meters: [], intervals: [], readings: [] };
let session = { account: null, requireAuth: false, roles: {} };
let workerProfile = null;
let workerEntry = false;
const branchFields = byId('branch-form').elements;
const selectedBranch = () => network.branches.find(branch => String(branch.id) === byId('detail-branch').value);
const canEdit = () => ['admin', 'regional', 'operations'].includes(session.account?.role);
const newPlan = createPlanEditor(byId('new-plan'), {
  canvas: byId('new-plan-canvas'),
  floorCount: () => Number(branchFields.floors.value),
  onFloorCount: count => { branchFields.floors.value = count; },
  setSize: (floors, area) => { branchFields.floors.value = floors; branchFields.area.value = area; }
});
const profilePlan = createPlanEditor(byId('profile-plan'), {
  canvas: byId('profile-plan-canvas'), floorCount: () => selectedBranch()?.floors
});
branchFields.floors.addEventListener('change', newPlan.resize);

function fill(select, entries) {
  const selected = select.value;
  select.replaceChildren(...entries.map(([value, label]) => new Option(label, value)));
  if (entries.some(([value]) => String(value) === selected)) select.value = selected;
}

function element(tag, text) {
  const result = document.createElement(tag);
  result.textContent = text;
  return result;
}

function renderNetwork() {
  const { branch, region, resource, from, to } = Object.fromEntries(new FormData(networkFilter));
  const invalid = from && to && from > to;
  const regions = new Map(network.branches.map(site => [site.id, site.region]));
  const measured = new Set(network.intervals.map(row => row.branch));
  const placeholders = network.branches.filter(site => !measured.has(site.id))
    .map(site => ({ branch: site.id, name: site.name, resource: '', day: '' }));
  const relevant = invalid ? [] : [...network.intervals, ...placeholders].filter(row =>
    (!branch || String(row.branch) === branch) && (!region || regions.get(row.branch) === region) &&
    (!resource || row.resource_id === resource) && (!from || row.day >= from) && (!to || row.day && row.day <= to));
  const rows = sortConsumption(relevant).map(interval => {
    const row = document.createElement('tr');
    const link = element('a', interval.name);
    link.href = '#branch-view/' + interval.branch;
    const branchCell = document.createElement('td');
    branchCell.append(link);
    const cost = element('td', interval.day ? (interval.cost === null ? 'Нет тарифа на весь интервал' : money.format(interval.cost)) : '—');
    cost.className = 'numeric';
    const usage = element('td', interval.day ? number.format(interval.used) + ' ' + interval.unit : '—');
    usage.className = 'numeric';
    const period = element('td', interval.day ? formatDay(interval.starts) + ' — ' + formatDay(interval.day) : 'Нет расчётных данных');
    row.append(branchCell, element('td', interval.resource || '—'), usage, period, cost);
    return row;
  });
  const filtered = Boolean(branch || region || resource || from || to);
  byId('network-filter-status').textContent = invalid ? 'Начальная дата должна быть не позже конечной.' : 'Строк в таблице · ' + number.format(relevant.length);
  if (rows.length) byId('intervals').replaceChildren(...rows);
  else statsRows(byId('intervals'), [], 5, filtered ? 'По выбранным фильтрам данных нет.' : 'Потребление появится после внесения показаний.');
}

function render() {
  for (const [field, list, defaults] of [
    ['hours', 'branch-hours', ['Пн–пт 09:00–18:00', 'Пн–сб 09:00–19:00', 'Ежедневно 08:00–20:00', 'Круглосуточно']],
    ['contact', 'branch-contacts', ['Начальник отделения', 'Администратор смены', 'Инженер эксплуатации']],
    ['climate', 'branch-climates', ['Умеренный климат', 'Холодная зима', 'Жаркое сухое лето', 'Влажный климат']],
    ['power_hours', 'branch-power-hours', ['Освещение по графику работы', 'Освещение по графику, сервер круглосуточно', 'Оборудование круглосуточно']]
  ]) {
    const suggestions = new Set([...defaults, ...network.branches.map(branch => branch[field]).filter(Boolean)]);
    byId(list).replaceChildren(...[...suggestions].map(value => new Option(value, value)));
  }
  for (const [field, title] of [['region', 'Все регионы'], ['type', 'Все типы']]) {
    const values = [...new Set([...network.branches.map(branch => branch[field]), ...(field === 'region' ? network.regions : [])])]
      .sort((a, b) => a.localeCompare(b, 'ru'));
    fill(byId(field), [['', title], ...values.map(value => [value, value])]);
  }
  fill(branchFields.region, [['', 'Выберите регион'], ...network.regions.map(name => [name, name])]);
  fill(networkFilter.elements.branch, [['', 'Все отделения'], ...network.branches.map(site => [site.id, site.name])]);
  fill(networkFilter.elements.region, [['', 'Все регионы'], ...network.regions.map(name => [name, name])]);
  fill(networkFilter.elements.resource, [['', 'Все ресурсы'], ...network.resources.map(resource => [resource.id, resource.name])]);
  const registry = network.branches.filter(branch => ['region', 'type'].every(field =>
    !byId(field).value || byId(field).value === branch[field]));
  const branchesById = new Map(network.branches.map(branch => [branch.id, branch]));
  renderNetwork();
  byId('network-empty').hidden = network.branches.length > 0;
  byId('registry').replaceChildren(...registry.map(branch => {
    const card = document.createElement('article');
    const link = element('a', 'Открыть карточку');
    link.href = '#branch-view/' + branch.id;
    card.append(element('h3', branch.name), element('p', branch.region + ' · ' + branch.type),
      element('p', branch.address), element('p', branch.area + ' м² · этажей ' + branch.floors),
      element('p', branch.hours + ' · ' + branch.contact), link);
    return card;
  }));
  if (!registry.length) byId('registry').append(element('p', 'В реестре нет отделений по выбранным фильтрам.'));
  setMeterOptions(workerEntry ? workerProfile?.branch : null, branchesById);
  byId('new-reading').disabled = !network.meters.length || session.account?.role === 'director';
  renderComparison();
}

function metric(label, value) {
  const card = document.createElement('article');
  card.append(element('span', label), element('strong', value));
  return card;
}

function statsRows(target, rows, columns, empty = 'За выбранный период данных нет.') {
  if (!rows.length) {
    const cell = element('td', empty);
    cell.colSpan = columns;
    const row = document.createElement('tr');
    row.append(cell);
    rows = [row];
  } else {
    rows = rows.map(values => {
      const row = document.createElement('tr');
      row.append(...values.map(value => element('td', value)));
      return row;
    });
  }
  target.replaceChildren(...rows);
}

function renderStats() {
  const branch = selectedBranch();
  if (!branch) return;
  const filter = byId('stats-resource');
  fill(filter, [['', 'Все ресурсы'], ...network.resources.map(resource => [resource.id, resource.name])]);
  const resources = network.resources.filter(resource => !filter.value || resource.id === filter.value);
  const from = byId('stats-from').value;
  const to = byId('stats-to').value;
  const inPeriod = day => (!from || day >= from) && (!to || day <= to);
  const intervals = network.intervals.filter(row => row.branch === branch.id && (!from || row.starts >= from) &&
    (!to || row.day <= to) && (!filter.value || row.resource_id === filter.value));
  byId('detail-stats').replaceChildren(...resources.map(resource => {
    const rows = intervals.filter(row => row.resource_id === resource.id);
    const used = rows.reduce((sum, row) => sum + row.used, 0);
    const priced = rows.filter(row => row.cost !== null);
    const card = metric(resource.name, rows.length ? number.format(used) + ' ' + resource.unit : 'Нет данных');
    if (rows.length) card.append(element('p', number.format(used / branch.area) + ' ' + resource.unit + '/м²'),
      element('p', priced.length ? money.format(priced.reduce((sum, row) => sum + row.cost, 0)) + (priced.length < rows.length ? ' по учтённым тарифам' : '') : 'Тариф отсутствует'),
      element('p', 'Интервалов: ' + rows.length + ' · без тарифа: ' + (rows.length - priced.length)));
    return card;
  }));
  const empty = from && to && from > to ? 'Дата начала позже даты окончания.' : undefined;
  statsRows(byId('detail-intervals'), intervals.map(row => [
    row.resource, row.starts, row.day, number.format(row.previous), number.format(row.value),
    number.format(row.used) + ' ' + row.unit, number.format(row.per_area) + ' ' + row.unit + '/м²',
    row.rate === null ? '—' : money.format(row.rate / 100) + '/' + row.unit,
    row.cost === null ? '—' : money.format(row.cost)
  ]), 9, empty);
  const meters = new Map(network.meters.filter(meter => meter.branch === branch.id && (!filter.value || meter.resource === filter.value))
    .map(meter => [meter.id, meter]));
  const units = new Map(resources.map(resource => [resource.id, resource.unit]));
  const readings = network.readings.filter(reading => meters.has(reading.meter) && inPeriod(reading.day));
  statsRows(byId('detail-readings'), readings.map(reading => {
    const meter = meters.get(reading.meter);
    return [reading.day, meter.label, number.format(reading.value) + ' ' + units.get(meter.resource)];
  }), 3, empty);
}

for (const id of ['stats-resource', 'stats-from', 'stats-to']) byId(id).addEventListener('change', renderStats);

function displayPlan(branch, target) {
  drawPlan(readPlan(branch), target);
  if (target.childElementCount) return;
  if (branch.layout && !branch.layout.startsWith('[')) {
    const list = document.createElement('ul');
    list.append(...branch.layout.split('\n').map(line => element('li', line)));
    target.append(list);
  } else {
    target.append(element('p', 'Планировка ещё не внесена.'));
  }
}

function selectBranch(id) {
  const select = byId('detail-branch');
  fill(select, network.branches.map(branch => [branch.id, branch.name]));
  if (id && network.branches.some(branch => String(branch.id) === id)) select.value = id;
  return selectedBranch();
}

function renderDetail(id, params = new URLSearchParams()) {
  const branch = selectBranch(id);
  byId('branch-detail').hidden = !branch;
  byId('no-branch').hidden = Boolean(branch);
  if (!branch) return;
  byId('detail-name').textContent = branch.name;
  const photo = byId('branch-photo');
  photo.hidden = !branch.photo;
  if (branch.photo) photo.src = branch.photo;
  else photo.removeAttribute('src');
  showFacts(byId('detail-info'), branch);
  displayPlan(branch, byId('detail-plan'));
  byId('branch-documents').href = '#documents-view/' + branch.id;
  byId('branch-analytics').href = '#analytics-view/' + branch.id;
  byId('branch-billing').href = '#reconciliation-view/' + branch.id;
  byId('branch-equipment').href = '#equipment-view?branch=' + branch.id;
  byId('edit-branch').hidden = !canEdit();
  byId('tariff-tools').hidden = !canEdit();
  fill(byId('stats-resource'), [['', 'Все ресурсы'], ...network.resources.map(resource => [resource.id, resource.name])]);
  byId('stats-resource').value = network.resources.some(item => item.id === params.get('resource')) ? params.get('resource') : '';
  byId('stats-from').value = params.get('from') || '';
  byId('stats-to').value = params.get('to') || '';
  byId('branch-stats').open = params.has('resource');
  renderStats();
  loadTariffForm();
}

function renderEditor(id) {
  const branch = selectBranch(id);
  const form = byId('profile-form');
  form.hidden = !branch;
  if (!branch) return;
  byId('editor-title').textContent = 'Редактирование · ' + branch.name;
  byId('editor-back').href = '#branch-view/' + branch.id;
  fill(form.elements.region, [...new Set([...network.regions, branch.region])].map(name => [name, name]));
  for (const field of ['name', 'region', 'type', 'address', 'area', 'contact', 'climate', 'hours', 'power_hours', 'comfort', 'temperature', 'notes']) {
    form.elements[field].value = branch[field] ?? '';
  }
  form.elements.photo.value = '';
  form.elements.remove_photo.checked = false;
  for (const message of form.querySelectorAll('[role]')) message.textContent = '';
  profilePlan.load(readPlan(branch));
}

const navigation = byId('navigation');
const menuButton = byId('menu-toggle');
function setMenu(open, restoreFocus = false) {
  navigation.hidden = !open;
  byId('drawer-backdrop').hidden = !open;
  menuButton.setAttribute('aria-expanded', String(open));
  document.body.classList.toggle('drawer-open', open);
  document.querySelector('main').inert = open;
  byId('top-navigation').inert = open;
  if (open) byId('worker-link').focus();
  else if (restoreFocus) menuButton.focus();
}
function showView() {
  const [path, search] = location.hash.slice(1).split('?');
  const [route, id] = path.split('/');
  const views = [...document.querySelectorAll('[data-view]')];
  const permittedRoute = (!canEdit() && ['new-branch-view', 'edit-branch-view'].includes(route)) ||
    (route === 'settings-view' && session.account?.role !== 'admin') ? 'welcome-view'
    : route === 'worker-view' && session.account?.role === 'director' ? 'account-view' : route;
  const active = !session.account ? byId('sign-in-view')
    : views.find(view => view.id === permittedRoute && permittedRoute !== 'sign-in-view') ?? byId('welcome-view');
  for (const view of views) view.hidden = view !== active;
  document.body.classList.toggle('print-document', active.id === 'documents-view');
  const tab = ['branch-view', 'edit-branch-view', 'new-branch-view'].includes(active.id) ? 'registry-view'
    : active.id === 'network-review-view' ? 'analytics-view' : active.id === 'reconciliation-view' ? 'documents-view'
      : active.id === 'exchange-view' ? 'overview' : active.id === 'worker-view' ? 'account-view'
        : active.id === 'equipment-view' ? 'operations-view' : active.id;
  for (const link of document.querySelectorAll('#navigation a, #top-navigation a')) {
    if (link.hash === '#' + tab) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  setMenu(false);
  if (active.id === 'worker-view') {
    renderWorker().catch(error => { byId('worker-message').textContent = error.message; });
  }
  if (active.id === 'welcome-view') accountUI.welcome();
  if (active.id === 'account-view') accountUI.showProfile();
  if (active.id === 'preferences-view') accountUI.showSettings();
  if (active.id === 'equipment-view') inventory.show(id, new URLSearchParams(search), () => !active.hidden);
  if (active.id === 'branch-view') renderDetail(id, new URLSearchParams(search));
  if (active.id === 'edit-branch-view') renderEditor(id);
  if (active.id === 'documents-view') renderPrint(id);
  if (active.id === 'compare-view') renderComparison();
  if (active.id === 'reconciliation-view') billing.show(id);
  if (session.account) management.navigate(active.id, active.id === 'branch-view' ? byId('detail-branch').value : id,
    () => !active.hidden, new URLSearchParams(search)).catch(error => { byId('error').textContent = error.message; });
  window.scrollTo(0, 0);
}
window.addEventListener('hashchange', showView);
setMenu(false);
menuButton.addEventListener('click', () => setMenu(navigation.hidden));
byId('drawer-close').addEventListener('click', () => setMenu(false, true));
byId('drawer-backdrop').addEventListener('click', () => setMenu(false, true));
navigation.addEventListener('click', event => { if (event.target.closest('a')) setMenu(false, true); });
document.addEventListener('keydown', event => {
  if (navigation.hidden) return;
  if (event.key === 'Escape') { event.preventDefault(); setMenu(false, true); }
  if (event.key !== 'Tab') return;
  const items = [...navigation.querySelectorAll('a, button')].filter(item => !item.hidden);
  if (event.shiftKey ? document.activeElement === items[0] : document.activeElement === items.at(-1)) {
    event.preventDefault();
    (event.shiftKey ? items.at(-1) : items[0]).focus();
  }
});
byId('edit-branch').addEventListener('click', () => {
  location.hash = 'edit-branch-view/' + selectedBranch().id;
});
byId('detail-branch').addEventListener('change', event => {
  location.hash = 'branch-view/' + event.target.value;
});

async function request(url, options) {
  const response = await fetch(url, options);
  const data = await response.json();
  if (response.status === 401 && session.account && url !== '/api/session') {
    session.account = null;
    history.replaceState(null, '', '#sign-in-view');
    displaySession();
    showView();
    byId('auth-message').textContent = 'Сессия закончилась. Войдите снова.';
  }
  if (!response.ok) throw new Error(data.error);
  return data;
}

async function refresh() {
  network = await request('/api/network');
  byId('database-label').textContent = network.demo ? 'Демонстрационная база' : 'Рабочая база';
  render();
}

function displaySession() {
  const signedIn = Boolean(session.account);
  if (!signedIn) { billing.clear(); accountUI.clear(); }
  byId('demo-login-hint').hidden = !session.demo;
  byId('demo-login').hidden = !session.demo;
  byId('menu-toggle').hidden = !signedIn;
  byId('top-navigation').hidden = !signedIn;
  byId('sign-out').hidden = !signedIn;
  byId('settings-link').hidden = session.account?.role !== 'admin';
  byId('welcome-dictionaries').hidden = session.account?.role !== 'admin';
  document.querySelector('#registry-view a[href="#new-branch-view"]').hidden = !canEdit();
  for (const control of document.querySelectorAll('[data-add-region]')) control.hidden = session.account?.role !== 'admin';
  if (!signedIn) byId('database-label').textContent = session.demo ? 'Демонстрационная база' : 'Рабочая база';
  displayAuthForm(!signedIn && session.registration === 'setup');
}

async function loadSession() {
  session = await request('/api/session');
  displaySession();
  if (session.account) await Promise.all([refresh(), accountUI.load()]);
  showView();
}

function setMeterOptions(branchId, branchesById = new Map(network.branches.map(branch => [branch.id, branch]))) {
  fill(byId('reading-form').elements.meter, network.meters.filter(meter => !branchId || meter.branch === branchId)
    .map(meter => [meter.id, branchesById.get(meter.branch).name + ' · ' + meter.label]));
  updatePrevious();
}

const workerForm = byId('worker-form');
async function renderWorker(message = '') {
  const { profile, readings } = await request('/api/worker');
  workerProfile = profile;
  const { branch, name, position } = workerForm.elements;
  fill(branch, [['', 'Выберите отделение'], ...network.branches.map(item => [item.id, item.name])]);
  branch.value = profile?.branch ?? '';
  name.value = profile?.name ?? '';
  position.value = profile?.position ?? '';
  const station = network.branches.find(item => item.id === profile?.branch);
  byId('worker-tools').hidden = !station;
  byId('worker-journal').hidden = !profile;
  workerForm.querySelector('button').disabled = !network.branches.length;
  byId('worker-message').textContent = message ||
    (network.branches.length ? '' : 'Добавьте отделение в реестре, чтобы привязать профиль работника.');
  if (station) {
    const facts = [['Отделение', station.name], ['Адрес', station.address], ['Рабочие часы', station.hours]];
    byId('worker-facts').replaceChildren(...facts.flatMap(([label, value]) => [element('dt', label), element('dd', value)]));
    byId('worker-branch-link').href = '#branch-view/' + station.id;
  }
  statsRows(byId('worker-readings'), readings.map(row => [formatDay(row.day), row.branch, row.label,
    number.format(row.value) + ' ' + row.unit]), 4, 'В кабинете пока нет внесённых показаний.');
}
workerForm.addEventListener('submit', async event => {
  event.preventDefault();
  const submit = event.submitter;
  submit.disabled = true;
  try {
    const data = Object.fromEntries(new FormData(workerForm));
    data.branch = Number(data.branch);
    await request('/api/worker', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    await renderWorker('Профиль сохранён.');
  } catch (error) {
    byId('worker-message').textContent = error.message;
  } finally {
    submit.disabled = !network.branches.length;
  }
});

const regionDialog = byId('region-dialog');
const regionForm = byId('region-form');
const regionError = regionForm.querySelector('[role=alert]');
let regionTarget;
for (const button of document.querySelectorAll('[data-add-region]')) button.addEventListener('click', () => {
  regionTarget = button.form.elements.region;
  regionForm.reset();
  regionError.textContent = '';
  regionDialog.showModal();
});
regionForm.querySelector('[data-close]').addEventListener('click', () => regionDialog.close());
regionForm.addEventListener('submit', async event => {
  event.preventDefault();
  const submit = event.submitter;
  submit.disabled = true;
  regionError.textContent = '';
  try {
    const result = await request('/api/regions', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: regionForm.elements.name.value }) });
    await refresh();
    if (![...regionTarget.options].some(option => option.value === result.name)) regionTarget.add(new Option(result.name, result.name));
    regionTarget.value = result.name;
    regionDialog.close();
  } catch (error) {
    regionError.textContent = error.message;
  } finally {
    submit.disabled = false;
  }
});

function updatePrevious() {
  const id = Number(byId('reading-form').elements.meter.value);
  const latest = network.meters.find(meter => meter.id === id)?.latest;
  byId('previous').textContent = latest == null ? 'Первое показание' : 'Последнее показание — ' + number.format(latest);
}

for (const filter of filters) filter.addEventListener('change', render);
byId('reading-form').elements.meter.addEventListener('change', updatePrevious);

const photoInputs = [byId('reading-camera'), byId('reading-photo')];
const preview = byId('reading-preview');
const recognize = byId('recognize-reading');
const receipt = byId('recognize-receipt');
const photoStatus = byId('photo-status');
let previewUrl;
let photoRequest;

function resetPhoto() {
  photoRequest?.abort();
  photoRequest = undefined;
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = undefined;
  preview.removeAttribute('src');
  preview.hidden = true;
  recognize.disabled = true;
  receipt.disabled = true;
  byId('receipt-text').hidden = true;
  byId('receipt-output').textContent = '';
  photoStatus.textContent = '';
  for (const input of photoInputs) input.value = '';
}

for (const input of photoInputs) {
  input.addEventListener('change', () => {
    const file = input.files[0];
    resetPhoto();
    if (!file) return;
    if (file.size > 20_000_000) {
      photoStatus.textContent = 'Выберите фото размером до 20 МБ.';
      return;
    }
    previewUrl = URL.createObjectURL(file);
    preview.src = previewUrl;
    preview.hidden = false;
  });
}

preview.addEventListener('load', () => { recognize.disabled = receipt.disabled = !previewUrl; });
preview.addEventListener('error', () => {
  if (previewUrl) photoStatus.textContent = 'Браузер не смог открыть фото. Попробуйте JPEG или PNG.';
});
byId('reading-dialog').addEventListener('close', resetPhoto);

async function prepareReadingImage(source) {
  const scale = Math.min(1, 1600 / Math.max(source.naturalWidth, source.naturalHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(source.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(source.naturalHeight * scale));
  const context = canvas.getContext('2d', { alpha: false });
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  const image = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.88));
  if (!image) throw new Error('Не удалось подготовить снимок.');
  return image;
}

async function runOcr(isReceipt) {
  const controller = new AbortController();
  photoRequest = controller;
  const value = byId('reading-form').elements.value;
  const valueBefore = value.value;
  recognize.disabled = receipt.disabled = true;
  byId('receipt-text').hidden = true;
  photoStatus.textContent = 'Распознаём цифры…';
  try {
    const image = await prepareReadingImage(preview);
    const data = await request(isReceipt ? '/api/readings/receipt' : '/api/readings/recognize', {
      method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: image, signal: controller.signal
    });
    if (photoRequest !== controller) return;
    if (isReceipt) {
      byId('receipt-output').textContent = data.text ?? '';
      byId('receipt-text').hidden = !data.text;
      byId('receipt-text').open = data.value == null;
    }
    if (data.value == null) {
      photoStatus.textContent = 'Сверьте распознанный текст с квитанцией и введите показание вручную.';
    } else if (value.value === valueBefore) {
      value.value = data.value;
      photoStatus.textContent = 'Число подставлено. Сверьте его с фото, при необходимости исправьте и нажмите «Сохранить».';
    } else {
      photoStatus.textContent = 'Распознано: ' + number.format(data.value) + '. Сверьте число с фото и проверьте введённое вами значение.';
    }
  } catch (error) {
    if (photoRequest === controller) photoStatus.textContent = error.message;
  } finally {
    if (photoRequest === controller) {
      photoRequest = undefined;
      recognize.disabled = receipt.disabled = false;
    }
  }
}
recognize.addEventListener('click', () => runOcr(false));
receipt.addEventListener('click', () => runOcr(true));

const readingDialog = byId('reading-dialog');
function openReading(fromWorker) {
  workerEntry = fromWorker;
  setMeterOptions(fromWorker ? workerProfile?.branch : null);
  readingDialog.querySelector('[role=alert]').textContent = '';
  readingDialog.showModal();
}
byId('new-reading').addEventListener('click', () => openReading(false));
byId('worker-reading').addEventListener('click', () => openReading(true));
readingDialog.querySelector('[data-close]').addEventListener('click', () => readingDialog.close());

for (const [name, numeric] of [['reading', ['meter', 'value']], ['branch', ['area', 'floors', 'temperature']], ['profile', ['temperature', 'area']]]) {
  const form = byId(name + '-form');
  const error = form.querySelector('[role=alert]');
  form.addEventListener('invalid', event => {
    const details = event.target.closest('details');
    if (details) details.open = true;
  }, true);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    error.textContent = '';
    const submit = event.submitter;
    submit.disabled = true;
    try {
      const payload = Object.fromEntries(new FormData(form));
      for (const field of numeric) payload[field] = payload[field] === '' ? null : Number(payload[field]);
      const branchId = byId('detail-branch').value;
      if (name === 'reading' && workerEntry) payload.worker = true;
      if (name === 'branch') payload.plan = newPlan.value();
      if (name === 'profile') {
        const branch = selectedBranch();
        const file = form.elements.photo.files[0];
        delete payload.photo;
        if (file) payload.photo = (await readFloorImage(file)).data;
        else if (payload.remove_photo) payload.photo = '';
        delete payload.remove_photo;
        const plan = profilePlan.value();
        if (plan.length || readPlan(branch).length || !branch.layout) payload.plan = plan;
        if (plan.length > branch.floors) payload.floors = plan.length;
      }
      const endpoints = { reading: 'readings', branch: 'branches', profile: 'branches/' + branchId + '/profile' };
      const result = await request('/api/' + endpoints[name], {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
      });
      if (name === 'reading') readingDialog.close();
      if (name !== 'profile') form.reset();
      if (name === 'branch') newPlan.load([]);
      await refresh();
      if (name === 'reading' && payload.worker) await renderWorker('Показание сохранено.');
      if (name === 'branch') location.hash = 'branch-view/' + result.id;
      if (name === 'profile' && location.hash === '#edit-branch-view/' + branchId) location.hash = 'branch-view/' + branchId;
    } catch (failure) {
      (name === 'reading' && !readingDialog.open ? byId('error') : error).textContent = failure.message;
    } finally {
      submit.disabled = false;
    }
  });
}
const sortConsumption = createConsumptionSort(renderNetwork);
networkFilter.addEventListener('input', renderNetwork);
networkFilter.addEventListener('submit', event => event.preventDefault());
networkFilter.addEventListener('reset', event => {
  event.preventDefault();
  for (const key of ['branch', 'region', 'resource', 'from', 'to']) networkFilter.elements.namedItem(key).value = '';
  renderNetwork();
});
const renderComparison = createComparison(() => network, fill);
const renderPrint = createPrintView(() => network, fill, displayPlan, request);
const loadTariffForm = setupTariff({ getBranch: selectedBranch, getNetwork: () => network, request, refresh, fill, renderStats });
const management = setupManagement({ request, getNetwork: () => network, refresh, fill, getSession: () => session });
const billing = setupBilling({ request, getNetwork: () => network, fill, getSession: () => session, prepareImage: prepareReadingImage });
const inventory = setupEquipment({ request, getNetwork: () => network, fill, canEdit });
const accountUI = setupAccount({ request, getNetwork: () => network, getSession: () => session, encodePhoto: readFloorImage,
  onProfileSaved(name) { session.account.name = name; },
  async onPasswordChanged() {
    location.hash = 'sign-in-view';
    await loadSession();
    byId('auth-message').textContent = 'Пароль изменён. Войдите с новым паролем.';
  }
});

function displayAuthForm(registered = false) {
  const registration = registered && Boolean(session.registration);
  byId('sign-in-form').hidden = registration;
  byId('register-form').hidden = !registration;
  byId('show-registration').hidden = !session.registration || registration;
  byId('registration-title').textContent = session.registration === 'setup' ? 'Создать администратора' : 'Регистрация в демо';
}
byId('show-registration').addEventListener('click', () => displayAuthForm(true));
byId('show-login').addEventListener('click', () => displayAuthForm());
for (const [id, path] of [['sign-in-form', '/api/session'], ['register-form', '/api/register']]) {
  byId(id).addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.currentTarget;
    const button = event.submitter;
    const message = form.querySelector('[role=alert]');
    button.disabled = true;
    message.textContent = '';
    byId('auth-message').textContent = '';
    try {
      const values = Object.fromEntries(new FormData(form));
      values.login = values.login.trim().toLowerCase();
      await request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(values) });
      form.reset();
      history.replaceState(null, '', '#welcome-view');
      await loadSession();
    } catch (error) { message.textContent = error.message; }
    finally { button.disabled = false; }
  });
}
byId('demo-login').addEventListener('click', () => {
  const form = byId('sign-in-form');
  form.elements.login.value = 'admin';
  form.elements.password.value = 'Energy-demo-2026';
  const submit = form.querySelector('button:not([type])');
  if (!submit.disabled) form.requestSubmit(submit);
});
byId('sign-out').addEventListener('click', async () => {
  try {
    await request('/api/session', { method: 'DELETE' });
    location.reload();
  } catch (error) { byId('error').textContent = error.message; }
});
loadSession().catch(error => { byId('error').textContent = error.message; });
