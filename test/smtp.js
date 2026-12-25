'use strict';

const net = require('net');
const metatests = require('metatests');
const { once } = require('events');
const { Readable } = require('stream');
const { text: readText } = require('stream/consumers');
const { setTimeout: sleep, setImmediate: tick } = require('timers/promises');
const metamail = require('..');
const { SMTPDataStream } = require('../lib/smtp/smtp-data-stream.js');
const { Lock } = require('../lib/async-lock.js');
const helpers = require('./helpers/smtp-server.js');
const { parseMessage, findPart } = require('./helpers/mime.js');

const { smtp, SMTPTransport, SMTPConnection, SMTPError } = metamail;
const { startServer, splitBySize, SILENCE, DROP, cert: ca } = helpers;

const SUITE_TIMEOUT = 120000;
const TEST_TIMEOUT = 8000;
const CLEANUP_TIMEOUT = 2000;
// Much longer than any test should take, but fails before TEST_TIMEOUT
const LONG = 5000;
const SHORT = 60;

const FROM = 'marcus@metarhia.com';
const RENE = 'rene@metarhia.com';
const BLAISE = 'blaise@metarhia.com';
const GOTTFRIED = 'gottfried@metarhia.com';

const MAIL = {
  from: `Marcus Aurelius <${FROM}>`,
  to: `Renatus Cartesius <${RENE}>`,
  subject: 'Hola!',
  text: 'Ciao mondo!',
};

const CREDENTIALS = {
  user: 'marcus@metarhia.com',
  password: 'пароль:"\\ 1',
  accessToken: 'ya29.vF9dft4qmTc2Nvb3RlckBhdHRhdmlzdGEuY29tCg',
};
const { user, password, accessToken } = CREDENTIALS;
const PASSWORD_AUTH = { user, password };
const TOKEN_AUTH = { user, accessToken };

const AUTH_ALL = 'AUTH PLAIN LOGIN XOAUTH2';

const getHandles = () => {
  const counts = { sockets: 0, timers: 0 };
  for (const name of process.getActiveResourcesInfo()) {
    if (/^(TCP|TLS)/.test(name)) counts.sockets++;
    if (name === 'Timeout') counts.timers++;
  }
  return counts;
};

const deadline = async (promise, ms, message) => {
  let timer = null;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
};

// Handles are released asynchronously, give them some turns of event loop
const checkHandles = async (test, before) => {
  let after = getHandles();
  const isLeaked = () =>
    after.sockets > before.sockets || after.timers > before.timers;
  for (let i = 0; i < 100 && isLeaked(); i++) {
    await sleep(1);
    after = getHandles();
  }
  if (isLeaked()) test.strictSame(after, before, 'open handles');
};

const clientOptions = ({ port }, options) => ({
  host: '127.0.0.1',
  port,
  connectTimeout: LONG,
  timeout: LONG,
  ...options,
});

// Servers and clients of a single test
class Context {
  #servers = [];
  #clients = [];

  async server(options) {
    const server = await startServer(options);
    this.#servers.push(server);
    return server;
  }

  transport(server, options) {
    const transport = smtp(clientOptions(server, options));
    this.#clients.push(transport);
    return transport;
  }

  connection(server, options) {
    const connection = new SMTPConnection(clientOptions(server, options));
    this.#clients.push(connection);
    return connection;
  }

  // Server with a client
  async pair(serverOptions, options) {
    const server = await this.server(serverOptions);
    return { server, transport: this.transport(server, options) };
  }

  async cleanup(test) {
    const closing = this.#clients.map((client) => client.close());
    const message = 'close() has not finished';
    try {
      await deadline(Promise.all(closing), CLEANUP_TIMEOUT, message);
      for (const server of this.#servers) {
        if (server.opened > 0) await server.waitClosed();
      }
    } catch (err) {
      test.fail('cleanup', err);
    }
    for (const server of this.#servers) {
      await server.close();
      if (server.violations.length === 0) continue;
      test.strictSame(server.violations, [], 'protocol violations');
    }
  }
}

const suite = metatests.test('SMTP', { timeout: SUITE_TIMEOUT });

const check = (caption, runner) => {
  const run = async (test) => {
    const before = getHandles();
    const context = new Context();
    try {
      await deadline(runner(test, context), TEST_TIMEOUT, 'Test timed out');
    } catch (err) {
      test.fail('unexpected error', err);
    }
    await context.cleanup(test);
    await checkHandles(test, before);
    test.end();
  };
  suite.test(caption, run, { timeout: SUITE_TIMEOUT });
};

const getError = async (test, promise, message) => {
  try {
    await promise;
  } catch (err) {
    test.assert(err instanceof Error, `${message}: rejects with an Error`);
    return err;
  }
  test.fail(`${message}: expected to be rejected, but was resolved`);
  return new Error('Not rejected');
};

const checkSMTPError = (test, err, code, command) => {
  test.assert(err instanceof SMTPError, `SMTPError expected, got: ${err}`);
  test.strictSame(err.code, code);
  test.assert(command.test(err.command), `command: ${err.command}`);
};

const getText = (message) => {
  const part = findPart(parseMessage(message.content), 'text/plain');
  return part.content.toString('utf8').replace(/\r\n$/, '');
};

const subjects = (server) =>
  server.messages.map(({ content }) => parseMessage(content).headers.subject);

const createLines = (size) => {
  const lines = [];
  for (let length = 0, i = 0; length < size; i++) {
    const line = `${'.'.repeat(i % 3)}line ${i} ${'x'.repeat(i % 60)}`;
    lines.push(line);
    length += line.length + 2;
  }
  return lines.join('\r\n');
};

const command = (type, text, code) => ({ type, text, successCodes: [code] });

