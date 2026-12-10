import { useMemo, useRef, useState, type DragEvent } from 'react';
import { FileUp } from 'lucide-react';
import { useImportPeople } from '@/api/hooks';
import type { ImportConsent, ImportResult } from '@/api/types';
import { toast } from '@/components/ui/sonner';
import { announceSetupDone } from '@/lib/setup-events';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet';
import { COLUMN_LABEL, IMPORT_MAX_BYTES, IMPORT_MAX_ROWS, lacksContactColumn, parseCsvText, previewCsv, type PersonColumn } from '@/lib/csv';
import './people.css';

export const SAMPLE_CSV = 'name,phone,email,company\nAsha Rao,9876500001,asha@raotextiles.example,Rao Textiles\nBen Cole,9876500002,ben@colelogistics.example,Cole Logistics\nChitra Iyer,9876500003,chitra@iyerfoods.example,Iyer Foods\n';
const SAMPLE_HREF = `data:text/csv;charset=utf-8,${encodeURIComponent(SAMPLE_CSV)}`;

export const CONSENT_OPTIONS: { id: ImportConsent; label: string; hint: string }[] = [
  { id: 'inbound', label: 'They contacted us first', hint: 'Enquiries, form fills and replies.' },
  { id: 'existing_contact', label: 'They are existing customers', hint: 'People you already work with.' },
  { id: 'cold', label: 'It is a cold list', hint: 'People who have not heard from you yet.' },
];
const CONSENT_WORDS: Record<ImportConsent, string> = { inbound: 'They contacted us first', existing_contact: 'They are existing customers', cold: 'It is a cold list' };
const SHOWN: PersonColumn[] = ['name', 'phone', 'email', 'company'];

interface Picked { name: string; text: string }

/** FileReader instead of File.text() so it works in every browser and in tests. */
function readFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result ?? ''));
    r.onerror = () => reject(new Error('That file could not be read.'));
    r.readAsText(file);
  });
}

/** Right-side drawer: pick a CSV, check the preview, say how you know these people, import, read the summary. */
export default function ImportDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [file, setFile] = useState<Picked | null>(null);
  const [dnd, setDnd] = useState<Picked | null>(null);
  const [consent, setConsent] = useState<ImportConsent | ''>('');
  const [error, setError] = useState('');
  const [drag, setDrag] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const run = useImportPeople();

  const preview = useMemo(() => (file ? previewCsv(file.text) : null), [file]);
  const noContact = !!preview && lacksContactColumn(preview);
  const tooMany = !!preview && preview.total > IMPORT_MAX_ROWS;
  const dndRows = useMemo(() => (dnd ? parseCsvText(dnd.text).length : 0), [dnd]);
  const ready = !!file && !!preview && preview.total > 0 && !noContact && !tooMany && !!consent;

  const reset = () => { setFile(null); setDnd(null); setConsent(''); setError(''); setResult(null); run.reset(); };
  const close = () => { onClose(); setTimeout(reset, 200); };

  async function pick(f: File | undefined | null, kind: 'people' | 'dnd') {
    if (!f) return;
    setError('');
    if (f.size > IMPORT_MAX_BYTES) { setError('That file is larger than 5 MB. Split it into smaller files.'); return; }
    try {
      const text = await readFile(f);
      if (kind === 'people') setFile({ name: f.name, text }); else setDnd({ name: f.name, text });
    } catch (e) { setError(e instanceof Error ? e.message : 'That file could not be read.'); }
  }
  const onDrop = (e: DragEvent) => { e.preventDefault(); setDrag(false); void pick(e.dataTransfer.files?.[0], 'people'); };

  const submit = () => {
    if (!ready || !file || !consent) return;
    setError('');
    run.mutate({ csv: file.text, consent, ...(dnd ? { dnd: dnd.text } : {}) }, {
      onSuccess: (r) => { setResult(r); if (r.created > 0) { toast(`${r.created} ${r.created === 1 ? 'person' : 'people'} added.`); announceSetupDone('people'); } },
      onError: (e) => setError(e instanceof Error ? e.message : 'The import did not work. Try again.'),
    });
  };

  return (
    <Sheet open={open} onOpenChange={(o) => !o && close()}>
      <SheetContent className="pl-imp" aria-describedby="imp-desc">
        <header className="pl-imp-hd">
          <SheetTitle asChild><h2>Import people</h2></SheetTitle>
          <SheetDescription id="imp-desc">Add people from a CSV file. Nothing is sent until you start an agent.</SheetDescription>
        </header>
        {result ? <Summary result={result} fileName={file?.name} /> : (
          <div className="pl-imp-body">
            <section aria-label="File">
              <h3>1. Choose your file</h3>
              <label className={`pl-drop${drag ? ' over' : ''}`} onDragOver={(e) => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)} onDrop={onDrop}>
                <FileUp aria-hidden size={20} />
                <span>{file ? <b>{file.name}</b> : 'Drop a CSV here, or choose a file'}</span>
                <small>{file && preview ? `${preview.total} ${preview.total === 1 ? 'row' : 'rows'} found. Choose another file to replace it.` : 'Up to 5 MB and 5000 people. The first row must be the column names.'}</small>
                <input ref={fileRef} type="file" accept=".csv,text/csv" aria-label="CSV file" onChange={(e) => { void pick(e.target.files?.[0], 'people'); e.target.value = ''; }} />
              </label>
              <a className="pl-sample" href={SAMPLE_HREF} download="people-sample.csv">Download sample CSV</a>
            </section>

            {preview && (
              <section aria-label="Preview">
                <h3>2. Check the preview</h3>
                <p className="pl-imp-note" role="status">
                  {SHOWN.filter((c) => preview.detected[c] !== undefined).length
                    ? <>Found columns: {SHOWN.filter((c) => preview.detected[c] !== undefined).map((c) => COLUMN_LABEL[c]).join(', ')}. Other columns are kept as notes.</>
                    : 'No name, phone, email or company column found.'}
                </p>
                {noContact && <p className="pl-imp-err" role="alert">We could not find a phone or email column. Rename the columns in your file to phone and email, or use the sample as a guide.</p>}
                {tooMany && <p className="pl-imp-err" role="alert">This file has {preview.total} people. The limit is {IMPORT_MAX_ROWS} per import.</p>}
                {preview.rows.length > 0 && (
                  <div className="pl-prev">
                    <table aria-label="First rows">
                      <thead><tr>{SHOWN.map((c) => <th key={c} className={preview.detected[c] === undefined ? 'miss' : ''}>{COLUMN_LABEL[c]}{preview.detected[c] === undefined && <small> not found</small>}</th>)}</tr></thead>
                      <tbody>{preview.rows.map((r, i) => <tr key={i}>{SHOWN.map((c) => <td key={c}>{preview.detected[c] === undefined ? '' : (r[preview.detected[c]!] ?? '')}</td>)}</tr>)}</tbody>
                    </table>
                  </div>
                )}
                {preview.total > preview.rows.length && <p className="pl-imp-note">Showing the first {preview.rows.length} of {preview.total} rows.</p>}
              </section>
            )}

            <fieldset className="pl-consent">
              <legend>{file ? '3. ' : ''}How do you know these people?</legend>
              {CONSENT_OPTIONS.map((o) => (
                <label key={o.id} className={consent === o.id ? 'on' : ''}>
                  <input type="radio" name="import-consent" value={o.id} checked={consent === o.id} onChange={() => setConsent(o.id)} />
                  <span><b>{o.label}</b><small>{o.hint}</small></span>
                </label>
              ))}
              <p className="pl-imp-note">A consent column in your file, if you have one, overrides this for that row.</p>
            </fieldset>

            <section aria-label="Do-not-call numbers">
              <h3>Do-not-call list <small>optional</small></h3>
              <p className="pl-imp-note">Numbers that must not get WhatsApp messages or calls. One number per line, or a CSV with a phone column.</p>
              <label className="ag-btn sm pl-dnd">
                {dnd ? 'Replace list' : 'Choose a list'}
                <input type="file" accept=".csv,.txt,text/csv,text/plain" aria-label="Do-not-call list" onChange={(e) => { void pick(e.target.files?.[0], 'dnd'); e.target.value = ''; }} />
              </label>
              {dnd && <span className="pl-imp-note"> {dnd.name}, {dndRows} {dndRows === 1 ? 'line' : 'lines'} <button type="button" className="pl-link" onClick={() => setDnd(null)}>Remove</button></span>}
            </section>

            {error && <p className="pl-imp-err" role="alert">{error}</p>}
          </div>
        )}
        <footer className="pl-imp-ft">
          {result ? (
            <>
              <button type="button" className="ag-btn" onClick={reset}>Import another file</button>
              <button type="button" className="ag-btn p" onClick={close}>Done</button>
            </>
          ) : (
            <>
              <button type="button" className="ag-btn" onClick={close}>Cancel</button>
              <button type="button" className="ag-btn p" disabled={!ready || run.isPending} onClick={submit}>{run.isPending ? 'Importing' : preview && preview.total ? `Import ${preview.total} ${preview.total === 1 ? 'person' : 'people'}` : 'Import'}</button>
            </>
          )}
        </footer>
      </SheetContent>
    </Sheet>
  );
}

