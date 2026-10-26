import { inspect } from "node:util";

/**
 * A credential that cannot be printed by accident. The value is only reachable through `reveal()`, which is called at the
 * one place that needs it (an adapter building a request or checking a signature). Logging it, stringifying it, spreading it
 * into an object, serializing it to JSON or `util.inspect`ing it all give `[redacted]`, so a config object that contains
 * secrets is safe to put in a log line or an error by mistake.
 *
 * Server-only: nothing under `src/app` client components, `src/components` or `src/features` may import it (a test checks).
 */
export class Secret {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  reveal(): string {
    return this.#value;
  }

  toString(): string {
    return "[redacted]";
  }

  toJSON(): string {
    return "[redacted]";
  }

  [inspect.custom](): string {
    return "[redacted]";
  }
}
