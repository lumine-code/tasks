# tasks

Run document and project tasks with shared process control, diagnostics and retained logs.

| Metadata    | Value                               |
| ----------- | ----------------------------------- |
| Version     | `1.0.0`                             |
| Provided by | Task manager packages               |
| Consumed by | Document tools and artifact viewers |
| Owner       | `tasks`                             |

## Registration

Consumers declare `tasks` in `consumedServices` at `^1.0.0`. Tool packages register a provider through the service and return its registration from their consumer callback. A provider describes a document and interprets its results; the task manager owns processes, cancellation, observations, diagnostics and logs.

## Contract

```ts
type JobState = "preparing" | "running" | "collecting" | "passed" | "failed" | "cancelled";
type JobRequest = {
  providerId: string;
  filePath: string;
  reason?: string;
  resolved?: boolean;
  parameters?: unknown;
};
type ProviderFilter = { providerId?: string };
type DocumentFilter = ProviderFilter & { filePath?: string };
type ArtifactTarget = { providerId: string; filePath: string };
type ObservationMode = "write" | "content";
type OutputLock =
  | string
  | { path: string; mode: "exclusive" | "shared" }
  | { scope: "profile"; mode?: "exclusive" | "shared"; path?: string };

interface TaskService {
  readonly supportsExecutionRetirement?: boolean;
  readonly supportsExecutionParameters?: boolean;
  registerProvider(provider: TaskProvider): Disposable;
  resolve(providerId: string, filePath: string): string | null;
  run(request: JobRequest): Job | null;
  getTargets(): Target[];
  getJob(request: { providerId: string; filePath: string }): Job | null;
  getJobs(filter?: DocumentFilter & { activeOnly?: boolean }): Job[];
  getLogs(): Job[];
  getActions(job: Job): TaskActionInfo[];
  runAction(job: Job, id: string): Promise<boolean>;
  stop(request: { providerId: string; filePath: string }): boolean;
  stopAll(filter?: ProviderFilter): number;
  withOutputLocks<T>(
    outputs: OutputLock[],
    callback: () => T | Promise<T>,
    options?: { signal: AbortSignal },
  ): Promise<T>;
  removeLog(id: string): boolean;
  getMessages(filter?: DocumentFilter): Diagnostic[];
  clearMessages(filter?: DocumentFilter): void;
  getArtifacts(filePath: string): Artifact[];
  associateArtifact(target: ArtifactTarget, artifactPath: string): boolean;
  getArtifactTarget(artifactPath: string): ArtifactTarget | null;
  findArtifactTarget(
    artifactPath: string,
    options?: { signal: AbortSignal },
  ): Promise<ArtifactTarget | null>;
  observeArtifactActivity(artifactPath: string, callback: (writing: boolean) => void): Disposable;
  setObserved(
    request: {
      providerId: string;
      filePath: string;
      observationMode?: ObservationMode;
      resolved?: boolean;
    },
    enabled: boolean,
  ): boolean;
  getObserved(filter?: ProviderFilter): Array<{ providerId: string; filePath: string }>;
  clearObserved(filter?: ProviderFilter): void;
  onDidStartJob(callback: (job: Job) => void): Disposable;
  onDidChangeJob(callback: (job: Job) => void, options?: { includeOutput?: boolean }): Disposable;
  onDidFinishJob(callback: (job: Job) => void): Disposable;
  onDidChangeTargets(callback: (change: { targets: Target[] }) => void): Disposable;
  onDidChangeArtifactTargets(
    callback: (change: { artifactPath: string; target: ArtifactTarget | null }) => void,
  ): Disposable;
  onDidChangeProviders(callback: (change: { providerId: string }) => void): Disposable;
  onDidChangeObserved(
    callback: (change: { providerId: string; filePath: string; enabled: boolean }) => void,
  ): Disposable;
}

interface TaskProvider {
  id: string;
  name: string;
  supports(filePath: string): boolean;
  resolve?(filePath: string): string;
  resolveAsync?(filePath: string, signal: AbortSignal): Promise<string | null>;
  describeExecution?(
    request: { filePath: string; reason: string; parameters?: unknown },
    signal: AbortSignal,
  ): TaskExecution | Promise<TaskExecution>;
  getExclusiveOutput?(filePath: string): string | null;
  getOutputLocks?(filePath: string, signal: AbortSignal): OutputLock[] | Promise<OutputLock[]>;
  getCommandOutputLocks?(plan: TaskPlan, signal: AbortSignal): OutputLock[] | Promise<OutputLock[]>;
  getDiagnosticPaths?(filePath: string, plan: TaskPlan): string[];
  observationMode?: ObservationMode;
  prepare?(
    request: {
      filePath: string;
      reason: string;
      execution?: Readonly<TaskExecution>;
      parameters?: unknown;
    },
    signal: AbortSignal,
  ): Partial<TaskPlan> | null | Promise<Partial<TaskPlan> | null>;
  collectResult?(
    result: {
      job: Job;
      filePath: string;
      plan: TaskPlan;
      stdout: string;
      stdoutPrefix?: string;
      stderr: string;
      code: number | null;
      signal: string | null;
      error: Error | null;
    },
    signal: AbortSignal,
  ): TaskResult | Promise<TaskResult>;
  retireExecution?(request: {
    job: Job;
    filePath: string;
    reason: string;
    execution: Readonly<TaskExecution> | null;
    plan: TaskPlan | null;
  }): void | Promise<void>;
}

interface TaskPlan {
  cmd: string;
  name?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  shell?: boolean;
  traceProcess?: boolean;
  captureOutputPrefix?: boolean;
  artifacts?: Artifact[];
}

interface TaskExecution extends TaskPlan {
  exclusiveOutput?: string;
  outputLocks?: OutputLock[];
  artifactScope?: "profile";
}

interface TaskResult {
  diagnostics?: Diagnostic[];
  artifacts?: Artifact[];
  failed?: boolean;
  actions?: TaskAction[];
}

interface TaskActionInfo {
  id: string;
  label: string;
  description?: string;
}

interface TaskAction extends TaskActionInfo {
  run(job: Job, signal: AbortSignal): void | boolean | Promise<void | boolean>;
}

interface Artifact {
  path: string;
  kind: string;
  sourcePath?: string;
}

interface Diagnostic {
  severity: "error" | "warning" | "info" | "hint";
  excerpt: string;
  location: { file: string; position: [[number, number], [number, number]] };
}

interface Target {
  id: string;
  providerId: string;
  name: string;
  source: string;
  filePath: string;
  canonicalPath: string;
  projectPath?: string;
  configPath?: string;
  configDirectory?: string;
  taskDirectory?: string;
}

interface Job {
  id: string;
  targetId: string;
  providerId: string;
  filePath: string;
  exclusiveOutputPath?: string;
  name: string;
  source: string;
  reason: string;
  state: JobState;
  startedAt: number;
  finishedAt: number | null;
  elapsedTime: number;
  stdout: string;
  stderr: string;
  code: number | null;
  signal: string | null;
  error: Error | null;
  terminationError?: Error;
  outputTruncated: boolean;
  artifacts: Artifact[];
  diagnostics: Diagnostic[];
  log: {
    getText(): string;
    clear(): void;
    onDidChange(callback: (change: unknown) => void): Disposable;
  };
  completion: Promise<Job>;
  stop(): boolean;
}
```

