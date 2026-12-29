const path = require("node:path");
let targetLoader;
const getTargetLoader = () => (targetLoader ??= require("./target-loader"));
const {
  CompositeDisposable,
  Disposable,
  ProjectPathIndex,
  ServiceSelection,
  isSaveCancellationError,
  waitWithSignal,
} = require("lumine");
const identityPath = (value) =>
  process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
const RESERVED_COMMANDS = new Set(
  [
    "stop",
    "stop-all",
    "toggle",
    "toggle-focus",
    "toggle-mute",
    "refresh-tasks",
    "next-error",
    "previous-error",
    "choose-task",
    "stop-task",
    "toggle-log",
    "clear-list",
    "clear-logs",
    "copy-log",
    "remove-log",
    "observed-files",
    "clear-observed",
    "open-observed-file",
    "unobserve-selected-file",
    "run-task",
    "rerun-task",
    "back-to-history",
    "open-details",
  ].map((name) => "tasks:" + name),
);

// A build may share a pending save of the same revision. A newer revision
// waits for the writer, then checks whether the earlier save included it.
async function saveSource({ source, pathRevision }) {
  const { buffer } = source;
  while (buffer.getPathRevision() === pathRevision && source.pending) {
    const pending = source.pending;
    if (pending.pathRevision === pathRevision && pending.revision === buffer.getTextRevision())
      return pending.promise;
    await pending.promise.catch(() => {});
  }
  if (buffer.getPathRevision() !== pathRevision) return;
  const editor = source.getEditor();
  if (!editor || editor.getFileState() === "unmodified") return;
  const pending = Promise.withResolvers();
  source.pending = { pathRevision, revision: buffer.getTextRevision(), promise: pending.promise };
  try {
    await editor.save();
    pending.resolve();
  } catch (error) {
    pending.reject(error);
  } finally {
    source.pending = null;
  }
  return pending.promise;
}