const startTransaction = async (connection) => {
  await connection.send(command('MAIL', `MAIL FROM:<${FROM}>`, '250'));
  await connection.send(command('RCPT', `RCPT TO:<${RENE}>`, '250'));
};

// Data stream

const prepareData = async (chunks) => {
  const stream = new SMTPDataStream();
  for (const chunk of chunks) stream.write(chunk);
  stream.end();
  return readText(stream);
};

const DATA_CASES = [
  ['text', 'text\r\n.\r\n'],
  ['text\r\n', 'text\r\n.\r\n'],
  ['a.b.\r\nc.', 'a.b.\r\nc.\r\n.\r\n'],
  ['.', '..\r\n.\r\n'],
  ['..', '...\r\n.\r\n'],
  ['.\r\n', '..\r\n.\r\n'],
  ['a\r\n.\r\nb', 'a\r\n..\r\nb\r\n.\r\n'],
  ['a\r\n.b\r\n..c', 'a\r\n..b\r\n...c\r\n.\r\n'],
  ['a\n.\nb', 'a\r\n..\r\nb\r\n.\r\n'],
  ['a\r.\rb', 'a\r\n..\r\nb\r\n.\r\n'],
  ['a\n', 'a\r\n.\r\n'],
  ['a\r', 'a\r\n.\r\n'],
  ['\n', '\r\n.\r\n'],
  ['\r', '\r\n.\r\n'],
  ['a\n\nb', 'a\r\n\r\nb\r\n.\r\n'],
  ['a\r\rb', 'a\r\n\r\nb\r\n.\r\n'],
  ['a\n\rb', 'a\r\n\r\nb\r\n.\r\n'],
  ['a\r\r\nb', 'a\r\n\r\nb\r\n.\r\n'],
  ['a\r\n\r\n.b', 'a\r\n\r\n..b\r\n.\r\n'],
  ['héllo\n.мир\r\n', 'héllo\r\n..мир\r\n.\r\n'],
];

check('Data stream: dots, line breaks and terminator', async (test) => {
  for (const [source, expected] of DATA_CASES) {
    const actual = await prepareData([Buffer.from(source)]);
    test.strictSame(actual, expected, JSON.stringify(source));
  }
  test.strictSame(await prepareData(['a\n.', 'b']), 'a\r\n..b\r\n.\r\n');
});

check('Data stream: the same result for any chunks', async (test) => {
  const all = DATA_CASES.map(([source]) => source);
  for (const source of ['', ...all, all.join('')]) {
    const buffer = Buffer.from(source);
    const expected = await prepareData([buffer]);
    const caption = JSON.stringify(source);
    const bytes = Array.from(buffer, (byte) => Buffer.from([byte]));
    test.strictSame(await prepareData(bytes), expected, `bytes: ${caption}`);
    const failed = [];
    for (let i = 0; i <= buffer.length; i++) {
      // Empty chunk in the middle should not affect anything
      const chunks = [buffer.subarray(0, i), '', buffer.subarray(i)];
      const actual = await prepareData(chunks);
      if (actual !== expected) failed.push(i);
    }
    test.strictSame(failed, [], `split positions: ${caption}`);
  }
});

// Lock

check('Lock: FIFO and mutual exclusion', async (test) => {
  const lock = new Lock();
  const order = [];
  let active = 0;
  const run = async (id) => {
    await lock.enter();
    active++;
    test.strictSame(active, 1, 'only one owner');
    order.push(id);
    await tick();
    active--;
    lock.leave();
  };
  const first = [1, 2, 3, 4].map(run);
  await first[0];
  await Promise.all([...first, run(5), run(6)]);
  test.strictSame(order, [1, 2, 3, 4, 5, 6]);
});

check('Lock: no overtaking after leave()', async (test) => {
  const lock = new Lock();
  const order = [];
  lock.leave();
  await lock.enter();
  const waiting = lock.enter().then(() => order.push('waiting'));
  lock.leave();
  const late = lock.enter().then(() => order.push('late'));
  await waiting;
  await tick();
  test.strictSame(order, ['waiting']);
  lock.leave();
  await late;
  test.strictSame(order, ['waiting', 'late']);
});

// Sending

check('Send: message, envelope and result', async (test, context) => {
  const { server, transport } = await context.pair();
  test.assert(transport instanceof SMTPTransport);
  const result = await transport.send({
    ...MAIL,
    cc: BLAISE,
    bcc: `Gottfried <${GOTTFRIED}>`,
  });
  test.strictSame(server.messages.length, 1);
  const [message] = server.messages;
  const recipients = [RENE, BLAISE, GOTTFRIED];
  test.strictSame(message.from, FROM);
  test.strictSame(message.to, recipients);
  test.strictSame(message.params, []);
  test.strictSame(result.envelope, { from: FROM, to: recipients });
  test.strictSame(result.accepted, recipients);
  test.strictSame(result.rejected, []);
  test.strictSame(typeof result.response, 'string');
  test.assert(result.response.includes('queued as 1'), result.response);
  const { headers } = parseMessage(message.content);
  test.assert(result.messageId, 'messageId');
  test.strictSame(headers['message-id'], result.messageId);
  test.strictSame(headers.subject, MAIL.subject);
  test.assert(headers.to.includes(RENE));
  test.assert(headers.cc.includes(BLAISE));
  test.assertNot('bcc' in headers, 'no Bcc header');
  const source = message.raw.toString('latin1');
  test.assertNot(/gottfried/i.test(source), 'Bcc is not disclosed');
  test.strictSame(getText(message), MAIL.text);
});

