'use strict';

const { SMTPTransport, smtp } = require('./lib/smtp/smtp-transport.js');
const { SMTPConnection } = require('./lib/smtp/smtp-connection.js');
const { SMTPError } = require('./lib/smtp/smtp-utils.js');

module.exports = { smtp, SMTPTransport, SMTPConnection, SMTPError };
