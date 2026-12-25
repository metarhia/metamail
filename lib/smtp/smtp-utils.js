'use strict';

const os = require('os');
const { isIPv4 } = require('net');
const { SMTP_CODES } = require('./smtp-codes.js');

const RESPONSE_LINE = /^([2-5]\d{2})(?:([ -])(.*))?$/;
const MAX_RESPONSE_SIZE = 64 * 1024;
const DEFAULT_TIMEOUT = 5 * 60 * 1000;
const LF = 0x0a;

class SMTPError extends Error {
  constructor(code, message, command = '') {
    super(`${command ? `${command} failed: ` : ''}${code}: ${message}`);
    this.name = 'SMTPError';
    this.code = code;
    this.command = command;
    this.isTerminating = code === SMTP_CODES.serviceNotAvailable;
  }
}

// Incremental parser: replies can be split into chunks at any position
class SMTPResponseParser {
  #rest = Buffer.alloc(0);
  #size = 0;
  #lines = [];

  get isEmpty() {
    return this.#rest.length === 0 && this.#lines.length === 0;
  }

  push(chunk) {
    const responses = [];
    let buffer = Buffer.concat([this.#rest, chunk]);
    let end = buffer.indexOf(LF);
    while (end >= 0) {
      this.#size += end + 1;
      const response = this.#parseLine(buffer.toString('utf-8', 0, end));
      if (response) responses.push(response);
      buffer = buffer.subarray(end + 1);
      end = buffer.indexOf(LF);
    }
    this.#rest = buffer;
    if (this.#size + buffer.length > MAX_RESPONSE_SIZE) {
      throw new Error('SMTP response is too long');
    }
    return responses;
  }

  #parseLine(source) {
    const line = source.endsWith('\r') ? source.slice(0, -1) : source;
    const match = RESPONSE_LINE.exec(line);
    if (!match) throw new Error('SMTP response is not valid');
    const [, code, separator, text = ''] = match;
    this.#lines.push(text);
    if (separator === '-') return null;
    const response = { code, data: this.#lines };
    this.#lines = [];
    this.#size = 0;
    return response;
  }
}

const processSMTPExtensions = (lines) => {
  const extensions = {};
  for (const line of lines) {
    // some old servers use "AUTH=" instead of "AUTH "
    const [keyword, ...params] = line.trim().split(/[\s=]+/);
    const name = keyword.toUpperCase();
    if (!name) continue;
    if (name === 'SIZE') {
      extensions.SIZE = parseInt(params[0], 10) || 0;
    } else if (name === 'AUTH') {
      const methods = params.map((method) => method.toUpperCase());
      const { AUTH: previous = [] } = extensions;
      extensions.AUTH = [...new Set([...previous, ...methods])];
    } else {
      extensions[name] = true;
    }
  }
  return extensions;
};

const getDefaultHostname = () => {
  const hostname = os.hostname();
  if (isIPv4(hostname)) return `[${hostname}]`;
  const isFQDN = /^[\w-]+(\.[\w-]+)+$/.test(hostname);
  return isFQDN ? hostname : '[127.0.0.1]';
};

module.exports = {
  SMTPError,
  SMTPResponseParser,
  DEFAULT_TIMEOUT,
  processSMTPExtensions,
  defaultHostname: getDefaultHostname(),
};
