import { describe, expect, it } from "vitest";
import { applyTyprunScan, type JclProblem, validateJcl } from "../src/index";

function problem(
  line: number,
  column: number,
  severity: JclProblem["severity"],
  message: string,
): JclProblem {
  return { line, column, severity, message };
}

const validJob = [
  "//IBMUSER JOB CLASS=A,MSGCLASS=X",
  "//STEP1 EXEC PGM=IEFBR14",
  "//SYSPRINT DD SYSOUT=*",
].join("\n");

describe("validateJcl", () => {
  it("accepts a small job", () => {
    expect(validateJcl(validJob)).toEqual([]);
  });

  it("accepts national characters, an 8-character name, and either case", () => {
    const jcl = ["//#@$ABCDE JOB", "//a$1 EXEC PGM=IEFBR14", "//@2 DD SYSOUT=*"].join("\n");
    expect(validateJcl(jcl)).toEqual([]);
    expect(validateJcl("//ABCDEFGH JOB\n//step1 exec pgm=iefbr14")).toEqual([]);
  });

  it("accepts comments, a null statement, and continued parameters", () => {
    const jcl = [
      "//* generated",
      "//IBMUSER JOB CLASS=A,",
      "// MSGCLASS=X",
      "//SET1 SET NAME=X",
      "//CHK IF (A=B) THEN",
      "//STEP EXEC PGM=IEFBR14",
      "// ELSE",
      "// ENDIF",
      "//",
    ].join("\n");
    expect(validateJcl(jcl)).toEqual([]);
  });

  it("treats a non-blank column 72 as continuation, not as content past column 72", () => {
    const first = `${"//IBMUSER JOB CLASS=A,".padEnd(71, " ")}X`;
    const jcl = `${first}\n// MSGCLASS=H\n//STEP EXEC PGM=IEFBR14`;
    expect(validateJcl(jcl)).toEqual([]);
  });

  it("allows an 80-character record and warns on the sequence field", () => {
    expect(validateJcl("//IBMUSER JOB CLASS=A".padEnd(80, " "))).toEqual([]);
    const sequenced = `${"//IBMUSER JOB CLASS=A".padEnd(79, " ")}1`;
    expect(validateJcl(sequenced)).toEqual([problem(1, 73, "warning", "content beyond column 72")]);
  });

  it("rejects a record longer than 80 characters", () => {
    const line = `${"//IBMUSER JOB CLASS=A".padEnd(80, " ")}X`;
    expect(validateJcl(line)).toEqual([
      problem(1, 81, "error", "line is 81 characters; the maximum is 80"),
    ]);
  });

  it("requires the first statement to be a JOB card that starts with //", () => {
    expect(validateJcl("")).toEqual([problem(1, 1, "error", "JCL contains no JOB statement")]);
    expect(validateJcl("//* only a comment\n")).toEqual([
      problem(1, 1, "error", "JCL contains no JOB statement"),
    ]);
    expect(validateJcl("//STEP EXEC PGM=IEFBR14")).toEqual([
      problem(1, 1, "error", "the first statement must be a JOB card"),
    ]);
    expect(validateJcl("EXEC PGM=IEFBR14")).toEqual([
      problem(1, 1, "error", "JCL statement must start with //"),
      problem(1, 1, "error", "the first statement must be a JOB card"),
    ]);
    expect(validateJcl("/*\n//IBMUSER JOB")).toEqual([
      problem(1, 1, "error", "the first statement must be a JOB card"),
    ]);
    expect(validateJcl("//\n")).toEqual([
      problem(1, 1, "error", "the first statement must be a JOB card"),
    ]);
  });

  it("checks the job name and later name fields", () => {
    expect(validateJcl("//1BAD JOB")).toEqual([
      problem(1, 3, "error", "job name must not start with a digit"),
    ]);
    expect(validateJcl("//ABCDEFGHI JOB")).toEqual([
      problem(1, 3, "error", "job name must be 1 to 8 characters"),
    ]);
    expect(validateJcl("//BAD-NAME JOB")).toEqual([
      problem(
        1,
        3,
        "error",
        "job name must contain only alphanumeric or national (@#$) characters",
      ),
    ]);
    expect(validateJcl("//1BAD-NAME JOB").map((entry) => entry.message)).toEqual([
      "job name must be 1 to 8 characters",
      "job name must contain only alphanumeric or national (@#$) characters",
      "job name must not start with a digit",
    ]);
    expect(validateJcl("// JOB")).toEqual([
      problem(1, 3, "error", "job name must be 1 to 8 characters"),
    ]);
    expect(validateJcl("//IBMUSER JOB\n//LONGNAME1 EXEC PGM=IEFBR14")).toEqual([
      problem(2, 3, "error", "name field must be 1 to 8 characters"),
    ]);
    expect(validateJcl("//GOOD JOB\n//1STEP EXEC PGM=IEFBR14")).toEqual([
      problem(2, 3, "error", "name field must not start with a digit"),
    ]);
    expect(validateJcl("//GOOD JOB\n//1BAD JOB")).toEqual([
      problem(2, 3, "error", "job name must not start with a digit"),
    ]);
  });

  it("checks that each // statement has an operation", () => {
    expect(validateJcl("//IBMUSER JOB\n//STEP1")).toEqual([
      problem(2, 8, "error", "missing operation field"),
    ]);
    expect(validateJcl("//IBMUSER JOB\n//STEP1 PGM=IEFBR14")).toEqual([
      problem(2, 9, "error", "operation must be 1 to 8 letters"),
    ]);
    expect(validateJcl("//IBMUSER JOB CLASS=A\n// MSGCLASS=X")).toEqual([
      problem(2, 4, "error", "operation must be 1 to 8 letters"),
    ]);
  });

  it("does not treat in-stream data as JCL statements", () => {
    const star = [
      "//IBMUSER JOB",
      "//STEP EXEC PGM=IEBGENER",
      "//SYSIN DD *",
      "this is not jcl",
      "/*",
      "still not jcl",
    ].join("\n");
    expect(validateJcl(star)).toEqual([problem(6, 1, "error", "JCL statement must start with //")]);

    const data = [
      "//IBMUSER JOB",
      "//STEP EXEC PGM=IEFBR14",
      "//SYSIN DD DATA",
      "//NOT A STATEMENT",
      "/*",
      "still not jcl",
    ].join("\n");
    expect(validateJcl(data)).toEqual([problem(6, 1, "error", "JCL statement must start with //")]);

    const custom = [
      "//IBMUSER JOB",
      "//STEP EXEC PGM=IEFBR14",
      "//SYSIN DD *,DLM=ZZ",
      "//STILL DATA",
      "ZZ",
      "still not jcl",
    ].join("\n");
    expect(validateJcl(custom)).toEqual([
      problem(6, 1, "error", "JCL statement must start with //"),
    ]);

    const continued = [
      "//IBMUSER JOB",
      "//STEP EXEC PGM=IEFBR14",
      "//SYSIN DD *,",
      "// DLM=ZZ",
      "still data",
      "ZZ",
    ].join("\n");
    expect(validateJcl(continued)).toEqual([]);
  });

  it("does not treat DD SYSOUT=* as in-stream data", () => {
    const jcl = [
      "//IBMUSER JOB",
      "//STEP EXEC PGM=IEFBR14",
      "//SYSPRINT DD SYSOUT=*",
      "not jcl",
    ].join("\n");
    expect(validateJcl(jcl)).toEqual([problem(4, 1, "error", "JCL statement must start with //")]);
  });

  it("counts CRLF records as single lines", () => {
    expect(validateJcl("//IBMUSER JOB\r\nnot jcl")).toEqual([
      problem(2, 1, "error", "JCL statement must start with //"),
    ]);
  });
});

