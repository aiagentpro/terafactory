// AC2/AC4: the Team Server's data volume is laid out once, migrated
// forward by a newer image, refused by an older one, and records each start.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareVolume, readVolume, ServerVolumeError, VOLUME_SCHEMA_VERSION } from "../../cli/src/server/volume.ts";

const T0 = new Date("2026-10-05T10:00:00Z");
const T1 = new Date("2026-10-06T10:00:00Z");

function withDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "tera-volume-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("Team Server data volume", () => {
  it("lays out a new volume with home, repos and its record", () => withDir((dir) => {
    const record = prepareVolume(dir, "0.1.0", T0);
    assert.equal(record.schema_version, VOLUME_SCHEMA_VERSION);
    assert.ok(existsSync(join(dir, "home")) && existsSync(join(dir, "repos")));
    assert.deepEqual(readVolume(dir), { schema_version: VOLUME_SCHEMA_VERSION, created_at: T0.toISOString(), starts: [{ version: "0.1.0", at: T0.toISOString() }] });
  }));

  it("keeps the volume's creation and records every start, the latest last", () => withDir((dir) => {
    prepareVolume(dir, "0.1.0", T0);
    const again = prepareVolume(dir, "0.2.0", T1);
    assert.equal(again.created_at, T0.toISOString());
    assert.deepEqual(again.starts.map((s) => s.version), ["0.1.0", "0.2.0"]);
  }));

  it("keeps only the last twenty starts", () => withDir((dir) => {
    for (let i = 0; i < 25; i++) prepareVolume(dir, `0.0.${i}`, T0);
    const starts = readVolume(dir)!.starts;
    assert.equal(starts.length, 20);
    assert.equal(starts.at(-1)!.version, "0.0.24");
  }));

  it("migrates an older volume forward, one step at a time, in order", () => withDir((dir) => {
    writeFileSync(join(dir, "server.json"), JSON.stringify({ schema_version: 1, created_at: T0.toISOString(), starts: [] }));
    const ran: number[] = [];
    const migrations = [
      { from: 2, migrate: (d: string) => { ran.push(2); writeFileSync(join(d, "step2"), "x"); } },
      { from: 1, migrate: () => { ran.push(1); } },
    ];
    const record = prepareVolume(dir, "0.3.0", T1, migrations, 3);
    assert.deepEqual(ran, [1, 2]);
    assert.equal(record.schema_version, 3);
    assert.ok(existsSync(join(dir, "step2")));
  }));

  it("refuses a volume a newer image wrote, leaving it untouched", () => withDir((dir) => {
    const newer = JSON.stringify({ schema_version: VOLUME_SCHEMA_VERSION + 1, created_at: T0.toISOString(), starts: [] });
    writeFileSync(join(dir, "server.json"), newer);
    assert.throws(() => prepareVolume(dir, "0.1.0", T1), (e: unknown) => e instanceof ServerVolumeError && e.failure_mode === "server.volume_newer" && /restore the backup/.test(e.message));
    assert.equal(readFileSync(join(dir, "server.json"), "utf8"), newer);
  }));

  it("refuses a gap no migration covers", () => withDir((dir) => {
    writeFileSync(join(dir, "server.json"), JSON.stringify({ schema_version: 1, created_at: T0.toISOString(), starts: [] }));
    assert.throws(() => prepareVolume(dir, "0.3.0", T1, [], 2), (e: unknown) => e instanceof ServerVolumeError && e.failure_mode === "server.volume_migration_missing");
  }));

  it("names an unreadable record instead of starting over it", () => withDir((dir) => {
    writeFileSync(join(dir, "server.json"), "{ torn");
    assert.throws(() => prepareVolume(dir, "0.1.0", T0), (e: unknown) => e instanceof ServerVolumeError && e.failure_mode === "server.volume_unreadable");
  }));
});
