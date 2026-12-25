'use strict';

const { SMTPConnection } = require('./smtp-connection.js');
const { SMTPError, DEFAULT_TIMEOUT } = require('./smtp-utils.js');
const { mailFrom, rcptTo, rset } = require('./smtp-commands.js');
const { Lock } = require('../async-lock.js');
const { createMessage } = require('../message/message.js');

class SMTPTransport {
  #options;
  // Keeps the order of calls regardless of time needed to build a message
  #lock = new Lock();

  constructor(options = {}) {
    if (!options.host) throw new Error('SMTP host is required');
    this.#options = { ...options };
    this.connection = new SMTPConnection(this.#options);
  }

  async connect() {
    await this.connection.connect();
  }

  async close() {
    await this.#lock.run(() => this.connection.close());
  }

  async send(mail) {
    // attachment streams should be read at once, not after previous mails
    const { name, timeout } = this.#options;
    const message = createMessage(mail, {
      hostname: name,
      timeout: timeout ?? DEFAULT_TIMEOUT,
    });
    message.catch(() => {});
    return this.#lock.run(async () => {
      const { messageId, envelope, data } = await message;
      const result = await this.connection.transaction(async () => {
        try {
          return await this.#transfer(envelope, data);
        } catch (err) {
          await this.#rollback();
          throw err;
        }
      });
      return { messageId, envelope, ...result };
    });
  }

  async #transfer(envelope, data) {
    const { connection } = this;
    const { SIZE: limit } = connection.extensions;
    if (limit && data.length > limit) {
      throw new Error(`Message size ${data.length} exceeds limit ${limit}`);
    }
    const size = limit === undefined ? undefined : data.length;
    await connection.send(mailFrom(envelope.from, size));
    const accepted = [];
    const rejected = [];
    for (const address of envelope.to) {
      try {
        await connection.send(rcptTo(address));
        accepted.push(address);
      } catch (error) {
        if (!(error instanceof SMTPError) || error.isTerminating) throw error;
        rejected.push({ address, error });
      }
    }
    if (accepted.length === 0) {
      const error = new Error('All recipients were rejected');
      error.rejected = rejected;
      throw error;
    }
    const lines = await connection.sendData(data);
    return { accepted, rejected, response: lines.join('\n') };
  }

  async #rollback() {
    if (!this.connection.active) return;
    try {
      await this.connection.send(rset());
    } catch (err) {
      this.connection.destroy(err);
    }
  }
}

const smtp = (options) => new SMTPTransport(options);

module.exports = { SMTPTransport, smtp };
