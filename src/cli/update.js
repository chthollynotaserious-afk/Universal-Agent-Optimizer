import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getUpdateSources } from './update-sources.js';
import { t } from './i18n.js';

const PACKAGE_NAME = 'universal-agent-optimizer';

export function parseSemver(value) {
  const match = String(value ?? '').trim().match(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/);
  if (!match) throw new Error(`Invalid semantic version: ${value}`);
  const prerelease = match[4] ? match[4].split('.') : [];
  if (prerelease.some((part) => !part || (/^\d+$/.test(part) && part.length > 1 && part.startsWith('0')))) {
    throw new Error(`Invalid semantic version: ${value}`);
  }
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease };
}

export function compareSemver(a, b) {
  const left = parseSemver(a);
  const right = parseSemver(b);
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  }
  if (!left.prerelease.length && !right.prerelease.length) return 0;
  if (!left.prerelease.length) return 1;
  if (!right.prerelease.length) return -1;
  const count = Math.max(left.prerelease.length, right.prerelease.length);
  for (let i = 0; i < count; i += 1) {
    const x = left.prerelease[i];
    const y = right.prerelease[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) return BigInt(x) < BigInt(y) ? -1 : 1;
    if (xn !== yn) return xn ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

export function validateUpdateManifest(input, { channel, expectedName = PACKAGE_NAME } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Update manifest must be a JSON object.');
  const required = ['name', 'channel', 'version', 'releasedAt', 'tarball', 'sha256', 'minVersion', 'notes'];
  for (const key of required) {
    if (!(key in input)) throw new Error(`Update manifest is missing required field "${key}".`);
  }
  if (input.name !== expectedName) throw new Error(`Update manifest package name mismatch: expected ${expectedName}.`);
  if (!['alpha', 'stable'].includes(input.channel)) throw new Error(`Unsupported update channel in manifest: ${input.channel}.`);
  if (channel && input.channel !== channel) throw new Error(`Manifest channel is ${input.channel}, not requested channel ${channel}.`);
  parseSemver(input.version);
  parseSemver(input.minVersion);
  if (compareSemver(input.minVersion, input.version) > 0) throw new Error('Update manifest minVersion cannot be newer than version.');
  if (!Number.isFinite(Date.parse(input.releasedAt))) throw new Error('Update manifest releasedAt must be an ISO date.');
  if (typeof input.tarball !== 'string' || input.tarball.trim() === '') throw new Error('Update manifest tarball must be a non-empty URL or relative path.');
  if (!/^[a-f0-9]{64}$/i.test(input.sha256)) throw new Error('Update manifest sha256 must contain 64 hexadecimal characters.');
  if (!(typeof input.notes === 'string' || (Array.isArray(input.notes) && input.notes.every((line) => typeof line === 'string')))) {
    throw new Error('Update manifest notes must be a string or an array of strings.');
  }
  return { ...input, sha256: input.sha256.toLowerCase() };
}

async function fetchSourceManifest(source, { channel, fetchImpl }) {
  const response = await fetchImpl(source.manifestUrl, { signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return validateUpdateManifest(await response.json(), { channel });
}

async function fetchManifestFromSources({ sources, channel, fetchImpl, offline }) {
  if (offline) throw new Error('Network access is disabled (UAO_UPDATE_OFFLINE=1); update check could not contact the configured sources.');
  const failures = [];
  for (const source of sources) {
    try {
      const manifest = await fetchSourceManifest(source, { channel, fetchImpl });
      return { manifest, source };
    } catch (error) {
      failures.push(`${source.name}: ${String(error?.message || error)}`);
    }
  }
  throw new Error(`Unable to check for updates. Check your internet connection and try again. Sources tried in order: ${failures.join(' | ')}`);
}

export async function checkForUpdate({
  localVersion,
  channel = 'alpha',
  sources = getUpdateSources(),
  fetchImpl = globalThis.fetch,
  offline = process.env.UAO_UPDATE_OFFLINE === '1',
} = {}) {
  if (!['alpha', 'stable'].includes(channel)) throw new Error(`Invalid channel "${channel}"; choose alpha or stable.`);
  const { manifest, source } = await fetchManifestFromSources({ sources, channel, fetchImpl, offline });
  if (compareSemver(localVersion, manifest.version) < 0 && compareSemver(localVersion, manifest.minVersion) < 0) {
    throw new Error(`This installation (${localVersion}) is older than the minimum supported version (${manifest.minVersion}); update through an intermediate release.`);
  }
  return {
    localVersion,
    remoteVersion: manifest.version,
    channel,
    available: compareSemver(manifest.version, localVersion) > 0,
    notes: Array.isArray(manifest.notes) ? manifest.notes.join('\n') : manifest.notes,
    manifest,
    source,
  };
}

export function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export function verifySha256(buffer, expected) {
  const actual = sha256(buffer);
  if (actual.toLowerCase() !== String(expected).toLowerCase()) {
    throw new Error(`Update archive SHA-256 mismatch: expected ${expected}, got ${actual}. Installation was not changed.`);
  }
  return actual;
}

export function detectInstallType(root) {
  return fs.existsSync(path.join(root, '.git')) ? 'git' : 'archive';
}

function runCommand(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true, ...options });
  if (result.error) throw new Error(result.error.message);
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || `${command} exited ${result.status}`).trim());
  return result.stdout.trim();
}

