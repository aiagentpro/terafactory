// The one error a configuration that cannot be used raises; a station's own
// typed error (stations.ts) is one, so every caller that handles a bad config
// handles a bad station too.

export class ConfigLoadError extends Error {
  override readonly cause?: unknown;
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "ConfigLoadError";
    if (cause !== undefined) this.cause = cause;
  }
}
