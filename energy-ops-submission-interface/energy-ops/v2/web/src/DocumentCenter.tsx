import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { post, request, type Account, type Branch, type Meter } from './api';
import { canManage, format, rubles } from './Dashboard';
import { Result } from './Settings';
import { BranchPlan } from './BranchPlan';
import { BranchProfile } from './BranchProfile';

type Doc = { id:number; title:string; category:string; day:string; notes:string; filename:string };
type Invoice = { meterId:number; supplier:string; reference:string; from:string; to:string;
  previous:string; current:string; volume:string; amount:string; tariff:string };
type Check = { field:string; billed:string; recorded:string; difference:string; status:string };
type Statement = { id?:number; invoice:Invoice; checks:Check[]; issues:string[]; status:string; fingerprint?:string; reviewer?:string; created?:string };
const labels:Record<string,string>={previous:'Начальный замер',current:'Конечный замер',volume:'Расход',amount:'Начисление, ₽',tariff:'Тариф, ₽'};
const statuses:Record<string,string>={match:'Совпадает',mismatch:'Расхождение',pending:'Нужны данные'};

function asDataURL(file:File):Promise<string> {
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(String(reader.result));
    reader.onerror=()=>reject(new Error('Файл не удалось прочитать.'));
    reader.readAsDataURL(file);
  });
}

export async function recognize(file:File,receipt:boolean) {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || !file.size || file.size > 12_000_000) {
    throw new Error('Выберите JPG, PNG или WebP размером до 12 МБ.');
  }
  const image = await createImageBitmap(file).catch(() => { throw new Error('Файл изображения не удалось прочитать.'); });
  try {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('Браузер не смог подготовить изображение.');
    const limit = Math.min(1, 2400 / Math.max(image.width, image.height));
    for (const scale of [limit, limit * .8, limit * .65]) {
      canvas.width = Math.max(1, Math.round(image.width * scale));
      canvas.height = Math.max(1, Math.round(image.height * scale));
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const jpeg = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', .91));
      if (jpeg?.type === 'image/jpeg' && jpeg.size <= 2_000_000) {
        return request<{ value: string; fields?: Record<string,string>; text?: string }>('/ocr/' + (receipt ? 'receipt' : 'meter'),
          { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: jpeg });
      }
    }
    throw new Error('Используйте снимок меньшего размера.');
  } finally {
    image.close();
  }
}

export function BranchDocuments({branch,canEdit}:{branch:Branch;canEdit:boolean}) {
  const [editing,setEditing]=useState<Partial<Doc>|null>(null);
  const client=useQueryClient();
  const path=`/branches/${branch.id}/documents`;
  const list=useQuery({queryKey:['documents',branch.id],queryFn:()=>request<Doc[]>(path)});
  const save=useMutation({
    mutationFn:async({data,file}:{data:Record<string,FormDataEntryValue>;file:File|null})=>{
      if (file&&file.size>5_000_000) throw new Error('Допустимый размер вложения — до 5 МБ.');
      const payload={...data,filename:file?.name??'',file:file?(await asDataURL(file)).split(',')[1]:''};
      return request(editing?.id?`${path}/${editing.id}`:path,{...post(payload),method:editing?.id?'PUT':'POST'});
    },
    onSuccess:async()=>{ await client.invalidateQueries({queryKey:['documents',branch.id]});setEditing(null); },
  });
  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const inputs=new FormData(event.currentTarget);
    const {attachment,...data}=Object.fromEntries(inputs);
    save.mutate({data,file:attachment instanceof File&&attachment.size?attachment:null});
  }
  return <section className="panel record-panel">
    <div className="floor-plan-heading"><h2>Документы отделения</h2>
      {canEdit&&editing===null&&<button className="secondary" onClick={()=>{save.reset();setEditing({});}}>Добавить документ</button>}</div>
    {editing&&<form className="branch-form" onSubmit={submit}>
      <label>Название<input name="title" required defaultValue={editing.title} maxLength={160}/></label>
      <label>Категория<input name="category" required defaultValue={editing.category} maxLength={160}/></label>
      <label>Дата документа<input type="date" name="day" required defaultValue={editing.day}/></label>
      <label>Вложение до 5 МБ<input type="file" name="attachment"/></label>
      <label className="full-row">Примечание<textarea name="notes" rows={2} defaultValue={editing.notes} maxLength={4000}/></label>
      <div className="branch-actions"><button className="primary" disabled={save.isPending}>Сохранить документ</button>
        <button className="secondary" type="button" disabled={save.isPending} onClick={()=>setEditing(null)}>Отмена</button>
        <Result error={save.error} saved={false}/></div>
    </form>}
    {list.error&&<p className="error" role="alert">{list.error.message}</p>}
    {list.data?.length===0&&<p className="muted">Документов пока нет.</p>}
    {!!list.data?.length&&<div className="table-wrap" role="region" aria-label="Документы" tabIndex={0}>
      <table><thead><tr><th>Документ</th><th>Дата</th><th>Файл</th>{canEdit&&<th>Действия</th>}</tr></thead>
        <tbody>{list.data.map((item)=><tr key={item.id}><td><strong>{item.title}</strong><small>{item.category}</small><small>{item.notes}</small></td>
          <td>{item.day}</td><td>{item.filename?<a href={'/api/v1'+path+`/${item.id}/file`}>{item.filename}</a>:'—'}</td>
          {canEdit&&<td><button className="secondary" disabled={editing!==null} onClick={()=>{save.reset();setEditing(item);}}>Редактировать</button></td>}
        </tr>)}</tbody>
      </table>
    </div>}
  </section>;
}

