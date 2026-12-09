import fs from "node:fs";
import path from "node:path";

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3, trace: 4 };

export class Logger {
  constructor({ level = "info", file = null, prefix = "dot2api" } = {}) {
    this.level = LEVELS[level] ?? 2;
    this.prefix = prefix;
    this.file = file;
    if (file) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      this.stream = fs.createWriteStream(file, { flags: "a" });
    }
  }

  child(prefix) {
    const child = Object.create(this);
    child.prefix = `${this.prefix}:${prefix}`;
    return child;
  }

  write(level, args) {
    const line = `[${new Date().toISOString()}] ${level.toUpperCase().padEnd(5)} ${this.prefix} ${args
      .map((a) => (typeof a === "string" ? a : safeJson(a)))
      .join(" ")}`;
    if ((LEVELS[level] ?? 2) <= this.level) {
      (level === "error" ? console.error : console.log)(line);
    }
    this.stream?.write(line + "\n");
  }

  error(...a) { this.write("error", a); }
  warn(...a) { this.write("warn", a); }
  info(...a) { this.write("info", a); }
  debug(...a) { this.write("debug", a); }
  trace(...a) { this.write("trace", a); }
}

function safeJson(value) {
  try {
    const text = JSON.stringify(value);
    return text && text.length > 1200 ? text.slice(0, 1200) + "…" : text;
  } catch {
    return String(value);
  }
}