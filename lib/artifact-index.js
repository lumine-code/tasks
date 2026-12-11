const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const { Disposable, watchFile } = require("lumine");
const { physicalPath } = require("./output-lease");

const LOCK_RETRY_MS = 125;
const RECOVERY_MS = 1000;
const PROFILE_WRITER = "";

async function identityFor(filePath) {
  const resolved = await physicalPath(path.resolve(filePath));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isAlive(pid) {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

class ArtifactIndex {
  constructor(profile) {
    this.owner = randomUUID();
    this.directory = path.join(profile, "storage");
    this.filePath = path.join(this.directory, "task-artifacts.db");
    this.watches = new Map();
    this.pendingWrites = Promise.resolve();
  }

  async access(callback, signal) {
    this.ready ??= fs.mkdir(this.directory, { recursive: true });
    await this.ready;
    // eslint-disable-next-line n/no-unsupported-features/node-builtins
    const { DatabaseSync } = require("node:sqlite");
    while (true) {
      signal?.throwIfAborted();
      const database = new DatabaseSync(this.filePath);
      try {
        if (!this.initialized) {
          database.exec(`
            CREATE TABLE IF NOT EXISTS task_artifacts (
              revision INTEGER PRIMARY KEY,
              owner TEXT NOT NULL, pid INTEGER NOT NULL,
              entry TEXT NOT NULL, artifact TEXT NOT NULL,
              source TEXT, UNIQUE(owner, entry, artifact)
            );
            CREATE INDEX IF NOT EXISTS task_artifacts_by_path ON task_artifacts(artifact);
          `);
          this.initialized = true;
        }
        return callback(database);
      } catch (error) {
        if (![5, 6].includes(error.errcode)) throw error;
      } finally {
        database.close();
      }
      await delay(LOCK_RETRY_MS, undefined, { signal });
    }
  }

  write(callback) {
    const pending = this.pendingWrites.then(() => this.access(callback));
    this.pendingWrites = pending.catch((error) =>
      console.error("Unable to index task artifacts", error),
    );
    return pending;
  }

  async rows(keys, signal) {
    if (!keys.length) return [];
    return this.access((database) => {
      const rows = database
        .prepare(
          `SELECT * FROM task_artifacts WHERE artifact IN (${keys.map(() => "?").join(",")}) ORDER BY revision DESC`,
        )
        .all(...keys);
      const owners = new Map();
      const active = [];
      for (const row of rows) {
        if (!owners.has(row.owner)) owners.set(row.owner, isAlive(row.pid));
        if (owners.get(row.owner)) active.push(row);
      }
      const expired = [...owners].filter(([, alive]) => !alive);
      if (expired.length) {
        const remove = database.prepare("DELETE FROM task_artifacts WHERE owner = ?");
        for (const [owner] of expired) remove.run(owner);
      }
      return active;
    }, signal);
  }

  async target(filePath, signal) {
    const identity = await identityFor(filePath);
    signal?.throwIfAborted();
    const rows = await this.rows([identity], signal);
    const target = rows.find((row) => row.source);
    return target ? JSON.parse(target.source) : null;
  }

  setTarget(artifactPath, key, target, current) {
    if (!target) {
      this.write((db) =>
        db
          .prepare("DELETE FROM task_artifacts WHERE owner = ? AND entry = ?")
          .run(this.owner, `source:${key}`),
      );
      return;
    }
    // Enqueue canonicalization now, so retirement and later publications do
    // not overtake an association whose filesystem identity is being resolved.
    const pending = this.pendingWrites.then(async () => {
      const artifact = await identityFor(artifactPath);
      if (!current()) return;
      await this.access((db) => {
        if (!current()) return;
        db.prepare("DELETE FROM task_artifacts WHERE owner = ? AND entry = ?").run(
          this.owner,
          `source:${key}`,
        );
        db.prepare(
          "INSERT INTO task_artifacts (owner, pid, entry, artifact, source) VALUES (?, ?, ?, ?, ?)",
        ).run(this.owner, process.pid, `source:${key}`, artifact, JSON.stringify(target));
      });
    });
    this.pendingWrites = pending.catch((error) =>
      console.error("Unable to index task artifact", error),
    );
  }

  async beginWriting(id, paths, scope, signal) {
    const keys =
      scope === "profile"
        ? [PROFILE_WRITER]
        : [...new Set(await Promise.all(paths.map(identityFor)))];
    if (!keys.length) return;
    signal.throwIfAborted();
    await this.write((db) => {
      signal.throwIfAborted();
      const insert = db.prepare(
        "INSERT OR REPLACE INTO task_artifacts (owner, pid, entry, artifact) VALUES (?, ?, ?, ?)",
      );
      for (const key of keys) insert.run(this.owner, process.pid, id, key);
    });
    this.schedule();
  }

  endWriting(id) {
    this.write((db) => {
      db.prepare("DELETE FROM task_artifacts WHERE owner = ? AND entry = ?").run(this.owner, id);
      this.schedule();
    });
  }

  observe(filePath, callback) {
    let disposed = false;
    let entry;
    let identity;
    identityFor(filePath)
      .then((resolved) => {
        if (disposed || this.disposed) return;
        identity = resolved;
        entry = { callback, ready: false };
        let group = this.watches.get(identity);
        if (!group) this.watches.set(identity, (group = new Set()));
        group.add(entry);
        this.schedule();
      })
      .catch((error) => {
        if (!disposed && !this.disposed) {
          console.error("Unable to watch task artifact", error);
          callback(false);
        }
      });
    return new Disposable(() => {
      disposed = true;
      const group = this.watches.get(identity);
      if (group?.delete(entry) && !group.size) this.watches.delete(identity);
      if (!this.watches.size) this.stopWatching();
    });
  }

  async watchDatabase(signal) {
    const failed = (error) => {
      if (error.message !== this.watchError) console.error("Unable to watch task artifacts", error);
      this.watchError = error.message;
      this.schedule();
    };
    try {
      // This index uses SQLite's rollback journal. Commits write the database
      // itself, so all observed outputs can share one fixed-path watcher.
      const watcher = (this.watcher = watchFile(this.filePath));
      watcher.onDidChange((events) => {
        if (events.some(({ action }) => action === "deleted")) this.initialized = false;
        this.schedule();
      });
      watcher.onDidInvalidate(() => {
        this.watchError = null;
        this.initialized = false;
        this.schedule();
      });
      watcher.onDidError(failed);
      await watcher.ready;
      if (!signal.aborted) this.watchError = null;
    } catch (error) {
      if (signal.aborted) return;
      // Runtime failures recover in the file service, but a rejected ready
      // retires the handle. Start a new observation on the next attempt.
      this.closeWatcher();
      failed(error);
    }
  }

  closeWatcher() {
    if (!this.watcher) return;
    this.watcher.dispose();
    // The last viewer can close long before the manager shuts down. Handle a
    // failed unsubscribe now and still wait for overlapping releases at shutdown.
    const release = this.watcher.closed.catch((error) =>
      console.error("Unable to release the task artifact watch", error),
    );
    this.closed = Promise.all([this.closed, release]).then(() => {});
    this.watcher = null;
  }

  stopWatching() {
    clearTimeout(this.timer);
    this.timer = null;
    this.refreshController?.abort();
    this.refreshController = null;
    this.closeWatcher();
  }

  schedule(delayMs = 0) {
    if (!this.watches.size) return;
    if (this.refreshController) {
      this.dirty = true;
      return;
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.refresh();
    }, delayMs);
    this.timer.unref?.();
  }

  async refresh() {
    const { signal } = (this.refreshController = new AbortController());
    let retry = false;
    try {
      if (!this.watcher) await this.watchDatabase(signal);
      if (signal.aborted) return;
      // Read after arming. A hint or new subscription during the read needs
      // one more pass, even if the previous snapshot reported no writers.
      this.dirty = false;
      const keys = [...this.watches.keys()];
      const rows = await this.rows([PROFILE_WRITER, ...keys], signal);
      if (signal.aborted || this.dirty) return;
      this.lastError = null;
      const writing = new Set();
      for (const row of rows) {
        if (row.source != null) continue;
        writing.add(row.artifact);
        // A crashed renderer cannot remove its outstanding reservations.
        if (row.pid !== process.pid) retry = true;
      }
      for (const identity of keys) {
        const active = writing.has(PROFILE_WRITER) || writing.has(identity);
        for (const entry of this.watches.get(identity) || []) {
          if (signal.aborted) return;
          if (entry.ready && entry.active === active) continue;
          entry.ready = true;
          entry.active = active;
          entry.callback(active);
        }
      }
    } catch (error) {
      if (signal.aborted || this.dirty) return;
      // Recreate a missing directory or schema on the next attempt.
      this.ready = null;
      this.initialized = false;
      retry = true;
      if (error.message !== this.lastError) {
        console.error("Unable to read task artifact activity", error);
        this.lastError = error.message;
      }
      for (const group of this.watches.values())
        for (const entry of group) {
          if (signal.aborted) return;
          if (entry.ready) continue;
          entry.ready = true;
          entry.active = false;
          entry.callback(false);
        }
    } finally {
      if (!signal.aborted) {
        this.refreshController = null;
        if (this.dirty) this.schedule();
        else if (retry || this.watchError) this.schedule(RECOVERY_MS);
      }
    }
  }

  dispose() {
    this.disposed = true;
    this.watches.clear();
    this.stopWatching();
    return Promise.all([this.pendingWrites, this.closed]);
  }
}

module.exports = ArtifactIndex;
