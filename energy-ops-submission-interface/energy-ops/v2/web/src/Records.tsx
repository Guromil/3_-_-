import { useDeferredValue, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { ArrowDownRight, ArrowLeft, Building2, Check, Search } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, NavLink, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { post, request, requestPage, type Account, type Branch, type Meter, type Reading } from './api';
import { canManage, format, resources } from './Dashboard';
import { BranchPlan } from './BranchPlan';
import { Consumption, Tariffs } from './Consumption';
import { CustomFields, Result, useCatalog, useSave } from './Settings';
import { BranchProfile, useRegions } from './BranchProfile';
import { BranchDocuments, recognize } from './DocumentCenter';
import { Pager } from './Pager';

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

function AddBranch({ onCancel }: { onCancel: () => void }) {
  const navigate = useNavigate();
  const client = useQueryClient();
  const regionRows=useRegions();
  const regions = regionRows.data?.map((entry)=>[entry.id,entry.name] as const) ?? [];
  const catalog = useCatalog();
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
      <label>Тип отделения<select name="typeCode" required defaultValue="">
        <option value="">Выберите тип</option>
        {catalog.data?.entries.filter((entry) => entry.kind === 'building').map((entry) => <option key={entry.code} value={entry.code}>{entry.label}</option>)}
      </select></label>
      <label>Адрес<input name="address" maxLength={160} required /></label>
      <label>Площадь, м²<input name="area" inputMode="decimal" maxLength={13} required /></label>
      <label>Этажей<input name="floors" type="number" min={1} max={24} defaultValue={1} required /></label>
      <label>Режим работы<input name="hours" maxLength={160} required /></label>
      <label>Ответственный<input name="contact" maxLength={160} required /></label>
      <fieldset className="meter-choice">
        <legend>Установленные счётчики</legend>
        <div>{(catalog.data?.entries.filter((e)=>e.kind==='resource').map((e)=>[e.code,e.label])??resources)
          .map(([code,name]) => <label key={code}><input type="checkbox" name="resources" value={code} />{name}</label>)}</div>
      </fieldset>
      {create.error && <p role="alert" className="error branch-actions">{create.error.message}</p>}
      <div className="branch-actions">
        <button className="primary" disabled={create.isPending}>Создать отделение</button>
        <button type="button" className="secondary" onClick={onCancel}>Отмена</button>
      </div>
    </form>
  </section>;
}

function BranchMeters({branch,canEdit}:{branch:Branch;canEdit:boolean}) {
  const meters = useQuery({queryKey:['meters'],queryFn:()=>request<Meter[]>('/meters')});
  const catalog = useCatalog();
  const add = useSave(`/branches/${branch.id}/meters`,['meters','summary','analytics-detail','comparison']);
  const installed = meters.data?.filter((meter)=>meter.branchId===branch.id) ?? [];
  const choices = catalog.data?.entries.filter((item)=>item.kind==='resource' && !installed.some((meter)=>meter.resource===item.code)) ?? [];
  return <section className="panel record-panel">
    <h2>Счётчики отделения</h2>
    {queryNotice(meters.isPending,meters.error,installed.length,'Счётчики пока не добавлены.')}
    {installed.length>0&&<ul className="branch-meter-list">{installed.map((meter)=><li key={meter.id}>{meter.label} ({meter.unit})</li>)}</ul>}
    {canEdit&&meters.isSuccess&&choices.length>0&&<form className="inline-form" onSubmit={(event)=>{
      event.preventDefault();
      add.mutate({resource:new FormData(event.currentTarget).get('resource')});
    }}>
      <label>Добавить ресурс<select name="resource" required defaultValue="">
        <option value="">Выберите ресурс</option>
        {choices.map((item)=><option key={item.code} value={item.code}>{item.label}</option>)}
      </select></label>
      <button className="secondary" disabled={add.isPending}>Добавить счётчик</button>
    </form>}
    <Result error={add.error} saved={add.isSuccess}/>
  </section>;
}

export function Registry({ account, tab = 'overview' }: { account: Account; tab?: 'overview' | 'plan' | 'resources' | 'documents' }) {
  const { branchId } = useParams();

  const [term, setTerm] = useState('');
  const [region, setRegion] = useState('');
  const [type, setType] = useState('');
  const [page, setPage] = useState(0);
  const [adding, setAdding] = useState(false);
  const search = useDeferredValue(term.trim());
  const regions = useRegions();
  const catalog = useCatalog();
  const branches = useQuery({
    queryKey: ['branches', 'registry', search, region, type, page], enabled: !branchId,
    queryFn: () => requestPage<Branch>('/branches', new URLSearchParams({ q: search, region, type }), page),
  });
  const detail = useQuery({
    queryKey: ['branches', 'detail', branchId], enabled: !!branchId,
    queryFn: () => request<Branch>('/branches/' + branchId),
  });
  const filtered = branches.data?.rows ?? [];
  const branch = detail.data;
  if (branchId) {
    return <>
      <Link to="/registry" className="text-link"><ArrowLeft size={16} /> В реестр</Link>
      {queryNotice(detail.isPending, detail.error, branch ? 1 : 0, 'Отделение недоступно.')}
      {branch && <>
        <div className="page-heading"><div><h1>{branch.name}</h1><p>{branch.region}, {branch.code}</p></div>
        </div>
        <nav className="branch-tabs" aria-label="Карточка отделения">
          <NavLink to={`/registry/${branch.id}`} end>Об отделении</NavLink>
          <NavLink to={`/registry/${branch.id}/plan`}>План помещения</NavLink>
          <NavLink to={`/registry/${branch.id}/resources`}>Ресурсы</NavLink>
          <NavLink to={`/registry/${branch.id}/documents`}>Документы</NavLink>
        </nav>
        {tab==='plan'&&<BranchPlan key={branch.id} branch={branch} canEdit={canManage(account)} />}
        {tab==='resources'&&<div className="section-stack">
          <details className="panel record-panel resource-settings"><summary>Счётчики и тарифы</summary>
            <div className="section-stack"><BranchMeters branch={branch} canEdit={canManage(account)} />
              <Tariffs branch={branch} canEdit={canManage(account)} /></div>
          </details>
          <Consumption key={branch.id} branch={branch} />
        </div>}
        {tab==='documents'&&<BranchDocuments key={branch.id} branch={branch} canEdit={canManage(account)} />}
        {tab==='overview'&&<div className="section-stack">
        <section className="panel record-panel">
          <h2>Карточка отделения</h2>
          <dl className="fact-grid branch-facts">
            <div><dt>Адрес</dt><dd>{branch.address}</dd></div><div><dt>Тип</dt><dd>{branch.type}</dd></div>
            <div><dt>Площадь</dt><dd>{format(Number(branch.area), 2)} м²</dd></div>
            <div><dt>Этажность</dt><dd>{branch.floors}</dd></div>
            <div><dt>Режим работы</dt><dd>{branch.hours}</dd></div><div><dt>Ответственный</dt><dd>{branch.contact}</dd></div>
          </dl>
          <div className="inline-actions branch-quick-links">
            <Link className="text-link" to={`/readings?branch=${branch.id}`}>Показания отделения <ArrowDownRight size={17} /></Link>
            <Link className="text-link" to={`/reconciliation?branch=${branch.id}`}>Сверить квитанцию</Link>
            <Link className="text-link" to={`/analytics?branch=${branch.id}`}>Проверить аномалии</Link>
          </div>
        </section>
        <CustomFields key={branch.id} branch={branch} canEdit={canManage(account)} />
        <BranchProfile key={branch.id} branch={branch} account={account} />
        </div>}
      </>}
    </>;
  }
  return <>
    <div className="page-heading"><div><h1>Реестр отделений</h1><p>Карточки объектов в вашей области доступа</p></div>
      {canManage(account) && !adding && <button className="primary" onClick={() => setAdding(true)}>Добавить отделение</button>}
    </div>
    {adding && <AddBranch onCancel={() => setAdding(false)} />}
    <div className="filter-band">
      <label><Search size={16} aria-hidden="true" /> Поиск<input value={term} onChange={(event) => { setTerm(event.target.value); setPage(0); }} maxLength={160} placeholder="ОПС, адрес или код" /></label>
      <label>Регион<select value={region} onChange={(event) => { setRegion(event.target.value); setPage(0); }}>
        <option value="">Все регионы</option>
        {regions.data?.map(({id,name}) => <option key={id} value={id}>{name}</option>)}
      </select></label>
      <label>Тип<select value={type} onChange={(event) => { setType(event.target.value); setPage(0); }}>
        <option value="">Все типы</option>
        {catalog.data?.entries.filter((entry) => entry.kind === 'building').map(({code,label}) => <option key={code} value={code}>{label}</option>)}
      </select></label>
    </div>
    {queryNotice(branches.isPending, branches.error, filtered.length, 'Отделения не найдены. Попробуйте изменить фильтры.')}
    {filtered.length > 0 && <div className="panel table-wrap" role="region" aria-label="Отделения" tabIndex={0}>
      <table><thead><tr><th>Отделение</th><th>Регион</th><th>Адрес</th><th>Площадь</th></tr></thead>
        <tbody>{filtered.map((entry) => <tr key={entry.id}><td><Link className="text-link" to={`/registry/${entry.id}`}><Building2 size={16} />{entry.name}</Link><small>{entry.code}, {entry.type}</small></td>
          <td>{entry.region}</td><td>{entry.address}</td><td>{format(Number(entry.area), 2)} м²</td></tr>)}</tbody></table>
    </div>}
    <Pager page={page} more={branches.data?.more ?? false} pending={branches.isPending} onChange={setPage} />
  </>;
}

export function Readings({ account }: { account: Account }) {
  const location = useLocation();
  const [params,setParams] = useSearchParams();
  const branch = params.get('branch');
  const [page,setPage]=useState(0);
  const [formOpen,setFormOpen]=useState(location.hash==='#new-reading');
  const canWrite = account.role !== 'director';
  const [meterID, setMeterID] = useState('');
  const [receipt, setReceipt] = useState('');
  const [value,setValue]=useState('');
  const [photoFile,setPhotoFile]=useState<File|null>(null);
  const client = useQueryClient();
  const meters = useQuery({ queryKey: ['meters'], queryFn: () => request<Meter[]>('/meters') });
  const readings = useQuery({
    queryKey: ['readings', params.toString(), page],
    queryFn: () => requestPage<Reading>('/readings',params,page),
  });
  const save = useMutation({
    mutationFn: (value: { meterId: number; day: string; value: string }) => request<{ created: boolean }>('/readings', post(value)),
    onSuccess: ({ created }) => {
      setReceipt(created ? 'Показание сохранено.' : 'Такое показание уже есть в журнале.');
      void client.invalidateQueries({ queryKey: ['readings'] });
      void client.invalidateQueries({ queryKey: ['meters'] });
      void client.invalidateQueries({ queryKey: ['summary'] });
      void client.invalidateQueries({ queryKey: ['consumption'] });
      void client.invalidateQueries({ queryKey: ['my-readings'] });
      void client.invalidateQueries({ queryKey: ['comparison'] });
      void client.invalidateQueries({ queryKey: ['report'] });
      void client.invalidateQueries({ queryKey: ['analytics-detail'] });
    },
  });
  const photo=useMutation({
    mutationFn:({file,receipt}:{file:File;receipt:boolean})=>recognize(file,receipt),
    onSuccess:(result)=>{if(result.value)setValue(result.value);},
  });
  useEffect(() => {
    if (location.hash === '#new-reading') setFormOpen(true);
  }, [location.hash]);
  useEffect(() => {
    if (formOpen && location.hash === '#new-reading') document.getElementById('reading-meter')?.focus();
  }, [formOpen, location.hash, meters.isSuccess]);
  const available = (meters.data ?? []).filter((meter) => !branch || String(meter.branchId) === branch);
  const selected = available.find((meter) => String(meter.id) === meterID);
  const rows = readings.data?.rows ?? [];
  const catalog=useCatalog();
  const readingBranches=useQuery({ queryKey:['branches'], queryFn:()=>request<Branch[]>('/branches') });
  function applyFilters(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const search = new URLSearchParams();
    for (const [key,value] of new FormData(event.currentTarget)) if (value) search.set(key,String(value));
    setPage(0);
    setParams(search);
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setReceipt('');
    const values = new FormData(event.currentTarget);
    save.mutate({ meterId: Number(meterID), day: String(values.get('day')), value: String(values.get('value')).trim().replace(',', '.') });
  }
  return <>
    <div className="page-heading"><div><h1>Показания</h1><p>Журнал замеров по счётчикам отделений</p></div>
    </div>
    {canWrite && <details className="panel reading-entry" id="new-reading" open={formOpen} onToggle={event => setFormOpen(event.currentTarget.open)}>
      <summary>Внести показание</summary>
      <div className="record-panel">
      {queryNotice(meters.isPending, meters.error, available.length, 'Для выбранных отделений нет доступных счётчиков.')}
      {available.length > 0 && <form onSubmit={submit} className="inline-form reading-form">
        <label>Счётчик<select id="reading-meter" value={selected ? meterID : ''} required onChange={(event) => {
          setMeterID(event.target.value);
          setReceipt('');
          save.reset();
        }}>
          <option value="">Выберите счётчик</option>
          {available.map((meter) => <option key={meter.id} value={meter.id}>{meter.branch}, {meter.label}</option>)}
        </select></label>
        <label>Дата<input type="date" name="day" required /></label>
        <label>Показание<input name="value" inputMode="decimal" required maxLength={21} value={value} onChange={(e)=>setValue(e.target.value)} /></label>
        <button className="primary" disabled={save.isPending}>Сохранить</button>
      </form>}
      {available.length>0&&<details className="history-row"><summary>Распознать по фото</summary>
        <div className="inline-form">
          <label>Сделать снимок<input type="file" accept="image/jpeg,image/png,image/webp" capture="environment" disabled={photo.isPending}
            onChange={(event)=>{setPhotoFile(event.target.files?.[0]??null);photo.reset();}}/></label>
          <label>Выбрать фото<input type="file" accept="image/jpeg,image/png,image/webp" disabled={photo.isPending}
            onChange={(event)=>{setPhotoFile(event.target.files?.[0]??null);photo.reset();}}/></label>
        </div>
        <div className="inline-form">
          <button type="button" className="secondary" disabled={!photoFile||photo.isPending}
            onClick={()=>{if(photoFile)photo.mutate({file:photoFile,receipt:false});}}>Распознать счётчик</button>
          <button type="button" className="secondary" disabled={!photoFile||photo.isPending}
            onClick={()=>{if(photoFile)photo.mutate({file:photoFile,receipt:true});}}>Распознать квитанцию</button>
        </div>
        {photo.error&&<p className="error" role="alert">{photo.error.message}</p>}
        {photo.isPending&&<p role="status">Распознаём фото…</p>}
        {photo.data&&<p className="muted" role="status">{photo.data.value?'Проверьте значение перед сохранением.':'Текущее показание не найдено. Проверьте текст квитанции.'}</p>}
        {photo.data?.text&&<details className="history-row"><summary>Текст квитанции</summary><pre className="recognized-text">{photo.data.text}</pre></details>}
      </details>}
      {selected?.lastValue && selected.lastDay && <p className="muted">Последнее показание — {readingText(selected.lastValue)} {selected.unit} от {dateText(selected.lastDay)}.</p>}
      {save.error && <p role="alert" className="error">{save.error.message}</p>}
      {receipt && <p className="success" role="status"><Check size={18} />{receipt}</p>}
      </div>
    </details>}
    <form className="filter-band filter-wrap" key={params.toString()} onSubmit={applyFilters}>
      <label>Отделение<select name="branch" defaultValue={branch ?? ''}><option value="">Все отделения</option>
        {readingBranches.data?.map(({id,name}) => <option key={id} value={id}>{name}</option>)}</select></label>
      <label>Ресурс<select name="resource" defaultValue={params.get('resource') ?? ''}><option value="">Все ресурсы</option>
        {catalog.data?.entries.filter(({kind}) => kind === 'resource').map(({code,label}) => <option key={code} value={code}>{label}</option>)}</select></label>
      <label>С даты<input type="date" name="from" defaultValue={params.get('from') ?? ''} /></label>
      <label>По дату<input type="date" name="to" defaultValue={params.get('to') ?? ''} /></label>
      <button className="secondary">Применить</button>
    </form>
    {queryNotice(readings.isPending, readings.error, rows.length, 'По этим условиям показания не найдены.')}
    {rows.length > 0 && <div className="panel table-wrap" role="region" aria-label="Журнал показаний" tabIndex={0}>
      <table><thead><tr><th>ОПС</th><th>Счётчик</th><th>Дата</th><th>Показание</th></tr></thead>
        <tbody>{rows.map((entry) => <tr key={entry.meterId + '-' + entry.day}><td>{entry.branch}</td><td>{entry.label}</td>
          <td>{dateText(entry.day)}</td><td>{readingText(entry.value)} {entry.unit}</td></tr>)}</tbody></table>
    </div>}
    <Pager page={page} more={readings.data?.more ?? false} pending={readings.isPending} onChange={setPage} />
  </>;
}
