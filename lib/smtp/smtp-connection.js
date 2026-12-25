'use strict';

const net = require('net');
const tls = require('tls');
const { EventEmitter } = require('events');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { SMTPDataStream } = require('./smtp-data-stream.js');
const { smtpLogin } = require('./smtp-auth.js');
const utils = require('./smtp-utils.js');
const commands = require('./smtp-commands.js');
const { Lock } = require('../async-lock.js');

const { SMTPError, SMTPResponseParser, DEFAULT_TIMEOUT, defaultHostname } =
  utils;

const SMTP_DEFAULT_PORT = 25;
const SMTP_SECURE_PORT = 465;
const CONNECT_TIMEOUT = 30 * 1000;
// Large messages should not block the event loop
const CHUNK_SIZE = 64 * 1024;

const { greet, ehlo, helo, starttls, data, stream, quit } = commands;

const splitBuffer = function* (buffer) {
  for (let i = 0; i < buffer.length; i += CHUNK_SIZE) {
    yield buffer.subarray(i, i + CHUNK_SIZE);
  }
};

// Reading starts at once to handle errors of the source at any moment
const encodeData = (source) => {
  const readable = Buffer.isBuffer(source)
    ? Readable.from(splitBuffer(source))
    : source;
  if (!readable.readable) {
    throw new Error('Stream was already read or destroyed');
  }
  const encoder = new SMTPDataStream();
  // error is passed to the reader of the encoder
  encoder.on('error', () => {});
  pipeline(readable, encoder).catch(() => {});
  return encoder;
};

class SMTPConnection extends EventEmitter {
  #options;
  #socket = null;
  #parser = null;
  #pending = null;
  #error = null;
  #active = false;
  #extensions = {};

  #sequenceLock = new Lock();
  #commandLock = new Lock();

