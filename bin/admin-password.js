#!/usr/bin/env node
// Reset the admin password (e.g. if you forgot it).
//   node bin/admin-password.js            -> prompts for a new password
//   node bin/admin-password.js --data DIR
// Restart the server afterwards so existing sessions are dropped.
import readline from 'node:readline/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { AdminAuth } from '../src/auth.js';

const { values } = parseArgs({ options: { data: { type: 'string', default: 'data' } } });
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const pw = await rl.question('New admin password (min 10 chars): ');
const again = await rl.question('Repeat: ');
rl.close();
if (pw !== again) {
  console.error('Passwords do not match.');
  process.exit(1);
}
try {
  await new AdminAuth(path.resolve(values.data)).setPassword(pw);
  console.log('Admin password updated. Restart the server to sign out existing sessions.');
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
