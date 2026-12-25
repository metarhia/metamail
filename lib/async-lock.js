'use strict';

class Lock {
  #active = false;
  #queue = [];

  async enter() {
    if (this.#active) {
      // ownership is passed by `leave`, so nobody can overtake the queue
      await new Promise((resolve) => {
        this.#queue.push(resolve);
      });
    }
    this.#active = true;
  }

  leave() {
    const next = this.#queue.shift();
    if (next) next();
    else this.#active = false;
  }

  async run(runner) {
    await this.enter();
    try {
      return await runner();
    } finally {
      this.leave();
    }
  }
}

module.exports = { Lock };
