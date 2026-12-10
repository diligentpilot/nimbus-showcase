import { useState, type FormEvent } from 'react';
import { CheckCircle2, FileSpreadsheet, Plug } from 'lucide-react';
import type { SetupField, SetupFormBlock } from '@/api/chat-types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useChatActions } from '../actions';
import { BlockShell, DonePill, Kicker } from './shared';

/** What the done pill says once a question card is answered. */
export function answerText(f: SetupField, v: string | undefined): string {
  if (f.type === 'choice') return `${f.label.replace(/\?$/, '')}: ${f.options?.find((o) => o.value === v)?.label ?? v ?? ''}`;
  if (f.type === 'connect') return v === 'later' ? `${f.label}: I will ask again before it starts` : `${f.label}: connected`;
  return `${f.label}: ${v ?? ''}`;
}

/** One setup question at a time ("1 of 3"): option buttons, a single connect button, or one text field. Answering collapses it to a done pill. */
function QuestionCard({ data }: { data: SetupFormBlock }) {
  const { submitForm } = useChatActions();
  const f = data.fields[0]!;
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [connecting, setConnecting] = useState(false);
  if (data.status === 'submitted') return <DonePill>{answerText(f, data.values?.[f.name])}</DonePill>;
  const answer = (v: string) => submitForm(data.formId, { [f.name]: v });
  return (
    <BlockShell label={data.title}>
      <div className="space-y-2 p-3.5">
        <Kicker progress={data.step}>Setup</Kicker>
        <h4 className="text-[15px] font-semibold leading-snug">{f.question ?? f.label}</h4>
        {data.intro && <p className="text-[13px] text-muted-foreground">{data.intro}</p>}
        {f.type === 'choice' && (
          <div className="flex flex-col gap-1.5 pt-1">
            {f.options?.map((o) => (
              <button key={o.value} type="button" onClick={() => answer(o.value)} className="rounded-xl border bg-card px-3.5 py-2.5 text-left text-[14px] font-semibold transition-colors hover:border-primary hover:bg-accent">
                {o.label}{o.hint && <small className="block text-xs font-medium text-muted-foreground">{o.hint}</small>}
              </button>
            ))}
          </div>
        )}
        {f.type === 'connect' && (
          <div className="flex flex-wrap items-center gap-2 pt-1.5">
            <Button size="sm" className="rounded-xl" disabled={connecting} onClick={() => { setConnecting(true); setTimeout(() => answer('connected'), 700); }}>{connecting ? 'Connecting...' : (f.button ?? `Connect ${f.label}`)}</Button>
            <Button size="sm" variant="ghost" className="rounded-xl text-muted-foreground" disabled={connecting} onClick={() => answer('later')}>Later</Button>
          </div>
        )}
        {(f.type === 'email' || f.type === 'text' || f.type === 'url') && (
          <form className="flex flex-col gap-2 pt-1" noValidate onSubmit={(e) => { e.preventDefault(); if (!text.trim()) { setError(`Add ${f.label.toLowerCase()} to continue`); return; } answer(text.trim()); }}>
            <Input aria-label={f.label} type={f.type} value={text} placeholder={f.placeholder} aria-invalid={!!error} onChange={(e) => { setText(e.target.value); setError(''); }} />
            {error && <p role="alert" className="text-xs text-danger">{error}</p>}
            <div><Button type="submit" size="sm" className="rounded-xl">{f.button ?? 'Save'}</Button></div>
          </form>
        )}
      </div>
    </BlockShell>
  );
}

export function SetupForm({ data }: { data: SetupFormBlock }) {
  if (data.step && data.fields.length === 1) return <QuestionCard data={data} />;
  return <ClassicSetupForm data={data} />;
}

