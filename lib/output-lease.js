const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");

const SQLITE_BUSY = 5;
const blocked = new Map();

module.exports = async function acquireOutputLease(output, signal) {
  if (typeof output !== "string" || !path.isAbsolute(output))
    throw new TypeError("An exclusive task output must be an absolute path.");
  const directory = await fs.realpath(path.dirname(output));
  const resolved = path.join(directory, path.basename(output));
  const identity = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  const name = createHash("sha256").update(identity).digest("hex");
  const storage = path.join(lumine.getConfigDirPath(), "storage", "task-output-locks");
  const databasePath = path.join(storage, name + ".db");
  await fs.mkdir(storage, { recursive: true });
  signal.throwIfAborted();

  // The write transaction coordinates renderers and the OS releases it on
  // process exit. Each output gets its own empty database.
  // eslint-disable-next-line n/no-unsupported-features/node-builtins
  const { DatabaseSync } = require("node:sqlite");
  const database = new DatabaseSync(databasePath);
  try {
    while (true) {
      if (blocked.has(databasePath)) {
        throw new Error(`The previous task may still be writing to ${output}.`, {
          cause: blocked.get(databasePath).error,
        });
      }
      try {
        database.exec("BEGIN IMMEDIATE");
        break;
      } catch (error) {
        if (error.errcode !== SQLITE_BUSY) throw error;
        await delay(100, undefined, { signal });
      }
    }
  } catch (error) {
    database.close();
    throw error;
  }
  return {
    release(error) {
      if (error) blocked.set(databasePath, { database, error });
      else database.close();
    },
  };
};
