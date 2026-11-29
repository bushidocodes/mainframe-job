import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { type FtpClient, JclValidationError, JobEntrySubsystem } from "../src/index";

/**
 * In-memory stand-in for a `basic-ftp` client. It records every call so tests
 * can assert on the exact FTP command sequence, captures uploaded payloads, and
 * can be told to fail on a given step to exercise error handling — all without
 * touching a network or a real z/OS host.
 */
class FakeFtpClient implements FtpClient {
  readonly calls: string[] = [];
  accessOptions?: unknown;
  uploadedSource?: Readable | string;
  uploadedContents?: string;
  closed = false;

  constructor(
    private readonly downloadPayload: Buffer = Buffer.from("JES JOB OUTPUT"),
    /** Name of the call that should reject, e.g. "uploadFrom". */
    private readonly failOn?: "access" | "uploadFrom" | "downloadTo",
  ) {}

  async access(options: unknown): Promise<unknown> {
    this.calls.push("access");
    this.accessOptions = options;
    this.maybeFail("access");
    return {};
  }

  async send(command: string): Promise<unknown> {
    this.calls.push(`send:${command}`);
    return {};
  }

  async uploadFrom(source: Readable | string, remotePath: string): Promise<unknown> {
    this.calls.push(`uploadFrom:${remotePath}`);
    this.maybeFail("uploadFrom");
    this.uploadedSource = source;
    if (typeof source !== "string") {
      const chunks = await Array.fromAsync(source, (chunk) => Buffer.from(chunk));
      this.uploadedContents = Buffer.concat(chunks).toString();
    }
    return {};
  }

  async downloadTo(destination: Writable, remotePath: string): Promise<unknown> {
    this.calls.push(`downloadTo:${remotePath}`);
    this.maybeFail("downloadTo");
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    destination.on("error", reject);
    destination.end(this.downloadPayload, () => resolve());
    await promise;
    return {};
  }

  [Symbol.dispose](): void {
    this.close();
  }

  close(): void {
    this.closed = true;
    this.calls.push("close");
  }

  private maybeFail(call: NonNullable<FakeFtpClient["failOn"]>): void {
    if (this.failOn === call) {
      throw new Error(`${call} failed`);
    }
  }
}

const connectionOptions = { host: "zos.example.com", user: "ibmuser", password: "secret" };

function newSubsystem(client: FakeFtpClient) {
  return new JobEntrySubsystem(connectionOptions, () => client);
}

describe("JobEntrySubsystem.submitJob", () => {
  it("issues the JES FTP commands in order and closes the connection", async () => {
    const client = new FakeFtpClient();
    await newSubsystem(client).submitJob(Buffer.from("//JOB"), "job.jcl");

    expect(client.calls).toEqual([
      "access",
      "send:TYPE A",
      "send:SITE FILEtype=JES NOJESGETBYDSN",
      "uploadFrom:job.jcl",
      "downloadTo:job.jcl",
      "close",
    ]);
    expect(client.accessOptions).toBe(connectionOptions);
  });

  it("resolves with the job output captured from the host", async () => {
    const client = new FakeFtpClient(Buffer.from("RC=0000"));
    const output = await newSubsystem(client).submitJob(Buffer.from("//JOB"), "job.jcl");

    expect(output).toBeInstanceOf(Buffer);
    expect(output.toString()).toBe("RC=0000");
  });

  it("uploads the bytes of a Buffer input verbatim", async () => {
    const client = new FakeFtpClient();
    await newSubsystem(client).submitJob(Buffer.from("//RUN EXEC PGM=IEFBR14"), "job.jcl");

    expect(client.uploadedContents).toBe("//RUN EXEC PGM=IEFBR14");
  });

  it("forwards a string path straight through as a local file path", async () => {
    const client = new FakeFtpClient();
    await newSubsystem(client).submitJob("/local/path/to/job.jcl", "job.jcl");

    expect(client.uploadedSource).toBe("/local/path/to/job.jcl");
  });

  it("forwards a Readable stream without buffering it into a path", async () => {
    const client = new FakeFtpClient();
    const stream = Readable.from("//STREAMED JCL");
    await newSubsystem(client).submitJob(stream, "job.jcl");

    expect(client.uploadedSource).toBe(stream);
    expect(client.uploadedContents).toBe("//STREAMED JCL");
  });

  it("closes the connection and rejects when a step fails", async () => {
    const client = new FakeFtpClient(undefined, "uploadFrom");

    await expect(newSubsystem(client).submitJob(Buffer.from("//JOB"), "job.jcl")).rejects.toThrow(
      "uploadFrom failed",
    );
    expect(client.closed).toBe(true);
    expect(client.calls).toContain("close");
    // The download must not run once the upload has failed.
    expect(client.calls).not.toContain("downloadTo:job.jcl");
  });
});

const deck = "//IBMUSER JOB CLASS=A\n//STEP EXEC PGM=IEFBR14\n";

