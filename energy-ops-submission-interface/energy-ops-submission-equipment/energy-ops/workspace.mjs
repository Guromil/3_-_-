const byId = id => document.getElementById(id);
const nf = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 });
const rub = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB' });

function node(tag, text) {
  const element = document.createElement(tag);
  if (text != null) element.textContent = text;
  return element;
}

export const formatDay = day => day.split('-').reverse().join('.');
const intervalInPeriod = (row, from, to) => (!from || row.starts >= from) && (!to || row.day <= to);
const periodLabel = (from, to) => from && to ? formatDay(from) + ' — ' + formatDay(to)
  : from ? 'с ' + formatDay(from) : to ? 'по ' + formatDay(to) : 'За всё время';

export function createConsumptionSort(onChange) {
  const buttons = [...document.querySelectorAll('[data-sort]')];
  let column = 'day';
  let direction = 'descending';
  for (const button of buttons) button.addEventListener('click', () => {
    const key = button.dataset.sort;
    direction = key === column
      ? (direction === 'ascending' ? 'descending' : 'ascending')
      : (key === 'day' ? 'descending' : 'ascending');
    column = key;
    onChange();
  });
  return rows => {
    for (const button of buttons) {
      const header = button.closest('th');
      if (button.dataset.sort === column) header.setAttribute('aria-sort', direction);
      else header.removeAttribute('aria-sort');
    }
    const sign = direction === 'ascending' ? 1 : -1;
    return [...rows].sort((a, b) => Number(!a[column]) - Number(!b[column]) ||
      sign * a[column].localeCompare(b[column], 'ru') || b.day.localeCompare(a.day) || a.name.localeCompare(b.name, 'ru'));
  };
}

function makeTable(headers) {
  const wrapper = node('div');
  wrapper.className = 'table-scroll';
  wrapper.tabIndex = 0;
  const table = node('table');
  const head = table.createTHead().insertRow();
  for (const label of headers) {
    const cell = node('th');
    cell.scope = 'col';
    cell.append(label);
    head.append(cell);
  }
  const body = table.createTBody();
  wrapper.append(table);
  return {
    wrapper,
    add(values) {
      const row = body.insertRow();
      for (const value of values) row.append(node('td', value));
    }
  };
}

function statistics(rows, area) {
  if (!rows.length) return {};
  const total = rows.reduce((sum, row) => sum + row.used, 0);
  const day = iso => Date.parse(iso) / 86400000;
  const periods = rows.map(row => [day(row.starts), day(row.day)]).sort((a, b) => a[0] - b[0]);
  let lastEnd = -Infinity;
  let days = 0;
  for (const [start, end] of periods) {
    days += Math.max(0, end - Math.max(start, lastEnd));
    lastEnd = Math.max(lastEnd, end);
  }
  return { days, total, areaRate: total / area,
    daily: days ? total / days : null, dailyArea: days ? total / area / days : null,
    cost: rows.every(row => row.cost !== null) ? rows.reduce((sum, row) => sum + row.cost, 0) : null };
}

