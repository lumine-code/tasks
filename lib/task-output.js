const { Emitter } = require("lumine");

// Keep small writes together without repeatedly editing a megabyte text node.
const MERGE_LIMIT = 8192;

function lineBreaks(text, end = text.length) {
  let count = 0;
  for (let i = 0; i < end; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

// Retained for the package generation, including while the dock tab is closed.
class TaskOutput {
  constructor() {
    this.emitter = new Emitter();
    this.resetBuffer();
    this.state = "idle";
    this.targetName = "";
    this.summary = "";
    this.startedAt = null;
    this.destroyed = false;
  }

  onDidChange(callback) {
    return this.emitter.on("did-change", callback);
  }

  getText() {
    return (this.text ??= this.chunks.map((chunk) => chunk.text).join(""));
  }

  get chunks() {
    return this.blocks.slice(this.head);
  }

  resetBuffer() {
    this.blocks = [];
    this.head = 0;
    this.length = 0;
    this.breaks = 0;
    this.text = "";
  }

  start(targetName) {
    this.state = "running";
    this.targetName = targetName;
    this.startedAt = Date.now();
    this.summary = "Running…";
    this.emitter.emit("did-change", { type: "state" });
  }

  finish(state, { code, signal, error } = {}) {
    this.state = state;
    const outcome = error
      ? state === "stopped"
        ? "Unable to verify stop"
        : "Unable to start"
      : signal
        ? signal
        : code != null
          ? `Exit code ${code}`
          : "";
    const duration =
      this.startedAt == null ? "" : `${((Date.now() - this.startedAt) / 1000).toFixed(1)} s`;
    this.summary = [outcome, duration].filter(Boolean).join(" · ");
    this.emitter.emit("did-change", { type: "state" });
  }

  clear() {
    this.resetBuffer();
    this.emitter.emit("did-change", { type: "reset" });
  }

  append(text, stream = "stdout") {
    if (!text || this.destroyed) return;
    const tail = this.blocks.at(-1);
    const merged = tail?.stream === stream && tail.text.length + text.length <= MERGE_LIMIT;
    if (merged) tail.text += text;
    else this.blocks.push({ text, stream });
    const wasEmpty = this.length === 0;
    this.text = null;
    this.length += text.length;
    this.breaks += lineBreaks(text);
    const removed = this.trim();
    this.emitter.emit("did-change", {
      type: "append",
      chunk: { text, stream },
      trimmed: removed > 0,
      removed,
      merged,
      wasEmpty,
    });
  }

  // Only scan new or discarded text. A trailing newline starts an empty
  // line, so retaining N lines allows N - 1 newline characters.
  trim() {
    const characterLimit = lumine.config.get("tasks.maxOutputCharacters") || 2000000;
    const lineLimit = lumine.config.get("tasks.maxOutputLines") || 10000;
    const originalLength = this.length;
    while (this.length > characterLimit || this.breaks >= lineLimit) {
      const first = this.blocks[this.head];
      const { text } = first;
      let cut = Math.min(text.length, Math.max(0, this.length - characterLimit));
      this.breaks -= lineBreaks(text, cut);
      while (this.breaks >= lineLimit && cut < text.length) {
        const next = text.indexOf("\n", cut);
        if (next === -1) {
          cut = text.length;
          break;
        }
        cut = next + 1;
        this.breaks--;
      }
      this.length -= cut;
      if (cut === text.length) this.blocks[this.head++] = null;
      else first.text = text.slice(cut);
    }
    // Drop references immediately, compact the queue only occasionally.
    if (this.head >= 64 && this.head * 2 >= this.blocks.length) {
      this.blocks = this.blocks.slice(this.head);
      this.head = 0;
    }
    return originalLength - this.length;
  }

  destroy() {
    this.destroyed = true;
    this.emitter.dispose();
    this.resetBuffer();
  }
}

module.exports = TaskOutput;
