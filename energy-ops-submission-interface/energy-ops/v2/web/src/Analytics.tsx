import { useState, type FormEvent } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { post, request, type Account, type Branch, type Summary } from './api';
import { canManage, format, monthText, resources, rubles } from './Dashboard';
import { Result, useCatalog, useSave } from './Settings';

type Site = {
  branchId:number; name:string; region:string; actual:number|null; perArea:number|null;
  perVisitor:number|null; visitorSource:string; hdd:number|null; baseline:number|null;
  deviation:number|null; rank:number; peers:number; flagged:boolean; applicable:boolean;
  peerIds?:number[];
};
type FullSummary=Summary&{sites:Site[]};
type Detail={site:Site;estimate:number|null;unit:string};
type Context={month:string;hdd:number|null;visitors:number|null;source:string};
type Forecast={baseline:number;scenario:number;savings:number|null;reference:string;unit:string};
type Effect={periods:{months:number;actual:number;baseline:number}[];change:number};
const display=(value:number|null|undefined,digits=3)=>value==null?'—':format(value,digits);
const monthOK=(month:string)=>/^\d{4}-(0[1-9]|1[0-2])$/.test(month);
const numeric=(value:FormDataEntryValue | null)=>value==null||value===''?null:Number(value);

function useChoices() {
  const catalog=useCatalog();
  return catalog.data?.entries.filter((item)=>item.kind==='resource').map((item)=>[item.code,item.label])??resources;
}

function ResourceSelect({resource,onChange}:{resource:string;onChange:(value:string)=>void}) {
  const options=useChoices();
  return <label>Ресурс<select value={resource} onChange={(event)=>onChange(event.target.value)}>
    {options.map(([value,label])=><option key={value} value={value}>{label}</option>)}
  </select></label>;
}

function facts(site:Site,unit:string) {
  return <dl className="fact-grid branch-facts">
    <div><dt>Расход</dt><dd>{display(site.actual)} {unit}</dd></div>
    <div><dt>На м²</dt><dd>{display(site.perArea,5)}</dd></div>
    <div><dt>{site.visitorSource==='operations'?'На операцию':'На посетителя'}</dt><dd>{display(site.perVisitor,6)}</dd></div>
    <div><dt>Ориентир</dt><dd>{display(site.baseline)} {unit}</dd></div>
    <div><dt>Отклонение</dt><dd>{site.deviation==null?'—':display(site.deviation,1)+'%'}</dd></div>
    <div><dt>Сопоставимые ОПС</dt><dd>{site.peers||'—'}</dd></div>
  </dl>;
}

