// One request at a time per model, so requests share one warm session (as since 4.2), with a cap on how many may be
// in flight (0.9.2 review): each holds its body and fetched images in memory. A request RESERVES its place before any
// work (conversion fetches images, up to 20 MB), so the cap bounds that work too; beyond it the answer is 429.

export const MAX_QUEUED_PER_MODEL = 8;

/** A reserved place in a model's queue: run once, or release (a no-op once run). */
export interface QueueTicket {
  run<T>(fn: () => Promise<T>): Promise<T>;
  release(): void;
}

export class ModelQueue {
  private readonly tails = new Map<string, Promise<unknown>>();
  private readonly counts = new Map<string, number>();

  /** True when MAX_QUEUED_PER_MODEL requests (reserved, waiting or running) already hold places for the model. */
  isFull(model: string): boolean {
    return (this.counts.get(model) ?? 0) >= MAX_QUEUED_PER_MODEL;
  }

  /** Take a place for the model now (counted at once), or null when the model is full. */
  reserve(model: string): QueueTicket | null {
    if (this.isFull(model)) return null;
    this.counts.set(model, (this.counts.get(model) ?? 0) + 1);
    let state: 'held' | 'running' | 'done' = 'held';
    const leave = () => {
      const left = (this.counts.get(model) ?? 1) - 1;
      if (left > 0) this.counts.set(model, left);
      else {
        // No place held: no ticket is running, so the stored tail has settled. Drop both (model names are client text).
        this.counts.delete(model);
        this.tails.delete(model);
      }
    };
    return {
      run: <T>(fn: () => Promise<T>): Promise<T> => {
        if (state !== 'held') return Promise.reject(new Error('queue ticket already used'));
        state = 'running';
        const prev = this.tails.get(model) ?? Promise.resolve();
        const next = prev.catch(() => undefined).then(fn);
        const settled = next.then(() => undefined, () => undefined);
        this.tails.set(model, settled);
        void settled.then(() => {
          state = 'done';
          leave();
        });
        return next;
      },
      release: () => {
        if (state !== 'held') return;
        state = 'done';
        leave();
      },
    };
  }
}
