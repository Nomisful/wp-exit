# Design: wp-exit, WordPress to an AI-operated static site

Status: approved design; implementation in progress (see README.md for what is built).

## Problem Statement

A small-business owner on WordPress lives with plugin updates, security patches, hosting fees and a developer they pay for every change. Today, getting off WordPress means a full rebuild by a developer. The owner then has a new site they still can't edit without that developer.

The product converts a WordPress brochure site into a plain Astro codebase that preserves SEO, hosted on Cloudflare Pages. It ships an **operating layer**: a CLAUDE.md plus a skills pack, so an AI model (Claude Code or similar) can safely do the **v1 set of site operations**. Those are editing pages, publishing posts, updating SEO, adding redirects, and deploying behind an enforced verify gate. v1 does not claim to replace all of wp-admin. See "Owner skills, v1 scope".

## Constraints

- **Hosting is decided for v1: Cloudflare Pages.** The free tier supports the `_redirects` file format, preview deployments come per branch, and there's a build command hook. Netlify and Vercel are out of v1.
- **Access prerequisite:** the freelancer needs WordPress admin access for Tools → Export and the plugin list (Plugins screen, or `wp plugin list` over SSH). This applies to every approach.
- **Out of scope for v1 (detection aborts the run, see Classification outcomes):**
  - WooCommerce and other e-commerce plugins
  - memberships (MemberPress and similar)
  - LMS (LearnDash and similar)
  - multisite
  - multilingual (WPML, Polylang)
- **Page builders:** Elementor, Divi and WPBakery layouts are not reproduced pixel for pixel. The content is extracted from the crawled rendered HTML and placed on a clean starter theme.
- **No hosted inference.** The operator's own model key runs everything.
- **Privacy:**
  - Client WXR exports and crawl output live outside the skill repo, in a per-client working directory the freelancer controls.
  - `extract.mjs` drops user emails, commenter emails and IPs, and replaces author display names with the public byline only.
  - Committed test fixtures are synthetic.

## Premises

1. **Wedge:** brochure sites only. WooCommerce, memberships, LMS, multisite and multilingual are out of v1.
2. **Every plugin gets exactly one classification outcome.** The outcomes are build-time code, external service, AI skill, drop, out-of-scope, or unknown (see Classification outcomes). Nothing is silently dropped. A "drop" outcome is always listed in the report with the reason.
3. **SEO safety is non-negotiable and verified by code:**
   - every inventoried old URL returns 200 at the same path, a single 301 to a 200, or an intentional 410 listed in the baseline
   - rendered title, meta description, canonical, robots and JSON-LD types match the live WordPress site at migration (**parity mode**)
   - after handoff, **guard mode** blocks regressions while still allowing intended SEO edits
   - `verify.mjs` checks all of this, and it's enforced in the site repo's build script

## Approaches Considered

### Approach A: Claude Code skill pack with deterministic scripts (CHOSEN)
A skill the freelancer runs in Claude Code. Everything that affects SEO or URLs is done by deterministic Node scripts: extract, classify, generate, verify. Claude only does the judgment steps listed in the pipeline. Effort M (human: 3-4 weeks / CC: 2-3 days). The earlier estimate of S (1 day) left out URL-class coverage, rendered-SEO extraction, preview-deploy verification and shortcode/builder handling.

### Approach B: Standalone deterministic CLI (DEFERRED)
The same scripts packaged as an npm CLI with no Claude skill wrapper, fixture-tested. A is mostly B's scripts plus SKILL.md, so B becomes packaging work once A's scripts are stable.

### Approach C: WordPress exit-manifest PHP plugin (REJECTED for v1)
Rejected because it means installing and maintaining PHP code on client production sites and running two codebases. Admin access is not the reason, since A needs it too. It's worth revisiting in v2 for settings WXR misses. In v1 the Redirection CSV and the crawl cover those.

## Recommended Approach

**Approach A.** Deterministic scripts produce everything that affects URLs or SEO. Claude handles content cleanup and wiring, and every judgment step runs after the deterministic output and before verify.

### Layout

