import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  checkForUpdate,
  compareSemver,
  detectInstallType,
  installArchive,
  parseSemver,
  performUpdate,
  runUpdateCommand,
  validateUpdateManifest,
  verifySha256,
} from '../../src/cli/update.js';
import { runCli } from '../../bin/uao.js';

const current = '2.0.0-alpha.2';
const release = '2.0.0-alpha.10';
const bytes = Buffer.from('fake release archive');
const source = { name: 'test mirror', manifestUrl: 'https://updates.invalid/mirror/update.json' };
const makeManifest = (overrides = {}) => ({
  name: 'universal-agent-optimizer',
  channel: 'alpha',
  version: release,
  releasedAt: '2026-11-29T00:00:00.000Z',
  tarball: 'uao-2.0.0-alpha.10.tgz',
  sha256: 'a'.repeat(64),
  minVersion: current,
  notes: 'Test release notes.',
  ...overrides,
});
const response = (data, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => data,
  arrayBuffer: async () => data,
});

test('semver orders numeric prerelease identifiers and stable releases correctly', () => {
  assert.equal(compareSemver('2.0.0-alpha.2', '2.0.0-alpha.10'), -1);
  assert.equal(compareSemver('2.0.0-alpha.10', '2.0.0'), -1);
  assert.equal(compareSemver('2.0.0+build.1', '2.0.0+build.2'), 0);
  assert.throws(() => parseSemver('2.0'), /Invalid semantic version/);
});

test('manifest validation requires all protocol fields and the requested channel', () => {
  assert.equal(validateUpdateManifest(makeManifest(), { channel: 'alpha' }).version, release);
  assert.throws(() => validateUpdateManifest(makeManifest({ sha256: 'bad' })), /64 hexadecimal/);
  assert.throws(() => validateUpdateManifest(makeManifest(), { channel: 'stable' }), /not requested channel/);
  assert.throws(() => validateUpdateManifest(makeManifest({ minVersion: '2.0.0-alpha.11' })), /cannot be newer than version/);
  const missing = makeManifest();
  delete missing.minVersion;
  assert.throws(() => validateUpdateManifest(missing), /minVersion/);
});

