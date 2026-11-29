import { ChevronDown, ChevronUp } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { post, request, requestPage, type Account, type Branch } from './api';
import { format, resources, rubles } from './Dashboard';
import { useCatalog } from './Settings';
import { usePeriodComparison } from './Analytics';
import { Pager } from './Pager';

type Interval = {
  branchId: number; branch: string; region: string; meterId: number; resource: string;
  name: string; unit: string; from: string; to: string; volume: string; perArea: string; amount: string | null;
  startValue: string; endValue: string; rateKopecks: number | null; rateChange: string | null;
};
type ImportResult = {
  saved: boolean;
  results: { row: number; meterId: number; day: string; value: string; status: string; error?: string }[];
};
type Tariff = { resource: string; name: string; from: string; kopecks: number };
const sortableColumns = [['branch','Отделение'],['to','Период'],['name','Ресурс']] as const;
type SortColumn = typeof sortableColumns[number][0];

export function Consumption({branch}: {branch?: Branch}) {
  const [params, setParams] = useSearchParams();
  const [page,setPage] = useState(0);
  const [sort,setSort] = useState<{column: SortColumn; direction: 'ascending' | 'descending'}>({column:'to',direction:'descending'});
  const branches = useQuery({ queryKey: ['branches'], enabled: !branch, queryFn: () => request<Branch[]>('/branches') });
  const catalog = useCatalog();
  const filters = new URLSearchParams(params);
  if (branch) {
    filters.set('branch',String(branch.id));
    filters.set('whole','1');
    filters.delete('region');
  }
  filters.set('sort', sort.column);
  filters.set('direction', sort.direction);
  const rows = useQuery({ queryKey: ['consumption', filters.toString(), page], queryFn: () => requestPage<Interval>('/consumption',filters,page) });
  const totals = usePeriodComparison(branch,params.get('resource')??'',{from:params.get('from')??'',to:params.get('to')??''});
  const regions = [...new Map((branches.data ?? []).map((item) => [item.regionId, item.region]))];
  const options = catalog.data?.entries.filter((entry) => entry.kind === 'resource');
  const ordered = rows.data?.rows ?? [];
  function sortBy(column: SortColumn) {
    setPage(0);
    setSort((previous) => ({column,direction:previous.column === column
      ? (previous.direction === 'ascending' ? 'descending' : 'ascending')
      : (column === 'to' ? 'descending' : 'ascending')}));
  }
  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const submitted = new URLSearchParams();
    for (const [key,value] of new FormData(event.currentTarget)) if (value) submitted.set(key,String(value));
    setPage(0);
    setParams(submitted);
  }
  return <>
    {branch?<div className="page-heading"><div><h2>Статистика по ресурсам</h2><p>Учитываются интервалы, целиком входящие в выбранные даты.</p></div>
      <Link to={`/readings?branch=${branch.id}`} className="secondary">Журнал показаний</Link></div>:
      <div className="page-heading"><div><h1>Потребление сети</h1><p>Расход между замерами, начисления и данные на м²</p></div>
      </div>}
    <form key={params.toString()} className="filter-band filter-wrap" onSubmit={apply}>
      {!branch&&<><label>Отделение<select name="branch" defaultValue={params.get('branch') ?? ''}><option value="">Все ОПС</option>
        {branches.data?.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label>
      <label>Регион<select name="region" defaultValue={params.get('region') ?? ''}><option value="">Все регионы</option>
        {regions.map(([id,name]) => <option value={id} key={id}>{name}</option>)}</select></label></>}
      <label>Ресурс<select name="resource" defaultValue={params.get('resource') ?? ''}><option value="">Все ресурсы</option>
        {(options?.map(({code,label}) => [code,label]) ?? resources).map(([id,name]) => <option value={id} key={id}>{name}</option>)}</select></label>
      <label>{branch?'С':'Конец периода с'}<input name="from" type="date" defaultValue={params.get('from') ?? ''} /></label>
      <label>{branch?'По':'Конец периода по'}<input name="to" type="date" defaultValue={params.get('to') ?? ''} /></label>
      <button className="secondary">Применить</button>
    </form>
    {totals.data&&totals.data.total!=null&&<section className="panel record-panel">
      <h3>Итог за период</h3>
      <dl className="fact-grid branch-facts">
        <div><dt>Расход</dt><dd>{format(Number(totals.data.total),6)} {totals.data.unit}</dd></div>
        <div><dt>Покрытие показаниями</dt><dd>{totals.data.days} из {totals.data.daysRequested} дней</dd></div>
        <div><dt>Стоимость</dt><dd>{totals.data.cost==null?'Нужен тариф или замер':format(Number(totals.data.cost),2)+' ₽'}</dd></div>
      </dl>
    </section>}
    {totals.error&&<p role="alert" className="error">{totals.error.message}</p>}
    <div className="inline-actions">
      <a className="secondary" href={'/api/v1/export?' + new URLSearchParams({ ...Object.fromEntries(filters), format: 'xlsx' })}>Скачать XLSX</a>
      <a className="secondary" href={'/api/v1/export?' + new URLSearchParams({ ...Object.fromEntries(filters), format: 'csv' })}>Скачать CSV</a>
    </div>
    {rows.isPending && <p className="notice" role="status">Загружаем начисления…</p>}
    {rows.error && <p className="notice error" role="alert">{rows.error.message}</p>}
    {rows.data && <>{ordered.length === 0 ? <p className="notice">По этим условиям расход не найден.</p> :
      <div className="panel table-wrap" role="region" aria-label="Потребление и начисления" tabIndex={0}><table>
        <thead><tr>{sortableColumns.filter(([column])=>!branch||column!=='branch').map(([column,label])=><th scope="col" key={column} aria-sort={sort.column === column ? sort.direction : undefined}>
          <button className="sort-heading" type="button" onClick={()=>sortBy(column)}>{label}
            {sort.column===column&&(sort.direction==='ascending' ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />)}
          </button></th>)}{branch&&<><th>Начальный замер</th><th>Конечный замер</th></>}<th>Расход</th><th>На м²</th>{branch&&<th>Тариф</th>}<th>Стоимость</th></tr></thead>
        <tbody>{ordered.map((item) => <tr key={item.meterId+'-'+item.to}>
          {!branch&&<td><Link to={`/registry/${item.branchId}`}>{item.branch}</Link><small>{item.region}</small></td>}
          <td>{item.from} — {item.to}</td><td>{item.name}</td>
          {branch&&<><td>{format(Number(item.startValue),6)}</td><td>{format(Number(item.endValue),6)}</td></>}
          <td>{format(Number(item.volume),6)} {item.unit}</td><td>{format(Number(item.perArea),6)}</td>
          {branch&&<td>{rubles(item.rateKopecks,2)}</td>}
          <td>{item.amount == null ? item.rateChange ? 'Нужен замер на ' + item.rateChange.split('-').reverse().join('.') : 'Тариф отсутствует' : format(Number(item.amount),2)+' ₽'}</td>
        </tr>)}</tbody></table></div>}
      <Pager page={page} more={rows.data.more} pending={rows.isFetching} onChange={setPage} /></>}
  </>;
}