function Summary({ result, fileName }: { result: ImportResult; fileName?: string }) {
  const stats: [string, number][] = [['Added', result.created], ['Already in your list', result.duplicates], ['Skipped (opted out before)', result.skipped], ['Not valid', result.invalidCount ?? result.invalid.length]];
  const more = (result.invalidCount ?? result.invalid.length) - result.invalid.length;
  return (
    <div className="pl-imp-body" role="status" aria-label="Import result">
      <h3>{result.created ? `${result.created} ${result.created === 1 ? 'person' : 'people'} added` : 'No one was added'}</h3>
      <p className="pl-imp-note">{fileName ? `${fileName}. ` : ''}Marked as: {CONSENT_WORDS[result.consent]}.</p>
      <div className="pl-stats">{stats.map(([k, v]) => <div key={k}><b>{v}</b><span>{k}</span></div>)}</div>
      {result.dnd && <p className="pl-imp-note">Do-not-call list: {result.dnd.loaded} {result.dnd.loaded === 1 ? 'number' : 'numbers'} saved{result.dnd.invalid ? `, ${result.dnd.invalid} ${result.dnd.invalid === 1 ? 'line was' : 'lines were'} not a valid number` : ''}.</p>}
      {result.invalid.length > 0 && (
        <section aria-label="Rows that were not valid">
          <h3>Rows we could not use</h3>
          <ul className="pl-inv">{result.invalid.map((r) => <li key={r.row}><b>Row {r.row}</b> {r.reason}</li>)}</ul>
          {more > 0 && <p className="pl-imp-note">and {more} more.</p>}
        </section>
      )}
      {result.warnings && result.warnings.length > 0 && (
        <section aria-label="Notes">
          <h3>Notes</h3>
          <ul className="pl-inv">{result.warnings.slice(0, 5).map((w, i) => <li key={i}>{w}</li>)}</ul>
          {result.warnings.length > 5 && <p className="pl-imp-note">and {result.warnings.length - 5} more.</p>}
        </section>
      )}
    </div>
  );
}
