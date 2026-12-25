'use strict';

const fs = require('fs');
const metatests = require('metatests');
const { Readable } = require('stream');
const { parseAddresses, formatAddress } = require('../lib/message/address.js');
const { createMessage } = require('../lib/message/message.js');
const { parseMessage } = require('./helpers/mime.js');

const CYRILLIC = 'Привет, мир! 👋🏽 Съешь ещё этих мягких булок';
const REUSED = 'Attachment stream was already used or destroyed';
const BASE = { from: 'Marcus <marcus@metarhia.com>', to: 'rene@metarhia.com' };

const decodeWords = (value) =>
  value
    .replace(/(=\?[^ ]+\?=) +(?==\?)/g, '$1')
    .replace(/=\?UTF-8\?B\?([^?]*)\?=/g, (_, data) =>
      Buffer.from(data, 'base64').toString(),
    );

const build = async (mail, options) => {
  const message = await createMessage({ ...BASE, ...mail }, options);
  const source = message.data.toString('latin1');
  return { ...message, source, root: parseMessage(message.data) };
};

const structure = ({ type, parts }) =>
  parts.length ? [type, ...parts.map(structure)] : type;

const checkWire = (test, { data, source }) => {
  test.assert(data.every((byte) => byte > 0 && byte < 128));
  test.assert(!/[^\r]\n|\r[^\n]/.test(source));
  test.assert(source.endsWith('\r\n'));
  test.assert(source.split('\r\n').every((line) => line.length <= 998));
};

const checkRejects = async (test, mail, message) => {
  await test.rejects(createMessage({ ...BASE, ...mail }), new Error(message));
};

const getError = async (mail) => {
  try {
    await createMessage({ ...BASE, ...mail });
    return null;
  } catch (error) {
    return error;
  }
};

metatests.test('Address: parse', async (test) => {
  test.strictSame(parseAddresses(), []);
  test.strictSame(parseAddresses(''), []);
  test.strictSame(parseAddresses([]), []);
  test.strictSame(parseAddresses('a@b.com'), [
    { name: '', address: 'a@b.com' },
  ]);
  const list = '"Doe, \\"J\\" <x>" <j@b.com>, Иван Петров <i@b.com>,c@d.com';
  test.strictSame(parseAddresses(list), [
    { name: 'Doe, "J" <x>', address: 'j@b.com' },
    { name: 'Иван Петров', address: 'i@b.com' },
    { name: '', address: 'c@d.com' },
  ]);
  const mixed = [{ name: 'A, B', address: 'a@b.com' }, 'x@y.com, Z <z@y.com>'];
  test.strictSame(parseAddresses(mixed), [
    { name: 'A, B', address: 'a@b.com' },
    { name: '', address: 'x@y.com' },
    { name: 'Z', address: 'z@y.com' },
  ]);
  test.strictSame(
    parseAddresses(['u@пример.рф', 'u@[127.0.0.1]', '"u,v"@b.com']).map(
      ({ address }) => address,
    ),
    ['u@xn--e1afmkfd.xn--p1ai', 'u@[127.0.0.1]', '"u,v"@b.com'],
  );
  test.end();
});

metatests.test('Address: reject invalid', async (test) => {
  const invalid = [
    'nobody',
    '@b.com',
    'a@',
    'Name <>',
    'a b@c.com',
    'a@b.com c@d.com',
    '<a@b.com> tail',
    '<a@b.com> <c@d.com>',
    '"unclosed <a@b.com>',
    'Name <a@b.com',
    'a@b.com>',
    'a@b..com',
    'a@-b.com',
    'a@b.com\r\nBcc: x@y.com',
    'a@[1.2.3]',
    '"a@evil.com x"@b.com',
    {},
    { name: 'A' },
    { address: '' },
    { address: 'a@b.com>' },
    { address: 'a@b.com\r\nRCPT TO:<x@y.com>' },
    { address: 'a\0@b.com' },
    { address: 'a\t@b.com' },
    { address: 'a\x7f@b.com' },
    { address: 'a@b.com, c@d.com' },
    { address: 'a@пример.рф/x' },
    { name: 'A\r\nBcc: x@y.com', address: 'a@b.com' },
    { name: 1, address: 'a@b.com' },
    42,
  ];
  for (const input of invalid) {
    test.throws(() => parseAddresses(input), undefined, JSON.stringify(input));
  }
  let error = null;
  try {
    parseAddresses('иван@b.com');
  } catch (err) {
    error = err;
  }
  test.assert(error.message.includes('SMTPUTF8'));
  test.end();
});

