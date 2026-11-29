import { readFile } from "node:fs/promises";
import { Readable, Writable } from "node:stream";
import { type AccessOptions, Client } from "basic-ftp";
import { applyTyprunScan, JclValidationError, validateJcl } from "./jcl.js";
import { buildUnixJobJcl, type UnixJobOptions, unixJobRemoteFileName } from "./unix-shell.js";

export type { JclProblem } from "./jcl.js";
export { applyTyprunScan, JclValidationError, validateJcl };

/**
 * The slice of a `basic-ftp` {@link Client} that {@link JobEntrySubsystem}
 * relies on.
 *
 * Depending on an interface rather than the concrete `Client` lets callers
 * inject a fake in tests, so the job-submission logic can be exercised without
 * a live z/OS host.
 */
export interface FtpClient {
  access(options: AccessOptions): Promise<unknown>;
  send(command: string): Promise<unknown>;
  uploadFrom(source: Readable | string, remotePath: string): Promise<unknown>;
  downloadTo(destination: Writable, remotePath: string): Promise<unknown>;
  [Symbol.dispose](): void;
}

/** Connection settings forwarded to the underlying FTP client. */
export type JobEntrySubsystemOptions = AccessOptions;

/**
 * Accepted forms of JCL to submit:
 * - `string` — path to a local file,
 * - {@link Readable} — a stream of JCL, or
 * - {@link Buffer} — the JCL bytes themselves.
 */
export type JobInput = string | Readable | Buffer;

/**
 * Optional behavior for {@link JobEntrySubsystem.submitJob}.
 * Both flags default to off, so existing callers are unchanged.
 */
export interface SubmitJobOptions {
  /**
   * Run {@link validateJcl} and reject with {@link JclValidationError} when it
   * reports an error. Warnings do not reject the submission. Defaults to false.
   */
  validate?: boolean;
  /**
   * Add `TYPRUN=SCAN` to the first JOB card, or replace an existing `TYPRUN=`
   * value, so z/OS checks the syntax and does not run the job. Defaults to false.
   */
  typrunScan?: boolean;
}

/**
 * Submits JCL jobs to the z/OS Job Entry Subsystem (JES) over FTP.
 *
 * z/OS exposes JES through an extended FTP dialect: issuing
 * `SITE FILETYPE=JES` switches the session into job-submission mode, after
 * which a stored file is interpreted as JCL and handed to the subsystem.
 *
 * @see https://www.ibm.com/docs/en/zos/latest?topic=subcommands-submitting-jobs
 */
export class JobEntrySubsystem {
  constructor(
    private readonly connectionOptions: JobEntrySubsystemOptions,
    private readonly createClient: () => FtpClient = () => {
      const c = new Client();
      return Object.assign(c, { [Symbol.dispose]: () => c.close() });
    },
  ) {}

  /**
   * Submits JCL to JES and resolves with the captured job output.
   *
   * The FTP connection is always closed, whether the job succeeds or fails.
   * Validation and `TYPRUN=SCAN` run only when {@link SubmitJobOptions} asks
   * for them, and a validation error is thrown before any FTP command.
   *
   * @param input          JCL to submit (see {@link JobInput}).
   * @param remoteFileName Name to store the JCL as on the host.
   * @param options        Opt-in validation and `TYPRUN=SCAN`. Both default off.
   * @returns The raw job output returned by JES.
   */
  async submitJob(
    input: JobInput,
    remoteFileName: string,
    options?: SubmitJobOptions,
  ): Promise<Buffer> {
    const source = await prepareSubmission(input, options);
    using client = this.createClient();
    await client.access(this.connectionOptions);
    // JCL is text; transfer in ASCII so the host performs EBCDIC translation.
    // SITE must precede the upload so the STOR is handled as a JES submission.
    await client.send("TYPE A");
    await client.send("SITE FILEtype=JES NOJESGETBYDSN");
    await client.uploadFrom(source, remoteFileName);
    return await downloadToBuffer(client, remoteFileName);
  }

  /**
   * Runs a shell command under z/OS UNIX System Services.
   *
   * Builds a BPXBATCH job and submits it with {@link submitJob}. `STDOUT`
   * and `STDERR` are `SYSOUT`, so their text is part of the returned buffer.
   * Commands whose `SH` parameter fits in 100 characters use `PARM='SH …'`;
   * longer commands use an in-stream `STDPARM` DD.
   *
   * @param command Shell command passed to BPXBATCH (`SH`).
   * @param options Job card fields, plus the same `validate` and `typrunScan`
   *                flags as {@link SubmitJobOptions}. Both flags default to off.
   * @returns The raw job output returned by JES.
   */
  async submitUnixJob(
    command: string,
    options?: UnixJobOptions & SubmitJobOptions,
  ): Promise<Buffer> {
    const jcl = buildUnixJobJcl(command, options);
    return this.submitJob(Buffer.from(jcl, "ascii"), unixJobRemoteFileName(options), options);
  }
}

/** Normalizes the accepted job inputs into something `basic-ftp` can upload. */
function toUploadSource(input: JobInput): Readable | string {
  return Buffer.isBuffer(input) ? Readable.from(input) : input;
}

/**
 * Applies the opt-in checks. When neither option is set, the input is forwarded
 * exactly as before (a string stays a filesystem path and is not read here).
 */
async function prepareSubmission(
  input: JobInput,
  options: SubmitJobOptions | undefined,
): Promise<Readable | string> {
  if (options == null || (!options.validate && !options.typrunScan)) {
    return toUploadSource(input);
  }
  let text = await readJobText(input);
  if (options.typrunScan) text = applyTyprunScan(text);
  if (options.validate) {
    const problems = validateJcl(text);
    if (problems.some((entry) => entry.severity === "error")) {
      throw new JclValidationError(problems);
    }
  }
  return Readable.from(Buffer.from(text, "latin1"));
}

async function readJobText(input: JobInput): Promise<string> {
  if (typeof input === "string") return await readFile(input, "latin1");
  if (Buffer.isBuffer(input)) return input.toString("latin1");
  const chunks: Buffer[] = [];
  for await (const chunk of input) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("latin1");
}

/** Streams a remote file into memory and returns it as a single Buffer. */
async function downloadToBuffer(client: FtpClient, remoteFileName: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  await client.downloadTo(sink, remoteFileName);
  return Buffer.concat(chunks);
}

export type { UnixJobOptions };
export { buildUnixJobJcl };
