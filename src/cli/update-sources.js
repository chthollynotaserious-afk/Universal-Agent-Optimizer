/**
 * Update manifest sources, in strict fallback order. Override URLs with
 * UAO_UPDATE_MIRROR_URL / UAO_UPDATE_RELEASE_URL when deploying a mirror.
 */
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