check('Send: text, html and binary attachment', async (test, context) => {
  const { server, transport } = await context.pair();
  const content = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256));
  const html = '<h1>Hello world!</h1>';
  const attachments = [{ filename: 'data.bin', content }];
  const text = 'Привіт, світ!\r\nHello';
  await transport.send({ ...MAIL, text, html, attachments });
  const [message] = server.messages;
  const root = parseMessage(message.content);
  test.strictSame(getText(message), text);
  const htmlPart = findPart(root, 'text/html');
  test.strictSame(htmlPart.content.toString().trim(), html);
  const file = findPart(root, 'application/octet-stream');
  test.assert(file.content.equals(content), 'attachment is intact');
});

check('Send: dots and injection in the text', async (test, context) => {
  const { server, transport } = await context.pair();
  const text = [
    '.',
    '..',
    '.dot',
    'before',
    '.',
    'MAIL FROM:<evil@x>',
    'RCPT TO:<victim@x>',
    'DATA',
    'injected',
    '.',
    'QUIT',
  ].join('\r\n');
  await transport.send({ ...MAIL, text });
  await transport.send({ ...MAIL, text: `a\r\n.\r\nMAIL FROM:<evil@x>\r\n` });
  await transport.send({ ...MAIL, text: 'a\n.\nMAIL FROM:<evil@x>\r.\rb' });
  test.strictSame(server.messages.length, 3);
  const texts = server.messages.map(getText);
  test.strictSame(texts[0], text);
  test.strictSame(texts[1], 'a\r\n.\r\nMAIL FROM:<evil@x>');
  const lines = texts[2].split(/\r\n|\r|\n/);
  test.strictSame(lines, ['a', '.', 'MAIL FROM:<evil@x>', '.', 'b']);
  test.strictSame(server.count('MAIL'), 3);
  test.assert(server.messages.every(({ from }) => from === FROM));
});

check('Send: commands injection in addresses', async (test, context) => {
  const { server, transport } = await context.pair();
  const evil = `${RENE}>\r\nRCPT TO:<evil@metarhia.com`;
  await getError(test, transport.send({ ...MAIL, to: evil }), 'to');
  await getError(test, transport.send({ ...MAIL, from: evil }), 'from');
  await transport.send(MAIL);
  const lines = server.commands.map(({ line }) => line);
  test.assertNot(lines.some((line) => line.includes('evil')));
  test.strictSame(server.messages.length, 1);
});

check('Send: message over 1 MB', async (test, context) => {
  const { server, transport } = await context.pair({
    extensions: ['SIZE 50000000'],
  });
  const text = createLines(1500000);
  const content = Buffer.alloc(1200000, '0123456789.\r\n.\n\0');
  const attachments = [{ filename: 'large.bin', content }];
  await transport.send({ ...MAIL, text, attachments });
  await transport.send(MAIL);
  test.strictSame(server.messages.length, 2);
  const [message] = server.messages;
  test.assert(getText(message) === text, 'text is intact');
  const file = findPart(
    parseMessage(message.content),
    'application/octet-stream',
  );
  test.assert(file.content.equals(content), 'attachment is intact');
  test.strictSame(message.params, [`SIZE=${message.content.length}`]);
});

check('Send: one connection for many messages', async (test, context) => {
  const { server, transport } = await context.pair();
  await transport.connect();
  await transport.connect();
  await transport.send(MAIL);
  await transport.send(MAIL);
  test.strictSame(server.messages.length, 2);
  test.strictSame(server.opened, 1);
  test.strictSame(server.count('EHLO'), 1);
});

check('Send: no leaks on a long-lived connection', async (test, context) => {
  const { server, transport } = await context.pair();
  const warnings = [];
  const onWarning = ({ name }) => warnings.push(name);
  process.on('warning', onWarning);
  try {
    // More than default limit of listeners for an event
    for (let i = 0; i < 12; i++) await transport.send(MAIL);
    await tick();
  } finally {
    process.removeListener('warning', onWarning);
  }
  test.strictSame(server.messages.length, 12);
  test.strictSame(server.opened, 1);
  test.strictSame(warnings, []);
});

check('Send: concurrent calls are serialized', async (test, context) => {
  const { server, transport } = await context.pair({
    fragment: 7,
    script: { MESSAGE: [null, '554 5.7.1 spam'] },
  });
  const names = ['first', 'second', 'third', 'fourth', 'fifth'];
  const sending = names.map((subject) => transport.send({ ...MAIL, subject }));
  const results = await Promise.allSettled(sending);
  const statuses = results.map(({ status }) => status === 'fulfilled');
  test.strictSame(statuses, [true, false, true, true, true]);
  test.strictSame(subjects(server), ['first', 'third', 'fourth', 'fifth']);
  test.strictSame(server.opened, 1);
});

check('Send: order does not depend on content', async (test, context) => {
  const { server, transport } = await context.pair();
  const generate = async function* () {
    await sleep(SHORT);
    yield Buffer.from('slow');
  };
  const content = Readable.from(generate());
  const attachments = [{ filename: 'slow.bin', content }];
  await Promise.all([
    transport.send({ ...MAIL, subject: 'first', attachments }),
    transport.send({ ...MAIL, subject: 'second' }),
  ]);
  test.strictSame(subjects(server), ['first', 'second']);
});

check('Connect: concurrent calls share a connection', async (test, context) => {
  const { server, transport } = await context.pair();
  await Promise.all([
    transport.connect(),
    transport.connect(),
    transport.send(MAIL),
  ]);
  test.strictSame(server.opened, 1);
  test.strictSame(server.count('EHLO'), 1);
  test.strictSame(server.messages.length, 1);
});

// Recipients and refusals