function archivePathFromManifest(manifest, manifestUrl) {
  const url = new URL(manifest.tarball, manifestUrl);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) {
    throw new Error(`Refusing insecure update archive URL: ${url.href}`);
  }
  return url;
}

async function downloadArchive(manifest, source, fetchImpl) {
  const url = archivePathFromManifest(manifest, source.manifestUrl);
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`Could not download update archive from ${url.href}: HTTP ${response.status}.`);
  const bytes = Buffer.from(await response.arrayBuffer());
  verifySha256(bytes, manifest.sha256);
  return bytes;
}

function ensureCleanGitRoot(root, commandRunner) {
  const gitRoot = commandRunner('git', ['rev-parse', '--show-toplevel'], { cwd: root });
  if (path.resolve(gitRoot) !== path.resolve(root)) throw new Error('Git update refused: detected repository root does not match the UAO installation.');
  const dirty = commandRunner('git', ['status', '--porcelain'], { cwd: root });
  if (dirty) throw new Error('Git update refused because the working tree has local changes. Commit or stash them, then retry.');
}

function installGit(root, commandRunner) {
  ensureCleanGitRoot(root, commandRunner);
  commandRunner('git', ['pull', '--ff-only'], { cwd: root });
}

function runTar(args) {
  const command = process.platform === 'win32' ? 'tar.exe' : 'tar';
  const result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true });
  if (result.error) throw new Error(`Unable to run tar to unpack the update: ${result.error.message}`);
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || `tar exited ${result.status}`).trim());
  return result.stdout.trim();
}

function validateTarMembers(archiveFile, listMembers = (file) => runTar(['-tzf', file])) {
  const members = listMembers(archiveFile).split(/\r?\n/).filter(Boolean);
  if (!members.length) throw new Error('Update archive is empty.');
  for (const member of members) {
    const normalized = member.replaceAll('\\', '/');
    if (normalized.startsWith('/') || /^[a-z]:/i.test(normalized) || normalized.split('/').includes('..')) {
      throw new Error(`Unsafe path in update archive: ${member}`);
    }
  }
  if (members.some((member) => !member.startsWith('package/'))) throw new Error('Update archive does not have the expected package/ root.');
}

