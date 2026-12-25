'use strict';

const { randomBytes, randomUUID } = require('crypto');
const { parseAddresses, formatAddress } = require('./address.js');
const { contentTypeByName } = require('./content-types.js');
const {
  claimStreams,
  destroyStreams,
  isStream,
  readStream,
} = require('./streams.js');
const {
  CRLF,
  checkText,
  foldHeader,
  unstructuredHeader,
  encodeParameter,
  encodeBase64,
  encodeText,
} = require('./encoding.js');

const MAX_HEADER_NAME = 76;
const MAX_VALUE = 900;

const RESERVED_HEADERS = [
  'from',
  'sender',
  'to',
  'cc',
  'bcc',
  'resent-bcc',
  'reply-to',
  'subject',
  'date',
  'message-id',
  'in-reply-to',
  'references',
  'mime-version',
];

const TOKEN = /[\w!#$%&'*+.^`{|}~-]+/.source;
const PARAMETER = ` *; *${TOKEN}=(?:${TOKEN}|"[ !#-[\\]-~]*")`;
const CONTENT_TYPE = new RegExp(`^${TOKEN}/${TOKEN}(?:${PARAMETER})*$`);

const isEmpty = (value) => value === undefined || value === null;

const parseSingle = (input, field) => {
  const addresses = parseAddresses(input);
  if (addresses.length > 1) {
    throw new Error(`${field} must contain exactly one address`);
  }
  return addresses[0];
};

const normalizeId = (value, field) => {
  const id = checkText(value, field)
    .trim()
    .replace(/^<(.*)>$/, '$1');
  if (!/^[!-;=?-~]+$/.test(id) || id.length > MAX_VALUE) {
    throw new Error(`${field} is not a valid identifier`);
  }
  return `<${id}>`;
};

const normalizeIds = (value, field) =>
  (Array.isArray(value) ? value : [value])
    .flatMap((item) => checkText(item, field).split(/[ \t]+/))
    .filter(Boolean)
    .map((id) => normalizeId(id, field))
    .join(' ');

const formatDate = (value) => {
  const date = new Date(isEmpty(value) ? Date.now() : value);
  if (Number.isNaN(date.getTime())) throw new Error('date is not valid');
  return date.toUTCString().replace('GMT', '+0000');
};

const createMessageId = ({ messageId }, from, hostname) => {
  if (messageId) return normalizeId(messageId, 'messageId');
  const domain = from.address.slice(from.address.lastIndexOf('@') + 1);
  const useHostname = domain.startsWith('[') && hostname;
  const host = useHostname ? hostname : domain;
  return normalizeId(`${randomUUID()}@${host}`, 'hostname');
};

const uniqueAddresses = (addresses) => {
  const unique = new Map();
  for (const { address } of addresses) {
    const at = address.lastIndexOf('@');
    const key = address.slice(0, at) + address.slice(at).toLowerCase();
    if (!unique.has(key)) unique.set(key, address);
  }
  return [...unique.values()];
};

const createEnvelope = (envelope, from, recipients) => {
  const { from: sender, to } = envelope || {};
  const source = isEmpty(sender) ? from : parseSingle(sender, 'envelope.from');
  if (!source && sender !== '') throw new Error('envelope.from is not valid');
  const target = isEmpty(to) ? recipients : parseAddresses(to);
  if (!target.length) throw new Error('No recipients defined');
  return { from: source ? source.address : '', to: uniqueAddresses(target) };
};

const customHeaders = (headers) => {
  const lines = [];
  for (const [name, value] of Object.entries(headers || {})) {
    if (!/^[!-9;-~]+$/.test(name) || name.length > MAX_HEADER_NAME) {
      throw new Error(`Invalid header name: ${JSON.stringify(name)}`);
    }
    const key = name.toLowerCase();
    if (RESERVED_HEADERS.includes(key) || key.startsWith('content-')) {
      throw new Error(`Header ${name} can not be overridden`);
    }
    for (const item of Array.isArray(value) ? value : [value]) {
      const text = checkText(item, `Header ${name}`);
      lines.push(unstructuredHeader(name, text));
    }
  }
  return lines;
};

const createHeaders = (mail, messageId, addresses) => {
  const { subject, date, inReplyTo, references } = mail;
  const lines = [];
  for (const [name, list] of Object.entries(addresses)) {
    if (!list.length) continue;
    lines.push(foldHeader(name, list.map(formatAddress).join(', ')));
  }
  if (!isEmpty(subject) && checkText(subject, 'subject')) {
    lines.push(unstructuredHeader('Subject', subject));
  }
  lines.push(`Date: ${formatDate(date)}`, `Message-ID: ${messageId}`);
  const threading = { 'In-Reply-To': inReplyTo, References: references };
  for (const [name, value] of Object.entries(threading)) {
    const ids = isEmpty(value) ? '' : normalizeIds(value, name);
    if (ids) lines.push(foldHeader(name, ids));
  }
  lines.push(...customHeaders(mail.headers), 'MIME-Version: 1.0');
  return lines;
};

const isUTF8Encoding = (encoding) => /^utf-?8$/i.test(encoding || 'utf8');

const checkContentType = (value) => {
  const type = checkText(value, 'contentType');
  if (!CONTENT_TYPE.test(type) || type.length > MAX_VALUE) {
    throw new Error(`Invalid contentType: ${JSON.stringify(type)}`);
  }
  if (/^multipart\//i.test(type)) {
    throw new Error('Attachment contentType can not be multipart');
  }
  return type;
};

const getContentType = ({ filename, contentType, content, encoding }) => {
  const type = contentType
    ? checkContentType(contentType)
    : contentTypeByName(filename || '');
  const isUTF8 = typeof content === 'string' && isUTF8Encoding(encoding);
  const needsCharset = /^text\//i.test(type) && !/; *charset=/i.test(type);
  return isUTF8 && needsCharset ? `${type}; charset=utf-8` : type;
};

const checkContent = ({ content, encoding }) => {
  if (isEmpty(content)) {
    throw new Error(
      'Attachment content is required, paths and URLs are not supported',
    );
  }
  const isBytes = content instanceof Uint8Array;
  if (typeof content !== 'string' && !isBytes && !isStream(content)) {
    throw new Error('Attachment content must be string, Buffer or Readable');
  }
  if (!isEmpty(encoding) && !Buffer.isEncoding(encoding)) {
    throw new Error(`Unknown attachment encoding: ${encoding}`);
  }
};

const prepareAttachment = (attachment) => {
  if (!attachment || typeof attachment !== 'object') {
    throw new Error('Attachment must be an object');
  }
  checkContent(attachment);
  const { filename, cid, content, encoding } = attachment;
  if (!isEmpty(filename)) checkText(filename, 'filename');
  const type = getContentType(attachment);
  const id = isEmpty(cid) ? '' : normalizeId(cid, 'cid');
  return { filename, type, id, content, encoding };
};

const readContent = async ({ content, encoding }, timeout) => {
  if (typeof content === 'string') {
    return Buffer.from(content, encoding || 'utf8');
  }
  if (content instanceof Uint8Array) {
    return Buffer.from(content.buffer, content.byteOffset, content.byteLength);
  }
  const data = await readStream(content, timeout);
  if (isUTF8Encoding(encoding)) return data;
  return Buffer.from(data.toString(), encoding);
};

// RFC 2046 does not allow to encode attached messages
const encodeAttachment = (type, content) => {
  if (/^message\//i.test(type)) {
    const { encoding, body } = encodeText(content.toString('latin1'));
    if (encoding === '7bit') return { type, encoding, body };
    type = 'application/octet-stream';
  }
  return { type, encoding: 'base64', body: encodeBase64(content) };
};

const attachmentPart = async (attachment, disposition, timeout) => {
  const { filename, id } = attachment;
  const content = await readContent(attachment, timeout);
  const { type, encoding, body } = encodeAttachment(attachment.type, content);
  const parameters = filename ? encodeParameter('filename', filename) : [];
  const headers = [
    foldHeader('Content-Type', type),
    `Content-Transfer-Encoding: ${encoding}`,
    [`Content-Disposition: ${disposition}`, ...parameters].join(`;${CRLF} `),
  ];
  if (id) headers.push(`Content-ID: ${id}`);
  return { headers, body };
};

const textPart = (subtype, text) => {
  const { encoding, body } = encodeText(text);
  const headers = [
    `Content-Type: text/${subtype}; charset=utf-8`,
    `Content-Transfer-Encoding: ${encoding}`,
  ];
  return { headers, body };
};

const renderPart = ({ headers, body }) =>
  headers.join(CRLF) + CRLF + CRLF + body;

const multipart = (subtype, parts) => {
  if (parts.length === 1) return parts[0];
  const boundary = `=_${randomBytes(16).toString('hex')}`;
  const type = subtype === 'related' ? `; type="text/html"` : '';
  const headers = [
    `Content-Type: multipart/${subtype}${type};${CRLF} boundary="${boundary}"`,
  ];
  const chunks = parts.map(
    (part) => `--${boundary}${CRLF}${renderPart(part)}${CRLF}`,
  );
  return { headers, body: `${chunks.join('')}--${boundary}--${CRLF}` };
};

const createBody = async ({ text, html, attachments }, timeout) => {
  for (const [field, value] of Object.entries({ text, html })) {
    if (!isEmpty(value) && typeof value !== 'string') {
      throw new Error(`${field} must be a string`);
    }
  }
  if (!isEmpty(attachments) && !Array.isArray(attachments)) {
    throw new Error('attachments must be an array');
  }
  const prepared = (attachments || []).map(prepareAttachment);
  const isInline = ({ id }) => Boolean(html && id);
  // All streams are read at once to handle errors of each one
  const parts = await Promise.all(
    prepared.map((item) =>
      attachmentPart(item, isInline(item) ? 'inline' : 'attachment', timeout),
    ),
  );
  const inline = parts.filter((_, i) => isInline(prepared[i]));
  const attached = parts.filter((_, i) => !isInline(prepared[i]));
  const content = [];
  if (text || !html) content.push(textPart('plain', text || ''));
  if (html) {
    content.push(multipart('related', [textPart('html', html), ...inline]));
  }
  return multipart('mixed', [multipart('alternative', content), ...attached]);
};

const buildMessage = async (mail, { hostname, timeout }) => {
  const from = parseSingle(mail.from, 'from');
  if (!from) throw new Error('from is required');
  const sender = parseSingle(mail.sender, 'sender');
  const to = parseAddresses(mail.to);
  const cc = parseAddresses(mail.cc);
  const bcc = parseAddresses(mail.bcc);
  const envelope = createEnvelope(mail.envelope, from, [...to, ...cc, ...bcc]);
  const messageId = createMessageId(mail, from, hostname);
  const headers = createHeaders(mail, messageId, {
    From: [from],
    Sender: sender ? [sender] : [],
    'Reply-To': parseAddresses(mail.replyTo),
    To: to,
    Cc: cc,
  });
  const part = await createBody(mail, timeout);
  part.headers.unshift(...headers);
  const message = renderPart(part);
  const end = message.endsWith(CRLF) ? '' : CRLF;
  return { messageId, envelope, data: Buffer.from(message + end, 'latin1') };
};

// Option `timeout` limits inactivity of attachment streams, ms
const createMessage = async (mail, options = {}) => {
  const streams = claimStreams(mail.attachments);
  try {
    return await buildMessage(mail, options);
  } catch (err) {
    destroyStreams(streams);
    throw err;
  }
};

module.exports = { createMessage };
