declare module 'nodemailer' {
  export interface Transporter {
    verify(): Promise<boolean>;
    sendMail(mail: Record<string, unknown>): Promise<{ messageId?: string; accepted?: unknown[]; rejected?: unknown[] }>;
    close(): void;
  }
  export function createTransport(options: Record<string, unknown>): Transporter;
  export default { createTransport };
}

declare module 'imapflow' {
  export interface FetchMessageObject {
    uid: number;
    flags?: Set<string>;
    envelope?: Record<string, unknown>;
    bodyStructure?: Record<string, unknown>;
    source?: Buffer;
    /** BODY[HEADER] when `headers` was asked for. */
    headers?: Buffer;
    /** Keyed by section name in lower case, e.g. `1` and `1.mime`. */
    bodyParts?: Map<string, Buffer>;
    internalDate?: Date | string;
  }
  export interface ListResponse {
    path: string;
    specialUse?: string;
    flags?: Set<string>;
  }
  export class ImapFlow {
    mailbox?: { uidValidity?: bigint | number; uidNext?: number; exists?: number } | false;
    constructor(options: Record<string, unknown>);
    connect(): Promise<void>;
    logout(): Promise<void>;
    close(): void;
    list(): Promise<ListResponse[]>;
    getMailboxLock(path: string, options?: { readOnly?: boolean }): Promise<{ release(): void }>;
    fetch(range: string | number[], query: Record<string, unknown>, options?: { uid?: boolean }): AsyncIterable<FetchMessageObject>;
    search(query: Record<string, unknown>, options?: { uid?: boolean }): Promise<number[]>;
  }
}

declare module 'mailparser' {
  export interface ParsedAddress {
    value: Array<{ address?: string; name?: string }>;
    text?: string;
  }
  export interface ParsedMail {
    from?: ParsedAddress;
    to?: ParsedAddress | ParsedAddress[];
    subject?: string;
    text?: string;
    html?: string | false;
    messageId?: string;
    inReplyTo?: string;
    references?: string | string[];
    date?: Date;
    headers: Map<string, unknown>;
  }
  export function simpleParser(source: Buffer | string, options?: Record<string, unknown>): Promise<ParsedMail>;
}
