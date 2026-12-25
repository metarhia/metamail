'use strict';

const metatests = require('metatests');
const metamail = require('..');

metatests.test('Public interface', async (test) => {
  const { smtp, SMTPTransport, SMTPConnection, SMTPError } = metamail;
  const transport = smtp({ host: 'smtp.domain', port: 465 });
  test.strictSame(transport instanceof SMTPTransport, true);
  test.strictSame(transport.connection instanceof SMTPConnection, true);
  test.strictSame(new SMTPError('550', 'No') instanceof Error, true);
  test.end();
});

metatests.test('Host is required', async (test) => {
  test.throws(() => metamail.smtp(), new Error('SMTP host is required'));
  test.end();
});

metatests.test('Invalid mail is rejected before connecting', async (test) => {
  const transport = metamail.smtp({ host: 'smtp.domain' });
  await test.rejects(transport.send({ from: 'marcus@metarhia.com' }));
  test.strictSame(transport.connection.active, false);
  test.end();
});
