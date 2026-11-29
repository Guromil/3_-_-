import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Activity, Building2, ChartNoAxesCombined, ClipboardList, Files, Gauge, LayoutDashboard, LogOut, Menu, PanelLeftClose, PanelLeftOpen, Settings2, UserRound, X } from 'lucide-react';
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
import { AssistantChat } from './AssistantChat';

const sections = [
  { title: 'Обзор', icon: LayoutDashboard, items: [{ to: '/', title: 'Обзор' }] },
  { title: 'Отделения', icon: Building2, items: [{ to: '/registry', title: 'Реестр отделений' }] },
  { title: 'Ресурсы', icon: Gauge, items: [
    { to: '/readings', title: 'Показания' }, { to: '/consumption', title: 'Потребление' }, { to: '/exchange', title: 'Импорт и выгрузка' },
  ] },
  { title: 'Аналитика', icon: ChartNoAxesCombined, items: [
    { to: '/analytics', title: 'Отклонения' }, { to: '/compare', title: 'Сравнение' },
  ] },
  { title: 'Работы', icon: ClipboardList, items: [{ to: '/works', title: 'Работы' }] },
  { title: 'Документы', icon: Files, items: [
    { to: '/documents', title: 'Документы и отчёты' }, { to: '/reconciliation', title: 'Сверка квитанций' },
  ] },
];

const roleNames = {
  admin: 'Администратор', director: 'Руководитель', operations: 'Эксплуатация',
  regional: 'Региональный менеджер', employee: 'Сотрудник ОПС',
};

export function Brand() {
  return <div className="brand"><img src="/energy.svg" alt="" width="39" height="39" />
    <div><strong>Энергоучёт</strong><small>Отделения почтовой связи</small></div>
  </div>;
}

function SignIn({ setup }: { setup: boolean }) {
  const queryClient = useQueryClient();
  const signIn = useMutation({
    mutationFn: (body: { login: string; password: string; name?: string }) => request(setup ? '/register' : '/session', post(body)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['session'] }),
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    signIn.mutate({ login: String(data.get('login')), password: String(data.get('password')),
      ...(setup ? { name: String(data.get('name')) } : {}) });
  }
  return <main className="signin">
    <div className="signin-intro">
      <Brand />
      <div className="signin-title">
        <Activity size={34} aria-hidden="true" />
        <h1>Энергоучёт почтовой сети</h1>
        <p>Показания, потребление и работы по отделениям.</p>
      </div>
    </div>
    <div className="signin-body">
      <form className="form-stack signin-form" onSubmit={submit}>
        <h2>{setup ? 'Создать первого администратора' : 'Вход в сервис'}</h2>
        {setup && <label>Имя<input name="name" required maxLength={120} autoComplete="name" /></label>}
        <label>Логин<input name="login" required maxLength={40} autoComplete="username" /></label>
        <label>Пароль<input name="password" type="password" required minLength={setup ? 12 : undefined} autoComplete={setup ? 'new-password' : 'current-password'} /></label>
        {signIn.error && <p role="alert" className="error">{signIn.error.message}</p>}
        <button className="primary" disabled={signIn.isPending}>{signIn.isPending ? 'Подключаемся…' : setup ? 'Создать аккаунт' : 'Войти'}</button>
      </form>
    </div>
  </main>;
}