  constructor(options) {
    super();
    const { port, secure = port === SMTP_SECURE_PORT } = options;
    this.#options = {
      ...options,
      secure,
      port: port || (secure ? SMTP_SECURE_PORT : SMTP_DEFAULT_PORT),
      name: options.name || defaultHostname,
      connectTimeout: options.connectTimeout ?? CONNECT_TIMEOUT,
      timeout: options.timeout ?? DEFAULT_TIMEOUT,
    };
  }

  get active() {
    return this.#active;
  }

  get encrypted() {
    return Boolean(this.#socket?.encrypted);
  }

  get extensions() {
    return this.#extensions;
  }

  get supportedAuthMethods() {
    return this.#extensions.AUTH || [];
  }

  async connect() {
    await this.transaction(() => {});
  }

  // Exclusive sequence of commands, connects first if necessary
  async transaction(runner) {
    return this.sendSequence(async () => {
      if (!this.#active) await this.#establish();
      return runner();
    });
  }

  async #establish() {
    try {
      this.#open();
      await this.send(greet());
      await this.#handshake();
      await this.#authenticate();
      if (this.#error) throw this.#error;
    } catch (err) {
      this.destroy(err);
      throw err;
    }
    this.#socket.setTimeout(this.#options.timeout);
    this.#active = true;
    this.emit('active');
  }

  async #handshake() {
    const { name, requireTLS } = this.#options;
    await this.#hello(name);
    if (this.#extensions.STARTTLS && !this.encrypted) {
      const upgraded = await this.#startTLS();
      if (upgraded) await this.#hello(name);
    }
    if (requireTLS && !this.encrypted) {
      throw new Error('SMTP server does not support secure connection');
    }
  }

  async #hello(name) {
    this.#extensions = {};
    try {
      this.#extensions = await this.send(ehlo(name));
    } catch (err) {
      const unsupported = err instanceof SMTPError && err.code.startsWith('5');
      if (!unsupported) throw err;
      await this.send(helo(name));
    }
  }

  async #startTLS() {
    try {
      await this.send(starttls());
    } catch (err) {
      if (!(err instanceof SMTPError) || err.isTerminating) throw err;
      return false;
    }
    // anything received before TLS negotiation could be injected
    if (this.#error) throw this.#error;
    if (!this.#parser.isEmpty) {
      throw new Error('Unexpected data received before TLS negotiation');
    }
    // handlers of the plain socket ignore events after it is replaced
    this.#attach(tls.connect(this.#tlsOptions({ socket: this.#socket })));
    return true;
  }

  async #authenticate() {
    const { auth, allowInsecureAuth } = this.#options;
    if (!auth) return;
    if (!this.encrypted && !allowInsecureAuth) {
      throw new Error('Refused to send credentials over insecure connection');
    }
    await smtpLogin(this, auth);
  }

  async send({ type, text, successCodes, process }) {
    if (/[\r\n]/.test(text)) {
      throw new Error(`Line breaks are not allowed in ${type} command`);
    }
    await this.#commandLock.enter();
    try {
      if (!this.#socket) {
        throw this.#error || new Error('SMTP connection is not established');
      }
      const response = await new Promise((resolve, reject) => {
        this.#pending = { resolve, reject };
        if (text !== undefined) this.#socket.write(`${text}\r\n`);
      });
      const { code, data: lines } = response;
      if (!successCodes.includes(code)) {
        const error = new SMTPError(code, lines.join('\n'), type);
        if (error.isTerminating) this.destroy(error);
        throw error;
      }
      return process ? process(lines) : lines;
    } finally {
      this.#commandLock.leave();
    }
  }

  async sendSequence(runner) {
    return this.#sequenceLock.run(runner);
  }

  // Should be called inside of `sendSequence` or `transaction`
  async sendData(source) {
    const encoder = encodeData(source);
    try {
      await this.send(data());
    } catch (err) {
      encoder.destroy();
      throw err;
    }
    const interrupted = new Error('Message transfer interrupted');
    let written = false;
    const reply = this.send(stream()).finally(() => {
      if (written) return;
      // server will treat the rest of the message as commands
      this.destroy(interrupted);
      encoder.destroy();
    });
    const transfer = this.#write(encoder).then(
      () => {
        written = true;
      },
      // incomplete message should not be terminated and delivered
      (err) => this.destroy(err),
    );
    const [result] = await Promise.allSettled([reply, transfer]);
    if (result.status === 'rejected') throw result.reason;
    if (!written) throw interrupted;
    return result.value;
  }

  async #write(encoder) {
    const socket = this.#socket;
    for await (const chunk of encoder) {
      await new Promise((resolve, reject) => {
        const flushed = (err) => (err ? reject(err) : resolve());
        if (socket.write(chunk, flushed)) resolve();
      });
    }
  }

  async close() {
    await this.sendSequence(async () => {
      if (!this.#active) return;
      try {
        await this.send(quit());
      } catch {
        // connection is closed regardless of the reply
      }
      this.destroy();
    });
  }

  destroy(error = new Error('SMTP connection closed')) {
    const socket = this.#socket;
    if (!socket) return;
    const pending = this.#pending;
    const active = this.#active;
    this.#error = error;
    this.#socket = null;
    this.#pending = null;
    this.#active = false;
    socket.destroy();
    if (pending) pending.reject(error);
    if (active) this.emit('reset');
  }

  #open() {
    const { host, port, secure } = this.#options;
    this.#error = null;
    const socket = secure
      ? tls.connect(this.#tlsOptions({ port }))
      : net.connect({ host, port });
    this.#attach(socket);
  }

  #tlsOptions(options) {
    const { host, tls: tlsOptions } = this.#options;
    // SNI is not allowed for ip addresses
    const servername = net.isIP(host) ? undefined : host;
    return { host, servername, ...tlsOptions, ...options };
  }

  #attach(socket) {
    this.#socket = socket;
    this.#parser = new SMTPResponseParser();
    const fail = (err) => {
      if (this.#socket === socket) this.destroy(err);
    };
    socket.on('data', (chunk) => {
      if (this.#socket === socket) this.#receive(chunk);
    });
    socket.on('error', fail);
    socket.on('close', () => fail());
    socket.on('timeout', () => {
      if (this.#pending) fail(new Error('SMTP connection timed out'));
    });
    socket.setTimeout(this.#options.connectTimeout);
    socket.setKeepAlive(true);
    socket.setNoDelay(true);
  }

  #receive(chunk) {
    try {
      for (const response of this.#parser.push(chunk)) {
        const pending = this.#pending;
        this.#pending = null;
        if (!pending) {
          throw new SMTPError(response.code, response.data.join('\n'));
        }
        pending.resolve(response);
      }
    } catch (err) {
      this.destroy(err);
    }
  }
}

module.exports = { SMTPConnection };
