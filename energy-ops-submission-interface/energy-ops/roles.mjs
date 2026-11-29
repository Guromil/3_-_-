import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export const roles = { employee: 'Сотрудник отделения', director: 'Руководитель', operations: 'Служба эксплуатации',
  regional: 'Региональный менеджер', admin: 'Администратор' };
const tokenHash = value => createHash('sha256').update(value).digest('hex');
const expiresIn = 12 * 60 * 60 * 1000;
const validPassword = password => typeof password === 'string' && password.length >= 12 && password.length <= 128;

export function initRoles(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      login TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, region TEXT,
      branch INTEGER REFERENCES branches, salt TEXT NOT NULL, password TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS login_sessions (
      token TEXT PRIMARY KEY, login TEXT NOT NULL REFERENCES accounts, expires INTEGER NOT NULL
    );
  `);
}

export function createAccount(db, { login, password, name, role, region, branch }) {
  if (typeof login !== 'string' || !/^[a-z][a-z0-9_.-]{2,39}$/.test(login) ||
      !validPassword(password) ||
      typeof name !== 'string' || !name.trim() || name.length > 120 || !Object.hasOwn(roles, role) ||
      (role === 'employee' && (!Number.isSafeInteger(branch) || !db.prepare('SELECT 1 FROM branches WHERE id=?').get(branch))) ||
      (role === 'regional' && (typeof region !== 'string' || !db.prepare('SELECT 1 FROM regions WHERE name=?').get(region)))) {
    throw new Error('Проверьте логин, имя, область доступа и пароль (от 12 символов).');
  }
  if (db.prepare('SELECT 1 FROM accounts WHERE login=?').get(login)) throw new Error('Такой логин уже существует.');
  const salt = randomBytes(16).toString('hex');
  const digest = scryptSync(password, salt, 64).toString('hex');
  db.prepare('INSERT INTO accounts VALUES (?,?,?,?,?,?,?)').run(login, name.trim(), role,
    role === 'regional' ? region : null, role === 'employee' ? branch : null, salt, digest);
}

export function hasAdministrator(db) {
  return Boolean(db.prepare("SELECT 1 FROM accounts WHERE role='admin'").get());
}

export function seedAccounts(db, demo, password) {
  if (demo) {
    const branch = db.prepare("SELECT id,region FROM branches WHERE name='ОПС Кедровое'").get();
    for (const [role, name] of Object.entries(roles)) {
      if (!db.prepare('SELECT 1 FROM accounts WHERE login=?').get(role)) {
        createAccount(db, { login: role, password: 'Energy-demo-2026', name, role, branch: branch.id, region: branch.region });
      }
    }
  } else if (!hasAdministrator(db)) {
    if (!password) throw new Error('Для запуска с авторизацией укажите ENERGY_ADMIN_PASSWORD.');
    createAccount(db, { login: 'admin', name: 'Администратор', password, role: 'admin' });
  }
}

function cookie(req, cookieName) {
  return (req.headers.cookie ?? '').split(';').map(item => item.trim())
    .find(item => item.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
}

export function readAccount(db, req, cookieName) {
  const token = cookie(req, cookieName);
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  return db.prepare(`SELECT a.login,a.name,a.role,a.branch,a.region FROM accounts a
    JOIN login_sessions s ON s.login=a.login WHERE s.token=? AND s.expires>?`).get(tokenHash(token), Date.now()) ?? null;
}

function validLoginPassword(db, login, password) {
  if (typeof login !== 'string' || login.length > 40 || typeof password !== 'string' || password.length > 128) return false;
  const record = db.prepare('SELECT salt,password FROM accounts WHERE login=?').get(login);
  const attempt = scryptSync(password, record?.salt ?? 'energy-placeholder', 64);
  return Boolean(record && timingSafeEqual(attempt, Buffer.from(record.password, 'hex')));
}

export function openSession(db, req, res, { login, password }, secure, cookieName) {
  if (!validLoginPassword(db, login, password)) return false;
  const token = randomBytes(32).toString('hex');
  const old = cookie(req, cookieName);
  if (old) db.prepare('DELETE FROM login_sessions WHERE token=?').run(tokenHash(old));
  db.prepare('DELETE FROM login_sessions WHERE expires<=?').run(Date.now());
  db.prepare('INSERT INTO login_sessions VALUES (?,?,?)').run(tokenHash(token), login, Date.now() + expiresIn);
  res.setHeader('Set-Cookie', cookieName + '=' + token + '; Path=/; SameSite=Strict; HttpOnly; Max-Age=43200' + (secure ? '; Secure' : ''));
  return true;
}

export function closeSession(db, req, res, secure, cookieName) {
  const token = cookie(req, cookieName);
  if (token) db.prepare('DELETE FROM login_sessions WHERE token=?').run(tokenHash(token));
  res.setHeader('Set-Cookie', cookieName + '=; Path=/; SameSite=Strict; HttpOnly; Max-Age=0' + (secure ? '; Secure' : ''));
}

export function changePassword(db, login, { current, password }) {
  if (!validPassword(password) || password === current) throw new Error('Введите новый пароль длиной от 12 до 128 символов.');
  if (!validLoginPassword(db, login, current)) throw new Error('Текущий пароль введён неверно.');
  const salt = randomBytes(16).toString('hex');
  const digest = scryptSync(password, salt, 64).toString('hex');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('UPDATE accounts SET salt=?,password=? WHERE login=?').run(salt, digest, login);
    db.prepare('DELETE FROM login_sessions WHERE login=?').run(login);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function branchScope(db, account) {
  const branches = db.prepare('SELECT id,region FROM branches').all();
  return new Set(branches.filter(branch => account.role === 'employee' ? branch.id === account.branch
    : account.role === 'regional' ? branch.region === account.region : true).map(branch => branch.id));
}
