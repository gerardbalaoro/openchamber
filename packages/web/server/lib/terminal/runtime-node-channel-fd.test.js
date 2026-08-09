import { execFileSync, fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const HARNESS_TIMEOUT_MS = 30_000;
const CHILD_SHUTDOWN_TIMEOUT_MS = 2_000;
const CHILD_KILL_TIMEOUT_MS = 2_000;
const IPC_SEND_TIMEOUT_MS = 250;
const FD_ABSENT_MARKER = 'OC2752_NODE_CHANNEL_FD_ABSENT';
const FD_EMPTY_MARKER = 'OC2752_NODE_CHANNEL_FD_EMPTY';
const FD_PRESENT_MARKER = 'OC2752_NODE_CHANNEL_FD_PRESENT';
const ROUNDTRIP_MARKER = 'OC2752_NESTED_IPC_ROUNDTRIP';
const FAILURE_MARKER = 'OC2752_NESTED_IPC_FAILURE';
const SUPPORTED_PLATFORMS = new Set(['linux', 'darwin', 'win32']);

function hasExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

function waitForExit(child, timeoutMs) {
  if (hasExited(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => finish(false), timeoutMs);
    const onExit = () => finish(true);
    const finish = (exited) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('exit', onExit);
      resolve(exited || hasExited(child));
    };
    child.once('exit', onExit);
  });
}

function beginCleanupIpc(child) {
  let settled = false;
  let timer = null;
  let resolveSend;
  const onError = () => finish();
  const finish = () => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    resolveSend?.();
  };
  child.on('error', onError);
  const send = new Promise((resolve) => {
    resolveSend = resolve;
    if (hasExited(child) || !child.connected || child.channel === null) {
      finish();
      return;
    }
    timer = setTimeout(finish, IPC_SEND_TIMEOUT_MS);
    try {
      child.send({ type: 'shutdown' }, finish);
    } catch {
      finish();
    }
  });
  return { send, release: () => child.off('error', onError) };
}

async function terminateChild(child) {
  if (hasExited(child)) return;
  const cleanupIpc = beginCleanupIpc(child);
  try {
    await cleanupIpc.send;
    if (await waitForExit(child, CHILD_SHUTDOWN_TIMEOUT_MS)) return;
    if (child.connected) {
      try { child.disconnect(); } catch { /* already disconnected */ }
    }
    try { child.kill('SIGTERM'); } catch { /* already gone */ }
    if (await waitForExit(child, CHILD_KILL_TIMEOUT_MS)) return;
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
    await waitForExit(child, CHILD_KILL_TIMEOUT_MS);
  } finally {
    cleanupIpc.release();
  }
}

