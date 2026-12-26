import type { Db } from "../db/client.ts";
import { logError } from "../errors.ts";
import { advanceDueOrders, nextStepAt } from "./lifecycle.ts";

const RETRY_AFTER = 60_000;
/** The longest wait setTimeout can hold. */
const LONGEST_WAIT = 2 ** 31 - 1;

/**
 * Moves orders along. It sleeps until the next step is due instead of checking all the time,
 * so with no active orders the database is left alone and Neon can sleep.
 */
export class Simulator {
  readonly #db: Db;
  #timer: NodeJS.Timeout | undefined;
  #running: Promise<void> | undefined;
  #again = false;
  #stopped = false;

  constructor(db: Db) {
    this.#db = db;
  }

  /** Call at start-up, and after placing an order because its first step may be the next one due. */
  wake(): void {
    if (this.#stopped) return;
    if (this.#running) {
      this.#again = true;
      return;
    }
    clearTimeout(this.#timer);
    this.#running = this.#run().finally(() => {
      this.#running = undefined;
      if (this.#again) {
        this.#again = false;
        this.wake();
      }
    });
  }

  async #run(): Promise<void> {
    let wait: number | undefined;
    try {
      await advanceDueOrders(this.#db);
      const next = await nextStepAt(this.#db);
      if (next) wait = Math.min(Math.max(next.getTime() - Date.now(), 0), LONGEST_WAIT);
    } catch (error) {
      // Nothing is lost: due steps are also applied when an order is read.
      logError(error);
      wait = RETRY_AFTER;
    }
    if (wait !== undefined && !this.#stopped) this.#timer = setTimeout(() => this.wake(), wait);
  }

  /** Waits for work in progress, so the database can be closed safely afterwards. */
  async stop(): Promise<void> {
    this.#stopped = true;
    clearTimeout(this.#timer);
    await this.#running;
  }
}
