# Changelog

## [Unreleased][unreleased]

- Implement smtp connection and handshake
- Organize response codes and errors
- Fallback to HELO if EHLO not supported
- Support secure connections and connection upgrade
- Add plain and login auth methods
- Add data sending
- Add error handling and connection close processing
- Add `run` command to ensure uninterrupted sequence of commands
- Implement mail sending: envelope, partial rejection, size limit, reconnect
- Implement message builder: multipart, encodings, attachments, embedded images
- Add XOAUTH2 auth method
- Add options: `secure`, `requireTLS`, `allowInsecureAuth`, `tls`, `name`,
  `connectTimeout`, `timeout`
- Refuse to send credentials over insecure connection by default
- Fix dot-stuffing, which allowed to inject SMTP commands with a message text
- Fix parsing of fragmented and multiline responses
- Fix crash on socket errors and socket leak after failed connection
- Fix lock order
- Support node.js 22, 24 and 26, drop 14, 16 and 18
- Update dev dependencies, migrate to eslint flat config

## [0.0.0][] - 2022-05-07

- Library structure

[unreleased]: https://github.com/metarhia/metamail/compare/v0.0.0...HEAD
[0.0.0]: https://github.com/metarhia/metamail/releases/tag/v0.0.0
