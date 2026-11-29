import { useState, type FormEvent, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { post, request, type Account, type Branch } from './api';

type Entry = { kind: string; code: string; label: string; unit: string };
type Field = { id: number; kind: 'text'|'number'|'date'|'boolean'; label: string };
type Value = string | number | boolean | null;
type Catalog = { entries: Entry[]; fields: Field[] };

const kinds = {building:'Типы отделений',equipment:'Оборудование',work:'Виды работ',resource:'Ресурсы'};
const fieldKinds = {text:'Текст',number:'Число',date:'Дата',boolean:'Да / нет'};

export function useCatalog() {
  return useQuery({queryKey:['catalog'],queryFn:()=>request<Catalog>('/catalog')});
}

export function useSave(path:string,keys:string[],method='POST') {
  const client=useQueryClient();
  return useMutation({
    mutationFn:(body:unknown)=>request(path,{...post(body),method}),
    onSuccess:async()=>{ await Promise.all(keys.map((key)=>client.invalidateQueries({queryKey:[key]}))); },
  });
}

export function Result({error,saved}:{error:Error|null;saved:boolean}) {
  return error ? <p role="alert" className="error">{error.message}</p> :
    saved ? <p role="status" className="success">Изменения сохранены.</p> : null;
}

function ConfigForm({title,path,children,keys=['catalog'],transform}:{
  title:string;path:string;children:ReactNode;keys?:string[];transform?:(data:Record<string,FormDataEntryValue>)=>unknown;
}) {
  const save=useSave(path,keys);
  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form=event.currentTarget;
    const data=Object.fromEntries(new FormData(form));
    save.mutate(transform?transform(data):data,{onSuccess:()=>form.reset()});
  }
  return <section className="panel record-panel">
    <h2>{title}</h2>
    <form className="branch-form" onSubmit={submit}>{children}
      <div className="branch-actions"><button className="primary" disabled={save.isPending}>Сохранить</button>
        <Result error={save.error} saved={save.isSuccess} /></div>
    </form>
  </section>;
}

