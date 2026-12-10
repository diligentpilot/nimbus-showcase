import { useResumeWhatsapp, useSending, useSetSending } from '@/api/hooks';
import { toast } from '@/components/ui/sonner';

/**
 * Inside the WhatsApp panel: how much went out today, pacing, and Resume when WhatsApp was paused. Information only: nothing here asks the owner
 * anything. The safeguards themselves and leaving out people who replied STOP are changed by asking Nimbus.
 */
export function WhatsAppSending({ connected }: { connected: boolean }) {
  const q = useSending();
  const set = useSetSending();
  const resume = useResumeWhatsapp();
  const s = q.data;
  if (!s || (!connected && !s.capacity.whatsapp.circuitOpen)) return null;
  const wa = s.capacity.whatsapp;
  const free = s.mode !== 'guarded';
  return (
    <div className="ig-facts">
      {wa.circuitOpen && (
        <div role="alert" className="ig-blurb" data-testid="wa-paused">
          {wa.pausedReason}. <button type="button" className="ag-btn p" disabled={resume.isPending} onClick={() => resume.mutate(undefined, { onSuccess: () => toast('WhatsApp resumed.') })}>Resume WhatsApp</button>
        </div>
      )}
      {wa.cap !== null && <p className="ig-blurb" data-testid="wa-sent-today">Sent today {wa.sent}, typical safe level for your number about {wa.cap}.{free ? ' This is information: nothing is held back.' : ''}</p>}
      {free && (
        <label className="ag-kv" data-testid="pace-bursts"><span><input type="checkbox" checked={s.paceBursts} disabled={!s.canEdit || set.isPending} onChange={(e) => set.mutate({ paceBursts: e.target.checked })} /> Pace bursts (recommended)</span><b>Messages go a few seconds apart</b></label>
      )}
    </div>
  );
}
