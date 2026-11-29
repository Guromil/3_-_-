import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { request, type Account, type Branch, type Work } from './api';
import { canManage } from './Dashboard';
import { Result, useCatalog, useSave } from './Settings';

const weekdays = ['Пн','Вт','Ср','Чт','Пт','Сб','Вс'];
const now = () => new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Moscow',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());

export function WorkCalendar({account}:{account:Account}) {
  const [params]=useSearchParams();
  const [month,setMonth]=useState(now().slice(0,7));
  const [selected,setSelected]=useState('');
  const [all,setAll]=useState(params.get('all')==='1');
  const client=useQueryClient();
  const branches=useQuery({queryKey:['branches'],queryFn:()=>request<Branch[]>('/branches')});
  const catalog=useCatalog();
  const works=useQuery({queryKey:['works',all?'':month],queryFn:()=>request<Work[]>('/work-orders'+(all?'':'?month='+month))});
  const create=useSave('/work-orders/manual',['works','summary']);
  const complete=useMutation({
    mutationFn: (work:Work)=>request(`/work-orders/${work.id}/${work.completed?'reopen':'complete'}`,{method:'POST'}),
    onSuccess:()=>{for(const key of ['works','summary']) void client.invalidateQueries({queryKey:[key]});},
  });
  const date = new Date(month+'-01T00:00:00Z');
  const offset=(date.getUTCDay()+6)%7;
  const count=new Date(Date.UTC(date.getUTCFullYear(),date.getUTCMonth()+1,0)).getUTCDate();
  const rows=works.data??[];
  const filtered=selected?rows.filter((work)=>work.due===selected):rows;
  const scheduled = new Map<string,Work[]>();
  for(const work of rows) scheduled.set(work.due,[...(scheduled.get(work.due)??[]),work]);
  function add(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form=event.currentTarget;
    const data=Object.fromEntries(new FormData(form));
    create.mutate({...data,branchId:Number(data.branchId)},{onSuccess:()=>{
      form.reset();setMonth(String(data.due).slice(0,7));setSelected('');setAll(false);
    }});
  }
  return <>
    <div className="page-heading"><div><h1>Календарь эксплуатации</h1><p>Уборки, обслуживание, поверки, ремонты и проверки расхода</p></div></div>
    <div className="feature-grid">
      <section className="panel record-panel">
        <h2>Календарь</h2>
        <div className="inline-form">
          <label>Месяц<input type="month" value={month} onChange={(e)=>{if(e.target.value){setMonth(e.target.value);setAll(false);setSelected('');}}} /></label>
          <button className="secondary" aria-pressed={all} onClick={()=>{setAll(!all);setSelected('');}}>Все работы</button>
        </div>
        {!all && <div className="calendar-grid" aria-label="Дни календаря">
          {weekdays.map((day)=><span className="weekday" key={day}>{day}</span>)}
          {Array.from({length:offset},(_,index)=><span key={'empty'+index}/>)}
          {Array.from({length:count},(_,index)=>{
            const day=month+'-'+String(index+1).padStart(2,'0');
            const jobs=scheduled.get(day)??[];
            return <button type="button" key={day} aria-pressed={day===selected} onClick={()=>setSelected(day===selected?'':day)}
              aria-label={`${day}, задач: ${jobs.length}`}>
              {index+1}{!!jobs.length && <small className={jobs.some((x)=>!x.completed&&x.due<now())?'error':''}>{jobs.length}</small>}
            </button>;
          })}
        </div>}
      </section>
      {canManage(account) && <section className="panel record-panel">
        <h2>Назначить работу</h2>
        <form className="branch-form work-form" onSubmit={add}>
          <label>Отделение<select name="branchId" required>{branches.data?.map((item)=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
          <label>Вид работы<select name="kind" required>{catalog.data?.entries.filter((item)=>item.kind==='work').map((item)=>
            <option key={item.code} value={item.code}>{item.label}</option>)}</select></label>
          <label>Работа<input name="title" required maxLength={160} /></label>
          <label>Срок<input type="date" name="due" required defaultValue={now()} /></label>
          <label>Исполнитель<input name="assignee" required maxLength={160} /></label>
          <label>Примечание<input name="notes" maxLength={1000} /></label>
          <div className="branch-actions"><button className="primary" disabled={create.isPending}>Запланировать</button>
            <Result error={create.error} saved={create.isSuccess} /></div>
        </form>
      </section>}
    </div>
    <section className="panel record-panel"><h2>{selected?'Работы на '+selected:'Журнал работ'}</h2>
      {(works.error||complete.error)&&<p className="error" role="alert">{(works.error??complete.error)?.message}</p>}
      {works.isPending&&<p role="status">Загружаем работы…</p>}
      {works.data && filtered.length===0&&<p className="muted">Работ за выбранный период нет.</p>}
      {!!filtered.length && <div className="table-wrap" role="region" aria-label="Журнал работ" tabIndex={0}>
        <table><thead><tr><th>Работа</th><th>Исполнитель</th><th>Срок</th><th>Статус</th>{canManage(account)&&<th>Действие</th>}</tr></thead>
          <tbody>{filtered.map((item)=><tr key={item.id}><td><strong>{item.title}</strong><small>{item.branch} · {item.kindName}</small>{item.notes&&<small>{item.notes}</small>}</td>
            <td>{item.assignee||'—'}</td><td>{item.due}</td>
            <td className={item.completed?'success-cell':item.due<now()?'error':undefined}>{item.completed?'Выполнена':item.due<now()?'Просрочена':'Запланирована'}</td>
            {canManage(account)&&<td><button className="secondary" disabled={complete.isPending} onClick={()=>complete.mutate(item)}>
              {item.completed?'Вернуть в план':'Отметить выполнение'}</button></td>}
          </tr>)}</tbody>
        </table>
      </div>}
    </section>
  </>;
}
