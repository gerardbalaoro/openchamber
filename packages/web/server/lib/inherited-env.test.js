import { createRequire } from 'node:module';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const existsSyncMock = vi.fn();

vi.mock('node:fs', () => {
  const actual = require('node:fs');
  return { ...actual, default: actual, existsSync: existsSyncMock };
});

const {
  clearAppImageArgv0FromProcessEnv,
  resolveLinuxPtyLaunch,
  stripAppImageArgv0Leak,
} = await import('./inherited-env.js');

beforeEach(() => existsSyncMock.mockReset());

describe('stripAppImageArgv0Leak', () => {
  it('removes ARGV0 from a child env object', () => {
    const env = {
      PATH: '/usr/bin',
      ARGV0: '/path/to/OpenChamber-1.17.2-linux-x86_64.AppImage',
      SHELL: '/bin/zsh',
    };

    expect(stripAppImageArgv0Leak(env)).toBe(env);
    expect(env).toEqual({
      PATH: '/usr/bin',
      SHELL: '/bin/zsh',
    });
  });

  it('is a no-op when ARGV0 is absent', () => {
    const env = { PATH: '/usr/bin', SHELL: '/bin/bash' };
    stripAppImageArgv0Leak(env);
    expect(env).toEqual({ PATH: '/usr/bin', SHELL: '/bin/bash' });
  });

  it('tolerates nullish env values', () => {
    expect(stripAppImageArgv0Leak(null)).toBeNull();
    expect(stripAppImageArgv0Leak(undefined)).toBeUndefined();
  });
});

describe('clearAppImageArgv0FromProcessEnv', () => {
  it('removes ARGV0 from process.env', () => {
    const previous = process.env.ARGV0;
    process.env.ARGV0 = '/path/to/OpenChamber.AppImage';
    try {
      clearAppImageArgv0FromProcessEnv();
      expect(process.env.ARGV0).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.ARGV0;
      else process.env.ARGV0 = previous;
    }
  });
});

describe('resolveLinuxPtyLaunch', () => {
  it('uses the preferred Linux env binary and preserves exact unset and shell argument order', () => {
    existsSyncMock.mockReturnValue(true);

    expect(resolveLinuxPtyLaunch('/bin/zsh', ['-l'], 'linux', ['NODE_CHANNEL_FD'])).toEqual({
      executable: '/usr/bin/env',
      args: ['-u', 'ARGV0', '-u', 'NODE_CHANNEL_FD', '/bin/zsh', '-l'],
    });
    expect(existsSyncMock).toHaveBeenCalledWith('/usr/bin/env');
  });

  it('preserves the existing three-argument platform API', () => {
    existsSyncMock.mockReturnValue(true);

    expect(resolveLinuxPtyLaunch('/bin/zsh', ['-l'], 'linux')).toEqual({
      executable: '/usr/bin/env',
      args: ['-u', 'ARGV0', '/bin/zsh', '-l'],
    });
  });

  it('falls back to /bin/env when the preferred Linux binary is unavailable', () => {
    existsSyncMock.mockImplementation((candidate) => candidate === '/bin/env');

    expect(resolveLinuxPtyLaunch('/bin/zsh', ['-l'], 'linux', [])).toEqual({
      executable: '/bin/env',
      args: ['-u', 'ARGV0', '/bin/zsh', '-l'],
    });
    expect(existsSyncMock.mock.calls).toEqual([['/usr/bin/env'], ['/bin/env']]);
  });

  it('retains the direct-launch fallback when no unsets are required', () => {
    existsSyncMock.mockReturnValue(false);

    expect(resolveLinuxPtyLaunch('/bin/zsh', ['-l'], 'linux')).toEqual({
      executable: '/bin/zsh',
      args: ['-l'],
    });
  });

  it('wraps Darwin launches only for requested unsets', () => {
    existsSyncMock.mockReturnValue(true);

    expect(resolveLinuxPtyLaunch('/bin/zsh', ['-l'], 'darwin', ['NODE_CHANNEL_FD'])).toEqual({
      executable: '/usr/bin/env',
      args: ['-u', 'NODE_CHANNEL_FD', '/bin/zsh', '-l'],
    });
    expect(resolveLinuxPtyLaunch('/bin/zsh', ['-l'], 'darwin')).toEqual({
      executable: '/bin/zsh',
      args: ['-l'],
    });
  });

  it.each(['linux', 'darwin'])('fails required unsets on %s when no env binary is available', (platform) => {
    existsSyncMock.mockReturnValue(false);

    expect(() => resolveLinuxPtyLaunch('/bin/zsh', ['-l'], platform, ['NODE_CHANNEL_FD'])).toThrow(
      'Unable to unset required PTY environment variables (NODE_CHANNEL_FD): /usr/bin/env or /bin/env is unavailable',
    );
  });

  it.each(['win32', 'freebsd'])('launches directly on %s even when unsets are requested', (platform) => {
    existsSyncMock.mockReturnValue(true);

    expect(resolveLinuxPtyLaunch('/bin/zsh', ['-l'], platform, ['NODE_CHANNEL_FD'])).toEqual({
      executable: '/bin/zsh',
      args: ['-l'],
    });
    expect(existsSyncMock).not.toHaveBeenCalled();
  });
});