check('Refusal: some of recipients', async (test, context) => {
  const RCPT = ({ line }) =>
    line.includes(BLAISE) ? '550-5.1.1 no such\r\n550 5.1.1 user' : null;
  const { server, transport } = await context.pair({ script: { RCPT } });
  const mail = { ...MAIL, to: [RENE, BLAISE, GOTTFRIED] };
  const result = await transport.send(mail);
  test.strictSame(result.accepted, [RENE, GOTTFRIED]);
  test.strictSame(result.rejected.length, 1);
  const [{ address, error }] = result.rejected;
  test.strictSame(address, BLAISE);
  checkSMTPError(test, error, '550', /^RCPT/);
  test.strictSame(error.isTerminating, false);
  test.strictSame(result.envelope.to, [RENE, BLAISE, GOTTFRIED]);
  test.strictSame(server.messages.length, 1);
  test.strictSame(server.messages[0].to, [RENE, GOTTFRIED]);
});

check('Refusal: all recipients', async (test, context) => {
  const no = '550 5.1.1 no such user';
  const { server, transport } = await context.pair({
    script: { RCPT: [no, no] },
  });
  const sending = transport.send({ ...MAIL, cc: BLAISE });
  await getError(test, sending, 'all rejected');
  test.strictSame(server.verbs, ['EHLO', 'MAIL', 'RCPT', 'RCPT', 'RSET']);
  await transport.send(MAIL);
  test.strictSame(server.messages.length, 1);
  test.strictSame(server.opened, 1);
});

const REFUSALS = [
  ['MAIL', '550 5.7.1 sender refused', '550', /^MAIL/],
  ['DATA', '451 4.3.0 try later', '451', /^DATA/],
  ['MESSAGE', '554 5.6.0 content refused', '554', /./],
];

for (const [step, reply, code, name] of REFUSALS) {
  check(`Refusal: ${step}, connection is reusable`, async (test, context) => {
    const { server, transport } = await context.pair({
      script: { [step]: [reply] },
    });
    const err = await getError(test, transport.send(MAIL), step);
    checkSMTPError(test, err, code, name);
    test.assert(err.message.includes(reply.slice(4)), err.message);
    test.strictSame(server.messages.length, 0);
    await transport.send(MAIL);
    test.strictSame(server.messages.length, 1);
    test.strictSame(server.opened, 1);
  });
}

// SIZE

check('SIZE: larger message is not sent', async (test, context) => {
  const { server, transport } = await context.pair({
    extensions: ['SIZE 5000'],
  });
  const large = { ...MAIL, text: createLines(6000) };
  await getError(test, transport.send(large), 'too large');
  test.strictSame(server.count('MAIL'), 0);
  await transport.send({ ...MAIL, text: '.\r\n.dots are not counted twice' });
  test.strictSame(server.opened, 1);
  test.strictSame(server.messages.length, 1);
  const [{ content }] = server.messages;
  const { line } = server.commands.find(({ verb }) => verb === 'MAIL');
  test.strictSame(line, `MAIL FROM:<${FROM}> SIZE=${content.length}`);
});

check('SIZE: no limit', async (test, context) => {
  for (const extension of ['SIZE', 'SIZE 0']) {
    const { server, transport } = await context.pair({
      extensions: [extension],
    });
    await transport.send(MAIL);
    test.strictSame(server.messages.length, 1, extension);
  }
});

check('SIZE: not advertised', async (test, context) => {
  const { server, transport } = await context.pair();
  await transport.send(MAIL);
  const { line } = server.commands.find(({ verb }) => verb === 'MAIL');
  test.strictSame(line, `MAIL FROM:<${FROM}>`);
});

// Handshake

check('Handshake: name option', async (test, context) => {
  const name = 'mail.metarhia.com';
  const { server, transport } = await context.pair({}, { name });
  await transport.connect();
  test.strictSame(server.commands[0].line, `EHLO ${name}`);
});

check('Handshake: HELO if EHLO is refused', async (test, context) => {
  const { server, transport } = await context.pair({
    script: { EHLO: '502 5.5.1 not implemented' },
  });
  await transport.send(MAIL);
  test.strictSame(server.verbs.slice(0, 3), ['EHLO', 'HELO', 'MAIL']);
  test.strictSame(server.messages.length, 1);
});

check('Handshake: both EHLO and HELO are refused', async (test, context) => {
  const no = '550 5.7.1 go away';
  const { server, transport } = await context.pair({
    script: { EHLO: no, HELO: no },
  });
  const err = await getError(test, transport.connect(), 'connect');
  checkSMTPError(test, err, '550', /^HELO$/);
  await server.waitClosed();
});

check('Handshake: greeting is refused or not valid', async (test, context) => {
  const replies = ['554 5.7.1 no service', 'HTTP/1.1 400 Bad Request'];
  for (const GREET of replies) {
    const { server, transport } = await context.pair({ script: { GREET } });
    await getError(test, transport.connect(), GREET);
    await server.waitClosed();
    test.strictSame(server.verbs, [], GREET);
  }
});

// Replies in fragments

const splitAfter = (separator) => (reply) =>
  reply
    .toString()
    .split(separator)
    .map((chunk) => Buffer.from(chunk));

const FRAGMENTS = {
  'byte by byte': 1,
  'chunks of 7 bytes': 7,
  'between CR and LF': splitAfter(/(?<=\r)/),
  'line by line': splitAfter(/(?<=\n)/),
  'after code': splitAfter(/(?<=\b\d{3}(?=[ -]))/),
};

for (const [caption, fragment] of Object.entries(FRAGMENTS)) {
  check(`Fragments: ${caption}`, async (test, context) => {
    const { server, transport } = await context.pair(
      {
        fragment,
        starttls: true,
        extensions: ['8BITMIME', 'SIZE 100000', AUTH_ALL, 'HELP'],
        credentials: CREDENTIALS,
        script: {
          GREET: '220-fake.test\r\n220-250 is not a code here\r\n220 ready',
          RCPT: [null, '550-5.1.1 no such\r\n550-\r\n550 5.1.1 user'],
        },
      },
      { auth: PASSWORD_AUTH, tls: { ca } },
    );
    const result = await transport.send({ ...MAIL, cc: BLAISE });
    test.strictSame(result.accepted, [RENE]);
    test.strictSame(result.rejected[0].error.code, '550');
    await transport.send(MAIL);
    test.strictSame(server.messages.length, 2);
    test.strictSame(server.opened, 1);
  });
}

