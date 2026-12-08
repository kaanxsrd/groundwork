# groundwork docs site

The documentation site for groundwork, at [groundwork.vante.app](https://groundwork.vante.app), built with
[Fumadocs](https://fumadocs.dev) on Next.js. Vercel deploys it from `main` (project `groundwork-docs`,
root directory `website`), and skips the build when nothing under `website/` or `docs/`, the README,
the changelog or `package.json` changed.

The pages aren't kept here. `scripts/sync-docs.mjs` makes them from the repository's
[`docs/`](../docs), the README's quickstart, the changelog and the generated API reference,
into `content/docs` (ignored by git), each time `dev` or `build` runs. To change a page, change
its Markdown in `docs/`; GitHub and the site then show the same text.

```sh
cd website
bun install
bun run dev    # http://localhost:3000
bun run build  # a production build, as a host would make it
```

- The home page is `app/(home)/page.tsx`, with its parts in `components/home`.
- A new guide in `docs/` needs a line in `docs/README.md` (its description) and in `SECTIONS`
  in `scripts/sync-docs.mjs` (its place in the sidebar and its icon, a
  [Lucide](https://lucide.dev/icons) name).
- `SITE_URL` sets the site's address for social-card links, such as `https://groundwork.example`.