```
wp-exit/
  SKILL.md                      # migration playbook Claude follows
  plugin-map.json               # global map: slug -> {outcome, target, notes}
  scripts/
    extract.mjs                 # sources -> inventory.json (PII-stripped)
    classify.mjs                # inventory + plugin-map + site overrides -> plan.json
    generate.mjs                # deterministic: content, SEO frontmatter, JSON-LD, media, _redirects, baseline
    verify.mjs                  # baseline vs target URL: status/redirects/SEO/schema/robots; exit 1 on regression
  templates/
    astro-starter/              # clean brochure theme, content collections, SEO head component
    CLAUDE.md.tmpl
    skills/{edit-page,new-post,update-seo,add-redirect,deploy}/SKILL.md
```

Generated site repo (handed to the client):

```
site/
  src/content/...               # Markdown pages/posts
  public/wp-content/uploads/... # media at ORIGINAL paths
  public/_redirects             # Cloudflare Pages path redirects (301 only)
  functions/_middleware.js      # generated Pages Function: 410s + query-string redirects (?p=, ?page_id=, ?s=)
  edge-rules.json               # data the middleware reads: gone[] paths, query redirects
  seo-baseline.json             # every protected URL + expected outcome + SEO snapshot + history
  wp-exit.site.json             # site-local plugin decisions (overrides)
  MIGRATION_REPORT.md
  CLAUDE.md
  .claude/skills/...
  scripts/verify.mjs            # vendored copy
  scripts/redirect.mjs          # vendored; used by add-redirect to flatten chains (eng review D8)
  lib/rules.mjs                 # vendored shared formats + matcher (eng review D12)
  public/_routes.json           # limits the middleware to gone[] routes + "/" (eng review D4)
  .github/workflows/verify.yml  # required check on main
```

### Sources and source of truth

- **URL inventory (union of all):**
  - the XML sitemap(s)
  - a crawl of the live site
  - WXR post and page permalinks
  - an export of the Redirection plugin (Tools → Redirection → Import/Export → CSV), when that plugin is present
  - optionally, a Search Console "Pages" export of the top 1,000 URLs, to catch orphaned URLs with backlinks
- **Rendered SEO:** the source of truth is the crawled live HTML. That covers title, meta description, canonical, robots meta, OG tags and every JSON-LD block. WXR Yoast/RankMath postmeta is only a hint, because templates and global defaults are not in WXR.
- **Content:**
  - WXR `post_content` is the default source.
  - For pages built with Elementor, Divi or WPBakery (detected through postmeta such as `_elementor_data`, or empty content), use the main content region of the crawled rendered HTML instead.

### WordPress URL classes (deterministic handling in generate.mjs)

