import { useState, type FormEvent } from 'react';
import { ChevronDown, CalendarDays, ClipboardCheck, TriangleAlert } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { post, request, type Account, type Alert, type Branch, type Summary } from './api';
import { useCatalog } from './Settings';

export const resources = [
  ['heat', 'Тепло'], ['electric', 'Электроэнергия'], ['water', 'Вода'], ['gas', 'Газ'],
] as const;

export const format = (value: number, digits = 0) => new Intl.NumberFormat('ru-RU', { maximumFractionDigits: digits }).format(value);
export const rubles = (value: number | null, digits = 0) => value == null ? '—' : format(value / 100, digits) + ' ₽';
export const monthText = (value: string) => new Intl.DateTimeFormat('ru-RU', {
  month: 'long', year: 'numeric', timeZone: 'UTC',
}).format(new Date(value + '-01T00:00:00Z')).replace(/\sг\.$/, '');
export const canManage = (account: Account) => ['admin', 'operations', 'regional'].includes(account.role);

function Trend({ data }: { data: Summary }) {
  const max = Math.max(1, ...data.trend.map((point) => point.volume ?? 0));
  const unit = data.unit;
  return <section className="panel trend" aria-labelledby="trend-title">
    <div className="panel-heading"><div><h2 id="trend-title">Динамика потребления</h2><p>Полные месяцы, {unit}</p></div></div>
    <ul className="chart" aria-label="Расход по месяцам">
      {data.trend.map((point) => <li key={point.month} className={point.month === data.month ? 'current' : ''}>
        <div className="chart-column">
          <span className="chart-value">{point.volume == null ? '—' : format(point.volume, 1)}</span>
          <span className="chart-bar" aria-hidden="true" style={{ '--bar-height': `${(point.volume ?? 0) / max * 92}px` } as React.CSSProperties} />
        </div>
        <span className="chart-month" title={monthText(point.month)}>{monthText(point.month).split(' ')[0].slice(0, 3)}</span>
      </li>)}
    </ul>
  </section>;
}

function AlertDetail({ alert, data, account }: { alert: Alert; data: Summary; account: Account }) {
  const client = useQueryClient();
  const [work, setWork] = useState<{ id: number; due: string } | null>(null);
  const create = useMutation({
    mutationFn: (schedule: { due: string; assignee: string }) => request<{ id: number; due: string }>('/work-orders', post({
      branchId: alert.branchId, resource: data.resource, month: data.month, ...schedule,
    })),
    onSuccess: ({ id, due }) => {
      setWork({ id, due });
      void client.invalidateQueries({ queryKey: ['work-calendar'] });
      void client.invalidateQueries({ queryKey: ['summary'] });
      void client.invalidateQueries({ queryKey: ['works'] });
    },
  });
  function schedule(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    create.mutate({ due: String(fields.get('due')), assignee: String(fields.get('assignee')) });
  }
  const check = ({
    heat: 'Измерьте температуру в помещениях. Проверьте тамбур, открытые окна и режим отопления.',
    electric: 'Сверьте часы работы освещения, отопительных приборов и вентиляции с графиком отделения.',
    water: 'Снимите показания при закрытых кранах и проверьте арматуру санузлов на утечки.',
    gas: 'Сверьте показания и график работы оборудования. Передайте отклонение ответственному за газовое хозяйство.',
  } as Record<string, string>)[data.resource] ?? 'Сверьте показания и режим работы оборудования.';
  return <div className="alert-detail">
    <dl className="fact-grid">
      <div><dt>Факт</dt><dd>{format(alert.actual, 3)} {data.unit}</dd></div>
      <div><dt>Ориентир</dt><dd>{format(alert.baseline, 3)} {data.unit}</dd></div>
      <div><dt>Порог сигнала</dt><dd>{format(alert.threshold, 3)} {data.unit}</dd></div>
      <div><dt>Сопоставимые ОПС</dt><dd>{alert.peers}</dd></div>
    </dl>
    <p>{check}</p>
    <p className="muted">Сценарий экономии при устранении 35% превышения — <strong>{rubles(alert.savingsKopecks, 2)}</strong>.</p>
    {work ? <Link to={'/works?month=' + work.due.slice(0,7) + '&day=' + work.due + '#work-' + work.id} className="text-link">Проверка в журнале работ </Link>
      : canManage(account) && <form className="inline-form" onSubmit={schedule}>
        <label>Срок проверки<input type="date" name="due" required /></label>
        <label>Исполнитель<input name="assignee" required maxLength={160} /></label>
        <button className="primary" disabled={create.isPending}>Запланировать проверку</button>
      </form>}
    {create.error && <p role="alert" className="error">{create.error.message}</p>}
  </div>;
}

