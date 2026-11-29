/**
 * Update manifest sources, in strict fallback order. Override URLs with
 * UAO_UPDATE_MIRROR_URL / UAO_UPDATE_RELEASE_URL when deploying a mirror.
 */
/**
 * TRUST ROOT. Update manifests are accepted only if their Ed25519 signature verifies against one of
 * these hard-coded public keys (keyId -> base64 SPKI DER). TLS / the mirror host are NOT trusted.
 * Rotation: add the new key here and ship it in a release signed by the old key; remove the old key
 * in a later release (removal also revokes it). Never add the private key to the repository.
 *
 * Generated with: crypto.generateKeyPairSync('ed25519'); private key exported as PKCS#8 PEM to a file
 * outside the repo (build side only, referenced via UAO_UPDATE_SIGNING_KEY), public key as SPKI DER base64.
 */
export const TRUSTED_UPDATE_KEYS = Object.freeze({
  'uao-update-2026-1': 'MCowBQYDK2VwAyEAuNrzsmRtdgHrX16IJZTG49FnHu+SbSXZX8g3k6yFeRk=',
});

const REPOSITORY = 'chthollynotaserious-afk/Universal-Agent-Optimizer';
const BRANCH = 'uao/empirical-bench';

export function getUpdateSources(env = process.env) {
  return [
    {
      name: 'static mirror',
      manifestUrl: env.UAO_UPDATE_MIRROR_URL
        || `https://raw.githubusercontent.com/${REPOSITORY}/${BRANCH}/mirror/update.json`,
    },
    {
      name: 'GitHub Release',
      manifestUrl: env.UAO_UPDATE_RELEASE_URL
        || `https://github.com/${REPOSITORY}/releases/latest/download/update.json`,
    },
  ];
}
