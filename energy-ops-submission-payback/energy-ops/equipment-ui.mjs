import { formatDay } from './workspace.mjs';

const $ = id => document.getElementById(id);
const dateTime = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Moscow' });
const localDate = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' }).format();

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function link(text, url, className) {
  const node = el('a', text, className);
  node.href = url;
  return node;
}

function action(text, click) {
  const node = el('button', text, 'secondary-button');
  node.type = 'button';
  node.addEventListener('click', click);
  return node;
}

const deviceUrl = id => '#equipment-view/' + id;

export function setupEquipment({ request, getNetwork, fill, canEdit }) {
  const dialog = $('equipment-dialog');
  const form = $('equipment-form');
  const message = $('equipment-message');
  const branch = $('equipment-branch');
  const results = $('equipment-results');
  const detail = $('equipment-card');
  let rows = [];
  let viewVersion = 0;
  let draft;

  const branches = () => getNetwork().branches.map(site => [site.id, site.name]);

  function drawList() {
    const search = $('equipment-search').value.trim().toLocaleLowerCase('ru');
    const status = $('equipment-status').value;
    const visible = rows.filter(row => (!branch.value || String(row.branch) === branch.value) &&
      (status === 'all' || Boolean(row.retired) === (status === 'retired')) &&
      [row.name, row.inventory, row.model, row.serial].some(value => value.toLocaleLowerCase('ru').includes(search)));
    const grid = el('div', null, 'equipment-cards');
    for (const row of visible) {
      const card = el('article');
      const heading = el('h2');
      heading.append(link(row.name, deviceUrl(row.id)));
      card.append(heading, el('p', row.branch_name + ' · ' + row.kind_name), el('p', 'Инв. № ' + row.inventory),
        el('p', row.retired ? 'Заменён ' + formatDay(row.retired) : row.location || 'В эксплуатации'));
      grid.append(card);
    }
    results.replaceChildren(visible.length ? grid : el('p', 'По выбранным условиям приборов нет.'));
  }

  function drawCard(item) {
    $('equipment-heading').textContent = item.name;
    const assets = el('section', null, 'panel');
    const summary = el('dl', null, 'facts');
    for (const [label, value] of [['Отделение', item.branch_name], ['Тип', item.kind_name], ['Инвентарный номер', item.inventory],
      ['Модель', item.model], ['Серийный номер', item.serial], ['Место установки', item.location],
      ['Дата установки', item.installed && formatDay(item.installed)], ['Примечание', item.notes]]) {
      summary.append(el('dt', label), el('dd', value || '—'));
    }
    const status = el('p', item.retired ? 'Заменён ' + formatDay(item.retired) : 'В эксплуатации');
    status.dataset.status = item.retired ? 'retired' : 'active';
    assets.append(el('h2', 'Карточка прибора'), status, summary);
    const commands = el('div', null, 'actions');
    commands.append(link('Карточка отделения', '#branch-view/' + item.branch),
      link('Оценить окупаемость', '#analytics-view/' + item.branch + '?tool=payback'));
    if (canEdit() && !item.retired) commands.append(link('Запланировать работу', '#operations-view?equipment=' + item.id, 'primary-link'),
      action('Редактировать прибор', () => openForm('edit', item)), action('Заменить прибор', () => openForm('replace', item)));
    assets.append(commands);

    const history = el('section', null, 'panel');
    history.append(el('h2', 'История прибора'));
    if (item.predecessor) {
      const text = el('p', 'Установлен взамен ');
      text.append(link(item.predecessor.name + ' · ' + item.predecessor.inventory, deviceUrl(item.predecessor.id)));
      history.append(text, el('p', 'Причина замены — ' + item.predecessor.retirement_reason));
    }
    if (item.successor) {
      const text = el('p', 'Установлен новый прибор ');
      text.append(link(item.successor.name + ' · ' + item.successor.inventory, deviceUrl(item.successor.id)));
      history.append(text, el('p', 'Причина замены — ' + item.retirement_reason));
    }
    const events = el('ul', null, 'equipment-history');
    for (const event of item.events) events.append(el('li', dateTime.format(new Date(event.at)) + ' · ' +
      (event.action === 'completed' ? 'Выполнено' : 'Возвращено в план') + ' · ' + event.title + ' · ' + event.actor));
    if (item.installed) events.append(el('li', formatDay(item.installed) + ' · Установка'));
    if (events.childElementCount) history.append(events);
    else history.append(el('p', 'Записей об обслуживании пока нет.'));

    const side = el('div', null, 'split-layout');
    side.append(assets, history);
    const works = el('section', null, 'panel equipment-works');
    works.append(el('h2', 'Работы по прибору'));
    if (!item.works.length) works.append(el('p', 'Работ по этому прибору пока нет.'));
    for (const work of item.works) {
      const job = el('article', null, 'work-item');
      const state = work.completed ? 'Выполнено' : item.retired ? 'Прибор заменён' : 'В плане';
      job.append(el('h3', work.title), el('p', work.kind_name + ' · ' + formatDay(work.due) + ' · ' + work.assignee + ' · ' + state));
      if (work.notes) job.append(el('p', work.notes));
      works.append(job);
    }
    detail.replaceChildren(side, works);
  }

  async function openForm(mode, item) {
    message.textContent = '';
    try {
      const dictionary = await request('/api/dictionaries');
      const replacing = mode === 'replace';
      draft = { mode, item };
      form.reset();
      fill(form.elements.branch, [['', 'Выберите отделение'], ...branches()]);
      form.elements.branch.value = item ? String(item.branch) : branch.value;
      form.elements.branch.disabled = Boolean(item);
      $('equipment-edit-branch').hidden = Boolean(item);
      fill(form.elements.kind, dictionary.entries.filter(row => row.kind === 'equipment')
        .sort((a, b) => a.label.localeCompare(b.label, 'ru')).map(row => [row.key, row.label]));
      for (const key of ['kind', 'name', 'inventory', 'serial', 'model', 'location', 'installed', 'notes']) {
        if (item) form.elements[key].value = item[key] ?? '';
      }
      if (replacing) {
        form.elements.serial.value = '';
        form.elements.notes.value = '';
        form.elements.installed.value = localDate();
      }
      form.elements.installed.max = localDate();
      form.elements.installed.required = replacing;
      form.elements.installed.disabled = mode === 'edit' && item.replaces != null;
      form.elements.reason.required = replacing;
      $('equipment-reason').hidden = !replacing;
      $('equipment-date-label').textContent = replacing ? 'Дата замены' : 'Дата установки';
      $('equipment-form-title').textContent = replacing ? 'Замена прибора' : mode === 'edit' ? 'Редактирование прибора' : 'Добавить прибор';
      $('equipment-submit').textContent = replacing ? 'Оформить замену' : 'Сохранить прибор';
      form.querySelector('[role=status]').textContent = '';
      dialog.showModal();
    } catch (error) { message.textContent = error.message; }
  }

  $('equipment-add').addEventListener('click', () => openForm('create'));
  $('equipment-close').addEventListener('click', () => dialog.close());
  for (const field of [branch, $('equipment-status'), $('equipment-search')]) field.addEventListener('input', drawList);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const submit = event.submitter;
    const status = form.querySelector('[role=status]');
    submit.disabled = true;
    status.textContent = '';
    const { mode, item } = draft;
    const values = Object.fromEntries(new FormData(form));
    const replacing = mode === 'replace';
    if (replacing) values.date = values.installed;
    values.installed = values.installed || (form.elements.installed.disabled ? item.installed : null);
    values.branch = item ? item.branch : Number(values.branch);
    const path = '/api/equipment' + (item ? '/' + item.id : '') + (replacing ? '/replacement' : '');
    try {
      const { id } = await request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(values) });
      dialog.close();
      if (location.hash === deviceUrl(id)) await show(String(id), new URLSearchParams(), () => true);
      else location.hash = deviceUrl(id);
    } catch (error) { status.textContent = error.message; }
    finally { submit.disabled = false; }
  });

  async function show(id, params, onRoute) {
    const version = ++viewVersion;
    message.textContent = 'Загружаем оборудование…';
    $('equipment-add').hidden = !canEdit() || Boolean(id);
    $('equipment-catalog').hidden = Boolean(id);
    detail.className = 'equipment-card';
    detail.hidden = true;
    $('equipment-heading').textContent = id ? 'Карточка прибора' : 'Оборудование';
    $('equipment-calendar-link').textContent = id ? 'К списку оборудования' : 'Календарь работ';
    $('equipment-calendar-link').href = id ? '#equipment-view' : '#operations-view';
    try {
      const data = await request('/api/equipment' + (id ? '/' + id : ''));
      if (version !== viewVersion || !onRoute()) return;
      message.textContent = '';
      if (id) {
        drawCard(data);
        detail.hidden = false;
      } else {
        rows = data;
        fill(branch, [['', 'Все отделения'], ...branches()]);
        if (params.has('branch') && branches().some(([value]) => String(value) === params.get('branch'))) branch.value = params.get('branch');
        drawList();
      }
    } catch (error) { if (version === viewVersion && onRoute()) message.textContent = error.message; }
  }
  return { show };
}
