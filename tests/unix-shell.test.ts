import { Readable, Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  applyTyprunScan,
  buildUnixJobJcl,
  type FtpClient,
  JobEntrySubsystem,
  validateJcl,
} from "../src/index";

/** Columns 1–71. Column 72 is a continuation marker, not statement text. */
function cardBody(line: string): string {
  return line.slice(0, 71);
}

/** Reads the logical BPXBATCH PARM value back out of generated JCL. */
function logicalParm(jcl: string): string {
  const lines = jcl.split("\r\n").filter((line) => line.length > 0);
  const start = lines.findIndex((line) => line.includes("PARM='"));
  if (start < 0) throw new Error("missing PARM");
  let raw = "";
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) break;
    const card = cardBody(line);
    const content =
      i === start ? card.slice(card.indexOf("PARM='") + "PARM='".length) : card.slice(15);
    if (!content.endsWith("'")) {
      if (card.length !== 71) throw new Error(`unterminated PARM: ${line}`);
      raw += content;
      continue;
    }
    raw += content.slice(0, -1);
    break;
  }
  return raw.replaceAll("''", "'").replaceAll("&&", "&");
}

/** Joins in-stream STDPARM records the way BPXBATCH does, with one blank. */
function stdparmText(jcl: string): string {
  const lines = jcl.split("\r\n");
  const start = lines.findIndex((line) => line.includes("DD *,DLM=@@"));
  if (start < 0) throw new Error("missing STDPARM");
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line === "@@") break;
    body.push(line);
  }
  return body.join(" ");
}

function assertCardImage(jcl: string): void {
  const lines = jcl.split("\r\n");
  expect(lines.at(-1)).toBe("");
  let inStream = false;
  for (const line of lines.slice(0, -1)) {
    if (inStream) {
      if (line === "@@") {
        inStream = false;
        continue;
      }
      expect(line.length).toBeLessThanOrEqual(80);
      expect(line.startsWith("@@")).toBe(false);
      continue;
    }
    expect(line.startsWith("//")).toBe(true);
    expect(line.length).toBeLessThanOrEqual(72);
    if (line.length === 72) expect(line[71]).toBe("X");
    if (line.includes("DLM=@@")) inStream = true;
  }
  expect(inStream).toBe(false);
}

/** The shell text is carried either in PARM (≤100) or in STDPARM, unchanged. */
function expectShellCommand(jcl: string, command: string): void {
  assertCardImage(jcl);
  const parm = `SH ${command}`;
  expect(jcl).toContain("EXEC PGM=BPXBATCH");
  expect(jcl).toContain("//STDOUT   DD SYSOUT=*");
  expect(jcl).toContain("//STDERR   DD SYSOUT=*");
  expect(validateJcl(jcl).filter((entry) => entry.severity === "error")).toEqual([]);
  if (jcl.includes("STDPARM")) {
    expect(jcl).not.toContain("PARM=");
    expect(stdparmText(jcl)).toBe(parm);
    return;
  }
  const value = logicalParm(jcl);
  expect(value).toBe(parm);
  expect(value.length).toBeLessThanOrEqual(100);
}

class FakeFtpClient implements FtpClient {
  readonly calls: string[] = [];
  uploadedContents?: string;
  closed = false;

  constructor(
    private readonly downloadPayload = Buffer.from("USS OUTPUT"),
    private readonly failOn?: "uploadFrom",
  ) {}

  async access(): Promise<unknown> {
    this.calls.push("access");
    return {};
  }

  async send(command: string): Promise<unknown> {
    this.calls.push(`send:${command}`);
    return {};
  }

  async uploadFrom(source: Readable | string, remotePath: string): Promise<unknown> {
    this.calls.push(`uploadFrom:${remotePath}`);
    if (this.failOn === "uploadFrom") throw new Error("uploadFrom failed");
    if (typeof source === "string") {
      this.uploadedContents = source;
      return {};
    }
    const chunks = await Array.fromAsync(source, (chunk) => Buffer.from(chunk));
    this.uploadedContents = Buffer.concat(chunks).toString("ascii");
    return {};
  }

  async downloadTo(destination: Writable, remotePath: string): Promise<unknown> {
    this.calls.push(`downloadTo:${remotePath}`);
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    destination.on("error", reject);
    destination.end(this.downloadPayload, () => resolve());
    await promise;
    return {};
  }