metatests.test('Address: format', async (test) => {
  const address = 'a@b.com';
  test.strictSame(formatAddress({ address }), address);
  test.strictSame(formatAddress({ name: 'A B', address }), 'A B <a@b.com>');
  const special = { name: 'Doe, "J" \\ <x>', address };
  test.strictSame(formatAddress(special), '"Doe, \\"J\\" \\\\ <x>" <a@b.com>');
  test.strictSame(parseAddresses(formatAddress(special)), [special]);
  const encoded = formatAddress({ name: CYRILLIC, address });
  test.assert(/^[ -~]+$/.test(encoded));
  test.strictSame(decodeWords(encoded), `${CYRILLIC} <a@b.com>`);
  test.throws(() => formatAddress({ name: 'a\nb', address }));
  test.throws(() => formatAddress({ address: 'a@b.com\r\nX: y' }));
  test.end();
});

metatests.test('Message: headers', async (test) => {
  const message = await build({
    sender: 'sender@metarhia.com',
    cc: ['Cc <cc@metarhia.com>'],
    replyTo: 'reply@metarhia.com',
    subject: 'Hola!',
    text: 'Ciao mondo!',
    date: new Date(Date.UTC(2022, 6, 5, 1, 2, 3)),
    inReplyTo: 'parent@metarhia.com',
    references: ['<root@metarhia.com>', 'parent@metarhia.com'],
    headers: { 'X-One': '1', 'X-Many': ['a', CYRILLIC] },
  });
  checkWire(test, message);
  const { headers, content } = message.root;
  test.strictSame(headers['from'], 'Marcus <marcus@metarhia.com>');
  test.strictSame(headers['sender'], 'sender@metarhia.com');
  test.strictSame(headers['to'], 'rene@metarhia.com');
  test.strictSame(headers['cc'], 'Cc <cc@metarhia.com>');
  test.strictSame(headers['reply-to'], 'reply@metarhia.com');
  test.strictSame(headers['subject'], 'Hola!');
  test.strictSame(headers['date'], 'Tue, 05 Jul 2022 01:02:03 +0000');
  test.strictSame(headers['in-reply-to'], '<parent@metarhia.com>');
  test.strictSame(
    headers['references'],
    '<root@metarhia.com> <parent@metarhia.com>',
  );
  test.strictSame(headers['mime-version'], '1.0');
  test.strictSame(headers['x-one'], '1');
  test.strictSame(headers['x-many'].map(decodeWords), ['a', CYRILLIC]);
  test.strictSame(headers['message-id'], message.messageId);
  test.assert(/^<[\da-f-]{36}@metarhia\.com>$/.test(message.messageId));
  test.strictSame(content.toString(), 'Ciao mondo!\r\n');
  const custom = await build({ messageId: 'id@host' });
  test.strictSame(custom.messageId, '<id@host>');
  const literal = { from: 'a@[127.0.0.1]' };
  const local = await build(literal, { hostname: 'mail.host' });
  test.assert(local.messageId.endsWith('@mail.host>'));
  test.end();
});