export function CatalogSettings({account}:{account:Account}) {
  const catalog=useCatalog();
  const [kind,setKind]=useState('building');
  const [role,setRole]=useState<Account['role']>('employee');
  const branches=useQuery({queryKey:['branches'],queryFn:()=>request<Branch[]>('/branches'),enabled:account.role==='admin'});
  if (account.role!=='admin') return <p className="notice">Настройки доступны администратору.</p>;
  const regions=[...new Map((branches.data??[]).map((entry)=>[entry.regionId,entry.region]))];
  return <>
    <div className="page-heading"><div><h1>Справочники и доступ</h1><p>Настройка объектов, полей карточек и учётных записей</p></div></div>
    <div className="section-stack">
      <ConfigForm title="Добавить регион" path="/regions" keys={['regions']}>
        <label>Название региона<input name="name" required maxLength={120}/></label>
      </ConfigForm>
      <ConfigForm title="Добавить запись справочника" path="/catalog">
        <label>Справочник<select name="kind" value={kind} onChange={(e)=>setKind(e.target.value)}>
          {Object.entries(kinds).map(([key,label])=><option key={key} value={key}>{label}</option>)}
        </select></label>
        <label>Код<input name="code" required pattern="[a-z0-9_]{2,35}" /></label>
        <label>Название<input name="label" required maxLength={100} /></label>
        {kind==='resource' && <label>Единица измерения<input name="unit" required maxLength={20} /></label>}
      </ConfigForm>
      <ConfigForm title="Добавить пользовательское поле" path="/custom-fields">
        <label>Название поля<input name="label" required maxLength={100} /></label>
        <label>Тип данных<select name="kind">{Object.entries(fieldKinds).map(([key,label])=><option key={key} value={key}>{label}</option>)}</select></label>
      </ConfigForm>
      <ConfigForm title="Создать учётную запись" path="/accounts" keys={[]} transform={(data)=>({
        ...data,branchId:data.branchId?Number(data.branchId):null,regionId:data.regionId?Number(data.regionId):null,
      })}>
        <label>Имя<input name="name" required maxLength={120} /></label>
        <label>Логин<input name="login" required autoComplete="off" maxLength={40} /></label>
        <label>Пароль<input type="password" name="password" required autoComplete="new-password" minLength={12} maxLength={72} /></label>
        <label>Роль<select name="role" value={role} onChange={(e)=>setRole(e.target.value as Account['role'])}>
          <option value="employee">Сотрудник ОПС</option><option value="director">Руководитель</option>
          <option value="operations">Служба эксплуатации</option><option value="regional">Региональный менеджер</option>
          <option value="admin">Администратор</option>
        </select></label>
        {role==='employee'&&<label>Отделение<select name="branchId" required>{branches.data?.map((b)=><option value={b.id} key={b.id}>{b.name}</option>)}</select></label>}
        {role==='regional'&&<label>Регион<select name="regionId" required>{regions.map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></label>}
      </ConfigForm>
      <section className="panel record-panel"><h2>Записи справочников</h2>
        {catalog.error&&<p role="alert" className="error">{catalog.error.message}</p>}
        <div className="table-wrap" role="region" aria-label="Справочники" tabIndex={0}>
          <table><thead><tr><th>Справочник</th><th>Код</th><th>Название</th></tr></thead>
            <tbody>{catalog.data?.entries.map((e)=><tr key={e.kind+e.code}><td>{kinds[e.kind as keyof typeof kinds]}</td><td>{e.code}</td><td>{e.label} {e.unit}</td></tr>)}
              {catalog.data?.fields.map((f)=><tr key={'field'+f.id}><td>Поля карточки</td><td>{fieldKinds[f.kind]}</td><td>{f.label}</td></tr>)}</tbody>
          </table>
        </div>
      </section>
    </div>
  </>;
}

export function CustomFields({branch,canEdit}:{branch:Branch;canEdit:boolean}) {
  const catalog=useCatalog();
  const path=`/branches/${branch.id}/custom`;
  const values=useQuery({queryKey:['custom',branch.id],queryFn:()=>request<Record<string,Value>>(path)});
  const save=useSave(path,['custom'],'PUT');
  const fields=catalog.data?.fields??[];
  if (catalog.error || values.error) return <p role="alert" className="error">{(catalog.error??values.error)?.message}</p>;
  if (!values.data || !fields.length) return null;
  const currentValues=values.data;
  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data=new FormData(event.currentTarget);
    save.mutate(Object.fromEntries(fields.map((f)=>{
      const raw=String(data.get(String(f.id))??'');
      return [String(f.id),raw===''?null:f.kind==='number'?Number(raw):f.kind==='boolean'?raw==='yes':raw];
    })));
  }
  return <section className="panel record-panel"><h2>Пользовательские поля</h2>
    {canEdit?<form className="branch-form" onSubmit={submit}>
      {fields.map((f)=>{
        const value=currentValues[String(f.id)];
        return <label key={f.id}>{f.label}{f.kind==='boolean'?
          <select name={String(f.id)} defaultValue={value==null?'':value?'yes':'no'}>
            <option value="">Не задано</option><option value="yes">Да</option><option value="no">Нет</option>
          </select>:<input name={String(f.id)} type={f.kind==='date'?'date':f.kind==='number'?'number':'text'}
            step={f.kind==='number'?'any':undefined} maxLength={400} defaultValue={value==null?'':String(value)} />}
        </label>;
      })}
      <div className="branch-actions"><button className="primary" disabled={save.isPending}>Сохранить поля</button>
        <Result error={save.error} saved={save.isSuccess} /></div>
    </form>:<dl className="fact-grid branch-facts">{fields.map((f)=>{
      const value=currentValues[String(f.id)];
      return <div key={f.id}><dt>{f.label}</dt><dd>{value==null?'—':typeof value==='boolean'?value?'Да':'Нет':String(value)}</dd></div>;
    })}</dl>}
  </section>;
}