export function DocumentCenter({account}:{account:Account}) {
  const [params,setParams]=useSearchParams();
  const branches=useQuery({queryKey:['branches'],queryFn:()=>request<Branch[]>('/branches')});
  const branch=branches.data?.find((item)=>String(item.id)===params.get('branch'))??branches.data?.[0];
  const print=params.get('print')==='1';
  return <>
    <div className="page-heading no-print"><div><h1>Документация</h1><p>Паспорта объектов и отчёты по затратам</p></div>
    </div>
    <div className="filter-band no-print"><label>Отделение<select value={branch?.id??''}
      onChange={(event)=>setParams({branch:event.target.value,...(print?{print:'1'}:{})})}>
      {branches.data?.map((item)=><option value={item.id} key={item.id}>{item.name}</option>)}
    </select></label>{branch&&<Link className="secondary" to={`/documents?branch=${branch.id}&print=${print?'0':'1'}`}>
      {print?'К документам':'Подготовить отчёт'}</Link>}</div>
    {branches.error&&<p role="alert" className="error">{branches.error.message}</p>}
    {branch&&(print?<PrintReport key={branch.id} branch={branch} account={account}/>:<BranchDocuments key={branch.id} branch={branch} canEdit={canManage(account)}/>)}
  </>;
}

function PrintReport({branch,account}:{branch:Branch;account:Account}) {
  const [from,setFrom]=useState('2026-10-01');
  const [to,setTo]=useState('2026-10-31');
  const [mode,setMode]=useState('charges');
  const valid=!!from&&!!to&&from<=to;
  const report=useQuery({
    queryKey:['report',branch.id,from,to],enabled:mode==='charges'&&valid,
    queryFn:()=>request<{
      intervals:{meterId:number;from:string;to:string;name:string;volume:string;unit:string;amount:string|null;rateKopecks:number|null}[];
      alerts:{month:string;resource:string;actual:number;baseline:number;deviation:number;unit:string;excessKopecks:number|null}[];
      checked:number;
    }>(`/branches/${branch.id}/report?`+new URLSearchParams({from,to})),
  });
  const priced=report.data?.intervals.filter((row)=>row.amount!=null)??[];
  const total=priced.reduce((sum,row)=>sum+Math.round(Number(row.amount)*100),0);
  return <section className="panel record-panel print-sheet">
    <div className="filter-band filter-wrap no-print">
      <label>Документ<select value={mode} onChange={(e)=>setMode(e.target.value)}><option value="charges">Отчёт по начислениям</option>
        <option value="passport">Планировка и условия эксплуатации</option></select></label>
      {mode==='charges'&&<><label>С<input type="date" value={from} onChange={(event)=>setFrom(event.target.value)}/></label>
        <label>По<input type="date" value={to} onChange={(event)=>setTo(event.target.value)}/></label></>}
      <button className="primary" disabled={mode==='charges'&&(!valid||!report.data)} onClick={()=>window.print()}>Печать / PDF</button>
    </div>
    <h2>{mode==='charges'?'Отчёт по начислениям':'Планировка и условия эксплуатации'}</h2>
    <p><strong>{branch.name}</strong>{mode==='charges'&&valid?', '+from+' — '+to:''}</p>
    <dl className="fact-grid branch-facts"><div><dt>Адрес</dt><dd>{branch.address}</dd></div>
      <div><dt>Площадь</dt><dd>{branch.area} м²</dd></div><div><dt>Ответственный</dt><dd>{branch.contact}</dd></div></dl>
    {mode==='passport'?<div className="section-stack"><BranchPlan branch={branch} canEdit={false}/>
      <BranchProfile branch={branch} account={{...account,role:'director'}}/></div>:<>
      {!valid&&<p className="error" role="alert">Проверьте даты отчёта.</p>}
      {report.error&&<p className="error" role="alert">{report.error.message}</p>}
      {valid&&report.isPending&&<p role="status">Формируем отчёт…</p>}
      {report.data&&<><div className="table-wrap" tabIndex={0} role="region" aria-label="Начисления">
        <table><thead><tr><th>Ресурс</th><th>Период</th><th>Расход</th><th>Тариф</th><th>Стоимость</th></tr></thead>
          <tbody>{report.data.intervals.map((row)=><tr key={row.meterId+row.to}><td>{row.name}</td><td>{row.from} — {row.to}</td>
            <td>{format(Number(row.volume),6)} {row.unit}</td><td>{rubles(row.rateKopecks,2)}</td>
            <td>{row.amount==null?'—':format(Number(row.amount),2)+' ₽'}</td></tr>)}</tbody>
        </table>
      </div><p>{priced.length?'Начислено по известным тарифам: '+rubles(total,2):'Сумма за выбранный период не рассчитана.'}</p>
      <h3>Отклонения за полные месяцы</h3>
      {report.data.alerts.length===0?<p className="muted">{report.data.checked?'В проверенных месяцах отклонений нет.':'Недостаточно данных для проверки.'}</p>:
        <div className="table-wrap" role="region" aria-label="Отклонения за период" tabIndex={0}>
          <table><thead><tr><th>Месяц</th><th>Ресурс</th><th>Факт</th><th>Ориентир</th><th>Превышение</th><th>Стоимость</th></tr></thead>
            <tbody>{report.data.alerts.map((alert)=><tr key={alert.month+alert.resource}><td>{alert.month}</td><td>{alert.resource}</td>
              <td>{format(alert.actual,3)} {alert.unit}</td><td>{format(alert.baseline,3)} {alert.unit}</td>
              <td>{format(alert.deviation,1)}%</td><td>{rubles(alert.excessKopecks,2)}</td></tr>)}</tbody>
          </table>
        </div>}
      </>}
    </>}
  </section>;
}