| URL class | v1 handling |
|---|---|
| Pages, posts | Keep the same path |
| Category / tag archives | Keep, generated as Astro list pages if they appear in the inventory; else 301 to /blog/ |
| Author, date archives | 301 to /blog/ |
| /page/N pagination | Keep for /blog/page/N; others 301 to their first page |
| /feed/, /comments/feed/ | Keep /feed/ as a generated RSS at the same path; comment feeds are 410 (middleware) |
| Attachment pages | 301 to the parent post, or to the file if there's no parent |
| `?p=ID`, `?page_id=ID` shortlinks | 301 by the **middleware** from an ID→path table derived from WXR (`_redirects` can't match query strings) |
| `?s=` search URLs | 301 by the middleware to `/` (site search is gone in v1); SearchAction is removed from JSON-LD |
| /wp-content/uploads/* | Keep the **original paths** (files copied to `public/wp-content/uploads/`) |
| /wp-admin, /wp-login.php, /xmlrpc.php | 410 (middleware) |
| Existing Redirection rules | Path rules go into `_redirects`; query-string or regex rules go into the middleware |

- **How 410s and query redirects are served:** Cloudflare Pages `_redirects` only supports redirect codes and matches on path only. So generate.mjs also writes `edge-rules.json` and a small `functions/_middleware.js`. The middleware returns a 410 for listed paths and a 301 for listed query patterns, and passes everything else through to static assets. Middleware rules don't count against the `_redirects` limits.
- **Trailing slashes:**
  - Astro's `trailingSlash` and `build.format` match the WP permalink structure (usually `always` + `directory`).
  - generate.mjs writes **every redirect target in the exact canonical slash form the build serves**, so Cloudflare's automatic 308 slash normalization is never triggered on a redirect target.
  - verify treats a request for the **non-canonical slash variant** of a 200 page as passing when it gets exactly one 308 to the canonical form. A 301 followed by a 308 always fails.
  - The fixture tests cover both slash forms.
- **Redirect limits:** Cloudflare Pages limits `_redirects` (2,000 static and 100 dynamic rules at the time of writing). generate.mjs fails loudly if a site exceeds them.

### Classification outcomes (classify.mjs)

- **build-time:** code generated at build (SEO head, sitemap, redirects, schema).
- **external service:** replaced by an embed or service. v1 targets are **Formspree** for forms and **Cal.com** for booking.
- **AI skill:** the capability moves into an owner skill.
- **drop:** the plugin is obsolete on a static site, such as caching, minify, security firewalls or login limiters. The report lists each one with the reason.
- **out-of-scope:** WooCommerce, memberships, LMS, multisite or multilingual detected. The run **aborts** with a clear message. There's no override in v1.
- **unknown:** the plugin isn't in the global map. The run **pauses**, and the freelancer picks one of:
  - `drop`, with a reason
  - `manual`, which becomes a TODO in the report
  - `map`, assigning one of the outcomes above

  Decisions go into `wp-exit.site.json` in the site repo. They are promoted to the global `plugin-map.json` only by a manual PR to the skill repo.

**v1 plugin-map coverage:** only what the pilot sites need.
- Yoast and RankMath (SEO)
- Redirection
- Contact Form 7 and WPForms (forms)
- one booking plugin, whichever the first pilot site uses
- common caching and security plugins as `drop`

Everything else is added when a real pilot site needs it.

### Content and media handling (generate.mjs)

- **Gutenberg block comments** are stripped. Core blocks convert to Markdown/MDX: paragraph, heading, list, image, gallery, quote, embed, buttons and columns. Columns become a simple component.
- **Shortcodes:**
  - Known ones are mapped: `[contact-form-7]` and `[wpforms]` become a Formspree form component, and `[gallery]` becomes a gallery component.
  - Unknown shortcodes stay as a visible `<!-- WP-EXIT TODO: [shortcode] -->` marker and are listed in the report. Handoff is blocked while any remain.
- **Media:**
  - Every referenced file is copied to its original `/wp-content/uploads/` path, including WordPress size variants (`-300x200`) that content or srcset references.
  - Absolute `https://oldsite/wp-content/...` URLs are rewritten to root-relative.
  - Images hotlinked from external hosts are left as they are and listed in the report.
- **Comments:** commenting is disabled, so there are no new comments. Existing approved comments are kept as a static, read-only archive on their post, showing the commenter's display name and date. Commenter website links are removed to avoid spam links, and emails and IPs are never exported. The report records the choice.
- **JSON-LD:**
  - For migrated pages, the crawled blocks are the starting point.
  - generate.mjs then **rewrites the WordPress-only parts**: it removes `SearchAction` and regenerates `headline`, `datePublished`, `dateModified`, `url` and `BreadcrumbList` from the Astro content at build time.
  - Organization, LocalBusiness and similar site-level nodes are copied as-is into a site config file.
  - New posts and pages get JSON-LD from the same build-time generator: `WebPage` or `Article`, plus site-level nodes and a `BreadcrumbList`.

### Forms and booking (external services)

- **Forms go to Formspree only in v1.** No Resend, which would need a server-side secret.
  - Supported fields: text, email, textarea, select, checkbox, radio.
  - Conditional logic, multi-step forms, file uploads, payments and Gravity Forms advanced features each become a **manual TODO that blocks handoff** until the freelancer resolves or accepts it.
- **Booking goes to a Cal.com embed.** Services, staff and schedules are **recreated by hand** in Cal.com from the MIGRATION_REPORT checklist. Existing future bookings are exported as CSV from the WP plugin and handed to the owner. Their migration is not automated, and payments stay out of scope.
- **Account ownership:** Formspree, Cal.com and Cloudflare accounts are created **under the client's email**, and the freelancer is invited as a collaborator. This goes in the report checklist.
- **Formspree checklist (in the report, blocks handoff):**
  - Pick the plan tier from the site's historical form volume. Count WP form entries or emails over the last 90 days, and use the free tier only if the volume is under its monthly cap with headroom.
  - Turn on spam protection (Formspree honeypot plus its CAPTCHA option) to replace Akismet or WP-side CAPTCHA.
  - Confirm the delivery address is the client's inbox.
  - After cutover, send a **test submission** on every form and confirm it arrives.

### Pipeline (SKILL.md)

1. **Intake.** Require all four before starting:
   - the WXR export
   - the plugin list
   - the live URL
   - the Redirection CSV, if that plugin is active

   A Search Console export is optional. Confirm the freelancer has client permission and admin access.
2. **Extract:** `extract.mjs` builds `inventory.json` (PII stripped).
3. **Classify:** `classify.mjs` builds `plan.json`. An out-of-scope detection aborts. Unknown plugins pause for freelancer decisions, which are saved to `wp-exit.site.json`.
4. **Generate:** `generate.mjs` deterministically produces the Astro site, content, SEO head from the crawled values, JSON-LD built from the crawled blocks (SearchAction removed, page-level fields regenerated; see JSON-LD), media, `_redirects` and `seo-baseline.json`.
5. **Claude judgment steps.** These are the only non-deterministic steps:
   - clean up converted content formatting
   - pick starter components for page layouts
   - wire Formspree and Cal.com embeds
   - resolve TODO markers with the freelancer

   Claude must not edit `_redirects`, `seo-baseline.json` or SEO frontmatter here.
6. **Operating layer:** render CLAUDE.md, copy in the owner skills, and add `.github/workflows/verify.yml`.
7. **Verify.** Push to a branch, and Cloudflare Pages builds a **preview deployment**. `verify.mjs <preview-url> --mode parity` checks every baseline path against the real host behavior, including `_redirects` 301s and middleware 410s and query redirects. It must exit 0 before handoff.
8. **Report:** `MIGRATION_REPORT.md` covers plugin outcomes, TODOs, redirect count, the SEO diff and the cutover checklist.
9. **Cutover:**
   1. Before touching DNS, record the existing DNS zone, **including MX, SPF, DKIM and DMARC records**.
   2. Point the domain at Cloudflare Pages.
   3. Set up domain-level redirects: www to apex (or the reverse, matching the WP site URL) and http to https.
   4. Keep WordPress as a **30-day rollback** at `wp-old.<domain>`:
      - update `siteurl` and `home` to that subdomain so it doesn't bounce back to the main domain
      - put it behind HTTP basic auth, and add an `X-Robots-Tag: noindex` header so it can't be indexed as a duplicate during the SEO measurement window

      To roll back, change `siteurl` and `home` back to the main domain, remove the auth and noindex, then repoint DNS.
   5. Run `verify.mjs` against the production URL.
   6. Submit the new sitemap in Search Console.
   7. The rollback plan is to repoint DNS to the old host.

### verify.mjs

**Origin mapping.** Baseline entries store **paths**, plus the production origin (e.g. `https://example.com`) once. verify takes a target origin, such as the preview `*.pages.dev` URL or production, and requests `target + path`.
- Redirect `Location` targets are compared **by path**, and absolute targets are normalized to a path.
- Canonical is compared against `production origin + expected path`, not the host under test. That way preview runs still check that canonicals point at the real domain.

For each entry in `seo-baseline.json`:

- **Expected outcome:**
  - 200 at the same path, or
  - exactly one 301 to a path that returns 200, or
  - 410 when that's explicitly recorded
- **For 200 pages, there are two check modes:**
  - **Parity mode** (migration, pipeline step 7 and cutover). The rendered HTML must match the baseline snapshot for `<title>`, meta description, canonical, robots meta and the set of JSON-LD `@type` values.
  - **Guard mode** (after handoff: the build gate and CI). Title and description may change. It fails on:
    - an empty title or description
    - a canonical that isn't self-referential to the production URL
    - any new `noindex`
    - a JSON-LD `@type` from the snapshot that has disappeared
    - a status or redirect outcome that differs from the baseline
- It exits 1 on any failure and prints a diff table.

**Scope of the single-301 guarantee.** It applies to URLs on the **canonical scheme and host**. Cloudflare's domain-level rules handle www↔apex and http→https, and they redirect straight to the same path on the canonical origin. So a non-canonical request is at most one host redirect plus at most one path 301. After cutover, verify checks a sample of 20 non-canonical-host URLs to confirm there's no longer chain than that.

### Enforcement after handoff

- **Build-time gate, in the repo.** `package.json` defines `"build": "astro build && node scripts/verify.mjs --static dist --mode guard"`, so the gate lives in the repo, not in dashboard settings. The Pages build command is just `npm run build`.
  - Static mode checks the SEO head and JSON-LD in the built HTML.
  - It also checks that every baseline path is a built file, a `_redirects` rule, or an `edge-rules.json` entry.
  - A failure fails the build.
- **Deploy path (eng review D2): GitHub Actions owns every deploy.** The Cloudflare Pages project is Direct Upload with native Git integration off. `.github/workflows/deploy.yml`:
  1. checks out with fetch-depth 0 and runs the baseline integrity check (D3)
  2. runs `npm run build` (includes the static guard)
  3. deploys a preview with wrangler-action
  4. runs `verify.mjs <preview-url> --mode guard` on the URL the deploy step returns
  5. on `main`, deploys production only if every step passed

  Any failed or errored step fails the required status check on `main`. A scoped Cloudflare API token (Pages edit, this project only) is stored as a GitHub secret in the client-owned repo. The freelancer and the client are the only Cloudflare account members; MIGRATION_REPORT.md records the token scope and rotation date.
- **deploy skill:** push a branch, open a PR, wait for the workflow, merge with `gh pr merge` only when the check is green.
- **Baseline rules (`seo-baseline.json`).**
  - Entries are **never deleted and their path never changes**.
  - An entry's expected outcome can only change from 200 to a 301 or 410. That happens only through the `add-redirect` skill, which appends a `history` record with the date, old outcome, new outcome and reason.
  - `new-post` and `edit-page`, when they create a page, **append** the new path with outcome 200 and its SEO snapshot. New URLs are then protected the same way as migrated ones.
  - `update-seo` may refresh the stored title and description snapshot for the paths it edits, with a history record. The PR diff shows the change.
  - CLAUDE.md forbids editing the baseline any other way, and CI enforces it (eng review D3): it diffs `seo-baseline.json` against the merge-base with `origin/main` (fetch-depth 0) and rejects removed entries, changed paths, any outcome change other than 200->301 or 200->410, and transitions without a new history record. Static mode also checks each 301 entry's rule targets its recorded path and each 410 entry is matched by gone[].

### Owner skills, v1 scope

These are the only operations v1 supports:

- `edit-page`
- `new-post`
- `update-seo`
- `add-redirect` (also handles deleting or renaming a page)
- `deploy` (push, wait for the preview, verify, merge)

These are explicitly **not in v1** and are TODOs:

- menu and navigation edits
- image optimization
- editing form fields
- site-wide settings

The freelancer does these by hand.

## Open Questions

- Can a real owner operate the site through Claude Desktop with Claude Code and GitHub? This is tested on one pilot site. If it fails, v1 stays freelancer-operated.
- Which booking plugin shows up first? v1 maps whichever one the first pilot site uses.
- **Defaults I chose to resolve review findings. Confirm or override them at approval:**
  - Cloudflare Pages as the host
  - Formspree only for forms
  - comments rendered as a static read-only archive
  - WordPress kept alive for 30 days as a rollback
  - no override for out-of-scope detection

## Distribution Plan

- The skill lives in a public GitHub repository (no license granted). It installs by copying into `~/.claude/skills/wp-exit/`, or as a Claude Code plugin once it's stable.
- `scripts/*.mjs` need only Node 20+ with no build step. Dependencies stay minimal: an XML parser for WXR, an HTML parser for the crawl, and fetch.
- **CI on the skill repo:** a GitHub Action runs extract, classify, generate and static verify against a **synthetic** fixture WXR on each push. Real client exports are never committed.

## Dependencies

- WordPress admin access to 3 real brochure sites, with the owner's permission.
- Client-owned accounts for Cloudflare, Formspree and Cal.com, with the freelancer invited.
- A GitHub repo for each migrated site, with branch protection on `main`.

## Engineering decisions

From the engineering review. Each was decided by the owner; the full review record is kept privately.

| # | Decision |
|---|---|
| D1 | Four scripts (extract, classify, generate, verify) so classify re-runs without re-crawling. |
| D2 | GitHub Actions owns every client-site deploy: build with static guard, wrangler preview, live verify on the returned URL, production only on green `main`. Pages project is Direct Upload; scoped API token as a repo secret. |
| D3 | CI diffs `seo-baseline.json` against the merge-base with `origin/main` (fetch-depth 0): no entry removed, no path changed, only allowed transitions, each with a history record. Static mode proves each 301/410 entry is backed by the right rule. |
| D4 | `_routes.json` limits the Pages middleware to gone paths and `/` (query rules), because Cloudflare skips `_redirects` on Function routes. Generate fails on any overlap. |
| D5 | Media files over the Pages per-file limit go to R2 with a 301 from the original path, protected in the baseline. A file-count breach aborts. |
| D6 | Parity compares top-level JSON-LD types only, after a fixed transform list (drop SearchAction; BreadcrumbList may be added). |
| D7 | Handoff happens after go-live: preview verify, pre-cutover checklist, cutover, production verify, post-cutover checklist, then handoff. |
| D8 | A deterministic `redirect.mjs` flattens redirect chains on rename/removal and refuses loops; owner skills never hand-edit redirect files. |
| D9 | Crawl at 1 req/s with retries and Retry-After; a run of 403/429 pauses with allowlist instructions and resumes from a checkpoint. Unread URLs block handoff. |
| D10 | One Cloudflare zone redirect rule sends any wrong scheme or host to the canonical origin in one hop. |
| D11 | Gone patterns are exact, prefix (`/x/*`) or one-segment (`/*/feed/`); query rule > exact > pattern > pass-through; verify probes each pattern. |
| D12 | One shared `lib/rules.mjs` owns the formats and matcher, so verify and the live middleware run the same code. |
| D13 | Tests use Node's built-in `node:test`; no test dependency in client repos. |
| D14 | Skill-repo CI runs the full pipeline against a synthetic site under `wrangler pages dev`. |
| D15 | From the first production run ([case study](docs/case-study.md)): live verify sends every request through one shared gate (`--gap-ms`) with a single retry on a dropped connection, because shared hosts block IPs that send bursts of redirects. |
| D16 | The Apache export owns `noindex`: added only with `--noindex` (staging), always stripped otherwise, so a staging header can never reach a live site. |
| IMPL-1 | `_routes.json` cannot hold mid-path wildcards, so one-segment gone patterns are expanded against the inventory (unlisted matches return 404, not 410). |
| IMPL-2 | Allowed baseline transitions: 200→301, 200→410, 301 retarget, 301→410, each with a history record. |

**Accepted by the owner during implementation:** `/feed/` is served as a 301 to `/rss.xml`, and guard mode fails on a missing meta description only when the page had one before.

## System diagram

```
 FREELANCER MACHINE (Claude Code + wp-exit skill)                 CLIENT GITHUB REPO                CLOUDFLARE
 ------------------------------------------------                 ------------------                ----------
 WXR + plugin list + Redirection CSV + live URL
        |
   extract.mjs --crawl 1 req/s, retry, WAF pause--> inventory.json (PII stripped)
        |                                            (gaps => handoff-blocking)
   classify.mjs <-- plugin-map.json + wp-exit.site.json   (pause on unknown, abort on out-of-scope)
        |
   generate.mjs --uses lib/rules.mjs--> Astro src, public/_redirects, _routes.json,
        |                               functions/_middleware.js, edge-rules.json,
        |                               seo-baseline.json, oversized media -> R2 + 301
   Claude judgment steps (content, components, embeds) -- never touches rules/baseline
        |
   git push branch  ------------------------------------------>  deploy.yml (Actions)
                                                                    1 baseline diff vs main (D3)
                                                                    2 npm run build + static guard
                                                                    3 wrangler preview deploy ----->  Pages preview
                                                                    4 verify --mode guard/parity <--  (redirects, 410, ?p=)
                                                                    5 main only: prod deploy ------>  Pages production
                                                                                                       + zone rule (1 host hop)
```

## Failure modes

| Path | Realistic failure | Covered by | User sees |
|---|---|---|---|
| Crawl | Wordfence blocks crawler (403 streak) | D9 pause + allowlist prompt; handoff blocked on gaps | Clear pause message |
| Classify | Unknown page-builder plugin | Pause for drop/manual/map | Clear prompt |
| Generate | `_redirects` source overlaps middleware route | D4 overlap check fails generate | Clear error |
| Generate | 60 MB video | D5 R2 + 301, verified | Report line |
| Deploy | Cloudflare token expired | deploy.yml step fails required check | Red check, token named in log |
| Deploy | wrangler emulator differs from prod | Pilot preview verify still runs (D2) | Red check on preview |
| Owner edit | Rename creates chain/loop | D8 redirect.mjs refuses loops, flattens chains | Clear refusal |
| Owner edit | AI deletes baseline row | D3 diff vs main fails check | Red check |
| Middleware | Functions quota exhausted on "/" | Report checks traffic vs 100k/day (D4) | Homepage errors if exceeded (monitor) |

Critical gaps (no test AND no handling AND silent): 0.

## NOT in scope
- Approach B standalone CLI: deferred until the scripts are stable (2+ of the first 5 real runs need manual fixes).
- Approach C PHP exit-manifest plugin: rejected for v1.
- WooCommerce, memberships, LMS, multisite, multilingual: out of v1 (abort).

## Implementation Tasks
Synthesized from this review's findings. Build order top to bottom.

- [x] **T1 (P1, human: ~4h / CC: ~40min)** — lib — `lib/rules.mjs`: formats, D11 matcher, D8 flatten + contract tests
  - Surfaced by: CQ-1 (D12), R3-11 (D11), R3-8 (D8)
  - Files: lib/rules.mjs, test/rules.test.mjs
  - Verify: `node --test`
- [x] **T2 (P1, human: ~1d / CC: ~1.5h)** — extract — crawl with rate limit, retries, WAF pause, checkpoint, PII strip
  - Surfaced by: R3-9 (D9)
  - Files: scripts/extract.mjs, test/extract.test.mjs
  - Verify: `node --test` with a local fixture server returning 429/403/5xx
- [x] **T3 (P1, human: ~4h / CC: ~30min)** — classify — outcomes, pause/abort, site overrides
  - Surfaced by: design Classification outcomes
  - Files: scripts/classify.mjs, plugin-map.json
  - Verify: `node --test`
- [x] **T4 (P1, human: ~2d / CC: ~3h)** — generate — Astro output, JSON-LD transform, `_redirects`, `_routes.json`, middleware, edge-rules, baseline, asset preflight + R2
  - Surfaced by: R3-1 (D4), R3-2 (D5), R3-5 (D6), R3-6
  - Files: scripts/generate.mjs, templates/functions/_middleware.js, templates/astro-starter/
  - Verify: `node --test`; overlap check fixture; 26 MB fixture file goes to R2 stub
- [x] **T5 (P1, human: ~1d / CC: ~1.5h)** — verify — parity/guard modes, origin mapping, 308 rule, top-level JSON-LD, baseline diff vs main
  - Surfaced by: R3-3 (D3), R3-5 (D6)
  - Files: scripts/verify.mjs, test/verify.test.mjs
  - Verify: `node --test`
- [ ] **T6 (P1, human: ~1.5d / CC: ~2h)** — e2e — synthetic WP fixture + `wrangler pages dev` pipeline test in skill-repo CI
  - Surfaced by: T-2 (D14)
  - Files: test/e2e/, fixtures/synthetic-site/, .github/workflows/ci.yml
  - Verify: CI green; test proves a `_redirects` 301 fires with middleware present
- [ ] **T7 (P1, human: ~4h / CC: ~40min)** — site template — deploy.yml (D2), redirect.mjs (D8), CLAUDE.md, 5 owner skills incl. PR-based deploy
  - Surfaced by: R3-4 (D2), R3-8 (D8), Section 1
  - Files: templates/.github/workflows/deploy.yml, templates/scripts/redirect.mjs, templates/skills/*
  - Verify: `node --test`; dry-run deploy on a throwaway Pages project
- [ ] **T8 (P2, human: ~2h / CC: ~20min)** — SKILL.md + MIGRATION_REPORT — pipeline order with handoff after go-live, checklists, zone redirect rule, quota check
  - Surfaced by: R3-7 (D7), R3-10 (D10), R3-1 (D4)
  - Files: SKILL.md, templates/MIGRATION_REPORT.md.tmpl
  - Verify: run skill on the synthetic fixture end to end

JSONL task artifact: not written (`jq` not installed; install jq for /autoplan aggregation).
