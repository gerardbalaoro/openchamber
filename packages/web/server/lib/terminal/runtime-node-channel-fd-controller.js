import { randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const FD_ABSENT_MARKER = String.fromCharCode(
  79, 67, 50, 55, 53, 50, 95, 78, 79, 68, 69, 95,
  67, 72, 65, 78, 78, 69, 76, 95, 70, 68, 95, 65, 66, 83, 69, 78, 84,
);
const FD_EMPTY_MARKER = String.fromCharCode(
  79, 67, 50, 55, 53, 50, 95, 78, 79, 68, 69, 95,
  67, 72, 65, 78, 78, 69, 76, 95, 70, 68, 95, 69, 77, 80, 84, 89,
);
const FD_PRESENT_MARKER = String.fromCharCode(
  79, 67, 50, 55, 53, 50, 95, 78, 79, 68, 69, 95,
  67, 72, 65, 78, 78, 69, 76, 95, 70, 68, 95, 80, 82, 69, 83, 69, 78, 84,
);
const ROUNDTRIP_MARKER = String.fromCharCode(
  79, 67, 50, 55, 53, 50, 95, 78, 69, 83, 84, 69, 68, 95,
  73, 80, 67, 95, 82, 79, 85, 78, 68, 84, 82, 73, 80,
);
const FAILURE_MARKER = String.fromCharCode(
  79, 67, 50, 55, 53, 50, 95, 78, 69, 83, 84, 69, 68, 95,
  73, 80, 67, 95, 70, 65, 73, 76, 85, 82, 69,
);
const RESPONSE_TOKEN = String.fromCharCode(
  111, 112, 101, 110, 99, 104, 97, 109, 98, 101, 114,
  45, 50, 55, 53, 50, 45, 105, 112, 99,
);
const TIMEOUT_MS = 10_000;

const marker = process.env.NODE_CHANNEL_FD === undefined
  ? FD_ABSENT_MARKER
  : process.env.NODE_CHANNEL_FD === ''
    ? FD_EMPTY_MARKER
    : FD_PRESENT_MARKER;

process.stdout.write(`${marker}\n`);

async function runNestedFork() {
  let nested = null;
  let timeout = null;
  const challenge = randomUUID();
  try {
    nested = fork(fileURLToPath(new URL('./runtime-node-channel-fd-nested-child.js', import.meta.url)), [], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const code = await new Promise((resolve) => {
      let settled = false;
      const finish = (exitCode) => {
        if (settled) return;
        settled = true;
        if (exitCode === 0) process.stdout.write(`${ROUNDTRIP_MARKER}\n`);
        else process.stdout.write(`${FAILURE_MARKER}\n`);
        resolve(exitCode);
      };
      timeout = setTimeout(() => finish(4), TIMEOUT_MS);
      nested.once('message', (message) => finish(
        message?.responseToken === RESPONSE_TOKEN && message?.challenge === challenge ? 0 : 5,
      ));
      nested.once('error', () => finish(6));
      nested.once('exit', (exitCode) => {
        if (exitCode !== 0) finish(7);
      });
      try {
        nested.send({ challenge }, (error) => { if (error) finish(6); });
      } catch {
        finish(6);
      }
    });
    return code;
  } catch {
    process.stdout.write(`${FAILURE_MARKER}\n`);
    return 6;
  } finally {
    if (timeout) clearTimeout(timeout);
    if (nested?.connected) nested.disconnect();
    if (nested && !nested.killed) nested.kill('SIGKILL');
  }
}

process.exitCode = await runNestedFork();