Provider `id`, `name`, `supports` and `prepare` are required. IDs are unique within a task manager. `supports`, `resolve` and `getDiagnosticPaths` are synchronous; `resolve` maps an included document to its canonical root. `getDiagnosticPaths` lists additional inputs used only to validate diagnostics. Automatic compilation observes only the canonical source; providers cannot add dependency or output paths to its triggers. Providers retain language settings, compiler discovery, argument construction, log parsing and artifact identification. Plans may carry provider-specific data for `collectResult`.

Providers that need I/O to find the root can also implement `resolveAsync(filePath, signal)`. Tasks prefers this method while refreshing document choices. It receives an absolute path and should return the same canonical root as `resolve` or `null` to omit the choice from that refresh. Tasks cancels superseded requests, ignores late results and skips both resolvers for an already verified artifact source. A failed asynchronous lookup leaves other providers available. Keep `resolve` for direct requests, observation and the synchronous service API.

`cmd` is required in each plan. Arguments default to an empty array, the working directory defaults to the source directory, environment values extend the editor's environment and `shell` defaults to `false`. Relative artifact paths resolve against the working directory; omitted `sourcePath` becomes the canonical source path. Common artifact kinds include `pdf`, `png` and `svg`. Diagnostic positions are zero-based and use the linter's shared message shape.

