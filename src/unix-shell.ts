/**
 * Build JCL that runs a shell command under z/OS UNIX System Services
 * via BPXBATCH. `submitUnixJob` submits that JCL through the existing
 * JES FTP path. Plain z/OS jobs stay on `submitJob`.
 */

/** Options for a UNIX System Services shell job. */
export interface UnixJobOptions {
  /** 1–8 character job name. Defaults to `USSCMD`. */
  jobName?: string;
  /** Accounting information on the JOB statement. */
  account?: string;
  /** One-character job class (`A`–`Z` or `0`–`9`). Defaults to `A`. */
  class?: string;
  /**
   * Remote file name for the JES FTP store.
   * Defaults to the job name plus `.jcl`.
   */
  remoteFileName?: string;
}

/** BPXBATCH rejects a JCL PARM string longer than this. */
const MAX_PARM_LENGTH = 100;

/** Upper bound of the STDPARM parameter file (64 KiB). */
const MAX_STDPARM_LENGTH = 65_536;

const DEFAULT_JOB_NAME = "USSCMD";
const DEFAULT_CLASS = "A";

const JOB_NAME = /^[A-Z$#@][A-Z0-9$#@]{0,7}$/;
const ACCOUNT = /^[A-Z0-9$#@]{1,35}$/;
const JOB_CLASS = /^[A-Z0-9]$/;
const REMOTE_NAME = /^[A-Za-z0-9$#@._-]{1,44}$/;

/**
 * JCL for one BPXBATCH step that runs `command` under the shell.
 *
 * The JOB statement follows the module's existing card:
 * `//name JOB ,CLASS=A,MSGCLASS=X`. `STDOUT` and `STDERR` go to SYSOUT.
 * The shell text is `PARM='SH …'` when that text is at most 100 characters,
 * and an in-stream STDPARM data set otherwise.
 */
export function buildUnixJobJcl(command: string, options?: UnixJobOptions): string {
  const shell = validateCommand(command);
  const jobName = normalizeJobName(options?.jobName ?? DEFAULT_JOB_NAME);
  const jobClass = normalizeClass(options?.class ?? DEFAULT_CLASS);
  const account = normalizeAccount(options?.account);
  const parm = `SH ${shell}`;
  if (parm.length > MAX_STDPARM_LENGTH) {
    throw new Error(
      `Shell command is too long for BPXBATCH (STDPARM holds at most ${MAX_STDPARM_LENGTH} bytes)`,
    );
  }

  const accounting = account === undefined ? "," : `(${account}),`;
  const job = jclStatement(jobName, `JOB ${accounting}CLASS=${jobClass},MSGCLASS=X`);
  if (job.length > 71) {
    throw new Error("Accounting information is too long for the JOB statement");
  }

  const lines = [job, ...execStep(parm), stdoutDd(), stderrDd()];
  return `${lines.join("\r\n")}\r\n`;
}

/** Remote STOR name used when submitting {@link buildUnixJobJcl}. */
export function unixJobRemoteFileName(options?: UnixJobOptions): string {
  if (options?.remoteFileName !== undefined) {
    if (!REMOTE_NAME.test(options.remoteFileName)) {
      throw new Error(
        "Invalid remote file name: use 1-44 letters, digits, or the characters $, #, @, ., _, -",
      );
    }
    return options.remoteFileName;
  }
  return `${normalizeJobName(options?.jobName ?? DEFAULT_JOB_NAME).toLowerCase()}.jcl`;
}

function validateCommand(command: string): string {
  if (typeof command !== "string" || command.trim() === "") {
    throw new Error("Shell command must be a non-empty string");
  }
  // BPXBATCH takes the parameter bytes as written. Keep the job in single-byte
  // ASCII so the FTP ASCII transfer and the PARM/STDPARM text stay intact.
  if (/[^\x20-\x7e]/.test(command)) {
    throw new Error("Shell command must be a single line of printable ASCII characters");
  }
  return command;
}

function normalizeJobName(jobName: string): string {
  const upper = jobName.toUpperCase();
  if (!JOB_NAME.test(upper)) {
    throw new Error(
      `Invalid job name "${jobName}": use 1-8 letters, digits, or national characters ($, #, @), and do not start with a digit`,
    );
  }
  return upper;
}

function normalizeClass(jobClass: string): string {
  const upper = jobClass.toUpperCase();
  if (!JOB_CLASS.test(upper)) {
    throw new Error(`Invalid job class "${jobClass}": must be a single letter or digit`);
  }
  return upper;
}

function normalizeAccount(account: string | undefined): string | undefined {
  if (account === undefined) return undefined;
  const upper = account.toUpperCase();
  if (!ACCOUNT.test(upper)) {
    throw new Error("Invalid account: use 1-35 letters, digits, or national characters ($, #, @)");
  }
  return upper;
}

/** `//NAME     OPERATION …` with the operation starting in column 12. */
function jclStatement(name: string, operationAndOperands: string): string {
  return `//${name.padEnd(8)} ${operationAndOperands}`;
}

function stdoutDd(): string {
  return jclStatement("STDOUT", "DD SYSOUT=*");
}

function stderrDd(): string {
  return jclStatement("STDERR", "DD SYSOUT=*");
}

function execStep(parm: string): string[] {
  if (parm.length <= MAX_PARM_LENGTH) {
    const parmLines = tryParmExec(parm);
    if (parmLines) return parmLines;
  }
  return stdparmExec(parm);
}

/**
 * EXEC PGM=BPXBATCH with `PARM='SH …'`.
 *
 * Returns undefined when the quoted PARM cannot be continued legally
 * (column 71 would be an apostrophe). The caller falls back to STDPARM,
 * which has no 100-byte PARM limit.
 *
 * A quoted parameter that spans cards must fill through column 71, must not
 * put an apostrophe in that column, and must resume in column 16.
 */
function tryParmExec(parm: string): string[] | undefined {
  if (parm.length > MAX_PARM_LENGTH) {
    throw new Error("BPXBATCH PARM cannot exceed 100 characters");
  }
  const escaped = parm.replaceAll("'", "''").replaceAll("&", "&&");
  const exec = jclStatement("BPX", "EXEC PGM=BPXBATCH");
  const single = `${exec},PARM='${escaped}'`;
  if (single.length <= 71) return [single];

  // The whole PARM='…' still fits on one continuation card (columns 4–71).
  const parmClause = `PARM='${escaped}'`;
  if (parmClause.length <= 68) {
    return [`${exec},`, `// ${parmClause}`];
  }

  const take = takeThroughColumn71(escaped);
  if (take === undefined) return undefined;
  const contentStart = 71 - take + 1;
  const keywordStart = contentStart - "PARM='".length;
  if (keywordStart < 4 || keywordStart > 16) return undefined;
  const first = `//${" ".repeat(keywordStart - 3)}PARM='${escaped.slice(0, take)}`;
  if (first.length !== 71) return undefined;

  const lines = [`${exec},`, markContinued(first)];
  let rest = escaped.slice(take);
  const cont = `//${" ".repeat(13)}`;
  while (rest.length > 0) {
    if (rest.length + 1 <= 56) {
      lines.push(`${cont}${rest}'`);
      return lines;
    }
    // Column 71 of a continued quoted line is part of the value and cannot
    // be the apostrophe that would end (or split) the JCL string.
    if (rest[55] === "'") return undefined;
    lines.push(markContinued(`${cont}${rest.slice(0, 56)}`));
    rest = rest.slice(56);
  }
  lines.push(`${cont}'`);
  return lines;
}

/** Column 72 marks the continuation. It is not part of the PARM text. */
function markContinued(line: string): string {
  return `${line}X`;
}

/**
 * How many leading characters of `escaped` land on the first PARM card
 * while ending on column 71 with a non-apostrophe. Starting the operand
 * in columns 4–16 is what makes the range 50–62.
 */
function takeThroughColumn71(escaped: string): number | undefined {
  const upper = Math.min(62, escaped.length);
  for (let take = upper; take >= 50; take--) {
    if (escaped[take - 1] !== "'") return take;
  }
  return undefined;
}

function stdparmExec(parm: string): string[] {
  return [
    jclStatement("BPX", "EXEC PGM=BPXBATCH"),
    jclStatement("STDPARM", "DD *,DLM=@@"),
    ...stdparmRecords(parm),
    "@@",
  ];
}

/**
 * In-stream STDPARM records. z/OS joins the records with a single blank,
 * so a break replaces a space already present in the parameter text.
 * Each record stays within 80 columns, and none of them can start with the
 * `@@` delimiter.
 */
function stdparmRecords(parm: string): string[] {
  const max = 80;
  if (parm.length <= max) return [guardDelimiter(parm)];

  const lines: string[] = [];
  let rest = parm;
  while (rest.length > max) {
    const breakAt = rest.lastIndexOf(" ", max);
    if (breakAt <= 0) {
      throw new Error(
        "Shell command has a token longer than 80 characters; it cannot be passed on an in-stream STDPARM record",
      );
    }
    lines.push(guardDelimiter(rest.slice(0, breakAt)));
    rest = rest.slice(breakAt + 1);
  }
  lines.push(guardDelimiter(rest));
  return lines;
}

function guardDelimiter(record: string): string {
  if (record.startsWith("@@")) {
    throw new Error(
      "Shell command cannot contain a line that starts with the STDPARM delimiter @@",
    );
  }
  return record;
}
