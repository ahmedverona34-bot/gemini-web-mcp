import { BridgeError, type QueueSnapshot } from "./types.js";

interface QueueItem<T> {
  id: string;
  signal?: AbortSignal;
  run: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
  cleanupAbort?: () => void;
}

/**
 * Strict FIFO job queue ensuring only one Gemini Web interaction runs at a time.
 * Supports aborting queued jobs before they start via AbortSignal.
 */
export class FifoQueue {
  private readonly items: Array<QueueItem<unknown>> = [];
  private activeJobId: string | null = null;
  private counter = 0;

  public snapshot(): QueueSnapshot {
    return {
      pending: this.items.length,
      running: this.activeJobId !== null,
      activeJobId: this.activeJobId,
    };
  }

  public enqueue<T>(
    run: () => Promise<T>,
    options?: { id?: string; signal?: AbortSignal },
  ): Promise<T> {
    if (options?.signal?.aborted) {
      return Promise.reject(
        new BridgeError("CANCELLED", "Request was cancelled before entering the queue."),
      );
    }

    const id = options?.id ?? `job_${++this.counter}`;

    return new Promise<T>((resolve, reject) => {
      const item: QueueItem<unknown> = {
        id,
        signal: options?.signal,
        run: run as () => Promise<unknown>,
        resolve: resolve as (value: unknown) => void,
        reject,
      };

      if (options?.signal) {
        const onAbort = () => {
          const idx = this.items.indexOf(item);
          if (idx !== -1) {
            this.items.splice(idx, 1);
            item.cleanupAbort?.();
            reject(
              new BridgeError("CANCELLED", `Queued job ${id} was cancelled before execution.`),
            );
          }
        };
        options.signal.addEventListener("abort", onAbort, { once: true });
        item.cleanupAbort = () => options.signal?.removeEventListener("abort", onAbort);
      }

      this.items.push(item);
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    if (this.activeJobId !== null) {
      return;
    }

    const next = this.items.shift();
    if (!next) {
      return;
    }

    next.cleanupAbort?.();

    if (next.signal?.aborted) {
      next.reject(new BridgeError("CANCELLED", `Job ${next.id} was cancelled.`));
      void this.drain();
      return;
    }

    this.activeJobId = next.id;
    try {
      const result = await next.run();
      next.resolve(result);
    } catch (error) {
      next.reject(error);
    } finally {
      this.activeJobId = null;
      void this.drain();
    }
  }
}
