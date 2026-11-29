import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { ArrowDownRight, ArrowLeft, Building2, Check, Search } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { post, request, type Account, type Branch, type Meter, type Reading, type Work } from './api';
import { canManage, format, resources } from './Dashboard';

function queryNotice(pending: boolean, error: Error | null, count: number, empty: string): ReactNode {
  if (error) return <p className="notice error" role="alert">{error.message}</p>;
  if (pending) return <p className="notice" role="status">Загружаем данные…</p>;
  if (count === 0) return <p className="notice">{empty}</p>;
  return null;
}

function dateText(date: string) {
  return date.split('-').reverse().join('.');
}

function readingText(value: string) {
  const [whole, fraction = ''] = value.split('.');
  const significant = fraction.replace(/0+$/, '');
  const integer = new Intl.NumberFormat('ru-RU').format(BigInt(whole));
  return significant ? integer + ',' + significant : integer;
}

function AddBranch({ list, onCancel }: { list: Branch[]; onCancel: () => void }) {
  const navigate = useNavigate();
  const client = useQueryClient();
  const regions = [...new Map(list.map((entry) => [entry.regionId, entry.region]))];
  const create = useMutation({
    mutationFn: (value: unknown) => request<{ id: number }>('/branches',post(value)),
    onSuccess: async ({ id }) => {
      await client.invalidateQueries({ queryKey: ['branches'] });
      void client.invalidateQueries({ queryKey: ['meters'] });
      void client.invalidateQueries({ queryKey: ['summary'] });
      onCancel();
      navigate(`/registry/${id}`);
    },
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const fields = Object.fromEntries(data);
    create.mutate({ ...fields, regionId: Number(fields.regionId), floors: Number(fields.floors),
      area: String(fields.area).trim().replace(',', '.'), resources: data.getAll('resources') });
  }
  return <section className="panel record-panel" aria-labelledby="branch-form-title">
    <h2 id="branch-form-title">Новое отделение</h2>
    <form className="branch-form" onSubmit={submit}>
      <label>Название<input name="name" maxLength={160} required /></label>
      <label>Код ОПС<input name="code" maxLength={32} required placeholder="OPS-101" /></label>
      <label>Регион<select name="regionId" required defaultValue="">
        <option value="">Выберите регион</option>
        {regions.map(([id,name]) => <option key={id} value={id}>{name}</option>)}
      </select></label>
      <label>Тип отделения<input name="type" maxLength={160} required /></label>
      <label>Адрес<input name="address" maxLength={160} required /></label>
      <label>Площадь, м²<input name="area" inputMode="decimal" maxLength={13} required /></label>
      <label>Этажей<input name="floors" type="number" min={1} max={24} defaultValue={1} required /></label>
      <label>Режим работы<input name="hours" maxLength={160} required /></label>
      <label>Ответственный<input name="contact" maxLength={160} required /></label>
      <fieldset className="meter-choice">
        <legend>Установленные счётчики</legend>
        <div>{resources.map(([code,name]) => <label key={code}><input type="checkbox" name="resources" value={code} />{name}</label>)}</div>
      </fieldset>
      {create.error && <p role="alert" className="error branch-actions">{create.error.message}</p>}
      <div className="branch-actions">
        <button className="primary" disabled={create.isPending}>Создать отделение</button>
        <button type="button" className="secondary" onClick={onCancel}>Отмена</button>
      </div>
    </form>
  </section>;
}

export function Registry({ account }: { account: Account }) {
  const { branchId } = useParams();
  const branches = useQuery({ queryKey: ['branches'], queryFn: () => request<Branch[]>('/branches') });
  const [term, setTerm] = useState('');
  const [region, setRegion] = useState('');
  const [type, setType] = useState('');
  const [adding, setAdding] = useState(false);
  const list = branches.data ?? [];
  const filtered = list.filter((branch) => (!region || branch.region === region) && (!type || branch.type === type)
    && (branch.name + ' ' + branch.code + ' ' + branch.address).toLocaleLowerCase('ru').includes(term.trim().toLocaleLowerCase('ru')));
  const branch = list.find((entry) => String(entry.id) === branchId);
  if (branchId) {
    return <>
      <Link to="/registry" className="text-link"><ArrowLeft size={16} /> В реестр</Link>
      {queryNotice(branches.isPending, branches.error, branch ? 1 : 0, 'Отделение недоступно.')}
      {branch && <>
        <div className="page-heading"><div><h1>{branch.name}</h1><p>{branch.region} · {branch.code}</p></div></div>
        <section className="panel record-panel">
          <h2>Карточка отделения</h2>
          <dl className="fact-grid branch-facts">
            <div><dt>Адрес</dt><dd>{branch.address}</dd></div><div><dt>Тип</dt><dd>{branch.type}</dd></div>
            <div><dt>Площадь</dt><dd>{format(Number(branch.area), 2)} м²</dd></div>
            <div><dt>Этажность</dt><dd>{branch.floors}</dd></div>
            <div><dt>Режим работы</dt><dd>{branch.hours}</dd></div><div><dt>Ответственный</dt><dd>{branch.contact}</dd></div>
          </dl>
          <Link className="text-link" to={`/readings?branch=${branch.id}`}>Показания отделения <ArrowDownRight size={17} /></Link>
        </section>
      </>}
    </>;
  }
  return <>
    <div className="page-heading"><div><h1>Реестр отделений</h1><p>Карточки объектов в вашей области доступа</p></div>
      {canManage(account) && list.length > 0 && !adding && <button className="primary" onClick={() => setAdding(true)}>Добавить отделение</button>}
    </div>
    {adding && <AddBranch list={list} onCancel={() => setAdding(false)} />}
    <div className="filter-band">
      <label><Search size={16} aria-hidden="true" /> Поиск<input value={term} onChange={(event) => setTerm(event.target.value)} placeholder="ОПС, адрес или код" /></label>
      <label>Регион<select value={region} onChange={(event) => setRegion(event.target.value)}>
        <option value="">Все регионы</option>
        {[...new Set(list.map((entry) => entry.region))].sort().map((name) => <option key={name}>{name}</option>)}
      </select></label>
      <label>Тип<select value={type} onChange={(event) => setType(event.target.value)}>
        <option value="">Все типы</option>
        {[...new Set(list.map((entry) => entry.type))].sort().map((name) => <option key={name}>{name}</option>)}
      </select></label>
    </div>
    {queryNotice(branches.isPending, branches.error, filtered.length, 'Отделения не найдены. Попробуйте изменить фильтры.')}
    {filtered.length > 0 && <div className="panel table-wrap" role="region" aria-label="Отделения" tabIndex={0}>
      <table><thead><tr><th>Отделение</th><th>Регион</th><th>Адрес</th><th>Площадь</th></tr></thead>
        <tbody>{filtered.map((entry) => <tr key={entry.id}><td><Link className="text-link" to={`/registry/${entry.id}`}><Building2 size={16} />{entry.name}</Link><small>{entry.code} · {entry.type}</small></td>
          <td>{entry.region}</td><td>{entry.address}</td><td>{format(Number(entry.area), 2)} м²</td></tr>)}</tbody></table>
    </div>}
  </>;
}

export function Readings({ account }: { account: Account }) {
  const location = useLocation();
  const branch = new URLSearchParams(location.search).get('branch');
  const canWrite = account.role !== 'director';
  const [meterID, setMeterID] = useState('');
  const [receipt, setReceipt] = useState('');
  const client = useQueryClient();
  const meters = useQuery({ queryKey: ['meters'], queryFn: () => request<Meter[]>('/meters') });
  const readings = useQuery({
    queryKey: ['readings', branch],
    queryFn: () => request<Reading[]>('/readings' + (branch ? '?' + new URLSearchParams({ branch }) : '')),
  });
  const save = useMutation({
    mutationFn: (value: { meterId: number; day: string; value: string }) => request<{ created: boolean }>('/readings', post(value)),
    onSuccess: ({ created }) => {
      setReceipt(created ? 'Показание сохранено.' : 'Такое показание уже есть в журнале.');
      void client.invalidateQueries({ queryKey: ['readings'] });
      void client.invalidateQueries({ queryKey: ['meters'] });
      void client.invalidateQueries({ queryKey: ['summary'] });
    },
  });
  useEffect(() => {
    if (location.hash === '#new-reading') document.getElementById('reading-meter')?.focus();
  }, [location.hash, meters.isSuccess]);
  const available = (meters.data ?? []).filter((meter) => !branch || String(meter.branchId) === branch);
  const selected = available.find((meter) => String(meter.id) === meterID);
  const rows = readings.data ?? [];
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setReceipt('');
    const values = new FormData(event.currentTarget);
    save.mutate({ meterId: Number(meterID), day: String(values.get('day')), value: String(values.get('value')).trim().replace(',', '.') });
  }
  return <>
    <div className="page-heading"><div><h1>Показания</h1><p>Последние 100 записей по доступным отделениям</p></div>
      {branch && <Link className="secondary" to="/readings">Все отделения</Link>}
    </div>
    {canWrite && <section className="panel record-panel" id="new-reading">
      <h2>Внести показание</h2>
      {queryNotice(meters.isPending, meters.error, available.length, 'Для выбранных отделений нет доступных счётчиков.')}
      {available.length > 0 && <form onSubmit={submit} className="inline-form reading-form">
        <label>Счётчик<select id="reading-meter" value={selected ? meterID : ''} required onChange={(event) => {
          setMeterID(event.target.value);
          setReceipt('');
          save.reset();
        }}>
          <option value="">Выберите счётчик</option>
          {available.map((meter) => <option key={meter.id} value={meter.id}>{meter.branch} · {meter.label}</option>)}
        </select></label>
        <label>Дата<input type="date" name="day" required /></label>
        <label>Показание<input name="value" inputMode="decimal" required maxLength={21} /></label>
        <button className="primary" disabled={save.isPending}>Сохранить</button>
      </form>}
      {selected?.lastValue && selected.lastDay && <p className="muted">Последнее показание — {readingText(selected.lastValue)} {selected.unit} от {dateText(selected.lastDay)}.</p>}
      {save.error && <p role="alert" className="error">{save.error.message}</p>}
      {receipt && <p className="success" role="status"><Check size={18} />{receipt}</p>}
    </section>}
    {queryNotice(readings.isPending, readings.error, rows.length, 'В журнале пока нет показаний.')}
    {rows.length > 0 && <div className="panel table-wrap" role="region" aria-label="Журнал показаний" tabIndex={0}>
      <table><thead><tr><th>ОПС</th><th>Счётчик</th><th>Дата</th><th>Показание</th></tr></thead>
        <tbody>{rows.map((entry) => <tr key={entry.meterId + '-' + entry.day}><td>{entry.branch}</td><td>{entry.label}</td>
          <td>{dateText(entry.day)}</td><td>{readingText(entry.value)} {entry.unit}</td></tr>)}</tbody></table>
    </div>}
  </>;
}