function resolveBunExecutable() {
  const configured = process.env.BUN_BINARY;
  if (configured) return configured;
  const lookup = process.platform === 'win32' ? 'where.exe' : 'which';
  try {
    const result = execFileSync(lookup, ['bun'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const executable = result.trim().split(/\r?\n/)[0];
    if (executable) return executable;
  } catch {
    // Report an actionable test failure below rather than running the harness under Node.
  }
  throw new Error('A Bun executable is required for the real bun-pty regression harness; set BUN_BINARY or put bun on PATH');
}

function resolveNodeExecutable() {
  const configured = process.env.NODE_BINARY;
  if (configured) return configured;
  if (typeof globalThis.Bun === 'undefined' && process.execPath) return process.execPath;
  const lookup = process.platform === 'win32' ? 'where.exe' : 'which';
  try {
    const result = execFileSync(lookup, ['node'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const executable = result.trim().split(/\r?\n/)[0];
    if (executable) return executable;
  } catch {
    // Report an actionable test failure below rather than selecting Bun as Node.
  }
  throw new Error('A Node executable is required for the real node-pty regression harness; set NODE_BINARY or put node on PATH');
}

function waitForHarness(child, output) {
  return new Promise((resolve, reject) => {
    let timingOut = false;
    const timer = setTimeout(() => {
      timingOut = true;
      void terminateChild(child).then(
        () => finish(new Error(`Timed out waiting for PTY harness\nstdout:\n${output.stdout}\nstderr:\n${output.stderr}`)),
        (error) => finish(new Error(`Timed out waiting for PTY harness cleanup: ${error?.stack || error}\nstdout:\n${output.stdout}\nstderr:\n${output.stderr}`)),
      );
    }, HARNESS_TIMEOUT_MS);
    const finish = (error, result) => {
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('error', onError);
      child.off('exit', onExit);
      if (error) reject(error);
      else resolve(result);
    };
    const onMessage = (message) => {
      if (timingOut) return;
      if (message?.type === 'result') finish(null, message);
      else if (message?.type === 'error') finish(new Error(message.error));
    };
    const onError = (error) => { if (!timingOut) finish(error); };
    const onExit = (code, signal) => {
      if (timingOut) return;
      if (code !== 0) finish(new Error(`PTY harness exited (${code ?? 'null'}${signal ? `, ${signal}` : ''})\nstdout:\n${output.stdout}\nstderr:\n${output.stderr}`));
      else finish(new Error(`PTY harness exited before returning a result\nstdout:\n${output.stdout}\nstderr:\n${output.stderr}`));
    };
    child.on('message', onMessage);
    child.once('error', onError);
    child.once('exit', onExit);
  });
}

const HARNESS_CASES = [
  {
    label: 'Bun/bun-pty',
    expectedRuntime: 'bun',
    expectedPtyBackend: 'bun-pty',
    resolveExecutable: resolveBunExecutable,
    skipOnWindows: true,
    skipReason: 'production leaves bun-pty/Windows on its existing direct-launch path, so NODE_CHANNEL_FD masking is intentionally unverified',
  },
  {
    label: 'Node/node-pty',
    expectedRuntime: 'node',
    expectedPtyBackend: 'node-pty',
    resolveExecutable: resolveNodeExecutable,
    skipOnWindows: false,
  },
];

describe('terminal NODE_CHANNEL_FD regression', () => {
  for (const {
    label,
    expectedRuntime,
    expectedPtyBackend,
    resolveExecutable,
    skipOnWindows,
    skipReason,
  } of HARNESS_CASES) {
    const register = skipOnWindows ? it.skipIf(process.platform === 'win32') : it;
    const title = `${label} clears the inherited descriptor before a nested Node fork round-trip${skipReason ? ` (Windows excluded: ${skipReason})` : ''}`;
    register(title, async () => {
      if (!SUPPORTED_PLATFORMS.has(process.platform)) {
        throw new Error(`The real PTY regression harness supports only Linux, macOS, and Windows; received ${process.platform}`);
      }

      const harnessPath = fileURLToPath(new URL('./runtime-node-channel-fd-harness.js', import.meta.url));
      const executable = resolveExecutable();
      const nodeExecutable = resolveNodeExecutable();
      const child = fork(harnessPath, [expectedRuntime, expectedPtyBackend, nodeExecutable], {
        execPath: executable,
        execArgv: [],
        env: { ...process.env },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      const output = { stdout: '', stderr: '' };
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk) => { output.stdout += chunk; });
      child.stderr?.on('data', (chunk) => { output.stderr += chunk; });

      try {
        const result = await waitForHarness(child, output);
        expect(result.inheritedIpc, `${label} did not receive the inherited IPC channel`).toBe(true);
        expect(result.runtime, `${label} runtime mismatch`).toBe(expectedRuntime);
        expect(result.ptyBackend, `${label} PTY backend mismatch`).toBe(expectedPtyBackend);
        expect(result.command).not.toContain(FD_ABSENT_MARKER);
        expect(result.command).not.toContain(FD_EMPTY_MARKER);
        expect(result.command).not.toContain(FD_PRESENT_MARKER);
        expect(result.command).not.toContain(ROUNDTRIP_MARKER);
        expect(result.command).not.toContain(FAILURE_MARKER);
        expect(result.output).toContain(FD_ABSENT_MARKER);
        expect(result.output).not.toContain(FD_EMPTY_MARKER);
        expect(result.output).not.toContain(FD_PRESENT_MARKER);
        expect(result.output).toContain(ROUNDTRIP_MARKER);
        expect(result.output).not.toContain(FAILURE_MARKER);
      } finally {
        await terminateChild(child);
      }
    }, HARNESS_TIMEOUT_MS + CHILD_SHUTDOWN_TIMEOUT_MS + CHILD_KILL_TIMEOUT_MS + 5_000);
  }
});