export function createComparison(getNetwork, fill) {
  const ids = ['compare-mode', 'compare-resource', 'compare-a', 'compare-b',
    'compare-a-from', 'compare-a-to', 'compare-b-from', 'compare-b-to'];
  function render() {
    const network = getNetwork();
    const target = byId('compare-result');
    const sameBranch = byId('compare-mode').value === 'periods';
    byId('compare-a-label').textContent = sameBranch ? 'Отделение' : 'Первое отделение';
    byId('compare-b-label').hidden = sameBranch;
    byId('compare-period-label').textContent = sameBranch ? 'Первый период' : 'Общий период';
    byId('compare-second-period').hidden = !sameBranch;
    const options = network.branches.map(branch => [branch.id, branch.name]);
    for (const side of ['a', 'b']) fill(byId('compare-' + side), [['', 'Выберите отделение'], ...options]);
    fill(byId('compare-resource'), network.resources.map(resource => [resource.id, resource.name]));
    target.replaceChildren();
    const resource = network.resources.find(item => item.id === byId('compare-resource').value);
    const sides = ['a', 'b'].map((side, index) => {
      const branchInput = sameBranch ? 'a' : side;
      const periodInput = sameBranch ? side : 'a';
      const branch = network.branches.find(item => String(item.id) === byId('compare-' + branchInput).value);
      return { branch, label: sameBranch ? (index ? 'Второй период' : 'Первый период') : branch?.name,
        from: byId('compare-' + periodInput + '-from').value, to: byId('compare-' + periodInput + '-to').value };
    });
    if (!resource || sides.some(side => !side.branch)) {
      target.append(node('p', sameBranch ? 'Выберите отделение и два периода.' : 'Выберите два отделения.'));
      return;
    }
    if (sameBranch && sides.some(({ from, to }) => !from || !to)) {
      target.append(node('p', 'Укажите начало и конец каждого периода.'));
      return;
    }
    if (sides.some(({ from, to }) => from && to && from > to)) {
      target.append(node('p', 'Начало периода должно быть не позже окончания.'));
      return;
    }
    const [a, b] = sides.map(({ branch, from, to }) => statistics(network.intervals.filter(row =>
      row.branch === branch.id && row.resource_id === resource.id && intervalInPeriod(row, from, to)), branch.area));
    const links = sides.map(({ branch, label, from, to }) => {
      const link = node('a', label);
      const query = new URLSearchParams({ resource: resource.id, from, to });
      link.href = '#branch-view/' + branch.id + '?' + query;
      return link;
    });
    const table = makeTable(['Показатель', ...links, 'Где выше']);
    for (const [key, title, unit] of [
      ['total', 'Расход', resource.unit], ['daily', 'Расход за день', resource.unit],
      ['areaRate', 'Расход на м²', resource.unit + '/м²'], ['dailyArea', 'Расход на м² за день', resource.unit + '/м²'],
      ['cost', 'Стоимость', '₽']
    ]) {
      const format = value => value == null ? '—' : key === 'cost' ? rub.format(value) : nf.format(value) + ' ' + unit;
      const left = format(a[key]);
      const right = format(b[key]);
      const result = a[key] == null || b[key] == null ? 'Недостаточно данных'
        : left === right ? 'Одинаково' : (a[key] > b[key] ? sides[0].label : sides[1].label);
      table.add([title, left, right, result]);
    }
    target.append(node('h2', resource.name), node('p', sameBranch
      ? sides.map(side => periodLabel(side.from, side.to)).join(' / ')
      : periodLabel(sides[0].from, sides[0].to)), table.wrapper);
    if (a.total == null || b.total == null) {
      target.append(node('p', 'Для одной из сторон нет полного интервала показаний в выбранном периоде.'));
    } else if (a.days !== b.days) {
      target.append(node('p', 'Показания покрывают разное число дней. Для сопоставления смотрите расход за день.'));
    }
  }
  for (const id of ids) byId(id).addEventListener('change', render);
  return render;
}

export function showFacts(target, branch) {
  const values = [
    ['Адрес', branch.address], ['Регион', branch.region], ['Тип', branch.type],
    ['Площадь', nf.format(branch.area) + ' м²'], ['Этажей', branch.floors], ['Ответственный', branch.contact],
    ['Рабочие часы', branch.hours], ['Климат', branch.climate], ['Освещение и оборудование', branch.power_hours],
    ['В помещении', branch.comfort], ['Температура', branch.temperature == null ? null : nf.format(branch.temperature) + ' °C'],
    ['Примечание', branch.notes]
  ];
  target.replaceChildren(...values.flatMap(([label, value]) => [node('dt', label), node('dd', value || '—')]));
}

