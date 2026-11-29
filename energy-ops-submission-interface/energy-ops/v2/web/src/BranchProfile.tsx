import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { readFloorImage } from '../../../plan-editor.mjs';
import { post, request, type Account, type Branch } from './api';
import { canManage } from './Dashboard';
import { useCatalog } from './Settings';

type Conditions = {
  climate:string; building:string; heating:string; equipment:string; weeklyHours:number|null;
  equipmentCode?:string;
  powerHours:string; comfort:string; temperature:number|null; notes:string; photo:string;
};
type Region={id:number;name:string};

export function useRegions() {
  return useQuery({queryKey:['regions'],queryFn:()=>request<Region[]>('/regions')});
}

const fields = [
  ['climate','Климат'],['building','Конструкция и утепление'],['heating','Источник отопления'],
  ['equipment','Оборудование'],['powerHours','Режим оборудования и освещения'],['comfort','Комфорт в помещении'],
] as const;

export function BranchProfile({branch,account}:{branch:Branch;account:Account}) {
  const [edit,setEdit]=useState(false);
  const [saved,setSaved]=useState(false);
  const catalog=useCatalog();
  const regions=useRegions();
  const client=useQueryClient();
  const path=`/branches/${branch.id}/profile`;
  const query=useQuery({queryKey:['branch-profile',branch.id],queryFn:()=>request<Conditions>(path)});
  const update=useMutation({
    mutationFn:async(data:FormData)=>{
      const current=query.data;
      if (!current) throw new Error('Карточка ещё загружается.');
      const conditions:Conditions={...current};
      for (const [key] of fields) if (key !== 'equipment') conditions[key]=String(data.get(key)??'');
      conditions.equipmentCode = String(data.get('equipmentCode') ?? '');
      if (!conditions.equipmentCode && data.get('preserveEquipment') !== 'yes') conditions.equipment = '';
      conditions.weeklyHours=data.get('weeklyHours')?Number(data.get('weeklyHours')):null;
      conditions.temperature=data.get('temperature')?Number(data.get('temperature')):null;
      conditions.notes=String(data.get('notes')??'');
      if (data.has('clear-photo')) conditions.photo='';
      const file=data.get('photo');
      if (file instanceof File&&file.size) conditions.photo=(await readFloorImage(file)).data;
      const payload={
        regionId:Number(data.get('regionId')),code:data.get('code'),name:data.get('name'),
        typeCode:data.get('typeCode'),type:branch.type,address:data.get('address'),area:String(data.get('area')).replace(',','.'),
        floors:Number(data.get('floors')),hours:data.get('hours'),contact:data.get('contact'),conditions,
      };
      return request(path,{...post(payload),method:'PUT'});
    },
    onSuccess:async()=>{
      await Promise.all(['branches','branch-profile','summary','consumption','meters'].map((key)=>client.invalidateQueries({queryKey:[key]})));
      setSaved(true);setEdit(false);
    },
  });
  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    update.mutate(new FormData(event.currentTarget));
  }
  const c=query.data;
  return <section className="panel record-panel"><div className="floor-plan-heading"><h2>Условия эксплуатации</h2>
    {canManage(account)&&c&&!edit&&<button className="secondary" onClick={()=>{update.reset();setSaved(false);setEdit(true);}}>Редактировать карточку</button>}</div>
    {query.error&&<p className="error" role="alert">{query.error.message}</p>}
    {saved&&<p className="success" role="status">Карточка обновлена.</p>}
    {c?.photo&&<img src={c.photo} className="branch-photo" alt={branch.name}/>}
    {edit&&c?<form className="branch-form" onSubmit={submit}>
      <label>Код ОПС<input name="code" defaultValue={branch.code} required maxLength={32}/></label>
      <label>Название<input name="name" defaultValue={branch.name} required maxLength={160}/></label>
      <label>Регион<select name="regionId" defaultValue={branch.regionId} required>
        {regions.data?.map((item)=><option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
      <label>Тип отделения<select name="typeCode" defaultValue={branch.typeCode}>
        {!branch.typeCode && <option value="">{branch.type}</option>}
        {catalog.data?.entries.filter((item) => item.kind === 'building').map((item) => <option key={item.code} value={item.code}>{item.label}</option>)}
      </select></label>
      <label>Адрес<input name="address" defaultValue={branch.address} required maxLength={160}/></label>
      <label>Площадь, м²<input name="area" inputMode="decimal" defaultValue={branch.area} required/></label>
      <label>Этажность<input name="floors" type="number" min={1} max={24} defaultValue={branch.floors} required/></label>
      <label>Режим работы<input name="hours" defaultValue={branch.hours} required maxLength={160}/></label>
      <label>Ответственный<input name="contact" defaultValue={branch.contact} required maxLength={160}/></label>
      {fields.filter(([key]) => key !== 'equipment').map(([key,label]) => <label key={key}>{label}<input name={key} defaultValue={c[key]} maxLength={200} /></label>)}
      <label>Оборудование<select name="equipmentCode" defaultValue={c.equipmentCode ?? ''}>
        <option value="">{c.equipmentCode ? 'Не задано' : c.equipment || 'Не задано'}</option>
        {catalog.data?.entries.filter((item) => item.kind === 'equipment').map((item) => <option key={item.code} value={item.code}>{item.label}</option>)}
      </select></label>
      {!c.equipmentCode && c.equipment && <input type="hidden" name="preserveEquipment" value="yes" />}
      <label>Рабочих часов в неделю<input name="weeklyHours" type="number" min=".1" max={168} step=".1" defaultValue={c.weeklyHours??''}/></label>
      <label>Температура, °C<input name="temperature" type="number" min={-100} max={100} step=".1" defaultValue={c.temperature??''}/></label>
      <label>Фото отделения<input name="photo" type="file" accept="image/jpeg,image/png,image/webp"/></label>
      {c.photo&&<label className="checkbox-row"><input name="clear-photo" type="checkbox"/>Убрать фото</label>}
      <label className="full-row">Примечание<textarea name="notes" defaultValue={c.notes} maxLength={2000} rows={3}/></label>
      <div className="branch-actions"><button className="primary" disabled={update.isPending}>Сохранить карточку</button>
        <button className="secondary" type="button" disabled={update.isPending} onClick={()=>setEdit(false)}>Отмена</button></div>
      {update.error&&<p role="alert" className="error full-row">{update.error.message}</p>}
    </form>:c&&<dl className="fact-grid branch-facts">
      {fields.map(([key,label])=>c[key]&&<div key={key}><dt>{label}</dt><dd>{c[key]}</dd></div>)}
      {c.temperature!=null&&<div><dt>Температура</dt><dd>{c.temperature} °C</dd></div>}
      {c.weeklyHours!=null&&<div><dt>Рабочих часов в неделю</dt><dd>{c.weeklyHours}</dd></div>}
      {c.notes&&<div className="full-row"><dt>Примечание</dt><dd>{c.notes}</dd></div>}
    </dl>}
  </section>;
}