export function installArchive(root, manifest, bytes, { unpack = runTar, listMembers } = {}) {
  verifySha256(bytes, manifest.sha256);
  const parent = path.dirname(root);
  const work = fs.mkdtempSync(path.join(parent, '.uao-update-'));
  const archiveFile = path.join(work, 'update.tgz');
  const unpackDir = path.join(work, 'unpacked');
  const staged = path.join(unpackDir, 'package');
  const backup = `${root}.uao-backup-${process.pid}`;
  let movedOld = false;
  let cwdRelative = null;
  try {
    fs.writeFileSync(archiveFile, bytes, { flag: 'wx' });
    validateTarMembers(archiveFile, listMembers);
    fs.mkdirSync(unpackDir);
    unpack(['-xzf', archiveFile, '-C', unpackDir]);
    const pkg = JSON.parse(fs.readFileSync(path.join(staged, 'package.json'), 'utf8'));
    if (pkg.name !== manifest.name || pkg.version !== manifest.version) throw new Error('Unpacked package name or version does not match the update manifest.');

    const relative = path.relative(root, process.cwd());
    if (relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) cwdRelative = relative;
    if (cwdRelative !== null) process.chdir(parent);
    if (fs.existsSync(backup)) fs.rmSync(backup, { recursive: true, force: true });
    fs.renameSync(root, backup);
    movedOld = true;
    try {
      fs.renameSync(staged, root);
    } catch (error) {
      fs.renameSync(backup, root);
      movedOld = false;
      throw error;
    }
    try { fs.rmSync(backup, { recursive: true, force: true }); } catch { /* new installation is already active */ }
    movedOld = false;
    if (cwdRelative !== null) process.chdir(cwdRelative ? path.join(root, cwdRelative) : root);
  } catch (error) {
    if (movedOld && !fs.existsSync(root) && fs.existsSync(backup)) fs.renameSync(backup, root);
    if (cwdRelative !== null && fs.existsSync(root)) {
      try { process.chdir(cwdRelative ? path.join(root, cwdRelative) : root); } catch { /* preserve original update error */ }
    }
    throw error;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

export async function performUpdate({
  root,
  manifest,
  source,
  fetchImpl = globalThis.fetch,
  commandRunner = runCommand,
  archiveInstaller = installArchive,
  archiveBytes,
} = {}) {
  const bytes = archiveBytes ? Buffer.from(archiveBytes) : await downloadArchive(manifest, source, fetchImpl);
  verifySha256(bytes, manifest.sha256);
  const installType = detectInstallType(root);
  if (installType === 'git') installGit(root, commandRunner);
  else archiveInstaller(root, manifest, bytes);
  return { installType, version: manifest.version };
}

export function resolveInstallRoot(moduleUrl = import.meta.url) {
  return path.resolve(path.dirname(fileURLToPath(moduleUrl)), '..', '..');
}

export async function runUpdateCommand(flags, { io, localVersion, root, dependencies = {}, lang = 'en' }) {
  const channel = flags.channel || 'alpha';
  if (!['alpha', 'stable'].includes(channel)) {
    const error = t(lang, `Invalid update channel "${channel}"; choose alpha or stable.`, `更新通道 "${channel}" 无效；请选择 alpha 或 stable。`);
    io.stderr(error);
    return { code: 1, error };
  }
  try {
    const result = await checkForUpdate({ localVersion, channel, ...dependencies });
    const lines = [
      t(lang, `Local version: ${result.localVersion}`, `本地版本：${result.localVersion}`),
      t(lang, `Remote ${channel} version: ${result.remoteVersion}`, `远端 ${channel} 版本：${result.remoteVersion}`),
      t(lang, `Update available: ${result.available ? 'yes' : 'no'}`, `可更新：${result.available ? '是' : '否'}`),
      t(lang, `Update notes: ${result.notes || '(none)'}`, `更新说明：${result.notes || '（无）'}`),
      t(lang, `Source: ${result.source.name}`, `更新源：${result.source.name}`),
    ];
    if (flags.check) {
      const output = lines.join('\n');
      io.stdout(output);
      return { code: 0, output, result };
    }
    if (!result.available) {
      const output = `${lines.join('\n')}\n${t(lang, 'Already up to date.', '当前已是最新版本。')}`;
      io.stdout(output);
      return { code: 0, output, result };
    }
    const sources = dependencies.sources || getUpdateSources();
    const firstIndex = Math.max(0, sources.findIndex((source) => source.manifestUrl === result.source.manifestUrl));
    const failures = [];
    let artifact = null;
    for (const source of sources.slice(firstIndex)) {
      try {
        const manifest = source.manifestUrl === result.source.manifestUrl
          ? result.manifest
          : await fetchSourceManifest(source, { channel, fetchImpl: dependencies.fetchImpl || globalThis.fetch });
        if (compareSemver(manifest.version, localVersion) <= 0) throw new Error(`source has no newer ${channel} release`);
        const bytes = await downloadArchive(manifest, source, dependencies.fetchImpl || globalThis.fetch);
        artifact = { manifest, source, bytes };
        break;
      } catch (error) {
        failures.push(`${source.name}: ${String(error?.message || error)}`);
      }
    }
    if (!artifact) throw new Error(`All update sources failed in order: ${failures.join(' | ')}`);
    const updated = await performUpdate({
      root,
      manifest: artifact.manifest,
      source: artifact.source,
      ...dependencies,
      archiveBytes: artifact.bytes,
    });
    const output = t(
      lang,
      `Updated ${localVersion} -> ${updated.version} (${updated.installType}, source=${artifact.source.name}).`,
      `已更新 ${localVersion} -> ${updated.version}（${updated.installType}，更新源=${artifact.source.name}）。`,
    );
    io.stdout(output);
    return { code: 0, output, result, updated };
  } catch (error) {
    const errorText = t(
      lang,
      `${flags.check ? 'Update check failed' : 'Update failed'}: ${String(error?.message || error)}`,
      `${flags.check ? '更新检查失败' : '更新失败'}：${String(error?.message || error)}`,
    );
    io.stderr(errorText);
    return { code: 1, error: errorText };
  }
}
