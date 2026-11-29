import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  canonicalJson,
  checkForUpdate,
  compareSemver,
  detectInstallType,
  installArchive,
  parseSemver,
  performUpdate,
  runUpdateCommand,
  signManifest,
  validateUpdateManifest,
  verifySha256,
} from '../../src/cli/update.js';
import { TRUSTED_UPDATE_KEYS } from '../../src/cli/update-sources.js';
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
  size: bytes.length,
  minVersion: current,
  notes: 'Test release notes.',
  ...overrides,
});

// Throwaway Ed25519 keys generated in memory per test run; no key material is stored anywhere.
const pemOf = (priv) => priv.export({ type: 'pkcs8', format: 'pem' });
const spkiOf = (pub) => pub.export({ type: 'spki', format: 'der' }).toString('base64');
const trusted = crypto.generateKeyPairSync('ed25519');
const attacker = crypto.generateKeyPairSync('ed25519');
const TEST_KEY_ID = 'test-key-1';
const trustedKeys = { [TEST_KEY_ID]: spkiOf(trusted.publicKey) };
const sign = (manifest, { key = trusted.privateKey, keyId = TEST_KEY_ID } = {}) => signManifest(manifest, pemOf(key), keyId);
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const outputOf = () => ({ out: [], err: [], stdout(s) { this.out.push(s); }, stderr(s) { this.err.push(s); } });
const response = (data, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  body: data instanceof Uint8Array
    ? new ReadableStream({ start(controller) { controller.enqueue(data); controller.close(); } })
    : null,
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
    const manifest = makeManifest({ sha256: crypto.createHash('sha256').update(archive).digest('hex'), size: archive.length });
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
    const manifest = makeManifest({ sha256: crypto.createHash('sha256').update(archive).digest('hex'), size: archive.length });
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
  const manifest = makeManifest({ sha256: crypto.createHash('sha256').update(bytes).digest('hex'), size: bytes.length });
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
    trustedKeys,
    fetchImpl: async (url) => {
      seen.push(url);
      if (url === source.manifestUrl) throw new Error('primary unavailable');
      return response(sign(makeManifest()));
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
  const manifest = sign(makeManifest({ sha256: crypto.createHash('sha256').update(archive).digest('hex'), size: archive.length }));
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
        trustedKeys,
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
    trustedKeys,
    fetchImpl: async () => response(sign(makeManifest({ notes: ['one', 'two'] }))),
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

// ---------------------------------------------------------------------------------------------
// Trust root: Ed25519-signed manifests (no network; local fixtures and in-memory keys only)
// ---------------------------------------------------------------------------------------------

const archiveFixture = Buffer.from('signed release payload 0123456789');
const signedRelease = (overrides = {}, signOptions) => sign(makeManifest({ sha256: sha(archiveFixture), size: archiveFixture.length, ...overrides }), signOptions);

test('trust a) correctly signed manifest verifies and the full update flow installs the verified archive', async () => {
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 1, c: 'x' }] }), '{"a":[2,{"c":"x","d":1}],"b":1}');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uao-update-sig-ok-'));
  const manifest = signedRelease();
  let installedBytes = null;
  try {
    const checked = await checkForUpdate({ localVersion: current, sources: [source], trustedKeys, fetchImpl: async () => response(manifest) });
    assert.equal(checked.available, true);
    assert.equal(checked.manifest.keyId, TEST_KEY_ID);
    const result = await runUpdateCommand({}, {
      io: outputOf(), localVersion: current, root,
      dependencies: {
        sources: [source], trustedKeys,
        fetchImpl: async (url) => (String(url).endsWith('update.json') ? response(manifest) : response(archiveFixture)),
        archiveInstaller: (_root, _manifest, received) => { installedBytes = received; },
      },
    });
    assert.equal(result.code, 0, result.error);
    assert.deepEqual(installedBytes, archiveFixture);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('trust b) changing one byte of a signed manifest is rejected', async () => {
  const good = signedRelease();
  const tampered = [
    { ...good, sha256: `${good.sha256.slice(0, -1)}${good.sha256.endsWith('0') ? '1' : '0'}` },
    { ...good, tarball: 'https://evil.invalid/uao.tgz' },
    { ...good, size: good.size + 1 },
    { ...good, version: '2.0.0-alpha.11' },
  ];
  for (const manifest of tampered) {
    const error = await checkForUpdate({ localVersion: current, sources: [source], trustedKeys, fetchImpl: async () => response(manifest) }).catch((e) => e);
    assert.match(error.message, /signature verification failed/);
  }
  const sig = Buffer.from(good.sig, 'base64');
  sig[0] ^= 1;
  const badSig = await checkForUpdate({ localVersion: current, sources: [source], trustedKeys, fetchImpl: async () => response({ ...good, sig: sig.toString('base64') }) }).catch((e) => e);
  assert.match(badSig.message, /signature verification failed/);
});

test('trust c) manifest signed with the wrong private key (or unknown keyId) is rejected', async () => {
  const forged = signedRelease({}, { key: attacker.privateKey }); // claims the trusted keyId, signed by someone else
  const wrongKey = await checkForUpdate({ localVersion: current, sources: [source], trustedKeys, fetchImpl: async () => response(forged) }).catch((e) => e);
  assert.match(wrongKey.message, /signature verification failed/);
  const unknown = signedRelease({}, { key: attacker.privateKey, keyId: 'attacker-key' });
  const unknownKey = await checkForUpdate({ localVersion: current, sources: [source], trustedKeys, fetchImpl: async () => response(unknown) }).catch((e) => e);
  assert.match(unknownKey.message, /unknown or revoked keyId/);
  // the hard-coded production trust root must not accept a test-key signature either
  const prod = await checkForUpdate({ localVersion: current, sources: [source], fetchImpl: async () => response(signedRelease()) }).catch((e) => e);
  assert.match(prod.message, /unknown or revoked keyId/);
  assert.ok(Object.keys(TRUSTED_UPDATE_KEYS).length >= 1);
});

test('trust d) archive sha256 mismatch under a valid signature is rejected and nothing is written', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'uao-update-sha-sig-'));
  const root = path.join(parent, 'install');
  fs.mkdirSync(root);
  const swapped = Buffer.from('signed release payload 9876543210'); // same size, different content
  assert.equal(swapped.length, archiveFixture.length);
  const before = fs.readdirSync(parent).join(',');
  let installed = false;
  try {
    const result = await runUpdateCommand({}, {
      io: outputOf(), localVersion: current, root,
      dependencies: {
        sources: [source], trustedKeys,
        fetchImpl: async (url) => (String(url).endsWith('update.json') ? response(signedRelease()) : response(swapped)),
        archiveInstaller: () => { installed = true; },
      },
    });
    assert.equal(result.code, 1);
    assert.match(result.error, /SHA-256 mismatch/);
    assert.equal(installed, false);
    assert.deepEqual(fs.readdirSync(root), []);
    assert.equal(fs.readdirSync(parent).join(','), before, 'no staging files may be left next to the install dir');
    // size mismatch is rejected too, before hashing
    const short = await performUpdate({ root, manifest: signedRelease(), source, archiveBytes: archiveFixture.subarray(1), archiveInstaller: () => { installed = true; } }).catch((e) => e);
    assert.match(short.message, /size mismatch/);
    assert.equal(installed, false);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('trust e) downgrade is refused by default and allowed only with --allow-downgrade', async () => {
  const older = signedRelease({ version: '2.0.0-alpha.1', minVersion: '2.0.0-alpha.1' });
  const fetchImpl = async () => response(older);
  const refused = await checkForUpdate({ localVersion: current, sources: [source], trustedKeys, fetchImpl }).catch((e) => e);
  assert.match(refused.message, /Refusing downgrade/);
  const output = outputOf();
  const cli = await runUpdateCommand({ check: true }, { io: output, localVersion: current, root: '.', dependencies: { sources: [source], trustedKeys, fetchImpl } });
  assert.equal(cli.code, 1);
  assert.match(output.err.join('\n'), /Refusing downgrade.*--allow-downgrade/);
  const allowed = await checkForUpdate({ localVersion: current, sources: [source], trustedKeys, fetchImpl, allowDowngrade: true });
  assert.equal(allowed.remoteVersion, '2.0.0-alpha.1');
  assert.equal(allowed.available, true);
  const viaFlag = outputOf();
  const flagged = await runUpdateCommand({ check: true, 'allow-downgrade': true }, { io: viaFlag, localVersion: current, root: '.', dependencies: { sources: [source], trustedKeys, fetchImpl } });
  assert.equal(flagged.code, 0);
});

test('trust f) unsigned manifests are always rejected (fail-closed), even with a valid sha256 and size', async () => {
  const unsigned = makeManifest({ sha256: sha(archiveFixture), size: archiveFixture.length });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uao-update-unsigned-'));
  let fetched = [];
  let installed = false;
  try {
    const check = await checkForUpdate({ localVersion: current, sources: [source], trustedKeys, fetchImpl: async () => response(unsigned) }).catch((e) => e);
    assert.match(check.message, /unsigned/);
    const result = await runUpdateCommand({}, {
      io: outputOf(), localVersion: current, root,
      dependencies: {
        sources: [source], trustedKeys,
        fetchImpl: async (url) => { fetched.push(String(url)); return response(String(url).endsWith('update.json') ? unsigned : archiveFixture); },
        archiveInstaller: () => { installed = true; },
      },
    });
    assert.equal(result.code, 1);
    assert.equal(installed, false);
    assert.deepEqual(fetched, [source.manifestUrl], 'the archive must never be downloaded for an unsigned manifest');
    assert.deepEqual(fs.readdirSync(root), []);
    // empty / non-string sig is "unsigned" as well
    const empty = await checkForUpdate({ localVersion: current, sources: [source], trustedKeys, fetchImpl: async () => response({ ...unsigned, keyId: TEST_KEY_ID, sig: '' }) }).catch((e) => e);
    assert.match(empty.message, /unsigned/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('build g) build-mirror refuses to produce a manifest without a signing key', () => {
  const script = fileURLToPath(new URL('../../scripts/build-mirror.mjs', import.meta.url));
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'uao-build-nokey-')), 'mirror');
  try {
    const env = { ...process.env, UAO_MIRROR_DIR: out };
    delete env.UAO_UPDATE_SIGNING_KEY;
    const r = spawnSync(process.execPath, [script], { encoding: 'utf8', env, timeout: 60000 });
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /REFUSING TO BUILD.*UAO_UPDATE_SIGNING_KEY/);
    assert.equal(fs.existsSync(out), false, 'no mirror output may be created');
  } finally {
    fs.rmSync(path.dirname(out), { recursive: true, force: true });
  }
});
