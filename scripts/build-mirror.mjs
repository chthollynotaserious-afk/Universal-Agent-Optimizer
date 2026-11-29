#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// UAO_MIRROR_DIR redirects the output (used to dry-build into a temp dir); default is <repo>/mirror.
const MIRROR = process.env.UAO_MIRROR_DIR ? path.resolve(process.env.UAO_MIRROR_DIR) : path.join(ROOT, 'mirror');
const { signManifest, trustedKeyIdFor, verifyManifestSignature } = await import(pathToFileURL(path.join(ROOT, 'src', 'cli', 'update.js')).href);

// Fail closed BEFORE packing anything: this script never emits an unsigned manifest.
function loadSigningKey() {
  const keyFile = process.env.UAO_UPDATE_SIGNING_KEY;
  if (!keyFile) {
    console.error('REFUSING TO BUILD: UAO_UPDATE_SIGNING_KEY is not set. Unsigned manifests are never produced (point it at the Ed25519 PKCS#8 PEM kept OUTSIDE the repo).');
    process.exit(2);
  }
  const resolved = path.resolve(keyFile);
  const rel = path.relative(ROOT, resolved);
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
    console.error(`REFUSING TO BUILD: signing key ${resolved} is inside the repository. Keep the private key outside the repo.`);
    process.exit(2);
  }
  let pem;
  try { pem = fs.readFileSync(resolved, 'utf8'); } catch (error) {
    console.error(`REFUSING TO BUILD: cannot read signing key (${error.code || error.name}).`);
    process.exit(2);
  }
  let keyId = null;
  try { keyId = trustedKeyIdFor(pem); } catch { /* handled below */ }
  if (!keyId) {
    console.error('REFUSING TO BUILD: the signing key is not valid Ed25519 PEM, or its public key is not in TRUSTED_UPDATE_KEYS (src/cli/update-sources.js).');
    process.exit(2);
  }
  return { pem, keyId };
}
const SIGNING = loadSigningKey();

function runNpm(args, cwd, env) {
  let command = 'npm';
  let commandArgs = args;
  if (process.platform === 'win32') {
    const candidates = [
      process.env.npm_execpath,
      path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    ].filter(Boolean);
    let npmCli = candidates.find((candidate) => fs.existsSync(candidate));
    if (!npmCli) {
      const where = spawnSync('where.exe', ['npm.cmd'], { encoding: 'utf8', windowsHide: true });
      if (where.status === 0) {
        for (const shim of where.stdout.split(/\r?\n/).filter(Boolean)) {
          const candidate = path.join(path.dirname(shim), 'node_modules', 'npm', 'bin', 'npm-cli.js');
          if (fs.existsSync(candidate)) { npmCli = candidate; break; }
        }
      }
    }
    if (!npmCli) throw new Error('Unable to locate npm-cli.js; install npm to build the mirror.');
    command = process.execPath;
    commandArgs = [npmCli, ...args];
  }
  const result = spawnSync(command, commandArgs, {
    cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.error) throw new Error(`Unable to run npm pack: ${result.error.message}`);
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || `npm pack exited ${result.status}`).trim());
  return result.stdout;
}

function fileSha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function releasedAtFor(packageFile) {
  if (process.env.UAO_RELEASED_AT) {
    const date = new Date(process.env.UAO_RELEASED_AT);
    if (!Number.isFinite(date.getTime())) throw new Error('UAO_RELEASED_AT must be a valid ISO date.');
    return date.toISOString();
  }
  if (process.env.SOURCE_DATE_EPOCH) {
    const epoch = Number(process.env.SOURCE_DATE_EPOCH);
    if (!Number.isFinite(epoch) || epoch < 0) throw new Error('SOURCE_DATE_EPOCH must be a non-negative Unix timestamp.');
    return new Date(epoch * 1000).toISOString();
  }
  // File metadata remains stable across repeated builds in the same checkout.
  return fs.statSync(packageFile).mtime.toISOString();
}

function replaceDirectory(staged, target) {
  const parent = path.dirname(target);
  const backup = path.join(parent, `.mirror-backup-${process.pid}-${Date.now()}`);
  let backedUp = false;
  try {
    if (fs.existsSync(target)) {
      fs.renameSync(target, backup);
      backedUp = true;
    }
    fs.renameSync(staged, target);
    if (backedUp) fs.rmSync(backup, { recursive: true, force: true });
  } catch (error) {
    if (!fs.existsSync(target) && backedUp && fs.existsSync(backup)) fs.renameSync(backup, target);
    throw error;
  }
}

function sameDirectoryContents(left, right) {
  const namesA = fs.readdirSync(left).sort();
  const namesB = fs.readdirSync(right).sort();
  if (namesA.join('\0') !== namesB.join('\0')) return false;
  return namesA.every((name) => fs.readFileSync(path.join(left, name)).equals(fs.readFileSync(path.join(right, name))));
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'uao-mirror-build-'));
const staged = path.join(temp, 'mirror');
const packed = path.join(temp, 'packed');
try {
  fs.mkdirSync(staged);
  fs.mkdirSync(packed);
  const packageFile = path.join(ROOT, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(packageFile, 'utf8'));
  if (pkg.name !== 'universal-agent-optimizer' || !pkg.version) throw new Error('package.json is missing the expected name or version.');
  const packOutput = runNpm(['pack', '--json', '--ignore-scripts', '--pack-destination', packed], ROOT, {
    ...process.env,
    npm_config_update_notifier: 'false',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
  });
  const packedInfo = JSON.parse(packOutput)[0];
  const archiveSource = path.join(packed, packedInfo.filename);
  const archiveName = `uao-${pkg.version}.tgz`;
  const archiveTarget = path.join(staged, archiveName);
  fs.copyFileSync(archiveSource, archiveTarget);
  const channel = String(pkg.version).includes('-alpha.') ? 'alpha' : 'stable';
  const manifest = {
    name: pkg.name,
    channel,
    version: pkg.version,
    releasedAt: releasedAtFor(packageFile),
    tarball: archiveName,
    sha256: fileSha256(archiveTarget),
    size: fs.statSync(archiveTarget).size,
    minVersion: pkg.version,
    notes: process.env.UAO_RELEASE_NOTES || `Mirror package for ${pkg.version}.`,
  };
  const signed = signManifest(manifest, SIGNING.pem, SIGNING.keyId);
  verifyManifestSignature(signed); // self-check against the hard-coded trust root before writing anything
  fs.writeFileSync(path.join(staged, 'update.json'), `${JSON.stringify(signed, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(staged, 'SHA256SUMS'), `${manifest.sha256}  ${archiveName}\n`, 'utf8');

  if (fs.existsSync(MIRROR) && sameDirectoryContents(staged, MIRROR)) {
    console.log(`Mirror is up to date: ${MIRROR}`);
  } else {
    replaceDirectory(staged, MIRROR);
    console.log(`Built mirror: ${MIRROR}`);
  }
  console.log(`${archiveName} sha256=${manifest.sha256}`);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
