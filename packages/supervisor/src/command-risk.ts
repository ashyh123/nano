/**
 * Token-based detection of irreversible or credential-exposing shell commands.
 *
 * This is a guardrail against mistakes and prompt injection, not a security boundary:
 * a shell command can always be obfuscated. Use the Seatbelt sandbox for isolation.
 */

const MAX_NESTING_DEPTH = 4;

const WRAPPER_COMMANDS: ReadonlySet<string> = new Set([
  "command",
  "builtin",
  "env",
  "exec",
  "nice",
  "nohup",
  "stdbuf",
  "time",
  "timeout",
  "xargs",
]);

const SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);

const INTERPRETER_RE = /^(?:python[\d.]*|node|bun|deno|ruby|perl|php|osascript)$/;

const FILE_READING_COMMANDS: ReadonlySet<string> = new Set([
  ".",
  "awk",
  "base64",
  "bat",
  "cat",
  "cp",
  "find",
  "grep",
  "head",
  "less",
  "ls",
  "more",
  "mv",
  "openssl",
  "rg",
  "rsync",
  "scp",
  "sed",
  "source",
  "strings",
  "tail",
  "tar",
  "xxd",
  "zip",
]);

const SENSITIVE_PATH_RE =
  /(?:^|[/=:@])(?:\.ssh|\.aws|\.gnupg|\.netrc|\.config\/gh|\.env(?:\.(?!example\b|sample\b|template\b)[\w-]+)?)(?:\/|$)/;

const DESTRUCTIVE_INLINE_CODE_RE =
  /\b(?:rmtree|rmSync|rmdirSync|unlinkSync|rm_rf|child_process|subprocess)\b|\bos\.(?:remove|unlink|system|popen)\b|\bfs\.(?:promises\.)?(?:rm|unlink)\b|\bdo shell script\b/;

const CURL_UPLOAD_FLAG_RE =
  /^(?:-[a-zA-Z]*[dFT].*|--(?:data(?:-[a-z]+)?|form(?:-string)?|json|upload-file)(?:=.*)?)$/;

interface CommandSegment {
  words: string[];
  /** True when stdin comes from the previous segment through a pipe. */
  piped: boolean;
}

interface ParsedCommand {
  segments: CommandSegment[];
  /** Bodies of `$(...)`, backtick and `<(...)` substitutions. */
  nested: string[];
}

function readParenthesized(input: string, start: number): { body: string; end: number } {
  let depth = 1;
  let i = start;
  while (i < input.length && depth > 0) {
    if (input[i] === "\\") i += 1;
    else if (input[i] === "(") depth += 1;
    else if (input[i] === ")") depth -= 1;
    i += 1;
  }
  return { body: input.slice(start, depth === 0 ? i - 1 : i), end: i };
}

function parseCommand(input: string): ParsedCommand {
  const segments: CommandSegment[] = [];
  const nested: string[] = [];
  let words: string[] = [];
  let word = "";
  let hasWord = false;
  let piped = false;
  let quote: "'" | '"' | undefined;

  const endWord = (): void => {
    if (hasWord) words.push(word);
    word = "";
    hasWord = false;
  };
  const endSegment = (nextPiped: boolean): void => {
    endWord();
    if (words.length > 0) segments.push({ words, piped });
    words = [];
    piped = nextPiped;
  };

  let i = 0;
  while (i < input.length) {
    const ch = input[i] as string;
    const next = input[i + 1];

    if (quote === "'") {
      if (ch === "'") quote = undefined;
      else word += ch;
      i += 1;
      continue;
    }
    if (ch === "\\") {
      if (next !== undefined && next !== "\n") {
        word += next;
        hasWord = true;
      }
      i += 2;
      continue;
    }
    if ((ch === "$" && next === "(") || (!quote && ch === "<" && next === "(")) {
      const { body, end } = readParenthesized(input, i + 2);
      nested.push(body);
      word += "$()";
      hasWord = true;
      i = end;
      continue;
    }
    if (ch === "`") {
      const close = input.indexOf("`", i + 1);
      const end = close === -1 ? input.length : close;
      nested.push(input.slice(i + 1, end));
      word += "$()";
      hasWord = true;
      i = end + 1;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = undefined;
      else word += ch;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasWord = true;
      i += 1;
      continue;
    }
    if (ch === "|" && next !== "|") {
      endSegment(true);
      i += next === "&" ? 2 : 1;
      continue;
    }
    if (ch === "&" && (next === ">" || input[i - 1] === ">")) {
      i += 1;
      continue;
    }
    if (";|&\n\r(){}".includes(ch)) {
      endSegment(false);
      i += 1;
      continue;
    }
    if (/\s/.test(ch) || ch === "<" || ch === ">") {
      endWord();
      i += 1;
      continue;
    }
    word += ch;
    hasWord = true;
    i += 1;
  }
  endSegment(false);
  return { segments, nested };
}

