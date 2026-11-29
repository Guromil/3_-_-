import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useMutation } from '@tanstack/react-query';
import { ArrowUp, MessageCircle, X } from 'lucide-react';
import { Link, useLocation } from 'react-router-dom';
import { post, request } from './api';

type Reply = { answer: string; link?: { label: string; path: string } };
type Turn = { question: string; reply: Reply };

const suggestions = ['Как внести показание?', 'Как сравнить периоды?', 'Какие отделения мне доступны?'];

export function AssistantChat() {
  const location = useLocation();
  const dialog = useRef<HTMLDialogElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const feed = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState('');
  const [turns, setTurns] = useState<Turn[]>([]);
  const ask = useMutation({
    mutationFn: ({ question, previousQuestion, branchId, resource, month }: {
      question: string; previousQuestion: string; branchId: number; resource: string; month: string;
    }) => request<Reply>('/assistant', post({ question, previousQuestion, branchId, resource, month })),
    onSuccess: (reply, { question }) => {
      setTurns((current) => [...current, { question, reply }]);
      setDraft('');
    },
  });

  useEffect(() => {
    if (expanded && feed.current) feed.current.scrollTop = feed.current.scrollHeight;
  }, [expanded, turns, ask.isPending]);

  function send(question: string) {
    if (!question.trim() || ask.isPending) return;
    const params = new URLSearchParams(location.search);
    const current = location.pathname.match(/^\/registry\/(\d+)/);
    ask.mutate({
      question: question.trim(),
      previousQuestion: turns.at(-1)?.question ?? '',
      branchId: Number(current?.[1] ?? params.get('branch')) || 0,
      resource: params.get('resource') ?? '',
      month: params.get('month') ?? '',
    });
  }

  function openChat() {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    setExpanded(true);
    composer.current?.focus();
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    send(draft);
  }

  return <>
    <button className="assistant-trigger" type="button" ref={trigger} title="Помощник" aria-label="Помощник" aria-expanded={expanded} aria-haspopup="dialog" aria-controls="workspace-assistant"
      onClick={openChat}>
      <MessageCircle size={21} aria-hidden="true" />
    </button>
    <dialog ref={dialog} className="assistant-dialog" id="workspace-assistant" aria-labelledby="assistant-title"
      onClose={() => { setExpanded(false); trigger.current?.focus(); }}>
      <header className="assistant-header">
        <div className="assistant-mark"><MessageCircle size={19} aria-hidden="true" /></div>
        <div><h2 id="assistant-title">Помощник</h2><p>Навигация и данные по вашим ОПС</p></div>
        <button type="button" className="icon-button" aria-label="Закрыть чат" onClick={() => dialog.current?.close()}><X size={19} /></button>
      </header>
      <div className="assistant-feed" ref={feed} role="log" aria-label="Переписка" tabIndex={0}>
        {turns.length === 0 && !ask.isPending && <div className="assistant-intro">
          <p>Подскажу, куда перейти, или найду показания и расход по доступным вам отделениям.</p>
          <div className="assistant-suggestions">
            {suggestions.map((text) => <button key={text} type="button" className="secondary" onClick={() => { setDraft(text); send(text); }}>{text}</button>)}
          </div>
        </div>}
        {turns.map(({ question, reply }, index) => <div className="assistant-turn" key={index}>
          <p className="assistant-question">{question}</p>
          <div className="assistant-answer"><p>{reply.answer}</p>
            {reply.link && <Link to={reply.link.path} className="text-link" onClick={() => dialog.current?.close()}>
              {reply.link.label}
            </Link>}
          </div>
        </div>)}
        {ask.isPending && <div className="assistant-turn"><p className="assistant-question">{ask.variables.question}</p>
          <p className="assistant-answer" role="status">Ищу ответ…</p></div>}
        {ask.error && <p className="error" role="alert">{ask.error.message}</p>}
      </div>
      <form className="assistant-composer" onSubmit={submit}>
        <label className="sr-only" htmlFor="assistant-question">Ваш вопрос</label>
        <textarea id="assistant-question" ref={composer} value={draft} maxLength={600} rows={2} placeholder="Ваш вопрос"
          onChange={(event) => setDraft(event.target.value)} readOnly={ask.isPending}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              send(draft);
            }
          }} />
        <button className="primary" type="submit" aria-label="Отправить вопрос" disabled={!draft.trim() || ask.isPending}><ArrowUp size={19} /></button>
      </form>
    </dialog>
  </>;
}
