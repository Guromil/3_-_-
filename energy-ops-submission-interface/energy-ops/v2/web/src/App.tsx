import { useState, type FormEvent } from 'react';
import { Activity, Building2, ChartNoAxesCombined, ClipboardList, Files, Gauge, LayoutDashboard, LogOut, Menu, Settings2, UserRound, X, Zap } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, NavLink, Route, Routes, useLocation } from 'react-router-dom';
import { post, request, type Account } from './api';
import { Dashboard } from './Dashboard';
import { Readings, Registry } from './Records';
import { Consumption, Exchange } from './Consumption';
import { WorkCalendar } from './WorkCalendar';
import { CatalogSettings } from './Settings';
import { PersonalProfile, useAppearance, useMyProfile } from './Profile';
import { DocumentCenter, Reconciliation } from './DocumentCenter';
import { Analytics, Compare } from './Analytics';

const links = [
  { to: '/', title: 'Обзор сети', icon: LayoutDashboard },
  { to: '/registry', title: 'Реестр отделений', icon: Building2 },
  { to: '/readings', title: 'Показания', icon: Gauge },
  { to: '/consumption', title: 'Потребление', icon: Activity },
  { to: '/analytics', title: 'Аналитика', icon: ChartNoAxesCombined },
  { to: '/works', title: 'Работы', icon: ClipboardList },
  { to: '/documents', title: 'Документация', icon: Files },
  { to: '/settings', title: 'Справочники и доступ', icon: Settings2, adminOnly: true },
];

const roleNames = {
  admin: 'Администратор',
  director: 'Руководитель',
  operations: 'Эксплуатация',
  regional: 'Региональный менеджер',
  employee: 'Сотрудник ОПС',
};

export function Brand() {
  return <div className="brand"><div className="brand-mark"><Zap size={20} aria-hidden="true" /></div>
    <div><strong>Энергоучёт</strong><small>Отделения почтовой связи</small></div>
  </div>;
}

function SignIn({demo,registration}:{demo?:boolean;registration?:string}) {
  const [register,setRegister]=useState(registration==='setup');
  const queryClient = useQueryClient();
  const signIn = useMutation({
    mutationFn: (body: { login: string; password: string; name?:string }) => request(body.name?'/register':'/session',post(body)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['session'] }),
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    signIn.mutate({ login: String(form.get('login')), password: String(form.get('password')),
      ...(register?{name:String(form.get('name'))}:{}) });
  }
  return <main className="signin">
    <div className="signin-intro">
      <Brand />
      <div className="signin-title">
        <Activity size={34} aria-hidden="true" />
        <h1>Диспетчерская сети ОПС</h1>
        <p>Показания, отклонения и работы по отделениям.</p>
      </div>
      {demo&&<span>Синтетические данные</span>}
    </div>
    <div className="signin-body">
      <form className="form-stack signin-form" onSubmit={submit}>
        <h2>{register?registration==='setup'?'Создать первого администратора':'Создать учётную запись':'Вход в сервис'}</h2>
        {demo&&!register&&<p className="muted">Используйте учётную запись стенда.</p>}
        {register&&<label>Имя<input name="name" required maxLength={120} autoComplete="name"/></label>}
        <label>Логин<input name="login" required maxLength={40} autoComplete="username" /></label>
        <label>Пароль<input name="password" type="password" required minLength={register?12:undefined} autoComplete={register?'new-password':'current-password'} /></label>
        {signIn.error && <p role="alert" className="error">{signIn.error.message}</p>}
        <button className="primary" disabled={signIn.isPending}>{signIn.isPending?'Подключаемся…':register?'Создать аккаунт':'Войти'}</button>
        {demo&&!register&&<button type="button" className="secondary" disabled={signIn.isPending}
          onClick={()=>signIn.mutate({login:'admin',password:'Energy-demo-2026'})}>Войти в демо</button>}
        {registration==='demo'&&<button type="button" className="secondary" disabled={signIn.isPending}
          onClick={()=>{signIn.reset();setRegister(!register);}}>{register?'Уже есть аккаунт':'Зарегистрироваться в демо'}</button>}
        {demo&&!register&&<details><summary>Доступ к демо по ролям</summary><p className="muted">
          Логины employee, director, operations, regional, admin. Пароль локального демо Energy-demo-2026.</p></details>}
      </form>
    </div>
  </main>;
}