## Minimal example

```js
consumeTasks(tasks) {
  return tasks.registerProvider({
    id: "example-tools",
    name: "Example compiler",
    supports: (filePath) => filePath.endsWith(".example"),
    prepare: ({ filePath }) => ({
      cmd: "example-compiler",
      args: [filePath],
      artifacts: [{ path: filePath + ".pdf", kind: "pdf" }],
    }),
    collectResult: () => ({
      actions: [{
        id: "copy-source-path",
        label: "Copy Source Path",
        run: (job, signal) => {
          signal.throwIfAborted();
          lumine.clipboard.write(job.filePath);
        },
      }],
    }),
  });
}

async compile(tasks, filePath) {
  const job = tasks.run({ providerId: "example-tools", filePath });
  if (!job) return;
  const result = await job.completion;
  if (result.state === "passed") {
    const pdf = result.artifacts.find((artifact) => artifact.kind === "pdf");
    if (pdf) await lumine.workspace.open(pdf.path);
  }
}
```

## Behavior

Requests always name a provider and source path; the service never substitutes the active editor or a project. Different canonical documents may run concurrently. A second request for a running document returns its existing job. A request with `reason: "save"` also schedules one subsequent run, coalescing further saves until the current run finishes.

When a caller already holds a source resolved for a given provider, `resolved: true` lets it submit that path to `run` or enable its observation without applying the provider resolver again. Disabling an observation uses its stored canonical path.

Backends advertising `supportsExecutionParameters` accept optional structured-cloneable `parameters` on a run request. Tasks snapshots these provider-specific invocation settings before publishing the job and forwards the snapshot to execution description and preparation. An active duplicate retains the original invocation.

Providers can describe a single execution through `describeExecution`. This callback snapshots the exact command and its resource claims before Tasks waits for the reservations. It can inspect configuration and inputs and must leave the output files alone. Tasks passes the snapshot to `prepare` once the reservations are held. Preparation can save sources and capture diagnostics or refine artifact metadata. The executable, its arguments, working directory and environment used to launch it come from the snapshot. Providers without this callback continue to declare the command from `prepare` and use the separate reservation hooks.

Providers that overwrite shared output can return its absolute path or filename stem from `getExclusiveOutput`. The job exposes the physical path of this stem as `exclusiveOutputPath`. Providers can also use `getOutputLocks` to reserve additional absolute paths, including directories. An exclusive reservation blocks all other reservations of the same path. A shared reservation blocks exclusive reservations while allowing other shared reservations. Tasks resolves links and acquires reservations in a consistent order across windows of the same profile.

Tasks reserves each artifact declared by `describeExecution` at its physical path. Extra paths and directory reservations can be declared through `outputLocks`. Every reservation shares a profile lock by default. A provider or manual operation can request `{ scope: "profile" }` to take the profile lock exclusively when it cannot identify its outputs before writing. A profile-scope descriptor may include a `path` for older backends that only understand path reservations. The separate `artifactScope` field controls activity reporting to artifact viewers.

Tasks holds reservations until the compiler tree and any running preparation, result-collection, or retirement callbacks finish. A stopped job can report cancellation while its output reservations are still held. Provider callbacks must settle only after their writes are done. `retireExecution` runs before release after the writes are confirmed stopped, including on cancellation after acquisition. Backends that support it advertise `supportsExecutionRetirement`. Providers can use it to remove per-execution temporary files. Providers should declare all potentially written paths before launch, even when result collection later refines artifact metadata.

A provider can implement `getCommandOutputLocks` to recognize configured project commands that call the same compiler and return the same reservations. File operations such as cleaning can call `withOutputLocks` with the same paths. A caller's abort signal, Tasks teardown or a window unload attempt cancels a waiting reservation. The callback runs with the reservations held and owns any cancellation of its own work after acquisition.

