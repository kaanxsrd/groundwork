// Turns the repository's Markdown (docs/*.md, the README, the changelog and the generated API
// reference) into this site's pages, in content/docs, and the package's version into
// content/version.json. docs/ stays the only source: everything written here is ignored by git,
// and `dev`, `typecheck` and `build` run this first.
//
//   node scripts/sync-docs.mjs
//
// Each page gets its title from its first heading and its description from docs/README.md.
// Links between files become links between pages, and links to the rest of the repository
// become GitHub links. Code blocks are adapted to Fumadocs: `filename=` becomes `title=`, and a
// block of `npm install` commands becomes a tab per package manager.

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SITE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = resolve(SITE, "..");
const OUT = join(SITE, "content", "docs");
const GITHUB = "https://github.com/kaanxsrd/groundwork";
const BRANCH = "main";
const API = "docs/api/@vantedev/groundwork";
// Guides and the API reference are root folders: the sidebar shows one at a time, with a switcher.
// A folder in parentheses adds nothing to the URL.
const GUIDES = "(guides)";

/** The sidebar, in order. Each guide is docs/<name>.md, with its Lucide icon. */
const SECTIONS = [
  [
    "Get started",
    { quickstart: "Rocket", "core-concepts": "Layers", schema: "Table2", cli: "SquareTerminal" },
  ],
  [
    "Modules",
    {
      "rate-limiting": "Gauge",
      audit: "ScrollText",
      "api-keys": "KeyRound",
      jobs: "Workflow",
      idempotency: "Repeat2",
      counters: "ChartColumn",
      settings: "SlidersHorizontal",
      bursts: "Zap",
      locks: "LockKeyhole",
      tokens: "TicketCheck",
      webhooks: "Webhook",
    },
  ],
  ["Run it", { next: "Triangle", http: "Globe", backend: "Bot" }],
  ["Guides", { testing: "FlaskConical", tracing: "Activity", migrating: "ArrowRightLeft" }],
  ["Project", { changelog: "RotateCcwClock", releasing: "PackageCheck" }],
];
/** Entry points with an API page, in the order the reference lists them. */
const MODULES = [
  "schema",
  "rate-limit",
  "audit",
  "api-keys",
  "jobs",
  "idempotency",
  "counters",
  "settings",
  "bursts",
  "locks",
  "tokens",
  "webhooks",
  "next",
  "http",
  "testing",
];

const read = (path) => readFileSync(join(REPO, path), "utf8").replaceAll("\r\n", "\n");
const sentence = (text) => text[0].toUpperCase() + text.slice(1);

/** One line per guide, from docs/README.md: `- [Title](file.md): what it covers.` */
const ABOUT = new Map(
  read("docs/README.md")
    .split("\n")
    .flatMap((line) => {
      const match = /^- \[([^\]]+)\]\(([^)]+)\): (.+)$/.exec(line);
      return match
        ? [[posix.join("docs", match[2]), { title: match[1], text: sentence(match[3]) }]]
        : [];
    }),
);

function plan() {
  const pages = [];
  for (const [, guides] of SECTIONS) {
    for (const [name, icon] of Object.entries(guides)) {
      if (name === "quickstart") {
        pages.push({
          source: "README.md",
          section: "Quickstart",
          out: `${GUIDES}/quickstart.md`,
          url: "/docs/quickstart",
          title: "Quickstart",
          icon,
          description:
            "From an empty Next.js app to a protected, audited, retry-safe route that enqueues a job.",
        });
      } else if (name === "changelog") {
        pages.push({
          source: "CHANGELOG.md",
          out: `${GUIDES}/changelog.md`,
          url: "/docs/changelog",
          title: "Changelog",
          icon,
          description: "Every release, newest first. groundwork follows semver since 1.0.",
        });
      } else {
        const source = `docs/${name}.md`;
        pages.push({
          source,
          out: `${GUIDES}/${name}.md`,
          url: `/docs/${name}`,
          icon,
          description: plain(ABOUT.get(source)?.text),
        });
      }
    }
  }
  pages.push(
    {
      source: "docs/api/README.md",
      out: "api/index.md",
      url: "/docs/api",
      title: "API reference",
      description:
        "Every export of every entry point, with its options and types, generated from the source.",
    },
    {
      source: "docs/api/@vantedev/groundwork.md",
      out: "api/groundwork.md",
      url: "/docs/api/groundwork",
      title: "@vantedev/groundwork",
      description: "createGroundwork, errors, durations, loggers and the other root exports.",
    },
  );
  for (const name of MODULES) {
    pages.push({
      source: name === "jobs" ? `${API}/jobs/README.md` : `${API}/${name}.md`,
      out: `api/${name}.md`,
      url: `/docs/api/${name}`,
      title: `/${name}`,
      description: `Every export of @vantedev/groundwork/${name}, with its options and types.`,
    });
  }
  pages.push({
    source: `${API}/jobs/namespaces/StandardSchemaV1.md`,
    out: "api/standard-schema.md",
    url: "/docs/api/standard-schema",
    title: "StandardSchemaV1",
    description: "The Standard Schema types that job and settings schemas are checked against.",
  });
  return pages;
}