function Workspace({ account,demo }: { account: Account;demo?:boolean }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const queryClient = useQueryClient();
  const location = useLocation();
  const profile=useMyProfile();
  useAppearance(profile.data);
  const signOut = useMutation({
    mutationFn: () => request('/session', { method: 'DELETE' }),
    onSuccess: () => {
      queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== 'session' });
      queryClient.setQueryData(['session'], { account: null,demo });
      void queryClient.invalidateQueries({queryKey:['session']});
    },
  });
  const subsection: Record<string,string> = {
    '/exchange':'Импорт и выгрузка', '/compare':'Сравнение', '/reconciliation':'Сверка квитанций',
    '/profile':'Личный кабинет', '/profile/settings':'Настройки аккаунта',
  };
  const page = links.find((link) => link.to === location.pathname)?.title ?? subsection[location.pathname] ?? 'Реестр отделений';
  return <div className="workspace">
    <a className="skip-link" href="#main">Перейти к содержанию</a>
    <aside className="sidebar">
      <div className="sidebar-top">
        <Link className="brand-link" to="/" onClick={() => setMenuOpen(false)} aria-label="Энергоучёт, обзор сети"><Brand /></Link>
        <button className="icon-button mobile-toggle" type="button" aria-label={menuOpen ? 'Закрыть меню' : 'Открыть меню'}
          aria-expanded={menuOpen} aria-controls="main-nav" onClick={() => setMenuOpen(!menuOpen)}>
          {menuOpen ? <X size={22} /> : <Menu size={22} />}
        </button>
      </div>
      <nav id="main-nav" aria-label="Разделы сервиса" className={menuOpen ? 'nav-open' : ''}>
        {links.filter((link)=>!link.adminOnly||account.role==='admin').map(({ to, title, icon: Icon }) => <NavLink key={to} to={to} end={to === '/'} onClick={() => setMenuOpen(false)}>
          <Icon size={18} aria-hidden="true" />{title}
        </NavLink>)}
      </nav>
      <div className="sidebar-end">
        <span className="environment-dot" aria-hidden="true" />{demo?'Демонстрационная база':'Рабочая база'}
      </div>
    </aside>
    <div className="workspace-body">
      <header className="topbar">
        <span className="breadcrumb">{page}</span>
        <div className="account">
          <Link className="text-link" to="/profile"><UserRound size={17} aria-hidden="true"/>{roleNames[account.role]}</Link>
          <button type="button" className="icon-button" aria-label="Выйти из сервиса" title="Выйти" onClick={() => signOut.mutate()} disabled={signOut.isPending}><LogOut size={19} /></button>
        </div>
      </header>
      <main id="main" className="content">
        {signOut.error && <p role="alert" className="error">{signOut.error.message}</p>}
        <Routes>
          <Route path="/" element={<Dashboard account={account} showAlerts={profile.data?.preferences.anomalies ?? true} showWork={profile.data?.preferences.work ?? true} />} />
          <Route path="/registry" element={<Registry account={account} />} />
          <Route path="/registry/:branchId" element={<Registry account={account} />} />
          <Route path="/registry/:branchId/plan" element={<Registry account={account} tab="plan" />} />
          <Route path="/registry/:branchId/resources" element={<Registry account={account} tab="resources" />} />
          <Route path="/readings" element={<Readings account={account} />} />
          <Route path="/consumption" element={<Consumption />} />
          <Route path="/exchange" element={<Exchange account={account} demo={demo} />} />
          <Route path="/works" element={<WorkCalendar account={account} />} />
          <Route path="/settings" element={<CatalogSettings account={account} />} />
          <Route path="/profile" element={<PersonalProfile key="account-profile" account={account} />} />
          <Route path="/profile/settings" element={<PersonalProfile key="account-settings" account={account} settings />} />
          <Route path="/documents" element={<DocumentCenter account={account} />} />
          <Route path="/reconciliation" element={<Reconciliation account={account} />} />
          <Route path="/analytics" element={<Analytics account={account} />} />
          <Route path="/compare" element={<Compare />} />
          <Route path="*" element={<div className="notice"><h1>Страница не найдена</h1><Link to="/">К обзору сети</Link></div>} />
        </Routes>
      </main>
    </div>
  </div>;
}

export function App() {
  const session = useQuery({ queryKey: ['session'], queryFn: () => request<{ account: Account | null;demo?:boolean;registration?:string }>('/session') });
  if (session.isPending) return <main className="center-message" role="status">Подключение к сервису…</main>;
  if (session.error) return <main className="center-message"><p role="alert">{session.error.message}</p>
    <button className="secondary" onClick={() => void session.refetch()}>Повторить запрос</button></main>;
  return session.data?.account?<Workspace account={session.data.account} demo={session.data.demo}/>:
    <SignIn key={session.data?.registration} demo={session.data?.demo} registration={session.data?.registration}/>;
}
