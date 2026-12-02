const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");

const SQLITE_BUSY = 5;
const PROFILE_RESOURCE = "";
const blocked = new Map();

async function physicalPath(filePath) {
  try {
    return await fs.realpath(filePath);
  } catch (error) {
    const parent = path.dirname(filePath);
    if (error.code !== "ENOENT" || parent === filePath) throw error;
    let target;
    try {
      target = await fs.readlink(filePath);
    } catch (linkError) {
      if (linkError.code !== "ENOENT" && linkError.code !== "EINVAL") throw linkError;
    }
    if (target) return physicalPath(path.resolve(parent, target));
    return path.join(await physicalPath(parent), path.basename(filePath));
  }
}

async function acquireDatabase(databasePath, mode, signal) {
  // Each resource has its own empty database. Read transactions let
  // independent tasks share a guard until a task needs it exclusively.
  // eslint-disable-next-line n/no-unsupported-features/node-builtins
  const { DatabaseSync } = require("node:sqlite");
  const database = new DatabaseSync(databasePath);
  try {
    while (true) {
      signal.throwIfAborted();
      const failed = blocked
        .get(databasePath)
        ?.find((entry) => entry.mode === "exclusive" || mode === "exclusive");
      if (failed)
        throw new Error(`The previous task may still be writing to ${failed.output}.`, {
          cause: failed.error,
        });
      try {
        if (mode === "shared") {
          database.exec("BEGIN");
          try {
            database.exec("SELECT name FROM sqlite_master");
          } catch (error) {
            database.exec("ROLLBACK");
            throw error;
          }
        } else {
          database.exec("BEGIN EXCLUSIVE");
        }
        return database;
      } catch (error) {
        if (error.errcode !== SQLITE_BUSY) throw error;
        await delay(100, undefined, { signal });
      }
    }
  } catch (error) {
    database.close();
    throw error;
  }
}

async function acquireOutputLocks(outputs, signal) {
  const resources = new Map();
  for (const descriptor of outputs) {
    const mode = descriptor?.mode ?? "exclusive";
    if (mode !== "shared" && mode !== "exclusive")
      throw new TypeError("An output lock must be shared or exclusive.");
    if (descriptor?.scope === "profile") {
      if (mode === "exclusive" || !resources.has(PROFILE_RESOURCE)) {
        resources.set(PROFILE_RESOURCE, { output: "the profile's task outputs", mode });
      }
      continue;
    }
    const output = typeof descriptor === "string" ? descriptor : descriptor?.path;
    if (typeof output !== "string" || !path.isAbsolute(output))
      throw new TypeError("An exclusive task output must be an absolute path.");
    const resolved = await physicalPath(path.resolve(output));
    const identity = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (mode === "exclusive" || !resources.has(identity)) resources.set(identity, { output, mode });
  }
  if (resources.size && !resources.has(PROFILE_RESOURCE)) {
    resources.set(PROFILE_RESOURCE, { output: "the profile's task outputs", mode: "shared" });
  }
  const storage = path.join(lumine.getConfigDirPath(), "storage", "task-output-locks");
  await fs.mkdir(storage, { recursive: true });

  const locks = [];
  function release(error) {
    for (const { database, databasePath, mode, output } of locks.reverse()) {
      if (error)
        blocked.set(databasePath, [
          ...(blocked.get(databasePath) ?? []),
          { database, error, mode, output },
        ]);
      else database.close();
    }
    locks.length = 0;
  }
  try {
    // Keep multi-resource requests in the same order, including requests
    // that reach one of the directories through a symlink.
    for (const identity of [...resources.keys()].sort()) {
      const { mode, output } = resources.get(identity);
      const name = createHash("sha256").update(identity).digest("hex");
      const databasePath = path.join(storage, name + ".db");
      const database = await acquireDatabase(databasePath, mode, signal);
      locks.push({ database, databasePath, mode, output });
    }
  } catch (error) {
    release();
    throw error;
  }
  return { release };
}

module.exports = { acquireOutputLocks, physicalPath };