  [Symbol.dispose](): void {
    this.closed = true;
    this.calls.push("close");
  }
}

const connectionOptions = { host: "zos.example.com", user: "ibmuser", password: "secret" };

describe("buildUnixJobJcl", () => {
  it("builds a short command as PARM='SH …' on the module's JOB card", () => {
    const jcl = buildUnixJobJcl("ls -l");

    expect(jcl).toBe(
      [
        "//USSCMD   JOB ,CLASS=A,MSGCLASS=X",
        "//BPX      EXEC PGM=BPXBATCH,PARM='SH ls -l'",
        "//STDOUT   DD SYSOUT=*",
        "//STDERR   DD SYSOUT=*",
        "",
      ].join("\r\n"),
    );
    expectShellCommand(jcl, "ls -l");
  });

  it("places an optional job name, account, and class on the JOB statement", () => {
    const jcl = buildUnixJobJcl("ls -l", { jobName: "lst", account: "ac99", class: "b" });

    expect(jcl.startsWith("//LST      JOB (AC99),CLASS=B,MSGCLASS=X\r\n")).toBe(true);
    expectShellCommand(jcl, "ls -l");
  });

  it("accepts a national-character job name and folds it to uppercase", () => {
    const jcl = buildUnixJobJcl("pwd", { jobName: "$job#1" });
    expect(jcl.startsWith("//$JOB#1   JOB ,CLASS=A,MSGCLASS=X\r\n")).toBe(true);
  });

  it("doubles apostrophes and ampersands inside PARM", () => {
    const jcl = buildUnixJobJcl("echo it's && ok");
    expect(jcl).toContain("PARM='SH echo it''s &&&& ok'");
    expectShellCommand(jcl, "echo it's && ok");
  });

  it("closes a PARM that fills through column 71", () => {
    const command = "y".repeat(59);
    expect(`SH ${command}`.length).toBe(62);
    expectShellCommand(buildUnixJobJcl(command), command);
  });

  it("keeps a 100-character SH parameter in PARM", () => {
    const command = "x".repeat(97);
    const jcl = buildUnixJobJcl(command);
    expect(jcl).not.toContain("STDPARM");
    expect(logicalParm(jcl)).toBe(`SH ${command}`);
    expect(logicalParm(jcl).length).toBe(100);
    expectShellCommand(jcl, command);
  });

  it("continues a PARM that is full of doubled ampersands without exceeding 100", () => {
    const command = `${"&".repeat(20)}${"x".repeat(77)}`;
    const jcl = buildUnixJobJcl(command);
    expect(jcl).not.toContain("STDPARM");
    expectShellCommand(jcl, command);
  });

  it("uses STDPARM once the SH parameter exceeds 100 characters", () => {
    const command = `${"ab ".repeat(32)}cd`;
    expect(`SH ${command}`.length).toBe(101);
    const jcl = buildUnixJobJcl(command);
    expect(jcl).toContain("//STDPARM  DD *,DLM=@@");
    expect(jcl).not.toContain("PARM=");
    expect(stdparmText(jcl)).toBe(`SH ${command}`);
    expectShellCommand(jcl, command);
  });

  it("falls back to STDPARM when a quoted PARM cannot continue legally", () => {
    const command = "'".repeat(40);
    const jcl = buildUnixJobJcl(command);
    expect(jcl).toContain("STDPARM");
    expectShellCommand(jcl, command);
  });

  it("rejects an unbreakable token that will not fit on a STDPARM record", () => {
    expect(() => buildUnixJobJcl("x".repeat(98))).toThrow(/80 characters/);
  });

  it("rejects a parameter longer than STDPARM can hold", () => {
    expect(() => buildUnixJobJcl("x".repeat(65_534))).toThrow(/STDPARM holds at most/);
  });

  it.each(["", "   ", "ls\n-l", "café"])("rejects an invalid command %j", (command) => {
    expect(() => buildUnixJobJcl(command)).toThrow(/Shell command/);
  });

  it.each(["1USS", "TOO-LONG", "BAD NAME", "A_B", ""])(
    "rejects an invalid job name %j",
    (jobName) => {
      expect(() => buildUnixJobJcl("pwd", { jobName })).toThrow(/Invalid job name/);
    },
  );

  it.each(["", "AB", "*"])("rejects an invalid class %j", (jobClass) => {
    expect(() => buildUnixJobJcl("pwd", { class: jobClass })).toThrow(/Invalid job class/);
  });

  it("rejects an account that cannot sit on the JOB statement", () => {
    expect(() => buildUnixJobJcl("pwd", { account: "bad name" })).toThrow(/Invalid account/);
    expect(() => buildUnixJobJcl("pwd", { account: "A".repeat(36) })).toThrow(/Invalid account/);
  });

  it("accepts an account that fills the JOB statement", () => {
    const jcl = buildUnixJobJcl("pwd", { account: "A".repeat(35) });
    expectShellCommand(jcl, "pwd");
    const job = jcl.split("\r\n")[0];
    expect(job?.length).toBe(71);
  });
});

