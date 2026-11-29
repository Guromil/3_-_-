import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Edit3, Map } from 'lucide-react';
import { createPlanEditor, drawPlan } from '../../../plan-editor.mjs';
import { validatePlan } from '../../../plans.mjs';
import { post, request, type Branch } from './api';
import './plan.css';

type Plan = { revision: number; floors: unknown[] };

function PlanPreview({ floors }: { floors: unknown[] }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (ref.current) drawPlan(floors, ref.current);
  }, [floors]);
  return <div ref={ref} className="branch-plan" />;
}

function PlanEditor({ branch, initial, onClose }: { branch: Branch; initial: Plan; onClose: () => void }) {
  const canvas = useRef<HTMLDivElement>(null);
  const controls = useRef<HTMLDivElement>(null);
  const current = useRef<ReturnType<typeof createPlanEditor> | null>(null);
  const [validation, setValidation] = useState('');
  const client = useQueryClient();
  const save = useMutation({
    mutationFn: (floors: unknown[]) => request<Plan>(`/branches/${branch.id}/plan`, {
      ...post({ revision: initial.revision, floors }),
      method: 'PUT',
    }),
    onSuccess: (plan) => {
      client.setQueryData(['branch-plan', branch.id], plan);
      onClose();
    },
  });
  useEffect(() => {
    if (!canvas.current || !controls.current) return;
    const editor = createPlanEditor(controls.current, {
      canvas: canvas.current,
      floorCount: () => branch.floors,
      matchingTemplates: true,
    });
    current.current = editor;
    editor.load(initial.floors);
    return () => {
      current.current = null;
      editor.destroy();
    };
  }, [branch.floors, initial]);

  function submit() {
    if (!current.current) return;
    setValidation('');
    save.reset();
    try {
      save.mutate(validatePlan(current.current.value(), branch.floors));
    } catch (error) {
      setValidation(error instanceof Error ? error.message : 'Проверьте план перед сохранением.');
    }
  }

  return <>
    <div className="floor-plan-actions">
      <button className="primary" type="button" disabled={save.isPending} onClick={submit}>Сохранить план</button>
      <button className="secondary" type="button" disabled={save.isPending} onClick={onClose}>Отмена</button>
    </div>
    {(validation || save.error) && <p className="error" role="alert">{validation || save.error?.message}</p>}
    <div className="floor-plan-editor" inert={save.isPending}>
      <div ref={controls} className="floor-plan-controls" />
      <div ref={canvas} className="editor-canvas" />
    </div>
  </>;
}

export function BranchPlan({ branch, canEdit }: { branch: Branch; canEdit: boolean }) {
  const [draft, setDraft] = useState<Plan | null>(null);
  const plan = useQuery({
    queryKey: ['branch-plan', branch.id],
    queryFn: () => request<Plan>(`/branches/${branch.id}/plan`),
  });
  return <section className="panel record-panel floor-plan" aria-labelledby="floor-plan-title">
    <div className="floor-plan-heading">
      <h2 id="floor-plan-title"><Map size={21} aria-hidden="true" /> План помещения</h2>
      {!draft && canEdit && plan.data && <button className="secondary" type="button" onClick={() => setDraft(plan.data)}>
        <Edit3 size={16} aria-hidden="true" />{plan.data.floors.length ? 'Редактировать план' : 'Добавить план'}
      </button>}
    </div>
    {plan.isPending && <p role="status" className="muted">Загружаем план…</p>}
    {plan.error && !draft && <div className="floor-plan-actions"><p className="error" role="alert">{plan.error.message}</p>
      <button className="secondary" onClick={() => void plan.refetch()}>Повторить запрос</button></div>}
    {draft ? <PlanEditor branch={branch} initial={draft} onClose={() => { setDraft(null); void plan.refetch(); }} />
      : plan.data && (plan.data.floors.length ? <PlanPreview floors={plan.data.floors} />
        : <p className="muted">Для этого отделения план ещё не добавлен.</p>)}
  </section>;
}