export function Works({ account }: { account: Account }) {
  const client = useQueryClient();
  const works = useQuery({ queryKey: ['works'], queryFn: () => request<Work[]>('/work-orders') });
  const complete = useMutation({
    mutationFn: (id: number) => request(`/work-orders/${id}/complete`, { method: 'POST' }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['works'] });
      void client.invalidateQueries({ queryKey: ['summary'] });
    },
  });
  const rows = works.data ?? [];
  return <>
    <div className="page-heading"><div><h1>Работы</h1><p>Проверки, запланированные по отклонениям потребления</p></div></div>
    {complete.error && <p className="notice error" role="alert">{complete.error.message}</p>}
    {queryNotice(works.isPending, works.error, rows.length, 'Проверок пока нет. Запланировать их можно из карточки отклонения.')}
    {rows.length > 0 && <div className="panel table-wrap" role="region" aria-label="Журнал работ" tabIndex={0}>
      <table><thead><tr><th>Работа</th><th>Срок</th><th>Статус</th>{canManage(account) && <th>Действие</th>}</tr></thead>
        <tbody>{rows.map((entry) => <tr key={entry.id}>
          <td><strong>{entry.title}</strong><small>{entry.branch}</small></td><td>{dateText(entry.due)}</td>
          <td>{entry.completed ? <span className="success">Выполнена</span> : 'Запланирована'}</td>
          {canManage(account) && <td>{!entry.completed && <button className="secondary" disabled={complete.isPending} onClick={() => complete.mutate(entry.id)}>Отметить выполнение</button>}</td>}
        </tr>)}</tbody>
      </table>
    </div>}
  </>;
}