metatests.test('Message: encoded words and folding', async (test) => {
  const subjects = [
    CYRILLIC.repeat(10),
    '👨‍👩‍👧‍👦'.repeat(40),
    'word '.repeat(100).trim(),
    'x'.repeat(3000),
    '=?UTF-8?B?eA==?=',
    ' spaces  around ',
    'tab\there',
  ];
  for (const subject of subjects) {
    const message = await build({ subject });
    checkWire(test, message);
    const { headers, head } = message.root;
    test.strictSame(decodeWords(headers['subject']), subject);
    test.assert(head.split('\r\n').every((line) => line.length <= 76));
    for (const word of head.match(/=\?UTF-8\?B\?[^?]*\?=/g) || []) {
      test.assert(word.length <= 75);
      const bytes = Buffer.from(word.slice(10, -2), 'base64');
      test.strictSame(Buffer.from(bytes.toString()).equals(bytes), true);
    }
  }
  const to = [];
  for (let i = 0; i < 100; i++) {
    to.push({ name: `Иван, ${i}`, address: `user${i}@metarhia.com` });
  }
  const { root, envelope } = await build({ to });
  test.assert(root.head.split('\r\n').every((line) => line.length <= 76));
  test.strictSame(envelope.to.length, 100);
  const names = root.headers['to'].split(/, /).map(decodeWords);
  const expected = to.map(({ name, address }) => `${name} <${address}>`);
  test.strictSame(names, expected);
  test.end();
});

metatests.test('Message: envelope and bcc', async (test) => {
  const mail = {
    to: ['A <a@b.com>', 'a@B.com', 'c@b.com'],
    cc: 'c@b.com, d@b.com',
    bcc: ['Secret <hidden@b.com>', 'a@b.com'],
    text: 'text',
  };
  const { envelope, source } = await build(mail);
  test.strictSame(envelope, {
    from: 'marcus@metarhia.com',
    to: ['a@b.com', 'c@b.com', 'd@b.com', 'hidden@b.com'],
  });
  test.assert(!/^(?:resent-)?bcc:|hidden|secret/im.test(source));
  const only = await build({ to: undefined, bcc: 'hidden@b.com' });
  test.strictSame(only.envelope.to, ['hidden@b.com']);
  test.assert(!/^(?:resent-)?bcc:|hidden/im.test(only.source));
  const override = { from: '', to: 'Other <other@b.com>' };
  const bounce = await build({ envelope: override });
  test.strictSame(bounce.envelope, { from: '', to: ['other@b.com'] });
  const partial = await build({ envelope: { from: 'bounce@b.com' } });
  test.strictSame(partial.envelope, {
    from: 'bounce@b.com',
    to: ['rene@metarhia.com'],
  });
  await checkRejects(test, { to: [] }, 'No recipients defined');
  await checkRejects(test, { envelope: { to: [] } }, 'No recipients defined');
  await checkRejects(test, { from: undefined }, 'from is required');
  const from = 'a@b.com, c@d.com';
  await checkRejects(test, { from }, 'from must contain exactly one address');
  test.end();
});

metatests.test('Message: text encodings', async (test) => {
  const cases = [
    ['plain\nlines\rmixed\r\nend\n', '7bit'],
    ['.\n..\n.dot', '7bit'],
    ['x'.repeat(998), '7bit'],
    ['x'.repeat(999), 'quoted-printable'],
    [`a = b \t\n\n${'word '.repeat(500)}é 👋\nend `, 'quoted-printable'],
    ['nul \0 and some more text', 'quoted-printable'],
    [`${CYRILLIC.repeat(50)}\n${CYRILLIC}`, 'base64'],
  ];
  for (const [text, encoding] of cases) {
    const message = await build({ text });
    checkWire(test, message);
    const { root } = message;
    const expected = text.replace(/\r\n|\r|\n/g, '\r\n');
    const end = encoding === 'base64' || expected.endsWith('\r\n');
    test.strictSame(root.encoding, encoding);
    test.strictSame(root.content.toString(), expected + (end ? '' : '\r\n'));
    test.strictSame(root.headers['content-type'], 'text/plain; charset=utf-8');
    if (encoding === '7bit') continue;
    const lines = root.body.split('\r\n');
    test.assert(lines.every((line) => line.length <= 76));
    test.assert(lines.every((line) => !/[ \t]$/.test(line)));
  }
  const empty = await build({});
  test.strictSame(empty.root.type, 'text/plain');
  test.strictSame(empty.root.body, '');
  await checkRejects(test, { text: 1 }, 'text must be a string');
  test.end();
});