describe("submitJob validation and TYPRUN=SCAN", () => {
  it("does not validate or rewrite unless asked", async () => {
    const client = new FakeFtpClient();
    await newSubsystem(client).submitJob(Buffer.from("not jcl"), "job.jcl", {
      validate: false,
      typrunScan: false,
    });
    expect(client.uploadedContents).toBe("not jcl");

    const pathClient = new FakeFtpClient();
    await newSubsystem(pathClient).submitJob("/local/path/to/job.jcl", "job.jcl", {});
    expect(pathClient.uploadedSource).toBe("/local/path/to/job.jcl");
  });

  it("rejects invalid JCL before opening an FTP connection", async () => {
    const client = new FakeFtpClient();
    let created = 0;
    const jes = new JobEntrySubsystem(connectionOptions, () => {
      created += 1;
      return client;
    });

    const failure = jes.submitJob(Buffer.from("not jcl"), "job.jcl", { validate: true });
    await expect(failure).rejects.toBeInstanceOf(JclValidationError);
    await expect(failure).rejects.toThrow("line 1: JCL statement must start with //");
    expect(created).toBe(0);
    expect(client.calls).toEqual([]);
  });

  it("submits a valid deck and a deck that only has warnings", async () => {
    const client = new FakeFtpClient();
    await newSubsystem(client).submitJob(Buffer.from(deck), "job.jcl", { validate: true });
    expect(client.uploadedContents).toBe(deck);

    const warned = new FakeFtpClient();
    const line = `${"//IBMUSER JOB CLASS=A".padEnd(72, " ")}SEQ00001`;
    const jcl = `${line}\n//STEP EXEC PGM=IEFBR14\n`;
    await newSubsystem(warned).submitJob(Buffer.from(jcl), "job.jcl", { validate: true });
    expect(warned.uploadedContents).toBe(jcl);
    expect(warned.calls[0]).toBe("access");
  });

  it("uploads TYPRUN=SCAN and keeps the JES command sequence", async () => {
    const client = new FakeFtpClient();
    await newSubsystem(client).submitJob(Buffer.from(deck), "job.jcl", { typrunScan: true });

    expect(client.uploadedContents).toBe(
      "//IBMUSER JOB CLASS=A,TYPRUN=SCAN\n//STEP EXEC PGM=IEFBR14\n",
    );
    expect(client.calls).toEqual([
      "access",
      "send:TYPE A",
      "send:SITE FILEtype=JES NOJESGETBYDSN",
      "uploadFrom:job.jcl",
      "downloadTo:job.jcl",
      "close",
    ]);
  });

  it("overrides TYPRUN on a stream and still validates the deck that is uploaded", async () => {
    const client = new FakeFtpClient();
    const jcl = "//IBMUSER JOB TYPRUN=HOLD\n//STEP EXEC PGM=IEFBR14\n";
    await newSubsystem(client).submitJob(Readable.from(jcl), "job.jcl", {
      validate: true,
      typrunScan: true,
    });
    expect(client.uploadedContents).toBe("//IBMUSER JOB TYPRUN=SCAN\n//STEP EXEC PGM=IEFBR14\n");
  });

  it("does not upload when the scanned deck still has errors", async () => {
    const client = new FakeFtpClient();
    const jcl = "//1BAD JOB CLASS=A\n//STEP EXEC PGM=IEFBR14\n";
    await expect(
      newSubsystem(client).submitJob(Buffer.from(jcl), "job.jcl", {
        validate: true,
        typrunScan: true,
      }),
    ).rejects.toBeInstanceOf(JclValidationError);
    expect(client.calls).toEqual([]);
  });

  it("reports warnings alongside errors and does not open FTP", async () => {
    const client = new FakeFtpClient();
    const jcl = ["//IBMUSER JOB CLASS=A".padEnd(72, " ") + "SEQ", "not jcl"].join("\n");
    const failure = newSubsystem(client)
      .submitJob(Buffer.from(jcl), "job.jcl", { validate: true })
      .catch((error: unknown) => error);

    await expect(failure).resolves.toBeInstanceOf(JclValidationError);
    const error = await failure;
    if (!(error instanceof JclValidationError)) return;
    expect(error.problems.map((entry) => entry.severity)).toEqual(["warning", "error"]);
    expect(error.message).toContain("line 2: JCL statement must start with //");
    expect(client.calls).toEqual([]);
  });

  it("reads a file path when TYPRUN=SCAN is requested", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jcl-"));
    const file = join(dir, "job.jcl");
    try {
      await writeFile(file, deck);
      const client = new FakeFtpClient();
      await newSubsystem(client).submitJob(file, "job.jcl", { typrunScan: true, validate: true });
      expect(client.uploadedContents).toBe(
        "//IBMUSER JOB CLASS=A,TYPRUN=SCAN\n//STEP EXEC PGM=IEFBR14\n",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