function CheckTable({result}:{result:Statement}) {
  return <><p className={result.status==='mismatch'?'error':'muted'}>{statuses[result.status]}</p>
    {result.issues.map((issue)=><p className="muted" key={issue}>{issue}</p>)}
    <div className="table-wrap" role="region" aria-label="Результат сверки" tabIndex={0}><table>
      <thead><tr><th>Показатель</th><th>Квитанция</th><th>Журнал</th><th>Разница</th><th>Результат</th></tr></thead>
      <tbody>{result.checks.map((item)=><tr key={item.field}><td>{labels[item.field]}</td>
        <td>{item.billed}</td><td>{item.recorded||'—'}</td><td>{item.difference||'—'}</td><td>{statuses[item.status]}</td></tr>)}</tbody>
    </table></div></>;
}

export function Reconciliation({account}:{account:Account}) {
  const [params,setParams]=useSearchParams();
  const meters=useQuery({queryKey:['meters'],queryFn:()=>request<Meter[]>('/meters')});
  const branches=useQuery({queryKey:['branches'],queryFn:()=>request<Branch[]>('/branches')});
  const branch=branches.data?.find((item)=>String(item.id)===params.get('branch'))??branches.data?.[0];
  return <>
    <div className="page-heading"><div><h1>Сверка с поставщиком</h1><p>Сравнение начислений и замеров с квитанцией</p></div>
    </div>
    <div className="filter-band"><label>Отделение<select value={branch?.id??''} onChange={(event)=>setParams({branch:event.target.value})}>
      {branches.data?.map((item)=><option value={item.id} key={item.id}>{item.name}</option>)}
    </select></label></div>
    {branch&&<BillForm key={branch.id} branch={branch} meters={(meters.data??[]).filter((meter)=>meter.branchId===branch.id)} canWrite={account.role!=='director'}/>}
  </>;
}

