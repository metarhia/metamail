/// <reference types="node" />

import { EventEmitter } from 'events';
import { Readable } from 'stream';
import { ConnectionOptions } from 'tls';

export interface Address {
  name?: string;
  address: string;
}

export type AddressList = string | Address | Array<string | Address>;

export interface Attachment {
  filename?: string;
  content: string | Uint8Array | Readable;
  contentType?: string;
  cid?: string;
  encoding?: BufferEncoding;
}

export interface Envelope {
  from: string;
  to: string[];
}

export interface Mail {
  from: string | Address;
  sender?: string | Address;
  to?: AddressList;
  cc?: AddressList;
  bcc?: AddressList;
  replyTo?: AddressList;
  subject?: string;
  text?: string;
  html?: string;
  attachments?: Attachment[];
  headers?: Record<string, string | string[]>;
  date?: Date;
  messageId?: string;
  inReplyTo?: string;
  references?: string | string[];
  envelope?: { from?: string; to?: string | string[] };
}

export interface RejectedRecipient {
  address: string;
  error: SMTPError;
}

export interface SendResult {
  messageId: string;
  envelope: Envelope;
  accepted: string[];
  rejected: RejectedRecipient[];
  response: string;
}

export type SMTPAuth =
  | { user: string; password: string }
  | { user: string; accessToken: string };

export interface SMTPOptions {
  host: string;
  port?: number;
  secure?: boolean;
  requireTLS?: boolean;
  allowInsecureAuth?: boolean;
  name?: string;
  tls?: ConnectionOptions;
  connectTimeout?: number;
  timeout?: number;
  auth?: SMTPAuth;
}

export interface SMTPCommand<T = string[]> {
  type: string;
  text?: string;
  successCodes: string[];
  process?: (lines: string[]) => T;
}

export class SMTPError extends Error {
  constructor(code: string, message: string, command?: string);
  code: string;
  command: string;
  isTerminating: boolean;
}

export class SMTPConnection extends EventEmitter {
  constructor(options: SMTPOptions);
  readonly active: boolean;
  readonly encrypted: boolean;
  readonly extensions: Record<string, boolean | number | string[]>;
  readonly supportedAuthMethods: string[];
  connect(): Promise<void>;
  send<T = string[]>(command: SMTPCommand<T>): Promise<T>;
  sendSequence<T>(runner: () => T | Promise<T>): Promise<T>;
  transaction<T>(runner: () => T | Promise<T>): Promise<T>;
  sendData(source: Buffer | Readable): Promise<string[]>;
  close(): Promise<void>;
  destroy(error?: Error): void;
}

export interface Transport {
  connect(): Promise<void>;
  send(mail: Mail): Promise<SendResult>;
  close(): Promise<void>;
}

export class SMTPTransport implements Transport {
  constructor(options: SMTPOptions);
  readonly connection: SMTPConnection;
  connect(): Promise<void>;
  send(mail: Mail): Promise<SendResult>;
  close(): Promise<void>;
}

export function smtp(options: SMTPOptions): SMTPTransport;