metatests.test('Message: structure', async (test) => {
  const text = 'text';
  const html = `<p>${CYRILLIC}</p><img src="cid:logo">`;
  const file = { filename: 'a.bin', content: 'file' };
  const logo = { filename: 'a.png', content: 'logo', cid: 'logo' };
  const related = ['multipart/related', 'text/html', 'image/png'];
  const alternative = ['multipart/alternative', 'text/plain', 'text/html'];
  const bin = 'application/octet-stream';
  const cases = [
    [{ text }, 'text/plain'],
    [{ html }, 'text/html'],
    [{ text, html }, alternative],
    [{ html, attachments: [logo] }, related],
    [
      { text, html, attachments: [logo] },
      ['multipart/alternative', 'text/plain', related],
    ],
    [{ text, attachments: [file] }, ['multipart/mixed', 'text/plain', bin]],
    [
      { text, html, attachments: [file] },
      ['multipart/mixed', alternative, bin],
    ],
    [
      { text, html, attachments: [file, logo] },
      [
        'multipart/mixed',
        ['multipart/alternative', 'text/plain', related],
        bin,
      ],
    ],
    [
      { text, attachments: [logo] },
      ['multipart/mixed', 'text/plain', 'image/png'],
    ],
    [{ attachments: [file] }, ['multipart/mixed', 'text/plain', bin]],
  ];
  for (const [mail, expected] of cases) {
    const message = await build(mail);
    checkWire(test, message);
    test.strictSame(structure(message.root), expected);
  }
  const mail = { text, html, attachments: [file, logo] };
  const { root } = await build(mail);
  const [body, attached] = root.parts;
  const [plain, nested] = body.parts;
  const [page, image] = nested.parts;
  test.assert(root.closed && body.closed && nested.closed);
  test.strictSame(plain.content.toString(), text);
  test.strictSame(page.content.toString(), html);
  test.strictSame(image.content.toString(), 'logo');
  test.strictSame(image.headers['content-id'], '<logo>');
  test.assert(image.headers['content-disposition'].startsWith('inline'));
  test.assert(attached.headers['content-disposition'].startsWith('attachment'));
  const again = await build(mail);
  const boundaries = [root, body, nested, again.root].map((p) => p.boundary);
  test.strictSame(new Set(boundaries).size, 4);
  test.end();
});

metatests.test('Message: attachments', async (test) => {
  const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256));
  const contents = [
    [{ content: CYRILLIC }, Buffer.from(CYRILLIC)],
    [{ content: 'AAEC', encoding: 'base64' }, Buffer.from([0, 1, 2])],
    [{ content: bytes }, bytes],
    [{ content: new Uint8Array(bytes).subarray(5, 9) }, bytes.subarray(5, 9)],
    [{ content: Readable.from([bytes, bytes]) }, Buffer.concat([bytes, bytes])],
    [{ content: Readable.from(['при', 'вет']) }, Buffer.from('привет')],
    [{ content: '' }, Buffer.alloc(0)],
  ];
  const attachments = contents.map(([attachment]) => attachment);
  const message = await build({ text: 'text', attachments });
  checkWire(test, message);
  const parts = message.root.parts.slice(1);
  for (const [i, [, expected]] of contents.entries()) {
    test.assert(parts[i].content.equals(expected));
    const lines = parts[i].body.split('\r\n');
    test.assert(lines.every((line) => line.length <= 76));
  }

  const names = [
    ['report.PDF', 'application/pdf'],
    ['a "b" \\ c.txt', 'text/plain; charset=utf-8'],
    ['Отчёт за год 👋.docx', null],
    [`${'Очень длинное имя '.repeat(30)}.png`, 'image/png'],
    [`${'x'.repeat(2000)}.zip`, 'application/zip'],
    ['noextension', 'application/octet-stream'],
    ['a.constructor', 'application/octet-stream'],
  ];
  for (const [filename, type] of names) {
    const attachment = { filename, content: 'x' };
    const named = await build({ attachments: [attachment] });
    checkWire(test, named);
    const { headers } = named.root.parts[1];
    if (type) test.strictSame(headers['content-type'], type);
    const disposition = headers['content-disposition'];
    const plain = disposition.match(/filename="((?:[^"\\]|\\.)*)"/);
    const pieces = [...disposition.matchAll(/filename\*[\d*]*=([^;]+)/g)];
    const encoded = pieces.map(([, piece]) => piece).join('');
    const actual = plain
      ? plain[1].replace(/\\(.)/g, '$1')
      : decodeURIComponent(encoded.replace(/^UTF-8''/, ''));
    test.strictSame(actual, filename);
  }

  const error = await getError({ attachments: [{ path: '/etc/passwd' }] });
  test.assert(error.message.includes('content is required'));
  const failing = () =>
    new Readable({
      read() {
        this.destroy(new Error('Read failed'));
      },
    });
  const streams = [{ content: failing() }, { content: failing() }];
  await checkRejects(test, { attachments: streams }, 'Read failed');
  test.end();
});

