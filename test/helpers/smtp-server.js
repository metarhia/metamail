'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const tls = require('tls');
const { EventEmitter, once } = require('events');
const { setTimeout: sleep, setImmediate: tick } = require('timers/promises');

// Scriptable SMTP server for tests, options:
//   extensions <string[]> advertised in reply to EHLO, e.g. 'SIZE 1000'
//   secureExtensions <string[]> same over TLS, default: extensions
//   secure <boolean> implicit TLS
//   starttls <boolean> advertise STARTTLS until the connection is encrypted
//   credentials <Object> { user, password, accessToken }, if set
//     MAIL is refused before a successful AUTH
//   silent <boolean> accept connections, never read or reply
//   fragment <number | Function> size of chunks each reply is split to,
//     or (reply: Buffer) => Buffer[]
//   script <Object> step name to action, or to array of actions: one for each
//     occurrence of the step on this server, then default behavior
//
// Steps: GREET, EHLO, HELO, STARTTLS, AUTH, AUTH_USER, AUTH_PASSWORD,
//   AUTH_RESPONSE, MAIL, RCPT, DATA, BODY (first bytes of a message arrived,
//   only DROP makes sense), MESSAGE (a message is complete), RSET, NOOP, QUIT
//
// Action: null for default behavior, reply <string> without the last CRLF,
//   (command) => action, or <Object>
//     reply <string> default: reply of default behavior
//     silent <boolean> do not reply to this step
//     drop <boolean> close the connection, after the reply if there is one
//     hang <boolean> after the reply ignore everything
//     fragment: same as the option but for a single reply
//     fragmentDelay <number> ms between chunks of the reply

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const cert = fs.readFileSync(path.join(FIXTURES, 'cert.pem'));
const key = fs.readFileSync(path.join(FIXTURES, 'key.pem'));

const SILENCE = Object.freeze({ silent: true });
const DROP = Object.freeze({ drop: true });

const CRLF = '\r\n';
const TERMINATOR = '\r\n.\r\n';
const WAIT_TIMEOUT = 3000;

const encode = (text) => Buffer.from(text, 'utf8').toString('base64');
const decode = (text) => Buffer.from(text, 'base64').toString('utf8');

const isPositive = (reply) => reply.startsWith('2') || reply.startsWith('3');

const splitBySize = (buffer, size) => {
  const chunks = [];
  for (let i = 0; i < buffer.length; i += size) {
    chunks.push(buffer.subarray(i, i + size));
  }
  return chunks;
};

const splitReply = (buffer, fragment) => {
  if (!fragment) return [buffer];
  if (typeof fragment === 'function') return fragment(buffer);
  return splitBySize(buffer, fragment);
};

const unstuff = (raw) => {
  const text = raw.toString('latin1').slice(0, -'.\r\n'.length);
  return Buffer.from(text.replace(/(^|\r\n)\./g, '$1'), 'latin1');
};

const parsePath = (args, keyword) => {
  const match = args.match(/^([A-Z]+):<([^<>\s]*)>(?: (.+))?$/);
  if (!match || match[1] !== keyword) return null;
  return { address: match[2], params: match[3] ? match[3].split(' ') : [] };
};

class Session {
  constructor(server, socket) {
    this.server = server;
    this.plainSocket = socket;
    this.socket = socket;
    this.secure = false;
    this.servername = null;
    this.closed = false;
    this.ignoring = server.options.silent || false;
    this.buffer = Buffer.alloc(0);
    this.mode = 'command';
    this.bodyStarted = false;
    this.processing = false;
    this.authenticated = false;
    this.authUser = '';
    this.envelope = null;
    this.onData = (chunk) => this.receive(chunk);
    this.attach(socket);
  }

  attach(socket) {
    this.socket = socket;
    socket.setNoDelay(true);
    // Clients under test break connections in all possible ways
    socket.on('error', () => {});
    socket.once('close', () => this.finish());
    socket.on('data', this.onData);
  }

  start() {
    if (this.ignoring) return;
    if (this.server.options.secure) this.upgrade();
    else this.greet();
  }

  async greet() {
    this.processing = true;
    await this.run('GREET', { reply: `220 ${this.server.name} ready` });
    this.processing = false;
  }

