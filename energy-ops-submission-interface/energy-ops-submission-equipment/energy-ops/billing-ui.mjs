import { formatDay } from './workspace.mjs';

const $ = id => document.getElementById(id);
const numeric = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 6 });
const money = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB' });
const timestamp = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Moscow' });
const statusLabels = { match: 'Данные совпадают', mismatch: 'Есть расхождения', pending: 'Недостаточно данных' };
const checkLabels = { previous: 'Начальное показание', current: 'Конечное показание', volume: 'Расход', amount: 'Начисление', tariff: 'Тариф' };
const numberInputs = ['previous', 'current', 'volume', 'amount', 'tariff'];

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function display(result) {
  const fragment = document.createDocumentFragment();
  const heading = element('p', statusLabels[result.status], 'billing-status');
  heading.dataset.state = result.status;
  fragment.append(heading);
  const grid = element('table', null, 'billing-check-table');
  const header = grid.createTHead().insertRow();
  for (const name of ['Показатель', 'Квитанция', 'Учёт', 'Разница']) {
    const cell = element('th', name);
    cell.scope = 'col';
    header.append(cell);
  }
  const body = grid.createTBody();
  for (const { key, billed, recorded, difference, status } of result.checks) {
    const label = element('th', checkLabels[key]);
    label.scope = 'row';
    const formatValue = value => value == null ? '—'
      : key === 'amount' ? money.format(value)
        : key === 'tariff' ? numeric.format(value) + ' ₽/' + result.meter.unit : numeric.format(value) + ' ' + result.meter.unit;
    const row = body.insertRow();
    const delta = element('td', (difference > 0 ? '+' : '') + formatValue(difference));
    if (status === 'mismatch') delta.classList.add('billing-difference');
    row.append(label, element('td', formatValue(billed)), element('td', formatValue(recorded)), delta);
  }
  const wrapper = element('div', null, 'table-scroll');
  wrapper.tabIndex = 0;
  wrapper.setAttribute('aria-label', 'Сравнение по показателям');
  wrapper.append(grid);
  fragment.append(wrapper);
  if (result.issues.length) {
    const issues = element('ul');
    issues.append(...result.issues.map(issue => element('li', issue)));
    fragment.append(issues);
  }
  return fragment;
}

