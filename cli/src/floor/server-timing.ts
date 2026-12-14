// Server-Timing for the floor's slow reads: what a page's
// time was spent on, named per section, so a slow click is attributed rather
// than guessed. Names are tokens; durations are milliseconds.

export interface Timing {
  /** Runs `fn`, recording its duration under `name` (the same name twice adds up). */
  readonly time: <T>(name: string, fn: () => T) => T;
  readonly timeAsync: <T>(name: string, fn: () => Promise<T>) => Promise<T>;
  /** The Server-Timing header value for what was recorded, or "" when nothing was. */
  readonly header: () => string;
}

const TOKEN = /[^A-Za-z0-9_-]/g;

export function serverTiming(clock: () => number = () => performance.now()): Timing {
  const spent = new Map<string, number>();
  const add = (name: string, from: number): void => {
    const key = name.replace(TOKEN, "-");
    spent.set(key, (spent.get(key) ?? 0) + (clock() - from));
  };
  return {
    time: (name, fn) => {
      const from = clock();
      try {
        return fn();
      } finally {
        add(name, from);
      }
    },
    timeAsync: async (name, fn) => {
      const from = clock();
      try {
        return await fn();
      } finally {
        add(name, from);
      }
    },
    header: () => [...spent].map(([k, ms]) => `${k};dur=${ms.toFixed(1)}`).join(", "),
  };
}

/** A timing that records nothing, for callers that do not ask. */
export const noTiming: Timing = {
  time: (_n, fn) => fn(),
  timeAsync: (_n, fn) => fn(),
  header: () => "",
};
