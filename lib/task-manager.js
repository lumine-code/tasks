const path = require("node:path");
const childProcess = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");
const { setTimeout: delay } = require("node:timers/promises");
const { Emitter, Disposable, CompositeDisposable } = require("lumine");
const TaskOutput = require("./task-output");
const TaskSources = require("./task-sources");
const TaskObservation = require("./task-observation");

const ACTIVE_STATES = new Set(["preparing", "running", "collecting"]);
const canonical = (value) => {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};
const validPathString = (value) =>
  typeof value === "string" && value.trim().length > 0 && !value.includes("\0");

async function abortable(value, signal) {
  signal.throwIfAborted();
  let abort;
  const cancelled = new Promise((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([value, cancelled]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function terminateWindowsTree(pid) {
  return new Promise((resolve) => {
    let sweep;
    try {
      sweep = childProcess.spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
    } catch (error) {
      resolve(new Error(`Unable to terminate process tree ${pid}: ${error.message}`));
      return;
    }
    sweep.once("error", (error) => {
      resolve(new Error(`Unable to terminate process tree ${pid}: ${error.message}`));
    });
    sweep.once("close", (code, signal) => {
      resolve(
        code === 0
          ? null
          : new Error(
              `Unable to verify termination of process tree ${pid} (taskkill ${signal || code}).`,
            ),
      );
    });
  });
}

async function drainProcessGroup(group, verify) {
  try {
    process.kill(-group, "SIGKILL");
    if (!verify) return;
    // The OS can still be terminating group members after signaling succeeds.
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      process.kill(-group, 0);
      await delay(25);
    }
    return new Error(`Process group ${group} did not exit after cancellation.`);
  } catch (error) {
    if (verify && error.code !== "ESRCH") return error;
  }
}

class TaskManager {
  constructor() {
    this.emitter = new Emitter();
    this.providers = new Map();
    this.jobs = [];
    this.jobActions = new Map();
    this.latest = new Map();
    this.reports = new Map();
    this.observed = new Map();
    this.artifactTargets = new Map();
    this.outputOperations = new Set();
    this.targets = [];
    this.nextId = 0;
    this.destroyed = false;
    this.disposing = false;
  }

  onDidStartJob(callback) {
    return this.emitter.on("did-start-job", callback);
  }
  onDidChangeJob(callback) {
    return this.emitter.on("did-change-job", callback);
  }
  onDidFinishJob(callback) {
    return this.emitter.on("did-finish-job", callback);
  }
  onDidChangeObserved(callback) {
    return this.emitter.on("did-change-observed", callback);
  }
  onDidChangeProviders(callback) {
    return this.emitter.on("did-change-providers", callback);
  }
  onDidChangeTargets(callback) {
    return this.emitter.on("did-change-targets", callback);
  }
  onDidChangeArtifactTargets(callback) {
    return this.emitter.on("did-change-artifact-targets", callback);
  }

  associateArtifact(request, artifactPath) {
    if (
      this.destroyed ||
      this.disposing ||
      !request ||
      typeof request.providerId !== "string" ||
      !validPathString(request.filePath) ||
      !validPathString(artifactPath)
    )
      return false;
    const record = this.providers.get(request.providerId);
    if (!record || record.disposed) return false;
    const filePath = path.resolve(request.filePath);
    const outputPath = path.resolve(artifactPath);
    const key = canonical(outputPath);
    const previous = this.artifactTargets.get(key);
    if (previous?.record === record && canonical(previous.filePath) === canonical(filePath))
      return false;
    this.artifactTargets.set(key, {
      artifactPath: outputPath,
      providerId: request.providerId,
      filePath,
      record,
    });
    this.artifactTargetChanged(outputPath, { providerId: request.providerId, filePath });
    return true;
  }

  getArtifactTarget(artifactPath) {
    if (this.destroyed || this.disposing || !validPathString(artifactPath)) return null;
    const association = this.artifactTargets.get(canonical(artifactPath));
    if (
      !association ||
      association.record.disposed ||
      this.providers.get(association.providerId) !== association.record
    )
      return null;
    return { providerId: association.providerId, filePath: association.filePath };
  }

  artifactTargetChanged(artifactPath, target) {
    this.emitter.emit("did-change-artifact-targets", { artifactPath, target });
    lumine.commands.invalidateAvailability();
  }

  clearArtifactTargets(record = null) {
    for (const [key, association] of [...this.artifactTargets]) {
      if (
        (record && association.record !== record) ||
        this.artifactTargets.get(key) !== association
      )
        continue;
      this.artifactTargets.delete(key);
      this.artifactTargetChanged(association.artifactPath, null);
    }
  }

  associateJobArtifacts(job) {
    for (const artifact of job.artifacts) {
      if (!this.current(job) || this.providers.get(job.providerId) !== job.record) return;
      this.associateArtifact({ providerId: job.providerId, filePath: job.filePath }, artifact.path);
    }
  }

  getTargets() {
    return this.targets.slice();
  }
  setTargets(targets) {
    if (this.destroyed || this.disposing) return;
    const identities = new Set();
    for (const target of targets) {
      if (!target.id || identities.has(target.id))
        throw new Error("Tasks targets require unique identities.");
      identities.add(target.id);
    }
    this.targets = targets.slice();
    this.emitter.emit("did-change-targets", {
      targets: this.getTargets(),
    });
    lumine.commands.invalidateAvailability();
  }
  registerProvider(provider) {
    if (this.destroyed || this.disposing) return new Disposable();
    if (
      !provider ||
      typeof provider.id !== "string" ||
      !provider.id ||
      typeof provider.name !== "string" ||
      typeof provider.supports !== "function" ||
      typeof provider.prepare !== "function" ||
      (provider.observationMode != null && !["write", "content"].includes(provider.observationMode))
    )
      throw new TypeError("Invalid build provider.");
    if (this.providers.has(provider.id))
      throw new Error(`Tasks provider ${provider.id} is already registered.`);
    const record = { provider, disposed: false };
    this.providers.set(provider.id, record);
    this.emitter.emit("did-change-providers", { providerId: provider.id });
    return new Disposable(() => {
      if (record.disposed) return;
      this.clearObserved({ providerId: provider.id });
      record.disposed = true;
      if (this.providers.get(provider.id) === record) this.providers.delete(provider.id);
      for (const job of [...this.jobActions.keys()])
        if (job.record === record) this.clearActions(job);
      this.clearArtifactTargets(record);
      for (const job of this.getJobs({ activeOnly: true }))
        if (job.record === record) this.stopJob(job);
      for (const [key, report] of [...this.reports]) {
        if (report.job.record !== record || this.reports.get(key) !== report) continue;
        this.reports.delete(key);
        const hadMessages = report.messages.length > 0;
        report.messages = [];
        report.sources?.dispose();
        if (hadMessages) this.changed(report.job);
      }
      if (!this.destroyed) this.emitter.emit("did-change-providers", { providerId: provider.id });
    });
  }

  resolve(providerId, filePath) {
    const record = this.providers.get(providerId);
    if (!record || record.disposed || !filePath) return null;
    const absolute = path.resolve(filePath);
    if (!record.provider.supports(absolute)) return null;
    return path.resolve(record.provider.resolve?.(absolute) || absolute);
  }

  key(providerId, filePath) {
    return JSON.stringify([providerId, canonical(filePath)]);
  }

  getJob({ providerId, filePath }) {
    return filePath ? (this.latest.get(this.key(providerId, filePath)) ?? null) : null;
  }

  getJobs({ providerId, filePath, activeOnly = false } = {}) {
    return this.jobs.filter(
      (job) =>
        (!providerId || job.providerId === providerId) &&
        (!filePath || canonical(job.filePath) === canonical(filePath)) &&
        (!activeOnly || ACTIVE_STATES.has(job.state)),
    );
  }

  getLogs() {
    return this.getJobs().slice().reverse();
  }

  setActions(job, actions = []) {
    if (!Array.isArray(actions)) throw new TypeError("Task actions must be an array.");
    const ids = new Set();
    const entries = Array.from(actions, (action) => {
      if (
        !action ||
        typeof action.id !== "string" ||
        !action.id.trim() ||
        ids.has(action.id) ||
        typeof action.label !== "string" ||
        !action.label.trim() ||
        typeof action.run !== "function" ||
        (action.description != null && typeof action.description !== "string")
      )
        throw new TypeError("Task actions require unique IDs, labels and run callbacks.");
      ids.add(action.id);
      return {
        id: action.id,
        label: action.label,
        ...(action.description != null ? { description: action.description } : {}),
        run: action.run,
      };
    });
    this.clearActions(job);
    if (entries.length)
      this.jobActions.set(job, {
        entries,
        controller: new AbortController(),
        running: new Set(),
      });
  }

  actionRecord(job) {
    if (
      this.destroyed ||
      this.disposing ||
      !job ||
      ACTIVE_STATES.has(job.state) ||
      !this.jobs.includes(job) ||
      job.log.destroyed ||
      job.record.disposed ||
      this.providers.get(job.providerId) !== job.record
    )
      return null;
    return this.jobActions.get(job) || null;
  }

  getActions(job) {
    return (this.actionRecord(job)?.entries || []).map(({ run: _run, ...metadata }) => metadata);
  }

  async runAction(job, id) {
    const record = this.actionRecord(job);
    const action = record?.entries.find((entry) => entry.id === id);
    if (!action || record.running.has(id)) return false;
    record.running.add(id);
    const { signal } = record.controller;
    try {
      const result = await abortable(
        Promise.resolve().then(() => {
          signal.throwIfAborted();
          return action.run(job, signal);
        }),
        signal,
      );
      return this.actionRecord(job) === record && result !== false;
    } catch (error) {
      if (this.actionRecord(job) === record)
        lumine.notifications.addError(`Unable to run task action: ${action.label}`, {
          detail: error?.message || String(error),
        });
      return false;
    } finally {
      record.running.delete(id);
    }
  }

  clearActions(job) {
    const record = this.jobActions.get(job);
    if (!record) return;
    this.jobActions.delete(job);
    record.controller.abort();
  }

  run({ providerId, filePath, reason = "manual" }) {
    if (this.destroyed || this.disposing || this.windowUnloadSignal) return null;
    const record = this.providers.get(providerId);
    const resolved = this.resolve(providerId, filePath);
    if (
      !resolved ||
      this.destroyed ||
      this.disposing ||
      this.windowUnloadSignal ||
      this.providers.get(providerId) !== record
    )
      return null;
    const key = this.key(providerId, resolved);
    const previous = this.latest.get(key);
    if (
      previous &&
      previous.record === record &&
      !previous.controller.signal.aborted &&
      ACTIVE_STATES.has(previous.state)
    ) {
      if (reason === "save") previous.rerun = true;
      return previous;
    }
    const controller = new AbortController();
    let complete;
    const job = {
      id: `tasks-${++this.nextId}`,
      targetId: key,
      providerId,
      filePath: resolved,
      reason,
      name: record.provider.name,
      source: this.targets.find((target) => target.id === key)?.source || resolved,
      state: "preparing",
      startedAt: Date.now(),
      finishedAt: null,
      elapsedTime: 0,
      stdout: "",
      stderr: "",
      diagnostics: [],
      artifacts: [],
      code: null,
      signal: null,
      error: null,
      outputTruncated: false,
      log: new TaskOutput(),
      completion: new Promise((resolve) => {
        complete = resolve;
      }),
      stop: () => this.stopJob(job),
    };
    Object.defineProperties(job, {
      controller: { value: controller },
      complete: { value: complete },
      record: { value: record },
    });
    this.jobs.push(job);
    this.latest.set(key, job);
    this.reports.get(key)?.sources?.dispose();
    this.reports.set(key, { job, messages: [], sources: null });
    job.log.start(job.name);
    this.changed(job);
    Promise.resolve()
      .then(() => this.execute(job))
      .catch((error) => this.finish(job, { error }));
    this.prune();
    return job;
  }

  current(job) {
    return (
      !this.destroyed &&
      !job.record.disposed &&
      !job.controller.signal.aborted &&
      !job.finishedAt &&
      this.latest.get(this.key(job.providerId, job.filePath)) === job
    );
  }

  changed(job) {
    if (this.destroyed) return;
    job.elapsedTime = (job.finishedAt || Date.now()) - job.startedAt;
    this.emitter.emit("did-change-job", job);
    lumine.commands.invalidateAvailability();
  }

  normalizeArtifacts(artifacts, job, cwd) {
    return (artifacts || []).map((artifact) => {
      if (!artifact || typeof artifact.path !== "string" || typeof artifact.kind !== "string")
        throw new TypeError("Tasks artifacts require path and kind.");
      return {
        ...artifact,
        path: path.resolve(cwd, artifact.path),
        sourcePath: artifact.sourcePath || job.filePath,
      };
    });
  }

  sourcePaths(job, diagnostics = []) {
    return [
      job.filePath,
      ...(job.record.provider.getDiagnosticPaths?.(job.filePath) || []),
      ...diagnostics.map((message) => message.location?.file),
    ];
  }

  async trackSources(job) {
    const report = this.reports.get(job.targetId);
    if (!report || report.job !== job || !this.current(job)) return;
    const sources = new TaskSources(
      () => {
        if (this.destroyed || this.reports.get(job.targetId) !== report) return;
        report.messages = [];
        this.changed(job);
      },
      (error) => {
        if (this.destroyed || this.disposing || this.reports.get(job.targetId) !== report) return;
        lumine.notifications.addError("Unable to track task sources.", { detail: error.message });
      },
    );
    report.sources = sources;
    const paths = this.sourcePaths(job);
    if (!this.current(job)) return sources.dispose();
    await abortable(sources.add(paths), job.controller.signal);
  }

  async commandOutputLocks(plan, signal) {
    const outputs = [];
    for (const record of [...this.providers.values()]) {
      if (record.disposed || !record.provider.getCommandOutputLocks) continue;
      const locks = await record.provider.getCommandOutputLocks(plan, signal);
      signal.throwIfAborted();
      if (locks) outputs.push(...locks);
    }
    return outputs;
  }

  async withOutputLocks(outputs, callback, { signal = new AbortController().signal } = {}) {
    if (this.destroyed || this.disposing || this.windowUnloadSignal)
      throw new Error("Tasks is shutting down.");
    const lease = await require("./output-lease").acquireOutputLocks(outputs, signal);
    const operation = Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        if (this.destroyed || this.disposing || this.windowUnloadSignal)
          throw new Error("Tasks is shutting down.");
        return callback();
      })
      .finally(() => {
        this.outputOperations.delete(operation);
        lease.release();
      });
    this.outputOperations.add(operation);
    return operation;
  }

  async execute(job) {
    if (!this.current(job)) return;
    const { provider } = job.record;
    const { signal } = job.controller;
    const exclusiveOutput = provider.getExclusiveOutput?.(job.filePath);
    const outputs = provider.getOutputLocks
      ? await abortable(provider.getOutputLocks(job.filePath, signal), signal)
      : [];
    if (!this.current(job)) return;
    if (exclusiveOutput != null || outputs?.length) {
      const { acquireOutputLocks, physicalPath } = require("./output-lease");
      if (exclusiveOutput != null) job.exclusiveOutputPath = await physicalPath(exclusiveOutput);
      const lease = await acquireOutputLocks(
        [...(outputs || []), ...(exclusiveOutput == null ? [] : [exclusiveOutput])],
        signal,
      );
      if (!this.current(job)) {
        lease.release();
        return;
      }
      job.outputLease = lease;
      job.hasExclusiveOutputs = true;
    }
    await this.acknowledgeObservation(job);
    if (!this.current(job)) return;
    const plan = await abortable(
      job.record.provider.prepare(
        { filePath: job.filePath, reason: job.reason },
        job.controller.signal,
      ),
      job.controller.signal,
    );
    if (!this.current(job)) return;
    if (
      !plan ||
      typeof plan.cmd !== "string" ||
      !plan.cmd ||
      (plan.args != null &&
        (!Array.isArray(plan.args) || plan.args.some((argument) => typeof argument !== "string")))
    )
      throw new TypeError("A build plan requires cmd and an array of string args.");
    const cwd = path.resolve(plan.cwd || path.dirname(job.filePath));
    job.plan = { ...plan, cwd, args: plan.args || [], exclusiveOutput };
    // Preparation may save source editors. Arm and snapshot their resulting
    // on-disk contents before the compiler can read them.
    await this.trackSources(job);
    if (!this.current(job)) return;
    await this.acknowledgeObservation(job);
    if (!this.current(job)) return;
    job.name = plan.name || job.name;
    job.log.targetName = job.name;
    job.artifacts = this.normalizeArtifacts(plan.artifacts, job, cwd);
    this.associateJobArtifacts(job);
    if (!this.current(job)) return;
    this.emitter.emit("did-start-job", job);
    if (!this.current(job)) return;
    job.state = "running";
    job.log.append(`> ${plan.cmd} ${job.plan.args.join(" ")}\n`, "command");
    this.changed(job);
    if (!this.current(job)) return;
    const stdout = new StringDecoder("utf8");
    const stderr = new StringDecoder("utf8");
    let child;
    try {
      child = childProcess.spawn(plan.cmd, job.plan.args, {
        cwd,
        env: { ...process.env, ...plan.env },
        shell: Boolean(plan.shell),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
      });
    } catch (error) {
      return this.finish(job, { error });
    }
    job.process = child;
    if (job.hasExclusiveOutputs || plan.traceProcess) {
      child.once("spawn", () => {
        job.processTrace = {
          pid: child.pid,
          rendererPid: process.pid,
          trigger: job.reason,
          input: job.filePath,
          cwd,
          ...(exclusiveOutput && {
            outputDirectory: path.dirname(exclusiveOutput),
            outputName: path.basename(exclusiveOutput),
          }),
        };
        this.traceProcess(job, "started");
      });
    }
    child.on("error", (error) => {
      job.processError = error;
    });
    child.stdout?.on("data", (data) => {
      if (this.current(job)) this.append(job, stdout.write(data), "stdout");
    });
    child.stderr?.on("data", (data) => {
      if (this.current(job)) this.append(job, stderr.write(data), "stderr");
    });
    child.once("close", async (code, signal) => {
      job.processClosed = true;
      clearTimeout(job.killTimer);
      if (job.termination) await job.termination;
      if (job.terminationGroup) {
        // A group can outlive its leader. Drain it before finishing the job.
        job.terminationError = await drainProcessGroup(
          job.terminationGroup,
          Boolean(job.outputLease || job.plan.exclusiveOutput),
        );
      }
      this.append(job, stdout.end(), "stdout");
      this.append(job, stderr.end(), "stderr");
      this.finish(job, { code, signal, error: job.terminationError || job.processError });
    });
    if (!this.current(job)) this.killTree(job);
  }

  append(job, text, stream) {
    if (!text || job.finishedAt || this.destroyed) return;
    const limit = lumine.config.get("tasks.maxOutputCharacters") || 2000000;
    const combined = job[stream] + text;
    job.outputTruncated ||= combined.length > limit;
    job[stream] = combined.slice(-limit);
    job.log.append(text, stream);
    this.changed(job);
  }

  traceProcess(job, event) {
    const line = `[Tasks] ${JSON.stringify({
      event,
      time: new Date().toISOString(),
      ...job.processTrace,
    })}`;
    job.log.append(line + "\n", "command");
    if (job.plan.traceProcess) console.log(line);
  }

  async finish(job, { code = null, signal = null, error = null } = {}) {
    if (job.finishedAt || job.finishing) return;
    job.finishing = true;
    clearTimeout(job.killTimer);
    job.process = null;
    job.code = code;
    job.signal = signal;
    job.error = error;
    if (job.plan && this.current(job)) {
      job.state = "collecting";
      this.changed(job);
      try {
        const result = await abortable(
          job.record.provider.collectResult?.(
            {
              job,
              filePath: job.filePath,
              plan: job.plan,
              stdout: job.stdout,
              stderr: job.stderr,
              code,
              signal,
              error,
            },
            job.controller.signal,
          ),
          job.controller.signal,
        );
        if (this.current(job) && result) {
          job.diagnostics = result.diagnostics || [];
          const report = this.reports.get(job.targetId);
          const paths = this.sourcePaths(job, job.diagnostics);
          if (this.current(job) && report?.job === job && report.sources) {
            await abortable(report.sources.add(paths), job.controller.signal);
            const valid = await abortable(report.sources.verify(), job.controller.signal);
            if (this.current(job) && this.reports.get(job.targetId) === report && valid)
              report.messages = job.diagnostics;
          }
          if (this.current(job)) {
            if (result.artifacts)
              job.artifacts = this.normalizeArtifacts(result.artifacts, job, job.plan.cwd);
            this.associateJobArtifacts(job);
            if (result.failed) job.resultFailed = true;
            if (this.current(job)) this.setActions(job, result.actions);
          }
        }
      } catch (collectionError) {
        if (this.current(job)) job.error = collectionError;
      }
    }
    const cancelled = job.controller.signal.aborted || job.record.disposed || this.destroyed;
    job.state = cancelled
      ? "cancelled"
      : job.error || job.resultFailed || (code != null && code !== 0)
        ? "failed"
        : signal
          ? "cancelled"
          : "passed";
    if (cancelled) job.diagnostics = [];
    const report = this.reports.get(job.targetId);
    if (report?.job === job && (cancelled || !report.messages.length)) {
      report.messages = [];
      report.sources?.dispose();
    }
    if (job.error) job.log.append(`${job.error.message}\n`, "stderr");
    if (job.outputLease && job.terminationError)
      this.unverifiedTermination ??= job.terminationError;
    job.outputLease?.release(job.terminationError);
    job.outputLease = null;
    if (job.processTrace) {
      this.traceProcess(job, job.terminationError ? "stop-unverified" : "finished");
    }
    job.finishedAt = Date.now();
    job.elapsedTime = job.finishedAt - job.startedAt;
    job.log.finish(job.state === "cancelled" ? "stopped" : job.state, {
      code,
      signal,
      error: job.error,
    });
    job.complete(job);
    if (!this.destroyed) {
      this.changed(job);
      this.emitter.emit("did-finish-job", job);
      if (
        (!cancelled || job.processClosed) &&
        !job.terminationError &&
        this.latest.get(job.targetId) === job &&
        this.providers.get(job.providerId) === job.record
      )
        this.refreshObservation(job.providerId, job.filePath);
    }
    if (
      job.rerun &&
      !cancelled &&
      !this.destroyed &&
      this.providers.get(job.providerId) === job.record &&
      this.latest.get(this.key(job.providerId, job.filePath)) === job &&
      this.automaticAllowed(job.providerId, job.filePath)
    )
      this.run({ providerId: job.providerId, filePath: job.filePath, reason: "save" });
    this.prune();
  }

  stopJob(job) {
    if (!job || !ACTIVE_STATES.has(job.state) || job.controller.signal.aborted) return false;
    job.rerun = false;
    const entry = this.observed.get(job.targetId);
    if (entry && this.providers.get(job.providerId) === job.record) {
      entry.observation.discardChanges();
    }
    job.controller.abort();
    if (job.process) {
      if (!job.processClosed) this.killTree(job);
    } else if (!job.finishing) this.finish(job);
    this.changed(job);
    return true;
  }

  killTree(job) {
    const child = job.process;
    if (!child || job.termination || job.killTimer) return;
    if (process.platform === "win32" && child.pid) {
      // Killing the leader first makes its descendants invisible to taskkill.
      job.termination = terminateWindowsTree(child.pid).then((error) => {
        if (!error) return;
        if (job.outputLease || job.plan.exclusiveOutput) job.terminationError = error;
        if (!job.processClosed && child.exitCode == null && child.signalCode == null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // The leader may have exited while the sweep was running.
          }
        }
      });
      return;
    }
    if (process.platform !== "win32" && child.pid) {
      job.terminationGroup = child.pid;
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        child.kill("SIGTERM");
      }
    } else {
      child.kill("SIGTERM");
    }
    if (job.processClosed) return;
    job.killTimer = setTimeout(() => {
      if (job.processClosed) return;
      if (job.terminationGroup) {
        try {
          process.kill(-job.terminationGroup, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      } else child.kill("SIGKILL");
    }, 2000);
    job.killTimer.unref?.();
  }

  stop(request) {
    return this.stopJob(this.getJob(request));
  }
  stopAll({ providerId } = {}) {
    return this.getJobs({ providerId, activeOnly: true }).filter((job) => this.stopJob(job)).length;
  }

  getMessages({ providerId, filePath } = {}) {
    return [...this.reports.values()]
      .filter(
        ({ job }) =>
          (!providerId || job.providerId === providerId) &&
          (!filePath || canonical(job.filePath) === canonical(filePath)),
      )
      .flatMap((report) => report.messages);
  }

  clearMessages({ providerId, filePath } = {}) {
    for (const report of this.reports.values()) {
      const { job } = report;
      if (providerId && job.providerId !== providerId) continue;
      if (
        filePath &&
        canonical(job.filePath) !== canonical(this.resolve(job.providerId, filePath) || filePath)
      )
        continue;
      if (report.messages.length) {
        report.messages = [];
        if (!ACTIVE_STATES.has(job.state)) report.sources?.dispose();
        this.changed(job);
      }
    }
  }

  getArtifacts(filePath) {
    return [...this.latest.values()]
      .filter(
        (job) =>
          canonical(job.filePath) === canonical(this.resolve(job.providerId, filePath) || filePath),
      )
      .flatMap((job) => job.artifacts);
  }

  automaticAllowed(providerId, filePath) {
    const rootPath = this.resolve(providerId, filePath) || filePath;
    let hasOpenEditor = false;
    for (const editor of lumine.workspace.getTextEditors()) {
      if (editor.isDestroyed()) continue;
      const candidate = editor.getPath();
      if (
        !candidate ||
        canonical(this.resolve(providerId, candidate) || candidate) !== canonical(rootPath)
      )
        continue;
      if (editor.getGrammar() === lumine.grammars.nullGrammar) return false;
      hasOpenEditor = true;
    }
    return (
      hasOpenEditor ||
      lumine.grammars.getGrammarScore(lumine.grammars.nullGrammar, rootPath, "") <= 0
    );
  }

  setObserved({ providerId, filePath, observationMode }, enabled) {
    const resolved = enabled ? this.resolve(providerId, filePath) : path.resolve(filePath);
    if (!resolved || this.destroyed || (enabled && this.disposing)) return false;
    const key = this.key(providerId, resolved);
    const previous = this.observed.get(key);
    if (!enabled) {
      if (!previous) return false;
      this.observed.delete(key);
      previous.subscriptions.dispose();
      const job = this.getJob({ providerId, filePath: resolved });
      if (job) job.rerun = false;
    } else {
      const mode =
        observationMode ??
        previous?.observationMode ??
        this.providers.get(providerId).provider.observationMode ??
        "write";
      if (!["write", "content"].includes(mode))
        throw new TypeError("An observed task's observationMode must be write or content.");
      if (previous?.observationMode === mode) return false;
      const entry = {
        providerId,
        filePath: resolved,
        observationMode: mode,
        subscriptions: new CompositeDisposable(),
      };
      this.observed.set(key, entry);
      try {
        this.observeSource(entry);
      } catch (error) {
        if (previous) this.observed.set(key, previous);
        else this.observed.delete(key);
        entry.subscriptions.dispose();
        throw error;
      }
      previous?.subscriptions.dispose();
    }
    this.emitter.emit("did-change-observed", { providerId, filePath: resolved, enabled });
    lumine.commands.invalidateAvailability();
    return true;
  }

  observeSource(entry) {
    if (!this.providers.has(entry.providerId)) return;
    if (!entry.observation) {
      entry.observation = new TaskObservation(
        entry.filePath,
        () => this.checkObservation(entry),
        (error) =>
          lumine.notifications.addError("Unable to observe build source.", {
            detail: error.message,
          }),
        entry.observationMode,
      );
      entry.subscriptions.add(entry.observation);
    }
  }

  async acknowledgeObservation(job) {
    const entry = this.observed.get(this.key(job.providerId, job.filePath));
    if (!entry) return;
    await abortable(entry.observation.acknowledge(), job.controller.signal);
  }

  async checkObservation(entry) {
    const observation = entry.observation;
    const current = () =>
      !this.destroyed &&
      !this.disposing &&
      entry.observation === observation &&
      this.observed.get(this.key(entry.providerId, entry.filePath)) === entry;
    try {
      if (!current() || !(await observation.hasChanges()) || !current()) return;
      const job = this.getJob(entry);
      if (job && ACTIVE_STATES.has(job.state)) return;
      if (this.automaticAllowed(entry.providerId, entry.filePath))
        this.run({ providerId: entry.providerId, filePath: entry.filePath, reason: "save" });
    } catch (error) {
      if (current())
        lumine.notifications.addError("Unable to check observed task source.", {
          detail: error?.message || String(error),
        });
    }
  }

  refreshObservation(providerId, filePath) {
    const entry = this.observed.get(this.key(providerId, filePath));
    if (entry) {
      try {
        entry.observation.requestCheck();
        this.checkObservation(entry);
      } catch (error) {
        lumine.notifications.addError("Unable to refresh build sources.", {
          detail: error.message,
        });
      }
    }
  }

  getObserved({ providerId } = {}) {
    return [...this.observed.values()]
      .filter((entry) => !providerId || entry.providerId === providerId)
      .map(({ providerId, filePath }) => ({ providerId, filePath }));
  }

  clearObserved({ providerId } = {}) {
    for (const entry of [...this.observed.values()]) {
      if (providerId && entry.providerId !== providerId) continue;
      this.setObserved(entry, false);
    }
  }

  reconcileEditor(editor) {
    const filePath = editor.getPath();
    if (!filePath || editor.getGrammar() !== lumine.grammars.nullGrammar) return;
    for (const job of this.getJobs({ activeOnly: true })) {
      const resolved = this.resolve(job.providerId, filePath) || filePath;
      if (canonical(resolved) === canonical(job.filePath) && this.getJob(job) === job)
        this.stopJob(job);
    }
  }

  removeLog(id) {
    const job = this.jobs.find((candidate) => candidate.id === id);
    if (!job || ACTIVE_STATES.has(job.state)) return false;
    this.jobs.splice(this.jobs.indexOf(job), 1);
    this.clearActions(job);
    job.log.destroy();
    job.stdout = job.stderr = "";
    this.changed(job);
    return true;
  }

  prune() {
    const limit = lumine.config.get("tasks.maxHistory") || 50;
    const finished = this.jobs.filter((job) => !ACTIVE_STATES.has(job.state));
    for (const job of finished.slice(0, Math.max(0, finished.length - limit)))
      this.removeLog(job.id);
  }

  async prepareToUnloadWindow(signal) {
    signal.throwIfAborted();
    this.windowUnloadSignal = signal;
    signal.addEventListener(
      "abort",
      () => {
        if (this.windowUnloadSignal !== signal) return;
        this.windowUnloadSignal = null;
        if (!this.destroyed)
          for (const { providerId, filePath } of this.observed.values())
            this.refreshObservation(providerId, filePath);
      },
      { once: true },
    );
    const jobs = this.getJobs({ activeOnly: true }).filter(
      (job) =>
        job.outputLease ||
        (!job.plan &&
          (job.record.provider.getExclusiveOutput || job.record.provider.getOutputLocks)),
    );
    for (const job of jobs) this.stopJob(job);
    await Promise.allSettled([...jobs.map((job) => job.completion), ...this.outputOperations]);
    signal.throwIfAborted();
    if (this.unverifiedTermination) throw this.unverifiedTermination;
  }

  dispose() {
    if (this.destroyed || this.disposing) return this.disposal;
    this.disposing = true;
    this.disposal = Promise.allSettled([
      ...this.getJobs({ activeOnly: true })
        .filter((job) => job.outputLease)
        .map((job) => job.completion),
      ...this.outputOperations,
    ]);
    for (const job of [...this.jobActions.keys()]) this.clearActions(job);
    for (const report of this.reports.values()) report.sources?.dispose();
    this.reports.clear();
    this.clearArtifactTargets();
    this.clearObserved();
    this.stopAll();
    this.destroyed = true;
    for (const record of this.providers.values()) record.disposed = true;
    this.providers.clear();
    for (const job of this.jobs) job.log.destroy();
    this.jobs.length = 0;
    this.latest.clear();
    this.targets = [];
    this.emitter.dispose();
    return this.disposal;
  }
}

TaskManager.ACTIVE_STATES = ACTIVE_STATES;
module.exports = TaskManager;