export function setupBilling({ request, getNetwork, getSession, fill, prepareImage }) {
  const form = $('billing-form');
  const fields = form.elements;
  const branch = $('billing-branch');
  const photo = $('billing-photo');
  const ocr = $('billing-ocr');
  const compare = $('billing-compare');
  const save = $('billing-save');
  const formStatus = $('billing-form-status');
  const photoStatus = $('billing-ocr-status');
  const history = $('billing-entries');
  const result = $('billing-result');
  let branchKey;
  let accountKey;
  let historyVersion = 0;
  let draftVersion = 0;
  let proof;
  let busy = false;
  let photoRequest;

  const url = () => '/api/branches/' + branch.value + '/reconciliations';
  const meters = () => getNetwork().meters.filter(meter => String(meter.branch) === branch.value);
  const canSubmit = () => getSession().account?.role !== 'director';

  function invalidate(message = 'После проверки здесь появятся данные учёта и расхождения с квитанцией.') {
    draftVersion++;
    proof = undefined;
    save.disabled = true;
    formStatus.textContent = '';
    result.replaceChildren(element('p', message));
  }

  function clearDraft() {
    photoRequest?.abort();
    photoRequest = undefined;
    form.reset();
    photoStatus.textContent = '';
    $('billing-ocr-output').textContent = '';
    $('billing-ocr-text').hidden = true;
    $('billing-ocr-text').open = false;
    photo.disabled = false;
    ocr.disabled = true;
    invalidate();
  }

  function meterOptions() {
    fill(fields.meter, meters().map(meter => [meter.id, meter.label + ' · №' + meter.id]));
    const meter = meters().find(item => String(item.id) === fields.meter.value);
    const resource = getNetwork().resources.find(item => item.id === meter?.resource);
    $('billing-unit').textContent = resource ? 'Единица учёта — ' + resource.unit + '.' : 'У отделения пока нет счётчиков.';
    compare.disabled = busy || !meter;
  }

  async function loadHistory() {
    const version = ++historyVersion;
    const target = branch.value;
    history.replaceChildren();
    if (!target) return;
    history.replaceChildren(element('p', 'Загружаем журнал…'));
    try {
      const rows = await request(url());
      if (historyVersion !== version || branch.value !== target) return;
      history.replaceChildren(...(rows.length ? rows.map(row => {
        const item = element('details', null, 'billing-entry');
        const title = row.invoice.reference + ' · ' + row.invoice.supplier + ' · ' + row.meter.resource + ' · ' + statusLabels[row.status];
        item.append(element('summary', title),
          element('p', formatDay(row.invoice.starts) + ' — ' + formatDay(row.invoice.ends) + ' · ' + timestamp.format(new Date(row.created)) + ' · ' + row.reviewer), display(row));
        return item;
      }) : [element('p', 'Сохранённых сверок по отделению пока нет.')]));
    } catch (error) {
      if (historyVersion === version) history.replaceChildren(element('p', error.message));
    }
  }

  function changeBranch() {
    if (branch.value !== branchKey) clearDraft();
    branchKey = branch.value;
    $('billing-empty').hidden = Boolean(branch.value);
    $('billing-screen').hidden = !branch.value || !canSubmit();
    $('billing-history').hidden = !branch.value;
    meterOptions();
    return loadHistory();
  }

  branch.addEventListener('change', changeBranch);
  fields.meter.addEventListener('change', meterOptions);
  form.addEventListener('input', event => {
    if (event.target === photo) return;
    if (proof) invalidate('Поля изменились. Выполните сверку ещё раз.');
    else {
      draftVersion++;
      formStatus.textContent = '';
    }
  });

  function invoice() {
    const values = Object.fromEntries(new FormData(form));
    for (const key of numberInputs) values[key] = values[key] === '' ? null : Number(values[key]);
    values.meter = Number(values.meter);
    return values;
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy) return;
    const commit = event.submitter === save;
    if (commit && !proof) return;
    const version = draftVersion;
    const target = branch.value;
    busy = true;
    compare.disabled = save.disabled = true;
    formStatus.textContent = commit ? 'Сохраняем сверку…' : 'Сопоставляем данные…';
    try {
      const response = await request(url(), { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ invoice: invoice(), commit, fingerprint: proof }) });
      if (target === branch.value && version === draftVersion) {
        proof = response.fingerprint;
        result.replaceChildren(display(response));
        formStatus.textContent = commit ? 'Результат сохранён в журнале.' : 'Проверьте результат перед сохранением.';
      }
      if (commit && target === branch.value) await loadHistory();
    } catch (error) {
      if (version === draftVersion) {
        proof = undefined;
        formStatus.textContent = error.message;
      }
    } finally {
      busy = false;
      compare.disabled = !fields.meter.value;
      save.disabled = !proof;
    }
  });

  photo.addEventListener('change', () => {
    ocr.disabled = !photo.files[0];
    photoStatus.textContent = '';
    $('billing-ocr-text').hidden = true;
  });
  ocr.addEventListener('click', async () => {
    const file = photo.files[0];
    if (!file) return;
    if (file.size > 20_000_000) {
      photoStatus.textContent = 'Выберите фото размером до 20 МБ.';
      return;
    }
    const controller = new AbortController();
    photoRequest = controller;
    const before = new Map(numberInputs.map(key => [key, fields[key].value]));
    const source = URL.createObjectURL(file);
    ocr.disabled = photo.disabled = true;
    photoStatus.textContent = 'Распознаём поля квитанции…';
    try {
      const img = new Image();
      img.src = source;
      await img.decode();
      const image = await prepareImage(img);
      const response = await request('/api/readings/receipt', { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: image,
        signal: controller.signal });
      if (photoRequest !== controller) return;
      let changed = 0;
      for (const key of numberInputs) {
        if (response.fields?.[key] != null && !before.get(key) && fields[key].value === before.get(key)) {
          fields[key].value = response.fields[key];
          changed++;
        }
      }
      if (changed) invalidate('Проверьте распознанные поля по снимку и выполните сверку.');
      $('billing-ocr-output').textContent = response.text ?? '';
      $('billing-ocr-text').hidden = !response.text;
      $('billing-ocr-text').open = !changed;
      photoStatus.textContent = changed ? 'Подставлено полей: ' + changed + '. Проверьте их по квитанции.'
        : 'Сверьте распознанный текст с фото и заполните недостающие поля вручную.';
    } catch (error) {
      if (photoRequest === controller) photoStatus.textContent = error.message || 'Не удалось прочитать снимок.';
    } finally {
      URL.revokeObjectURL(source);
      if (photoRequest === controller) {
        photoRequest = undefined;
        photo.disabled = false;
        ocr.disabled = !photo.files[0];
      }
    }
  });

  $('billing-demo').addEventListener('click', async () => {
    const site = getNetwork().branches.find(item => item.name === 'ОПС Кедровое');
    const meter = getNetwork().meters.find(item => item.branch === site?.id && item.resource === 'heat');
    const starts = '2026-10-01';
    const ends = '2026-11-01';
    const initial = getNetwork().readings.find(item => item.meter === meter?.id && item.day === starts);
    if (!meter || !initial) return;
    branch.value = String(site.id);
    const loading = changeBranch();
    const values = { meter: meter.id, starts, ends, supplier: 'Демо · Теплосеть', reference: 'Т-1026-04',
      previous: initial.value, current: Number((initial.value + 9.1).toFixed(6)), volume: 9.1, tariff: 2670, amount: 24297 };
    for (const [key, value] of Object.entries(values)) fields[key].value = value;
    meterOptions();
    invalidate();
    await loading;
  });

  return {
    show(branchId) {
      const account = getSession().account;
      const key = [account?.login, account?.role].join('|');
      if (accountKey !== key) {
        accountKey = key;
        branchKey = undefined;
        clearDraft();
      }
      const options = getNetwork().branches.map(site => [site.id, site.name]);
      fill(branch, options);
      if (branchId && options.some(([id]) => String(id) === branchId)) branch.value = branchId;
      $('billing-demo').hidden = !getNetwork().demo || !canSubmit() || !options.some(([, name]) => name === 'ОПС Кедровое');
      return changeBranch();
    },
    clear: clearDraft
  };
}