function BillForm({branch,meters,canWrite}:{branch:Branch;meters:Meter[];canWrite:boolean}) {
  const [draft,setDraft]=useState<Partial<Invoice>>({});
  const [result,setResult]=useState<Statement|null>(null);
  const client=useQueryClient();
  const path=`/branches/${branch.id}/reconciliations`;
  const history=useQuery({queryKey:['reconciliations',branch.id],queryFn:()=>request<Statement[]>(path)});
  const compare=useMutation({
    mutationFn:(payload:{invoice:Invoice;commit:boolean;fingerprint?:string})=>request<Statement>(path,post(payload)),
    onSuccess:(data)=>{setResult(data); if(data.id)void client.invalidateQueries({queryKey:['reconciliations',branch.id]});},
  });
  const ocr=useMutation({
    mutationFn:(file:File)=>recognize(file,true),
    onSuccess:(data)=>{setResult(null);setDraft((old)=>({...old,...data.fields}));},
  });
  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields=Object.fromEntries(new FormData(event.currentTarget));
    const numeric=Object.fromEntries(Object.keys(labels).map((field)=>[field,String(fields[field]??'').replace(',','.').trim()]));
    setResult(null);
    compare.mutate({invoice:{...fields,...numeric,meterId:Number(fields.meterId)} as Invoice,commit:false});
  }
  return <div className="section-stack">
    {canWrite&&<section className="panel record-panel"><h2>Квитанция поставщика</h2>
      <div className="inline-actions padded">
        <label>Распознать квитанцию<input type="file" accept="image/jpeg,image/png,image/webp" disabled={ocr.isPending}
          onChange={(event)=>{const file=event.target.files?.[0];if(file)ocr.mutate(file);}}/></label>
      </div>
      {ocr.error&&<p role="alert" className="error">{ocr.error.message}</p>}
      {ocr.isSuccess&&<p role="status" className="muted">{Object.keys(ocr.data.fields??{}).length?'Проверьте распознанные поля.':'Поля не распознаны. Введите их вручную.'}</p>}
      <form className="branch-form" key={JSON.stringify(draft)} onSubmit={submit} onChange={()=>setResult(null)}>
        <label>Счётчик<select name="meterId" defaultValue={draft.meterId??''} required><option value="">Выберите счётчик</option>
          {meters.map((meter)=><option key={meter.id} value={meter.id}>{meter.label}</option>)}</select></label>
        <label>Поставщик<input name="supplier" defaultValue={draft.supplier} required maxLength={120}/></label>
        <label>Номер документа<input name="reference" defaultValue={draft.reference} required maxLength={120}/></label>
        <label>Начальный замер<input name="from" type="date" defaultValue={draft.from} required/></label>
        <label>Конечный замер<input name="to" type="date" defaultValue={draft.to} required/></label>
        {Object.entries(labels).map(([field,text])=><label key={field}>{text}
          <input name={field} inputMode="decimal" required={field==='amount'} defaultValue={draft[field as keyof Invoice]} maxLength={21}/>
        </label>)}
        <div className="branch-actions"><button className="primary" disabled={compare.isPending||ocr.isPending}>Проверить квитанцию</button></div>
      </form>
      {compare.error&&<p role="alert" className="error">{compare.error.message}</p>}
    </section>}
    {result&&<section className="panel record-panel"><h2>Результат сверки</h2><CheckTable result={result}/>
      {result.id?<p role="status" className="success">Сверка сохранена.</p>:
        <div className="inline-actions padded"><button className="primary" disabled={compare.isPending} onClick={()=>
          compare.mutate({invoice:result.invoice,commit:true,fingerprint:result.fingerprint})}>Сохранить сверку</button></div>}
    </section>}
    <section className="panel record-panel"><h2>Журнал сверок</h2>
      {history.error&&<p role="alert" className="error">{history.error.message}</p>}
      {history.data?.length===0&&<p className="muted">Сохранённых сверок пока нет.</p>}
      {history.data?.map((item)=><details className="history-row" key={item.id}>
        <summary>{item.invoice.reference}, {item.invoice.supplier}, {statuses[item.status]}</summary>
        <p className="muted">{item.invoice.from} — {item.invoice.to}, {item.reviewer}</p><CheckTable result={item}/></details>)}
    </section>
  </div>;
}