The task log records the trigger, compiler and renderer PIDs, source, working directory, timestamps and any declared output location. Set `traceProcess` in the plan to record these details in the task log and developer console for any task. A provider whose compiler reports metadata at launch can request `captureOutputPrefix`. Tasks passes the first 16,384 characters from standard output as `stdoutPrefix` to result collection, independently of the retained log tail.

`onDidChangeJob` includes output writes by default. Pass `{ includeOutput: false }` for views that only need changes to the execution state or controls. The first output into an empty log and the first truncation still notify those views because they change the available actions or summary.

Document commands save the requested source before calling `run` when root discovery depends on its contents. The Tasks target command applies Save Before Running before resolving the source. Provider preparation saves any additional canonical source editor required by the compiler and checks its abort signal after asynchronous saves. This keeps synchronous job identity tied to the actual document root.

Jobs progress through `preparing`, `running` and `collecting`, then reach `passed`, `failed` or `cancelled`. `completion` resolves with the terminal job. A cancelled exclusive job has a `terminationError` when Tasks could not verify the compiler tree stopped. In that case the output lease remains held by its renderer, and consumers should leave the files alone. `collectResult` runs after the child closes and its streams drain. Providers can flag a nonzero semantic result through `failed` even when the process exits successfully. Async preparation and result collection receive an abort signal; cancelled or retired work cannot publish a later result.

`TaskResult.actions` contributes operations for that execution's result, shared by the terminal notification and its detail toolbar. Start notifications have no actions. Each action requires a nonempty `id`, a nonempty plain-text `label` and a `run` callback; IDs are unique within one result, and declaration order determines display order. An optional plain-text `description` supplies the detail button's tooltip. Invalid descriptors fail result collection and publish no actions. Providers decide which actions apply to each result and check external resources before contributing them; expected artifacts alone do not prove an output exists.

`getActions(job)` synchronously returns fresh metadata objects without callbacks, provider calls or I/O. It lists actions only for the exact retained terminal job while its original provider registration is live. Historical jobs remain actionable after another execution of the same task starts; lookups never substitute the latest job or a replacement provider with the same ID. Result actions are held by the manager, separately from the public job data, and cannot be added through JSON task configuration.

`runAction(job, id)` uses the same identity and lifetime checks, then invokes the captured callback with that exact job and a dedicated action-lifetime signal. It returns `true` when the callback finishes without returning `false`, and `false` for unavailable, already-running or retired actions. A second concurrent invocation of the same action on one job returns `false` without running it again. Providers return `false` when an operation is unavailable and throw for an operation failure; Tasks reports a live failure once through its normal notification error channel and returns `false`. A successful notification action dismisses its notification, without opening Tasks or acknowledging its log unless that action explicitly does so.

The action signal is independent of compiler cancellation and is aborted when the log is removed or pruned, its provider registration retires, or Tasks is disposed. Callbacks recheck external resources at invocation and check the signal after asynchronous work and before side effects. Tasks stops awaiting retired actions and suppresses their late errors. Removing a provider immediately withdraws its detail buttons; old notification buttons remain inert. The manager owns action cleanup, and consumers need not register separate UI contributions.

Job objects retain their identity and their fields change over time. Consumers treat them as read-only and dispose event subscriptions when the service edge disappears. `onDidChangeJob` includes creation, output and state changes. `onDidStartJob` runs after preparation declares expected artifacts and before spawning the compiler. `onDidFinishJob` reports terminal jobs. Artifact viewers use active jobs and their expected paths to pause file reloads while output is being written, including when the output does not exist yet. Expected artifacts do not guarantee that a failed or cancelled build produced a usable file.

`associateArtifact({ providerId, filePath }, artifactPath)` records a known artifact's build source without running a compiler. Source and artifact paths are normalized to absolute paths; the provider must be registered. The method performs no filesystem discovery and does not call provider predicates or root resolution. It returns `true` when the mapping changes and `false` for invalid requests or an unchanged mapping. The latest association call wins, including automatic association after build phases; there is no fallback to another provider.

Prepared artifacts are associated with their job's canonical `filePath` before `onDidStartJob`, and collected artifacts are associated after current result collection. A provider may explicitly associate a known output when opening it, including a custom PDF path before any build has run. Artifact metadata's optional `sourcePath` does not replace the job's canonical build source for this association.