export function Analytics({account}:{account:Account}) {
  const [params,setParams]=useSearchParams();
  const month=params.get('month')??'2026-10';
  const [previous,setPrevious]=useState('2026-09');
  const resource=params.get('resource')??'heat';
  const region=params.get('region')??'';
  const scope=params.get('scope')??'region';
  const id=params.get('branch')??'';
  const [status,setStatus]=useState('all');
  function change(key:string,value:string) {
    const next=new URLSearchParams(params);
    if (value) next.set(key,value);else next.delete(key);
    setParams(next,{replace:true});
  }
  const branches=useQuery({queryKey:['branches'],queryFn:()=>request<Branch[]>('/branches')});
  const regional=[...new Map((branches.data??[]).map((item)=>[item.regionId,item.region]))];
  const current=useQuery({queryKey:['summary',month,resource,region,scope],enabled:monthOK(month),
    queryFn:()=>request<FullSummary>('/summary?'+new URLSearchParams({month,resource,region,scope}))});
  const prior=useQuery({queryKey:['summary',previous,resource,region,scope],enabled:monthOK(previous)&&previous<month,
    queryFn:()=>request<FullSummary>('/summary?'+new URLSearchParams({month:previous,resource,region,scope}))});
  const detail=useQuery({queryKey:['analytics-detail',id,month,resource,scope],enabled:!!id&&monthOK(month),
    queryFn:()=>request<Detail>(`/branches/${id}/analytics/detail?`+new URLSearchParams({month,resource,scope}))});
  const regionSummary=new Map<string,{count:number;complete:number;alerts:number;priced:number;cost:number}>();
  for (const site of current.data?.sites??[]) {
    const item=regionSummary.get(site.region)??{count:0,complete:0,alerts:0,priced:0,cost:0};
    item.count++;
    if(site.actual!=null)item.complete++;
    if(site.flagged)item.alerts++;
    const excess=current.data?.alerts.find((alert)=>alert.branchId===site.branchId)?.excessKopecks;
    if(excess!=null){item.priced++;item.cost+=excess;}
    regionSummary.set(site.region,item);
  }
  const rows=[...(current.data?.sites??[])].sort((left,right)=>Number(right.flagged)-Number(left.flagged)
    || (right.deviation??-Infinity)-(left.deviation??-Infinity));
  const listed=rows.filter((item)=>status==='all'||status==='alerts'&&item.flagged||status==='missing'&&item.applicable&&item.actual==null);
  return <>
    <div className="page-heading"><div><h1>Аналитика потребления</h1><p>Сопоставимые ОПС, качество данных и меры по экономии</p></div>
      <Link className="secondary" to="/compare">Сравнить ОПС и периоды</Link></div>
    <div className="filter-band filter-wrap">
      <label>Месяц<input type="month" value={month} onChange={(e)=>{if(e.target.value)change('month',e.target.value);}}/></label>
      <label>Предыдущий период<input type="month" value={previous} onChange={(e)=>{if(e.target.value)setPrevious(e.target.value);}}/></label>
      <ResourceSelect resource={resource} onChange={(value)=>change('resource',value)}/>
      <label>Регион<select value={region} onChange={(e)=>change('region',e.target.value)}><option value="">Все регионы</option>
        {regional.map(([key,name])=><option key={key} value={key}>{name}</option>)}</select></label>
      <label>Группа аналогов<select value={scope} onChange={(e)=>change('scope',e.target.value)}>
        <option value="region">Регион</option><option value="network">Доступная сеть</option></select></label>
    </div>
    {previous>=month&&<p className="notice">Предыдущий период должен быть раньше выбранного месяца.</p>}
    {(current.error||prior.error)&&<p role="alert" className="error">{(current.error??prior.error)?.message}</p>}
    {current.isPending&&<p role="status" className="notice">Загружаем аналитику…</p>}
    <div className="section-stack">
      {!!regionSummary.size&&<section className="panel record-panel"><h2>Сводка по регионам</h2>
        <div className="table-wrap" role="region" aria-label="Региональные показатели" tabIndex={0}><table>
          <thead><tr><th>Регион</th><th>Полные данные</th><th>Сигналы</th><th>Стоимость превышения</th></tr></thead>
          <tbody>{[...regionSummary].map(([name,r])=><tr key={name}><td>{name}</td><td>{r.complete} из {r.count}</td>
            <td>{r.alerts}</td><td>{rubles(r.priced?r.cost:null,2)}</td></tr>)}</tbody>
        </table></div>
      </section>}
      <section className="panel record-panel">
        <div className="floor-plan-heading"><h2>Отделения</h2><label>Показать<select value={status} onChange={(e)=>setStatus(e.target.value)}>
          <option value="all">Все</option><option value="alerts">С отклонениями</option><option value="missing">С неполными данными</option>
        </select></label></div>
        {current.data&&listed.length===0&&<p className="muted">Отделения по этим условиям не найдены.</p>}
        {!!listed.length&&<div className="table-wrap" tabIndex={0} role="region" aria-label="Сравнение отделений"><table>
          <thead><tr><th>ОПС</th><th>Расход</th><th>На м²</th><th>Отклонение</th><th>Было</th><th>Ранг</th><th>Данные</th></tr></thead>
          <tbody>{listed.map((item)=>{
            const before=prior.data?.sites.find((site)=>site.branchId===item.branchId);
            return <tr key={item.branchId}><td><Link to={'/analytics?'+new URLSearchParams({...Object.fromEntries(params),branch:String(item.branchId)})}>{item.name}</Link>
              <small>{item.region}</small></td><td>{display(item.actual)}</td><td>{display(item.perArea,5)}</td>
              <td>{item.deviation==null?'—':display(item.deviation,1)+'%'}</td><td>{before?.deviation==null?'—':display(before.deviation,1)+'%'}</td>
              <td>{item.rank||'—'}{item.rank>0&&before?.rank&&item.peerIds?.join(',')===before.peerIds?.join(',')?
                <small>Было {before.rank}</small>:null}</td><td>{!item.applicable?'Прибора нет':item.actual==null?'Нужны замеры':item.flagged?'Отклонение':'Полные'}</td>
            </tr>;
          })}</tbody>
        </table></div>}
      </section>
      {id&&detail.error&&<p role="alert" className="notice error">{detail.error.message}</p>}
      {id&&detail.isPending&&<p role="status" className="notice">Загружаем расчёт отделения…</p>}
      {detail.data&&<Assessment key={id+month+resource+scope} record={detail.data} month={month} resource={resource} scope={scope} canEdit={canManage(account)}/>}
    </div>
  </>;
}

