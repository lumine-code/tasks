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

  beforeEach(() => {
    jasmine.useRealClock();
    const TaskManager = require("../lib/task-manager");
    first = new TaskManager();
    second = new TaskManager();
    prepare = jasmine.createSpy("prepare").and.returnValue({ cmd: "compiler" });
    provider = {
      id: "compiler",
      name: "Compiler",
      supports: () => true,
      getExclusiveOutput: () => sharedOutput,
      prepare,
    };
    first.registerProvider(provider);
    second.registerProvider(provider);
    spawn = jasmine.createSpy("spawn compiler fixture").and.callFake(() => {
      const child = new EventEmitter();
      child.kill = () => child.emit("close", null, "SIGTERM");
      return child;
    });
    const nativeSpawn = childProcess.spawn;
    spyOn(childProcess, "spawn").and.callFake((command, ...args) =>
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
    expect(first.run({ ...request, parameters: { args: ["duplicate"] } })).toBe(job);
    await started(job);
    expect(job.plan.args).toEqual(["initial"]);
    expect(prepare.calls.first().args[0].parameters).toEqual({ args: ["initial"] });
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
      const { physicalPath } = require("../lib/output-lease");
      expect(await physicalPath(path.join(alias, "result.pdf"))).toBe(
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
    expect(owner.state).toBe("collecting");
    expect(queued.state).toBe("preparing");
    expect(prepare).toHaveBeenCalledTimes(1);
    finishCollecting();
    await owner.completion;
    await started(queued);
    queued.process.emit("close", 0, null);
    finishCollecting();
    await queued.completion;
    expect(spawn).toHaveBeenCalledTimes(2);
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
      expect((await owner.completion).state).toBe("cancelled");

      const contender = run(second, secondSource);
      const unload = new AbortController();
      let drained = false;
      const retirement = first.prepareToUnloadWindow(unload.signal).then(() => (drained = true));
      try {
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(drained).toBeFalse();
        expect(contender.process).toBeUndefined();
      } finally {
        finishWriting();
        await retirement;
        unload.abort();
      }
      await started(contender);
      contender.process.emit("close", 0, null);
      expect((await contender.completion).state).toBe("passed");
    });
  }

  it("skips collection when an observer immediately cancels the collecting job", async () => {
    const collect = (provider.collectResult = jasmine.createSpy("collectResult"));
    const owner = run(first, firstSource);
    await started(owner);
    first.onDidChangeJob((job) => {
      if (job === owner && job.state === "collecting") job.stop();
    });
    owner.process.emit("close", 0, null);
    expect((await owner.completion).state).toBe("cancelled");
    expect(collect).not.toHaveBeenCalled();
  });

  it("allows unrelated outputs while a cancelled waiter has a successor", async () => {
    provider.getExclusiveOutput = (filePath) =>
      filePath === secondSource ? secondSource.slice(0, -4) : sharedOutput;
    const owner = run(first, firstSource);
    await started(owner);
    const queued = run(second, firstSource);
    const independent = run(second, secondSource);
    await started(independent);
    expect(queued.state).toBe("preparing");
    queued.stop();
    const next = run(second, firstSource);
    await queued.completion;
    expect(next.process).toBeUndefined();
    expect(spawn).toHaveBeenCalledTimes(2);
    owner.process.emit("close", 0, null);
    independent.process.emit("close", 0, null);
    await started(next);
    next.process.emit("close", 0, null);
    await Promise.all([owner.completion, independent.completion, next.completion]);
    expect(spawn).toHaveBeenCalledTimes(3);
  });

  it("allows shared reservations until a task needs the same output guard exclusively", async () => {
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
    const acquire = jasmine.createSpy("exclusive operation");
    const waiter = second.withOutputLocks(exclusive, acquire);
    releaseFirst();
    await firstLock;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(acquire).not.toHaveBeenCalled();
    releaseSecond();
    await secondLock;
    await waiter;
    expect(acquire).toHaveBeenCalledTimes(1);
  });

  it("releases a partially acquired set when its waiter is cancelled", async () => {
    const earlier = path.join(__dirname, "a-output");
    const later = path.join(__dirname, "z-output");
    let release;
    const hold = first.withOutputLocks(
      [later],
      () => new Promise((resolve) => (release = resolve)),
    );
    await window.conditionPromise(() => Boolean(release), "the later output to be held");
    const controller = new AbortController();
    const acquire = jasmine.createSpy("cancelled operation");
    const cancelled = second.withOutputLocks([later, earlier], acquire, {
      signal: controller.signal,
    });
    const rejection = expectAsync(cancelled).toBeRejected();
    await new Promise((resolve) => setTimeout(resolve, 200));
    controller.abort();
    await rejection;
    await first.withOutputLocks([earlier], () => expect(acquire).not.toHaveBeenCalled());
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
    prepare.and.returnValue({ cmd: "different-compiler" });
    const job = run(second, firstSource);
    await window.conditionPromise(() => described, "the command to be described");
    expect(prepare).not.toHaveBeenCalled();
    args[0] = "changed";
    release();
    await hold;
    await started(job);
    expect(prepare.calls.first().args[0].execution.args).toEqual(["original"]);
    expect(spawn.calls.first().args.slice(0, 2)).toEqual(["original-compiler", ["original"]]);
    job.process.emit("close", 0, null);
    await job.completion;
  });

  it("reserves the same declared PDF across different providers without additional locks", async () => {
    const pdf = `${sharedOutput}.pdf`;
    provider.describeExecution = () => ({
      cmd: "compiler",
      cwd: __dirname,
      artifacts: [{ path: path.basename(pdf), kind: "pdf" }],
    });
    const secondPrepare = jasmine.createSpy("prepare other producer");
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
    expect(secondPrepare).not.toHaveBeenCalled();
    owner.process.emit("close", 0, null);
    await owner.completion;
    await started(contender);
    contender.process.emit("close", 0, null);
    await contender.completion;
  });

  it("blocks known artifact writers and manual operations behind an unknown-output writer", async () => {
    const pdf = `${sharedOutput}.pdf`;
    provider.describeExecution = ({ filePath }) =>
      filePath === firstSource
        ? { cmd: "compiler", outputLocks: [{ scope: "profile" }], artifactScope: "profile" }
        : { cmd: "compiler", artifacts: [{ path: pdf, kind: "pdf" }] };
    const unknown = run(first, firstSource);
    await started(unknown);
    const known = run(second, secondSource);
    const cleanup = jasmine.createSpy("clean a different reserved output");
    const operation = second.withOutputLocks([`${sharedOutput}-other.pdf`], cleanup);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(known.process).toBeUndefined();
    expect(cleanup).not.toHaveBeenCalled();
    unknown.process.emit("close", 0, null);
    await unknown.completion;
    await started(known);
    await operation;
    expect(cleanup).toHaveBeenCalled();
    known.process.emit("close", 0, null);
    await known.completion;
  });

  it("retains reservations until execution cleanup has finished after cancellation", async () => {
    const { promise: entered, resolve: enter } = Promise.withResolvers();
    const { promise: cleanup, resolve: finishCleanup } = Promise.withResolvers();
    const plan = {
      cmd: "compiler",
      outputLocks: [sharedOutput],
      reportPath: `${sharedOutput}.json`,
    };
    provider.describeExecution = () => plan;
    const diagnosticPaths = (provider.getDiagnosticPaths = jasmine.createSpy("diagnostic paths"));
    provider.retireExecution = ({ filePath, execution, plan }) => {
      if (filePath !== firstSource) return;
      expect(execution.reportPath).toBe(`${sharedOutput}.json`);
      expect(plan.cmd).toBe("compiler");
      enter();
      return cleanup;
    };
    const owner = run(first, firstSource);
    await started(owner);
    expect(diagnosticPaths).toHaveBeenCalledWith(firstSource, owner.plan);
    owner.stop();
    expect((await owner.completion).state).toBe("cancelled");
    await entered;
    const contender = run(second, secondSource);
    const unload = new AbortController();
    let drained = false;
    const retirement = first.prepareToUnloadWindow(unload.signal).then(() => (drained = true));
    try {
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(contender.process).toBeUndefined();
      expect(drained).toBeFalse();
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
    expect(job.state).toBe("collecting");
    finishCleanup();
    expect((await job.completion).state).toBe("passed");
  });

  it("passes the compiler header to collection after the retained output has rolled over", async () => {
    lumine.config.set("tasks.maxOutputCharacters", 1024);
    try {
      provider.describeExecution = () => ({
        cmd: "compiler",
        outputLocks: [sharedOutput],
        captureOutputPrefix: true,
      });
      provider.collectResult = jasmine.createSpy("collecting compiler metadata");
      const job = run(first, firstSource);
      await started(job);
      first.append(job, "output layout report\n", "stdout");
      first.append(job, "tail\n".repeat(4096), "stdout");
      job.process.emit("close", 0, null);
      await job.completion;
      const { stdout, stdoutPrefix } = provider.collectResult.calls.first().args[0];
      expect(stdout).not.toContain("output layout report");
      expect(stdoutPrefix.startsWith("output layout report\n")).toBeTrue();
      expect(stdoutPrefix.length).toBe(16_384);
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
      expect(await second.findArtifactTarget(aliasPdf)).toEqual({
        providerId: "compiler",
        filePath: firstSource,
      });
      job.process.emit("close", 0, null);
      await job.completion;
      await window.conditionPromise(() => changes.length === 3, "artifact writer to have retired");
      expect(changes).toEqual([false, true, false]);
    } finally {
      watch.dispose();
      fs.unlinkSync(alias);
      fs.rmdirSync(physical);
      fs.rmdirSync(directory);
    }
  });

  it("ends a pending output-lock operation when its manager is disposed", async () => {
    const { promise: acquired, resolve: acquire } = Promise.withResolvers();
    const { promise: held, resolve: release } = Promise.withResolvers();
    const holder = first.withOutputLocks([sharedOutput], () => {
      acquire();
      return held;
    });
    await acquired;
    const callback = jasmine.createSpy("waiting callback");
    const waiter = second.withOutputLocks([sharedOutput], callback).catch((error) => error);
    try {
      await new Promise((resolve) => setTimeout(resolve, 150));
      await second.dispose();
      const completed = await Promise.race([
        waiter,
        new Promise((resolve) => setTimeout(resolve, 300)),
      ]);
      expect(completed?.message).toContain("Tasks is shutting down");
      expect(callback).not.toHaveBeenCalled();
    } finally {
      release();
      await holder;
      await waiter;
    }
  });

  it("records the trigger, compiler PID and absolute paths after a successful spawn", async () => {
    prepare.and.returnValue({ cmd: "compiler", traceProcess: true });
    const trace = spyOn(console, "log");
    const job = run(first, firstSource, "save");
    await started(job);
    job.process.pid = 1234;
    job.process.emit("spawn");
    job.process.emit("close", 0, null);
    await job.completion;
    expect(trace).toHaveBeenCalledTimes(2);
    const [startEntry, finishEntry] = trace.calls
      .allArgs()
      .map(([line]) => JSON.parse(line.slice("[Tasks] ".length)));
    const { time, ...start } = startEntry;
    expect(start).toEqual({
      event: "started",
      pid: 1234,
      rendererPid: process.pid,
      trigger: "save",
      input: firstSource,
      cwd: __dirname,
      outputDirectory: __dirname,
      outputName: "shared",
    });
    expect(finishEntry).toEqual({ ...start, event: "finished", time: finishEntry.time });
    expect(Date.parse(time)).toBeGreaterThan(0);
    expect(Date.parse(finishEntry.time)).toBeGreaterThanOrEqual(Date.parse(time));
    expect(job.log.getText()).toContain(trace.calls.first().args[0]);
  });
});
