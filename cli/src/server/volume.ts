// The Team Server's data volume (design.md §11.10): everything a
// server keeps — the agents' and git host's sign-ins under home/, each
// project's checkout with its event log, runs, evidence and .env under
// repos/ — lives on one volume, so the container can be replaced with
// nothing lost. server.json records the volume's layout version; an image
// migrates an older volume forward and refuses a newer one (NFR-COMPAT-01).

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";

/** The volume layout this build writes. A breaking layout change adds 1 and a migration below. */
export const VOLUME_SCHEMA_VERSION = 1;

// Enough starts to see the last upgrades and rollbacks, without the file growing forever.
const STARTS_KEPT = 20;

export interface VolumeStart {
  readonly version: string;
  readonly at: string;
}

export interface VolumeRecord {
  readonly schema_version: number;
  readonly created_at: string;
  /** The images that started on this volume, newest last. */
  readonly starts: readonly VolumeStart[];
}

/** A forward migration of the volume from `from` to `from + 1`; it may move files under the volume. */
export interface VolumeMigration {
  readonly from: number;
  readonly migrate: (dataDir: string) => void;
}

/** The migrations this build knows, in order. Empty until the layout first changes. */
export const VOLUME_MIGRATIONS: readonly VolumeMigration[] = [];

export class ServerVolumeError extends Error {
  constructor(readonly failure_mode: "server.volume_newer" | "server.volume_unreadable" | "server.volume_migration_missing", message: string) {
    super(message);
    this.name = "ServerVolumeError";
  }
}

export interface VolumePaths {
  readonly data: string;
  readonly home: string;
  readonly repos: string;
  readonly record: string;
}

export function volumePaths(dataDir: string): VolumePaths {
  return { data: dataDir, home: join(dataDir, "home"), repos: join(dataDir, "repos"), record: join(dataDir, "server.json") };
}

export function readVolume(dataDir: string): VolumeRecord | null {
  const path = volumePaths(dataDir).record;
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<VolumeRecord>;
    if (typeof parsed.schema_version !== "number" || typeof parsed.created_at !== "string") throw new SyntaxError("missing schema_version or created_at");
    return { schema_version: parsed.schema_version, created_at: parsed.created_at, starts: Array.isArray(parsed.starts) ? parsed.starts : [] };
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    throw new ServerVolumeError("server.volume_unreadable", `${path} is not a Team Server volume record (${err.message}); restore it from the volume's backup`);
  }
}

/**
 * Makes the volume ready for this image: lays out a new one, migrates an
 * older one forward step by step, and refuses one written by a newer image
 * (a rollback past a migration needs the backup taken before the upgrade).
 * Records this start.
 */
export function prepareVolume(dataDir: string, imageVersion: string, now: Date, migrations: readonly VolumeMigration[] = VOLUME_MIGRATIONS, current: number = VOLUME_SCHEMA_VERSION): VolumeRecord {
  const paths = volumePaths(dataDir);
  mkdirSync(paths.home, { recursive: true });
  mkdirSync(paths.repos, { recursive: true });
  const existing = readVolume(dataDir);
  let schema = existing?.schema_version ?? current;
  if (schema > current) {
    throw new ServerVolumeError("server.volume_newer", `this volume was written by a newer Team Server (layout ${schema}, this image reads ${current}); start the newer image again, or restore the backup taken before the upgrade`);
  }
  while (schema < current) {
    const step = migrations.find((m) => m.from === schema);
    if (!step) throw new ServerVolumeError("server.volume_migration_missing", `no migration from volume layout ${schema} to ${schema + 1} in this image`);
    step.migrate(dataDir);
    schema += 1;
  }
  const record: VolumeRecord = {
    schema_version: schema,
    created_at: existing?.created_at ?? now.toISOString(),
    starts: [...(existing?.starts ?? []), { version: imageVersion, at: now.toISOString() }].slice(-STARTS_KEPT),
  };
  atomicWriteFileSync(paths.record, `${JSON.stringify(record, null, 2)}\n`);
  return record;
}