function Assessment({record,month,resource,scope,canEdit}:{record:Detail;month:string;resource:string;scope:string;canEdit:boolean}) {
  const {site,estimate,unit}=record;
  const path=`/branches/${site.branchId}`;
  const query=new URLSearchParams({month,resource,scope});
  const ctx=useQuery({queryKey:['analysis-context',site.branchId],queryFn:()=>request<Context[]>(path+'/context')});
  const context=ctx.data?.find((item)=>item.month===month);
  const saveContext=useSave(path+'/context',['analysis-context','summary','analytics-detail','report','comparison'],'PUT');
  const forecast=useMutation({mutationFn:(data:URLSearchParams)=>request<Forecast>(path+'/analytics/forecast?'+data)});
  const effect=useMutation({mutationFn:(data:URLSearchParams)=>request<Effect>(path+'/analytics/effect?'+data)});
  const assistant=useMutation({mutationFn:(question:string)=>request<{answer:string}>(path+'/analytics/assistant?'+query,post({question}))});
  function useForm(event:FormEvent<HTMLFormElement>,run:(data:Map<string,string>)=>void) {
    event.preventDefault();
    run(new Map([...new FormData(event.currentTarget)].map(([key,value])=>[key,String(value)])));
  }
  return <section className="panel record-panel"><h2>{site.name} · {monthText(month)}</h2>
    {facts(site,unit)}
    {estimate!=null&&<p className="notice">Оценочный расход по соседним замерам — {display(estimate)} {unit}. Он не входит в рейтинг и расчёт экономии.</p>}
    {canEdit&&ctx.isSuccess&&<details className="history-row"><summary>Посещаемость и погода</summary>
      <form key={context?.month??'new'} className="branch-form" onSubmit={(e)=>{e.preventDefault();const data=new FormData(e.currentTarget);
        saveContext.mutate({month,hdd:numeric(data.get('hdd')),visitors:numeric(data.get('visitors')),source:data.get('source')});}}>
        <label>Градусо-сутки<input name="hdd" type="number" min={0} max={4000} defaultValue={context?.hdd??''}/></label>
        <label>Количество<input name="visitors" type="number" min={0} max={10000000} defaultValue={context?.visitors??''}/></label>
        <label>Источник<select name="source" defaultValue={context?.source??'visitors'}>
          <option value="visitors">Посетители</option><option value="operations">Операции</option></select></label>
        <div className="branch-actions"><button className="primary" disabled={saveContext.isPending}>Сохранить данные</button>
          <Result error={saveContext.error} saved={saveContext.isSuccess}/></div>
      </form>
    </details>}
    <details className="history-row"><summary>Прогноз и сценарий экономии</summary>
      <form className="inline-form" onSubmit={(e)=>useForm(e,(data)=>forecast.mutate(new URLSearchParams({...Object.fromEntries(query),...Object.fromEntries(data)})))}>
        {resource==='heat'&&<label>Градусо-сутки прогноза<input name="hdd" type="number" min={0} max={4000} required defaultValue={site.hdd??''}/></label>}
        <label>Снижение, %<input name="reduction" type="number" min={0} max={100} step=".1" defaultValue={10} required/></label>
        <button className="secondary" disabled={forecast.isPending}>Рассчитать прогноз</button>
      </form>
      {forecast.error&&<p role="alert" className="error">{forecast.error.message}</p>}
      {forecast.data&&<p role="status">Ориентир {display(forecast.data.baseline)} {forecast.data.unit}, сценарий {display(forecast.data.scenario)} {forecast.data.unit}.
        Экономия {forecast.data.savings==null?'не оценена':display(forecast.data.savings,2)+' ₽'}. База: {forecast.data.reference}.</p>}
    </details>
    <details className="history-row"><summary>Эффект работ по отоплению</summary>
      <form className="inline-form" onSubmit={(e)=>useForm(e,(data)=>effect.mutate(new URLSearchParams(Object.fromEntries(data))))}>
        <label>До работ с<input name="before" type="month" required/></label><label>После работ с<input name="after" type="month" required/></label>
        <label>Месяцев в периоде<input name="months" type="number" min={3} max={12} defaultValue={3} required/></label>
        <button className="secondary" disabled={effect.isPending}>Сравнить до и после</button>
      </form>
      {effect.error&&<p role="alert" className="error">{effect.error.message}</p>}
      {effect.data&&<p role="status">Изменение нормированного расхода: {display(effect.data.change,1)} п. п.
        Учтено месяцев: {effect.data.periods.map((item)=>item.months).join(' и ')}.</p>}
    </details>
    <details className="history-row"><summary>Ассистент по расходу</summary>
      <form className="inline-form" onSubmit={(e)=>useForm(e,(data)=>assistant.mutate(data.get('question')??''))}>
        <label>Вопрос<input name="question" required maxLength={600} defaultValue="Почему изменился расход?"/></label>
        <button className="secondary" disabled={assistant.isPending}>Спросить</button>
      </form>
      {assistant.error&&<p role="alert" className="error">{assistant.error.message}</p>}
      {assistant.data&&<p role="status">{assistant.data.answer}</p>}
    </details>
  </section>;
}

