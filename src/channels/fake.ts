import type { Channel, ChannelAdapter, Lead, SendResult } from '../types.js';

// In-memory adapter for tests, demos and shadow-mode dry runs. Records everything it "sends".
export class FakeAdapter implements ChannelAdapter {
  sent: { lead: Lead; subject?: string; body?: string; objective?: string }[] = [];
  readonly dryRun = true;
  failNext = false;
  constructor(public channel: Channel) {}

  async send(lead: Lead, msg: { subject?: string; body: string }): Promise<SendResult> {
    if (this.failNext) { this.failNext = false; return { ok: false, error: 'simulated failure' }; }
    this.sent.push({ lead, ...msg });
    return { ok: true, externalId: `fake-${this.channel}-${this.sent.length}` };
  }

  async placeCall(lead: Lead, objective: string): Promise<SendResult> {
    if (this.failNext) { this.failNext = false; return { ok: false, error: 'simulated failure' }; }
    this.sent.push({ lead, objective });
    return { ok: true, externalId: `fake-call-${this.sent.length}` };
  }
}
