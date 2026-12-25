'use strict';

const { SMTP_CODES } = require('./smtp-codes.js');
const commands = require('./smtp-commands.js');

const plain = async (connection, { user, password }) => {
  await connection.send(commands.authPlain(user, password));
};

const login = async (connection, { user, password }) => {
  await connection.send(commands.authLogin());
  await connection.send(commands.authLoginUser(user));
  await connection.send(commands.authLoginPassword(password));
};

const xoauth2 = async (connection, { user, accessToken }) => {
  try {
    await connection.send(commands.authXoauth2(user, accessToken));
  } catch (err) {
    if (err.code !== SMTP_CODES.authContinue) throw err;
    await connection.send(commands.authXoauth2Abort());
  }
};

const PASSWORD_METHODS = { PLAIN: plain, LOGIN: login };
const TOKEN_METHODS = { XOAUTH2: xoauth2 };

const smtpLogin = async (connection, auth) => {
  const methods = auth.accessToken ? TOKEN_METHODS : PASSWORD_METHODS;
  const supported = connection.supportedAuthMethods;
  const name = Object.keys(methods).find((name) => supported.includes(name));
  if (!name) {
    const offered = supported.join(', ') || 'none';
    throw new Error(`No supported auth methods, server offers: ${offered}`);
  }
  await methods[name](connection, auth);
};

module.exports = { smtpLogin };
