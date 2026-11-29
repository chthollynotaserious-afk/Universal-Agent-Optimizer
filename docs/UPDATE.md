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

Run `node scripts/build-mirror.mjs` from a checkout to create `mirror/update.json`,
`mirror/uao-<version>.tgz`, and `mirror/SHA256SUMS`. It packages the current source tree locally;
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
| `minVersion` | Minimum installed version supported for a direct update. |
| `notes` | User-facing release notes, as a string or string array. |

The archive digest is checked before any installation change. Git clones must have a clean work tree
and update only through `git pull --ff-only`. Archive installations unpack into a sibling staging
directory, validate the package identity/version, then swap directories with rollback if the swap
fails. A failed checksum never installs or replaces files.
