import { useState, type FormEvent } from 'react';
import { Activity, Building2, ClipboardList, Gauge, LayoutDashboard, LogOut, Menu, X, Zap } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, NavLink, Route, Routes, useLocation } from 'react-router-dom';
import { post, request, type Account } from './api';
import { Dashboard } from './Dashboard';
import { Readings, Registry, Works } from './Records';

const links = [
  { to: '/', title: 'Обзор сети', icon: LayoutDashboard },
  { to: '/registry', title: 'Реестр отделений', icon: Building2 },
  { to: '/readings', title: 'Показания', icon: Gauge },
  { to: '/works', title: 'Работы', icon: ClipboardList },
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

function SignIn() {
  const queryClient = useQueryClient();
  const signIn = useMutation({
    mutationFn: (body: { login: string; password: string }) => request('/session', post(body)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['session'] }),
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    signIn.mutate({ login: String(form.get('login')), password: String(form.get('password')) });
  }
  return <main className="signin">
    <div className="signin-intro">
      <Brand />
      <div className="signin-title">
        <Activity size={34} aria-hidden="true" />
        <h1>Диспетчерская сети ОПС</h1>
        <p>Показания, отклонения и работы по отделениям.</p>
      </div>
      <span>Синтетические данные</span>
    </div>
    <div className="signin-body">
      <form className="form-stack signin-form" onSubmit={submit}>
        <h2>Вход в сервис</h2>
        <p className="muted">Используйте учётную запись стенда.</p>
        <label>Логин<input name="login" required maxLength={40} autoComplete="username" /></label>
        <label>Пароль<input name="password" type="password" required autoComplete="current-password" /></label>
        {signIn.error && <p role="alert" className="error">{signIn.error.message}</p>}
        <button className="primary" disabled={signIn.isPending}>{signIn.isPending ? 'Вход…' : 'Войти'}</button>
      </form>
    </div>
  </main>;
}

function Workspace({ account }: { account: Account }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const queryClient = useQueryClient();
  const location = useLocation();
  const signOut = useMutation({
    mutationFn: () => request('/session', { method: 'DELETE' }),
    onSuccess: () => {
      queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== 'session' });
      queryClient.setQueryData(['session'], { account: null });
    },
  });
  const page = links.find((link) => link.to === location.pathname)?.title ?? 'Реестр отделений';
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
        {links.map(({ to, title, icon: Icon }) => <NavLink key={to} to={to} end={to === '/'} onClick={() => setMenuOpen(false)}>
          <Icon size={18} aria-hidden="true" />{title}
        </NavLink>)}
      </nav>
      <div className="sidebar-end">
        <span className="environment-dot" aria-hidden="true" />Демонстрационная база
      </div>
    </aside>
    <div className="workspace-body">
      <header className="topbar">
        <span className="breadcrumb">{page}</span>
        <div className="account">
          <span>{roleNames[account.role]}</span>
          <button type="button" className="icon-button" aria-label="Выйти из сервиса" title="Выйти" onClick={() => signOut.mutate()} disabled={signOut.isPending}><LogOut size={19} /></button>
        </div>
      </header>
      <main id="main" className="content">
        {signOut.error && <p role="alert" className="error">{signOut.error.message}</p>}
        <Routes>
          <Route path="/" element={<Dashboard account={account} />} />
          <Route path="/registry" element={<Registry account={account} />} />
          <Route path="/registry/:branchId" element={<Registry account={account} />} />
          <Route path="/readings" element={<Readings account={account} />} />
          <Route path="/works" element={<Works account={account} />} />
          <Route path="*" element={<div className="notice"><h1>Страница не найдена</h1><Link to="/">К обзору сети</Link></div>} />
        </Routes>
      </main>
    </div>
  </div>;
}

export function App() {
  const session = useQuery({ queryKey: ['session'], queryFn: () => request<{ account: Account | null }>('/session') });
  if (session.isPending) return <main className="center-message" role="status">Подключение к сервису…</main>;
  if (session.error) return <main className="center-message"><p role="alert">{session.error.message}</p>
    <button className="secondary" onClick={() => void session.refetch()}>Повторить запрос</button></main>;
  return session.data?.account ? <Workspace account={session.data.account} /> : <SignIn />;
}
