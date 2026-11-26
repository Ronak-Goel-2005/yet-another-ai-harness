import manifest from "../../package.json";

export const revision = manifest.version;
const repository = process.env.YAH_RELEASE_REPOSITORY;
export const sourceURL = repository ? "https://github.com/" + repository : undefined;
export const releasesURL = sourceURL ? sourceURL + "/releases" : undefined;
export const archiveURL = releasesURL
  ? releasesURL + "/download/v" + revision + "/yet-another-harness-" + revision + ".tgz"
  : undefined;
export const installCommand = archiveURL
  ? 'npm install --global "' + archiveURL + '"\nyah demo'
  : "pnpm install --frozen-lockfile\npnpm build\nnode dist/cli.js demo";

export function sitePath(path: string) {
  return import.meta.env.BASE_URL.replace(/\/$/, "") + "/" + path.replace(/^\//, "");
}
