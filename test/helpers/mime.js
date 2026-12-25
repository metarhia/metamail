'use strict';

// Strict MIME parser for tests: gets content of parts back

const decodeQuotedPrintable = (body) => {
  const bytes = body
    .replace(/=\r\n/g, '')
    .replace(/=([0-9A-F]{2})/g, (_, hex) =>
      String.fromCharCode(parseInt(hex, 16))
    );
  return Buffer.from(bytes, 'latin1');
};

const decoders = {
  '7bit': (body) => Buffer.from(body, 'latin1'),
  base64: (body) => Buffer.from(body, 'base64'),
  'quoted-printable': decodeQuotedPrintable,
};

const parsePart = (source) => {
  const position = source.indexOf('\r\n\r\n');
  const head = source.slice(0, position);
  const body = source.slice(position + 4);
  const headers = {};
  for (const line of head.replace(/\r\n(?=[ \t])/g, '').split('\r\n')) {
    const colon = line.indexOf(':');
    const name = line.slice(0, colon).toLowerCase();
    const value = line.slice(colon + 1).trim();
    headers[name] = name in headers ? [headers[name], value].flat() : value;
  }
  const [type] = headers['content-type'].split(';');
  const part = { type, headers, head, parts: [] };
  if (type.startsWith('multipart/')) {
    const [, boundary] = headers['content-type'].match(/boundary="([^"]+)"/);
    const chunks = ('\r\n' + body).split(`\r\n--${boundary}`);
    part.boundary = boundary;
    part.closed = chunks.pop() === '--\r\n';
    part.parts = chunks.slice(1).map((chunk) => parsePart(chunk.slice(2)));
  } else {
    const encoding = headers['content-transfer-encoding'];
    part.encoding = encoding;
    part.body = body;
    part.content = decoders[encoding](body);
  }
  return part;
};

// Parse a message
//   message <Buffer>
// Returns: <Object> { headers, type, content: Buffer, parts: Object[] }
const parseMessage = (message) => parsePart(message.toString('latin1'));

const findPart = (part, type) => {
  if (part.type === type) return part;
  for (const child of part.parts) {
    const found = findPart(child, type);
    if (found) return found;
  }
  return null;
};

module.exports = { parseMessage, findPart };
