#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { run } from './main.js';

// Output piped into a reader that closes early (`gridlens zones | head`) is not an error.
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') process.exit(process.exitCode ?? 0);
  throw err;
});

// API keys live in `.env` in the working directory (design §5). Variables already set in the environment win.
if (existsSync('.env')) {
  if (typeof process.loadEnvFile === 'function') process.loadEnvFile('.env');
  else process.stderr.write('gridlens: .env is not loaded; Node 20.12 or later is needed for that.\n');
}

const code = await run(process.argv.slice(2), {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
}, { env: process.env });
process.exitCode = code;
