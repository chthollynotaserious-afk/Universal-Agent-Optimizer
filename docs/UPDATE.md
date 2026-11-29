[English](UPDATE.md) | [简体中文](UPDATE.zh-CN.md)

# UAO Update Channel

`uao update --check` reads the configured manifest and reports the local version, remote version,
availability, and release notes. `uao update` installs an available release; `--channel alpha|stable`
selects a channel (default: `alpha`). `--auto` is an explicit unattended invocation for scripts. No
startup check, timer, service, or background updater is installed.

## Sources and release layout

Sources are tried sequentially in the order declared in `src/cli/update-sources.js`: the static
GitHub raw mirror first, then the latest GitHub Release. A failed manifest or archive fetch falls
through to the next source. Override the URLs with `UAO_UPDATE_MIRROR_URL` and
`UAO_UPDATE_RELEASE_URL`. `UAO_UPDATE_OFFLINE=1` disables network access for local verification.

Run `UAO_UPDATE_SIGNING_KEY=<path-to-private-key.pem> node scripts/build-mirror.mjs` from a checkout to create the
**signed** `mirror/update.json`, `mirror/uao-<version>.tgz`, and `mirror/SHA256SUMS`. Without
`UAO_UPDATE_SIGNING_KEY` the script refuses to run (exit 2) and writes nothing: an unsigned manifest is never produced. It packages the current source tree locally;
publishing or hosting the resulting directory is a separate release step. Set `UAO_RELEASED_AT` or
`SOURCE_DATE_EPOCH` when a release timestamp must be fixed independently of the package file time.

## Manifest contract

`update.json` is UTF-8 JSON with these required fields:

| Field | Meaning |
|---|---|
| `name` | Must be `universal-agent-optimizer`. |
| `channel` | `alpha` or `stable`; must match the requested channel. |
| `version` | Semantic version of the package in the tarball. |
| `releasedAt` | ISO-compatible release timestamp. |
| `tarball` | HTTPS URL or path relative to the manifest. |
| `sha256` | SHA-256 hex digest of the exact tarball bytes. |
| `size` | Exact tarball size in bytes (positive integer, at most 200 MiB). |
| `minVersion` | Minimum installed version supported for a direct update. |
| `notes` | User-facing release notes, as a string or string array. |
| `keyId` | Id of the signing key; must be present in the CLI's trusted-key table. |
| `sig` | Base64 Ed25519 signature (see below). |

The archive digest is checked before any installation change. Git clones must have a clean work tree
and update only through `git pull --ff-only`. Archive installations unpack into a sibling staging
directory, validate the package identity/version, then swap directories with rollback if the swap
fails. A failed checksum never installs or replaces files.

## Trust root: signatures, not TLS

The trust root is an **Ed25519 signature**, not HTTPS and not the mirror host. A manifest and its
hashes come from the same place, so a hash alone proves nothing if that place is compromised. The CLI
therefore only trusts a manifest signed by a public key hard-coded in `src/cli/update-sources.js`
(`TRUSTED_UPDATE_KEYS`, keyed by `keyId`, currently `uao-update-2026-1`).

- **What is signed:** the canonical JSON of the manifest without `sig` (keys sorted recursively, no
  whitespace, UTF-8). `keyId` is inside the signed bytes.
- **Verification order (fail-closed):** download manifest -> verify `sig` -> only then read `tarball`,
  `sha256`, `size` -> download archive -> check size and SHA-256 -> unpack/install. Any failure exits
  non-zero before anything is written to the installation directory.
- **Unsigned manifests are always rejected**, including a manifest with a valid sha256 and no `sig`, an
  empty `sig`, or an unknown/revoked `keyId`. There is no flag to bypass this.
- **Downgrade protection:** a manifest whose `version` is older than the installed version is
  rejected ("Refusing downgrade") and the next source is tried. Pass `--allow-downgrade` to permit it
  deliberately. This also stops replay of an older, genuinely signed manifest.
- **Private key:** build side only. `UAO_UPDATE_SIGNING_KEY` points to a PKCS#8 PEM file **outside the
  repository** (the build script refuses a key path inside the repo, and refuses a key whose public key
  is not in the trusted table). Never commit it; never put it in CI logs.

### Key generation and rotation

```
node -e "const c=require('crypto'),fs=require('fs');const k=c.generateKeyPairSync('ed25519');
fs.writeFileSync(process.argv[1],k.privateKey.export({type:'pkcs8',format:'pem'}),{flag:'wx',mode:0o600});
console.log(k.publicKey.export({type:'spki',format:'der'}).toString('base64'))" <path-outside-repo>.pem
```

The printed base64 SPKI is the value for `TRUSTED_UPDATE_KEYS['<new keyId>']`.

1. Generate a new key pair and add it to `TRUSTED_UPDATE_KEYS` under a new `keyId` (for example `uao-update-2027-1`).
2. Release a version that contains the new table, **signed with the old key** so existing installs accept it.
3. Switch the build to the new private key (`UAO_UPDATE_SIGNING_KEY`).
4. After installs have moved on, remove the old `keyId` in a later release. Removing a key from the table is also how it is revoked.

### Known limits

- A Git-clone install verifies the signed archive hash and size, but `git pull --ff-only` fetches from the
  git remote, which the signature does not bind to. Treat clones as trusting the repository.
- Signatures have no expiry, so an attacker can freeze users on an old (but not older-than-installed) release.