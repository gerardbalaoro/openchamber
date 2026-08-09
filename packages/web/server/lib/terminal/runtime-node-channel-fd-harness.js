import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

import { createTerminalRuntime } from './runtime.js';
import { createTerminalWsControlFrame, readTerminalWsControlFrame } from './terminal-ws-protocol.js';

const OPERATION_TIMEOUT_MS = 10_000;
const SESSION_ID = 'issue-2752';
const FD_ABSENT_MARKER = 'OC2752_NODE_CHANNEL_FD_ABSENT';
const FD_EMPTY_MARKER = 'OC2752_NODE_CHANNEL_FD_EMPTY';
const FD_PRESENT_MARKER = 'OC2752_NODE_CHANNEL_FD_PRESENT';
const ROUNDTRIP_MARKER = 'OC2752_NESTED_IPC_ROUNDTRIP';
const FAILURE_MARKER = 'OC2752_NESTED_IPC_FAILURE';
const [expectedRuntime, expectedPtyBackend, requestedNodeExecutable] = process.argv.slice(2);
let capturedOutput = '';
let activeCleanup = null;
let shutdownPromise = null;

function createResponse() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

function openBufferedSocket(url) {
  const socket = new WebSocket(url);
  const messages = [];
  let socketError = null;
  socket.on('message', (raw) => {
    try {
      const message = readTerminalWsControlFrame(raw);
      if (message) messages.push(message);
    } catch {
      // Ignore malformed frames; the runtime protocol waiter will time out.
    }
  });
  socket.on('error', (error) => { socketError = error; });
  const open = new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('Timed out opening terminal websocket')), OPERATION_TIMEOUT_MS);
    const finish = (error) => {
      clearTimeout(timer);
      socket.off('open', onOpen);
      socket.off('error', onError);
      if (error) reject(error);
      else resolve();
    };
    const onOpen = () => finish();
    const onError = (error) => finish(error);
    socket.once('open', onOpen);
    socket.once('error', onError);
  });
  const next = (predicate, label) => new Promise((resolve, reject) => {
    const deadline = Date.now() + OPERATION_TIMEOUT_MS;
    let timer = null;
    const finish = (error, message) => {
      if (timer) clearTimeout(timer);
      if (error) reject(error);
      else resolve(message);
    };
    const poll = () => {
      if (socketError) return finish(socketError);
      const index = messages.findIndex(predicate);
      if (index >= 0) return finish(null, messages.splice(index, 1)[0]);
      if (Date.now() >= deadline) return finish(new Error(`Timed out waiting for ${label}; buffered messages: ${messages.length}`));
      timer = setTimeout(poll, 2);
    };
    poll();
  });
  return { socket, open, next };
}

function findExecutable(name, augmentedPath) {
  const entries = String(augmentedPath || '').split(path.delimiter).filter(Boolean);
  const candidates = process.platform === 'win32'
    ? [name, `${name}.exe`, `${name}.cmd`, `${name}.bat`]
    : [name];
  for (const entry of entries) {
    for (const candidate of candidates) {
      const executable = path.join(entry, candidate);
      try {
        fs.accessSync(executable, fs.constants.X_OK);
        return executable;
      } catch {
        // Continue searching PATH.
      }
    }
  }
  return null;
}

function shellQuote(value) {
  if (process.platform === 'win32') return `"${value.replaceAll('"', '""')}"`;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function closeServer(server) {
  if (!server.listening) return Promise.resolve();
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(() => resolve()));
}

function waitForTerminalMarkers(socket, sessionId, onOutput) {
  return new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => finish(new Error(`Timed out waiting for terminal output: ${output}`)), OPERATION_TIMEOUT_MS);
    const finish = (error) => {
      clearTimeout(timer);
      socket.off('message', onMessage);
      socket.off('error', onError);
      if (error) reject(error);
      else resolve(output);
    };
    const onMessage = (raw) => {
      let message;
      try {
        message = readTerminalWsControlFrame(raw);
      } catch {
        return;
      }
      if (message?.t !== 'output' || message.s !== sessionId) return;
      output += message.d || '';
      onOutput?.(output);
      if (output.includes(ROUNDTRIP_MARKER) || output.includes(FAILURE_MARKER)) finish();
    };
    const onError = (error) => finish(error);
    socket.on('message', onMessage);
    socket.once('error', onError);
  });
}