describe("applyTyprunScan", () => {
  it("adds TYPRUN=SCAN to a JOB card with and without parameters", () => {
    expect(applyTyprunScan("//IBMUSER JOB CLASS=A\n//STEP EXEC PGM=IEFBR14\n")).toBe(
      "//IBMUSER JOB CLASS=A,TYPRUN=SCAN\n//STEP EXEC PGM=IEFBR14\n",
    );
    expect(applyTyprunScan("//IBMUSER JOB\n//STEP EXEC PGM=IEFBR14\n")).toBe(
      "//IBMUSER JOB TYPRUN=SCAN\n//STEP EXEC PGM=IEFBR14\n",
    );
    expect(applyTyprunScan("//IBMUSER JOB CLASS=A")).toBe("//IBMUSER JOB CLASS=A,TYPRUN=SCAN");
  });

  it("overrides an existing TYPRUN value and keeps a trailing comment", () => {
    expect(applyTyprunScan("//IBMUSER JOB CLASS=A,TYPRUN=HOLD,MSGCLASS=X\n")).toBe(
      "//IBMUSER JOB CLASS=A,TYPRUN=SCAN,MSGCLASS=X\n",
    );
    expect(applyTyprunScan("//IBMUSER JOB TYPRUN=HOLD nightly\n")).toBe(
      "//IBMUSER JOB TYPRUN=SCAN nightly\n",
    );
    expect(applyTyprunScan("//IBMUSER JOB typrun=copy\n")).toBe("//IBMUSER JOB TYPRUN=SCAN\n");
    const already = "//IBMUSER JOB TYPRUN=SCAN,CLASS=A\n//STEP EXEC PGM=IEFBR14\n";
    expect(applyTyprunScan(already)).toBe(already);
  });

  it("does not treat quoted text or comments as the TYPRUN keyword", () => {
    expect(applyTyprunScan("//IBMUSER JOB (ACCT),'TYPRUN=HOLD',CLASS=A\n")).toBe(
      "//IBMUSER JOB (ACCT),'TYPRUN=HOLD',CLASS=A,TYPRUN=SCAN\n",
    );
    expect(applyTyprunScan("//IBMUSER JOB 'O''BRIEN',CLASS=A\n")).toBe(
      "//IBMUSER JOB 'O''BRIEN',CLASS=A,TYPRUN=SCAN\n",
    );
    expect(applyTyprunScan("//IBMUSER JOB CLASS=A this runs nightly\n")).toBe(
      "//IBMUSER JOB CLASS=A,TYPRUN=SCAN this runs nightly\n",
    );
  });

  it("updates a continued JOB card and preserves CRLF", () => {
    expect(
      applyTyprunScan("//IBMUSER JOB CLASS=A,\n// MSGCLASS=X\n//STEP EXEC PGM=IEFBR14\n"),
    ).toBe("//IBMUSER JOB CLASS=A,\n// MSGCLASS=X,TYPRUN=SCAN\n//STEP EXEC PGM=IEFBR14\n");
    expect(
      applyTyprunScan(
        "//IBMUSER JOB CLASS=A,\n// TYPRUN=HOLD,MSGCLASS=X\n//STEP EXEC PGM=IEFBR14\n",
      ),
    ).toBe("//IBMUSER JOB CLASS=A,\n// TYPRUN=SCAN,MSGCLASS=X\n//STEP EXEC PGM=IEFBR14\n");
    expect(
      applyTyprunScan("//* generated\n//IBMUSER JOB CLASS=A\r\n//STEP EXEC PGM=IEFBR14\r\n"),
    ).toBe("//* generated\n//IBMUSER JOB CLASS=A,TYPRUN=SCAN\r\n//STEP EXEC PGM=IEFBR14\r\n");
    const continued = `${"//IBMUSER JOB CLASS=A,".padEnd(71, " ")}X`;
    expect(applyTyprunScan(`${continued}\n// MSGCLASS=X\n`)).toBe(
      `${continued}\n// MSGCLASS=X,TYPRUN=SCAN\n`,
    );
  });

  it("keeps a sequence field in columns 73-80", () => {
    const line = `${"//IBMUSER JOB CLASS=A".padEnd(72, " ")}00000010`;
    const jcl = `${line}\n//STEP EXEC PGM=IEFBR14\n`;
    const rewritten = `${"//IBMUSER JOB CLASS=A,TYPRUN=SCAN".padEnd(72, " ")}00000010\n//STEP EXEC PGM=IEFBR14\n`;
    expect(applyTyprunScan(jcl)).toBe(rewritten);
  });

  it("puts the separating comma on the next card when the JOB card fills column 71", () => {
    const job = "//USSCMD   JOB (AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA),CLASS=A,MSGCLASS=X";
    expect(job.length).toBe(71);
    const scanned = applyTyprunScan(`${job}\n//BPX      EXEC PGM=BPXBATCH\n`);
    expect(scanned.startsWith(`${job}X\n// ,TYPRUN=SCAN\n`)).toBe(true);
    expect(validateJcl(scanned).filter((entry) => entry.severity === "error")).toEqual([]);
  });

  it("continues the JOB card when TYPRUN=SCAN does not fit in column 71", () => {
    const job = "//ABCDEFGH JOB CLASS=A,MSGCLASS=X,NOTIFY=ABCDEFG,MSGLEVEL=(1,1)";
    const jcl = `${job}\n//STEP EXEC PGM=IEFBR14\n`;
    const scanned = `${job},\n// TYPRUN=SCAN\n//STEP EXEC PGM=IEFBR14\n`;
    expect(applyTyprunScan(jcl)).toBe(scanned);
    expect(validateJcl(scanned).filter((entry) => entry.severity === "error")).toEqual([]);
  });

  it("leaves text with no JOB card unchanged", () => {
    const jcl = "//STEP EXEC PGM=IEFBR14\n";
    expect(applyTyprunScan(jcl)).toBe(jcl);
  });
});
