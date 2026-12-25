'use strict';

const { SMTP_CODES } = require('./smtp-codes.js');
const { processSMTPExtensions } = require('./smtp-utils.js');

const base64Encode = (text) => Buffer.from(text, 'utf-8').toString('base64');

const greet = () => ({
  type: 'GREET',
  successCodes: [SMTP_CODES.serviceReady],
});

const ehlo = (name) => ({
  type: 'EHLO',
  text: `EHLO ${name}`,
  successCodes: [SMTP_CODES.completed],
  process: (payload) => processSMTPExtensions(payload.slice(1)),
});

const helo = (name) => ({
  type: 'HELO',
  text: `HELO ${name}`,
  successCodes: [SMTP_CODES.completed],
});

const starttls = () => ({
  type: 'STARTTLS',
  text: 'STARTTLS',
  successCodes: [SMTP_CODES.serviceReady],
});

const authPlain = (user, password) => ({
  type: 'AUTH',
  text: `AUTH PLAIN ${base64Encode(`\u0000${user}\u0000${password}`)}`,
  successCodes: [SMTP_CODES.authSuccessful],
});

const authLogin = () => ({
  type: 'AUTH',
  text: 'AUTH LOGIN',
  successCodes: [SMTP_CODES.authContinue],
});

const authLoginUser = (user) => ({
  type: 'AUTH',
  text: base64Encode(user),
  successCodes: [SMTP_CODES.authContinue],
});

const authLoginPassword = (password) => ({
  type: 'AUTH',
  text: base64Encode(password),
  successCodes: [SMTP_CODES.authSuccessful],
});

const authXoauth2 = (user, accessToken) => {
  const fields = [`user=${user}`, `auth=Bearer ${accessToken}`, '', ''];
  const credentials = fields.join('\u0001');
  return {
    type: 'AUTH',
    text: `AUTH XOAUTH2 ${base64Encode(credentials)}`,
    successCodes: [SMTP_CODES.authSuccessful],
  };
};

// Empty response to get the final status after a refused token
const authXoauth2Abort = () => ({
  type: 'AUTH',
  text: '',
  successCodes: [SMTP_CODES.authSuccessful],
});

const mailFrom = (address, size) => ({
  type: 'MAIL FROM',
  text: `MAIL FROM:<${address}>${size === undefined ? '' : ` SIZE=${size}`}`,
  successCodes: [SMTP_CODES.completed],
});

const rcptTo = (address) => ({
  type: 'RCPT TO',
  text: `RCPT TO:<${address}>`,
  successCodes: [
    SMTP_CODES.completed,
    SMTP_CODES.userNotLocal,
    SMTP_CODES.cannotVerifyUser,
  ],
});

const data = () => ({
  type: 'DATA',
  text: 'DATA',
  successCodes: [SMTP_CODES.waitingForInput],
});

const stream = () => ({
  type: 'DATA',
  successCodes: [SMTP_CODES.completed],
});

const rset = () => ({
  type: 'RSET',
  text: 'RSET',
  successCodes: [SMTP_CODES.completed],
});

const quit = () => ({
  type: 'QUIT',
  text: 'QUIT',
  successCodes: [SMTP_CODES.serviceClosing],
});

module.exports = {
  greet,
  ehlo,
  helo,
  starttls,
  authPlain,
  authLogin,
  authLoginUser,
  authLoginPassword,
  authXoauth2,
  authXoauth2Abort,
  mailFrom,
  rcptTo,
  data,
  stream,
  rset,
  quit,
};