// TLS

check('TLS: implicit, SNI for a host name', async (test, context) => {
  const { server, transport } = await context.pair(
    { secure: true, starttls: true },
    { host: 'localhost', secure: true, requireTLS: true, tls: { ca } },
  );
  await transport.send(MAIL);
  test.strictSame(server.sessions[0].servername, 'localhost');
  test.assert(server.commands.every(({ secure }) => secure));
  test.strictSame(server.messages[0].secure, true);
  test.strictSame(server.count('STARTTLS'), 0);
});

check('TLS: STARTTLS, SNI for a host name', async (test, context) => {
  const { server, transport } = await context.pair(
    { starttls: true },
    { host: 'localhost', requireTLS: true, tls: { ca } },
  );
  await transport.send(MAIL);
  test.strictSame(server.sessions[0].servername, 'localhost');
  const verbs = ['EHLO', 'STARTTLS', 'EHLO', 'MAIL', 'RCPT', 'DATA'];
  test.strictSame(server.verbs, verbs);
  const secure = server.commands.map(({ secure }) => secure);
  test.strictSame(secure, [false, false, true, true, true, true]);
  test.strictSame(server.messages[0].secure, true);
});

const TLS_MODES = { implicit: { secure: true }, STARTTLS: { starttls: true } };

for (const [mode, serverOptions] of Object.entries(TLS_MODES)) {
  const secure = mode === 'implicit';

  check(`TLS: ${mode}, no SNI for an address`, async (test, context) => {
    const { server, transport } = await context.pair(serverOptions, {
      secure,
      tls: { ca },
    });
    await transport.send(MAIL);
    test.strictSame(server.sessions[0].servername, null);
    test.strictSame(server.messages[0].secure, true);
  });

  check(`TLS: ${mode}, servername option`, async (test, context) => {
    const { server, transport } = await context.pair(serverOptions, {
      secure,
      tls: { ca, servername: 'localhost' },
    });
    await transport.send(MAIL);
    test.strictSame(server.sessions[0].servername, 'localhost');
  });

  check(`TLS: ${mode}, not trusted certificate`, async (test, context) => {
    const wrongName = { ca, servername: 'example.org' };
    for (const tls of [undefined, wrongName]) {
      const { server, transport } = await context.pair(serverOptions, {
        secure,
        tls,
      });
      await getError(test, transport.send(MAIL), 'send');
      await server.waitClosed();
      test.assertNot(server.commands.some(({ secure }) => secure));
      test.strictSame(server.count('MAIL'), 0);
    }
    const { server, transport } = await context.pair(serverOptions, {
      secure,
      tls: { rejectUnauthorized: false },
    });
    await transport.send(MAIL);
    test.strictSame(server.messages[0].secure, true);
  });
}

check('TLS: extensions are updated after STARTTLS', async (test, context) => {
  const { server, transport } = await context.pair(
    {
      starttls: true,
      extensions: ['SIZE 1', 'AUTH CRAM-MD5'],
      secureExtensions: ['SIZE 100000', 'AUTH PLAIN'],
      credentials: CREDENTIALS,
    },
    { auth: PASSWORD_AUTH, tls: { ca } },
  );
  await transport.send(MAIL);
  test.strictSame(server.messages.length, 1);
});

check('TLS: data injected after STARTTLS reply', async (test, context) => {
  const injected = ['250 injected', '250-injected\r\n250 AUTH PLAIN'];
  const go = '220 2.0.0 go ahead';
  const replies = injected.map((text) => `${go}\r\n${text}`);
  // The last one is not a complete line
  const partial = (reply) => [reply.subarray(0, -2)];
  const actions = [
    ...replies.map((reply) => ({ reply })),
    { reply: `${go}\r\n250 inj`, fragment: partial },
  ];
  for (const STARTTLS of actions) {
    const { server, transport } = await context.pair(
      { starttls: true, script: { STARTTLS } },
      { tls: { ca } },
    );
    await getError(test, transport.send(MAIL), STARTTLS.reply);
    await server.waitClosed();
    test.strictSame(server.verbs, ['EHLO', 'STARTTLS']);
  }
});

check('TLS: STARTTLS refused, clear text is allowed', async (test, context) => {
  const { server, transport } = await context.pair({
    starttls: true,
    script: { STARTTLS: '454 4.7.0 not available' },
  });
  await transport.send(MAIL);
  test.strictSame(server.messages.length, 1);
  test.strictSame(server.messages[0].secure, false);
});

check('TLS: STARTTLS refused with auth', async (test, context) => {
  const { server, transport } = await context.pair(
    {
      starttls: true,
      extensions: [AUTH_ALL],
      credentials: CREDENTIALS,
      script: { STARTTLS: '454 4.7.0 not available' },
    },
    { auth: PASSWORD_AUTH, tls: { ca } },
  );
  await getError(test, transport.send(MAIL), 'send');
  await server.waitClosed();
  test.strictSame(server.count('AUTH'), 0);
  test.strictSame(server.count('MAIL'), 0);
});

check('TLS: requireTLS without encryption', async (test, context) => {
  const cases = [
    {},
    { starttls: true, script: { STARTTLS: '454 4.7.0 not available' } },
    { starttls: true, script: { EHLO: '502 5.5.1 not implemented' } },
  ];
  for (const serverOptions of cases) {
    const { server, transport } = await context.pair(serverOptions, {
      requireTLS: true,
      tls: { ca },
    });
    await getError(test, transport.send(MAIL), JSON.stringify(serverOptions));
    await server.waitClosed();
    test.strictSame(server.count('MAIL'), 0);
  }
});