`getArtifactTarget(artifactPath)` returns a fresh `{ providerId, filePath }` object for the cached association, or `null`. This getter performs no I/O or provider callbacks and can be used by command availability predicates. Associations survive log removal and history pruning. They belong to the exact provider registration generation and are cleared when it retires or the manager is disposed; re-registering the same provider ID does not restore an old association. Cancelled and retired jobs cannot publish late associations.

`findArtifactTarget` is the asynchronous physical-path query for commands and providers. It recognizes directory aliases and finds associations published by Tasks managers of the same profile. `observeArtifactActivity` publishes an initial boolean and subsequent changes for a physical output. It includes managed writers from other windows of the profile. A described job can claim `artifactScope: "profile"` while writing to locations it cannot declare ahead of time. A viewer can defer reads until the reservation retires and then resolve the newly produced artifact.

`onDidChangeArtifactTargets` reports each changed mapping as `{ artifactPath, target }`, using normalized absolute paths. Removal reports `target: null`; unchanged associations emit nothing. Viewers can use this event to update an already-open artifact when a provider explicitly associates it without creating a job. Association changes also invalidate command availability.

`onDidChangeProviders` reports provider registration and removal. Target pickers can rediscover available document actions when providers change; the Tasks view also refreshes its targets when the active editor changes.

`getTargets` returns the current catalog of configured targets and document providers eligible for the current source. Configured targets retain their normalized command fields in addition to the catalog metadata shown above. Their `taskDirectory` anchors default and relative working directories, while `configDirectory` identifies the physical configuration directory. Document target `filePath` identifies the focused source, while `canonicalPath` identifies its provider-resolved root. A target's stable `id` matches `Job.targetId`, combining the provider and canonical source. `onDidChangeTargets` reports catalog updates.

Configured target identity uses the configuration path, target name and occurrence among duplicate names. It does not depend on command arguments or the positions of differently named targets. The catalog supplies a task picker: choosing an entry explicitly starts it. Source-context changes update document-provider choices while configured tasks remain available across their open project roots. Opening a historical execution does not change the catalog or execute a task.

Each call that starts a new execution creates a distinct `Job.id`, even when several runs share the same `targetId`. Execution history displays one row for every retained job from its initial `preparing` state onward. Its details refer to that exact job. Available targets that have never run remain catalog entries for selection. Catalog entries are snapshots; consumers preserve target selection by ID rather than holding a target object across updates.

Configured tasks are merged from every `.lumine/tasks.json` found recursively under the open workspace roots. `tasks.additionalConfigFiles` adds relative file names or path suffixes without replacing the default. Matching files have independent identities and no precedence by format; duplicate paths under overlapping roots are loaded once using the most specific root. Discovery follows the editor's crawl exclusions and skips dependency directories, version-control metadata and symlinks. JSON documents use a `tasks` array, and explicitly configured YAML or YML files use the same shape. For the default file, omitted and relative working directories resolve from the parent of `.lumine`; additional files use their containing directory. `{CONFIG_PATH}` and `{CONFIG_DIRECTORY}` still name the physical file and its directory, while `{PROJECT_PATH}` names its workspace root. Configuration file changes, additional-file setting changes and explicit refreshes reload discovery; source-focus changes reuse the cached catalog.

A configured task can declare its generated files in `artifacts` and extra reservations in `outputLocks`. Tasks expands path placeholders against the command's context, resolves relative paths from its working directory, and merges explicit reservations with any recognized compiler claims. Declared artifacts publish writer activity at their physical paths. A configured task has a configuration file as its source and leaves document build-source associations intact. An exclusive profile reservation lets a writer with unknown destinations defer reads across the profile.

A configured target removed from discovery becomes unavailable for new requests. Its running process keeps its captured plan, and its temporary provider is retired after active work finishes. Retained runs remain inspectable in execution history. This differs from explicit disposal of an external provider registration, which cancels that provider's work as described below.

`getJobs` returns retained jobs in creation order; `getLogs` returns them newest first, including active jobs. The execution list can sort these jobs by status, start time, duration, target and source; `Job.id` identifies the same execution across sorting and updates. `getJob` queries the latest job by canonical provider and source path, including when its output is no longer retained. `getArtifacts` resolves the supplied source through each provider and returns its latest expected or collected artifacts. `getMessages` returns the current diagnostic reports, separately from historical `Job.diagnostics`. Removing a completed log releases its output and removes that execution's history row without cancelling another job or erasing the latest result used by those queries. Active logs cannot be removed. History, displayed log lines and captured stream characters have configurable limits; `outputTruncated` reports stream truncation.

