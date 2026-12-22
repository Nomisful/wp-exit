# wp-exit

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Buy Me a Coffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-nomisful-FFDD00?logo=buymeacoffee&logoColor=black)](https://buymeacoffee.com/nomisful)

Move a WordPress site to a fast static site that **looks and works exactly like the
original**, keeps **every URL and SEO signal**, runs on **Cloudflare Pages or any
Apache/PHP shared host**, and is maintained by asking Claude Code instead of logging
in to wp-admin.

**Proven in production.** On its first real run, wp-exit moved a business site
(premium theme, Elementor, forms, a domain checker, six consent-gated trackers) to
static hosting, first on a staging subdomain and then on the live domain. Visitors
could not tell it had moved. All 312 protected URLs passed on the live domain, and
the final push deleted nothing. Read the [case study](docs/case-study.md).

![wp-exit pipeline](docs/img/pipeline.svg)

## What it does

- **Keeps every URL Google knows.** Pages, posts, attachments, archives, pagination,
  `?p=` links and old Redirection rules each become a 200, exactly one 301, or an intentional 410.
- **Keeps the look.** Fidelity mode keeps each page's rendered theme, Elementor layout
  and animations, so the move is not a redesign.
- **Keeps the features.** Forms (with spam honeypot), search, a domain checker,
  contact buttons, and trackers held until cookie consent.
- **Classifies every plugin.** Each plugin is dropped, rebuilt, kept as an external
  service or replaced at build time, with a reason. Unknown plugins pause the run.
- **Runs anywhere static.** Cloudflare Pages (`_redirects`, edge rules, Functions) or
  one generated `.htaccess` + PHP for shared hosting, with a staging `noindex` switch.
- **Proves it on every build.** An append-only SEO baseline is checked statically,
  live (paced, so shared-host firewalls don't block you) and against `main` in CI.
- **Hands the site to an AI.** After the move, the owner changes the site by asking
  Claude Code. Scripts guard the URLs and SEO.

wp-exit is meant to run inside Claude Code. Deterministic Node scripts do
everything that affects URLs or SEO. The model only does judgment work afterwards:
cleaning up content, choosing components and wiring forms.

```
WordPress export + plugin list + live site
        │
  extract ─▶ classify ─▶ generate ─▶ (fidelity) ─▶ verify ─▶ deploy (Pages or Apache)
        │                                             ▲
  inventory.json      plan.json      Astro site repo  │
                                     + seo-baseline.json ┘  (checked on every build)
```

## Status

| Step | State |
|---|---|
| `lib/rules.mjs`: shared redirect / edge-rule / baseline formats | done |
| `scripts/extract.mjs`: export, sitemaps, Redirection CSV, polite crawl | done |
| `scripts/classify.mjs`: every plugin gets exactly one outcome | done |
| `scripts/generate.mjs`: Astro site, media, redirects, baseline | done |
| `scripts/verify.mjs`: static, live and baseline-integrity checks | done |
| `scripts/fidelity.mjs`: optional pixel-faithful copy of page-builder themes | done |
| `scripts/apache.mjs`: export the built site for Apache/PHP shared hosting (`.htaccess`), staging `--noindex` | done |
| Paced live verify for shared hosts (`--gap-ms`, `--timeout-ms`, retry) | done |
| First production migration: staging, then live ([case study](docs/case-study.md)) | done |

**Not built yet:**

- **Client site's deploy workflow:** the GitHub Actions + wrangler preview/production flow.
- **The 5 owner skills and their helper:** `edit-page`, `new-post`, `update-seo`, `add-redirect`, `deploy`, plus `redirect.mjs`.
- **The client site's `CLAUDE.md`.**
- **The end-to-end CI run under Cloudflare's local emulator (`wrangler pages dev`).** The generated Pages middleware has been unit-tested through its shared matcher, but has never run under wrangler.
- **The skill's own `SKILL.md` and the migration report.**

A generated test-fixture site was last built with Astro 5 (before the R2
baseline change) and passed its verify gate in both guard and parity mode. Treat this as a working core, not a
finished product.

## Requirements

Node.js 20 or newer, and git.

```bash
npm install
npm test
```

## Usage

Run each step from a working directory **outside** any repository you commit.
The work folder holds client data.

```bash
# 1. Inventory: WordPress export, plugin list, optional Redirection/Search Console exports, live crawl
node scripts/extract.mjs --wxr export.xml --plugins plugins.json --url https://example.com \
  [--redirection redirects.csv] [--gsc pages.csv] [--out .wp-exit-work] [--rate-ms 1000]

# 2. Classify plugins (pauses on unknown plugins with copy-paste --decide commands)
node scripts/classify.mjs --work .wp-exit-work
node scripts/classify.mjs --decide jetpack=drop --reason "stats only"

# 3. Generate the Astro site repo
node scripts/generate.mjs --work .wp-exit-work --out ../client-site \
  [--r2-public-base https://media.example.com --r2-bucket client-media]

# 3b. Optional: keep each page's rendered WordPress HTML (theme, Elementor layout,
#     animations) instead of the plain theme. Rerun after every generate.
#     Config (trackers, Formspree ID, contact buttons, extra pages/redirects) is
#     documented at the top of the script; keep it in the work folder.
node scripts/fidelity.mjs --work .wp-exit-work --out ../client-site [--config fidelity.json]

# 4. Verify (also runs automatically inside the site's `npm run build`)
node scripts/verify.mjs --static dist --mode parity        # built files vs. old WordPress SEO
node scripts/verify.mjs --target https://preview.pages.dev  # real host behaviour
node scripts/verify.mjs --against origin/main               # baseline never loses an entry
# Shared hosting: pace every request so the host's firewall never sees a burst of redirects
node scripts/verify.mjs --target https://example.com --gap-ms 3000 --timeout-ms 300000

# 5. Optional: shared hosting (Apache + PHP, e.g. xneelo) instead of Cloudflare Pages.
#    Turns _redirects, edge rules (410s, ?p= links) and _headers into .htaccess and
#    swaps the domain-check Function for a PHP copy. Upload the folder's contents to
#    the web root, then run the live verify against the real domain.
#    --noindex marks a staging copy; without it any noindex in _headers is dropped.
#    Pages whose forms still post to the Formspree placeholder are listed as a warning.
node scripts/apache.mjs --site ../client-site --out ../client-site-staging --noindex
node scripts/apache.mjs --site ../client-site --out ../client-site-apache
```

The [shared hosting deploy guide](docs/deploy-shared-hosting.md) covers deploy keys
locked to one folder, never-delete pushes, dry runs, file permissions, paced live
checks and rollback.

![Publishing: staging, checks, then live](docs/img/staging-to-live.svg)

### Exit codes

| Script | Codes |
|---|---|
| `extract` | 0 done, 2 crawl gaps (they block handoff), 3 paused: blocked by a firewall or the site stopped answering (fix it, then re-run to resume), 1 error |
| `classify` | 0 ready, 5 paused on unknown plugins, 4 aborted (out of scope), 1 error |
| `generate` | 0 generated (see `generate-report.json` for blocking TODOs), 1 error |
| `verify` | 0 clean, 1 any failure |

## What is protected

- **Every URL Google knows** ends up as one of:
  - 200 at the same path
  - exactly one 301 to its final page
  - an intentional 410
- **These are covered:** query links (`?p=`, `?page_id=`, `?s=`), attachment pages, archives, pagination and existing Redirection rules.
- **SEO head parity at migration:** title, meta description, canonical, robots and top-level JSON-LD types.
- **Guard mode after handoff** allows intended edits but fails the build on:
  - an empty title
  - a removed description
  - a wrong canonical
  - a new `noindex`
  - lost JSON-LD types
- **The baseline is append-only**, enforced against `main`'s merge-base, so a two-commit PR can't quietly delete a protected URL.
- **Out of scope for v1** (the run aborts on detection): WooCommerce and other e-commerce, memberships, LMS, multisite and multilingual sites.

## Privacy

`extract` never copies user or commenter emails, IP addresses or commenter
links out of the export. `generate` refuses to write its output inside this
repository. `--force` only ever replaces a folder that holds a previous
wp-exit site, and it deletes that folder entirely, including its `.git` and
any edits made after generation.

## Design

[DESIGN-wp-exit.md](DESIGN-wp-exit.md) has the architecture, the URL-class
rules, and the engineering decisions (D1 to D16) with their reasoning.
[docs/case-study.md](docs/case-study.md) has the first production run: results,
timeline, the 14 problems found and what changed in the tool.

## Contributing

wp-exit is maintained by [Nomisful](https://github.com/Nomisful) in collaboration
with [Simon Banda](https://github.com/simonbanda). Migration reports, plugin
decisions and fixes are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Support

wp-exit is free. If it saved you a migration, you can
[buy us a coffee](https://buymeacoffee.com/nomisful).

## License

[MIT](LICENSE)
