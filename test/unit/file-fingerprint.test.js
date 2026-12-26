const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const fingerprint = require("../../lib/file-fingerprint");

describe("Coherent task file fingerprints", () => {
  let directory, source, controller;
  const abcDigest = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  const version = (ino, revision = 1n) => ({
    dev: 1n,
    ino,
    size: 3n,
    mtimeNs: revision,
    ctimeNs: revision,
  });

  beforeEach(() => {
    directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "task-fingerprint-")));
    source = path.join(directory, "source.tex");
    fs.writeFileSync(source, "abc");
    controller = new AbortController();
  });

  afterEach(() => {
    controller.abort();
    const owned = fs.realpathSync.native(directory);
    if (
      path.dirname(owned) !== fs.realpathSync.native(os.tmpdir()) ||
      !path.basename(owned).startsWith("task-fingerprint-")
    )
      throw new Error("Unsafe task-fingerprint fixture cleanup.");
    fs.rmSync(owned, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function readable(t, contents, before, after = before, duringRead = () => {}) {
    let reads = 0;
    return {
      stat: t.mock.fn(async () => (++reads === 1 ? before : after)),
      createReadStream: t.mock.fn((options) => ({
        on() {},
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(contents);
          await duringRead(options.signal);
        },
      })),
      close: t.mock.fn(async () => {}),
    };
  }

  function intercept(t, reads, pathVersion) {
    const open = fs.promises.open.bind(fs.promises);
    const stat = fs.promises.stat.bind(fs.promises);
    let next = 0;
    t.mock.method(fs.promises, "open", (filePath, ...options) =>
      filePath === source ? Promise.resolve(reads[next++]) : open(filePath, ...options),
    );
    t.mock.method(fs.promises, "stat", (filePath, ...options) =>
      filePath === source ? Promise.resolve(pathVersion) : stat(filePath, ...options),
    );
  }

  it("returns a stable file's SHA-256 digest", async () => {
    assert.equal(await fingerprint(source, controller.signal), abcDigest);
  });

  it("represents a missing file without opening a retained handle", async () => {
    fs.unlinkSync(source);
    assert.equal(await fingerprint(source, controller.signal), null);
  });

  it("rereads a replacement instead of accepting the discarded file's contents", async (t) => {
    const discarded = readable(t, "old", version(1n));
    const replacement = readable(t, "abc", version(2n));
    intercept(t, [discarded, replacement], version(2n));

    assert.equal(await fingerprint(source, controller.signal), abcDigest);
    assert.equal(discarded.close.mock.callCount(), 1);
    assert.equal(replacement.close.mock.callCount(), 1);
  });

  it("rereads an in-place write instead of accepting bytes mixed across versions", async (t) => {
    const interrupted = readable(t, "mix", version(1n), version(1n, 2n));
    const settled = readable(t, "abc", version(1n, 2n));
    intercept(t, [interrupted, settled], version(1n, 2n));

    assert.equal(await fingerprint(source, controller.signal), abcDigest);
    assert.equal(interrupted.close.mock.callCount(), 1);
    assert.equal(settled.close.mock.callCount(), 1);
  });

  it("closes its open handle when cancellation interrupts a read", async (t) => {
    const interrupted = readable(t, "abc", version(1n), version(1n), (signal) => {
      controller.abort();
      signal.throwIfAborted();
    });
    intercept(t, [interrupted], version(1n));

    await assert.rejects(fingerprint(source, controller.signal), { name: "AbortError" });
    assert.equal(interrupted.close.mock.callCount(), 1);
  });

  it("closes an acquired handle when cancellation arrives while opening it", async (t) => {
    const interrupted = readable(t, "abc", version(1n));
    const open = fs.promises.open.bind(fs.promises);
    t.mock.method(fs.promises, "open", async (filePath, ...options) => {
      if (filePath !== source) return open(filePath, ...options);
      controller.abort();
      return interrupted;
    });

    await assert.rejects(fingerprint(source, controller.signal), { name: "AbortError" });
    assert.equal(interrupted.stat.mock.callCount(), 0);
    assert.equal(interrupted.createReadStream.mock.callCount(), 0);
    assert.equal(interrupted.close.mock.callCount(), 1);
  });

  it("does not create an already-aborted stream when cancellation arrives during stat", async (t) => {
    const interrupted = readable(t, "abc", version(1n));
    interrupted.stat.mock.mockImplementation(async () => {
      controller.abort();
      return version(1n);
    });
    intercept(t, [interrupted], version(1n));

    await assert.rejects(fingerprint(source, controller.signal), { name: "AbortError" });
    assert.equal(interrupted.createReadStream.mock.callCount(), 0);
    assert.equal(interrupted.close.mock.callCount(), 1);
  });

  it("closes its open handle and preserves a read failure", async (t) => {
    const failure = new Error("The source could not be read.");
    const interrupted = readable(t, "abc", version(1n), version(1n), () => {
      throw failure;
    });
    intercept(t, [interrupted], version(1n));

    await assert.rejects(
      fingerprint(source, controller.signal),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(failure),
    );
    assert.equal(interrupted.close.mock.callCount(), 1);
  });
});
