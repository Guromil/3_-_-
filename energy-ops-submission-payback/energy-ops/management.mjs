import { formatDay } from './workspace.mjs';

const $ = id => document.getElementById(id);
const numeric = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 });
const rub = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB' });
const monthFormatter = new Intl.DateTimeFormat('ru-RU', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const monthLabel = value => monthFormatter.format(new Date(value)).replace(/\s*г\.$/u, '');
const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' }).format();
const data = form => Object.fromEntries(new FormData(form));
const post = payload => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
const format = value => value == null ? '—' : numeric.format(value);
function el(tag, text, className) {
  const result = document.createElement(tag);
  if (text !== undefined) result.textContent = text;
  if (className) result.className = className;
  return result;
}
function table(columns, rows) {
  const wrapper = el('div', undefined, 'table-scroll');
  const grid = el('table');
  const head = grid.createTHead().insertRow();
  for (const label of columns) {
    const item = el('th', label);
    item.scope = 'col';
    head.append(item);
  }
  const body = grid.createTBody();
  for (const values of rows) {
    const row = body.insertRow();
    for (const value of values) {
      const cell = el('td');
      if (value !== undefined) cell.append(value);
      row.append(cell);
    }
  }
  wrapper.append(grid);
  return wrapper;
}
function button(text, handler, className) {
  const item = el('button', text, className);
  item.type = 'button';
  item.addEventListener('click', handler);
  return item;
}

export function setupManagement({ request, getNetwork, refresh, fill, getSession }) {
  const query = $('benchmark-query');
  const review = $('review-query');
  const parameters = $('benchmark-profile');
  const context = $('benchmark-context');
  const forecast = $('forecast-form');
  const payback = $('payback-form');
  const paybackOutput = $('payback-output');
  const paybackPrompt = paybackOutput.firstElementChild.textContent;
  const work = $('work-form');
  const registry = $('dictionary-form');
  const custom = $('custom-field-form');
  const accountForm = $('account-form');
  const importForm = $('import-form');
  let dictionary = { entries: [], fields: [] };
  let scheduledDay = '';
  let workDraft;
  let customBranch;
  let analysisVersion = 0;
  let paybackVersion = 0;
  let paybackContext;
  let paybackAccount;
  let reviewVersion = 0;
  let reviewed;
  let explicitReferenceMonth = false;
  let customVersion = 0;
  let importPreview;
  let workVersion = 0;
  let workChoicesVersion = 0;

  const session = () => getSession();
  const admin = () => session().account?.role === 'admin';
  const canEdit = () => ['admin', 'regional', 'operations'].includes(session().account?.role);
  const canReadings = () => session().account?.role !== 'director';
  const branches = () => getNetwork().branches.map(branch => [branch.id, branch.name]);
  const resourceOptions = () => getNetwork().resources.map(resource => [resource.id, resource.name]);
  const dictOptions = kind => dictionary.entries.filter(item => item.kind === kind).map(row => [row.key, row.label]);

  async function loadDictionary() {
    dictionary = await request('/api/dictionaries');
    const list = $('branch-types');
    const types = new Set([...dictOptions('building').map(([, label]) => label), 'Сельское', 'Модульное', 'Мобильное',
      ...getNetwork().branches.map(branch => branch.type).filter(Boolean)]);
    list.replaceChildren(...[...types].map(label => new Option(label, label)));
  }

  function formAction(form, action) {
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const status = form.querySelector('[role=status]');
      status.textContent = '';
      if (event.submitter) event.submitter.disabled = true;
      try { await action(data(form), status, event.submitter); }
      catch (error) { status.textContent = error.message; }
      finally {
        if (event.submitter && event.submitter.id !== 'import-save') event.submitter.disabled = false;
      }
    });
  }

  async function analyses(branchId, onRoute, filters) {
    const options = branches();
    fill(query.elements.branch, options);
    fill(query.elements.resource, resourceOptions());
    if (!query.elements.month.value) query.elements.month.value = getNetwork().demo ? '2026-10' : today().slice(0, 7);
    if (branchId && options.some(([id]) => String(id) === branchId)) query.elements.branch.value = branchId;
    if (!query.dataset.initialized) {
      const demo = options.find(([, name]) => name === 'ОПС Кедровое');
      if (!branchId && demo) query.elements.branch.value = demo[0];
      if (getNetwork().resources.some(resource => resource.id === 'heat')) query.elements.resource.value = 'heat';
      query.dataset.initialized = '1';
    }
    if (filters.has('resource') && getNetwork().resources.some(item => item.id === filters.get('resource'))) query.elements.resource.value = filters.get('resource');
    if (/^\d{4}-(0[1-9]|1[0-2])$/.test(filters.get('month'))) query.elements.month.value = filters.get('month');
    if (filters.has('scope')) query.elements.scope.value = filters.get('scope') === 'region' ? 'region' : 'network';
    const login = session().account?.login;
    if (paybackAccount !== login) {
      paybackAccount = login;
      payback.reset();
      syncPaybackSource();
      clearPayback();
    }
    $('payback-example').hidden = !getNetwork().demo;
    syncPaybackContext();
    if (filters.get('tool') === 'payback') {
      $('payback-panel').open = true;
      requestAnimationFrame(() => { if (onRoute()) $('payback-panel').scrollIntoView({ block: 'start' }); });
    }
    $('benchmark-tools').hidden = !canEdit();
    const assistant = $('assistant-form');
    if (!session().assistant) assistant.querySelector('[role=status]').textContent = 'Доступно объяснение расчёта. Для свободного диалога подключите локальную модель Ollama.';
    if (canEdit()) await loadDictionary();
    if (!onRoute()) return;
    await renderAnalysis();
  }

  function analysisPath(route) {
    const { branch, resource, month, scope } = data(query);
    return '/api/branches/' + branch + '/' + route + '?' + new URLSearchParams({ resource, month: month + '-01', scope });
  }

  async function renderAnalysis() {
    const version = ++analysisVersion;
    const result = $('benchmark-result');
    const { resource, month } = data(query);
    $('review-link').href = '#network-review-view?' + new URLSearchParams({ resource, month });
    if (!query.elements.branch.value || !query.elements.month.value) {
      result.replaceChildren(el('p', 'Выберите отделение и месяц.'));
      return;
    }
    result.replaceChildren(el('p', 'Сравниваем показания…'));
    try {
      const row = await request(analysisPath('benchmark'));
      if (version !== analysisVersion) return;
      const equipmentOptions = dictOptions('equipment').map(([, label]) => [label, label]);
      if (row.profile?.equipment && !equipmentOptions.some(([value]) => value === row.profile.equipment)) equipmentOptions.push([row.profile.equipment, row.profile.equipment]);
      fill(parameters.elements.equipment, equipmentOptions);
      for (const key of ['climate', 'heat_source', 'building', 'equipment', 'weekly_hours']) {
        if (row.profile?.[key] != null || key !== 'equipment') parameters.elements[key].value = row.profile?.[key] ?? '';
      }
      context.elements.hdd.value = row.context?.hdd ?? '';
      context.elements.visitors.value = row.context?.visitors ?? '';
      context.elements.visitor_source.value = row.context?.visitor_source ?? 'visitors';
      forecast.elements.hdd.value = row.context?.hdd ?? '';
      const unit = getNetwork().resources.find(item => item.id === row.resource)?.unit ?? '';
      const panel = el('section', undefined, 'panel anomaly-panel');
      if (row.flagged) panel.classList.add('has-anomaly');
      panel.append(el('h2', row.message ?? (row.flagged ? 'Расход выше ожидаемого' : 'Выраженного перерасхода нет')));
      if (row.gaps?.length) panel.append(el('p', 'Требуются данные — ' + row.gaps.join(', ') + '.'));
      if (row.estimate != null) {
        panel.append(el('p', 'Оценка расхода — ' + format(row.estimate) + ' ' + unit + '. ' +
          (row.resource === 'heat' ? 'Использованы соседние показания и градусо-сутки.' : 'Использованы соседние показания и доля дней.') +
          ' Оценка справочная, для рейтинга нужны фактические показания.', 'review-estimate'));
      }
      if (row.measured != null) {
        const metrics = el('dl', undefined, 'anomaly-metrics');
        for (const [label, value] of [['Фактический расход', format(row.measured) + ' ' + unit],
          ['Ориентир группы', row.baseline == null ? '—' : format(row.baseline) + ' ' + unit],
          ['Отклонение', row.deviation == null ? '—' : (row.deviation > 0 ? '+' : '') + format(row.deviation) + '%'],
          [row.context?.visitor_source === 'operations' ? 'На операцию' : 'На посетителя', row.perVisitor == null ? '—' : format(row.perVisitor) + ' ' + unit]]) {
          const item = el('div');
          item.append(el('dt', label), el('dd', value));
          metrics.append(item);
        }
        panel.append(metrics);
      }
      if (row.threshold != null) {
        panel.append(el('p', 'Порог для этого месяца — ' + format(row.threshold) + ' ' + unit +
          '. Ориентир — медиана группы, пересчитанная на площадь' + (row.resource === 'heat' ? ' и погоду отделения.' : ' отделения.')));
      }
      if (row.flagged) {
        const details = el('div', undefined, 'anomaly-action');
        details.append(el('h3', 'Что проверить'), el('p', row.recommendation));
        if (row.excessCost != null) details.append(el('p', 'Оценка стоимости превышения — ' + rub.format(row.excessCost) + ' за месяц.'));
        const text = row.savings == null ? 'Укажите тариф, действующий весь месяц, чтобы оценить эффект в рублях.'
          : 'Сценарий экономии — ' + rub.format(row.savings) + ' за месяц при устранении 35% отклонения (' +
            format(row.excess) + ' ' + unit + ') и тарифе ' + rub.format(row.rate) + ' за ' + unit + '.';
        details.append(el('p', text));
        if (canEdit()) details.append(button('Запланировать проверку', () => {
          workDraft = { branch: query.elements.branch.value, title: 'Проверить расход · ' + (getNetwork().resources.find(item => item.id === row.resource)?.name ?? ''),
            notes: row.recommendation + '\n' + text, source: row.resource + ':' + row.month };
          location.hash = 'operations-view';
        }));
        panel.append(details);
      }
      if (row.profile) {
        const peers = el('details', undefined, 'peer-details');
        peers.open = row.flagged === true;
        const climate = row.profile.climate + ' · ' + row.profile.building + ' · ' + row.profile.heat_source + ' · ' + row.profile.equipment;
        peers.append(el('summary', 'Сопоставимые ОПС · ' + row.peers.length), el('p', climate),
          el('p', 'Совпадают тип ОПС и параметры выше. Площадь — 67–150%, рабочие часы — в пределах 20%, поток на м² — в пределах 35% при одинаковом способе учёта.'));
        if (row.peers.length) peers.append(table(['ОПС', 'Площадь, м²', 'Часы в неделю',
          row.context?.visitor_source === 'operations' ? 'Операции' : 'Посетители', '°C·сут', 'Расход'],
          row.peers.map(peer => [peer.name, format(peer.area), format(peer.hours), format(peer.visitors), format(peer.hdd), format(peer.used) + ' ' + unit])));
        panel.append(peers);
      }
      result.replaceChildren(panel);
    } catch (error) {
      if (version === analysisVersion) result.replaceChildren(el('p', error.message));
    }
  }
  query.addEventListener('submit', event => { event.preventDefault(); renderAnalysis(); });
  for (const field of ['branch', 'resource', 'month', 'scope']) query.elements[field].addEventListener('change', () => {
    for (const form of [parameters, context, forecast]) form.querySelector('[role=status]').textContent = '';
    syncPaybackContext();
    renderAnalysis();
  });

  const percent = value => value == null ? '—' : (value > 0 ? '+' : '') + format(value) + '%';
  const reviewRows = () => {
    const target = $('review-table');
    if (!reviewed) return;
    const { rows, unit, month } = reviewed;
    const filter = $('review-filter').value;
    const selected = rows.filter(row => filter === 'all' || (filter === 'alerts' ? row.flagged : row.gaps.length));
    if (!selected.length) {
      target.replaceChildren(el('p', { all: 'Нет доступных отделений.', alerts: 'Аномалии за этот месяц отсутствуют.',
        gaps: 'Данные по доступным отделениям заполнены.' }[filter]));
      return;
    }
    const values = selected.map(row => {
      const link = el('a', row.name);
      link.href = '#analytics-view/' + row.branch + '?' + new URLSearchParams({ resource: reviewed.resource, month: month.slice(0, 7), scope: 'region' });
      const station = el('div', undefined, 'review-cell');
      station.append(link, el('small', row.region));
      const consumption = row.actual != null ? format(row.actual) + ' ' + unit : row.estimate != null ? '≈ ' + format(row.estimate) + ' ' + unit : '—';
      const ranking = el('div', row.rank == null ? '—' : row.rank + ' из ' + (row.peers + 1), 'review-cell');
      if (row.comparableRanks) ranking.append(el('small', 'Было ' + row.rankBefore));
      const deviation = el('div', percent(row.deviation), 'review-cell');
      if (row.deviationBefore != null) deviation.append(el('small', 'Было ' + percent(row.deviationBefore)));
      const assessment = row.flagged ? el('strong', 'Проверить расход', 'review-alert') : row.state === 'rated' ? 'В пределах порога' : row.message;
      return [station, row.gaps.length ? row.gaps.join(', ') : 'Заполнены', consumption, deviation, ranking,
        row.excessCost == null ? '—' : rub.format(row.excessCost), assessment];
    });
    const grid = table(['ОПС', 'Данные', 'Расход', 'Отклонение', 'Место', 'Стоимость превышения', 'Вывод'], values);
    grid.tabIndex = 0;
    grid.setAttribute('aria-label', 'Таблица отделений');
    target.replaceChildren(grid);
  };

  async function renderReview() {
    const version = ++reviewVersion;
    const status = $('review-status');
    const cards = $('review-regions');
    const { resource, month, previous, region } = data(review);
    const filters = new URLSearchParams({ resource, month: month + '-01', scope: 'region' });
    if (previous) filters.set('previous', previous + '-01');
    if (region) filters.set('region', region);
    $('review-detail-link').href = '#analytics-view?' + new URLSearchParams({ resource, month });
    reviewed = undefined;
    $('review-table').replaceChildren();
    cards.replaceChildren();
    if (!month || !resource) {
      status.textContent = 'Выберите месяц и ресурс.';
      return;
    }
    status.textContent = 'Считаем отклонения и проверяем данные…';
    try {
      const result = await request('/api/alerts?' + filters);
      if (version !== reviewVersion) return;
      reviewed = { ...result, resource };
      if (!explicitReferenceMonth) review.elements.previous.value = result.previous.slice(0, 7);
      status.textContent = 'Период — ' + monthLabel(result.month) + '. Сравнение — ' + monthLabel(result.previous) + '.';
      for (const row of result.regions) {
        const card = el('article', undefined, 'panel review-card');
        const heading = el('h2');
        if (region) heading.textContent = row.region;
        else heading.append(button(row.region, () => { review.elements.region.value = row.region; renderReview(); }, 'review-region-button'));
        const total = row.excessCost == null ? '—' : rub.format(row.excessCost);
        const metrics = el('dl');
        for (const [label, value] of [['Аномалии', row.alerts], ['Данные заполнены', row.complete + ' из ' + row.branches],
          ['Рассчитан рейтинг', row.rated + ' из ' + row.branches], ['Стоимость превышения', total]]) {
          const item = el('div');
          item.append(el('dt', label), el('dd', String(value)));
          metrics.append(item);
        }
        card.append(heading, metrics);
        if (row.alerts > row.priced) card.append(el('small', 'Стоимость рассчитана для ' + row.priced + ' из ' + row.alerts + ' аномалий.'));
        cards.append(card);
      }
      reviewRows();
    } catch (error) {
      if (version === reviewVersion) status.textContent = error.message;
    }
  }

  function reviewPage(filters) {
    fill(review.elements.resource, resourceOptions());
    fill(review.elements.region, [['', 'Все доступные регионы'], ...getNetwork().regions.map(region => [region, region])]);
    const resource = filters.get('resource') ?? query.elements.resource.value;
    if (getNetwork().resources.some(item => item.id === resource)) review.elements.resource.value = resource;
    else if (getNetwork().resources.some(item => item.id === 'heat')) review.elements.resource.value = 'heat';
    const month = filters.get('month') || query.elements.month.value || (getNetwork().demo ? '2026-10' : today().slice(0, 7));
    if (review.elements.month.value !== month) {
      review.elements.previous.value = '';
      explicitReferenceMonth = false;
    }
    review.elements.month.value = month;
    return renderReview();
  }
  review.addEventListener('submit', event => { event.preventDefault(); renderReview(); });
  review.addEventListener('change', event => {
    if (event.target === review.elements.previous) explicitReferenceMonth = Boolean(review.elements.previous.value);
    if (event.target === review.elements.month && (!explicitReferenceMonth || review.elements.previous.value >= review.elements.month.value)) {
      review.elements.previous.value = '';
      explicitReferenceMonth = false;
    }
    renderReview();
  });
  $('review-filter').addEventListener('change', reviewRows);
  formAction(parameters, async (values, status) => {
    values.weekly_hours = Number(values.weekly_hours);
    await request(analysisPath('benchmark'), post(values));
    status.textContent = 'Параметры сохранены.';
    await renderAnalysis();
  });
  formAction(context, async (values, status) => {
    values.month = query.elements.month.value + '-01';
    values.hdd = values.hdd === '' ? null : Number(values.hdd);
    values.visitors = values.visitors === '' ? null : Number(values.visitors);
    await request(analysisPath('context'), post(values));
    status.textContent = 'Данные месяца сохранены.';
    await renderAnalysis();
  });
  formAction(forecast, async (values, status) => {
    const row = await request(analysisPath('forecast') + '&' + new URLSearchParams(values));
    status.textContent = row.message ?? ('Прогноз: ' + format(row.baseline) + '. После снижения: ' + format(row.scenario) +
      '. Экономия: ' + (row.saving == null ? 'тариф отсутствует' : rub.format(row.saving)) + '. База: ' + formatDay(row.referenceMonth) + '.');
  });
  function clearPayback() {
    paybackVersion++;
    payback.querySelector('[role=status]').textContent = '';
    paybackOutput.replaceChildren(el('p', paybackPrompt));
  }

  function syncPaybackContext() {
    const { branch, resource, month } = data(query);
    const contextKey = [branch, resource, month].join('/');
    const selected = [query.elements.branch.selectedOptions[0]?.text, query.elements.resource.selectedOptions[0]?.text, month && monthLabel(month + '-01')];
    $('payback-scope').textContent = branch ? selected.filter(Boolean).join(' · ') : 'Выберите отделение в фильтре аналитики.';
    if (paybackContext === contextKey) return;
    paybackContext = contextKey;
    clearPayback();
  }

  function syncPaybackSource() {
    const history = payback.elements.source.value === 'history';
    $('payback-manual').hidden = payback.elements.annualSaving.disabled = history;
    $('payback-history').hidden = payback.elements.reduction.disabled = !history;
  }

  function drawPayback(row) {
    const caption = {
      recovered: 'Окупаемость в пределах срока службы.',
      beyond_lifetime: 'Оборудование не окупится за указанный срок службы.',
      no_positive_savings: 'Окупаемости нет. Годовая экономия не покрывает обслуживание.'
    };
    const note = el('p', caption[row.status]);
    note.dataset.payback = row.status;
    const metrics = el('dl', undefined, 'anomaly-metrics');
    const years = Math.floor(row.paybackMonths / 12);
    const months = row.paybackMonths % 12;
    const duration = row.paybackMonths === 0 ? 'Сразу' : [years && years + ' г.', months && months + ' мес.'].filter(Boolean).join(' ');
    for (const [label, value] of [['Срок окупаемости', row.paybackMonths == null ? '—' : duration],
      ['Вложения', rub.format(row.investment)], ['Экономия до обслуживания за год', rub.format(row.annualSaving)],
      ['Обслуживание за год', rub.format(row.annualMaintenance)], ['Чистая экономия за год', rub.format(row.annualNet)],
      ['Итог за срок службы', rub.format(row.lifetimeNet)]]) {
      const metric = el('div');
      metric.append(el('dt', label), el('dd', value));
      metrics.append(metric);
    }
    paybackOutput.replaceChildren(note, metrics);
    if (row.history) {
      const { start, end, baselineCost, reduction } = row.history;
      const lastDay = new Date(end + 'T00:00:00Z');
      lastDay.setUTCDate(0);
      paybackOutput.append(el('p', 'База начислений — ' + rub.format(baselineCost) + ' с ' + formatDay(start) + ' по ' +
        formatDay(lastDay.toISOString().slice(0, 10)) + '. Ожидаемое снижение — ' + format(reduction) + '%.'));
    }
    const flow = el('details', undefined, 'peer-details');
    flow.append(el('summary', 'Денежный поток по годам'), table(['Год', 'Чистый поток', 'Накопленный итог'], row.cashFlow.map(item =>
      [item.year ? String(item.year) : 'Монтаж', rub.format(item.movement), rub.format(item.balance)])));
    paybackOutput.append(flow);
  }

  payback.addEventListener('input', () => {
    if (paybackOutput.firstElementChild.textContent !== paybackPrompt || payback.querySelector('[role=status]').textContent) clearPayback();
  });
  payback.elements.source.addEventListener('change', () => { syncPaybackSource(); clearPayback(); });
  $('payback-example').addEventListener('click', () => {
    for (const [key, value] of Object.entries({ source: 'manual', price: '90000', installation: '30000', maintenance: '6000', annualSaving: '36000', years: '5' })) {
      payback.elements[key].value = value;
    }
    syncPaybackSource();
    clearPayback();
    payback.requestSubmit(payback.querySelector('button[type=submit]'));
  });
  formAction(payback, async (values, status) => {
    if (!query.elements.branch.value) throw new Error('Выберите отделение в фильтре аналитики.');
    const version = ++paybackVersion;
    paybackOutput.replaceChildren(el('p', 'Считаем окупаемость…'));
    try {
      const row = await request(analysisPath('payback'), post(values));
      if (version === paybackVersion) drawPayback(row);
    } catch (error) {
      if (version === paybackVersion) {
        clearPayback();
        status.textContent = error.message;
      }
    }
  });
  formAction($('effect-form'), async (values, status) => {
    values.before += '-01';
    values.after += '-01';
    const row = await request(analysisPath('effect') + '&' + new URLSearchParams(values));
    status.textContent = row.message ?? ('Факт к погодозависимому ориентиру: до работ ' +
      format(row.periods[0].relative * 100) + '%, после ' + format(row.periods[1].relative * 100) + '%. Изменение ' +
      format(row.change) + ' п. п. Оценка отражает наблюдаемое изменение после поправки на погоду и сопоставимые отделения.');
  });
  formAction($('assistant-form'), async (values, status) => {
    status.textContent = 'Локальная модель готовит ответ…';
    const row = await request(analysisPath('assistant'), post(values));
    status.textContent = row.answer;
  });

  function drawCalendar(rows) {
    const month = $('work-month').value;
    const first = new Date(month + '-01T00:00:00Z');
    if (Number.isNaN(+first)) return;
    const count = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
    const grid = el('div', undefined, 'calendar-grid');
    for (const name of ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс']) grid.append(el('span', name));
    for (let index = 0; index < (first.getUTCDay() + 6) % 7; index++) grid.append(el('span'));
    for (let day = 1; day <= count; day++) {
      const iso = month + '-' + String(day).padStart(2, '0');
      const jobs = rows.filter(row => row.due === iso);
      const item = button(String(day), () => { scheduledDay = iso; work.elements.due.value = iso; renderWork().catch(showWorkError); }, 'calendar-day');
      item.setAttribute('aria-label', formatDay(iso) + ', задач: ' + jobs.length);
      item.setAttribute('aria-pressed', String(scheduledDay === iso));
      if (jobs.length) item.append(el('small', String(jobs.length)));
      grid.append(item);
    }
    $('work-calendar').replaceChildren(grid);
  }
  async function renderWork() {
    const version = ++workVersion;
    const rows = await request('/api/work');
    if (version !== workVersion) return;
    drawCalendar(rows);
    const now = today();
    const soon = new Date(now + 'T00:00:00Z');
    soon.setUTCDate(soon.getUTCDate() + 7);
    const deadline = soon.toISOString().slice(0, 10);
    const active = rows.filter(row => !row.completed && !row.equipment_retired);
    $('work-reminders').textContent = 'Просрочено: ' + active.filter(row => row.due < now).length +
      ' · до 7 дней: ' + active.filter(row => row.due >= now && row.due <= deadline).length;
    const month = $('work-month').value;
    const shown = rows.filter(row => scheduledDay ? row.due === scheduledDay : row.due.startsWith(month));
    const items = shown.map(row => {
      const card = el('article', undefined, 'work-item');
      const status = row.completed ? 'Выполнено' : row.equipment_retired ? 'Прибор заменён' : row.due < now ? 'Просрочено' : 'Запланировано';
      card.append(el('h3', row.title), el('p', row.branch_name + ' · ' + row.kind_name),
        el('p', formatDay(row.due) + ' · ' + row.assignee + ' · ' + status));
      if (row.equipment != null) {
        const caption = el('p');
        const device = el('a', row.equipment_name + ' · ' + row.equipment_inventory);
        device.href = '#equipment-view/' + row.equipment;
        caption.append(device);
        card.append(caption);
      }
      if (row.recipient && canEdit() && !row.equipment_retired) {
        let mail = 'Почта · отправка по сроку';
        if (row.reminder_error) mail = row.reminder_attempts >= 3 ? 'Почта · попытки отправки исчерпаны' : 'Почта · ошибка, отправка будет повторена';
        else if (row.reminder_sent) mail = 'Почта · письмо принято SMTP';
        else if (row.completed) mail = 'Почта · работа завершена';
        else if (!session().emailReminders) mail = 'Почта · требуется настройка SMTP';
        card.append(el('p', mail, 'muted'));
      }
      if (row.notes) card.append(el('p', row.notes));
      if (canEdit() && !row.equipment_retired) card.append(button(row.completed ? 'Вернуть в план' : 'Отметить выполненной', async event => {
        const control = event.currentTarget;
        control.disabled = true;
        try { await request('/api/work/' + row.id, post({ completed: !row.completed })); await renderWork(); }
        catch (error) { $('work-reminders').textContent = error.message; control.disabled = false; }
      }, 'secondary-button'));
      return card;
    });
    $('work-list').replaceChildren(...(items.length ? items : [el('p', 'На выбранные даты работ нет.')]));
  }
  function showWorkError(error) { $('work-reminders').textContent = error.message; }
  function emailOptions() {
    const selected = Boolean(work.elements.recipient.value);
    $('work-email-days').hidden = !selected;
    work.elements.reminder_days.disabled = !selected;
  }
  async function workChoices(preselected) {
    const current = work.elements.branch.value;
    const version = ++workChoicesVersion;
    const [items, recipients] = current ? await Promise.all([
      request('/api/equipment'), request('/api/work/recipients?' + new URLSearchParams({ branch: current }))
    ]) : [[], []];
    if (version !== workChoicesVersion) return;
    fill(work.elements.equipment, [['', 'Работа по отделению'], ...items.filter(item => String(item.branch) === current && !item.retired)
      .map(item => [item.id, item.name + ' · ' + item.inventory])]);
    if (preselected) work.elements.equipment.value = String(preselected);
    fill(work.elements.recipient, [['', 'Без письма'], ...recipients.map(item => [item.login, item.name + ' · ' + item.login])]);
    $('work-email-hint').textContent = !session().emailReminders ? 'Для отправки требуется SMTP. Можно заранее выбрать получателя.'
      : recipients.length ? 'Письмо отправляется перед сроком и при просрочке.' : 'Сотрудник с доступом к ОПС должен указать почту и включить письма в настройках.';
    emailOptions();
  }
  work.elements.branch.addEventListener('change', () => workChoices().catch(showWorkError));
  work.elements.recipient.addEventListener('change', emailOptions);
  $('work-month').addEventListener('change', () => { scheduledDay = ''; renderWork().catch(showWorkError); });
  $('work-clear').addEventListener('click', () => { scheduledDay = ''; renderWork().catch(showWorkError); });
  async function anOperationsPage(filters) {
    $('work-month').value ||= today().slice(0, 7);
    work.hidden = !canEdit();
    fill(work.elements.branch, branches());
    await loadDictionary();
    fill(work.elements.kind, dictOptions('work'));
    let preselected;
    if (canEdit() && /^\d+$/.test(filters.get('equipment'))) {
      const device = await request('/api/equipment/' + filters.get('equipment'));
      if (!device.retired) {
        preselected = device.id;
        workDraft = undefined;
        work.elements.branch.value = device.branch;
        work.elements.kind.value = 'maintenance';
        if (!work.elements.due.value) work.elements.due.value = today();
      }
    } else if (workDraft) {
      work.elements.branch.value = workDraft.branch;
      work.elements.title.value = workDraft.title;
      work.elements.kind.value = 'maintenance';
      work.elements.notes.value = workDraft.notes;
      work.elements.due.value = today();
    }
    await Promise.all([renderWork(), canEdit() ? workChoices(preselected) : Promise.resolve()]);
  }
  formAction(work, async (values, status) => {
    values.branch = Number(values.branch);
    values.equipment = values.equipment ? Number(values.equipment) : null;
    values.recipient ||= null;
    if (values.recipient) values.reminder_days = Number(values.reminder_days);
    if (workDraft && String(values.branch) === workDraft.branch && values.title === workDraft.title) values.source = workDraft.source;
    await request('/api/work', post(values));
    $('work-month').value = values.due.slice(0, 7);
    scheduledDay = '';
    workDraft = undefined;
    work.reset();
    status.textContent = 'Работа запланирована.';
    await Promise.all([renderWork(), workChoices()]);
  });

  function showDictionaries() {
    const kind = registry.elements.kind.value;
    $('dictionary-unit').hidden = kind !== 'resource';
    registry.elements.unit.required = kind === 'resource';
    $('dictionary-list').replaceChildren(...dictOptions(kind).map(([key, label]) => el('li', label + ' · ' + key)));
    const labels = { text: 'текст', number: 'число', date: 'дата', boolean: 'да / нет' };
    $('field-list').replaceChildren(...dictionary.fields.map(field => el('li', field.label + ' · ' + labels[field.kind])));
  }
  registry.elements.kind.addEventListener('change', showDictionaries);
  function showAccountScope() {
    $('account-branch').hidden = accountForm.elements.role.value !== 'employee';
    $('account-region').hidden = accountForm.elements.role.value !== 'regional';
  }
  accountForm.elements.role.addEventListener('change', showAccountScope);
  async function settings() {
    if (!admin()) return;
    await loadDictionary();
    showDictionaries();
    accountForm.hidden = !session().requireAuth;
    fill(accountForm.elements.role, Object.entries(session().roles ?? {}));
    fill(accountForm.elements.branch, branches());
    fill(accountForm.elements.region, getNetwork().regions.map(name => [name, name]));
    showAccountScope();
  }
  for (const [form, endpoint] of [[registry, 'dictionaries'], [$('field-form'), 'fields'], [accountForm, 'accounts']]) {
    formAction(form, async (values, status) => {
      if (endpoint === 'accounts') values.branch = Number(values.branch);
      await request('/api/' + endpoint, post(values));
      form.reset();
      status.textContent = 'Сохранено.';
      await refresh();
      await settings();
    });
  }

  async function branchFields(branch) {
    const version = ++customVersion;
    $('branch-custom').hidden = true;
    if (!branch) return;
    await loadDictionary();
    if (!dictionary.fields.length || version !== customVersion) return;
    const results = await request('/api/branches/' + branch + '/custom');
    if (version !== customVersion) return;
    customBranch = branch;
    const options = { text: 'text', number: 'number', date: 'date' };
    const inputs = dictionary.fields.map(field => {
      const label = el('label', field.label);
      const input = el(field.kind === 'boolean' ? 'select' : 'input');
      input.name = field.id;
      input.dataset.kind = field.kind;
      input.disabled = !canEdit();
      if (field.kind === 'boolean') fill(input, [['', 'Не задано'], ['true', 'Да'], ['false', 'Нет']]);
      else {
        input.type = options[field.kind];
        if (field.kind === 'number') input.step = 'any';
        if (field.kind === 'text') input.maxLength = 400;
      }
      input.value = results[field.id] == null ? '' : String(results[field.id]);
      label.append(input);
      return label;
    });
    $('custom-field-values').replaceChildren(...inputs);
    custom.querySelector('button').hidden = !canEdit();
    $('branch-custom').hidden = false;
  }
  formAction(custom, async (values, status) => {
    for (const [key, value] of Object.entries(values)) {
      const kind = custom.elements.namedItem(key).dataset.kind;
      if (value !== '' && kind === 'number') values[key] = Number(value);
      if (value !== '' && kind === 'boolean') values[key] = value === 'true';
    }
    await request('/api/branches/' + customBranch + '/custom', post(values));
    status.textContent = 'Поля сохранены.';
  });

  importForm.elements.file.addEventListener('change', () => {
    importPreview = undefined;
    $('import-results').replaceChildren();
    $('import-save').disabled = true;
  });
  formAction(importForm, async (values, status, pressed) => {
    const file = importForm.elements.file.files[0];
    if (!file) throw new Error('Выберите файл.');
    const commit = pressed.value === 'commit';
    if (commit && file !== importPreview) throw new Error('Сначала проверьте выбранный файл.');
    const result = await request('/api/import?' + new URLSearchParams({ filename: file.name, commit: commit ? '1' : '0' }), {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file
    });
    const labels = { new: 'Новая строка', duplicate: 'Уже есть', error: 'Ошибка' };
    $('import-results').replaceChildren(table(['Строка', 'Счётчик', 'Дата', 'Показание', 'Статус'], result.results
      .map(item => [item.row, item.meter ?? '—', item.day ?? '—', format(item.value), item.error ?? labels[item.status]])));
    const errors = result.results.filter(item => item.status === 'error').length;
    importPreview = !commit && !errors ? file : undefined;
    $('import-save').disabled = !importPreview;
    status.textContent = errors ? 'Ошибок: ' + errors + '. Исправьте файл, чтобы сохранить показания.'
      : result.saved ? 'Импорт завершён.' : 'Проверено строк: ' + result.results.length + '. Можно сохранить.';
    if (result.saved) await refresh();
  });

  return {
    async navigate(route, branchId, onRoute, filters) {
      if (route === 'analytics-view') await analyses(branchId, onRoute, filters);
      if (route === 'network-review-view') await reviewPage(filters);
      if (route === 'operations-view') await anOperationsPage(filters);
      if (route === 'settings-view') await settings();
      if (route === 'branch-view') await branchFields(branchId);
      if (route === 'new-branch-view' || route === 'edit-branch-view') await loadDictionary();
      if (route === 'exchange-view') {
        importForm.hidden = !canReadings();
        $('demo-next-month').hidden = !getNetwork().demo;
      }
    }
  };
}
