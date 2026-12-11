#!/usr/bin/env node
import { run } from './main.js';

// Output piped into a reader that closes early (`gridlens zones | head`) is not an error.
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') process.exit(process.exitCode ?? 0);
  throw err;
});

// `.env` loading arrives with the commands that need keys (S3). Until then only process.env is read.
const code = await run(process.argv.slice(2), {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
}, { env: process.env });
process.exitCode = code;
