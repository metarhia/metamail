'use strict';

const CRLF = '\r\n';
const MAX_LINE = 76;
const MAX_SMTP_LINE = 998;
const MAX_TOKEN = 900;
const MAX_PARAM = 50;
const QP_LINE = MAX_LINE - 1;
const CHARSET_PREFIX = `UTF-8''`;
const WORD_PREFIX = '=?UTF-8?B?';
const WORD_SUFFIX = '?=';
const DEFAULT_OFFSET = 10;
const MIN_WORD_BYTES = 4;

const TAB = 0x09;
const SPACE = 0x20;
const EQUALS = 0x3d;
const TILDE = 0x7e;

const NON_PRINTABLE = /[^\x20-\x7e]/;
const BASE64_LINE = new RegExp(`.{${MAX_LINE}}(?=.)`, 'g');
const LONG_TOKEN = new RegExp(`[^ ]{${MAX_TOKEN},}`);

const checkText = (value, field) => {
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`${field} must not contain CR, LF or NUL`);
  }
  return value;
};

const splitByBytes = (text, firstLimit, limit) => {
  const chunks = [];
  let chunk = '';
  let size = 0;
  for (const char of text) {
    const length = Buffer.byteLength(char);
    if (size + length > (chunks.length ? limit : firstLimit)) {
      chunks.push(chunk);
      chunk = '';
      size = 0;
    }
    chunk += char;
    size += length;
  }
  chunks.push(chunk);
  return chunks;
};

const needsEncoding = (text) =>
  NON_PRINTABLE.test(text) ||
  LONG_TOKEN.test(text) ||
  /=\?|^ | $| {2}/.test(text);

const wordBytes = (offset) => {
  const room = MAX_LINE - offset - WORD_PREFIX.length - WORD_SUFFIX.length;
  return Math.max(Math.floor(room / 4) * 3, MIN_WORD_BYTES);
};

// RFC 2047, offset is a length of the header line before the first word
const encodeWords = (text, offset = DEFAULT_OFFSET) =>
  splitByBytes(text, wordBytes(offset), wordBytes(1))
    .map((chunk) => Buffer.from(chunk).toString('base64'))
    .map((chunk) => WORD_PREFIX + chunk + WORD_SUFFIX)
    .join(' ');

const foldHeader = (name, value) => {
  const lines = [];
  let line = `${name}:`;
  const tokens = ` ${value}`.match(/ *[^ ]+/g) || [' '];
  for (const [index, token] of tokens.entries()) {
    if (index && line.length + token.length > MAX_LINE) {
      lines.push(line);
      line = '';
    }
    line += token;
  }
  lines.push(line);
  return lines.join(CRLF);
};

const unstructuredHeader = (name, value) => {
  const offset = name.length + 2;
  const encoded = needsEncoding(value) ? encodeWords(value, offset) : value;
  return foldHeader(name, encoded);
};

const quote = (text) => `"${text.replace(/["\\]/g, '\\$&')}"`;

const percentEncode = (text) =>
  encodeURIComponent(text.toWellFormed()).replace(
    /[!'()*~]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );

// RFC 2231, returns a list of parameters: long values use continuations
const encodeParameter = (name, value) => {
  if (!NON_PRINTABLE.test(value) && value.length <= MAX_PARAM) {
    return [`${name}=${quote(value)}`];
  }
  const limit = Math.floor(MAX_PARAM / 3);
  const chunks = splitByBytes(value, limit, limit).map(percentEncode);
  if (chunks.length === 1) return [`${name}*=${CHARSET_PREFIX}${chunks[0]}`];
  return chunks.map(
    (chunk, i) => `${name}*${i}*=${i ? '' : CHARSET_PREFIX}${chunk}`,
  );
};

const encodeBase64 = (buffer) =>
  buffer.toString('base64').replace(BASE64_LINE, `$&${CRLF}`);

const encodeByte = (byte, isLast) => {
  const isBlank = byte === SPACE || byte === TAB;
  const isPlain = byte > SPACE && byte <= TILDE && byte !== EQUALS;
  if (isPlain || (isBlank && !isLast)) return String.fromCharCode(byte);
  return `=${byte.toString(16).toUpperCase().padStart(2, '0')}`;
};

const encodeQuotedPrintableLine = (text) => {
  const bytes = Buffer.from(text);
  const lines = [];
  let line = '';
  for (let i = 0; i < bytes.length; i++) {
    const encoded = encodeByte(bytes[i], i === bytes.length - 1);
    if (line.length + encoded.length > QP_LINE) {
      lines.push(`${line}=`);
      line = '';
    }
    line += encoded;
  }
  lines.push(line);
  return lines.join(CRLF);
};

const encodeQuotedPrintable = (text) =>
  text.split(CRLF).map(encodeQuotedPrintableLine).join(CRLF);

const encodeText = (source) => {
  const text = source.replace(/\r\n|\r|\n/g, CRLF);
  const plain = text.replace(/[^\t\r\n\x20-\x7e]+/g, '');
  const isShort = text.split(CRLF).every((s) => s.length <= MAX_SMTP_LINE);
  const isPlain = plain.length === text.length;
  if (isPlain && isShort) return { encoding: '7bit', body: text };
  const size = Buffer.byteLength(text);
  const specialSize = size - plain.length;
  // Quoted-printable is shorter than base64 below this ratio
  if (specialSize * 6 < size) {
    return { encoding: 'quoted-printable', body: encodeQuotedPrintable(text) };
  }
  return { encoding: 'base64', body: encodeBase64(Buffer.from(text)) };
};

module.exports = {
  CRLF,
  checkText,
  quote,
  needsEncoding,
  encodeWords,
  foldHeader,
  unstructuredHeader,
  encodeParameter,
  encodeBase64,
  encodeText,
};
