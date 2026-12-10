import type { AttachmentAdapter, CompleteAttachment, PendingAttachment } from '@assistant-ui/react';

/** Accepts .csv files. `send` reads the text so the store can ask the API for a preview (mock parses locally). */
export class CsvAttachmentAdapter implements AttachmentAdapter {
  accept = '.csv,text/csv';
  async add({ file }: { file: File }): Promise<PendingAttachment> {
    return { id: `${file.name}-${file.size}-${file.lastModified}`, type: 'document', name: file.name, contentType: file.type || 'text/csv', file, status: { type: 'requires-action', reason: 'composer-send' } };
  }
  async send(a: PendingAttachment): Promise<CompleteAttachment> {
    const text = await a.file.text();
    return { id: a.id, type: 'document', name: a.name, contentType: a.contentType, status: { type: 'complete' }, content: [{ type: 'text', text }] };
  }
  async remove(): Promise<void> {}
}