/** Markdown inline formatting removed, for a description shown as plain text. */
function plain(text) {
  return text?.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replaceAll("`", "");
}

const PAGES = plan();
const URLS = new Map(PAGES.filter((page) => !page.section).map((page) => [page.source, page.url]));
// The docs index is the site's own, and the README is the home page.
URLS.set("docs/README.md", "/docs");
URLS.set("README.md", "/");

/** A link in `from` (a repository path) to `target`, as the site needs it. */
function rewriteLink(from, target) {
  if (/^(?:[a-z][a-z+.-]*:|#|\/)/i.test(target)) return target;
  const [path, hash] = target.split("#", 2);
  const anchor = hash === undefined ? "" : `#${hash}`;
  const resolved = posix.normalize(posix.join(posix.dirname(from), path));
  if (from === "README.md" && (path === "" || resolved === "README.md")) {
    // README sections outside the quickstart live on GitHub.
    return anchor === "" ? "/" : `${GITHUB}${anchor}`;
  }
  const url = URLS.get(resolved);
  if (url) return `${url}${anchor}`;
  const absolute = join(REPO, resolved);
  if (!existsSync(absolute)) throw new Error(`${from} links to ${target}, which doesn't exist.`);
  const kind = statSync(absolute).isDirectory() ? "tree" : "blob";
  return `${GITHUB}/${kind}/${BRANCH}/${resolved}${anchor}`;
}

/** Runs `edit` on each line outside fenced code, and `fence` on each opening fence. */
function transform(markdown, { edit, fence }) {
  let open = null;
  return markdown
    .split("\n")
    .map((line) => {
      const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
      if (marker) {
        if (open === null) {
          open = marker[1];
          return fence(line);
        }
        if (
          marker[1][0] === open[0] &&
          marker[1].length >= open.length &&
          marker[2].trim() === ""
        ) {
          open = null;
        }
        return line;
      }
      return open === null ? edit(line) : line;
    })
    .join("\n");
}

/** A block of `npm install` lines becomes ```npm blocks: Fumadocs shows a tab per package manager. */
function packageManagerTabs(markdown) {
  return markdown.replace(
    /```(?:sh|bash|shell)\n((?:npm (?:install|i) [^\n]+\n)+)```/g,
    (_, commands) =>
      commands
        .trim()
        .split("\n")
        .map((command) => `\`\`\`npm\n${command}\n\`\`\``)
        .join("\n\n"),
  );
}

function section(markdown, heading) {
  const lines = markdown.split("\n");
  const start = lines.indexOf(`## ${heading}`);
  if (start === -1) throw new Error(`README.md has no "## ${heading}" section.`);
  const end = lines.findIndex((line, index) => index > start && line.startsWith("## "));
  return lines.slice(start + 1, end === -1 ? undefined : end).join("\n");
}

function frontmatter(fields) {
  const lines = Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`);
  return `---\n${lines.join("\n")}\n---\n\n`;
}

/** Repository Markdown as the site needs it: links, code block titles and install tabs. */
function adapt(markdown, from) {
  const linked = transform(markdown, {
    edit: (line) =>
      line.replace(
        /(!?\[(?:[^\]]|\][^(])*\]\()([^)\s]+)(\))/g,
        (_, open, target, close) => `${open}${rewriteLink(from, target)}${close}`,
      ),
    fence: (line) => line.replace(/\bfilename="([^"]+)"/, 'title="$1"'),
  });
  return packageManagerTabs(linked);
}

function render(page) {
  let body = read(page.source);
  let title = page.title;
  if (page.section) {
    body = section(body, page.section);
  } else {
    const heading = /^# (.+)\n+/.exec(body);
    if (heading) {
      title ??= heading[1];
      body = body.slice(heading[0].length);
    }
  }
  if (page.source === "CHANGELOG.md") body = body.replace(/^## (\d)/gm, "## v$1");
  return `${frontmatter({
    title,
    description: page.description,
    icon: page.icon,
    source: `${GITHUB}/blob/${BRANCH}/${page.source}`,
  })}${adapt(body, page.source).trim()}\n`;
}

/** MDX reads `{`, `}` and `<` as code; outside code spans they're escaped. */
function mdxText(markdown) {
  return markdown
    .split(/(`[^`]*`)/)
    .map((part, index) => (index % 2 === 1 ? part : part.replace(/[{}<]/g, (c) => `\\${c}`)))
    .join("");
}

/** The docs home: the README's "Why", then a card for every guide. */
function index() {
  const readme = read("README.md");
  const tagline = /^\*\*(.+)\*\*$/m.exec(readme)?.[1];
  const why = adapt(section(readme, "Why"), "README.md").trim();
  const icons = SECTIONS.flatMap(([, guides]) => Object.values(guides));
  const cards = SECTIONS.map(([heading, guides]) => {
    const items = Object.keys(guides).map((name) => {
      const page = PAGES.find((p) => p.url === `/docs/${name}`);
      const about = ABOUT.get(page.source);
      const title = page.title ?? about?.title ?? name;
      return `  <Card icon={<${guides[name]} />} title=${JSON.stringify(title)} href=${JSON.stringify(page.url)}>\n    ${mdxText(page.description ?? "")}\n  </Card>`;
    });
    return `## ${heading}\n\n<Cards>\n${items.join("\n")}\n</Cards>`;
  });
  cards.push(
    `## Reference\n\n<Cards>\n  <Card icon={<Braces />} title="API reference" href="/docs/api">\n    Every export of every entry point, with its options and types, generated from the source.\n  </Card>\n  <Card icon={<LayoutTemplate />} title="Example app" href="${GITHUB}/tree/${BRANCH}/examples/next-app">\n    A Next.js 16 app that uses every module, tested end to end in CI.\n  </Card>\n</Cards>`,
  );
  return `${frontmatter({
    title: "Introduction",
    description: tagline?.replaceAll("**", ""),
    icon: "BookOpen",
    source: `${GITHUB}/blob/${BRANCH}/README.md`,
  })}import { ${[...new Set([...icons, "Braces", "LayoutTemplate"])].sort().join(", ")} } from "lucide-react";

${mdxText(why)}

${cards.join("\n\n")}
`;
}

function meta() {
  const pages = SECTIONS.flatMap(([heading, guides], index) => [
    `---${heading}---`,
    ...(index === 0 ? ["index"] : []),
    ...Object.keys(guides),
  ]);
  return {
    title: "Guides",
    description: "Concepts, modules and how-tos",
    icon: "BookOpen",
    root: true,
    pages,
  };
}

const apiMeta = {
  title: "API reference",
  description: "Every export, generated from the source",
  icon: "Braces",
  root: true,
  pages: ["index", "groundwork", ...MODULES, "standard-schema"],
};

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
rmSync(OUT, { recursive: true, force: true });
mkdirSync(join(OUT, "api"), { recursive: true });
mkdirSync(join(OUT, GUIDES), { recursive: true });
for (const page of PAGES) writeFileSync(join(OUT, page.out), render(page));
writeFileSync(join(OUT, GUIDES, "index.mdx"), index());
writeFileSync(join(OUT, GUIDES, "meta.json"), json(meta()));
writeFileSync(join(OUT, "meta.json"), json({ pages: [GUIDES, "api"] }));
writeFileSync(join(OUT, "api", "meta.json"), json(apiMeta));
// The package's version, for the home page. Imported, so it's part of the build: the deployed
// site has no repository to read it from.
writeFileSync(
  join(SITE, "content", "version.json"),
  json({ version: JSON.parse(read("package.json")).version }),
);
console.log(`Synced ${PAGES.length + 1} pages into ${relative(SITE, OUT).replaceAll("\\", "/")}.`);
