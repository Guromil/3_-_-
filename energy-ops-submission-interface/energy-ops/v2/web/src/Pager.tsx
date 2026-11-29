import { ChevronLeft, ChevronRight } from 'lucide-react';

export function Pager({ page, more, pending, onChange }: {
  page: number; more: boolean; pending?: boolean; onChange: (page: number) => void;
}) {
  if (page === 0 && !more) return null;
  return <nav className="pagination" aria-label="Страницы таблицы">
    <button className="secondary icon-button" type="button" aria-label="Предыдущая страница" disabled={pending || page === 0}
      onClick={() => onChange(page - 1)}><ChevronLeft size={18} /></button>
    <span aria-live="polite">Страница {page + 1}</span>
    <button className="secondary icon-button" type="button" aria-label="Следующая страница" disabled={pending || !more}
      onClick={() => onChange(page + 1)}><ChevronRight size={18} /></button>
  </nav>;
}