metatests.test('Message: injection', async (test) => {
  const address = 'a@b.com';
  for (const char of ['\r\n', '\r', '\n', '\0']) {
    const bad = `x${char}Bcc: evil@b.com`;
    const cases = [
      { subject: bad },
      { from: { name: bad, address } },
      { from: { address: `a@b.com${char}` } },
      { sender: bad },
      { to: { name: bad, address } },
      { cc: `${bad} <a@b.com>` },
      { bcc: { address: bad } },
      { replyTo: { name: bad, address } },
      { envelope: { from: `a@b.com${char}` } },
      { envelope: { to: `a@b.com${char}` } },
      { messageId: `id@host${char}` },
      { inReplyTo: `id@host${char}` },
      { references: `id@host${char} id2@host` },
      { references: ['id@host', bad] },
      { headers: { 'X-Test': bad } },
      { headers: { 'X-Test': ['ok', bad] } },
      { headers: { [bad]: 'value' } },
      { attachments: [{ content: '', filename: bad }] },
      { attachments: [{ content: '', contentType: `text/plain${char}` }] },
      { attachments: [{ content: '', cid: `logo${char}` }] },
    ];
    for (const mail of cases) {
      const error = await getError(mail);
      test.assert(error instanceof Error, JSON.stringify(mail));
    }
  }
  const invalid = [
    { headers: { 'X Test': 'value' } },
    { headers: { 'X:Test': 'value' } },
    { headers: { '': 'value' } },
    { headers: { 'X-Test': 1 } },
    { messageId: 'a> <b' },
    { date: new Date(NaN) },
    { attachments: [{ content: '', cid: 'a b' }] },
    { attachments: [{ content: '', contentType: 'text' }] },
    { attachments: [{ content: '', contentType: 'multipart/mixed' }] },
    { attachments: [{ content: 1 }] },
    { attachments: [{ content: '', encoding: 'unknown' }] },
  ];
  for (const mail of invalid) {
    const error = await getError(mail);
    test.assert(error instanceof Error, JSON.stringify(mail));
  }
  const reserved =
    'From,Sender,TO,Cc,bcc,Resent-Bcc,Reply-To,Subject,Date,Message-Id,' +
    'In-Reply-To,References,MIME-Version,Content-Type,content-foo';
  for (const name of reserved.split(',')) {
    const message = `Header ${name} can not be overridden`;
    await checkRejects(test, { headers: { [name]: 'x' } }, message);
  }
  test.end();
});

const getAttachment = async (attachment) => {
  const text = 'see attached';
  const { root } = await build({ ...BASE, text, attachments: [attachment] });
  return root.parts[1];
};