type Period = { from: string; to: string };
type PeriodComparison = {
  unit: string; days: number; daysRequested: number; visitorSource: string;
  total: string | null; daily: string | null; perArea: string | null;
  dailyArea: string | null; cost: string | null; perVisitor: string | null;
};
const dateText = (date: string) => date.split('-').reverse().join('.');
const validPeriod = ({from,to}: Period) => Boolean(from && to && from <= to);

function PeriodInputs({ label, value, onChange }: {label: string; value: Period; onChange: (period: Period) => void}) {
  return <fieldset className="compare-period"><legend>{label}</legend>
    <label>С<input type="date" value={value.from} onChange={(event) => onChange({...value,from:event.target.value})} /></label>
    <label>По<input type="date" value={value.to} onChange={(event) => onChange({...value,to:event.target.value})} /></label>
  </fieldset>;
}

export function usePeriodComparison(branch: Branch | undefined, resource: string, period: Period) {
  return useQuery({
    queryKey: ['comparison',branch?.id,resource,period], enabled: !!branch && !!resource && validPeriod(period),
    queryFn: () => request<PeriodComparison>(`/branches/${branch?.id}/comparison?`+new URLSearchParams({resource,...period})),
  });
}

export function Compare() {
  const [first,setFirst]=useState('');
  const [second,setSecond]=useState('');
  const [period,setPeriod]=useState<Period>({from:'2026-10-01',to:'2026-10-31'});
  const [past,setPast]=useState<Period>({from:'2026-09-01',to:'2026-09-30'});
  const [resource,setResource]=useState('heat');
  const [periods,setPeriods]=useState(false);
  const branches=useQuery({queryKey:['branches'],queryFn:()=>request<Branch[]>('/branches')});
  const current=branches.data?.find((item)=>String(item.id)===first)??branches.data?.[0];
  const compare=periods?current:branches.data?.find((item)=>String(item.id)===second)??branches.data?.[1];
  const otherPeriod=periods?past:period;
  const left=usePeriodComparison(current,resource,period);
  const right=usePeriodComparison(compare,resource,otherPeriod);
  const leftName=periods?'Первый период':current?.name;
  const rightName=periods?'Второй период':compare?.name;
  const error=left.error??right.error??branches.error;
  const valid=validPeriod(period)&&validPeriod(otherPeriod);
  const unit=left.data?.unit??right.data?.unit??'';
  const compareVisits=!left.data?.visitorSource||!right.data?.visitorSource||left.data.visitorSource===right.data.visitorSource;
  const visitTitle=(left.data?.visitorSource||right.data?.visitorSource)==='operations'?'Расход на операцию':'Расход на посетителя';
  const metrics = [
    ['total','Расход',unit], ['daily','Расход за день',unit], ['perArea','Расход на м²',`${unit}/м²`],
    ['dailyArea','Расход на м² за день',`${unit}/м²`], ['cost','Стоимость','₽'], ['perVisitor',visitTitle,unit],
  ] as const;
  const metricValue=(value: string | null, suffix: string, money: boolean) => value==null?'—':`${display(Number(value),money?2:6)} ${suffix}`;
  return <>
    <div className="page-heading"><div><h1>Сравнение ОПС и периодов</h1><p>Расход и стоимость за выбранные даты по полным интервалам замеров</p></div>
      <Link className="secondary" to="/analytics">К аналитике</Link></div>
    <div className="filter-band filter-wrap">
      <label>Сравнение<select value={periods?'period':'branch'} onChange={(e)=>setPeriods(e.target.value==='period')}>
        <option value="branch">Два отделения</option><option value="period">Два периода одного ОПС</option></select></label>
      <ResourceSelect resource={resource} onChange={setResource}/>
      <label>{periods?'Отделение':'Первое отделение'}<select value={current?.id??''} onChange={(e)=>setFirst(e.target.value)}>
        {branches.data?.map((item)=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      {!periods&&<label>Второе отделение<select value={compare?.id??''} onChange={(e)=>setSecond(e.target.value)}>
        {branches.data?.map((item)=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}
      <div className="compare-periods">
        <PeriodInputs label={periods?'Первый период':'Общий период'} value={period} onChange={setPeriod}/>
        {periods&&<PeriodInputs label="Второй период" value={past} onChange={setPast}/>}
      </div>
    </div>
    {error&&<p role="alert" className="error">{error.message}</p>}
    {!valid&&<p role="status" className="notice">Укажите начало и конец каждого периода в хронологическом порядке.</p>}
    {!compare&&!periods&&branches.isSuccess&&<p className="notice">В вашей области одно отделение. Можно сравнить два периода.</p>}
    {valid&&compare&&(left.isPending||right.isPending)&&<p role="status" className="notice">Рассчитываем расход…</p>}
    {left.data&&right.data&&<>
      <div className="panel table-wrap compare-table" role="region" aria-label="Результаты сравнения" tabIndex={0}><table>
        <thead><tr><th scope="col">Показатель</th>
          <th scope="col"><Link to={`/registry/${current?.id}`}>{leftName}</Link><small>{dateText(period.from)} — {dateText(period.to)}</small></th>
          <th scope="col"><Link to={`/registry/${compare?.id}`}>{rightName}</Link><small>{dateText(otherPeriod.from)} — {dateText(otherPeriod.to)}</small></th>
          <th scope="col">Где выше</th></tr></thead>
        <tbody><tr><th scope="row">Дни с замерами</th><td>{left.data.days} из {left.data.daysRequested}</td>
          <td>{right.data.days} из {right.data.daysRequested}</td><td>—</td></tr>
          {metrics.filter(([key])=>key!=='perVisitor'||compareVisits).map(([key,label,suffix])=>{
            const a=left.data?.[key]??null, b=right.data?.[key]??null;
            const higher=a==null||b==null?'—':a===b?'Одинаково':Number(a)>Number(b)?leftName:rightName;
            return <tr key={key}><th scope="row">{label}</th><td>{metricValue(a,suffix,key==='cost')}</td>
              <td>{metricValue(b,suffix,key==='cost')}</td><td>{higher}</td></tr>;
          })}
        </tbody>
      </table></div>
      {(left.data.days<left.data.daysRequested||right.data.days<right.data.daysRequested||left.data.days!==right.data.days)&&
        <p className="notice">Периоды покрыты замерами частично или на разное число дней. Учитывайте покрытие и расход за день при сравнении.</p>}
      {!compareVisits&&<p className="notice">В выбранных периодах разные источники данных: посетители и операции.</p>}
    </>}
  </>;
}
