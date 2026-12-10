import { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import type { Agent, StepKind } from '@/api/types';
import { useSetSteps } from '@/api/hooks';
import { toast } from '@/components/ui/sonner';
import { STEP_KINDS, addStep, blankSteps, editStep, moveStep, removeStep, stepKind, stepsChanged } from './logic';

/** Editable plan. Edits stay in a draft until "Save changes", then go to the mock layer (setSteps). */
export function StepsEditor({ agent }: { agent: Agent }) {
  const save = useSetSteps();
  const [draft, setDraft] = useState(agent.steps);
  const saved = JSON.stringify(agent.steps);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => setDraft(agent.steps), [saved]);
  const dirty = stepsChanged(draft, agent.steps), blanks = blankSteps(draft);
  return (
    <section className="tile ag-sec" aria-label="Steps">
      <h3>Steps<small>Edit the wording, timing and order. The agent follows them from the top.</small></h3>
      {draft.length === 0 && <p className="ag-muted" style={{ fontSize: 13 }}>No steps yet. Add the first thing this agent should do.</p>}
      <ol style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {draft.map((s, i) => (
          <li key={s.id} className="ag-stp">
            <b aria-hidden>{i + 1}</b>
            <select className="ag-in kind" aria-label={`Step ${i + 1} type`} value={stepKind(s)} onChange={(e) => setDraft(editStep(draft, s.id, { kind: e.target.value as StepKind }))}>
              {STEP_KINDS.map((k) => <option key={k.kind} value={k.kind}>{k.label}</option>)}
            </select>
            <input className="ag-in what" aria-label={`Step ${i + 1} wording`} placeholder="What it does, for example send a WhatsApp intro" value={s.text} onChange={(e) => setDraft(editStep(draft, s.id, { text: e.target.value }))} />
            <input className="ag-in when" aria-label={`Step ${i + 1} timing`} placeholder="When, for example Day 3" value={s.timing ?? ''} onChange={(e) => setDraft(editStep(draft, s.id, { timing: e.target.value }))} />
            <span className="acts" style={{ display: 'flex', gap: 4 }}>
              <button type="button" className="ag-btn sm" aria-label={`Move step ${i + 1} up`} disabled={i === 0} onClick={() => setDraft(moveStep(draft, s.id, -1))}><ArrowUp size={14} /></button>
              <button type="button" className="ag-btn sm" aria-label={`Move step ${i + 1} down`} disabled={i === draft.length - 1} onClick={() => setDraft(moveStep(draft, s.id, 1))}><ArrowDown size={14} /></button>
              <button type="button" className="ag-btn sm" aria-label={`Remove step ${i + 1}`} onClick={() => setDraft(removeStep(draft, s.id))}><Trash2 size={14} /></button>
            </span>
          </li>
        ))}
      </ol>
      {blanks > 0 && <p className="ag-err" role="alert">Add some words to {blanks === 1 ? 'the empty step' : 'each empty step'} to save.</p>}
      <p className="ag-muted" style={{ fontSize: 12, margin: '8px 0 0' }}>
        You can personalize messages with {'{first_name}'}, {'{company}'}, {'{city}'}, {'{industry}'}, or {'{business_summary}'}.
      </p>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 12 }}>
        <button type="button" className="ag-btn" onClick={() => setDraft(addStep(draft))}><Plus size={14} /> Add step</button>
        <button type="button" className="ag-btn p" disabled={!dirty || blanks > 0 || save.isPending}
          onClick={() => save.mutate({ id: agent.id, steps: draft.map((s) => ({ ...s, text: s.text.trim() })) }, { onSuccess: () => toast('Steps saved. The agent follows them from the next run.') })}>Save changes</button>
        {dirty && <button type="button" className="ag-btn" onClick={() => setDraft(agent.steps)}>Discard changes</button>}
      </div>
    </section>
  );
}
