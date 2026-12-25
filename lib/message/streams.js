'use strict';

const claimed = new WeakSet();

const isStream = (content) =>
  typeof content?.pipe === 'function' && typeof content.destroy === 'function';

const destroyStreams = (streams) => {
  for (const stream of streams) stream.destroy();
};

// Streams of a mail are owned by the library from the call of `send()`: errors
// are handled at any moment, all streams are destroyed if the mail is refused
const claimStreams = (attachments) => {
  const streams = [];
  if (!Array.isArray(attachments)) return streams;
  let reused = false;
  for (const attachment of attachments) {
    const content = attachment?.content;
    if (!isStream(content)) continue;
    if (claimed.has(content) || !content.readable) reused = true;
    if (claimed.has(content)) continue;
    claimed.add(content);
    content.on('error', () => {});
    streams.push(content);
  }
  if (!reused) return streams;
  destroyStreams(streams);
  throw new Error('Attachment stream was already used or destroyed');
};

const readStream = async (stream, timeout) => {
  const abort = () => {
    stream.destroy(new Error('Attachment stream timed out'));
  };
  const timer = timeout ? setTimeout(abort, timeout) : null;
  const chunks = [];
  try {
    for await (const chunk of stream) {
      timer?.refresh();
      const isText = typeof chunk === 'string';
      const charset = stream.readableEncoding || 'utf8';
      chunks.push(isText ? Buffer.from(chunk, charset) : chunk);
    }
  } finally {
    clearTimeout(timer);
  }
  return Buffer.concat(chunks);
};

module.exports = { claimStreams, destroyStreams, isStream, readStream };
