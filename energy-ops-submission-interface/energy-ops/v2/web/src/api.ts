export type Account = {
  login: string;
  name: string;
  role: 'admin' | 'director' | 'operations' | 'regional' | 'employee';
  regionId?: number;
  branchId?: number;
};

export type Branch = {
  id: number;
  regionId: number;
  region: string;
  name: string;
  code: string;
  type: string;
  address: string;
  area: string;
  floors: number;
  hours: string;
  contact: string;
};

export type Meter = {
  id: number;
  branchId: number;
  branch: string;
  resource: string;
  label: string;
  unit: string;
  lastDay: string | null;
  lastValue: string | null;
};

export type Reading = {
  meterId: number;
  branch: string;
  label: string;
  day: string;
  value: string;
  unit: string;
};

export type Alert = {
  branchId: number;
  name: string;
  region: string;
  actual: number;
  baseline: number;
  threshold: number;
  deviation: number;
  peers: number;
  excessKopecks: number | null;
  savingsKopecks: number | null;
};

export type Summary = {
  month: string;
  resource: string;
  unit: string;
  branches: number;
  applicable: number;
  complete: number;
  rated: number;
  priced: number;
  costKopecks: number | null;
  previousCostKopecks: number | null;
  openWork: number;
  overdueWork: number;
  upcomingWork: number;
  alerts: Alert[];
  trend: { month: string; volume: number | null; complete: number }[];
};

export type Work = {
  id: number; branch: string; title: string; due: string; completed: boolean;
  kind: string; kindName: string; assignee: string; notes: string;
};

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch('/api/v1' + path, init);
  if (!response.ok) {
    const error = await response.json().catch(() => null) as { message?: string } | null;
    throw new Error(error?.message ?? 'Запрос не выполнен. Попробуйте ещё раз.');
  }
  return response.status === 204 ? undefined as T : response.json() as Promise<T>;
}

export function post(body: unknown): RequestInit {
  return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}
