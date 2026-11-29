import { useEffect, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { readFloorImage } from '../../../plan-editor.mjs';
import { post, request, type Account, type Reading } from './api';
import { Result, useSave } from './Settings';

type Details = {
  profile: { fullName:string; nickname:string; position:string; birthday:string; email:string; social:string[]; photo:string };
  preferences: { font:string; size:string; theme:string; work:boolean; anomalies:boolean };
};

export function useMyProfile() {
  return useQuery({queryKey:['profile'],queryFn:()=>request<Details>('/me')});
}

export function useAppearance(details?: Details) {
  const font=details?.preferences.font??'system';
  const size=details?.preferences.size??'normal';
  const theme=details?.preferences.theme??'light';
  useEffect(()=>{
    const root=document.documentElement;
    root.dataset.theme=theme;
    root.dataset.font=font;
    root.dataset.size=size;
    return ()=>{delete root.dataset.theme;delete root.dataset.font;delete root.dataset.size;};
  },[font,size,theme]);
}

export function PersonalProfile({account,settings=false}:{account:Account;settings?:boolean}) {
  const details=useMyProfile();
  const client=useQueryClient();
  const update=useSave('/me',['profile'],'PUT');
  const preferences=useSave('/preferences',['profile'],'PUT');
  const password=useMutation({
    mutationFn:(body:unknown)=>request('/password',post(body)),
    onSuccess:()=>{
      client.removeQueries({predicate:(query)=>query.queryKey[0]!=='session'});
      client.setQueryData(['session'],{account:null});
      void client.invalidateQueries({queryKey:['session']});
    },
  });
  const mine=useQuery({queryKey:['my-readings'],queryFn:()=>request<Reading[]>('/my-readings'),enabled:account.role==='employee'&&!settings});
  const [fileError,setFileError]=useState('');
  const [preparing,setPreparing]=useState(false);
  if (details.error) return <p role="alert" className="notice error">{details.error.message}</p>;
  if (!details.data) return <p role="status" className="notice">Загружаем профиль…</p>;
  const profile=details.data.profile;
  const config=details.data.preferences;
  async function editProfile(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data=new FormData(event.currentTarget);
    const {avatar,removePhoto,social,...fields}=Object.fromEntries(data);
    setFileError('');
    let photo=removePhoto==='on'?'':profile.photo;
    setPreparing(true);
    try {
      if (avatar instanceof File && avatar.size) photo=(await readFloorImage(avatar)).data;
      update.mutate({...fields,photo,social:String(social??'').split(/\r?\n/).map((s)=>s.trim()).filter(Boolean)});
    } catch(error) {
      setFileError(error instanceof Error?error.message:'Фото не обработано.');
    } finally {
      setPreparing(false);
    }
  }
  return <>
    <nav className="section-tabs" aria-label="Аккаунт"><Link aria-current={!settings ? "page" : undefined} to="/profile">Профиль</Link><Link aria-current={settings ? "page" : undefined} to="/profile/settings">Настройки</Link></nav>
    <div className="page-heading"><div><h1>{settings?'Настройки аккаунта':'Личный кабинет'}</h1><p>{profile.fullName}</p></div>
    </div>
    {settings?<div className="section-stack">
      <section className="panel record-panel"><h2>Оформление и уведомления</h2>
        <form className="branch-form" onSubmit={(event)=>{
          event.preventDefault();
          const data=new FormData(event.currentTarget);
          preferences.mutate({...Object.fromEntries(data),work:data.has('work'),anomalies:data.has('anomalies')});
        }}>
          <label>Шрифт<select name="font" defaultValue={config.font}>
            <option value="system">Системный</option><option value="arial">Arial</option>
            <option value="serif">С засечками</option><option value="mono">Моноширинный</option>
          </select></label>
          <label>Размер текста<select name="size" defaultValue={config.size}>
            <option value="small">Мелкий</option><option value="normal">Обычный</option><option value="large">Крупный</option>
          </select></label>
          <label>Тема<select name="theme" defaultValue={config.theme}>
            <option value="light">Светлая</option><option value="dark">Тёмная</option>
          </select></label>
          <label className="checkbox-row"><input name="work" type="checkbox" defaultChecked={config.work}/>Напоминания о работах</label>
          <label className="checkbox-row"><input name="anomalies" type="checkbox" defaultChecked={config.anomalies}/>Сигналы на главной</label>
          <div className="branch-actions"><button className="primary" disabled={preferences.isPending}>Сохранить настройки</button><Result error={preferences.error} saved={preferences.isSuccess}/></div>
        </form>
      </section>
      <section className="panel record-panel"><h2>Сменить пароль</h2>
        <p className="muted">После смены пароля потребуется войти снова.</p>
        <form className="inline-form" onSubmit={(event)=>{event.preventDefault();password.mutate(Object.fromEntries(new FormData(event.currentTarget)));}}>
          <label>Текущий пароль<input type="password" name="current" autoComplete="current-password" required/></label>
          <label>Новый пароль<input type="password" name="password" minLength={12} maxLength={72} autoComplete="new-password" required/></label>
          <button className="primary" disabled={password.isPending}>Сменить пароль</button>
        </form>
        <Result error={password.error} saved={password.isSuccess}/>
      </section>
    </div>:<div className="section-stack">
      <section className="panel record-panel"><h2>Личные данные</h2>
        {profile.photo&&<img className="profile-avatar" src={profile.photo} alt="Фото пользователя"/>}
        <form className="branch-form" onSubmit={(event)=>void editProfile(event)}>
          <label>ФИО<input name="fullName" defaultValue={profile.fullName} required maxLength={120}/></label>
          <label>Никнейм<input name="nickname" defaultValue={profile.nickname} maxLength={60}/></label>
          <label>Должность<input name="position" defaultValue={profile.position} maxLength={120}/></label>
          <label>Дата рождения<input type="date" name="birthday" defaultValue={profile.birthday}/></label>
          <label>Почта<input type="email" name="email" defaultValue={profile.email} maxLength={254}/></label>
          <label>Фото<input type="file" name="avatar" accept="image/jpeg,image/png,image/webp"/></label>
          <label className="full-row">Ссылки HTTPS, по одной на строку<textarea name="social" rows={3} defaultValue={(profile.social??[]).join('\n')}/></label>
          {profile.photo&&<label className="checkbox-row"><input type="checkbox" name="removePhoto"/>Удалить фото</label>}
          <div className="branch-actions"><button className="primary" disabled={preparing||update.isPending}>Сохранить профиль</button>
            {fileError?<p className="error" role="alert">{fileError}</p>:<Result error={update.error} saved={update.isSuccess}/>}</div>
        </form>
      </section>
      {account.role==='employee'&&<section className="panel record-panel"><h2>Мои показания</h2>
        <p><Link to={`/registry/${account.branchId}`}>Моё отделение</Link></p>
        {mine.error&&<p role="alert" className="error">{mine.error.message}</p>}
        {mine.data?.length===0&&<p className="muted">Вы ещё не передали показания.</p>}
        {!!mine.data?.length&&<div className="table-wrap" role="region" aria-label="Мои показания" tabIndex={0}><table>
          <thead><tr><th>Счётчик</th><th>Дата</th><th>Показание</th></tr></thead>
          <tbody>{mine.data.map((item)=><tr key={item.meterId+item.day}><td>{item.label}</td><td>{item.day}</td><td>{item.value} {item.unit}</td></tr>)}</tbody>
        </table></div>}
      </section>}
    </div>}
  </>;
}