async function createRuntimeAndRun() {
  if (!expectedRuntime || !expectedPtyBackend) {
    throw new Error('The real PTY regression harness requires expected runtime and PTY backend arguments');
  }
  const actualRuntime = typeof globalThis.Bun === 'undefined' ? 'node' : 'bun';
  if (actualRuntime !== expectedRuntime) {
    throw new Error(`Expected the harness runtime ${expectedRuntime}, received ${actualRuntime}`);
  }
  if (typeof process.send !== 'function' || process.connected !== true) {
    throw new Error('The regression harness did not receive an inherited IPC channel');
  }

  capturedOutput = '';
  const routes = { get: new Map(), post: new Map(), delete: new Map() };
  const app = {
    get(route, handler) { routes.get.set(route, handler); },
    post(route, handler) { routes.post.set(route, handler); },
    delete(route, handler) { routes.delete.set(route, handler); },
  };
  const server = http.createServer();
  const temporaryDirectory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'openchamber-2752-'));
  const sockets = new Set();
  let runtime = null;
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    for (const socket of sockets) socket.terminate();
    await runtime?.shutdown();
    await closeServer(server);
    await fs.promises.rm(temporaryDirectory, { recursive: true, force: true });
  };
  activeCleanup = cleanup;

  try {
    const augmentedPath = process.env.PATH || '';
    const isExecutable = (candidate) => {
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return true;
      } catch {
        return false;
      }
    };
    const runtimeShell = process.platform === 'win32' ? 'cmd' : 'sh';
    const shellExecutable = process.platform === 'win32'
      ? process.env.ComSpec || findExecutable('cmd', augmentedPath)
      : '/bin/sh';
    const nodeExecutable = requestedNodeExecutable || findExecutable('node', augmentedPath);
    if (!shellExecutable || !isExecutable(shellExecutable)) throw new Error(`Terminal shell is unavailable: ${shellExecutable}`);
    if (!nodeExecutable) throw new Error('Node executable is unavailable on PATH');

    runtime = createTerminalRuntime({
      app,
      server,
      fs,
      path,
      uiAuthController: null,
      buildAugmentedPath: () => augmentedPath,
      searchPathFor: (name, searchPath) => name === runtimeShell
        ? shellExecutable
        : findExecutable(name, searchPath),
      isExecutable,
      isRequestOriginAllowed: async () => true,
      rejectWebSocketUpgrade() {},
      TERMINAL_INPUT_WS_HEARTBEAT_INTERVAL_MS: 1_000,
      terminalTerminationGraceMs: 100,
    });

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });

    const created = createResponse();
    await routes.post.get('/api/terminal/create')({
      body: {
        sessionId: SESSION_ID,
        cwd: temporaryDirectory,
        cols: 120,
        rows: 40,
        shell: runtimeShell,
      },
    }, created);
    if (created.statusCode !== 200) throw new Error(`Terminal creation failed: ${JSON.stringify(created.body)}`);

    const address = server.address();
    const connection = openBufferedSocket(`ws://127.0.0.1:${address.port}/api/terminal/ws`);
    const socket = connection.socket;
    sockets.add(socket);
    await connection.open;
    await connection.next((message) => message?.t === 'hello', 'terminal hello');

    socket.send(createTerminalWsControlFrame({ t: 'attach', v: 3, s: SESSION_ID }));
    const snapshot = await connection.next((message) => message?.t === 'snapshot' && message.s === SESSION_ID, 'terminal snapshot');
    if (snapshot.runtime !== expectedRuntime || snapshot.ptyBackend !== expectedPtyBackend) {
      throw new Error(`Expected the real ${expectedRuntime}/${expectedPtyBackend} PTY backend, received ${snapshot.runtime}/${snapshot.ptyBackend}`);
    }

    const controller = fileURLToPath(new URL('./runtime-node-channel-fd-controller.js', import.meta.url));
    const command = `${shellQuote(nodeExecutable)} ${shellQuote(controller)}\r`;
    if ([FD_ABSENT_MARKER, FD_EMPTY_MARKER, FD_PRESENT_MARKER, ROUNDTRIP_MARKER, FAILURE_MARKER].some((marker) => command.includes(marker))) {
      throw new Error('Terminal command contains a regression output marker');
    }
    const outputPromise = waitForTerminalMarkers(socket, SESSION_ID, (output) => { capturedOutput = output; });
    socket.send(createTerminalWsControlFrame({ t: 'write', v: 3, s: SESSION_ID, d: command }));
    const output = await outputPromise;
    capturedOutput = output;

    return {
      output,
      command,
      inheritedIpc: typeof process.send === 'function' && process.connected === true,
      runtime: snapshot.runtime,
      ptyBackend: snapshot.ptyBackend,
    };
  } finally {
    await cleanup();
    if (activeCleanup === cleanup) activeCleanup = null;
  }
}

async function sendToParent(message) {
  if (!process.connected || typeof process.send !== 'function') return;
  await new Promise((resolve, reject) => {
    process.send(message, (error) => error ? reject(error) : resolve());
  });
}

process.on('message', (message) => {
  if (message?.type !== 'shutdown' || !activeCleanup || shutdownPromise) return;
  shutdownPromise = Promise.resolve(activeCleanup()).finally(() => {
    process.exitCode = 1;
    process.exit();
  });
});

try {
  const result = await createRuntimeAndRun();
  await sendToParent({ type: 'result', ...result });
} catch (error) {
  const stack = error instanceof Error ? error.stack || error.message : String(error);
  const details = capturedOutput ? `\nPTY output:\n${capturedOutput}` : '';
  try {
    await sendToParent({ type: 'error', error: `${stack}${details}` });
  } catch {
    // The parent may already have torn down the IPC channel after a timeout.
  }
  process.exitCode = 1;
} finally {
  if (process.connected) process.disconnect();
}