function commandName(word: string): string {
  return (word.split("/").pop() ?? word).toLowerCase();
}

function hasShortFlag(args: readonly string[], flags: string): boolean {
  return args.some((arg) => /^-[a-zA-Z]+$/.test(arg) && [...flags].some((f) => arg.includes(f)));
}

/** Drops leading `VAR=x` assignments and wrappers such as `env`, `xargs` or `timeout 5`. */
function unwrap(words: readonly string[]): string[] {
  let rest = [...words];
  while (rest.length > 0) {
    const head = rest[0] as string;
    if (/^[A-Za-z_]\w*=/.test(head)) {
      rest = rest.slice(1);
      continue;
    }
    if (!WRAPPER_COMMANDS.has(commandName(head))) break;
    rest = rest.slice(1);
    while (rest[0] !== undefined && /^(?:-|\d+[smhd]?$|[A-Za-z_]\w*=)/.test(rest[0])) {
      rest = rest.slice(1);
    }
  }
  return rest;
}

function gitRisk(args: readonly string[]): string | undefined {
  let i = 0;
  while (i < args.length && args[i]?.startsWith("-")) {
    i += args[i] === "-C" || args[i] === "-c" ? 2 : 1;
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (sub === "push") return "Push to git remote";
  if (sub === "reset" && rest.includes("--hard")) {
    return "Hard reset discarding uncommitted changes";
  }
  if (sub === "clean" && (hasShortFlag(rest, "f") || rest.includes("--force"))) {
    return "Deletes untracked files (git clean)";
  }
  return undefined;
}

function segmentRisk(segment: CommandSegment, depth: number): string | undefined {
  const [head, ...args] = unwrap(segment.words);
  if (head === undefined) return undefined;
  const name = commandName(head);

  if (name === "sudo" || name === "doas") return "Privileged command execution";

  if (name === "rm" && (hasShortFlag(args, "rR") || args.includes("--recursive"))) {
    return "Recursive delete (rm -r)";
  }
  if (name === "find") {
    if (args.includes("-delete")) return "Bulk delete (find -delete)";
    const execIdx = args.findIndex((arg) => /^-(?:exec|execdir|ok|okdir)$/.test(arg));
    if (execIdx !== -1) {
      const inner = segmentRisk({ words: args.slice(execIdx + 1), piped: false }, depth);
      if (inner) return inner;
    }
  }
  if (name === "git") {
    const risk = gitRisk(args);
    if (risk) return risk;
  }

  if (SHELLS.has(name)) {
    const codeFlag = args.findIndex((arg) => /^-[a-zA-Z]*c$/.test(arg));
    const code = codeFlag === -1 ? undefined : args[codeFlag + 1];
    if (code !== undefined && !code.startsWith("$()")) {
      const inner = detectHighRiskCommand(code, depth + 1);
      if (inner) return inner;
    } else if (segment.piped || args.includes("$()")) {
      return "Executes piped or generated content in a shell";
    }
  }
  if (name === "eval") {
    return args.includes("$()")
      ? "Executes generated content in a shell"
      : detectHighRiskCommand(args.join(" "), depth + 1);
  }
  if (INTERPRETER_RE.test(name)) {
    if (segment.piped && args.every((arg) => arg === "-")) {
      return "Executes piped content in an interpreter";
    }
    if (args.some((arg) => DESTRUCTIVE_INLINE_CODE_RE.test(arg))) {
      return "Inline script deletes files or spawns processes";
    }
  }

  if (name === "curl" && args.some((arg) => CURL_UPLOAD_FLAG_RE.test(arg))) {
    return "Uploads data via curl";
  }
  if (name === "wget" && args.some((arg) => /^--(?:post|body)-(?:data|file)/.test(arg))) {
    return "Uploads data via wget";
  }
  if (
    name === "scp" ||
    name === "sftp" ||
    (name === "rsync" && args.some((arg) => /^[^/-][^/]*:/.test(arg)))
  ) {
    return `Copies files to or from a remote host (${name})`;
  }

  if (FILE_READING_COMMANDS.has(name) && args.some((arg) => SENSITIVE_PATH_RE.test(arg))) {
    return "Accesses credential files";
  }
  return undefined;
}

/** Returns why a shell command needs explicit approval, or `undefined` when nothing was found. */
export function detectHighRiskCommand(command: string, depth = 0): string | undefined {
  if (depth > MAX_NESTING_DEPTH) return "Deeply nested shell command";
  const { segments, nested } = parseCommand(command);
  for (const segment of segments) {
    const risk = segmentRisk(segment, depth);
    if (risk) return risk;
  }
  for (const body of nested) {
    const risk = detectHighRiskCommand(body, depth + 1);
    if (risk) return risk;
  }
  return undefined;
}
