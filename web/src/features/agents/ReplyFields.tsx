import type { AgentReplies } from '@/api/types';

export const NO_REPLIES: AgentReplies = { enabled: false, audience: 'everyone', newPeoplePerDay: 200, instructions: '', bookingLink: null, answersNewPeopleOn: [] };
export const replyError = (r: AgentReplies): string | null => (r.bookingLink && !/^https?:\/\/\S+$/i.test(r.bookingLink) ? 'The booking link must start with http:// or https://' : null);

/** What every agent that answers needs: instructions and, when meetings are wanted, a booking link. */
export function ReplyFields({ value, onChange }: { value: AgentReplies; onChange: (v: AgentReplies) => void }) {
  const err = replyError(value);
  return (
    <>
      <div className="ag-fr"><label htmlFor="ag-how">How to answer<small>What it should know and how it should sound</small></label>
        <textarea id="ag-how" className="ag-in" style={{ width: '100%', minHeight: 96 }} maxLength={4000} value={value.instructions} onChange={(e) => onChange({ ...value, instructions: e.target.value })} /></div>
      <div className="ag-fr"><label htmlFor="ag-book">Booking link<small>Optional. Shared when someone wants to meet</small></label>
        <div><input id="ag-book" className="ag-in" style={{ width: '100%' }} inputMode="url" value={value.bookingLink ?? ''} onChange={(e) => onChange({ ...value, bookingLink: e.target.value.trim() || null })} />{err && <p className="ag-err" role="alert">{err}</p>}</div></div>
    </>
  );
}