export function createPrintView(getNetwork, fill, renderPlan, request) {
  const branchSelect = byId('print-branch');
  const type = byId('print-type');
  const button = byId('print-button');
  const message = byId('print-message');
  const sheet = byId('print-sheet');
  function render(id) {
    const network = getNetwork();
    fill(branchSelect, [['', 'Выберите отделение'], ...network.branches.map(branch => [branch.id, branch.name])]);
    if (typeof id === 'string' && network.branches.some(branch => String(branch.id) === id)) branchSelect.value = id;
    const branch = network.branches.find(branch => String(branch.id) === branchSelect.value);
    const charges = type.value === 'charges';
    byId('print-period').hidden = !charges;
    const from = byId('print-from').value;
    const to = byId('print-to').value;
    const invalid = charges && from && to && from > to;
    button.disabled = !branch || Boolean(invalid);
    message.textContent = !branch ? 'Выберите отделение для печати.' : invalid ? 'Проверьте даты отчёта.' : '';
    sheet.hidden = button.disabled;
    if (sheet.hidden) return;
    sheet.replaceChildren(node('h2', charges ? 'Отчёт по начислениям' : 'Планировка и условия эксплуатации'),
      node('p', branch.name + ' · ' + branch.address));
    if (charges) {
      const end = to ? new Date(Date.parse(to) + 86_400_000).toISOString().slice(0, 10) : '';
      const rows = network.intervals.filter(row => row.branch === branch.id && intervalInPeriod(row, from, end));
      const total = rows.reduce((sum, row) => sum + (row.cost ?? 0), 0);
      const missing = rows.some(row => row.cost == null);
      sheet.append(node('p', periodLabel(from, to)));
      if (!rows.length) {
        sheet.append(node('p', 'За выбранный период нет расчётных данных.'));
        return;
      }
      const table = makeTable(['Ресурс', 'Период', 'Расход', 'Тариф', 'Стоимость']);
      for (const row of rows) table.add([
        row.resource, periodLabel(row.starts, row.day), nf.format(row.used) + ' ' + row.unit,
        row.rate == null ? '—' : rub.format(row.rate / 100) + '/' + row.unit,
        row.cost == null ? '—' : rub.format(row.cost)
      ]);
      sheet.append(table.wrapper, node('p', rows.every(row => row.cost == null) ? 'Сумма не рассчитана: тарифы отсутствуют.'
        : (missing ? 'Начислено по известным тарифам · ' : 'Всего начислено · ') + rub.format(total)));
      const deviations = node('section');
      deviations.className = 'charge-deviations';
      deviations.append(node('h3', 'Отклонения по ресурсам'));
      const detail = node('p', 'Проверяем расход за полные календарные месяцы…');
      deviations.append(detail);
      sheet.append(deviations);
      button.disabled = true;
      request('/api/branches/' + branch.id + '/charge-alerts?' + new URLSearchParams({ from, to: end })).then(result => {
        if (!sheet.contains(deviations) || sheet.hidden) return;
        detail.textContent = result.checked
          ? result.alerts.length ? 'Ниже указаны подтверждённые отклонения за полные календарные месяцы.' : 'В проверенных месяцах аномалий не выявлено.'
          : 'Недостаточно данных для проверки отклонений за полные календарные месяцы.';
        if (result.alerts.length) {
          const anomalies = makeTable(['Месяц', 'Ресурс', 'Факт', 'Ориентир', 'Превышение', 'Стоимость превышения']);
          const monthName = new Intl.DateTimeFormat('ru-RU', { month: 'long', year: 'numeric', timeZone: 'UTC' });
          for (const item of result.alerts) anomalies.add([monthName.format(new Date(item.month)), item.resourceName,
            nf.format(item.actual) + ' ' + item.unit, nf.format(item.baseline) + ' ' + item.unit,
            '+' + nf.format(item.deviation) + '%', item.excessCost == null ? '—' : rub.format(item.excessCost)]);
          deviations.append(anomalies.wrapper);
        }
        if (result.incomplete && result.checked) deviations.append(node('p', 'Пары «ресурс — месяц» без подтверждения: ' + result.incomplete + '.'));
        if (result.limited) deviations.append(node('p', 'Проверка охватывает последние 120 месяцев выбранного периода.'));
      }).catch(() => {
        if (sheet.contains(deviations) && !sheet.hidden) detail.textContent = 'Проверка отклонений сейчас недоступна.';
      }).finally(() => { if (sheet.contains(deviations) && !sheet.hidden) button.disabled = false; });
      return;
    }
    const layout = node('div');
    layout.className = 'printed-plan';
    renderPlan(branch, layout);
    const facts = node('dl');
    facts.className = 'facts';
    showFacts(facts, branch);
    sheet.append(layout, node('h3', 'Условия эксплуатации'), facts);
  }
  for (const id of ['print-branch', 'print-type', 'print-from', 'print-to']) byId(id).addEventListener('change', () => render());
  button.addEventListener('click', () => { if (!sheet.hidden && !button.disabled) window.print(); });
  return render;
}

export function setupTariff({ getBranch, getNetwork, request, refresh, fill, renderStats }) {
  const form = byId('tariff-form');
  const status = form.querySelector('[role=status]');
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const branch = getBranch();
    if (!branch) return;
    const submit = event.submitter;
    submit.disabled = true;
    status.textContent = '';
    try {
      const payload = Object.fromEntries(new FormData(form));
      payload.rate = Number(payload.rate);
      await request('/api/branches/' + branch.id + '/tariffs', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
      });
      if (getBranch()?.id === branch.id) {
        form.reset();
        status.textContent = 'Тариф добавлен для региона.';
      }
      await refresh();
      renderStats();
    } catch (error) {
      if (getBranch()?.id === branch.id) status.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
  return () => {
    form.reset();
    status.textContent = '';
    fill(form.elements.resource, getNetwork().resources.map(resource => [resource.id, resource.name + ' · ' + resource.unit]));
  };
}

