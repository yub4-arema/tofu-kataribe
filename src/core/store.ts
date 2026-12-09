export class SessionQueue {
  #tails = new Map<string, Promise<void>>();
  enqueue<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#tails.get(sessionId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(task);
    this.#tails.set(
      sessionId,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run.finally(() => {
      if (this.#tails.get(sessionId) === run) this.#tails.delete(sessionId);
    });
  }
}