metatests.test('Message: refused mail destroys streams', async (test) => {
  const missing = fs.createReadStream('/nonexistent/file');
  const endless = new Readable({ read() {} });
  const attachments = [{ content: missing }, { content: endless }];
  await checkRejects(
    test,
    { to: 'bad', attachments },
    'Invalid email address: "bad"',
  );
  test.strictSame([missing.destroyed, endless.destroyed], [true, true]);
  await new Promise((resolve) => {
    missing.once('close', resolve);
  });
  test.end();
});

metatests.test('Message: failed stream destroys others', async (test) => {
  const endless = new Readable({ read() {} });
  const missing = fs.createReadStream('/nonexistent/file');
  const attachments = [{ content: endless }, { content: missing }];
  const { code } = await getError({ attachments });
  test.strictSame(code, 'ENOENT');
  test.strictSame(endless.destroyed, true);
  test.end();
});

metatests.test('Message: stalled stream', async (test) => {
  const content = new Readable({ read() {} });
  content.push('beginning');
  const mail = { ...BASE, attachments: [{ content }] };
  await test.rejects(
    createMessage(mail, { timeout: 30 }),
    new Error('Attachment stream timed out'),
  );
  test.strictSame(content.destroyed, true);
  test.end();
});

metatests.test('Message: stream can not be reused', async (test) => {
  const mail = { ...BASE, attachments: [{ content: Readable.from(['data']) }] };
  const first = createMessage(mail);
  await checkRejects(test, mail, REUSED);
  const { data } = await first;
  const encoded = Buffer.from('data').toString('base64');
  test.strictSame(data.includes(encoded), true);
  await checkRejects(test, mail, REUSED);

  const content = Readable.from(['data']);
  for await (const chunk of content) test.strictSame(chunk, 'data');
  await checkRejects(test, { attachments: [{ content }] }, REUSED);
  test.end();
});

metatests.test('Message: stream with encoding', async (test) => {
  const bytes = Buffer.from([0, 255, 1, 254, 128]);
  for (const encoding of ['base64', 'hex']) {
    const encoded = Buffer.from(bytes.toString(encoding));
    const chunks = [encoded.subarray(0, 3), encoded.subarray(3)];
    const content = Readable.from(chunks);
    const part = await getAttachment({ content, encoding });
    test.strictSame(part.content, bytes);
  }
  const part = await getAttachment({
    content: Readable.from([bytes]),
    encoding: 'utf8',
  });
  test.strictSame(part.content, bytes);
  test.end();
});

metatests.test('Message: attached message', async (test) => {
  const contentType = 'message/rfc822';
  const content = 'Subject: Hola\r\n\r\nCiao mondo!';
  const plain = await getAttachment({ contentType, content });
  test.strictSame([plain.type, plain.encoding], [contentType, '7bit']);
  test.strictSame(plain.content.toString(), content);

  const source = 'Subject: Hola\r\n\r\nПривет';
  const encoded = await getAttachment({ contentType, content: source });
  const expected = ['application/octet-stream', 'base64'];
  test.strictSame([encoded.type, encoded.encoding], expected);
  test.strictSame(encoded.content.toString(), source);
  test.end();
});

metatests.test('Message: charset of text attachments', async (test) => {
  const content = 'привет';
  const cases = [
    [{ contentType: 'text/csv', content }, 'text/csv; charset=utf-8'],
    [
      { filename: 'a.txt', content, encoding: 'utf8' },
      'text/plain; charset=utf-8',
    ],
    [
      { contentType: 'text/plain; charset=koi8-r', content },
      'text/plain; charset=koi8-r',
    ],
    [{ contentType: 'text/csv', content: Buffer.from(content) }, 'text/csv'],
    [{ contentType: 'application/json', content }, 'application/json'],
  ];
  for (const [attachment, expected] of cases) {
    const { headers } = await getAttachment(attachment);
    test.strictSame(headers['content-type'], expected);
  }
  test.end();
});
