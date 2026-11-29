import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { saveAccountProfile, initAccountDetails, savePreferences } from './account.mjs';
import { replaceEquipment, saveEquipment } from './equipment.mjs';
import { addWork, initOperations } from './operations.mjs';
import { deliverReminders, smtpTransport } from './reminders.mjs';
import { createAccount, initRoles } from './roles.mjs';
import { openStore } from './store.mjs';

test('SMTP reminders apply consent, send each phase once and skip work on replaced devices', { timeout: 28_000 }, async t => {
  const messages = [];
  const sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let buffer = '';
    let reading = false;
    let lines = [];
    let recipient;
    socket.setEncoding('utf8');
    socket.write('220 localhost Test SMTP\r\n');
    socket.on('data', chunk => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (reading) {
          if (line === '.') {
            messages.push({ recipient, content: lines.join('\n') });
            reading = false;
            lines = [];
            socket.write('250 Message accepted\r\n');
          } else lines.push(line);
        } else if (line.startsWith('RCPT TO:')) {
          recipient = line;
          socket.write('250 Recipient accepted\r\n');
        } else if (line === 'DATA') {
          reading = true;
          socket.write('354 Send data\r\n');
        } else if (line === 'QUIT') socket.end('221 Bye\r\n');
        else socket.write('250 localhost\r\n');
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });

  const db = openStore(':memory:');
  t.after(() => db.close());
  initRoles(db);
  initOperations(db);
  initAccountDetails(db);
  db.exec("INSERT INTO branches (name,region,type,address,area,floors,hours,contact) VALUES ('Тестовое ОПС','Тест','ОПС','Адрес',50,1,'09–17','Инженер')");
  createAccount(db, { login: 'notify-test', password: 'Demo-test-Notify-2026', name: 'Инженер', role: 'employee', branch: 1 });
  saveAccountProfile(db, { login: 'notify-test', name: 'Инженер' }, { fullName: 'Инженер', email: 'recipient@example.test' }, '2026-11-29');
  const prefs = { font: 'system', size: 'normal', theme: 'light', work: false, anomalies: true };
  const asset = { kind: 'heat_meter', name: 'Тестовый теплосчётчик', inventory: 'QA-001', installed: '2026-05-01' };
  const device = saveEquipment(db, 1, asset, 'Демо');
  const task = { branch: 1, kind: 'calibration', title: 'Поверка', due: '2026-11-30', assignee: 'Инженер', notes: '', equipment: device,
    recipient: 'notify-test', reminder_days: 3 };
  assert.throws(() => addWork(db, task), /включёнными письмами/);
  savePreferences(db, 'notify-test', { ...prefs, emailWork: true });
  addWork(db, task);
  const send = smtpTransport({ ENERGY_SMTP_HOST: '127.0.0.1', ENERGY_SMTP_PORT: String(server.address().port), ENERGY_SMTP_SECURITY: 'plain',
    ENERGY_SMTP_FROM: 'service@example.test' });
  const upcoming = { now: () => new Date('2026-11-27T09:00:00Z') };
  savePreferences(db, 'notify-test', { ...prefs, emailWork: false });
  await deliverReminders(db, send, upcoming);
  assert.equal(messages.length, 0);
  savePreferences(db, 'notify-test', { ...prefs, emailWork: true });
  await Promise.all([deliverReminders(db, send, upcoming), deliverReminders(db, send, upcoming)]);
  assert.equal(messages.length, 1);
  assert.match(messages[0].recipient, /recipient@example\.test/);
  assert.match(messages[0].content, /Message-ID: <work-[a-f0-9]+@energy-ops\.local>/i);
  assert.ok(db.prepare("SELECT sent_at FROM work_mail WHERE phase='upcoming'").get().sent_at);
  const overdue = { now: () => new Date('2026-12-01T09:00:00Z') };
  await deliverReminders(db, send, overdue);
  await deliverReminders(db, send, overdue);
  assert.equal(messages.length, 2);
  addWork(db, { ...task, title: 'Следующая поверка' });
  replaceEquipment(db, device, { ...asset, name: 'Новый теплосчётчик', date: '2026-10-18', reason: 'Плановая замена' }, 'Демо');
  await deliverReminders(db, send, overdue);
  assert.equal(messages.length, 2);
});