export function Exchange({ account }: { account: Account }) {
  const [file,setFile] = useState<File | null>(null);
  const client = useQueryClient();
  const importFile = useMutation({
    mutationFn: (commit: boolean) => {
      if (!file) throw new Error('Выберите файл показаний.');
      const query = new URLSearchParams({ filename:file.name,commit:commit?'1':'0' });
      return request<ImportResult>('/import?'+query,{method:'POST',body:file});
    },
    onSuccess: (value) => {
      if (value.saved) for (const key of ['summary','consumption','readings','meters','comparison','report','analytics-detail','my-readings']) {
        void client.invalidateQueries({queryKey:[key]});
      }
    },
  });
  const result = importFile.data;
  const valid = result && !result.saved && result.results.every((row) => row.status !== 'error');
  return <>
    <div className="page-heading"><div><h1>Импорт и выгрузка</h1><p>Показания в CSV и XLSX</p></div>
    </div>
    <div className="feature-grid">
      {account.role!=='director' && <section className="panel record-panel">
        <h2>Импорт показаний</h2>
        <p className="muted">До 2 МБ и 2 000 строк. Проверьте файл перед сохранением.</p>
        <form className="inline-form" onSubmit={(event)=>{event.preventDefault();importFile.mutate(false);}}>
          <label>Файл показаний<input type="file" accept=".csv,.xlsx" required disabled={importFile.isPending}
            onChange={(event)=>{setFile(event.target.files?.[0]??null);importFile.reset();}} /></label>
          <button className="primary" disabled={!file || importFile.isPending}>Проверить файл</button>
        </form>
        {importFile.error && <p className="error" role="alert">{importFile.error.message}</p>}
      </section>}
      <section className="panel record-panel"><h2>Пустой шаблон показаний</h2>
        <div className="inline-actions padded">
          <a className="secondary" href="/api/v1/export?format=xlsx&kind=template">Скачать XLSX</a>
          <a className="secondary" href="/api/v1/export?format=csv&kind=template">Скачать CSV</a>
        </div>
        <h2 className="export-heading">Выгрузка данных</h2>
        <div className="inline-actions padded">
          <a className="secondary" href="/api/v1/export?format=csv&kind=meters">Список счётчиков</a>
          <a className="secondary" href="/api/v1/export?format=xlsx">Потребление XLSX</a>
          <a className="secondary" href="/api/v1/export?format=csv">Потребление CSV</a>
        </div>
      </section>
    </div>
    {result && <section className="panel record-panel">
      <h2>{result.saved ? 'Показания сохранены' : 'Проверка файла'}</h2>
      <p role="status">{result.results.length} строк, ошибок {result.results.filter((row)=>row.status==='error').length}</p>
      <div className="table-wrap" role="region" aria-label="Строки файла" tabIndex={0}><table>
        <thead><tr><th>Строка</th><th>Счётчик</th><th>Дата</th><th>Значение</th><th>Результат</th></tr></thead>
        <tbody>{result.results.map((row)=><tr key={row.row}><td>{row.row}</td><td>{row.meterId || '—'}</td>
          <td>{row.day}</td><td>{row.value}</td><td className={row.error?'error':undefined}>{row.error ?? (row.status==='new'?'Новое':'Уже есть')}</td></tr>)}</tbody>
      </table></div>
      {valid && <div className="inline-actions padded"><button className="primary" disabled={importFile.isPending}
        onClick={()=>importFile.mutate(true)}>Сохранить показания</button></div>}
    </section>}
  </>;
}

