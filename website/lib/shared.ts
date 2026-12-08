import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createGetUrl } from "fumadocs-core/source";

export const appName = "groundwork";
export const packageName = "@vantedev/groundwork";
export const tagline = "The plumbing every Postgres app rebuilds, in your own Drizzle schema.";
export const docsRoute = "/docs";
export const docsImageRoute = "/og/docs";

export const gitConfig = {
  user: "kaanxsrd",
  repo: "groundwork",
  branch: "main",
};
export const githubUrl = `https://github.com/${gitConfig.user}/${gitConfig.repo}`;
export const npmUrl = `https://www.npmjs.com/package/${packageName}`;

/** The version in the repository's package.json, read when the site is built. */
export const version: string = JSON.parse(
  readFileSync(join(process.cwd(), "..", "package.json"), "utf8"),
).version;

const getImageUrl = createGetUrl(docsImageRoute);

export function getPageImageUrl(page: { slugs: string[]; locale?: string }) {
  const segments = [...page.slugs, "image.png"];

  return { segments, url: getImageUrl(segments, page.locale) };
}