// Authentication

const AUTH_CASES = [
  ['PLAIN', PASSWORD_AUTH, ['AUTH']],
  ['LOGIN', PASSWORD_AUTH, ['AUTH', 'AUTH_USER', 'AUTH_PASSWORD']],
  ['XOAUTH2', TOKEN_AUTH, ['AUTH']],
];

for (const [method, auth, expected] of AUTH_CASES) {
  const extensions = [`AUTH CRAM-MD5 ${method}`];
  const isAuth = ({ verb }) => verb.startsWith('AUTH');

  check(`Auth: ${method}`, async (test, context) => {
    const { server, transport } = await context.pair(
      { starttls: true, extensions, credentials: CREDENTIALS },
      { auth, tls: { ca } },
    );
    await transport.send(MAIL);
    await transport.send(MAIL);
    const commands = server.commands.filter(isAuth);
    const verbs = commands.map(({ verb }) => verb);
    test.strictSame(verbs, expected);
    test.assert(commands[0].args.startsWith(method));
    test.assert(commands.every(({ secure }) => secure));
    test.strictSame(server.messages.length, 2);
  });

  check(`Auth: ${method}, wrong credentials`, async (test, context) => {
    const wrong = { ...auth };
    const field = auth.password ? 'password' : 'accessToken';
    wrong[field] = 'wrong-secret';
    const { server, transport } = await context.pair(
      { secure: true, extensions, credentials: CREDENTIALS },
      { auth: wrong, secure: true, tls: { ca } },
    );
    const err = await getError(test, transport.connect(), 'connect');
    checkSMTPError(test, err, '535', /^AUTH/);
    const secret = Buffer.from('wrong-secret').toString('base64');
    test.assertNot(`${err.stack}${err.command}`.includes(secret));
    await server.waitClosed();
    test.strictSame(server.count('MAIL'), 0);
  });
}

check('Auth: no supported methods', async (test, context) => {
  const cases = [
    [['AUTH CRAM-MD5'], PASSWORD_AUTH],
    [['8BITMIME'], PASSWORD_AUTH],
    [['AUTH XOAUTH2'], PASSWORD_AUTH],
    [['AUTH PLAIN LOGIN'], TOKEN_AUTH],
  ];
  for (const [extensions, auth] of cases) {
    const { server, transport } = await context.pair(
      { secure: true, extensions },
      { auth, secure: true, tls: { ca } },
    );
    await getError(test, transport.connect(), extensions[0]);
    await server.waitClosed();
    test.strictSame(server.count('AUTH'), 0);
  }
});

check('Auth: refused without encryption', async (test, context) => {
  for (const auth of [PASSWORD_AUTH, TOKEN_AUTH]) {
    const { server, transport } = await context.pair(
      { extensions: [AUTH_ALL], credentials: CREDENTIALS },
      { auth },
    );
    await getError(test, transport.connect(), 'connect');
    await server.waitClosed();
    test.strictSame(server.count('AUTH'), 0);
  }
});

check('Auth: allowInsecureAuth', async (test, context) => {
  const { server, transport } = await context.pair(
    { extensions: [AUTH_ALL], credentials: CREDENTIALS },
    { auth: PASSWORD_AUTH, allowInsecureAuth: true },
  );
  await transport.send(MAIL);
  test.strictSame(server.messages.length, 1);
  test.strictSame(server.messages[0].secure, false);
});

// Failures of a network and a server

check('Failure: connection refused', async (test, context) => {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve) => {
    server.close(resolve);
  });
  const transport = context.transport({ port });
  const err = await getError(test, transport.connect(), 'connect');
  test.strictSame(err.code, 'ECONNREFUSED');
  await getError(test, transport.send(MAIL), 'send');
});

const HANG = { reply: '220 2.0.0 go ahead', hang: true };
const SILENT_CASES = [
  ['greeting', { silent: true }, {}],
  ['EHLO', { script: { EHLO: SILENCE } }, {}],
  ['implicit TLS', { silent: true }, { secure: true }],
  ['STARTTLS', { starttls: true, script: { STARTTLS: SILENCE } }, {}],
  ['TLS negotiation', { starttls: true, script: { STARTTLS: HANG } }, {}],
];

for (const [step, serverOptions, options] of SILENT_CASES) {
  check(`Timeout: connectTimeout, ${step}`, async (test, context) => {
    const { server, transport } = await context.pair(serverOptions, {
      ...options,
      connectTimeout: SHORT,
      tls: { ca },
    });
    await getError(test, transport.connect(), step);
    await server.waitClosed();
    test.strictSame(server.opened, 1);
  });
}

for (const step of ['MAIL', 'RCPT', 'DATA', 'MESSAGE']) {
  check(`Timeout: silence after ${step}`, async (test, context) => {
    const { server, transport } = await context.pair(
      { script: { [step]: [SILENCE] } },
      { timeout: SHORT },
    );
    await getError(test, transport.send(MAIL), step);
    await server.waitClosed();
    test.strictSame(server.messages.length, 0);
    await transport.send(MAIL);
    test.strictSame(server.messages.length, 1);
    test.strictSame(server.opened, 2);
  });
}

check('Timeout: idle connection is not closed', async (test, context) => {
  const { server, transport } = await context.pair({}, { timeout: SHORT });
  await transport.send(MAIL);
  await sleep(SHORT * 3);
  await transport.send(MAIL);
  test.strictSame(server.opened, 1);
  test.strictSame(server.messages.length, 2);
});

check('Timeout: slow reply is not inactivity', async (test, context) => {
  // 35 chunks: longer than the timeout in total
  const reply = `250 2.1.0 ${'x'.repeat(23)}`;
  const { server, transport } = await context.pair(
    { script: { MAIL: { reply, fragment: 1, fragmentDelay: 10 } } },
    { timeout: 200 },
  );
  await transport.send(MAIL);
  test.strictSame(server.messages.length, 1);
});

