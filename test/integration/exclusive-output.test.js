const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("node:path");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");

describe("Exclusive task output", () => {
  const firstSource = path.join(__dirname, "first.tex");
  const secondSource = path.join(__dirname, "second.tex");
  const sharedOutput = path.join(__dirname, "shared");
  const fixtureCommands = new Set(["compiler", "original-compiler", "different-compiler"]);
  let first, second, provider, prepare, spawn;

  beforeEach((t) => {
    const TaskManager = require("../../lib/task-manager");
    first = new TaskManager();
    second = new TaskManager();
    prepare = t.mock.fn(
      (
        (value) => () =>
          value
      )({ cmd: "compiler" }),
    );
    provider = {
      id: "compiler",
      name: "Compiler",
      supports: () => true,
      getExclusiveOutput: () => sharedOutput,
      prepare,
    };
    first.registerProvider(provider);
    second.registerProvider(provider);
    spawn = t.mock.fn(() => {
      const child = new EventEmitter();
      child.kill = () => child.emit("close", null, "SIGTERM");
      return child;
    });
    const nativeSpawn = childProcess.spawn;
    t.mock.method(childProcess, "spawn", (command, ...args) =>
      fixtureCommands.has(command) ? spawn(command, ...args) : nativeSpawn(command, ...args),
    );
  });

  afterEach(async () => {
    first.dispose();
    second.dispose();
    await lumine.fileWatchClient.settlePendingTeardown();
  });

  const run = (manager, filePath, reason) =>
    manager.run({ providerId: "compiler", filePath, reason });
  const started = (job) =>
    window.conditionPromise(() => Boolean(job.process), "the compiler fixture to start");

  it("snapshots execution parameters and keeps the accepted request when a duplicate arrives", async () => {
    const parameters = { args: ["initial"] };
    provider.describeExecution = ({ parameters: invocation }) => ({
      cmd: "compiler",
      args: invocation.args,
      outputLocks: [sharedOutput],
    });
    const request = { providerId: "compiler", filePath: firstSource };
    const job = first.run({ ...request, parameters });
    parameters.args[0] = "mutated";
    assert.equal(first.run({ ...request, parameters: { args: ["duplicate"] } }), job);
    await started(job);
    assert.deepEqual(job.plan.args, ["initial"]);
    assert.deepEqual(prepare.mock.calls.at(0).arguments[0].parameters, { args: ["initial"] });
    job.process.emit("close", 0, null);
    await job.completion;
  });

  it("resolves a prospective PDF through a junction whose destination does not exist yet", async () => {
    const directory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "tasks-dangling-")),
    );
    const missing = path.join(directory, "not-created");
    const alias = path.join(directory, "alias");
    fs.symlinkSync(missing, alias, "junction");
    try {
      const { physicalPath } = require("../../lib/output-lease");
      assert.equal(
        await physicalPath(path.join(alias, "result.pdf")),
        path.join(missing, "result.pdf"),
      );
    } finally {
      fs.unlinkSync(alias);
      fs.rmdirSync(directory);
    }
  });

  it("holds the same output through collection across distinct managers and sources", async () => {
    let finishCollecting;
    provider.collectResult = () => new Promise((resolve) => (finishCollecting = resolve));
    const owner = run(first, firstSource);
    await started(owner);
    const queued = run(second, secondSource);
    owner.process.emit("close", 0, null);
    assert.equal(owner.state, "collecting");
    assert.equal(queued.state, "preparing");
    assert.equal(prepare.mock.callCount(), 1);
    finishCollecting();
    await owner.completion;
    await started(queued);
    queued.process.emit("close", 0, null);
    finishCollecting();
    await queued.completion;
    assert.equal(spawn.mock.callCount(), 2);
  });

  for (const phase of ["prepare", "collectResult"]) {
    it(`holds the output and graceful unload while cancelled ${phase} is still writing`, async () => {
      const { promise: entered, resolve: enter } = Promise.withResolvers();
      const { promise: writing, resolve: finishWriting } = Promise.withResolvers();
      const plan = { cmd: "compiler" };
      provider[phase] = ({ filePath }) => {
        if (filePath !== firstSource) return plan;
        enter();
        return writing.then(() => plan);
      };
      const owner = run(first, firstSource);
      if (phase === "collectResult") {
        await started(owner);
        owner.process.emit("close", 0, null);
      }
      await entered;
      owner.stop();
      assert.equal((await owner.completion).state, "cancelled");

      const contender = run(second, secondSource);
      const unload = new AbortController();
      let drained = false;
      const retirement = first.prepareToUnloadWindow(unload.signal).then(() => (drained = true));
      try {
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal(drained, false);
        assert.equal(contender.process, undefined);
      } finally {
        finishWriting();
        await retirement;
        unload.abort();
      }
      await started(contender);
      contender.process.emit("close", 0, null);
      assert.equal((await contender.completion).state, "passed");
    });
  }

  it("skips collection when an observer immediately cancels the collecting job", async (t) => {
    const collect = (provider.collectResult = t.mock.fn());
    const owner = run(first, firstSource);
    await started(owner);
    first.onDidChangeJob((job) => {
      if (job === owner && job.state === "collecting") job.stop();
    });
    owner.process.emit("close", 0, null);
    assert.equal((await owner.completion).state, "cancelled");
    assert.equal(collect.mock.callCount(), 0);
  });

  it("allows unrelated outputs while a cancelled waiter has a successor", async () => {
    provider.getExclusiveOutput = (filePath) =>
      filePath === secondSource ? secondSource.slice(0, -4) : sharedOutput;
    const owner = run(first, firstSource);
    await started(owner);
    const queued = run(second, firstSource);
    const independent = run(second, secondSource);
    await started(independent);
    assert.equal(queued.state, "preparing");
    queued.stop();
    const next = run(second, firstSource);
    await queued.completion;
    assert.equal(next.process, undefined);
    assert.equal(spawn.mock.callCount(), 2);
    owner.process.emit("close", 0, null);
    independent.process.emit("close", 0, null);
    await started(next);
    next.process.emit("close", 0, null);
    await Promise.all([owner.completion, independent.completion, next.completion]);
    assert.equal(spawn.mock.callCount(), 3);
  });

  it("allows shared reservations until a task needs the same output guard exclusively", async (t) => {
    const guard = path.join(__dirname, "compiler-output-guard");
    const shared = [{ path: guard, mode: "shared" }];
    const exclusive = [guard];
    let releaseFirst, releaseSecond;
    const firstLock = first.withOutputLocks(
      shared,
      () => new Promise((resolve) => (releaseFirst = resolve)),
    );
    const secondLock = second.withOutputLocks(
      [...shared, sharedOutput],
      () => new Promise((resolve) => (releaseSecond = resolve)),
    );
    await window.conditionPromise(
      () => Boolean(releaseFirst && releaseSecond),
      "the shared reservations to coexist",
    );
    const acquire = t.mock.fn();
    const waiter = second.withOutputLocks(exclusive, acquire);
    releaseFirst();
    await firstLock;
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(acquire.mock.callCount(), 0);
    releaseSecond();
    await secondLock;
    await waiter;
    assert.equal(acquire.mock.callCount(), 1);
  });

  it("releases a partially acquired set when its waiter is cancelled", async (t) => {
    const earlier = path.join(__dirname, "a-output");
    const later = path.join(__dirname, "z-output");
    let release;
    const hold = first.withOutputLocks(
      [later],
      () => new Promise((resolve) => (release = resolve)),
    );
    await window.conditionPromise(() => Boolean(release), "the later output to be held");
    const controller = new AbortController();
    const acquire = t.mock.fn();
    const cancelled = second.withOutputLocks([later, earlier], acquire, {
      signal: controller.signal,
    });
    const rejection = assert.rejects(cancelled);
    await new Promise((resolve) => setTimeout(resolve, 200));
    controller.abort();
    await rejection;
    await first.withOutputLocks([earlier], () => assert.equal(acquire.mock.callCount(), 0));
    release();
    await hold;
  });

  it("uses the described command after a queued execution acquires its reservations", async () => {
    let release, described;
    const hold = first.withOutputLocks(
      [sharedOutput],
      () => new Promise((resolve) => (release = resolve)),
    );
    await window.conditionPromise(() => Boolean(release), "the compiler output to be held");
    const args = ["original"];
    provider.describeExecution = () => {
      described = true;
      return { cmd: "original-compiler", args, outputLocks: [sharedOutput] };
    };
    prepare.mock.mockImplementation(
      (
        (value) => () =>
          value
      )({ cmd: "different-compiler" }),
    );
    const job = run(second, firstSource);
    await window.conditionPromise(() => described, "the command to be described");
    assert.equal(prepare.mock.callCount(), 0);
    args[0] = "changed";
    release();
    await hold;
    await started(job);
    assert.deepEqual(prepare.mock.calls.at(0).arguments[0].execution.args, ["original"]);
    assert.deepEqual(spawn.mock.calls.at(0).arguments.slice(0, 2), [
      "original-compiler",
      ["original"],
    ]);
    job.process.emit("close", 0, null);
    await job.completion;
  });

  it("reserves the same declared PDF across different providers without additional locks", async (t) => {
    const pdf = `${sharedOutput}.pdf`;
    provider.describeExecution = () => ({
      cmd: "compiler",
      cwd: __dirname,
      artifacts: [{ path: path.basename(pdf), kind: "pdf" }],
    });
    const secondPrepare = t.mock.fn();
    second.registerProvider({
      ...provider,
      id: "other-producer",
      prepare: secondPrepare,
      describeExecution: () => ({
        cmd: "compiler",
        artifacts: [{ path: pdf, kind: "pdf" }],
      }),
    });
    const owner = run(first, firstSource);
    await started(owner);
    const contender = second.run({ providerId: "other-producer", filePath: secondSource });
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(secondPrepare.mock.callCount(), 0);
    owner.process.emit("close", 0, null);
    await owner.completion;
    await started(contender);
    contender.process.emit("close", 0, null);
    await contender.completion;
  });

  it("blocks known artifact writers and manual operations behind an unknown-output writer", async (t) => {
    const pdf = `${sharedOutput}.pdf`;
    provider.describeExecution = ({ filePath }) =>
      filePath === firstSource
        ? { cmd: "compiler", outputLocks: [{ scope: "profile" }], artifactScope: "profile" }
        : { cmd: "compiler", artifacts: [{ path: pdf, kind: "pdf" }] };
    const unknown = run(first, firstSource);
    await started(unknown);
    const known = run(second, secondSource);
    const cleanup = t.mock.fn();
    const operation = second.withOutputLocks([`${sharedOutput}-other.pdf`], cleanup);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(known.process, undefined);
    assert.equal(cleanup.mock.callCount(), 0);
    unknown.process.emit("close", 0, null);
    await unknown.completion;
    await started(known);
    await operation;
    assert.ok(cleanup.mock.callCount() > 0);
    known.process.emit("close", 0, null);
    await known.completion;
  });

  it("retains reservations until execution cleanup has finished after cancellation", async (t) => {
    const { promise: entered, resolve: enter } = Promise.withResolvers();
    const { promise: cleanup, resolve: finishCleanup } = Promise.withResolvers();
    const plan = {
      cmd: "compiler",
      outputLocks: [sharedOutput],
      reportPath: `${sharedOutput}.json`,
    };
    provider.describeExecution = () => plan;
    const diagnosticPaths = (provider.getDiagnosticPaths = t.mock.fn());
    provider.retireExecution = ({ filePath, execution, plan }) => {
      if (filePath !== firstSource) return;
      assert.equal(execution.reportPath, `${sharedOutput}.json`);
      assert.equal(plan.cmd, "compiler");
      enter();
      return cleanup;
    };
    const owner = run(first, firstSource);
    await started(owner);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        diagnosticPaths.mock.calls,
        [firstSource, owner.plan],
      ),
    );
    owner.stop();
    assert.equal((await owner.completion).state, "cancelled");
    await entered;
    const contender = run(second, secondSource);
    const unload = new AbortController();
    let drained = false;
    const retirement = first.prepareToUnloadWindow(unload.signal).then(() => (drained = true));
    try {
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(contender.process, undefined);
      assert.equal(drained, false);
    } finally {
      finishCleanup();
      await retirement;
      unload.abort();
    }
    await started(contender);
    contender.process.emit("close", 0, null);
    await contender.completion;
  });

  it("publishes successful completion after execution cleanup settles", async () => {
    const { promise: entered, resolve: enter } = Promise.withResolvers();
    const { promise: cleanup, resolve: finishCleanup } = Promise.withResolvers();
    provider.retireExecution = () => {
      enter();
      return cleanup;
    };
    const job = run(first, firstSource);
    await started(job);
    job.process.emit("close", 0, null);
    await entered;
    assert.equal(job.state, "collecting");
    finishCleanup();
    assert.equal((await job.completion).state, "passed");
  });

  it("passes the compiler header to collection after the retained output has rolled over", async (t) => {
    lumine.config.set("tasks.maxOutputCharacters", 1024);
    try {
      provider.describeExecution = () => ({
        cmd: "compiler",
        outputLocks: [sharedOutput],
        captureOutputPrefix: true,
      });
      provider.collectResult = t.mock.fn();
      const job = run(first, firstSource);
      await started(job);
      first.append(job, "output layout report\n", "stdout");
      first.append(job, "tail\n".repeat(4096), "stdout");
      job.process.emit("close", 0, null);
      await job.completion;
      const { stdout, stdoutPrefix } = provider.collectResult.mock.calls.at(0).arguments[0];
      assert.ok(!stdout.includes("output layout report"));
      assert.equal(stdoutPrefix.startsWith("output layout report\n"), true);
      assert.equal(stdoutPrefix.length, 16_384);
    } finally {
      lumine.config.unset("tasks.maxOutputCharacters");
    }
  });

  it("shares physical artifact targets and writer activity across manager instances", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "tasks-artifact-index-"));
    const physical = path.join(directory, "physical");
    const alias = path.join(directory, "alias");
    fs.mkdirSync(physical);
    fs.symlinkSync(physical, alias, "junction");
    const pdf = path.join(physical, "published.pdf");
    const aliasPdf = path.join(alias, "published.pdf");
    const changes = [];
    const watch = second.observeArtifactActivity(aliasPdf, (writing) => changes.push(writing));
    try {
      await window.conditionPromise(() => changes.length === 1, "initial artifact activity");
      provider.describeExecution = () => ({
        cmd: "compiler",
        outputLocks: [physical],
        artifacts: [{ path: pdf, kind: "pdf" }],
      });
      const job = run(first, firstSource);
      await started(job);
      await window.conditionPromise(
        () => changes.includes(true),
        "artifact writer to be announced",
      );
      await first.artifactIndex.pendingWrites;
      assert.deepEqual(await second.findArtifactTarget(aliasPdf), {
        providerId: "compiler",
        filePath: firstSource,
      });
      job.process.emit("close", 0, null);
      await job.completion;
      await window.conditionPromise(() => changes.length === 3, "artifact writer to have retired");
      assert.deepEqual(changes, [false, true, false]);
    } finally {
      watch.dispose();
      fs.unlinkSync(alias);
      fs.rmdirSync(physical);
      fs.rmdirSync(directory);
    }
  });

  it("ends a pending output-lock operation when its manager is disposed", async (t) => {
    const { promise: acquired, resolve: acquire } = Promise.withResolvers();
    const { promise: held, resolve: release } = Promise.withResolvers();
    const holder = first.withOutputLocks([sharedOutput], () => {
      acquire();
      return held;
    });
    await acquired;
    const callback = t.mock.fn();
    const waiter = second.withOutputLocks([sharedOutput], callback).catch((error) => error);
    try {
      await new Promise((resolve) => setTimeout(resolve, 150));
      await second.dispose();
      const completed = await Promise.race([
        waiter,
        new Promise((resolve) => setTimeout(resolve, 300)),
      ]);
      assert.ok(completed?.message.includes("Tasks is shutting down"));
      assert.equal(callback.mock.callCount(), 0);
    } finally {
      release();
      await holder;
      await waiter;
    }
  });

  it("records the trigger, compiler PID and absolute paths after a successful spawn", async (t) => {
    prepare.mock.mockImplementation(
      (
        (value) => () =>
          value
      )({ cmd: "compiler", traceProcess: true }),
    );
    const trace = t.mock.method(console, "log", () => {});
    const job = run(first, firstSource, "save");
    await started(job);
    job.process.pid = 1234;
    job.process.emit("spawn");
    job.process.emit("close", 0, null);
    await job.completion;
    assert.equal(trace.mock.callCount(), 2);
    const [startEntry, finishEntry] = trace.mock.calls
      .map((call) => call.arguments)
      .map(([line]) => JSON.parse(line.slice("[Tasks] ".length)));
    const { time, ...start } = startEntry;
    assert.deepEqual(start, {
      event: "started",
      pid: 1234,
      rendererPid: process.pid,
      trigger: "save",
      input: firstSource,
      cwd: __dirname,
      outputDirectory: __dirname,
      outputName: "shared",
    });
    assert.deepEqual(finishEntry, { ...start, event: "finished", time: finishEntry.time });
    assert.ok(Date.parse(time) > 0);
    assert.ok(Date.parse(finishEntry.time) >= Date.parse(time));
    assert.ok(job.log.getText().includes(trace.mock.calls.at(0).arguments[0]));
  });
});
