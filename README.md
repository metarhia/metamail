# Metarhia mail subsystem

[![ci status](https://github.com/metarhia/metamail/workflows/Testing%20CI/badge.svg)](https://github.com/metarhia/metamail/actions?query=workflow%3A%22Testing+CI%22+branch%3Amaster)
[![snyk](https://snyk.io/test/github/metarhia/metamail/badge.svg)](https://snyk.io/test/github/metarhia/metamail)
[![npm version](https://badge.fury.io/js/metamail.svg)](https://badge.fury.io/js/metamail)
[![npm downloads/month](https://img.shields.io/npm/dm/metamail.svg)](https://www.npmjs.com/package/metamail)
[![npm downloads](https://img.shields.io/npm/dt/metamail.svg)](https://www.npmjs.com/package/metamail)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/metarhia/metamail/blob/master/LICENSE)

## Send mail

```js
const metamail = require('metamail');

const auth = { user: 'marcus', password: 'marcus' };
const smtp = metamail.smtp({ host: 'smtp.domain', port: 465, auth });

const result = await smtp.send({
  from: 'Marcus Aurelius <marcus@metarhia.com>',
  to: 'Renatus Cartesius <rene@metarhia.com>',
  subject: 'Hola!',
  text: 'Ciao mondo!',
  html: '<h1>Ciao mondo!</h1>',
  attachments: [{ filename: 'hello.txt', content: 'Ciao mondo!' }],
});

console.log(result);
// { messageId, envelope: { from, to }, accepted, rejected, response }

await smtp.close();
```

The connection is opened on the first `send()` and reused by the next ones, so
call `close()` when it is not needed anymore. If the connection was lost, the
next `send()` opens a new one.

If some recipients are refused, the message is still sent to the others: check
`rejected`, a list of `{ address, error }`. If all of them are refused, `send()`
rejects.

## Mail fields

- `from`, `sender`, `to`, `cc`, `bcc`, `replyTo`: `'Name <user@domain>'`,
  `{ name, address }`; lists also accept arrays and comma separated strings
- `subject`, `text`, `html`, `date`, `messageId`, `inReplyTo`, `references`
- `headers`: additional headers, `{ name: value }`
- `attachments`: array of `{ filename, content, contentType, cid, encoding }`,
  where `content` is a string, `Buffer` or `Readable`; use `cid` for images
  embedded in `html`
- `envelope`: `{ from, to }` to override SMTP sender and recipients

Files are not read by path: use `fs.createReadStream(path)` as `content`. A
stream can be sent only once: create a new one to send the mail again.

## Options

| Option              | Default               | Description                                                 |
| ------------------- | --------------------- | ----------------------------------------------------------- |
| `host`              |                       | Server host name, required                                  |
| `port`              | `465` or `25`         | Depends on `secure`                                         |
| `secure`            | `true` for port `465` | TLS from the start, otherwise STARTTLS                      |
| `requireTLS`        | `false`               | Fail if the connection can not be encrypted                 |
| `allowInsecureAuth` | `false`               | Allow to send credentials without encryption                |
| `auth`              |                       | `{ user, password }` or `{ user, accessToken }` for XOAUTH2 |
| `name`              | host name             | Client name for EHLO                                        |
| `tls`               |                       | Additional options for `tls.connect`                        |
| `connectTimeout`    | `30000`               | Inactivity while connecting, ms                             |
| `timeout`           | `300000`              | Inactivity while waiting for a reply or an attachment, ms   |

## License & Contributors

Copyright (c) 2022 [Metarhia contributors](https://github.com/metarhia/metamail/graphs/contributors).
Metamail is [MIT licensed](./LICENSE).\
Metamail is a part of [Metarhia](https://github.com/metarhia) technology stack.