const DROP_STEPS = [
  'GREET',
  'EHLO',
  'STARTTLS',
  'AUTH',
  'MAIL',
  'RCPT',
  'DATA',
  'BODY',
  'MESSAGE',
];

for (const step of DROP_STEPS) {
  check(`Failure: connection lost at ${step}`, async (test, context) => {
    const { server, transport } = await context.pair(
      {
        starttls: true,
        extensions: [AUTH_ALL],
        credentials: CREDENTIALS,
        script: { [step]: [DROP] },
      },
      { auth: PASSWORD_AUTH, tls: { ca } },
    );
    const mail = { ...MAIL, text: createLines(300000) };
    await getError(test, transport.send(mail), step);
    await server.waitClosed();
    test.strictSame(server.messages.length, 0);
    await transport.send(mail);
    test.strictSame(server.messages.length, 1);
    test.strictSame(server.opened, 2);
  });
}

check('Failure: next of concurrent calls reconnects', async (test, context) => {
  const { server, transport } = await context.pair({
    script: { DATA: [DROP] },
  });
  const sending = ['first', 'second'].map((subject) =>
    transport.send({ ...MAIL, subject }),
  );
  const results = await Promise.allSettled(sending);
  const statuses = results.map(({ status }) => status);
  test.strictSame(statuses, ['rejected', 'fulfilled']);
  test.strictSame(subjects(server), ['second']);
  test.strictSame(server.opened, 2);
});

const UNAVAILABLE = '421 4.3.2 shutting down';

check('Failure: idle connection lost', async (test, context) => {
  for (const reply of ['', UNAVAILABLE]) {
    const { server, transport } = await context.pair();
    await transport.send(MAIL);
    await server.disconnect(reply);
    await transport.send(MAIL);
    test.strictSame(server.messages.length, 2);
    test.strictSame(server.opened, 2);
  }
});

for (const step of ['GREET', 'EHLO', 'MAIL', 'RCPT', 'DATA', 'MESSAGE']) {
  check(`Failure: 421 at ${step}`, async (test, context) => {
    const { server, transport } = await context.pair({
      script: { [step]: [{ reply: UNAVAILABLE, drop: true }] },
    });
    const sending = transport.send({ ...MAIL, cc: BLAISE });
    const err = await getError(test, sending, step);
    checkSMTPError(test, err, '421', /^/);
    test.strictSame(err.isTerminating, true);
    await server.waitClosed();
    test.strictSame(server.messages.length, 0);
    await transport.send(MAIL);
    test.strictSame(server.messages.length, 1);
    test.strictSame(server.opened, 2);
  });
}

// Close

check('Close: waits for sends under way', async (test, context) => {
  const { server, transport } = await context.pair({ fragment: 5 });
  let sent = 0;
  const sending = [1, 2, 3].map(() => transport.send(MAIL).then(() => sent++));
  // Close should be requested when messages are already queued
  await server.waitFor(({ messages }) => messages.length > 0);
  await transport.close();
  test.strictSame(sent, 3);
  await Promise.all(sending);
  await server.waitClosed();
  test.strictSame(server.messages.length, 3);
  test.strictSame(server.opened, 1);
  test.strictSame(server.verbs.at(-1), 'QUIT');
});

check('Close: right after send()', async (test, context) => {
  const { server, transport } = await context.pair();
  const sending = transport.send(MAIL);
  await transport.close();
  test.strictSame(server.messages.length, 1);
  await sending;
  await server.waitClosed();
  test.strictSame(server.opened, 1);
});

check('Close: twice, not connected, reconnect', async (test, context) => {
  const { server, transport } = await context.pair();
  await transport.close();
  test.strictSame(server.opened, 0);
  await transport.send(MAIL);
  await Promise.all([transport.close(), transport.close()]);
  await transport.close();
  await server.waitClosed();
  test.strictSame(server.count('QUIT'), 1);
  await transport.send(MAIL);
  test.strictSame(server.messages.length, 2);
  test.strictSame(server.opened, 2);
});

check('Close: server does not reply to QUIT', async (test, context) => {
  const no = '500 5.5.1 unknown command';
  for (const QUIT of [SILENCE, DROP, no]) {
    const { server, transport } = await context.pair(
      { script: { QUIT } },
      { timeout: SHORT },
    );
    await transport.connect();
    await transport.close();
    await server.waitClosed();
    test.strictSame(server.count('QUIT'), 1);
  }
});

// Connection

check('Connection: state and events', async (test, context) => {
  const server = await context.server({
    starttls: true,
    extensions: ['SIZE 1000', '8BITMIME', 'AUTH PLAIN LOGIN'],
  });
  const connection = context.connection(server, { tls: { ca } });
  const events = [];
  connection.on('active', () => events.push('active'));
  connection.on('reset', () => events.push('reset'));
  test.strictSame(connection.active, false);
  test.strictSame(connection.encrypted, false);
  test.strictSame(connection.supportedAuthMethods, []);
  await connection.connect();
  await connection.connect();
  test.strictSame(events, ['active']);
  test.strictSame(connection.active, true);
  test.strictSame(connection.encrypted, true);
  test.strictSame(connection.extensions.SIZE, 1000);
  test.assert(connection.extensions['8BITMIME']);
  test.strictSame(connection.supportedAuthMethods, ['PLAIN', 'LOGIN']);
  await connection.close();
  await server.waitClosed();
  test.strictSame(events, ['active', 'reset']);
  test.strictSame(connection.active, false);
  test.strictSame(connection.encrypted, false);
});

check('Connection: reset if a server disconnects', async (test, context) => {
  const server = await context.server();
  const connection = context.connection(server);
  await connection.connect();
  const reset = once(connection, 'reset');
  await server.disconnect();
  await reset;
  test.strictSame(connection.active, false);
});