test('sha256 mismatch is rejected before installation', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uao-update-sha-'));
  let installed = false;
  try {
    await assert.rejects(performUpdate({
      root,
      manifest: makeManifest(),
      source,
      fetchImpl: async () => response(bytes),
      archiveInstaller: () => { installed = true; },
    }), /SHA-256 mismatch/);
    assert.equal(installed, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('git installation is selected for clones and only uses git pull --ff-only', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uao-update-git-'));
  fs.mkdirSync(path.join(root, '.git'));
  const archive = Buffer.from('verified git release payload');
  const calls = [];
  try {
    const manifest = makeManifest({ sha256: crypto.createHash('sha256').update(archive).digest('hex') });
    const result = await performUpdate({
      root,
      manifest,
      source,
      fetchImpl: async () => response(archive),
      commandRunner: (cmd, args, options) => {
        calls.push({ cmd, args, options });
        if (args[0] === 'rev-parse') return root;
        if (args[0] === 'status') return '';
        return '';
      },
    });
    assert.equal(result.installType, 'git');
    assert.deepEqual(calls.map((call) => call.args), [['rev-parse', '--show-toplevel'], ['status', '--porcelain'], ['pull', '--ff-only']]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('archive installation is selected when no .git entry exists', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uao-update-archive-'));
  const archive = Buffer.from('verified archive payload');
  let received = null;
  try {
    const manifest = makeManifest({ sha256: crypto.createHash('sha256').update(archive).digest('hex') });
    const result = await performUpdate({
      root,
      manifest,
      source,
      fetchImpl: async () => response(archive),
      archiveInstaller: (installRoot, receivedManifest, receivedBytes) => { received = { installRoot, receivedManifest, receivedBytes }; },
    });
    assert.equal(result.installType, 'archive');
    assert.equal(received.installRoot, root);
    assert.equal(received.receivedManifest.version, release);
    assert.deepEqual(received.receivedBytes, archive);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('archive swap installs verified package and preserves the prior tree on unpack failure', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'uao-update-swap-'));
  const root = path.join(parent, 'install');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'old.txt'), 'old installation');
  const manifest = makeManifest({ sha256: crypto.createHash('sha256').update(bytes).digest('hex') });
  try {
    assert.throws(() => installArchive(root, manifest, bytes, {
      listMembers: () => 'package/package.json\npackage/new.txt',
      unpack: () => { throw new Error('simulated unpack failure'); },
    }), /simulated unpack failure/);
    assert.equal(fs.readFileSync(path.join(root, 'old.txt'), 'utf8'), 'old installation');
    assert.equal(fs.existsSync(path.join(root, 'new.txt')), false);

    installArchive(root, manifest, bytes, {
      listMembers: () => 'package/package.json\npackage/new.txt',
      unpack: (args) => {
        const destination = args[args.indexOf('-C') + 1];
        const packageDir = path.join(destination, 'package');
        fs.mkdirSync(packageDir);
        fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({ name: manifest.name, version: manifest.version }));
        fs.writeFileSync(path.join(packageDir, 'new.txt'), 'new installation');
      },
    });
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version, release);
    assert.equal(fs.readFileSync(path.join(root, 'new.txt'), 'utf8'), 'new installation');
    assert.equal(fs.existsSync(path.join(root, 'old.txt')), false);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('offline update checks return a human-readable error without network access', async () => {
  let requests = 0;
  const result = await checkForUpdate({
    localVersion: current,
    sources: [source],
    offline: true,
    fetchImpl: async () => { requests += 1; throw new Error('must not be called'); },
  }).catch((error) => error);
  assert.match(result.message, /Network access is disabled.*UAO_UPDATE_OFFLINE=1/);
  assert.equal(requests, 0);

  const previous = process.env.UAO_UPDATE_OFFLINE;
  process.env.UAO_UPDATE_OFFLINE = '1';
  try {
    const output = { out: [], err: [], stdout(s) { this.out.push(s); }, stderr(s) { this.err.push(s); } };
    const cli = await runCli(['update', '--check'], output);
    assert.equal(cli.code, 1);
    assert.match(output.err.join('\n'), /Unable to check for updates|Network access is disabled/);
  } finally {
    if (previous === undefined) delete process.env.UAO_UPDATE_OFFLINE;
    else process.env.UAO_UPDATE_OFFLINE = previous;
  }
});

test('manifest fallback sources are tried sequentially in configured order', async () => {
  const sources = [source, { name: 'backup', manifestUrl: 'https://backup.invalid/update.json' }];
  const seen = [];
  const result = await checkForUpdate({
    localVersion: current,
    channel: 'alpha',
    sources,
    fetchImpl: async (url) => {
      seen.push(url);
      if (url === source.manifestUrl) throw new Error('primary unavailable');
      return response(makeManifest());
    },
  });
  assert.equal(result.source.name, 'backup');
  assert.deepEqual(seen, sources.map((item) => item.manifestUrl));
});

test('update retries a failed primary tarball from the backup source in order', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uao-update-fallback-'));
  const backup = { name: 'backup', manifestUrl: 'https://backup.invalid/update.json' };
  const sources = [source, backup];
  const archive = Buffer.from('backup archive');
  const manifest = makeManifest({ sha256: crypto.createHash('sha256').update(archive).digest('hex') });
  const seen = [];
  let installed = false;
  try {
    const io = { stdout() {}, stderr() {} };
    const result = await runUpdateCommand({}, {
      io,
      localVersion: current,
      root,
      dependencies: {
        sources,
        fetchImpl: async (url) => {
          const target = String(url);
          seen.push(target);
          if (target === source.manifestUrl || target === backup.manifestUrl) return response(manifest);
          if (target.startsWith('https://updates.invalid/')) return response(Buffer.from('bad primary'), 503);
          if (target.startsWith('https://backup.invalid/')) return response(archive);
          return response({}, 404);
        },
        archiveInstaller: (_root, _manifest, receivedBytes) => {
          assert.deepEqual(receivedBytes, archive);
          installed = true;
        },
      },
    });
    assert.equal(result.code, 0);
    assert.equal(installed, true);
    assert.deepEqual(seen, [
      source.manifestUrl,
      'https://updates.invalid/mirror/uao-2.0.0-alpha.10.tgz',
      backup.manifestUrl,
      'https://backup.invalid/uao-2.0.0-alpha.10.tgz',
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('update check reports local and remote versions, availability, and notes', async () => {
  const result = await checkForUpdate({
    localVersion: current,
    channel: 'alpha',
    sources: [source],
    fetchImpl: async () => response(makeManifest({ notes: ['one', 'two'] })),
  });
  assert.equal(result.available, true);
  assert.equal(result.localVersion, current);
  assert.equal(result.remoteVersion, release);
  assert.equal(result.notes, 'one\ntwo');
});

test('update command rejects unsupported channels and keeps automatic work explicit', async () => {
  const output = { out: [], err: [], stdout(s) { this.out.push(s); }, stderr(s) { this.err.push(s); } };
  const invalid = await runUpdateCommand({ channel: 'nightly' }, { io: output, localVersion: current, root: '.', dependencies: {} });
  assert.equal(invalid.code, 1);
  assert.match(output.err.join('\n'), /choose alpha or stable/);
  assert.doesNotMatch(output.out.join('\n'), /Update available/);
});