  upgrade() {
    this.socket.removeListener('data', this.onData);
    const secureSocket = new tls.TLSSocket(this.plainSocket, {
      isServer: true,
      secureContext: this.server.secureContext,
    });
    secureSocket.once('secure', () => {
      this.secure = true;
      this.servername = secureSocket.servername || null;
      this.server.notify();
      if (this.server.options.secure) this.greet();
    });
    this.attach(secureSocket);
  }

  finish() {
    if (this.closed) return;
    this.closed = true;
    this.socket.destroy();
    this.plainSocket.destroy();
    this.server.closed++;
    this.server.notify();
  }

  violation(text) {
    this.server.violations.push(text);
  }

  receive(chunk) {
    if (this.ignoring) return;
    if (this.processing && this.mode === 'command') {
      this.violation('Data sent before a reply was received');
    }
    this.buffer = Buffer.concat([this.buffer, chunk]);
    if (this.mode === 'data') this.server.bodyBytes += chunk.length;
    this.server.notify();
    this.process();
  }

  async process() {
    if (this.processing) return;
    this.processing = true;
    while (!this.closed && !this.ignoring) {
      const done =
        this.mode === 'data' ? await this.readData() : await this.readLine();
      if (!done) break;
    }
    this.processing = false;
  }

  async readLine() {
    const end = this.buffer.indexOf(CRLF);
    if (end < 0) return false;
    const line = this.buffer.toString('utf8', 0, end);
    this.buffer = this.buffer.subarray(end + CRLF.length);
    if (/[\r\n]/.test(line)) this.violation(`Bare CR or LF in: ${line}`);
    if (this.buffer.length > 0) {
      this.violation(`Data sent after: ${line}`);
    }
    await this.command(line);
    return true;
  }

  async readData() {
    if (this.buffer.length > 0 && !this.bodyStarted) {
      this.bodyStarted = true;
      await this.run('BODY', { reply: '' });
      if (this.closed || this.ignoring) return false;
    }
    let length = -1;
    if (this.buffer.indexOf('.\r\n') === 0) {
      length = 3;
    } else {
      const end = this.buffer.indexOf(TERMINATOR);
      if (end >= 0) length = end + TERMINATOR.length;
    }
    if (length < 0) return false;
    const raw = Buffer.from(this.buffer.subarray(0, length));
    this.buffer = this.buffer.subarray(length);
    this.mode = 'command';
    if (this.buffer.length > 0) this.violation('Data sent after a message');
    if (/\r(?!\n)|(?<!\r)\n/.test(raw.toString('latin1'))) {
      this.violation('Bare CR or LF in a message');
    }
    const { envelope, secure } = this;
    const content = unstuff(raw);
    const message = { ...envelope, raw, content, secure };
    this.envelope = null;
    await this.run('MESSAGE', {
      reply: `250 2.0.0 queued as ${this.server.messages.length + 1}`,
      effect: () => this.server.messages.push(message),
    });
    return true;
  }

  command(line) {
    const continuation = this.mode !== 'command';
    const space = line.indexOf(' ');
    const word = space < 0 ? line : line.slice(0, space);
    const verb = continuation ? this.mode : word.toUpperCase();
    const args = continuation || space < 0 ? '' : line.slice(space + 1);
    const { secure } = this;
    const command = { verb, args, line, secure };
    this.server.commands.push(command);
    this.server.notify();
    this.mode = 'command';
    return this.run(verb, this.handle(verb, args, line), command);
  }

  // Default behavior: reply, and effect to be applied if the reply that was
  // actually sent is positive
  handle(verb, args, line) {
    if (verb === 'EHLO') return this.ehlo(args);
    if (verb === 'HELO') return { reply: `250 ${this.server.name}` };
    if (verb === 'STARTTLS') return this.starttls();
    if (verb === 'AUTH') return this.auth(args);
    if (verb.startsWith('AUTH_')) return this.authContinue(verb, line);
    if (verb === 'MAIL') return this.mail(args);
    if (verb === 'RCPT') return this.rcpt(args);
    if (verb === 'DATA') return this.data();
    if (verb === 'NOOP') return { reply: '250 2.0.0 ok' };
    if (verb === 'RSET') {
      const effect = () => (this.envelope = null);
      return { reply: '250 2.0.0 reset', effect };
    }
    if (verb === 'QUIT') return { reply: '221 2.0.0 bye', drop: true };
    this.violation(`Unknown command: ${line}`);
    return { reply: '500 5.5.1 unknown command' };
  }