describe("JobEntrySubsystem.submitUnixJob", () => {
  it("submits the generated BPXBATCH job through the JES FTP path", async () => {
    const client = new FakeFtpClient(Buffer.from("RC=0000"));
    const jes = new JobEntrySubsystem(connectionOptions, () => client);
    const options = { jobName: "USSLST", class: "B" };

    const output = await jes.submitUnixJob("ls -l", options);

    expect(output.toString()).toBe("RC=0000");
    expect(client.calls).toEqual([
      "access",
      "send:TYPE A",
      "send:SITE FILEtype=JES NOJESGETBYDSN",
      "uploadFrom:usslst.jcl",
      "downloadTo:usslst.jcl",
      "close",
    ]);
    expect(client.uploadedContents).toBe(buildUnixJobJcl("ls -l", options));
    expect(client.closed).toBe(true);
  });

  it("stores the job under an explicit remote file name", async () => {
    const client = new FakeFtpClient();
    const jes = new JobEntrySubsystem(connectionOptions, () => client);

    await jes.submitUnixJob("pwd", { remoteFileName: "custom.jcl" });

    expect(client.calls).toContain("uploadFrom:custom.jcl");
    expect(client.uploadedContents).toContain("PARM='SH pwd'");
  });

  it("closes the connection when the upload fails", async () => {
    const client = new FakeFtpClient(undefined, "uploadFrom");
    const jes = new JobEntrySubsystem(connectionOptions, () => client);

    await expect(jes.submitUnixJob("pwd")).rejects.toThrow("uploadFrom failed");
    expect(client.closed).toBe(true);
    expect(client.calls).not.toContain("downloadTo:usscmd.jcl");
  });

  it("rejects an illegal job name before opening FTP", async () => {
    const client = new FakeFtpClient();
    const jes = new JobEntrySubsystem(connectionOptions, () => client);

    await expect(jes.submitUnixJob("ls", { jobName: "9BAD" })).rejects.toThrow(/Invalid job name/);
    expect(client.calls).toEqual([]);
  });

  it("runs the same JCL checks as submitJob when validate is set", async () => {
    const client = new FakeFtpClient();
    const jes = new JobEntrySubsystem(connectionOptions, () => client);
    const command = "x".repeat(97);

    await jes.submitUnixJob(command, { validate: true });

    expect(client.calls[0]).toBe("access");
    expect(client.uploadedContents).toBe(buildUnixJobJcl(command));
    expect(
      validateJcl(client.uploadedContents ?? "").some((entry) => entry.severity === "error"),
    ).toBe(false);
  });

  it("adds TYPRUN=SCAN with the same option as submitJob", async () => {
    const client = new FakeFtpClient();
    const jes = new JobEntrySubsystem(connectionOptions, () => client);
    const options = { jobName: "USSLST", account: "ACCT" };
    const jcl = buildUnixJobJcl("pwd", options);

    await jes.submitUnixJob("pwd", { ...options, typrunScan: true, validate: true });

    expect(client.uploadedContents).toBe(applyTyprunScan(jcl));
    expect(client.uploadedContents).toContain("TYPRUN=SCAN");
    expect(client.uploadedContents).toContain("PGM=BPXBATCH");
    expect(client.calls).toContain("uploadFrom:usslst.jcl");
  });

  it("rejects an illegal remote file name before opening FTP", async () => {
    const client = new FakeFtpClient();
    const jes = new JobEntrySubsystem(connectionOptions, () => client);

    await expect(jes.submitUnixJob("ls", { remoteFileName: "has space.jcl" })).rejects.toThrow(
      /remote file name/,
    );
    expect(client.calls).toEqual([]);
  });
});
