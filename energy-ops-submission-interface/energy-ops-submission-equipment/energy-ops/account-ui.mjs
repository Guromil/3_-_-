const $ = id => document.getElementById(id);
const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' }).format();
const post = body => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

function link(text, path) {
  const item = document.createElement('a');
  item.textContent = text;
  item.href = path;
  return item;
}

export function setupAccount({ request, getSession, getNetwork, encodePhoto, onProfileSaved, onPasswordChanged }) {
  const profile = $('account-form-profile');
  const preferences = $('preferences-form');
  const password = $('password-form');
  const notices = $('welcome-notices');
  let details;
  let noticeVersion = 0;

  function applyAppearance() {
    document.documentElement.dataset.font = details?.preferences.font ?? 'system';
    document.documentElement.dataset.size = details?.preferences.size ?? 'normal';
  }

  function bind(form, action) {
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const button = event.submitter;
      const status = form.querySelector('[role=status]');
      const values = Object.fromEntries(new FormData(form));
      status.textContent = '';
      button.disabled = true;
      try { status.textContent = await action(values); }
      catch (error) { status.textContent = error.message; }
      finally { button.disabled = false; }
    });
  }

  function showProfile() {
    if (!details) return;
    const data = details.profile;
    const { account, roles } = getSession();
    for (const field of ['fullName', 'nickname', 'email', 'birthday', 'position']) profile.elements.namedItem(field).value = data[field];
    profile.elements.birthday.max = today();
    profile.elements.social.value = data.social.join('\n');
    profile.elements.photo.value = '';
    profile.elements.removePhoto.checked = false;
    const image = $('account-photo-preview');
    image.hidden = !data.photo;
    if (data.photo) image.src = data.photo;
    else image.removeAttribute('src');
    const initials = $('account-initials');
    initials.hidden = Boolean(data.photo);
    initials.textContent = data.fullName.split(/\s+/u).slice(0, 2).map(part => [...part][0]).join('').toLocaleUpperCase('ru');
    $('account-remove-photo').hidden = !data.photo;
    $('account-display-name').textContent = data.fullName;
    $('account-role').textContent = [roles[account.role], data.position].filter(Boolean).join(' · ');
    $('account-handle').textContent = data.nickname ? data.nickname + ' · ' + account.login : account.login;
    $('work-profile-link').hidden = account.role === 'director';
  }

  function showSettings() {
    if (!details) return;
    const { account, roles } = getSession();
    for (const field of ['font', 'size', 'theme']) preferences.elements.namedItem(field).value = details.preferences[field];
    for (const field of ['work', 'anomalies', 'emailWork']) preferences.elements.namedItem(field).checked = details.preferences[field];
    $('email-preferences-hint').textContent = getSession().emailReminders
      ? 'Письма приходят на почту из личного кабинета, если вас выбрали получателем в работе.'
      : 'Для отправки писем требуется SMTP. Адрес получателя берётся из личного кабинета.';
    $('settings-account-name').textContent = [account.login, roles[account.role]].join(' · ');
  }

  async function welcome() {
    const version = ++noticeVersion;
    if (!details) return;
    const name = details.profile.nickname || details.profile.fullName;
    $('welcome-title').textContent = 'Добро пожаловать, ' + name;
    notices.hidden = true;
    notices.replaceChildren();
    const tasks = [];
    if (details.preferences.work) tasks.push(request('/api/work').then(rows => {
      const date = today();
      const upcoming = new Date(date + 'T00:00:00Z');
      upcoming.setUTCDate(upcoming.getUTCDate() + 7);
      const end = upcoming.toISOString().slice(0, 10);
      const open = rows.filter(row => !row.completed && !row.equipment_retired);
      const late = open.filter(row => row.due < date).length;
      const soon = open.filter(row => row.due >= date && row.due <= end).length;
      return late || soon ? link('Работы · просрочено ' + late + ', на ближайшую неделю ' + soon, '#operations-view') : null;
    }));
    if (details.preferences.anomalies) {
      const month = new Date(today().slice(0, 7) + '-01T00:00:00Z');
      month.setUTCMonth(month.getUTCMonth() - 1);
      const period = getNetwork().demo ? '2026-10' : month.toISOString().slice(0, 7);
      const resources = getNetwork().resources;
      tasks.push(Promise.allSettled(resources.map(({ id }) => request('/api/alerts?' + new URLSearchParams({ resource: id, month: period + '-01', scope: 'region' }))))
        .then(results => {
          const counts = results.map(entry => entry.status === 'fulfilled' ? entry.value.rows.filter(row => row.flagged).length : 0);
          const total = counts.reduce((sum, count) => sum + count, 0);
          if (!total) return null;
          const selected = resources[counts.findIndex(count => count > 0)].id;
          const label = new Intl.DateTimeFormat('ru-RU', { month: 'long', timeZone: 'UTC' }).format(new Date(period + '-01'));
          return link('Аномалии за ' + label + ' · ' + total, '#network-review-view?' + new URLSearchParams({ resource: selected, month: period }));
        }));
    }
    const results = await Promise.allSettled(tasks);
    if (noticeVersion !== version) return;
    const messages = results.flatMap(entry => entry.status === 'fulfilled' && entry.value ? [entry.value] : []);
    notices.replaceChildren(...messages);
    notices.hidden = messages.length === 0;
  }

  bind(profile, async values => {
    const file = values.photo;
    delete values.photo;
    if (file?.size) values.photo = (await encodePhoto(file)).data;
    else if (values.removePhoto) values.photo = '';
    delete values.removePhoto;
    values.social = values.social.split(/\r?\n/u).map(item => item.trim()).filter(Boolean);
    details.profile = await request('/api/me', post(values));
    onProfileSaved(details.profile.fullName);
    showProfile();
    return 'Профиль сохранён.';
  });

  bind(preferences, async values => {
    values.work = Boolean(values.work);
    values.anomalies = Boolean(values.anomalies);
    values.emailWork = Boolean(values.emailWork);
    details.preferences = await request('/api/preferences', post(values));
    applyAppearance();
    return 'Настройки сохранены.';
  });

  bind(password, async values => {
    if (values.password !== values.confirm) throw new Error('Новые пароли должны совпадать.');
    await request('/api/password', post({ current: values.current, password: values.password }));
    password.reset();
    await onPasswordChanged();
    return '';
  });

  return {
    async load() {
      details = await request('/api/me');
      applyAppearance();
    },
    clear() {
      details = undefined;
      noticeVersion++;
      profile.reset();
      preferences.reset();
      password.reset();
      for (const form of [profile, preferences, password]) form.querySelector('[role=status]').textContent = '';
      $('account-photo-preview').removeAttribute('src');
      notices.replaceChildren();
      applyAppearance();
    },
    welcome, showProfile, showSettings
  };
}