export function Dashboard({ account,showAlerts=true,showWork=true }: { account: Account;showAlerts?:boolean;showWork?:boolean }) {
  const [params, setParams] = useSearchParams();
  const month = params.get('month') ?? '2026-10';
  const resource = params.get('resource') ?? 'heat';
  const region = params.get('region') ?? '';
  const catalog=useCatalog();
  const available=catalog.data?.entries.filter((entry)=>entry.kind==='resource').map((entry)=>[entry.code,entry.label])??resources;
  const branches = useQuery({ queryKey: ['branches'], queryFn: () => request<Branch[]>('/branches') });
  const regionOptions = [...new Map(branches.data?.map((branch) => [branch.regionId, branch.region]) ?? [])];
  const summary = useQuery({
    queryKey: ['summary', month, resource, region],
    queryFn: () => request<Summary>('/summary?' + new URLSearchParams({ month, resource, region })),
  });
  const data = summary.data;
  function update(name: string, value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(name, value);
    else if (name === 'region') next.delete(name);
    else return;
    setParams(next, { replace: true });
  }
  return <>
    <div className="page-heading">
      <div><h1>{account.role === 'employee' ? 'Моё отделение' : 'Обзор сети'}</h1>
        <p>Потребление и эксплуатация отделений почтовой связи</p></div>
    </div>
    <div className="filter-band">
      <label><CalendarDays size={16} aria-hidden="true" /> Месяц<input aria-label="Месяц" type="month" min="2000-01" max="2100-12" value={month} onChange={(e) => update('month', e.target.value)} /></label>
      {account.role !== 'employee' && <label>Регион<select value={region} onChange={(e) => update('region', e.target.value)}>
        <option value="">Все регионы</option>
        {regionOptions.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </select></label>}
      <label>Ресурс<select value={resource} onChange={(e) => update('resource', e.target.value)}>
        {available.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
      </select></label>
    </div>
    {summary.isPending && <div className="notice" role="status">Загружаем сводку…</div>}
    {summary.error && <div className="notice"><p role="alert">{summary.error.message}</p><button className="secondary" onClick={() => void summary.refetch()}>Обновить сводку</button></div>}
    {data && <>
      <section className="metrics" aria-label="Показатели месяца">
        <div><span>Начисления за месяц</span><strong>{rubles(data.costKopecks, 2)}</strong>
          <small>{data.priced} из {data.applicable} ОПС с тарифом и замерами</small></div>
        <div><span>Полные показания</span><strong>{data.complete}<em> / {data.applicable}</em></strong>
          <small>{data.branches} ОПС в выбранной области</small></div>
        <div><span>Отклонения</span><strong className={data.alerts.length ? 'warning-text' : ''}>{data.alerts.length}</strong>
          <small>{monthText(data.month)}</small></div>
        <div><span>Открытые работы</span><strong>{data.openWork}</strong>
          {showWork&&<Link to="/works?all=1">
            {data.overdueWork||data.upcomingWork?`Просрочено: ${data.overdueWork}, на неделе: ${data.upcomingWork}`:'Перейти к работам'}
            </Link>}</div>
      </section>
      {showAlerts&&<section className="panel alerts" aria-labelledby="alerts-title">
        <div className="panel-heading"><div><h2 id="alerts-title"><TriangleAlert size={20} aria-hidden="true" /> Приоритетные отклонения</h2>
          <p>Сигналы по сопоставимым отделениям с полными измерениями</p></div></div>
        {data.alerts.length === 0 ? <p className="empty">{data.rated
          ? `Отклонений нет среди ${data.rated} сопоставимых ОПС.`
          : 'Для расчёта сигналов нужны полные замеры и сопоставимые отделения.'}</p>
          : data.alerts.map((alert) => <details key={`${data.month}-${data.resource}-${alert.branchId}`} className="alert-row">
            <summary><span><strong>{alert.name}</strong><small>{alert.region}</small></span>
              <span className="deviation">+{format(alert.deviation, 1)}%</span>
              <span className="cost">{rubles(alert.excessKopecks, 2)}<small>Стоимость превышения</small></span>
              <ChevronDown size={17} aria-hidden="true" /></summary>
            <AlertDetail alert={alert} data={data} account={account} />
          </details>)}
      </section>}
      <div className="overview-grid">
        <Trend data={data} />
        <section className="panel brief" aria-labelledby="brief-title">
          <ClipboardCheck size={23} aria-hidden="true" />
          <h2 id="brief-title">Качество данных</h2>
          <p>{data.applicable === 0 ? 'У выбранных отделений нет приборов этого ресурса.' :
            data.complete === data.applicable ? 'Все приборы выбранного ресурса имеют замеры на границах месяца.' :
              `Для ${data.applicable - data.complete} ОПС нужны замеры на границах месяца.`}</p>
          <Link className="text-link" to="/readings">Открыть журнал показаний </Link>
        </section>
      </div>
    </>}
  </>;
}