export function Tariffs({branch,canEdit}:{branch:Branch;canEdit:boolean}) {
  const client=useQueryClient();
  const catalog=useCatalog();
  const path=`/branches/${branch.id}/tariffs`;
  const tariff=useQuery({queryKey:['tariffs',branch.id],queryFn:()=>request<Tariff[]>(path)});
  const save=useMutation({mutationFn:(body:unknown)=>request(path,post(body)),onSuccess:()=>{
    for (const key of ['tariffs','summary','consumption','comparison','report','analytics-detail']) void client.invalidateQueries({queryKey:[key]});
  }});
  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data=new FormData(event.currentTarget);
    save.mutate({resource:data.get('resource'),from:data.get('from'),kopecks:Math.round(Number(data.get('rate'))*100)});
  }
  return <section className="panel record-panel"><h2>Тарифы региона</h2>
    <p className="muted">{branch.region}</p>
    {canEdit && <form onSubmit={submit} className="inline-form">
      <label>Ресурс<select name="resource" required>{catalog.data?.entries.filter((entry)=>entry.kind==='resource').map((entry)=>
        <option key={entry.code} value={entry.code}>{entry.label}</option>)}</select></label>
      <label>Действует с<input name="from" type="date" required /></label>
      <label>Цена за единицу, ₽<input name="rate" type="number" min={0} max={1000000} step=".01" required /></label>
      <button className="primary" disabled={save.isPending}>Сохранить тариф</button>
    </form>}
    {save.error && <p className="error" role="alert">{save.error.message}</p>}
    {save.isSuccess && <p className="success" role="status">Тариф сохранён.</p>}
    {tariff.error && <p className="error" role="alert">{tariff.error.message}</p>}
    {!!tariff.data?.length && <div className="table-wrap" role="region" aria-label="Тарифы региона" tabIndex={0}>
      <table><thead><tr><th>Ресурс</th><th>Действует с</th><th>За единицу</th></tr></thead><tbody>
        {tariff.data.map((item)=><tr key={item.resource+item.from}><td>{item.name}</td><td>{item.from}</td><td>{format(item.kopecks/100,2)} ₽</td></tr>)}
      </tbody></table>
    </div>}
  </section>;
}
