// Semaphore-based concurrency pool.
//
// Limits how many sub-agents run simultaneously. Tasks queue up when
// all slots are full and start as soon as a slot opens.
//
// This is the same pattern Manus uses (dynamic concurrency fetched per-user
// via RPC), but simplified to a static limit resolved from config.
// The pool is independent of OpenClaw's DEFAULT_SUBAGENT_MAX_CHILDREN_PER_AGENT
// because embedded agent runs (runEmbeddedPiAgent) are in-process and don't
// count as gateway session spawns.

export class ConcurrencyPool {
  private active = 0;
  private waiting: Array<{ resolve: () => void }> = [];

  constructor(private readonly limit: number) {}

  // Submit a task to the pool. Blocks until a slot is available,
  // then runs the task and releases the slot when done.
  async submit<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  private async acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active++;
      return;
    }
    // All slots full — wait for one to open
    await new Promise<void>((resolve) => {
      this.waiting.push({ resolve });
    });
    this.active++;
  }

  private release(): void {
    this.active--;
    // Wake the next waiting task, if any
    const next = this.waiting.shift();
    if (next) next.resolve();
  }
}
