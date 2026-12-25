'use strict';

const { domainToASCII } = require('url');
const { isIPv4, isIPv6 } = require('net');
const { quote, needsEncoding, encodeWords } = require('./encoding.js');

const MAX_ADDRESS = 254;
const NON_ASCII = /[^\0-\x7f]/;
const CONTROL = /[^\x20-\x7e\x80-\uffff]/;
const TOKEN = /"((?:[^"\\]|\\.)*)"|<([^<>]*)>|(,)|[^",<>]+/uy;
const LOCAL = /^(?:[\w!#$%&'*+\-/=?^`{|}~.]+|"[!#-;=?-[\]-~]+")$/;
const LABEL = '[a-z\\d_](?:[a-z\\d_-]*[a-z\\d_])?';
const DOMAIN = new RegExp(`^${LABEL}(?:\\.${LABEL})*$`, 'i');
const ATOMS = /^[\w!#$%&'*+\-/=?^`{|}~]+(?: [\w!#$%&'*+\-/=?^`{|}~]+)*$/;

const fail = (reason, value) => {
  throw new Error(`${reason}: ${JSON.stringify(value)}`);
};

const isAddressLiteral = (domain) => {
  if (!domain.startsWith('[') || !domain.endsWith(']')) return false;
  const ip = domain.slice(1, -1);
  if (/^IPv6:/i.test(ip)) return isIPv6(ip.slice(5)) && !ip.includes('%');
  return isIPv4(ip);
};

const normalizeDomain = (domain) => {
  if (isAddressLiteral(domain)) return domain;
  if (!NON_ASCII.test(domain)) return DOMAIN.test(domain) ? domain : '';
  if (!/^[\w.\-\u0080-\uffff]+$/.test(domain)) return '';
  const ascii = domainToASCII(domain);
  return DOMAIN.test(ascii) ? ascii : '';
};

const normalizeAddress = (address) => {
  if (typeof address !== 'string' || !address) {
    throw new Error('Email address is missing');
  }
  if (CONTROL.test(address) || /[\s<>]/.test(address)) {
    fail('Email address contains forbidden characters', address);
  }
  const at = address.lastIndexOf('@');
  if (at < 1) fail('Invalid email address', address);
  const local = address.slice(0, at);
  if (NON_ASCII.test(local)) {
    fail('Non-ASCII local part is not supported (SMTPUTF8)', address);
  }
  const domain = normalizeDomain(address.slice(at + 1));
  const result = `${local}@${domain}`;
  if (!LOCAL.test(local) || !domain || result.length > MAX_ADDRESS) {
    fail('Invalid email address', address);
  }
  return result;
};

const normalizeName = (name) => {
  if (name === undefined || name === null) return '';
  if (typeof name !== 'string') throw new Error('Name must be a string');
  if (CONTROL.test(name)) fail('Name contains control characters', name);
  return name.trim();
};

const createAddress = ({ name, address }) => ({
  name: normalizeName(name),
  address: normalizeAddress(address),
});

const parseList = (input) => {
  if (CONTROL.test(input)) {
    fail('Address contains control characters', input);
  }
  const result = [];
  let raw = '';
  let name = '';
  let address;
  const flush = () => {
    if (address !== undefined) result.push(createAddress({ name, address }));
    else if (raw.trim()) result.push(createAddress({ address: raw.trim() }));
    raw = '';
    name = '';
    address = undefined;
  };
  TOKEN.lastIndex = 0;
  let position = 0;
  while (position < input.length) {
    const match = TOKEN.exec(input);
    if (!match) fail('Invalid address list', input);
    position = TOKEN.lastIndex;
    const [token, quoted, angle, comma] = match;
    if (comma) {
      flush();
      continue;
    }
    if (address !== undefined && token.trim()) {
      fail('Unexpected text after address', input);
    }
    if (angle !== undefined) address = angle.trim();
    raw += token;
    if (quoted !== undefined) name += quoted.replace(/\\(.)/gu, '$1');
    else if (angle === undefined) name += token;
  }
  flush();
  return result;
};

const parseAddresses = (input) => {
  if (input === undefined || input === null) return [];
  if (typeof input === 'string') return parseList(input);
  if (Array.isArray(input)) return input.flatMap(parseAddresses);
  if (typeof input === 'object') return [createAddress(input)];
  throw new Error('Address must be a string, an object or an array');
};

const formatName = (name) => {
  if (needsEncoding(name)) return encodeWords(name);
  if (ATOMS.test(name)) return name;
  return quote(name);
};

const formatAddress = (source) => {
  const { name, address } = createAddress(source);
  return name ? `${formatName(name)} <${address}>` : address;
};

module.exports = { parseAddresses, formatAddress };
