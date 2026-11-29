import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { CalendarDays } from 'lucide-react';
import { post, request, requestPage, type Account, type Branch, type Work } from './api';
import { canManage } from './Dashboard';
import { Pager } from './Pager';
import { Result, useCatalog, useSave } from './Settings';

const weekdays = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
const dateKey = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const displayDay = (day: string) => new Date(day + 'T00:00:00Z').toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', timeZone: 'UTC' });
const workKeys = ['works', 'work-calendar', 'summary'];

type CalendarDay = { day: string; count: number; overdue: number };

export function WorkCalendar({ account }: { account: Account }) {
  const [params, setParams] = useSearchParams();
  const month = params.get('month') || dateKey().slice(0, 7);
  const selected = params.get('day') ?? '';
  const all = params.get('all') === '1';
  const mine = params.get('mine') === '1';
  const [page, setPage] = useState(0);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<number | null>(null);
  const editable = canManage(account);
  const client = useQueryClient();
  const branches = useQuery({ queryKey: ['branches'], queryFn: () => request<Branch[]>('/branches'), enabled: adding });
  const catalog = useCatalog();
  const filters = new URLSearchParams(all ? {} : { month, day: selected });
  if (mine) filters.set('mine', '1');
  const works = useQuery({ queryKey: ['works', filters.toString(), page], queryFn: () => requestPage<Work>('/work-orders', filters, page) });
  const calendar = useQuery({
    queryKey: ['work-calendar', month, mine], enabled: !all,
    queryFn: () => request<CalendarDay[]>('/work-calendar?' + new URLSearchParams({ month, ...(mine ? { mine: '1' } : {}) })),
  });
  const create = useSave('/work-orders/manual', workKeys);
  const complete = useMutation({
    mutationFn: (work: Work) => request('/work-orders/' + work.id + '/' + (work.completed ? 'reopen' : 'complete'), { method: 'POST' }),
    onSuccess: () => { workKeys.forEach((key) => void client.invalidateQueries({ queryKey: [key] })); },
  });
  const change = useMutation({
    mutationFn: ({ id, due, assignee }: { id: number; due: string; assignee: string }) =>
      request('/work-orders/' + id, { ...post({ due, assignee }), method: 'PATCH' }),
    onSuccess: (_, { due }) => {
      workKeys.forEach((key) => void client.invalidateQueries({ queryKey: [key] }));
      setEditing(null);
      choose(due.slice(0, 7), due);
    },
  });
  const date = new Date(month + '-01T00:00:00Z');
  const offset = (date.getUTCDay() + 6) % 7;
  const count = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  const rows = works.data?.rows ?? [];
  const scheduled = new Map(calendar.data?.map((day) => [day.day, day]));

  function choose(nextMonth: string, day = '', showAll = false) {
    setPage(0);
    setParams({ month: nextMonth, ...(showAll ? { all: '1' } : day ? { day } : {}), ...(mine ? { mine: '1' } : {}) });
  }
  function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    create.mutate({ ...data, branchId: Number(data.branchId) }, { onSuccess: () => {
      setAdding(false);
      const due = String(data.due);
      setPage(0);
      setParams({ month: due.slice(0, 7), day: due });
    } });
  }

  return <>
    <div className="page-heading"><div><h1>Работы</h1><p>Планирование и контроль сроков по отделениям</p></div>
      {editable && <button className="primary" aria-expanded={adding} onClick={() => { create.reset(); setAdding(!adding); }}>
        {adding ? 'Закрыть форму' : 'Назначить работу'}
      </button>}
    </div>
    {adding && editable && <section className="panel record-panel">
      <h2>Новая работа</h2>
      <form className="branch-form" onSubmit={add}>
        <label>Отделение<select name="branchId" required><option value="">Выберите отделение</option>
          {branches.data?.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
        <label>Вид<select name="kind" required><option value="">Выберите вид</option>
          {catalog.data?.entries.filter((item) => item.kind === 'work').map((item) => <option key={item.code} value={item.code}>{item.label}</option>)}</select></label>
        <label>Название<input name="title" required maxLength={160} /></label>
        <label>Срок<input type="date" name="due" required defaultValue={selected || dateKey()} /></label>
        <label>Исполнитель<input name="assignee" required maxLength={160} placeholder="Имя или логин" /></label>
        <label>Повтор<select name="recurrence"><option value="">Без повтора</option><option value="weekly">Раз в неделю</option>
          <option value="monthly">Раз в месяц</option></select></label>
        <label className="full-row">Примечание<textarea name="notes" maxLength={1000} rows={2} /></label>
        <div className="branch-actions"><button className="primary" disabled={create.isPending}>Запланировать</button>
          <Result error={create.error} saved={false} /></div>
      </form>
    </section>}
    <div className="works-layout">
      <section className="panel record-panel works-calendar">
        <h2><CalendarDays size={18} aria-hidden="true" />Календарь</h2>
        <label>Месяц<input type="month" value={month} onChange={(e) => { if (e.target.value) choose(e.target.value); }} /></label>
        {!all && <div className="calendar-grid" aria-label="Дни календаря">
          {weekdays.map((day) => <span className="weekday" key={day}>{day}</span>)}
          {Array.from({ length: offset }, (_, index) => <span key={'empty' + index} />)}
          {Array.from({ length: count }, (_, index) => {
            const day = month + '-' + String(index + 1).padStart(2, '0');
            const jobs = scheduled.get(day);
            return <button type="button" key={day} aria-pressed={day === selected}
              aria-current={day === dateKey() ? 'date' : undefined}
              onClick={() => choose(month, day === selected ? '' : day)} aria-label={displayDay(day) + ', работ: ' + (jobs?.count ?? 0)}>
              {index + 1}{jobs && <small className={jobs.overdue ? 'error' : ''}>{jobs.count}</small>}
            </button>;
          })}
        </div>}
        <label className="checkbox-row"><input type="checkbox" checked={mine} onChange={(event) => {
          const next = new URLSearchParams(params);
          if (event.target.checked) next.set('mine', '1'); else next.delete('mine');
          setPage(0); setParams(next);
        }} />Мои работы</label>
        {calendar.error && <p className="error" role="alert">{calendar.error.message}</p>}
        <button className="secondary" type="button" aria-pressed={all} onClick={() => choose(month, '', !all)}>
          {all ? 'Работы за месяц' : 'Все работы'}
        </button>
      </section>
      <section className="panel record-panel work-agenda" aria-labelledby="work-journal">
        <h2 id="work-journal">{selected ? displayDay(selected) : 'Журнал работ'}</h2>
        {create.isSuccess && <p className="success" role="status">Работа запланирована.</p>}
        {change.isSuccess && <p className="success" role="status">Работа обновлена.</p>}
        {(works.error || complete.error) && <p className="error" role="alert">{(works.error ?? complete.error)?.message}</p>}
        {works.isPending && <p role="status">Загружаем работы…</p>}
        {works.data && !rows.length && <p className="muted">Работ за выбранный период нет.</p>}
        {!!rows.length && <ul className="work-list">
          {rows.map((item) => <li key={item.id} id={'work-' + item.id}>
            <div className="work-summary">
              <div><p className="work-title">{item.title}</p><p className="muted">{item.branch}, {item.kindName}</p></div>
              <span className={'work-status ' + (item.completed ? 'is-done' : item.reminder)}>{item.completed ? 'Выполнена' :
                item.reminder === 'overdue' ? 'Просрочена' : item.reminder === 'upcoming' ? 'В ближайшие 7 дней' : 'Запланирована'}</span>
            </div>
            <p className="work-meta"><strong>{displayDay(item.due)}</strong><span>{item.assignee || 'Исполнитель не назначен'}</span>
              {item.recurrence && <span>{item.recurrence === 'weekly' ? 'Еженедельно' : 'Ежемесячно'}</span>}</p>
            {item.notes && <p className="work-note">{item.notes}</p>}
            {editable && <div className="inline-actions">
              <button className="secondary" disabled={complete.isPending} onClick={() => complete.mutate(item)}>
                {item.completed ? 'Вернуть в план' : 'Отметить выполнение'}
              </button>
              {!item.completed && <button className="secondary" aria-expanded={editing === item.id}
                onClick={() => { setEditing(editing === item.id ? null : item.id); change.reset(); }}>Изменить срок или исполнителя</button>}
            </div>}
            {editing === item.id && <form className="inline-form work-edit" onSubmit={(event) => {
              event.preventDefault();
              const fields = new FormData(event.currentTarget);
              change.mutate({ id: item.id, due: String(fields.get('due')), assignee: String(fields.get('assignee')) });
            }}>
              <label>Срок<input name="due" type="date" defaultValue={item.due} required /></label>
              <label>Исполнитель<input name="assignee" defaultValue={item.assignee} maxLength={160} required /></label>
              <button className="primary" disabled={change.isPending}>Сохранить</button>
              {change.error && <p className="error" role="alert">{change.error.message}</p>}
            </form>}
          </li>)}
        </ul>}
        <Pager page={page} more={works.data?.more ?? false} pending={works.isPending} onChange={setPage} />
      </section>
    </div>
  </>;
}