check('Connection: destroy', async (test, context) => {
  const server = await context.server({ script: { NOOP: SILENCE } });
  const connection = context.connection(server);
  connection.destroy();
  await connection.connect();
  const sending = connection.send(command('NOOP', 'NOOP', '250'));
  const rejected = getError(test, sending, 'pending command');
  await server.waitFor(() => server.count('NOOP') === 1);
  connection.destroy();
  connection.destroy();
  await rejected;
  test.strictSame(connection.active, false);
  await server.waitClosed();
  test.strictSame(server.count('QUIT'), 0);
});

check('Connection: send and sendSequence', async (test, context) => {
  const server = await context.server({
    script: { NOOP: [null, '550 5.0.0 no'] },
  });
  const connection = context.connection(server);
  await connection.connect();
  const noop = command('NOOP', 'NOOP', '250');
  const sequence = connection.sendSequence(async () => {
    await connection.send(noop);
    await tick();
    const err = await getError(test, connection.send(noop), 'NOOP');
    checkSMTPError(test, err, '550', /^NOOP$/);
    test.strictSame(err.isTerminating, false);
    return 'result';
  });
  const next = connection.sendSequence(() =>
    connection.send(command('RSET', 'RSET', '250')),
  );
  test.strictSame(await sequence, 'result');
  await next;
  test.strictSame(server.verbs, ['EHLO', 'NOOP', 'NOOP', 'RSET']);
});

check('Connection: sendData', async (test, context) => {
  const server = await context.server();
  const connection = context.connection(server);
  await connection.connect();
  const source = '.\r\n..\r\n.a\r\n\r\n.\r\nMAIL FROM:<evil@x>\r\nb\r\n';
  const large = `${createLines(1500000)}\r\n`;
  const expected = [];
  for (const text of [source, large]) {
    const buffer = Buffer.from(text);
    // Odd size to split line breaks in different positions
    const chunks = splitBySize(buffer, text === source ? 1 : 997);
    for (const data of [buffer, Readable.from(chunks)]) {
      await startTransaction(connection);
      await connection.sendData(data);
      expected.push(buffer);
    }
  }
  test.strictSame(server.messages.length, expected.length);
  for (const [i, { content }] of server.messages.entries()) {
    test.assert(content.equals(expected[i]), `message ${i} is intact`);
  }
  test.strictSame(server.count('MAIL'), expected.length);
});

check('Connection: source of data fails', async (test, context) => {
  const server = await context.server();
  const connection = context.connection(server);
  const failure = new Error('Source failed');
  const generate = async function* () {
    yield Buffer.from('incomplete\r\n');
    await server.waitFor(({ bodyBytes }) => bodyBytes > 0);
    throw failure;
  };
  await connection.connect();
  await startTransaction(connection);
  const sending = connection.sendData(Readable.from(generate()));
  const err = await getError(test, sending, 'sendData');
  test.assert(err === failure, `error of the source expected, got: ${err}`);
  test.strictSame(connection.active, false);
  await server.waitClosed();
  test.strictSame(server.messages.length, 0);
});

check('Connection: source fails before transfer', async (test, context) => {
  const server = await context.server();
  const connection = context.connection(server);
  const failure = new Error('Source failed');
  await connection.connect();
  await startTransaction(connection);
  const source = new Readable({ read() {} });
  const sending = connection.sendData(source);
  source.destroy(failure);
  const err = await getError(test, sending, 'sendData');
  test.assert(err === failure, `error of the source expected, got: ${err}`);
  test.strictSame(connection.active, false);
  await server.waitClosed();
  test.strictSame(server.messages.length, 0);
});

check('Connection: source is already read', async (test, context) => {
  const server = await context.server();
  const connection = context.connection(server);
  await connection.connect();
  await startTransaction(connection);
  const source = Readable.from(['data']);
  for await (const chunk of source) test.strictSame(chunk, 'data');
  const { message } = await getError(test, connection.sendData(source), 'send');
  test.strictSame(message, 'Stream was already read or destroyed');
  test.strictSame(connection.active, true);
  test.strictSame(server.count('DATA'), 0);
});

check(
  'Send: success reply before the end of message',
  async (test, context) => {
    const replies = { EHLO: '250 hi', MAIL: '250 ok', RCPT: '250 ok' };
    let client = null;
    const server = net.createServer((socket) => {
      client = socket;
      socket.on('error', () => {});
      socket.write('220 hi\r\n');
      let isBody = false;
      socket.on('data', (chunk) => {
        if (isBody) {
          socket.pause();
          socket.write('250 early\r\n');
          return;
        }
        const [name] = chunk.toString().split(/[ \r]/);
        isBody = name === 'DATA';
        socket.write(`${isBody ? '354 go' : replies[name]}\r\n`);
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const transport = context.transport({ port: server.address().port });
      const content = Buffer.alloc(30 * 1024 * 1024);
      const mail = { ...MAIL, attachments: [{ content }] };
      const { message } = await getError(test, transport.send(mail), 'send');
      test.strictSame(message, 'Message transfer interrupted');
      test.strictSame(transport.connection.active, false);
    } finally {
      client.destroy();
      server.close();
    }
  },
);

check(
  'Send: stalled attachment does not block others',
  async (test, context) => {
    const { server, transport } = await context.pair({}, { timeout: SHORT });
    const content = new Readable({ read() {} });
    const stalled = transport.send({ ...MAIL, attachments: [{ content }] });
    const next = transport.send(MAIL);
    const { message } = await getError(test, stalled, 'stalled');
    test.strictSame(message, 'Attachment stream timed out');
    await next;
    await transport.close();
    test.strictSame(server.messages.length, 1);
  },
);

suite.endAfterSubtests();
