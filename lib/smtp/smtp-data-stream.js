'use strict';

const { Transform } = require('stream');

const DOT = 0x2e;
const LF = 0x0a;
const CR = 0x0d;

const CRLF = Buffer.from('\r\n');
const EXTRA_LF = Buffer.from('\n');
const EXTRA_DOT = Buffer.from('.');

class SMTPDataStream extends Transform {
  // message starts at the beginning of a line
  #lastByte = LF;

  _transform(chunk, encoding, done) {
    if (chunk.length > 0) this.push(this.#prepareChunk(chunk));
    done();
  }

  #prepareChunk(chunk) {
    const chunks = [];
    let lastPos = 0;
    let prevByte = this.#lastByte;
    for (let i = 0; i < chunk.length; i++) {
      const currentByte = chunk[i];
      if (currentByte === LF) {
        // make sure that only <CR><LF> sequences are used for linebreaks
        if (prevByte !== CR) {
          chunks.push(chunk.subarray(lastPos, i), CRLF);
          lastPos = i + 1;
        }
      } else {
        if (prevByte === CR) {
          chunks.push(chunk.subarray(lastPos, i), EXTRA_LF);
          lastPos = i;
        }
        if (currentByte === DOT && (prevByte === LF || prevByte === CR)) {
          // escape dot on line start
          chunks.push(chunk.subarray(lastPos, i), EXTRA_DOT);
          lastPos = i;
        }
      }
      prevByte = currentByte;
    }
    this.#lastByte = prevByte;
    if (chunks.length === 0) return chunk;
    chunks.push(chunk.subarray(lastPos));
    return Buffer.concat(chunks);
  }

  _flush(done) {
    if (this.#lastByte === LF) this.push(Buffer.from('.\r\n'));
    else if (this.#lastByte === CR) this.push(Buffer.from('\n.\r\n'));
    else this.push(Buffer.from('\r\n.\r\n'));
    done();
  }
}

module.exports = { SMTPDataStream };
