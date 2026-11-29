# mainframe-job

_The simple Node.js module for interacting with the z/OS Job Entry Subsystem_

# What is a mainframe?

Mainframes are specialized data processing systems built for massively concurrent I/O. Modern IBM mainframes use the z/Architecture (also known as s390x), a modern 64-bit architecture that extends the IBM System/360 architecture released in 1964. The dominant operating system of the IBM Mainframe architecture is z/OS, a system that is descended from the OS/360 operating system famously described in the software engineering classic [The Mythical Man Month](https://en.wikipedia.org/wiki/The_Mythical_Man-Month).

In contast to other computer architectures, most work performed on a mainframe is performed in batch. A job is submitted prepended by a [domain-specific langauge](https://en.wikipedia.org/wiki/Domain-specific_language) called the [Job Control Language](https://en.wikipedia.org/wiki/Job_Control_Language). Back in the 60s, Job Control Language would be written to punched cards and fed into card readers (which is why JCL cannot exceed 80 columns today). However, modern JCL is submitted to the z/OS Job Entry Subsystem, which is made accessible to networked systems over a variety of protocols, including an extended form of the standard [File Transfer Protocol](https://en.wikipedia.org/wiki/File_Transfer_Protocol).

# What does Mainframe-Job do?

mainframe-job is a Node.js module that wrappers the z/OS-specific services made accessible over ftp. This allows direct submission of jobs from Node.js to the z/OS Job Entry Subsystem.

# Installation

```sh
npm install zos-jes
```

Requires Node.js 18 or newer.

# Usage

```ts
import { JobEntrySubsystem } from "zos-jes";

const jes = new JobEntrySubsystem({
  host: "zos.example.com",
  user: "IBMUSER",
  password: "********",
  // any other basic-ftp AccessOptions, e.g. `secure: true`
});

const jcl = Buffer.from(
  ["//IBMUSER JOB ,CLASS=A,MSGCLASS=X", "//RUN     EXEC PGM=IEFBR14"].join("\r\n"),
  "ascii",
);

const output = await jes.submitJob(jcl, "run.jcl");
console.log(output.toString("ascii"));
```

`submitJob(input, remoteFileName)` accepts the JCL as a path to a local file
(`string`), a `Readable` stream, or a `Buffer`, and resolves with the job
output captured from JES as a `Buffer`. The FTP connection is always closed,
whether the job succeeds or fails.

A complete, runnable example lives in [`examples/submit-job.ts`](examples/submit-job.ts).

# Checking JCL

`validateJcl(text)` returns problems in a JCL deck and does not connect to a host:

- a record longer than 80 characters is an error; non-blank content past column 72 (columns 73–80, the sequence field z/OS ignores) is a warning
- a JCL statement starts with `//` (`//*` is a comment, `/*` is a delimiter, and `DD *`, `DD DATA`, or `DLM=` in-stream data is skipped)
- the first statement is a JOB card
- a job name, and any other name field, is 1 to 8 alphanumeric or national (`@#$`) characters and does not start with a digit
- each `//` statement has a valid name field when a name is coded, and an operation of 1 to 8 letters

`submitJob` does none of this unless you opt in. The third argument defaults to off, so existing callers are unchanged.

```ts
import { validateJcl } from "zos-jes";

const problems = validateJcl(text);

// Reject with JclValidationError before FTP when there is an error.
// Warnings, such as sequence numbers in columns 73-80, do not reject.
await jes.submitJob(jcl, "run.jcl", { validate: true });

// Add TYPRUN=SCAN to the first JOB card, or override an existing TYPRUN=,
// so z/OS syntax-checks the job and does not run it.
await jes.submitJob(jcl, "run.jcl", { typrunScan: true });
```

`applyTyprunScan(text)` does that same JOB-card rewrite and returns the text. Quoted text on the card is left alone. The two submit options can be combined.

# Running a shell command under UNIX System Services

Plain z/OS batch jobs stay on `submitJob`, which submits the JCL you provide.
`submitUnixJob` is the UNIX System Services path: it builds a `BPXBATCH` job
and submits that JCL through the same FTP path.

```ts
const output = await jes.submitUnixJob("ls -l /tmp", {
  jobName: "USSLST", // optional; default USSCMD
  account: "ACCT", // optional accounting information
  class: "A", // optional; default A
  validate: true, // same opt-in checks as submitJob
  typrunScan: true, // same TYPRUN=SCAN rewrite as submitJob
});
```

The generated JOB statement follows the card used above
(`//name JOB ,CLASS=A,MSGCLASS=X`). A command whose `SH` parameter is at most
100 characters is passed as `PARM='SH …'`. A longer command is passed on an
in-stream `STDPARM` DD. `STDOUT` and `STDERR` are written to `SYSOUT`, so
their output comes back in the buffer from `submitJob`.

`buildUnixJobJcl(command, options)` returns that JCL without submitting it.
Job names follow z/OS rules: 1–8 letters, digits, or national characters
(`$`, `#`, `@`), not starting with a digit. `validate` and `typrunScan` are
submission options; they are not part of the generated text.

# Development

```sh
npm install      # install dependencies
npm run build    # compile TypeScript to dist/
npm test         # run the unit tests (no mainframe required)
npm run lint     # lint with ESLint
```

The unit tests inject a fake FTP client, so the full submission flow is
verified without a live z/OS host.

# Contributors 🙌 🙌 🙌 🙌

- Micah Rairdon ([Tiberriver256](https://github.com/Tiberriver256))

# Special Thanks

This module is inspired by a python script written by Northern Illinois University called [JESzftp](https://github.com/niumainframe/JESftp). There aren't many universities teaching mainframes these days, and it's awesome to see students working to bridge traditional Enterprise technologies with the world of open-source software. Go Huskies!!!

# Useful References

- http://www.ibm.com/support/knowledgecenter/SSLTBW_2.1.0/com.ibm.zos.v2r1.halu001/intfjessubmitstep.htm
- https://www.npmjs.com/package/jsftp
- https://docs.python.org/2/library/ftplib.html
- https://media.blackhat.com/us-13/US-13-Young-Mainframes-The-Past-Will-Come-Back-to-Haunt-You-WP.pdf
- http://www.ibm.com/support/knowledgecenter/SSLTBW_2.1.0/com.ibm.zos.v2r1.bpxa400/xbat.htm
