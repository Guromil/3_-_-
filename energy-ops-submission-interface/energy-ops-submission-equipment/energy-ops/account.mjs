import { validDay, validMailAddress } from './operations.mjs';

const defaultPreferences = { font: 'system', size: 'normal', theme: 'light', work: true, anomalies: true, emailWork: false };
const emptyProfile = { nickname: '', email: '', social: [], birthday: '', position: '', photo: '' };

export function initAccountDetails(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS account_details (
    login TEXT PRIMARY KEY REFERENCES accounts ON DELETE CASCADE,
    profile TEXT NOT NULL DEFAULT '{}', preferences TEXT NOT NULL DEFAULT '{}'
  );
  CREATE TABLE IF NOT EXISTS account_workers (
    login TEXT PRIMARY KEY REFERENCES accounts ON DELETE CASCADE,
    worker TEXT UNIQUE NOT NULL REFERENCES workers
  )`);
}

export function accountDetails(db, account) {
  const record = db.prepare('SELECT profile,preferences FROM account_details WHERE login=?').get(account.login);
  return {
    profile: { ...emptyProfile, ...(record ? JSON.parse(record.profile) : {}), fullName: account.name },
    preferences: { ...defaultPreferences, ...(record ? JSON.parse(record.preferences) : {}) }
  };
}

export function saveAccountProfile(db, account, body, today) {
  const { fullName, nickname = '', email = '', social = [], birthday = '', position = '', photo } = body;
  const fields = [[fullName, 120], [nickname, 40], [email, 254], [position, 120]];
  if (fields.some(([value, max]) => typeof value !== 'string' || value.length > max) || !fullName.trim() ||
      (email.trim() && !/^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/u.test(email.trim())) ||
      (birthday !== '' && (!validDay(birthday) || birthday > today || birthday < '1900-01-01')) ||
      !Array.isArray(social) || social.length > 5) throw new Error('Проверьте ФИО, контакты и дату рождения.');
  const links = social.map(value => {
    try {
      if (typeof value !== 'string' || value.length > 250) throw new Error();
      const url = new URL(value.trim());
      if (url.protocol !== 'https:' || url.username || url.password) throw new Error();
      return url.href;
    } catch { throw new Error('Укажите до пяти ссылок на соцсети, начинающихся с https://.'); }
  });
  if (photo !== undefined && (typeof photo !== 'string' || photo.length > 360_000 ||
      (photo !== '' && !/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(photo)))) throw new Error('Не удалось сохранить фото.');
  db.exec('BEGIN IMMEDIATE');
  try {
    const picture = photo ?? accountDetails(db, account).profile.photo;
    const profile = { nickname: nickname.trim(), email: email.trim(), social: [...new Set(links)], birthday, position: position.trim(), photo: picture };
    db.prepare(`INSERT INTO account_details (login,profile) VALUES (?,?) ON CONFLICT(login) DO UPDATE SET profile=excluded.profile`)
      .run(account.login, JSON.stringify(profile));
    db.prepare('UPDATE accounts SET name=? WHERE login=?').run(fullName.trim(), account.login);
    db.exec('COMMIT');
    return { ...profile, fullName: fullName.trim() };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function savePreferences(db, login, { font, size, theme, work, anomalies, emailWork = false }) {
  if (!['system', 'arial', 'serif', 'mono'].includes(font) || !['small', 'normal', 'large'].includes(size) ||
      theme !== 'light' || [work, anomalies, emailWork].some(value => typeof value !== 'boolean')) throw new Error('Проверьте настройки отображения и уведомлений.');
  if (emailWork && !validMailAddress(db.prepare("SELECT json_extract(profile,'$.email') AS email FROM account_details WHERE login=?").get(login)?.email)) {
    throw new Error('Сначала укажите адрес для напоминаний в личном кабинете.');
  }
  const preferences = { font, size, theme, work, anomalies, emailWork };
  db.prepare(`INSERT INTO account_details (login,preferences) VALUES (?,?) ON CONFLICT(login) DO UPDATE SET preferences=excluded.preferences`)
    .run(login, JSON.stringify(preferences));
  return preferences;
}