module.exports = {
  get targets() {
    return this.manager?.getTargets() || [];
  },
  set targets(targets) {
    this.manager?.setTargets(targets);
  },
  initialize() {
    if (this.manager && !this.manager.destroyed) return;
    this.manager = new (require("./task-manager"))();
    this.panel = null;
  },
  provideTasks() {
    this.initialize();
    return this.manager;
  },
  provideBackgroundTips() {
    return {
      packageName: "tasks",
      tips: [
        "{% if keys['tasks:run-task'] %}Choose and run a task with {{ 'tasks:run-task' | keystroke }}.{% else %}Tasks keeps task execution history and logs together in the bottom dock.{% endif %}",
      ],
    };
  },

  activate() {
    this.initialize();
    const manager = this.manager;
    const owner = (this.subscriptions = new CompositeDisposable());
    const sequences = new WeakMap(manager.getJobs().map((job) => [job, undefined]));
    const notifiedFinishes = new WeakSet();
    const configRefresh = (this.configRefresh = { timer: null });
    const refreshOrder = () => {
      this.observedList?.refreshOrder();
    };
    let orderSubscription;
    this.sorting = new ServiceSelection({
      onDidChange(service) {
        orderSubscription?.dispose();
        orderSubscription = service?.onDidChange(refreshOrder, { project: true });
        refreshOrder();
      },
    });
    owner.add(this.sorting, new Disposable(() => orderSubscription?.dispose()));
    this.catalog = null;
    this.publishedConfig = null;
    this.documentTargets = [];
    this.documentOwners = new WeakMap();
    this.configPromise = null;
    this.configRootsKey = null;
    // Until the initial scan starts, file events use the default config path.
    this.configFiles = undefined;
    this.refreshTask = null;
    this.targets = [];
    this.targetCommands = new Map();
    this.statusEdges = [];
    this.linterEdges = [];
    this.busyJobs = new Map();
    this.unseenJobs = new Map();
    this.projectProviders = new Map();
    const sources = (this.buildSources = new Map());
    this.statusElement = document.createElement("status-bar-tile");
    this.statusElement.className = "tasks-status";
    this.statusElement.setAttribute("data-context-menu-boundary", "");
    this.statusElement.setAttribute("role", "button");
    this.statusElement.tabIndex = 0;
    this.statusIcon = document.createElement("span");
    this.statusIcon.className = "icon icon-tools is-icon-only";
    this.statusIcon.setAttribute("aria-hidden", "true");
    this.statusNewIndicator = document.createElement("sup");
    this.statusNewIndicator.className = "tasks-status-new-indicator";
    this.statusNewIndicator.setAttribute("aria-hidden", "true");
    this.statusObservedCount = document.createElement("sub");
    this.statusObservedCount.className = "tasks-status-observed-count";
    this.statusObservedCount.setAttribute("aria-hidden", "true");
    this.statusElement.append(this.statusIcon, this.statusNewIndicator, this.statusObservedCount);
    const toggleFromStatus = () => {
      if (this.subscriptions !== owner || owner.disposed) return;
      const dispatched = lumine.commands.dispatch(this.statusElement, "tasks:toggle");
      dispatched?.catch((error) => {
        if (this.subscriptions === owner && !owner.disposed)
          lumine.notifications.addError("Unable to toggle Tasks.", { detail: error.message });
      });
    };
    this.statusElement.addEventListener("click", (event) => {
      if (event.button !== 0 || (process.platform === "darwin" && event.ctrlKey)) return;
      toggleFromStatus();
    });
    this.statusElement.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      if (this.subscriptions !== owner || owner.disposed) return;
      event.preventDefault();
      event.stopPropagation();
      toggleFromStatus();
    });
    owner.add(
      new Disposable(() => {
        clearTimeout(configRefresh.timer);
        configRefresh.pending?.resolve([]);
      }),
      lumine.config.observe("tasks.showNotifications", (show) => {
        if (this.subscriptions === owner && !owner.disposed) this.setMuted(show === false);
      }),
      manager.onDidChangeTargets(() => {
        if (this.subscriptions === owner && !owner.disposed) this.updateStatus();
      }),
      lumine.tooltips.add(this.statusElement, {
        html: false,
        title: () => this.statusDescription,
        keyBindingCommand: "tasks:toggle-focus",
        keyBindingTarget: this.statusElement,
      }),
      manager.onDidChangeObserved(() => {
        if (this.subscriptions === owner && !owner.disposed) this.updateStatus();
      }),
      manager.onDidChangeProviders(({ providerId }) => {
        if (!providerId.startsWith("project:") && this.subscriptions === owner && !owner.disposed)
          this.refreshTargets({ reloadConfig: false });
      }),
      manager.onDidChangeJob(
        (job) => {
          if (this.subscriptions !== owner || owner.disposed) return;
          if (job.state === "preparing" && !sequences.has(job)) {
            const sequence = Symbol("task");
            sequences.set(job, sequence);
            this.notifyTask(job, "started", owner, sequence);
          }
          if (this.subscriptions !== owner || owner.disposed) return;
          this.publishDiagnostics();
          if (this.subscriptions !== owner || owner.disposed) return;
          this.updateStatus();
        },
        { includeOutput: false },
      ),
      manager.onDidStartJob((job) => {
        if (this.subscriptions === owner) this.startBusyJob(job, this.serviceState());
      }),
      manager.onDidFinishJob((job) => {
        if (this.subscriptions !== owner || owner.disposed) return;
        if (!notifiedFinishes.has(job)) {
          notifiedFinishes.add(job);
          if (!this.isJobVisible(job)) this.unseenJobs.set(job.id, job);
          this.updateStatus();
          if (this.subscriptions !== owner || owner.disposed) return;
          this.notifyTask(job, job.state, owner, sequences.get(job));
        }
        if (this.subscriptions !== owner || owner.disposed) return;
        const services = this.serviceState();
        this.releaseBusyJob(services, job.id);
        if (this.subscriptions !== owner) return;
        this.retireProjectProviders();
      }),
      lumine.commands.add("lumine-workspace", {
        "tasks:run-task": {
          description: "Choose a document or project task and run it.",
          didDispatch: () => this.selectTask(),
        },
        "tasks:stop": {
          description: "Stop the task whose log is selected.",
          isAvailable: (event) => this.isActive(this.selectedJob(event)),
          didDispatch: (event) => this.selectedJob(event)?.stop(),
        },
        "tasks:stop-all": {
          description: "Stop every active build task.",
          isAvailable: () => manager.getJobs({ activeOnly: true }).length > 0,
          didDispatch: () => manager.stopAll(),
        },
        "tasks:clear-logs": {
          description: "Remove every completed execution log while keeping running tasks.",
          isAvailable: () => manager.getJobs().some((job) => !this.isActive(job)),
          didDispatch: () => {
            if (this.panel && this.subscriptions === owner && !owner.disposed)
              return this.panel.clearCompleted();
            for (const job of manager.getJobs()) {
              if (this.subscriptions !== owner || owner.disposed) return;
              if (!this.isActive(job)) manager.removeLog(job.id);
            }
          },
        },
        "tasks:toggle": { didDispatch: () => this.ensurePanel().toggle() },
        "tasks:toggle-focus": { didDispatch: () => this.toggleFocus() },
        "tasks:toggle-mute": {
          description: "Temporarily mute task lifecycle notifications.",
          checked: () => this.muted,
          didDispatch: () => this.toggleMute(),
        },
        "tasks:observed-files": {
          description: "Manage documents observed by every build provider.",
          didDispatch: () => this.showObservedFiles(),
        },
        "tasks:clear-observed": {
          description: "Stop automatic builds for all observed documents.",
          isAvailable: () => manager.getObserved().length > 0,
          didDispatch: () => manager.clearObserved(),
        },
        "tasks:next-error": {
          description: "Open the next diagnostic in the selected build log.",
          isAvailable: (event) => Boolean(this.selectedJob(event)?.diagnostics.length),
          didDispatch: (event) => this.openError(1, event),
        },
        "tasks:previous-error": {
          description: "Open the previous diagnostic in the selected build log.",
          isAvailable: (event) => Boolean(this.selectedJob(event)?.diagnostics.length),
          didDispatch: (event) => this.openError(-1, event),
        },
      }),
      lumine.contextMenu.add({
        ".tasks-status": {
          commandTarget: "focus",
          items: [
            { label: "Toggle Tasks", command: "tasks:toggle" },
            { label: "Toggle Tasks Focus", command: "tasks:toggle-focus" },
            { type: "separator" },
            { label: "Run Task…", command: "tasks:run-task" },
            { label: "Stop All Tasks", command: "tasks:stop-all" },
            { type: "separator" },
            { label: "Observed Documents…", command: "tasks:observed-files" },
            { label: "Stop Observing All Documents", command: "tasks:clear-observed" },
            { type: "separator" },
            { label: "Clear All Logs", command: "tasks:clear-logs" },
          ],
        },
      }),
      lumine.project.onDidChangePaths(() => this.refreshTargets()),
      lumine.config.onDidChange("tasks.additionalConfigFiles", () => {
        if (this.subscriptions === owner && !owner.disposed) this.refreshTargets();
      }),
      // The center reports text editor changes as well as output tabs.
      lumine.workspace
        .getCenter()
        .onDidChangeActivePaneItem(() => this.refreshTargets({ reloadConfig: false })),
      lumine.project.onDidChangeFiles((events) => {
        if (this.subscriptions !== owner || owner.disposed || this.configFiles?.length === 0)
          return;
        const { isConfigPath } = getTargetLoader();
        let changed = false;
        for (const event of events) {
          if (!isConfigPath(event.path, this.configFiles)) continue;
          this.catalog?.invalidate(event.path);
          changed = true;
        }
        if (!changed) return;
        // A file event can overtake an explicit reload (including the first
        // picker load). Keep its callers waiting for the coalesced result.
        configRefresh.pending ??= Promise.withResolvers();
        this.refreshTask = configRefresh.pending.promise;
        this.refreshController?.abort();
        this.configPromise = null;
        clearTimeout(configRefresh.timer);
        configRefresh.timer = setTimeout(() => {
          if (this.subscriptions === owner && !owner.disposed)
            this.refreshTargets({ reloadConfig: false });
        }, 100);
      }),
      lumine.workspace.observeTextEditorBuffers((buffer, getEditor) => {
        if (this.subscriptions !== owner || owner.disposed) return;
        sources.set(buffer, { buffer, getEditor, pending: null });
        const reconcile = () => {
          const editor = getEditor();
          if (editor && this.subscriptions === owner && !owner.disposed)
            manager.reconcileEditor(editor);
        };
        return new CompositeDisposable(
          buffer.onDidChangeLanguageMode(reconcile),
          buffer.onDidChangePath(() => {
            reconcile();
            if (
              this.subscriptions === owner &&
              !owner.disposed &&
              this.context().editor?.getBuffer() === buffer
            )
              this.refreshTargets({ reloadConfig: false });
          }),
          new Disposable(() => sources.delete(buffer)),
        );
      }),
      lumine.config.onDidChange("tasks.statusBar", () => this.updateStatusTile()),
      lumine.config.onDidChange("tasks.statusBarPriority", () => this.updateStatusTile()),
      lumine.workspace.addOpener((uri) =>
        uri === "lumine://tasks" ? this.ensurePanel() : undefined,
      ),
    );
    const dock = lumine.workspace.getBottomDock();
    const updateVisibility = () => {
      if (this.subscriptions === owner && !owner.disposed) this.updateStatus();
    };
    owner.add(
      dock.onDidChangeVisible(updateVisibility),
      dock.observePanes((pane) => {
        const paneSubscriptions = new CompositeDisposable(
          pane.onDidChangeActiveItem(updateVisibility),
          pane.onDidDestroy(() => {
            owner.remove(paneSubscriptions);
            paneSubscriptions.dispose();
            updateVisibility();
          }),
        );
        owner.add(paneSubscriptions);
      }),
    );
    this.refreshTargets();
    this.updateStatus();
  },

  prepareToUnloadWindow(signal) {
    return this.manager?.prepareToUnloadWindow(signal);
  },

  deactivate() {
    const owner = this.subscriptions;
    const manager = this.manager;
    const panel = this.panel;
    const host = this.selectListHost;
    const observedList = this.observedList;
    const statusElement = this.statusElement;
    const busyJobs = this.busyJobs;
    this.subscriptions = null;
    this.manager = null;
    this.panel = null;
    this.selectListHost = null;
    this.statusTile = null;
    this.statusElement = null;
    this.statusIcon = this.statusNewIndicator = this.statusObservedCount = null;
    this.unseenJobs?.clear();
    this.observedList = null;
    this.refreshGeneration = (this.refreshGeneration || 0) + 1;
    this.refreshController?.abort();
    this.catalog?.clear();
    this.catalog = this.configPromise = this.publishedConfig = null;
    this.documentOwners = null;
    this.projectPathIndex = null;
    this.refreshTask = this.configRootsKey = this.documentTargets = null;
    this.targetCommands?.clear();
    observedList?.destroy();
    const retirement = manager?.dispose();
    owner?.dispose();
    for (const { busy } of busyJobs?.values() || []) busy.dispose();
    busyJobs?.clear();
    host?.destroy();
    panel?.destroy();
    statusElement?.remove();
    return retirement;
  },
  isActive(job) {
    return Boolean(job && ["preparing", "running", "collecting"].includes(job.state));
  },
  setMuted(muted) {
    this.muted = Boolean(muted);
    this.panel?.setMuted(this.muted);
    lumine.commands.invalidateAvailability();
  },
  toggleMute() {
    if (!this.subscriptions || this.subscriptions.disposed) return;
    this.setMuted(!this.muted);
    return this.muted;
  },
  notifyTask(job, phase, owner, sequence) {
    if (this.subscriptions !== owner || owner.disposed || this.muted) return;
    const outcomes = {
      started: ["addInfo", "started"],
      passed: ["addSuccess", "completed"],
      failed: ["addError", "failed"],
      cancelled: ["addWarning", "cancelled"],
    };
    const outcome = outcomes[phase];
    if (!outcome) return;
    const duration = Math.max(0, Math.round(job.elapsedTime || 0));
    const detail = [
      job.filePath,
      phase !== "started" &&
        `Duration: ${duration < 1000 ? `${duration} ms` : `${(duration / 1000).toFixed(1)} s`}`,
      phase !== "started" && job.code != null && `Exit code: ${job.code}`,
      phase !== "started" && job.error?.message,
    ]
      .filter((value) => value !== false && value != null && value !== "")
      .join("\n");
    const message = `Task ${outcome[1]}: ${job.name}`;
    if (phase === "started") {
      lumine.notifications[outcome[0]](message, { detail, sequence });
      return;
    }
    let notification;
    // An observer can invoke an action before the notification is returned.
    let dismissRequested = false;
    const dismiss = () => {
      dismissRequested = true;
      notification?.dismiss();
    };
    const manager = this.manager;
    const buttons = [
      {
        text: "Open log",
        onDidClick: () =>
          this.openNotificationLog(job, owner)
            .then(dismiss)
            .catch((error) => {
              if (this.subscriptions === owner && !owner.disposed)
                lumine.notifications.addError("Unable to open task log.", {
                  detail: error.message,
                });
            }),
      },
      {
        text: "Mark as read",
        onDidClick: () => {
          this.markLogRead(job, owner);
          dismiss();
        },
      },
      ...manager.getActions(job).map((action) => ({
        text: action.label,
        onDidClick: async () => {
          if (this.subscriptions !== owner || owner.disposed || this.manager !== manager) return;
          if (await manager.runAction(job, action.id)) dismiss();
        },
      })),
    ];
    notification = lumine.notifications[outcome[0]](message, {
      detail,
      sequence,
      buttons,
    });
    if (dismissRequested) notification.dismiss();
  },
  markLogRead(job, owner) {
    if (
      this.subscriptions !== owner ||
      owner.disposed ||
      !this.manager?.getJobs().includes(job) ||
      this.unseenJobs.get(job.id) !== job
    )
      return false;
    this.unseenJobs.delete(job.id);
    this.updateStatus();
    return true;
  },
  async openNotificationLog(job, owner) {
    const manager = this.manager;
    const current = () =>
      this.subscriptions === owner &&
      !owner.disposed &&
      this.manager === manager &&
      manager?.getJobs().includes(job) &&
      !job.log.destroyed;
    if (!current()) return false;
    const panel = this.ensurePanel();
    if (!current() || !panel.showJob(job.id) || !current()) return false;
    const opened = await panel.show();
    if (
      !opened ||
      !current() ||
      this.panel !== panel ||
      panel.isDestroyed() ||
      panel.mode !== "details" ||
      panel.getSelectedJob() !== job ||
      !this.isTasksPanelVisible()
    )
      return false;
    panel.focus();
    return true;
  },
  selectedJob(event) {
    const target = event?.target;
    if (target && this.panel?.getElement().contains(target)) {
      const id = target.closest?.("[data-job-id]")?.dataset.jobId;
      if (id) return this.manager.getJobs().find((job) => job.id === id) || null;
    }
    return this.panel?.getSelectedJob() || this.manager.getJobs().at(-1);
  },
  ensurePanel() {
    this.initialize();
    if (!this.panel || this.panel.isDestroyed()) {
      const manager = this.manager;
      const panel = new (require("./tasks-panel"))(this.manager, {
        runTarget: (target) => this.runTarget(target),
        canRunTarget: (target) => this.canRunTarget(target),
        muted: this.muted ?? lumine.config.get("tasks.showNotifications") === false,
      });
      panel.onDidChangeView(() => {
        if (this.panel === panel && this.manager === manager) this.updateStatus();
      });
      panel.onDidDestroy(() => {
        if (this.panel === panel) {
          this.panel = null;
          this.updateStatus();
        }
      });
      this.panel = panel;
    }
    return this.panel;
  },
  deserializeTasksPanel() {
    return this.ensurePanel();
  },
  toggleFocus() {
    const panel = this.ensurePanel();
    if (panel.getElement().contains(document.activeElement))
      lumine.workspace.getCenter().getActivePane()?.activate();
    else if (panel.show()) return panel.focus();
  },

  projectPathForFile(filePath) {
    if (!filePath) return null;
    const roots = lumine.project.getPaths();
    if (!this.projectPathIndex?.matches(roots)) this.projectPathIndex = new ProjectPathIndex(roots);
    return this.projectPathIndex.rootFor(filePath) ?? null;
  },
  context(editor = lumine.workspace.getActiveTextEditor()) {
    const centerItem = lumine.workspace.getCenter().getActivePaneItem();
    if (!editor || editor.isMini?.())
      editor = lumine.workspace.isTextEditor(centerItem) ? centerItem : null;
    const editorPath = editor?.getPath() || null;
    const artifactPath = editorPath ? null : centerItem?.getPath?.();
    const buildTarget = artifactPath
      ? (centerItem.getResolvedBuildTarget?.() ?? this.manager?.getArtifactTarget(artifactPath))
      : null;
    const filePath = editorPath ?? buildTarget?.filePath ?? null;
    return {
      editor,
      filePath,
      projectPath: this.projectPathForFile(filePath) || lumine.project.getPaths()[0] || null,
      buildTarget,
      artifactPath,
      artifactItem: artifactPath ? centerItem : null,
    };
  },

  async resolveArtifactContext(context, signal) {
    if (context.filePath || !context.artifactPath) return context;
    const { artifactItem, artifactPath } = context;
    const manager = this.manager;
    const association = await manager?.findArtifactTarget?.(artifactPath, { signal });
    signal?.throwIfAborted();
    if (
      this.manager !== manager ||
      artifactItem.isDestroyed?.() ||
      artifactItem.getPath() !== artifactPath
    )
      return null;
    const buildTarget = artifactItem.getResolvedBuildTarget?.() ?? association;
    if (!buildTarget) return context;
    return {
      ...context,
      buildTarget,
      filePath: buildTarget.filePath,
      projectPath: this.projectPathForFile(buildTarget.filePath) || context.projectPath,
    };
  },
  async resolveDocumentTargets(signal) {
    const manager = this.manager;
    const context = await waitWithSignal(
      this.resolveArtifactContext(this.context(), signal),
      signal,
    );
    signal.throwIfAborted();
    if (!context?.filePath) return [];
    const { filePath, buildTarget } = context;
    const absolute = path.resolve(filePath);
    const resolve = async (record) => {
      const { provider } = record;
      if (signal.aborted || record.disposed || provider.id.startsWith("project:")) return;
      const resolved = buildTarget?.providerId === provider.id;
      let canonicalPath;
      if (!resolved && provider.resolveAsync) {
        if (!provider.supports(absolute) || signal.aborted || record.disposed) return;
        try {
          const result = await waitWithSignal(provider.resolveAsync(absolute, signal), signal);
          if (result == null || signal.aborted || record.disposed) return;
          if (typeof result !== "string" || !result.trim() || result.includes("\0"))
            throw new TypeError("Expected a non-empty task source path.");
          canonicalPath = path.resolve(result);
        } catch (error) {
          if (!signal.aborted && !record.disposed)
            lumine.notifications.addError(
              `Unable to resolve the task source for ${provider.name}.`,
              {
                detail: error?.message ?? String(error),
              },
            );
          return;
        }
      } else {
        canonicalPath = manager.resolve(provider.id, absolute, { resolved });
      }
      if (!canonicalPath || signal.aborted || record.disposed) return;
      const target = {
        id: manager.key(provider.id, canonicalPath),
        providerId: provider.id,
        name: provider.name,
        source: filePath,
        filePath,
        canonicalPath,
        ...(resolved && { resolved: true }),
      };
      this.documentOwners.set(target, record);
      return target;
    };
    const targets = await Promise.all([...manager.providers.values()].map(resolve));
    return targets.filter(Boolean);
  },

  async refreshTargets(options = {}) {
    const owner = this.subscriptions;
    if (!owner) return [];
    const previous = this.refreshController;
    let request = this.refreshTargetSnapshot(options);
    this.refreshTask = request;
    this.configRefresh.pending?.resolve(request);
    this.configRefresh.pending = null;
    previous?.abort();
    let targets = await request;
    while (this.subscriptions === owner && this.refreshTask !== request) {
      request = this.refreshTask;
      targets = await request;
    }
    return this.subscriptions === owner && !owner.disposed ? targets : [];
  },
  async refreshTargetSnapshot({ updateList = true, reloadConfig = true } = {}) {
    const owner = this.subscriptions;
    if (!owner) return [];
    const roots = [...new Set(lumine.project.getPaths().map((root) => path.resolve(root)))];
    const additionalFiles = lumine.config.get("tasks.additionalConfigFiles") ?? [];
    const rootsKey = JSON.stringify([roots.map(identityPath), additionalFiles]);
    clearTimeout(this.configRefresh.timer);
    if (reloadConfig || !this.configPromise || this.configRootsKey !== rootsKey) {
      if (reloadConfig || this.configRootsKey !== rootsKey) this.catalog?.clear();
      this.configRootsKey = rootsKey;
      const pending = Promise.resolve().then(() => {
        if (this.configPromise !== pending) return [];
        // Document providers work in a window with no folders. Only a
        // project can supply targets from configuration files.
        if (!roots.length) {
          this.catalog = null;
          this.configFiles = [];
          return [];
        }
        this.configFiles = getTargetLoader().normalizeConfigFiles(additionalFiles);
        this.catalog ??= new (require("./target-catalog"))(this.manager);
        return this.catalog.load(roots, additionalFiles);
      });
      this.configPromise = pending;
    }
    // Context changes supersede provider lookups, but share the project scan.
    const controller = (this.refreshController = new AbortController());
    const generation = (this.refreshGeneration = (this.refreshGeneration || 0) + 1);
    if (this.documentTargets.length) this.panel?.refreshRerunAvailability();
    try {
      const [configured, documents] = await waitWithSignal(
        Promise.all([this.configPromise, this.resolveDocumentTargets(controller.signal)]),
        controller.signal,
      );
      if (
        controller.signal.aborted ||
        this.subscriptions !== owner ||
        owner.disposed ||
        this.refreshGeneration !== generation
      )
        return this.targets;
      this.publishedGeneration = generation;
      const sameDocuments =
        documents.length === this.documentTargets.length &&
        documents.every((target, index) => {
          const previous = this.documentTargets[index];
          return (
            target.id === previous.id &&
            this.documentOwners.get(target) === this.documentOwners.get(previous) &&
            target.name === previous.name &&
            target.filePath === previous.filePath &&
            target.resolved === previous.resolved
          );
        });
      if (this.publishedConfig === this.configPromise && sameDocuments) {
        if (documents.length) this.panel?.refreshRerunAvailability();
        return this.targets;
      }
      if (!sameDocuments) this.documentTargets = documents;
      const targets = configured.concat(this.documentTargets);
      const commands = new Map();
      for (const { commandName, id } of configured) {
        if (!commandName) continue;
        if (
          !/^tasks:[a-z0-9-]+$/u.test(commandName) ||
          RESERVED_COMMANDS.has(commandName) ||
          commands.has(commandName)
        )
          throw new Error("Target commands require unique, unreserved tasks: names.");
        commands.set(commandName, id);
      }
      this.manager.setTargets(targets);
      this.publishedConfig = this.configPromise;
      this.retireProjectProviders();
      this.updateTargetCommands(commands);
      if (updateList)
        this.selectListHost?.getModel().setItems(targets, {
          preserveViewport: true,
          selection: { mode: "preserve-position" },
        });
      return targets;
    } catch (error) {
      if (
        controller.signal.aborted ||
        this.subscriptions !== owner ||
        this.refreshGeneration !== generation
      )
        return [];
      this.publishedConfig = null;
      this.documentTargets = [];
      controller.abort();
      this.targets = [];
      this.updateTargetCommands(new Map());
      this.selectListHost?.getModel().setItems([]);
      lumine.notifications.addError("Unable to load build targets.", { detail: error.message });
      return [];
    }
  },
  updateTargetCommands(commands) {
    for (const [name, { id, registration }] of this.targetCommands) {
      if (commands.get(name) === id) continue;
      this.subscriptions.remove(registration);
      registration.dispose();
      this.targetCommands.delete(name);
    }
    for (const [name, id] of commands) {
      if (this.targetCommands.has(name)) continue;
      const registration = lumine.commands.add("lumine-workspace", name, {
        didDispatch: () => this.runTarget(id, { commandName: name }),
      });
      this.targetCommands.set(name, { id, registration });
      this.subscriptions.add(registration);
    }
  },
  selectTask() {
    if (!this.selectListHost)
      this.selectListHost = lumine.workspace.addSelectList(
        {
          emptyMessage: "No build tasks found",
          getItemId: (target) => target.id,
          search: { getFilterText: (target) => target.name + " " + target.source },
          renderItem: (target) => ({
            primary: target.name,
            secondary: target.source,
          }),
          source: {
            mode: "snapshot",
            loadingMessage: "Loading build tasks…",
            load: () => this.refreshTargets({ updateList: false }),
          },
          commands: {
            "tasks:choose-task": {
              description: "Run the selected document or project task.",
              didDispatch: (event) => this.runTarget(event.detail.item),
            },
            "tasks:refresh-tasks": {
              description: "Reload the available document and project tasks.",
              didDispatch: ({ detail }) => detail.dialog.reload(),
            },
          },
          actions: [
            {
              command: "tasks:choose-task",
              context: "item",
              enabled: ({ item }) => this.canRunTarget(item),
              primary: true,
              disposition: "close",
              dispatch: "local",
            },
            {
              command: "tasks:refresh-tasks",
              context: "dialog",
              group: "List",
              disposition: "stay",
              dispatch: "local",
            },
          ],
        },
        { className: "tasks-targets", crumb: "Run task" },
      );
    return this.selectListHost.show();
  },
  consumeTreeViewSorting(service, delivery) {
    return this.sorting?.add(service, delivery) ?? new Disposable();
  },

  showObservedFiles() {
    if (!this.observedList)
      this.observedList = new (require("./observed-list"))(this.manager, this.sorting);
    return this.observedList.show();
  },
  canRunTarget(target) {
    if (!target || !this.manager) return false;
    if (target.projectPath) return true;
    const record = this.documentOwners.get(target);
    return (
      this.publishedGeneration === this.refreshGeneration &&
      this.documentTargets.includes(target) &&
      !!record &&
      !record.disposed &&
      this.manager.providers.get(target.providerId) === record
    );
  },
  async runTarget(requestedTarget, { reason = "manual", editor, commandName } = {}) {
    const owner = this.subscriptions;
    if (!owner || owner.disposed) return null;
    const id = typeof requestedTarget === "string" ? requestedTarget : requestedTarget?.id;
    let target = this.targets.find((candidate) => candidate.id === id);
    // The old rows remain visible during a passive refresh. Resolve a click
    // against the current definitions before taking an execution snapshot.
    if (target?.projectPath && this.publishedConfig !== this.configPromise) {
      await this.refreshTargets({ reloadConfig: false });
      if (
        this.subscriptions !== owner ||
        owner.disposed ||
        this.publishedConfig !== this.configPromise
      )
        return null;
      target = this.targets.find((candidate) => candidate.id === id);
    }
    if (!target || (commandName && commandName !== target.commandName)) return null;
    if (
      !target.projectPath &&
      (!this.canRunTarget(target) ||
        (typeof requestedTarget === "object" && requestedTarget !== target))
    )
      return null;
    let projectPlan, context;
    if (target.projectPath) {
      context = this.context(editor);
      if (!context.filePath && context.artifactPath)
        context = await this.resolveArtifactContext(context);
      if (!context || this.subscriptions !== owner || owner.disposed) return null;
      projectPlan = getTargetLoader().expandTarget(target, {
        ...context,
        projectPath: target.projectPath,
      });
    }

    const save = target.projectPath ? reason !== "save" : reason === "manual";
    if (save && lumine.config.get("tasks.saveOnBuild")) {
      const inputs = [];
      if (target.projectPath) {
        const activeBuffer = context.editor?.getBuffer();
        for (const source of this.buildSources.values()) {
          if (source.buffer !== activeBuffer && source.buffer.getFileState() === "unmodified")
            continue;
          inputs.push({ source, pathRevision: source.buffer.getPathRevision() });
        }
      } else {
        const [view] = lumine.workspace.getTextEditorsForPath(target.filePath, { exact: true });
        const source = view && this.buildSources.get(view.getBuffer());
        if (source) inputs.push({ source, pathRevision: source.buffer.getPathRevision() });
      }
      const current = () =>
        this.subscriptions === owner &&
        !owner.disposed &&
        inputs.every(
          ({ source, pathRevision }) =>
            this.buildSources.get(source.buffer) === source &&
            source.buffer.getPathRevision() === pathRevision,
        );
      try {
        await Promise.all(inputs.map(saveSource));
      } catch (error) {
        if (!current() || isSaveCancellationError(error)) return null;
        throw error;
      }
      if (!current()) return null;
    }
    if (target.projectPath) this.ensureProjectProvider(target);
    else if (this.documentOwners.get(target)?.disposed) return null;
    return this.manager.run(
      {
        providerId: target.providerId,
        filePath: target.filePath,
        reason,
        ...(target.resolved && { resolved: true }),
      },
      projectPlan,
    );
  },
  ensureProjectProvider(target) {
    if (this.projectProviders.has(target.providerId)) return;
    const manager = this.manager;
    const registration = this.manager.registerProvider({
      id: target.providerId,
      name: target.name,
      get observationMode() {
        return (
          manager.getTargets().find((candidate) => candidate.id === target.id)?.observationMode ??
          target.observationMode ??
          "write"
        );
      },
      supports: () => true,
      describeExecution: async ({ projectPlan }, signal) => {
        if (!projectPlan) throw new Error("No project target was selected.");
        const compilerLocks = await manager.commandOutputLocks(projectPlan, signal);
        const outputLocks = [...(projectPlan.outputLocks ?? []), ...compilerLocks];
        const unknownOutputs =
          outputLocks.some((lock) => lock?.scope === "profile" && lock.mode !== "shared") ||
          (compilerLocks.length > 0 && !projectPlan.artifacts?.length);
        return {
          ...projectPlan,
          outputLocks,
          ...(unknownOutputs && { artifactScope: "profile" }),
        };
      },
      collectResult: ({ job, plan, stdout, stderr }) => {
        const { parseErrors, toLinterMessages } = require("./error-parser");
        return {
          diagnostics: toLinterMessages(parseErrors(stdout + stderr, plan.errorMatch, plan.cwd)),
          artifacts: job.artifacts,
        };
      },
    });
    this.projectProviders.set(target.providerId, registration);
    this.subscriptions.add(registration);
  },
  retireProjectProviders() {
    if (!this.subscriptions || !this.projectProviders.size) return;
    const available = new Set(
      this.targets.filter((target) => target.projectPath).map((target) => target.providerId),
    );
    for (const [id, registration] of [...this.projectProviders]) {
      if (available.has(id) || this.manager.getJobs({ providerId: id, activeOnly: true }).length)
        continue;
      this.projectProviders.delete(id);
      this.subscriptions.remove(registration);
      registration.dispose();
    }
  },
  async openError(direction, event) {
    const job = this.selectedJob(event);
    if (!job?.diagnostics.length) return;
    job.errorIndex =
      ((job.errorIndex ?? -1) + direction + job.diagnostics.length) % job.diagnostics.length;
    const diagnostic = job.diagnostics[job.errorIndex];
    const [row, column] = diagnostic.location.position[0];
    return lumine.workspace.open(diagnostic.location.file, {
      initialLine: row,
      initialColumn: column,
      searchAllPanes: true,
    });
  },
  serviceState() {
    const owner = this.subscriptions;
    if (!owner || owner.disposed) return null;
    if (owner.buildServices) return owner.buildServices;
    const services = {
      owner,
      manager: this.manager,
      element: this.statusElement,
      disposed: false,
      maps: { status: new Map(), busy: new Map(), linter: new Map() },
      edges: { status: this.statusEdges, linter: this.linterEdges },
      busySelection: new ServiceSelection(),
      jobs: this.busyJobs,
      attachment: { tile: null, record: null, priority: null, attaching: false, requested: false },
      publishing: false,
      publishRequested: false,
    };
    owner.buildServices = services;
    owner.add(
      new Disposable(() => {
        services.disposed = true;
        services.busySelection.dispose();
        const tile = services.attachment.tile;
        services.attachment.tile = services.attachment.record = null;
        if (this.statusTile === tile) this.statusTile = null;
        const linters = [...services.maps.linter.values()].map((record) => record.resource);
        for (const map of Object.values(services.maps)) map.clear();
        for (const edges of Object.values(services.edges)) edges.length = 0;
        const work = [...services.jobs.values()];
        services.jobs.clear();
        const cleanup = new CompositeDisposable(new Disposable(() => tile?.destroy()));
        for (const entry of work) cleanup.add(new Disposable(() => this.disposeBusyEntry(entry)));
        for (const linter of linters) if (linter) cleanup.add(linter);
        cleanup.dispose();
      }),
    );
    return services;
  },
  ownsServices(services) {
    return Boolean(
      services &&
      !services.disposed &&
      !services.owner.disposed &&
      this.subscriptions === services.owner,
    );
  },
  consumeService(services, kind, value, create, delivery) {
    if (!this.ownsServices(services) || delivery?.live === false) return new Disposable();
    const map = services.maps[kind],
      edges = services.edges[kind];
    let record = map.get(value);
    const fresh = !record;
    if (fresh) {
      record = { value, refs: 0, resource: null, messages: null };
      map.set(value, record);
    }
    record.refs++;
    // Choose a live provider for new jobs. Existing jobs keep their handles
    // until the final registration of their particular provider disappears.
    const edge = kind === "busy" ? services.busySelection.add(record, delivery) : { record, value };
    edges?.push(edge);
    const lease = new Disposable(() => {
      if (services.disposed || map.get(value) !== record) return;
      if (kind === "busy") edge.dispose();
      else {
        const index = edges.indexOf(edge);
        if (index !== -1) edges.splice(index, 1);
      }
      record.refs--;
      if (record.refs === 0) {
        map.delete(value);
        const resource = record.resource;
        record.resource = null;
        if (kind === "busy") {
          const cleanup = new CompositeDisposable();
          for (const [id, entry] of services.jobs)
            if (entry.record === record)
              cleanup.add(new Disposable(() => this.releaseBusyJob(services, id, entry)));
          cleanup.dispose();
        }
        resource?.dispose();
      }
      if (!this.ownsServices(services)) return;
      if (kind === "status") this.updateStatusTile(services);
      else if (kind === "busy") this.reconcileBusyJobs(services);
      else this.publishDiagnostics(services);
    });
    try {
      if (fresh && create) {
        const resource = create();
        if (this.ownsServices(services) && map.get(value) === record) record.resource = resource;
        else resource?.dispose();
      }
      if (!this.ownsServices(services)) return lease;
      if (kind === "status") this.updateStatusTile(services);
      else if (kind === "busy") this.reconcileBusyJobs(services);
      else this.publishDiagnostics(services);
      return lease;
    } catch (error) {
      lease.dispose();
      throw error;
    }
  },
  consumeStatusBar(service) {
    const services = this.serviceState();
    if (!services) return new Disposable();
    return service.observeWindows((bar) => this.consumeService(services, "status", bar));
  },
  updateStatusTile(services = this.serviceState()) {
    if (!this.ownsServices(services)) return;
    const attachment = services.attachment;
    attachment.requested = true;
    if (attachment.attaching) return;
    attachment.attaching = true;
    try {
      while (attachment.requested && this.ownsServices(services)) {
        attachment.requested = false;
        const record = services.edges.status.at(-1)?.record;
        const enabled = lumine.config.get("tasks.statusBar");
        const priority = lumine.config.get("tasks.statusBarPriority");
        if (
          enabled &&
          attachment.tile &&
          attachment.record === record &&
          attachment.priority === priority
        )
          continue;
        const previous = attachment.tile;
        attachment.tile = attachment.record = null;
        if (this.statusTile === previous) this.statusTile = null;
        previous?.destroy();
        if (!this.ownsServices(services) || attachment.requested) continue;
        if (!enabled || !record) continue;
        const tile = record.value.addLeftTile({ item: services.element, priority });
        if (
          !this.ownsServices(services) ||
          attachment.requested ||
          services.edges.status.at(-1)?.record !== record ||
          !lumine.config.get("tasks.statusBar")
        ) {
          tile?.destroy();
          continue;
        }
        attachment.tile = tile;
        attachment.record = record;
        attachment.priority = priority;
        this.statusTile = tile;
      }
    } finally {
      attachment.attaching = false;
    }
  },
  updateStatus() {
    if (!this.manager || !this.statusElement) return;
    const jobs = this.manager.getJobs();
    const active = jobs.filter((job) => this.isActive(job));
    const observed = new Set(
      this.manager.getObserved().map((entry) => identityPath(entry.filePath)),
    ).size;
    const retainedIds = new Set(jobs.map((job) => job.id));
    for (const id of this.unseenJobs.keys()) {
      if (!retainedIds.has(id)) this.unseenJobs.delete(id);
    }
    if (this.isTasksPanelVisible()) {
      if (this.panel.mode === "list") this.unseenJobs.clear();
      else {
        const selected = this.panel.getSelectedJob();
        if (selected && this.unseenJobs.get(selected.id) === selected)
          this.unseenJobs.delete(selected.id);
      }
    }
    const unseen = [...this.unseenJobs.values()];
    const outcomes = ["failed", "cancelled", "passed"];
    this.statusElement.dataset.state =
      outcomes.find((state) => unseen.some((job) => job.state === state)) || "idle";
    this.statusElement.dataset.running = String(active.length > 0);
    this.statusElement.dataset.new = String(unseen.length);
    this.statusElement.dataset.observed = String(observed);
    this.statusNewIndicator.textContent = unseen.length ? String(unseen.length) : "";
    this.statusNewIndicator.hidden = unseen.length === 0;
    this.statusObservedCount.textContent = observed ? String(observed) : "";
    this.statusObservedCount.hidden = observed === 0;
    const activity = `${active.length} active task${active.length === 1 ? "" : "s"}`;
    const observations = `${observed} observed document${observed === 1 ? "" : "s"}`;
    this.statusDescription = [
      `Tasks: ${activity}, ${observations}.`,
      unseen.length
        ? `${unseen.length} new log${unseen.length === 1 ? "" : "s"}: ${outcomes
            .map((state) => {
              const count = unseen.filter((job) => job.state === state).length;
              return count ? `${count} ${state}` : null;
            })
            .filter(Boolean)
            .join(", ")}.`
        : "No new logs.",
      "Click to toggle Tasks.",
    ]
      .filter(Boolean)
      .join("\n");
    this.statusElement.setAttribute("aria-label", this.statusDescription);
    lumine.commands.invalidateAvailability();
  },
  isTasksPanelVisible() {
    const panel = this.panel;
    if (!panel || panel.isDestroyed()) return false;
    const pane = lumine.workspace.paneForItem(panel);
    return lumine.workspace.getBottomDock().isVisible() && pane?.getActiveItem() === panel;
  },
  isJobVisible(job) {
    return Boolean(
      this.isTasksPanelVisible() &&
      (this.panel.mode === "list" || this.panel.getSelectedJob() === job),
    );
  },
  consumeBusySignal(value, delivery) {
    return this.consumeService(this.serviceState(), "busy", value, undefined, delivery);
  },
  reconcileBusyJobs(services) {
    if (!this.ownsServices(services)) return;
    for (const job of services.manager.getJobs({ activeOnly: true }))
      this.startBusyJob(job, services);
  },
  disposeBusyEntry(entry) {
    const busy = entry.busy;
    entry.busy = null;
    busy?.dispose();
  },
  releaseBusyJob(services, id, entry = services?.jobs.get(id)) {
    if (!entry) return;
    if (services.jobs.get(id) === entry) services.jobs.delete(id);
    this.disposeBusyEntry(entry);
  },
  startBusyJob(job, services) {
    if (!this.ownsServices(services) || !this.isActive(job) || services.jobs.has(job.id)) return;
    const record = services.busySelection.current;
    if (!record) return;
    const entry = { record, busy: null };
    services.jobs.set(job.id, entry);
    const current = () =>
      this.ownsServices(services) &&
      this.isActive(job) &&
      services.jobs.get(job.id) === entry &&
      services.maps.busy.get(record.value) === record;
    try {
      entry.busy = record.value.create();
      if (!current()) {
        this.releaseBusyJob(services, job.id, entry);
        return;
      }
      entry.busy.add("Building " + job.name);
      if (!current()) this.releaseBusyJob(services, job.id, entry);
    } catch (error) {
      this.releaseBusyJob(services, job.id, entry);
      throw error;
    }
  },
  consumeLinterRegistry(registerIndie) {
    return this.consumeService(this.serviceState(), "linter", registerIndie, () =>
      registerIndie({ name: "Tasks", markerInvalidation: "never" }),
    );
  },
  publishDiagnostics(services = this.serviceState()) {
    if (!this.ownsServices(services)) return;
    services.publishRequested = true;
    if (services.publishing) return;
    services.publishing = true;
    try {
      while (services.publishRequested && this.ownsServices(services)) {
        services.publishRequested = false;
        const messages = services.manager.getMessages();
        for (const record of [...services.maps.linter.values()]) {
          if (!this.ownsServices(services) || services.publishRequested) break;
          if (services.maps.linter.get(record.value) !== record || !record.resource) continue;
          if (
            record.messages?.length === messages.length &&
            record.messages.every((message, index) => message === messages[index])
          )
            continue;
          record.messages = messages;
          try {
            record.resource.setAllMessages(structuredClone(messages));
          } catch (error) {
            record.messages = null;
            throw error;
          }
        }
      }
    } finally {
      services.publishing = false;
    }
  },
};