function Workspace({ account }: { account: Account }) {
  const drawer = useRef<HTMLDialogElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [compact, setCompact] = useState(() => {
    try { return localStorage.getItem('navigation-compact') === 'true'; } catch { return false; }
  });
  function toggleSidebar() {
    setCompact(!compact);
    try { localStorage.setItem('navigation-compact', String(!compact)); } catch { /* Storage is optional. */ }
  }
  useEffect(() => {
    const desktop = window.matchMedia('(min-width: 960px)');
    const onChange = () => { if (desktop.matches) drawer.current?.close(); };
    desktop.addEventListener('change', onChange);
    return () => desktop.removeEventListener('change', onChange);
  }, []);
  const closeMenu = () => drawer.current?.close();
  const queryClient = useQueryClient();
  const location = useLocation();
  const profile = useMyProfile();
  useAppearance(profile.data);
  const signOut = useMutation({
    mutationFn: () => request('/session', { method: 'DELETE' }),
    onSuccess: async () => {
      await queryClient.cancelQueries();
      queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== 'session' });
      queryClient.setQueryData(['session'], { account: null });
      void queryClient.invalidateQueries({ queryKey: ['session'] });
    },
  });
  const active = sections.find(({ items }) => items.some(({ to }) => to === location.pathname || to !== '/' && location.pathname.startsWith(to + '/')));
  const branch = new URLSearchParams(location.search).get('branch');
  const name = profile.data?.profile.fullName || account.name || account.login;
  const navigation = <nav className="menu-links" aria-label="Разделы сервиса">
          {sections.map(({ items, title, icon: Icon }) => <Link key={title} to={items[0].to}
            aria-current={active?.title === title ? 'page' : undefined} title={title} aria-label={title} onClick={closeMenu}><Icon size={19} aria-hidden="true" /><span>{title}</span></Link>)}
        </nav>;
  return <div className="workspace" data-compact={compact}>
    <a className="skip-link" href="#main">Перейти к содержанию</a>
    <header className="workspace-header">
      <Link className="workspace-title" to="/"><img src="/energy.svg" alt="" width="30" height="30" />Энергоучёт</Link>
      <div className="desktop-account">
        <Link to="/profile" title={name} className="header-profile"><UserRound size={19} aria-hidden="true" /><span>{name}</span></Link>
        <button className="menu-control" aria-label="Выйти из аккаунта" title="Выйти" disabled={signOut.isPending} onClick={() => signOut.mutate()}><LogOut size={18} /></button>
      </div>
      <button type="button" className="menu-control mobile-menu-button" aria-label="Открыть меню" aria-expanded={menuOpen} aria-haspopup="dialog"
        aria-controls="workspace-menu" onClick={() => { drawer.current?.showModal(); setMenuOpen(true); }}><Menu size={22} /></button>
    </header>
    <dialog ref={drawer} id="workspace-menu" className="workspace-menu" aria-labelledby="menu-title"
      onClose={() => setMenuOpen(false)} onClick={event => { if (event.target === event.currentTarget) closeMenu(); }}>
      <div className="menu-sheet">
        <div className="menu-heading"><h2 id="menu-title">Меню</h2>
          <button className="menu-control" aria-label="Закрыть меню" onClick={closeMenu}><X size={21} /></button></div>
        {navigation}
        <footer className="menu-footer">
          <Link to="/profile" className="menu-profile" onClick={closeMenu}>
            <UserRound size={21} /><span><strong>{name}</strong><small>{roleNames[account.role]}</small></span>
          </Link>
          <button className="menu-logout" onClick={() => { closeMenu(); signOut.mutate(); }} disabled={signOut.isPending}><LogOut size={17} />Выйти</button>
        </footer>
      </div>
    </dialog>
    <aside className="desktop-rail">
      <div id="desktop-sections">{navigation}</div>
      <button type="button" className="rail-toggle" onClick={toggleSidebar} aria-controls="desktop-sections"
        aria-expanded={!compact} aria-label={compact ? 'Развернуть меню' : 'Свернуть меню'} title={compact ? 'Развернуть меню' : 'Свернуть меню'}>
        {compact ? <PanelLeftOpen size={19} /> : <PanelLeftClose size={19} />}<span>Свернуть меню</span>
      </button>
    </aside>
    <AssistantChat key={account.login} />
    <div className="workspace-body">
      <main id="main" className="content">
        {!!active && active.items.length > 1 && <nav className="section-tabs" aria-label={active.title}>
          {active.items.map(({ to, title }) => <NavLink key={to} to={branch && !['/exchange', '/compare'].includes(to) ? { pathname: to, search: '?branch=' + encodeURIComponent(branch) } : to}>{title}</NavLink>)}
        </nav>}
        {signOut.error && <p role="alert" className="error">{signOut.error.message}</p>}
        <Routes>
          <Route path="/" element={<Dashboard account={account} showAlerts={profile.data?.preferences.anomalies ?? true} showWork={profile.data?.preferences.work ?? true} />} />
          <Route path="/registry" element={<Registry account={account} />} />
          <Route path="/registry/:branchId" element={<Registry account={account} />} />
          <Route path="/registry/:branchId/plan" element={<Registry account={account} tab="plan" />} />
          <Route path="/registry/:branchId/resources" element={<Registry account={account} tab="resources" />} />
          <Route path="/registry/:branchId/documents" element={<Registry account={account} tab="documents" />} />
          <Route path="/readings" element={<Readings key={branch} account={account} />} />
          <Route path="/consumption" element={<Consumption />} />
          <Route path="/exchange" element={<Exchange account={account} />} />
          <Route path="/works" element={<WorkCalendar account={account} />} />
          <Route path="/settings" element={<CatalogSettings account={account} />} />
          <Route path="/profile" element={<>
            {account.role === 'admin' && <Link className="text-link admin-link" to="/settings"><Settings2 size={17} />Справочники и доступ</Link>}
            <PersonalProfile key="account-profile" account={account} />
          </>} />
          <Route path="/profile/settings" element={<PersonalProfile key="account-settings" account={account} settings />} />
          <Route path="/documents" element={<DocumentCenter account={account} />} />
          <Route path="/reconciliation" element={<Reconciliation account={account} />} />
          <Route path="/analytics" element={<Analytics account={account} />} />
          <Route path="/compare" element={<Compare />} />
          <Route path="*" element={<div className="notice"><h1>Страница не найдена</h1><Link to="/">К обзору</Link></div>} />
        </Routes>
      </main>
    </div>
  </div>;
}

export function App() {
  const session = useQuery({ queryKey: ['session'], queryFn: () => request<{ account: Account | null; registration?: string }>('/session') });
  if (session.isPending) return <main className="center-message" role="status">Подключение к сервису…</main>;
  if (session.error) return <main className="center-message"><p role="alert">{session.error.message}</p>
    <button className="secondary" onClick={() => void session.refetch()}>Повторить запрос</button></main>;
  return session.data?.account ? <Workspace account={session.data.account} /> : <SignIn setup={session.data?.registration === 'setup'} />;
}
