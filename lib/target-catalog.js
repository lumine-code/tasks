const path = require("node:path");
const { createHash } = require("node:crypto");
const { loadConfigTargets } = require("./target-loader");

// Each crawl can start a separate search process. Share the limit across
// overlapping refreshes, including work still unwinding after cancellation.
const MAX_CRAWLS = 8;
const keyFor = (absolute) => (process.platform === "win32" ? absolute.toLowerCase() : absolute);

module.exports = class TargetCatalog {
  constructor(manager) {
    this.manager = manager;
    this.entries = new Map();
    this.pending = new Set();
    this.active = 0;
  }

  clear() {
    for (const key of this.entries.keys()) this.drop(key);
  }

  drop(key) {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    entry.controller?.abort();
    if (this.pending.delete(entry)) entry.resolve([]);
  }

  // A nested project may also contribute to any of its ancestor crawls.
  invalidate(filePath) {
    let directory = path.dirname(keyFor(path.resolve(filePath)));
    while (true) {
      this.drop(directory);
      const parent = path.dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  }

  async load(roots, additionalFiles) {
    const reads = roots.map((root) => {
      const key = keyFor(root);
      let entry = this.entries.get(key);
      if (!entry) {
        entry = {
          ...Promise.withResolvers(),
          root,
          additionalFiles,
          prefix: roots.length > 1 ? path.basename(root) + "/" : "",
        };
        this.entries.set(key, entry);
        this.pending.add(entry);
      }
      return entry.promise;
    });
    this.drain();
    const configurations = new Map();
    for (const groups of await Promise.all(reads)) {
      for (const [key, group] of groups) {
        const previous = configurations.get(key);
        if (!previous || previous.root.length <= group.root.length) configurations.set(key, group);
      }
    }
    const targets = [];
    for (const group of configurations.values()) {
      for (const target of group.targets) targets.push(target);
    }
    return targets;
  }

  drain() {
    while (this.pending.size && this.active < MAX_CRAWLS) {
      const entry = this.pending.values().next().value;
      this.pending.delete(entry);
      this.active++;
      entry.controller = new AbortController();
      this.read(entry)
        .then(entry.resolve, entry.reject)
        .finally(() => {
          entry.controller = null;
          this.active--;
          this.drain();
        });
    }
  }

  async read({ root, controller: { signal }, additionalFiles, prefix }) {
    const groups = new Map();
    const targets = await loadConfigTargets(root, { signal, additionalFiles });
    let count = 0;
    const occurrences = new Map();
    for (const target of targets) {
      if (++count % 256 === 0) await new Promise(setImmediate);
      signal.throwIfAborted();
      const key = keyFor(target.configPath);
      let group = groups.get(key);
      if (!group) {
        // The loader appends each document's tasks together, in file order.
        // Name ordinals are local to the document, not part of the cache.
        occurrences.clear();
        group = { root, targets: [] };
        groups.set(key, group);
      }
      const occurrence = occurrences.get(target.name) || 0;
      occurrences.set(target.name, occurrence + 1);
      const signature = createHash("sha256")
        .update(JSON.stringify([key, target.name, occurrence]))
        .digest("hex");
      const providerId = "project:" + signature;
      group.targets.push({
        ...target,
        providerId,
        id: this.manager.key(providerId, target.configPath),
        filePath: target.configPath,
        canonicalPath: target.configPath,
        source: prefix + target.source,
      });
    }
    return groups;
  }
};
