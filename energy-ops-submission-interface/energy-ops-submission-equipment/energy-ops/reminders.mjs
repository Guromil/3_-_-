import { createHash } from 'node:crypto';
import nodemailer from 'nodemailer';
import { moscowDay, validMailAddress } from './operations.mjs';

const lease = 90_000;
const retry = 3_600_000;
const minutes = 5 * 60_000;

export function smtpTransport(env) {
  if (!env.ENERGY_SMTP_HOST) return null;
  const host = env.ENERGY_SMTP_HOST.trim();
  const security = env.ENERGY_SMTP_SECURITY || 'starttls';
  const port = Number(env.ENERGY_SMTP_PORT || (security === 'tls' ? 465 : 587));
  const from = env.ENERGY_SMTP_FROM?.trim();
  const user = env.ENERGY_SMTP_USER;
  const pass = env.ENERGY_SMTP_PASSWORD;
  const loopback = ['127.0.0.1', '::1'].includes(host);
  if (!host || !['tls', 'starttls', 'plain'].includes(security) || !Number.isInteger(port) || port < 1 || port > 65535 ||
      !validMailAddress(from) || Boolean(user) !== Boolean(pass) || (security === 'plain' && (!loopback || user))) {
    throw new Error('Проверьте переменные ENERGY_SMTP_HOST, PORT, SECURITY, FROM и учётные данные SMTP.');
  }
  const transport = nodemailer.createTransport({ host, port, secure: security === 'tls', requireTLS: security === 'starttls',
    ignoreTLS: security === 'plain', auth: user ? { user, pass } : undefined,
    connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000, disableFileAccess: true, disableUrlAccess: true });
  return async (message, signal) => {
    const { accepted } = await transport.sendMail({ ...message, from, signal });
    if (!accepted.length) throw new Error('SMTP не принял письмо.');
  };
}

const eligible = `SELECT w.id,w.title,w.due,b.name AS branch_name,e.name AS equipment_name,d.recipient,d.reminder_days,
  json_extract(p.profile,'$.email') AS email FROM work_orders w JOIN branches b ON b.id=w.branch
  JOIN work_details d ON d.work=w.id JOIN accounts a ON a.login=d.recipient JOIN account_details p ON p.login=a.login
  LEFT JOIN equipment e ON e.id=d.equipment WHERE w.completed IS NULL AND e.retired IS NULL
  AND json_extract(p.preferences,'$.emailWork')=1
  AND (a.role NOT IN ('employee','regional') OR (a.role='employee' AND a.branch=b.id) OR (a.role='regional' AND a.region=b.region))`;

export async function deliverReminders(db, send, { now = () => new Date() } = {}) {
  const pending = db.prepare(`${eligible} ORDER BY w.due,w.id`).all();
  const refresh = db.prepare(`${eligible} AND w.id=?`);
  const reserve = db.prepare(`INSERT INTO work_mail (work,recipient,due,phase,attempts,ready_at) VALUES (?,?,?,?,1,?)
    ON CONFLICT(work,recipient,due,phase) DO UPDATE SET attempts=work_mail.attempts+1,ready_at=excluded.ready_at,error_code=NULL
    WHERE work_mail.sent_at IS NULL AND work_mail.attempts<3 AND work_mail.ready_at<=?`);
  const update = db.prepare('UPDATE work_mail SET ready_at=?,sent_at=?,error_code=? WHERE work=? AND recipient=? AND due=? AND phase=?');
  let processed = 0;
  for (const candidate of pending) {
    if (processed >= 20) break;
    const work = refresh.get(candidate.id);
    if (!work || !validMailAddress(work.email)) continue;
    const clock = now();
    const distance = (Date.parse(work.due) - Date.parse(moscowDay(clock))) / 86_400_000;
    if (distance > work.reminder_days) continue;
    const phase = distance < 0 ? 'overdue' : 'upcoming';
    const key = [work.id, work.recipient, work.due, phase];
    const reservation = reserve.run(...key, +clock + lease, +clock);
    if (!reservation.changes) continue;
    processed++;
    const hash = createHash('sha256').update(key.join('|')).digest('hex').slice(0, 24);
    const title = phase === 'overdue' ? 'Работа просрочена' : 'Приближается срок работы';
    const text = [title, `Работа — ${work.title}`, `Отделение — ${work.branch_name}`,
      ...(work.equipment_name ? [`Оборудование — ${work.equipment_name}`] : []), `Срок — ${work.due.split('-').reverse().join('.')}`,
      'Откройте раздел «Эксплуатация» энергосервиса, чтобы проверить статус.'].join('\n');
    try {
      await send({ to: { address: work.email, name: '' }, subject: title + ' · Энергоэффективность ОПС', text,
        messageId: '<work-' + hash + '@energy-ops.local>' }, AbortSignal.timeout(45_000));
      update.run(+now(), +now(), null, ...key);
    } catch (error) {
      // Store a bounded error code. SMTP responses can contain addresses or credentials.
      const code = typeof error.code === 'string' && /^[A-Z0-9_]{1,30}$/.test(error.code) ? error.code : 'SMTP_ERROR';
      update.run(+now() + retry, null, code, ...key);
    }
  }
}

export function startReminders(db, send) {
  if (!send) return;
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try { await deliverReminders(db, send); }
    catch { console.error('Не удалось обработать очередь почтовых напоминаний.'); }
    finally { running = false; }
  };
  setInterval(run, minutes).unref();
  run();
}
