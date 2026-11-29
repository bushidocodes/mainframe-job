/**
 * Local checks for a JCL deck, plus the JOB-card rewrite used by TYPRUN=SCAN.
 *
 * This is intentionally a small subset of the z/OS converter: card columns,
 * the leading JOB statement, and the name and operation fields. It does not
 * open a connection and it does not try to be the interpreter.
 */

/** One finding from {@link validateJcl}. Column and line are 1-based. */
export interface JclProblem {
  line: number;
  column: number;
  /**
   * Errors are deck mistakes. Warnings are flagged and still submitted;
   * content in columns 73–80 is a warning because z/OS ignores that field.
   */
  severity: "error" | "warning";
  message: string;
}

/** Thrown by `submitJob` when validation is enabled and the deck has errors. */
export class JclValidationError extends Error {
  readonly problems: readonly JclProblem[];

  constructor(problems: readonly JclProblem[]) {
    const errors = problems.filter((entry) => entry.severity === "error");
    super(
      `JCL validation failed: ${errors
        .map((entry) => `line ${entry.line}: ${entry.message}`)
        .join("; ")}`,
    );
    this.name = "JclValidationError";
    this.problems = problems;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

const NAME_CHARS = /^[A-Za-z0-9@#$]+$/;

/**
 * Checks JCL text and returns every problem found. An empty list means the
 * deck passed these rules. The function never throws for bad JCL.
 */
export function validateJcl(jcl: string): JclProblem[] {
  const problems: JclProblem[] = [];
  const lines = splitText(jcl);
  const scan = new Scan();
  for (let index = 0; index < lines.length; index++) {
    const body = lines[index]?.body ?? "";
    const line = index + 1;
    problems.push(...columnProblems(body, line), ...scan.inspect(body, line));
  }
  if (!scan.sawStatement) {
    problems.push(problem("error", 1, 1, "JCL contains no JOB statement"));
  }
  return problems;
}

/**
 * Returns JCL with `TYPRUN=SCAN` on the first JOB card.
 *
 * An existing `TYPRUN=` parameter is overwritten. Otherwise `TYPRUN=SCAN` is
 * added to the end of that statement's parameters, on a continuation line
 * when column 71 has no room. Text with no leading JOB card is returned
 * unchanged. Quoted parameter text is not treated as a `TYPRUN` keyword.
 */
export function applyTyprunScan(jcl: string): string {
  const lines = splitText(jcl);
  const indexes = jobStatementIndexes(lines.map((line) => line.body));
  if (indexes == null) return jcl;

  let found = false;
  for (const index of indexes) {
    const record = lines[index];
    if (record == null) continue;
    const rewritten = rewriteTyprun(record.body, index === indexes[0]);
    if (!rewritten.found) continue;
    found = true;
    record.body = rewritten.body;
  }
  if (!found) appendTyprun(lines, indexes);
  return stitch(lines);
}

interface Control {
  kind: "null" | "unnamed" | "named";
  name: string | null;
  nameColumn: number;
  operation: string | null;
  operationColumn: number;
  operand: string;
}

interface Instream {
  delimiter: string;
  /** `DD *` also ends at the next `//` statement. `DD DATA` and `DLM=` do not. */
  endOnJcl: boolean;
}

interface TextLine {
  body: string;
  ending: string;
}

class Scan {
  sawStatement = false;
  private expectContinuation = false;
  /** Parameter text of a DD statement that still continues onto the next line. */
  private ddParams: string | null = null;
  private instream: Instream | null = null;

  inspect(body: string, line: number): JclProblem[] {
    const instreamLine = this.takeInstream(body);
    if (instreamLine === "data" || instreamLine === "delimiter") return [];
    if (body.trim() === "") {
      this.breakContinuation();
      return [];
    }
    if (body.startsWith("//*")) {
      this.breakContinuation();
      return [];
    }
    if (body.startsWith("/*")) return this.delimiter(line);
    if (!body.startsWith("//")) return this.notJcl(line);

    const parsed = parseControl(body);
    if (this.expectContinuation && parsed.kind === "unnamed") {
      this.absorbContinuation(parsed.operand, body);
      return [];
    }
    this.ddParams = null;
    this.expectContinuation = false;
    return this.statement(parsed, body, line);
  }

  private takeInstream(body: string): "data" | "delimiter" | "jcl" {
    const instream = this.instream;
    if (instream == null) return "jcl";
    if (instream.endOnJcl && body.startsWith("//")) {
      this.instream = null;
      return "jcl";
    }
    if (body.startsWith(instream.delimiter)) {
      this.instream = null;
      return "delimiter";
    }
    return "data";
  }

  private delimiter(line: number): JclProblem[] {
    this.breakContinuation();
    if (this.sawStatement) return [];
    this.sawStatement = true;
    return [problem("error", line, 1, "the first statement must be a JOB card")];
  }

  private notJcl(line: number): JclProblem[] {
    const problems = [problem("error", line, 1, "JCL statement must start with //")];
    if (!this.sawStatement) {
      problems.push(problem("error", line, 1, "the first statement must be a JOB card"));
    }
    this.sawStatement = true;
    this.breakContinuation();
    return problems;
  }

  private statement(parsed: Control, body: string, line: number): JclProblem[] {
    const isFirst = !this.sawStatement;
    this.sawStatement = true;
    if (parsed.kind === "null") {
      return isFirst ? [problem("error", line, 1, "the first statement must be a JOB card")] : [];
    }

    const isJob = parsed.operation?.toUpperCase() === "JOB";
    const problems: JclProblem[] = [];
    if (isFirst && !isJob) {
      problems.push(problem("error", line, 1, "the first statement must be a JOB card"));
    }
    problems.push(...nameProblems(parsed, isJob, line), ...operationProblems(parsed, line));
    this.finishStatement(parsed.operation, parsed.operand, body);
    return problems;
  }

  private finishStatement(operation: string | null, operand: string, body: string): void {
    const continued = isContinued(body);
    if (operation?.toUpperCase() !== "DD") {
      this.ddParams = null;
      this.expectContinuation = continued;
      return;
    }
    const params = splitParamsAndComment(operand).params;
    if (continued) {
      this.ddParams = params;
      this.expectContinuation = true;
      return;
    }
    this.ddParams = null;
    this.expectContinuation = false;
    this.instream = instreamOf(params);
  }

  private absorbContinuation(operand: string, body: string): void {
    if (this.ddParams != null) {
      this.ddParams += splitParamsAndComment(operand).params;
    }
    if (isContinued(body)) {
      this.expectContinuation = true;
      return;
    }
    this.expectContinuation = false;
    if (this.ddParams != null) {
      this.instream = instreamOf(this.ddParams);
      this.ddParams = null;
    }
  }

  private breakContinuation(): void {
    this.expectContinuation = false;
    this.ddParams = null;
  }
}

function columnProblems(body: string, line: number): JclProblem[] {
  const problems: JclProblem[] = [];
  if (body.length > 80) {
    problems.push(
      problem("error", line, 81, `line is ${body.length} characters; the maximum is 80`),
    );
  }
  // Columns 73–80 are the sequence field. Column 72 is the continuation column.
  if (/[^ ]/.test(body.slice(72, 80))) {
    problems.push(problem("warning", line, 73, "content beyond column 72"));
  }
  return problems;
}

function nameProblems(parsed: Control, isJob: boolean, line: number): JclProblem[] {
  const label = isJob ? "job name" : "name field";
  if (parsed.name == null) {
    return isJob ? [problem("error", line, 3, "job name must be 1 to 8 characters")] : [];
  }
  const problems: JclProblem[] = [];
  const { name, nameColumn } = parsed;
  if (name.length < 1 || name.length > 8) {
    problems.push(problem("error", line, nameColumn, `${label} must be 1 to 8 characters`));
  }
  if (!NAME_CHARS.test(name)) {
    problems.push(
      problem(
        "error",
        line,
        nameColumn,
        `${label} must contain only alphanumeric or national (@#$) characters`,
      ),
    );
  }
  if (/^[0-9]/.test(name)) {
    problems.push(problem("error", line, nameColumn, `${label} must not start with a digit`));
  }
  return problems;
}

function operationProblems(parsed: Control, line: number): JclProblem[] {
  if (parsed.operation == null) {
    return [problem("error", line, parsed.operationColumn, "missing operation field")];
  }
  if (!/^[A-Za-z]{1,8}$/.test(parsed.operation)) {
    return [problem("error", line, parsed.operationColumn, "operation must be 1 to 8 letters")];
  }
  return [];
}

function parseControl(body: string): Control {
  const after = body.slice(2, 71);
  if (after.trim() === "") {
    return {
      kind: "null",
      name: null,
      nameColumn: 3,
      operation: null,
      operationColumn: 3,
      operand: "",
    };
  }
  if (after[0] === " ") return parseUnnamed(after);
  return parseNamed(after);
}

function parseUnnamed(after: string): Control {
  const trimmed = after.trimStart();
  const operation = /^\S+/.exec(trimmed)?.[0] ?? null;
  const spaces = after.length - trimmed.length;
  const operand = operation == null ? "" : trimmed.slice(operation.length).trimStart();
  return {
    kind: "unnamed",
    name: null,
    nameColumn: 3,
    operation,
    operationColumn: 3 + spaces,
    operand,
  };
}

function parseNamed(after: string): Control {
  const name = /^\S+/.exec(after)?.[0] ?? "";
  const rest = after.slice(name.length);
  const gap = /^\s*/.exec(rest)?.[0].length ?? 0;
  const tail = rest.slice(gap);
  const operation = /^\S+/.exec(tail)?.[0] ?? null;
  const operand = operation == null ? "" : tail.slice(operation.length).trimStart();
  return {
    kind: "named",
    name,
    nameColumn: 3,
    operation,
    operationColumn: 3 + name.length + gap,
    operand,
  };
}

/** A statement continues when column 72 is non-blank or columns 1–71 end in a comma. */
function isContinued(body: string): boolean {
  const column72 = body.length >= 72 ? body[71] : undefined;
  return body.slice(0, 71).trimEnd().endsWith(",") || (column72 !== undefined && column72 !== " ");
}

function instreamOf(params: string): Instream | null {
  let star = false;
  let data = false;
  let delimiter: string | null = null;
  for (const part of splitParameters(params)) {
    if (part === "*") star = true;
    else if (/^DATA$/i.test(part)) data = true;
    else if (/^DLM=/i.test(part)) delimiter = unquote(part.slice(4));
  }
  if (!star && !data) return null;
  if (delimiter != null && delimiter !== "") return { delimiter, endOnJcl: false };
  if (data) return { delimiter: "/*", endOnJcl: false };
  return { delimiter: "/*", endOnJcl: true };
}

function splitParameters(params: string): string[] {
  const parts: string[] = [];
  let current = "";
  let index = 0;
  while (index < params.length) {
    const char = params[index];
    if (char === "'" || char === '"') {
      const end = endOfQuote(params, index);
      current += params.slice(index, end);
      index = end;
      continue;
    }
    if (char === ",") {
      parts.push(current.trim());
      current = "";
      index++;
      continue;
    }
    current += char ?? "";
    index++;
  }
  if (current.trim() !== "") parts.push(current.trim());
  return parts.filter((part) => part !== "");
}

function problem(
  severity: JclProblem["severity"],
  line: number,
  column: number,
  message: string,
): JclProblem {
  return { severity, line, column, message };
}

function jobStatementIndexes(lines: readonly string[]): number[] | null {
  let start = -1;
  for (let index = 0; index < lines.length; index++) {
    const body = lines[index] ?? "";
    if (body.trim() === "" || body.startsWith("//*")) continue;
    if (isJobOpener(body)) {
      start = index;
      break;
    }
    return null;
  }
  if (start < 0) return null;

  const indexes = [start];
  let cursor = start;
  while (isContinued(lines[cursor] ?? "")) {
    const next = cursor + 1;
    const body = lines[next];
    if (body == null || !isContinuationLine(body)) break;
    indexes.push(next);
    cursor = next;
  }
  return indexes;
}

function isJobOpener(body: string): boolean {
  return /^\/\/\S+\s+JOB\b/i.test(body.slice(0, 71).trimEnd());
}

function isContinuationLine(body: string): boolean {
  return body.startsWith("//") && !body.startsWith("//*") && (body.length < 3 || body[2] === " ");
}

function rewriteTyprun(body: string, opener: boolean): { body: string; found: boolean } {
  const tail = body.slice(71);
  const card = body.slice(0, 71).trimEnd();
  const { head, operand } = splitHead(card, opener);
  const { params, comment } = splitParamsAndComment(operand);
  const replaced = replaceTyprun(params);
  if (!replaced.found) return { body, found: false };
  // Already TYPRUN=SCAN. Keep the record so a sequence field in columns 73–80 stays put.
  if (replaced.params === params) return { body, found: true };
  return { body: joinCard(head + replaced.params + comment, tail), found: true };
}

function appendTyprun(lines: TextLine[], indexes: readonly number[]): void {
  const index = indexes[indexes.length - 1];
  const record = index == null ? undefined : lines[index];
  if (index == null || record == null) return;

  const tail = record.body.slice(71);
  const card = record.body.slice(0, 71).trimEnd();
  const { head, operand } = splitHead(card, index === indexes[0]);
  const { params, comment } = splitParamsAndComment(operand);
  const insertion = typrunInsertion(head, params);
  const revised = head + params + insertion + comment;
  if (revised.length <= 71) {
    record.body = joinCard(revised, tail);
    return;
  }

  const needsComma = !params.trimEnd().endsWith(",");
  const withComma = needsComma ? `${params},` : params;
  const continued = head + withComma;
  const commentText = comment.trim();
  const typrun = commentText === "" ? "TYPRUN=SCAN" : `TYPRUN=SCAN ${commentText}`;
  if (continued.length <= 71) {
    record.body = joinCard(continued, tail);
    insertAfter(lines, index, `// ${typrun}`);
    return;
  }
  // The separating comma does not fit in columns 1–71. Column 72 only marks
  // the continuation, so the comma has to start the next card's operand.
  const column72 = tail[0];
  const marker = column72 == null || column72 === " " ? "X" : column72;
  record.body = `${record.body.slice(0, 71)}${marker}${tail.slice(1)}`;
  insertAfter(lines, index, `// ${needsComma ? "," : ""}${typrun}`);
}

function typrunInsertion(head: string, params: string): string {
  if (params.trim() === "") return head.endsWith(" ") ? "TYPRUN=SCAN" : " TYPRUN=SCAN";
  return params.trimEnd().endsWith(",") ? "TYPRUN=SCAN" : ",TYPRUN=SCAN";
}

function splitHead(card: string, opener: boolean): { head: string; operand: string } {
  if (!opener) {
    const head = /^\/\/ */.exec(card)?.[0] ?? "//";
    return { head, operand: card.slice(head.length) };
  }
  const match = /^\/\/\S+\s+JOB\b/i.exec(card);
  if (match == null) return { head: card, operand: "" };
  const spaced = card[match[0].length] === " " ? match[0].length + 1 : match[0].length;
  return { head: card.slice(0, spaced), operand: card.slice(spaced) };
}

/** Keeps a sequence field in columns 72–80 aligned when the statement still fits. */
function joinCard(statement: string, tail: string): string {
  if (tail === "" || statement.length >= 71) return statement + tail;
  return statement.padEnd(71, " ") + tail;
}

function replaceTyprun(params: string): { params: string; found: boolean } {
  let found = false;
  let out = "";
  let index = 0;
  while (index < params.length) {
    const char = params[index];
    if (char === "'" || char === '"') {
      const end = endOfQuote(params, index);
      out += params.slice(index, end);
      index = end;
      continue;
    }
    const match = /^TYPRUN=[^,\s]+/i.exec(params.slice(index));
    if (match?.[0] != null) {
      found = true;
      out += "TYPRUN=SCAN";
      index += match[0].length;
      continue;
    }
    out += char ?? "";
    index++;
  }
  return { params: out, found };
}

function splitParamsAndComment(operand: string): { params: string; comment: string } {
  let index = 0;
  while (index < operand.length) {
    const char = operand[index];
    if (char === "'" || char === '"') {
      index = endOfQuote(operand, index);
      continue;
    }
    if (char === " " || char === "\t") {
      return { params: operand.slice(0, index), comment: operand.slice(index) };
    }
    index++;
  }
  return { params: operand, comment: "" };
}

function endOfQuote(text: string, start: number): number {
  const quote = text[start];
  if (quote !== "'" && quote !== '"') return start + 1;
  let index = start + 1;
  while (index < text.length) {
    if (text[index] === quote) {
      if (text[index + 1] === quote) {
        index += 2;
        continue;
      }
      return index + 1;
    }
    index++;
  }
  return text.length;
}

function unquote(value: string): string {
  const quote = value[0];
  if ((quote === "'" || quote === '"') && value.length >= 2 && value.endsWith(quote)) {
    return value.slice(1, -1).replaceAll(`${quote}${quote}`, quote);
  }
  return value;
}

function splitText(text: string): TextLine[] {
  if (text === "") return [];
  const parts = text.split(/(\r\n|\n|\r)/);
  const lines: TextLine[] = [];
  for (let index = 0; index < parts.length; index += 2) {
    const body = parts[index] ?? "";
    const ending = parts[index + 1] ?? "";
    // A trailing delimiter leaves an empty final piece that is not its own line.
    if (body === "" && ending === "" && lines.length > 0) continue;
    lines.push({ body, ending });
  }
  return lines;
}

function stitch(lines: readonly TextLine[]): string {
  let text = "";
  for (const line of lines) text += line.body + line.ending;
  return text;
}

function insertAfter(lines: TextLine[], index: number, body: string): void {
  const current = lines[index];
  if (current == null) return;
  const newline = current.ending || lines.find((line) => line.ending !== "")?.ending || "\n";
  const insertedEnding = current.ending;
  if (current.ending === "") current.ending = newline;
  lines.splice(index + 1, 0, { body, ending: insertedEnding });
}