  get extensions() {
    const { extensions, secureExtensions, starttls } = this.server.options;
    if (this.secure) return secureExtensions || extensions;
    return starttls ? [...extensions, 'STARTTLS'] : extensions;
  }

  ehlo() {
    const lines = [`${this.server.name} greets you`, ...this.extensions];
    const last = lines.length - 1;
    const reply = lines
      .map((line, i) => (i === last ? `250 ${line}` : `250-${line}`))
      .join(CRLF);
    return { reply, effect: () => (this.envelope = null) };
  }

  starttls() {
    if (!this.extensions.includes('STARTTLS')) {
      return { reply: '502 5.5.1 not supported' };
    }
    return { reply: '220 2.0.0 go ahead', after: () => this.upgrade() };
  }

  auth(args) {
    const [method, initial] = args.split(' ');
    const extension = this.extensions.find((name) => name.startsWith('AUTH '));
    if (!extension || !extension.split(' ').includes(method)) {
      return { reply: '504 5.5.4 unknown method' };
    }
    if (method === 'LOGIN') {
      return this.authRequest('AUTH_USER', encode('Username:'));
    }
    this.authMethod = method;
    if (initial) return this.authCheck(initial);
    return this.authRequest('AUTH_RESPONSE', '');
  }

  authRequest(mode, text) {
    return { reply: `334 ${text}`, effect: () => (this.mode = mode) };
  }

  authContinue(verb, line) {
    if (verb === 'AUTH_USER') {
      this.authUser = decode(line);
      return this.authRequest('AUTH_PASSWORD', encode('Password:'));
    }
    const { user, password } = this.server.options.credentials || {};
    if (verb === 'AUTH_PASSWORD') {
      return this.authResult(
        this.authUser === user && decode(line) === password,
      );
    }
    if (line === '') return this.authResult(false);
    return this.authCheck(line);
  }

  authCheck(response) {
    const { credentials } = this.server.options;
    const { user, password, accessToken } = credentials || {};
    if (this.authMethod === 'PLAIN') {
      const [, name, secret] = decode(response).split('\0');
      return this.authResult(name === user && secret === password);
    }
    const expected = `user=${user}\x01auth=Bearer ${accessToken}\x01\x01`;
    if (decode(response) === expected) return this.authResult(true);
    // Details of the error, a client has to answer with an empty line
    return this.authRequest('AUTH_RESPONSE', encode('{"status":"401"}'));
  }

  authResult(success) {
    if (!success) return { reply: '535 5.7.8 bad credentials' };
    const effect = () => (this.authenticated = true);
    return { reply: '235 2.7.0 accepted', effect };
  }

  mail(args) {
    const parsed = parsePath(args, 'FROM');
    if (!parsed) return this.syntaxError(args);
    if (this.server.options.credentials && !this.authenticated) {
      return { reply: '530 5.7.0 authentication required' };
    }
    if (this.envelope) return { reply: '503 5.5.1 nested MAIL command' };
    const { address: from, params } = parsed;
    const effect = () => (this.envelope = { from, params, to: [] });
    return { reply: '250 2.1.0 ok', effect };
  }

  rcpt(args) {
    const parsed = parsePath(args, 'TO');
    if (!parsed) return this.syntaxError(args);
    if (!this.envelope) return { reply: '503 5.5.1 need MAIL command' };
    const effect = () => this.envelope.to.push(parsed.address);
    return { reply: '250 2.1.5 ok', effect };
  }

  data() {
    if (!this.envelope) return { reply: '503 5.5.1 need MAIL command' };
    if (this.envelope.to.length === 0) {
      return { reply: '554 5.5.1 no valid recipients' };
    }
    const effect = () => {
      this.mode = 'data';
      this.bodyStarted = false;
    };
    return { reply: '354 go ahead', effect };
  }