function ClassicSetupForm({ data }: { data: SetupFormBlock }) {
  const { submitForm, parseCsv } = useChatActions();
  const [values, setValues] = useState<Record<string, string>>(data.values ?? {});
  const [preview, setPreview] = useState<{ name: string; columns: string[]; rows: string[][]; total: number } | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const submitted = data.status === 'submitted';
  const set = (k: string, v: string) => { setValues((p) => ({ ...p, [k]: v })); setErrors((p) => ({ ...p, [k]: '' })); };

  async function onFile(f: File | undefined) {
    if (!f) return;
    const text = await f.text();
    const res = await parseCsv(f.name, text);
    setPreview({ name: f.name, ...res });
    set('leads', f.name);
  }
  function onSubmit(e: FormEvent) {
    e.preventDefault();
    const errs: Record<string, string> = {};
    for (const f of data.fields) if (f.required && !values[f.name]?.trim()) errs[f.name] = `Add ${f.label.toLowerCase()} to continue`;
    setErrors(errs);
    if (Object.keys(errs).length) return;
    submitForm(data.formId, values);
  }

  return (
    <BlockShell label={data.title}>
      <form onSubmit={onSubmit} noValidate>
        <div className="border-b px-4 py-3"><h4 className="text-[15px] font-semibold">{data.title}</h4>{data.intro && <p className="mt-0.5 text-[13px] text-muted-foreground">{data.intro}</p>}</div>
        <div className="space-y-4 px-4 py-4">
          {data.done?.map((d) => <p key={d.label} className="flex items-center gap-2 text-sm text-success"><CheckCircle2 aria-hidden className="size-4" /><span className="text-foreground">{d.label}</span></p>)}
          {data.fields.map((f) => (
            <div key={f.name} className="space-y-1.5">
              <Label htmlFor={`${data.formId}-${f.name}`}>{f.label}{f.required && <span className="text-muted-foreground"> (required)</span>}</Label>
              <FieldInput id={`${data.formId}-${f.name}`} field={f} value={values[f.name] ?? ''} disabled={submitted} onChange={(v) => set(f.name, v)} onFile={onFile} invalid={!!errors[f.name]} />
              {f.help && !errors[f.name] && <p className="text-xs text-muted-foreground">{f.help}</p>}
              {errors[f.name] && <p role="alert" className="text-xs text-danger">{errors[f.name]}</p>}
              {f.type === 'csv' && preview && (
                <div className="overflow-x-auto rounded-md border bg-muted/60 text-xs" data-testid="csv-preview">
                  <p className="flex items-center gap-1.5 border-b px-3 py-1.5 font-medium"><FileSpreadsheet aria-hidden className="size-3.5" />{preview.name}: {preview.total} people found</p>
                  <table className="w-full"><thead><tr>{preview.columns.map((c) => <th key={c} className="px-3 py-1 text-left font-medium text-muted-foreground">{c}</th>)}</tr></thead>
                    <tbody>{preview.rows.slice(0, 3).map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j} className="px-3 py-1">{c}</td>)}</tr>)}</tbody></table>
                </div>
              )}
            </div>
          ))}
        </div>
        <div className="border-t bg-muted/60 px-4 py-3">
          {submitted ? <p className="flex items-center gap-2 text-sm text-success"><CheckCircle2 aria-hidden className="size-4" /> <span className="text-foreground">Saved. Preparing a preview.</span></p> : <Button type="submit">{data.submitLabel ?? 'Save'}</Button>}
        </div>
      </form>
    </BlockShell>
  );
}

function FieldInput({ id, field, value, disabled, onChange, onFile, invalid }: { id: string; field: SetupField; value: string; disabled: boolean; onChange: (v: string) => void; onFile: (f: File | undefined) => void; invalid: boolean }) {
  if (field.type === 'csv') return <Input id={id} type="file" accept=".csv,text/csv" disabled={disabled} aria-invalid={invalid} onChange={(e) => onFile(e.target.files?.[0])} />;
  if (field.type === 'select' || field.type === 'connect') {
    return (
      <Select value={value} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger id={id} aria-invalid={invalid}>{field.type === 'connect' && <Plug aria-hidden className="size-4" />}<SelectValue placeholder="Choose one" /></SelectTrigger>
        <SelectContent>{field.options?.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}</SelectContent>
      </Select>
    );
  }
  return <Input id={id} type={field.type === 'text' ? 'text' : field.type} value={value} placeholder={field.placeholder} disabled={disabled} aria-invalid={invalid} onChange={(e) => onChange(e.target.value)} />;
}