Current diagnostics belong to an execution's source contents, rather than merely its filename. After provider preparation saves any source editors, the manager arms observations and captures the canonical source and the provider's current `getDiagnosticPaths` dependencies before spawning. It verifies those contents again before publishing the collected report. Result collection refreshes dependencies and adds each diagnostic's subject file; paths first discovered at that stage are protected from discovery onward. Providers should expose all known compiler inputs through `getDiagnosticPaths` before execution, including closed or currently missing files.

Deleting an observed input or changing its bytes permanently withdraws that execution's current report. Creating a previously missing input also withdraws it. A same-content atomic save preserves the report; a coalesced delete and recreation with different contents invalidates it even when delivered as one update. Observation recovery withdraws the report conservatively because changes may have been lost. Observation and read errors also withdraw it and use the normal notification error channel. The manager owns these observations independently of compile-on-save and open editors, and releases them when a report is invalidated, replaced, cleared or its provider retires.

Invalidation leaves the process, terminal status, historical diagnostics and log intact. Late result collection can complete the historical job but cannot restore its withdrawn report. `clearMessages` clears current reports without erasing historical `Job.diagnostics`; a new execution replaces the current report for its provider and canonical source. Neither closing an editor nor removing a retained log invalidates an otherwise current report. Queries perform no filesystem reads or provider callbacks.

`setObserved` enables automatic execution for exactly one canonical source document, including when its editor is closed. Included sources, bibliography, images and compiler outputs never become automatic triggers through diagnostic tracking. The default `observationMode: "write"` reacts to source saves, replacements and timestamp updates even when the bytes are identical. A source write can signal that other compiler inputs changed; the task itself decides what needs rebuilding. Duplicate or delayed delivery of the same filesystem revision and recovery without a source change do not request another execution. Access-time changes caused by reading a source are ignored.

A task can opt into `observationMode: "content"` to compare source bytes instead. This mode intentionally ignores identical rewrites, replacements and timestamp updates. Set the parameter on a configured task or provider, or override it for one canonical task with `setObserved({ providerId, filePath, observationMode: "content" }, true)`. The mode is captured when observation is enabled; an explicit override takes precedence over the provider default. Supplying a different mode for an already observed task resets that observation's baseline without starting a job or changing other tasks; omitting the mode preserves an existing observation. There is no global observation-mode setting.

Native hints are debounced before inspecting the source. A hint received during inspection postpones verification until the source settles again. Missing source paths remain observed so creation can trigger a run. Completion checks use the same settling process, so a split or atomic save requests one execution rather than one per intermediate filesystem event.

Tasks acknowledges the accepted source revision before preparation and again before spawning the compiler. Preparation saves and delayed notifications for a revision already accepted by that execution do not queue a second task. A settled source write during compilation requests one subsequent run; further writes coalesce until the next execution acknowledges its source. In content mode, only a settled byte change requests that run, including a change later reverted because the compiler may have read the intermediate contents. Direct service requests with `reason: "save"` retain their explicit coalescing semantics independently of filesystem hints.

Stopping a task discards its pending automatic requests. A later source change can start another task; refreshing the stopped task's accepted source must not consume that later change. Cancelled jobs do not request a completion check.

An open matching editor using the None grammar suppresses automatic compilation. Disabling observation uses the canonical source path from `getObserved`, clears pending reruns and releases its watchers. It does not interrupt a manually running task.

## Teardown

Dispose a provider registration when its service edge disappears. The manager then removes that provider's observations, cancels its jobs and clears its current diagnostics. Consumers dispose their event subscriptions separately. Closing the Tasks dock tab releases the presentation while tasks and logs remain owned by the manager. Deactivating the service stops its tasks and releases all observations and retained output.

## Versioning

New optional fields and additional artifact kinds are additive within `1.x`. Changes to required fields, job identity, cancellation, event order or execution semantics require a new service contract name and coordinated consumer updates.