  syntaxError(args) {
    this.violation(`Syntax error in arguments: ${args}`);
    return { reply: '501 5.5.4 syntax error' };
  }

  async run(step, behavior, command = null) {
    const override = this.server.takeAction(step, command) || {};
    if (override.silent) return;
    if (override.drop && !override.reply) {
      this.finish();
      return;
    }
    const action = { ...behavior, ...override };
    const { reply, effect, after, drop, hang } = action;
    const positive = isPositive(reply);
    if (effect && positive) effect();
    if (hang) this.ignoring = true;
    if (reply) await this.write(reply + CRLF, action);
    if (this.closed) return;
    if (drop) this.socket.end();
    else if (after && positive && !hang) after();
  }

  async write(reply, { fragment, fragmentDelay }) {
    const { options } = this.server;
    const buffer = Buffer.from(reply, 'utf8');
    const chunks = splitReply(buffer, fragment || options.fragment);
    for (let i = 0; i < chunks.length; i++) {
      if (i > 0) await (fragmentDelay ? sleep(fragmentDelay) : tick());
      if (this.closed) return;
      this.socket.write(chunks[i]);
    }
  }
}

class SMTPServer extends EventEmitter {
  #server = null;
  #script = {};

  constructor(options = {}) {
    super();
    this.setMaxListeners(0);
    this.name = 'fake.test';
    this.options = { extensions: ['8BITMIME'], ...options };
    this.secureContext = tls.createSecureContext({ cert, key });
    this.commands = [];
    this.messages = [];
    // Protocol errors of a client, should be empty in any test
    this.violations = [];
    this.sessions = [];
    this.closed = 0;
    this.bodyBytes = 0;
    const script = options.script || {};
    for (const [step, action] of Object.entries(script)) {
      this.#script[step] = Array.isArray(action) ? [...action] : action;
    }
  }

  get port() {
    return this.#server.address().port;
  }

  get opened() {
    return this.sessions.length;
  }

  get verbs() {
    return this.commands.map(({ verb }) => verb);
  }

  count(verb) {
    return this.commands.filter((command) => command.verb === verb).length;
  }

  takeAction(step, command) {
    let action = this.#script[step];
    if (Array.isArray(action)) action = action.shift();
    if (typeof action === 'function') action = action(command);
    return typeof action === 'string' ? { reply: action } : action;
  }

  notify() {
    this.emit('change');
  }

  async listen() {
    this.#server = net.createServer((socket) => {
      const session = new Session(this, socket);
      this.sessions.push(session);
      session.start();
      this.notify();
    });
    this.#server.listen(0, '127.0.0.1');
    await once(this.#server, 'listening');
    return this;
  }

  // Wait for a state of the server, e.g. (server) => server.closed === 1
  waitFor(predicate) {
    return new Promise((resolve, reject) => {
      let timer = null;
      const check = () => {
        if (!predicate(this)) return;
        clearTimeout(timer);
        this.removeListener('change', check);
        resolve();
      };
      timer = setTimeout(() => {
        this.removeListener('change', check);
        const { opened, closed, verbs } = this;
        const state = JSON.stringify({ opened, closed, verbs });
        reject(new Error(`Not reached: ${predicate}, server state: ${state}`));
      }, WAIT_TIMEOUT);
      this.on('change', check);
      check();
    });
  }

  waitClosed() {
    return this.waitFor(
      ({ opened, closed }) => opened > 0 && opened === closed,
    );
  }

  // Close connections as an idle server does, resolves when clients have
  // closed their side too
  //   reply <string> unsolicited reply to send before, optional
  async disconnect(reply) {
    const data = reply ? reply + CRLF : '';
    for (const { socket, closed } of this.sessions) {
      if (!closed) socket.end(data);
    }
    await this.waitClosed();
    await tick();
    await tick();
  }

  async close() {
    if (!this.#server) return;
    const closed = new Promise((resolve) => {
      this.#server.close(resolve);
    });
    for (const session of this.sessions) session.finish();
    await closed;
    this.#server = null;
  }
}

const startServer = (options) => new SMTPServer(options).listen();

module.exports = { startServer, splitBySize, SILENCE, DROP, cert };
