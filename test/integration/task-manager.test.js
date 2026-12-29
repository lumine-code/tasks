const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");

describe("Shared build tasks", () => {
  let manager, children, spawn, provider, registration;
  const source = path.join(__dirname, "first.source");
  const second = path.join(__dirname, "second.source");
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  function transport(t) {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = t.mock.fn((signal) => {
      queueMicrotask(() => child.emit("close", null, signal));
      return true;
    });
    children.push(child);
    return child;
  }
  beforeEach((t) => {
    manager = new (require("../../lib/task-manager"))();
    children = [];
    spawn = t.mock.method(childProcess, "spawn", () => transport(t));
    provider = {
      id: "fixture",
      name: "Fixture",
      supports: () => true,
      prepare: ({ filePath }) => ({
        cmd: "fixture",
        args: [filePath],
        cwd: __dirname,
        artifacts: [{ path: filePath + ".pdf", kind: "pdf" }],
      }),
      collectResult: () => ({ diagnostics: [], artifacts: [] }),
    };
    registration = manager.registerProvider(provider);
  });
  afterEach(async () => {
    manager.dispose();
    await lumine.fileWatchClient.settlePendingTeardown();
    await tick();
  });
  function run(filePath = source, reason = "manual") {
    return manager.run({ providerId: "fixture", filePath, reason });
  }
  async function started(filePath = source) {
    const job = run(filePath);
    await window.conditionPromise(() => Boolean(job.process), "the task fixture to start");
    assert.equal(job.state, "running");
    return job;
  }

  it("declares artifacts before spawning and completes after output closes", async () => {
    const start = manager.onDidStartJob((job) => {
      assert.equal(spawn.mock.callCount(), 0);
      assert.equal(job.artifacts[0].path, source + ".pdf");
    });
    const job = await started();
    children[0].stdout.write(Buffer.from("actual output"));
    children[0].emit("exit", 0, null);
    assert.equal(job.state, "running");
    children[0].emit("close", 0, null);
    assert.equal(await job.completion, job);
    assert.equal(job.state, "passed");
    assert.equal(job.stdout, "actual output");
    assert.ok(job.log.getText().includes("actual output"));
    assert.deepEqual(manager.getLogs(), [job]);
    start.dispose();
  });

  it("runs independent documents concurrently and deduplicates one document", async () => {
    const first = await started();
    assert.equal(run(), first);
    const other = await started(second);
    assert.deepEqual(manager.getJobs({ activeOnly: true }), [first, other]);
    children[0].emit("close", 1, null);
    children[1].emit("close", 0, null);
    await Promise.all([first.completion, other.completion]);
    assert.equal(first.state, "failed");
    assert.equal(other.state, "passed");
  });

  it("canonicalizes roots before deduplicating child documents", async () => {
    provider.resolve = () => source;
    const job = await started();
    assert.equal(run(second), job);
    assert.equal(spawn.mock.callCount(), 1);
  });

  it("retains separate stderr and decodes split UTF-8 bytes", async () => {
    const job = await started();
    const bytes = Buffer.from("żółć ┌─");
    for (const byte of bytes) children[0].stderr.write(Buffer.from([byte]));
    children[0].emit("close", 0, null);
    await job.completion;
    assert.equal(job.stderr, "żółć ┌─");
    assert.equal(job.stdout, "");
  });

  it("reports first output and truncation in order to state-only observers", async () => {
    const job = await started();
    job.log.clear();
    lumine.config.set("tasks.maxOutputCharacters", 1000);
    const changes = [];
    const listen = (name, options) =>
      manager.onDidChangeJob((value) => {
        assert.equal(value, job);
        changes.push(name);
      }, options);
    const all = listen("all");
    const states = listen("state", { includeOutput: false });
    const latest = listen("latest", { includeOutput: true });
    try {
      const write = (value) => {
        children[0].stdout.write(Buffer.from(value));
        return changes.splice(0);
      };
      assert.deepEqual(write("a"), ["all", "state", "latest"]);
      assert.deepEqual(write("b"), ["all", "latest"]);
      assert.deepEqual(write("c".repeat(1000)), ["all", "state", "latest"]);
      assert.equal(job.outputTruncated, true);
      assert.deepEqual(write("d"), ["all", "latest"]);
      states.dispose();
      job.log.clear();
      assert.deepEqual(write("e"), ["all", "latest"]);
    } finally {
      for (const listener of [all, states, latest]) listener.dispose();
      lumine.config.unset("tasks.maxOutputCharacters");
      children[0].emit("close", 0, null);
      await job.completion;
    }
  });

  it("keeps diagnostics of other documents when one task starts again", async () => {
    provider.collectResult = ({ filePath }) => ({
      diagnostics: [
        {
          severity: "error",
          excerpt: filePath,
          location: {
            file: filePath,
            position: [
              [0, 0],
              [0, 1],
            ],
          },
        },
      ],
    });
    const first = await started();
    children[0].emit("close", 0, null);
    await first.completion;
    const other = await started(second);
    children[1].emit("close", 0, null);
    await other.completion;
    assert.equal(manager.getMessages().length, 2);
    run();
    assert.deepEqual(
      manager.getMessages().map((message) => message.excerpt),
      [second],
    );
  });

  it("reports preparation failures as finished logs without launching", async () => {
    provider.prepare = () => {
      throw new Error("No compiler");
    };
    const job = run();
    await job.completion;
    assert.equal(job.state, "failed");
    assert.ok(job.log.getText().includes("No compiler"));
    assert.equal(spawn.mock.callCount(), 0);
  });

  it("settles cancellation while preparation ignores the abort signal", async () => {
    let release;
    provider.prepare = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    const job = run();
    await tick();
    assert.equal(job.stop(), true);
    await job.completion;
    assert.equal(job.state, "cancelled");
    release({ cmd: "late compiler" });
    await tick();
    assert.equal(spawn.mock.callCount(), 0);
  });

  it("observes a plan failure after cancellation during execution description", async (t) => {
    const { promise: plan, reject } = Promise.withResolvers();
    const observe = t.mock.fn((resolve, fail) => {
      plan.then(resolve, fail);
    });
    provider.describeExecution = () => {
      assert.equal(job.stop(), true);
      return { then: observe };
    };
    const job = run();
    await job.completion;
    reject(new Error("Task description failed after cancellation"));
    await tick();
    assert.equal(observe.mock.callCount(), 1);
    assert.deepEqual(
      observe.mock.calls.at(0)?.arguments.map((handler) => typeof handler),
      ["function", "function"],
    );
    assert.equal(job.state, "cancelled");
    assert.equal(spawn.mock.callCount(), 0);
  });

  it("settles cancellation while result collection ignores the abort signal", async () => {
    let release;
    provider.collectResult = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    const job = await started();
    children[0].emit("close", 0, null);
    await tick();
    assert.equal(job.state, "collecting");
    job.stop();
    await job.completion;
    release({ diagnostics: [{ excerpt: "stale" }] });
    await tick();
    assert.equal(job.state, "cancelled");
    assert.deepEqual(job.diagnostics, []);
  });

  it("cancels a reentrant start before it can acquire a process", async () => {
    manager.onDidStartJob(() => registration.dispose());
    const job = run();
    await job.completion;
    assert.equal(job.state, "cancelled");
    assert.equal(spawn.mock.callCount(), 0);
  });

  it("removes only the disposed provider's jobs and diagnostics", async () => {
    const secondRegistration = manager.registerProvider({ ...provider, id: "other" });
    const job = await started();
    const other = manager.run({ providerId: "other", filePath: second });
    await window.conditionPromise(() => Boolean(other.process), "the other provider to start");
    registration.dispose();
    await job.completion;
    assert.equal(job.state, "cancelled");
    assert.equal(other.state, "running");
    secondRegistration.dispose();
    await other.completion;
  });

  it("coalesces saves during a task into one rerun", async () => {
    const job = await started();
    for (let index = 0; index < 4; index++) assert.equal(run(source, "save"), job);
    children[0].emit("close", 0, null);
    await job.completion;
    await window.conditionPromise(() => children.length === 2, "the queued save to start");
    assert.equal(spawn.mock.callCount(), 2);
    assert.equal(manager.getJobs().length, 2);
  });

  it("keeps completed history bounded without discarding active tasks", async () => {
    lumine.config.set("tasks.maxHistory", 1);
    const active = await started(second);
    const first = await started();
    children[1].emit("close", 0, null);
    await first.completion;
    const next = await started();
    children[2].emit("close", 0, null);
    await next.completion;
    assert.deepEqual(manager.getJobs(), [active, next]);
    assert.equal(manager.removeLog(active.id), false);
    assert.equal(manager.removeLog(next.id), true);
    lumine.config.unset("tasks.maxHistory");
  });

  it("bounds logs even when the compiler never writes a newline", async () => {
    lumine.config.set("tasks.maxOutputCharacters", 1000);
    const job = await started();
    children[0].stdout.write("a".repeat(20000));
    assert.equal(job.stdout.length, 1000);
    assert.ok(job.log.getText().length <= 1000);
    assert.equal(job.outputTruncated, true);
    lumine.config.unset("tasks.maxOutputCharacters");
  });

  it("keeps command availability lookups free of provider filesystem work", (t) => {
    provider.resolve = t.mock.fn(() => {
      throw new Error("Filesystem query");
    });
    assert.equal(manager.getJob({ providerId: "fixture", filePath: source }), null);
    assert.deepEqual(manager.getMessages({ providerId: "fixture", filePath: source }), []);
    assert.equal(provider.resolve.mock.callCount(), 0);
  });

  it("associates a known custom output without provider callbacks or filesystem discovery", (t) => {
    const artifactPath = path.join(__dirname, "custom-output", "preview.pdf");
    provider.resolve = t.mock.fn(() => {
      throw new Error("No root discovery");
    });
    provider.supports = t.mock.fn(() => {
      throw new Error("No provider predicate");
    });
    const changed = t.mock.fn();
    const lease = manager.onDidChangeArtifactTargets(changed);
    const invalidate = t.mock.method(lumine.commands, "invalidateAvailability");
    const target = { providerId: "fixture", filePath: source };
    assert.equal(manager.associateArtifact(target, artifactPath), true);
    assert.deepEqual(manager.getArtifactTarget(artifactPath), target);
    const retained = manager.getArtifactTarget(artifactPath);
    retained.filePath = second;
    assert.deepEqual(manager.getArtifactTarget(artifactPath), target);
    assert.equal(
      manager.associateArtifact(target, path.join(__dirname, "custom-output", ".", "preview.pdf")),
      false,
    );
    if (process.platform === "win32") {
      assert.deepEqual(manager.getArtifactTarget(artifactPath.toUpperCase()), target);
      assert.equal(
        manager.associateArtifact({ ...target, filePath: source.toUpperCase() }, artifactPath),
        false,
      );
    }
    assert.equal(manager.associateArtifact(null, artifactPath), false);
    assert.equal(manager.associateArtifact({ ...target, filePath: "" }, artifactPath), false);
    assert.equal(manager.associateArtifact(target, "bad\0path"), false);
    assert.equal(
      manager.associateArtifact({ ...target, providerId: "missing" }, artifactPath),
      false,
    );
    assert.equal(manager.getArtifactTarget(null), null);
    assert.equal(manager.getArtifactTarget(" "), null);
    assert.deepEqual(globalThis.callArgs(changed), [[{ artifactPath, target }]]);
    assert.equal(invalidate.mock.callCount(), 1);
    assert.equal(provider.resolve.mock.callCount(), 0);
    assert.equal(provider.supports.mock.callCount(), 0);
    lease.dispose();
  });

  it("dispatches each artifact through its associated provider and source", async () => {
    const otherRegistration = manager.registerProvider({
      ...provider,
      id: "other",
      name: "Other compiler",
    });
    const firstOutput = path.join(__dirname, "first-custom.pdf");
    const secondOutput = path.join(__dirname, "second-custom.pdf");
    const firstTarget = { providerId: "fixture", filePath: source };
    const otherTarget = { providerId: "other", filePath: second };
    assert.equal(manager.associateArtifact(firstTarget, firstOutput), true);
    assert.equal(manager.associateArtifact(otherTarget, secondOutput), true);
    const first = manager.run(manager.getArtifactTarget(firstOutput));
    const other = manager.run(manager.getArtifactTarget(secondOutput));
    await window.conditionPromise(
      () => Boolean(first.process && other.process),
      "both artifact targets to start",
    );
    assert.equal(first.providerId, "fixture");
    assert.equal(first.filePath, source);
    assert.equal(other.providerId, "other");
    assert.equal(other.filePath, second);
    assert.equal(spawn.mock.callCount(), 2);
    assert.deepEqual(
      globalThis
        .callArgs(spawn)
        .map((args) => args[1])
        .sort(),
      [[source], [second]].sort(),
    );
    children[0].emit("close", 0, null);
    children[1].emit("close", 0, null);
    await Promise.all([first.completion, other.completion]);
    otherRegistration.dispose();
  });

  it("keeps the latest artifact mapping and never falls back to an earlier provider", () => {
    const otherRegistration = manager.registerProvider({ ...provider, id: "other" });
    const output = path.join(__dirname, "shared.pdf");
    assert.equal(
      manager.associateArtifact({ providerId: "fixture", filePath: source }, output),
      true,
    );
    const target = { providerId: "other", filePath: second };
    assert.equal(manager.associateArtifact(target, output), true);
    registration.dispose();
    assert.deepEqual(manager.getArtifactTarget(output), target);
    otherRegistration.dispose();
    assert.equal(manager.getArtifactTarget(output), null);
  });

  it("publishes normalized artifacts before start and after collection, without output-event duplicates", async () => {
    const prepared = path.join(__dirname, "custom", "preview.pdf");
    const collected = path.join(__dirname, "custom", "final.pdf");
    const target = { providerId: "fixture", filePath: source };
    provider.prepare = () => ({
      cmd: "fixture",
      cwd: __dirname,
      artifacts: [{ path: path.join("custom", "preview.pdf"), kind: "pdf", sourcePath: second }],
    });
    provider.collectResult = () => ({
      artifacts: [{ path: path.join("custom", "final.pdf"), kind: "pdf" }],
    });
    const changes = [];
    const lease = manager.onDidChangeArtifactTargets((change) => changes.push(change));
    const startLease = manager.onDidStartJob(() => {
      assert.deepEqual(manager.getArtifactTarget(prepared), target);
    });
    const job = await started();
    children[0].stdout.write("first output\n");
    children[0].stderr.write("second output\n");
    assert.deepEqual(changes, [{ artifactPath: prepared, target }]);
    children[0].emit("close", 0, null);
    await job.completion;
    assert.deepEqual(changes, [
      { artifactPath: prepared, target },
      { artifactPath: collected, target },
    ]);
    assert.equal(manager.removeLog(job.id), true);
    assert.deepEqual(manager.getArtifactTarget(collected), target);
    assert.equal(changes.length, 2);
    startLease.dispose();
    lease.dispose();
  });

  it("retains associations when history pruning removes a completed log", async () => {
    lumine.config.set("tasks.maxHistory", 1);
    const first = await started();
    children[0].emit("close", 0, null);
    await first.completion;
    const other = await started(second);
    children[1].emit("close", 0, null);
    await other.completion;
    assert.equal(first.log.destroyed, true);
    assert.deepEqual(manager.getArtifactTarget(source + ".pdf"), {
      providerId: "fixture",
      filePath: source,
    });
    lumine.config.unset("tasks.maxHistory");
  });

  it("clears exact provider generations and emits removal when the manager is disposed", () => {
    const output = source + ".custom.pdf";
    const changes = [];
    manager.onDidChangeArtifactTargets((change) => changes.push(change));
    const firstTarget = { providerId: "fixture", filePath: source };
    const nextTarget = { providerId: "fixture", filePath: second };
    manager.associateArtifact(firstTarget, output);
    registration.dispose();
    assert.equal(manager.getArtifactTarget(output), null);
    const nextRegistration = manager.registerProvider({ ...provider });
    assert.equal(manager.getArtifactTarget(output), null);
    manager.associateArtifact(nextTarget, output);
    registration.dispose();
    assert.deepEqual(manager.getArtifactTarget(output), nextTarget);
    manager.dispose();
    assert.equal(manager.getArtifactTarget(output), null);
    assert.equal(manager.associateArtifact(nextTarget, output), false);
    assert.deepEqual(changes, [
      { artifactPath: output, target: firstTarget },
      { artifactPath: output, target: null },
      { artifactPath: output, target: nextTarget },
      { artifactPath: output, target: null },
    ]);
    nextRegistration.dispose();
  });

  it("does not publish a late artifact from cancelled preparation", async () => {
    let release;
    const output = source + ".late.pdf";
    provider.prepare = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    const job = run();
    await tick();
    job.stop();
    await job.completion;
    release({ cmd: "fixture", artifacts: [{ path: output, kind: "pdf" }] });
    await tick();
    assert.equal(manager.getArtifactTarget(output), null);
    assert.equal(spawn.mock.callCount(), 0);
  });

  it("does not publish a late artifact from cancelled result collection", async () => {
    let release;
    const output = source + ".late.pdf";
    provider.collectResult = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    const job = await started();
    children[0].emit("close", 0, null);
    await tick();
    job.stop();
    await job.completion;
    release({ artifacts: [{ path: output, kind: "pdf" }] });
    await tick();
    assert.equal(manager.getArtifactTarget(output), null);
  });

  it("does not let retired collection overwrite an association from a replacement provider", async () => {
    let release;
    const output = source + ".replacement.pdf";
    provider.collectResult = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    const job = await started();
    children[0].emit("close", 0, null);
    await tick();
    registration.dispose();
    const nextRegistration = manager.registerProvider({ ...provider });
    const target = { providerId: "fixture", filePath: second };
    manager.associateArtifact(target, output);
    await job.completion;
    release({ artifacts: [{ path: output, kind: "pdf" }] });
    await tick();
    assert.deepEqual(manager.getArtifactTarget(output), target);
    assert.equal(manager.getArtifactTarget(source + ".pdf"), null);
    nextRegistration.dispose();
  });

  it("stops associating prepared artifacts when a change listener replaces its provider", async () => {
    const firstOutput = source + ".first.pdf";
    const secondOutput = source + ".second.pdf";
    provider.prepare = () => ({
      cmd: "fixture",
      artifacts: [
        { path: firstOutput, kind: "pdf" },
        { path: secondOutput, kind: "pdf" },
      ],
    });
    let replacement;
    const target = { providerId: "fixture", filePath: second };
    manager.onDidChangeArtifactTargets(({ artifactPath, target: current }) => {
      if (artifactPath !== firstOutput || !current || replacement) return;
      registration.dispose();
      replacement = manager.registerProvider({ ...provider });
      manager.associateArtifact(target, secondOutput);
    });
    const job = run();
    await job.completion;
    assert.equal(job.state, "cancelled");
    assert.equal(manager.getArtifactTarget(firstOutput), null);
    assert.deepEqual(manager.getArtifactTarget(secondOutput), target);
    assert.equal(spawn.mock.callCount(), 0);
    replacement.dispose();
  });

  it("holds an actual compiler's output reservation until its process tree closes", async () => {
    spawn.mock.restore();
    const output = source + ".pdf";
    provider.getExclusiveOutput = () => output;
    provider.prepare = () => ({
      cmd: "node",
      args: [
        "-e",
        [
          "const child = require('node:child_process').spawn(process.execPath,",
          "['-e', 'setInterval(() => {}, 1000)'],",
          "{ stdio: 'ignore', detached: process.platform === 'win32' });",
          "console.log(child.pid); setInterval(() => {}, 1000);",
        ].join(" "),
      ],
    });
    const job = run();
    let descendant;
    const alive = (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    try {
      const deadline = Date.now() + 5000;
      while (!/^\d+\r?\n/.test(job.stdout)) {
        if (Date.now() > deadline) throw new Error("Compiler did not report its descendant.");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      descendant = Number.parseInt(job.stdout, 10);
      assert.equal(alive(descendant), true);
      assert.notEqual(job.outputLease, undefined);
      const successor = manager.withOutputLocks([output], () => ({
        compilerClosed: job.processClosed,
        descendantAlive: alive(descendant),
      }));
      assert.equal(job.stop(), true);
      assert.equal(job.stop(), false);
      await job.completion;
      assert.equal(job.state, "cancelled");
      assert.deepEqual(await successor, { compilerClosed: true, descendantAlive: false });
    } finally {
      job.stop();
      if (descendant && alive(descendant)) process.kill(descendant, "SIGKILL");
    }
  });

  if (process.platform === "win32") {
    for (const rootClosesFirst of [true, false]) {
      it(`waits for the Windows compiler and tree sweep when ${rootClosesFirst ? "the compiler" : "taskkill"} closes first`, async () => {
        const job = await started();
        const child = job.process;
        child.pid = 4321;
        const sweep = new EventEmitter();
        spawn.mock.mockImplementation(() => sweep);
        job.stop();
        globalThis.assertCalledWith(spawn, "taskkill", ["/PID", "4321", "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore",
        });

        if (rootClosesFirst) child.emit("close", 1, null);
        else sweep.emit("close", 0, null);
        await tick();
        assert.equal(job.state, "running");
        assert.equal(child.kill.mock.callCount(), 0);

        if (rootClosesFirst) sweep.emit("close", 0, null);
        else child.emit("close", 1, null);
        assert.equal((await job.completion).state, "cancelled");
      });
    }

    it("reports an unverified exclusive compiler tree even when its root has closed", async () => {
      const job = await started();
      job.plan.exclusiveOutput = source;
      const child = job.process;
      child.pid = 4321;
      const sweep = new EventEmitter();
      spawn.mock.mockImplementation(() => sweep);
      job.stop();
      child.emit("close", 0, null);
      sweep.emit("close", 128, null);
      await job.completion;
      assert.equal(job.state, "cancelled");
      assert.ok(job.terminationError?.message.includes("taskkill 128"));
      assert.ok(job.log.getText().includes("Unable to verify termination"));
    });

    it("finishes an unverified stop when a descendant keeps the compiler's pipes open", async (t) => {
      const release = t.mock.fn();
      t.mock.method(
        require("../../lib/output-lease"),
        "acquireOutputLocks",
        globalThis.mockResult.resolve({ release }),
      );
      provider.getExclusiveOutput = () => source + ".pdf";
      provider.retireExecution = t.mock.fn();
      const finished = t.mock.fn();
      manager.onDidFinishJob(finished);
      const job = await started();
      const child = job.process;
      child.pid = 4321;
      child.kill.mock.mockImplementation(() => {
        queueMicrotask(() => child.emit("exit", null, "SIGKILL"));
        return true;
      });
      const sweep = new EventEmitter();
      spawn.mock.mockImplementation(() => sweep);

      job.stop();
      sweep.emit("close", 128, null);
      assert.equal((await job.completion).state, "cancelled");
      assert.notEqual(job.processClosed, true);
      assert.equal(child.stdout.destroyed, true);
      assert.equal(child.stderr.destroyed, true);
      assert.ok(job.terminationError?.message.includes("taskkill 128"));
      assert.deepEqual(globalThis.callArgs(release), [[job.terminationError]]);
      assert.equal(provider.retireExecution.mock.callCount(), 0);

      child.emit("close", null, "SIGKILL");
      await tick();
      assert.deepEqual(globalThis.callArgs(finished), [[job]]);
      assert.deepEqual(globalThis.callArgs(release), [[job.terminationError]]);
    });

    for (const timing of ["synchronous", "asynchronous"]) {
      it(`falls back to the compiler after a ${timing} sweep spawn error`, async () => {
        const job = await started();
        job.plan.exclusiveOutput = source;
        const child = job.process;
        child.pid = 4321;
        const error = new Error("The sweep could not start.");
        const sweep = new EventEmitter();
        if (timing === "synchronous")
          spawn.mock.mockImplementation(globalThis.mockResult.throw(error));
        else spawn.mock.mockImplementation(() => sweep);
        job.stop();
        if (timing === "asynchronous") {
          sweep.emit("error", error);
          sweep.emit("close", 0, null);
        }

        assert.equal((await job.completion).state, "cancelled");
        assert.deepEqual(globalThis.callArgs(child.kill), [["SIGKILL"]]);
        assert.ok(job.terminationError?.message.includes(error.message));
      });
    }
  }

  it("closes noninteractive standard input instead of leaving a compiler waiting", async () => {
    spawn.mock.restore();
    provider.prepare = () => ({
      cmd: "node",
      args: [
        "-e",
        "process.stdin.resume();process.stdin.on('end',()=>process.stdout.write('eof'))",
      ],
    });
    const job = run();
    await job.completion;
    assert.equal(job.state, "passed");
    assert.equal(job.stdout, "eof");
  });

  it("keeps a target's latest result after its retained log is removed", async () => {
    const id = manager.key("fixture", source);
    const target = { id, name: "Fixture", providerId: "fixture", filePath: source, source };
    manager.setTargets([target]);
    const job = await started();
    children[0].emit("close", 0, null);
    await job.completion;
    assert.equal(manager.removeLog(job.id), true);
    assert.equal(manager.getJob({ providerId: "fixture", filePath: source }), job);
    assert.equal(job.state, "passed");
    assert.deepEqual(manager.getJobs(), []);
    assert.deepEqual(manager.getTargets(), [target]);
  });
});
