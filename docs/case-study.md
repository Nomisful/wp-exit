# Case study: a real WordPress business site, moved to static and published twice

This is the first production run of wp-exit, written up so the next person knows
what to expect. The client, its domain and its hosting account are left out on
purpose. Every number below comes from the run's own reports.

![wp-exit pipeline](img/pipeline.svg)

## The site

- A South African digital-services business site: web hosting plans, domain
  registration, web design, a help centre and a blog.
- WordPress with a premium theme and Elementor: mega-menus, animated sections,
  sliders, forms, a domain-availability checker plugin, a cookie-consent plugin and
  six trackers (Google Analytics 4, Google tag, Tag Manager, Meta Pixel, AdSense,
  Microsoft Clarity).
- Hosted on Apache + PHP shared hosting. The new site had to run on the **same**
  hosting account as the old WordPress site.

## Result

The static copy looked and behaved like the WordPress site. Visitors and the owner
could not tell it had moved. No URL Google knew was lost.

| Measure | Value |
|---|---|
| WordPress export items read | 830 |
| Plugins classified | 43 (28 dropped, 11 rebuilt by hand, 3 kept as external services, 1 build-time) |
| URLs known from sitemaps, export and crawl | 392 |
| Protected baseline | 312 URLs: 27 pages served as-is, 285 old URLs with one 301 each |
| Gone patterns (410) and old `?p=` style query rules | 5 and 3 |
| Media files downloaded | 509 |
| Pages kept in fidelity mode (theme, Elementor layout, animations) | 29, with 864 theme assets |
| Generated Apache rules | one `.htaccess`, 1,979 lines |
| Live verify on the live domain | 316 checks over 627 requests, all passing, paced over about 20 minutes |
| Final live push | 692 changed files sent, 0 deleted, WordPress left in place |

What kept working after the move: every form, the domain checker (moved from a
WordPress plugin to a small PHP endpoint), search, the consent banner with all six
trackers held until consent, animations, the mega-menu, and every old link.

After the move, the owner changed the site by asking Claude Code: new pages, a
mobile menu, a tools section, payment links and contact changes. Each change went
to staging, was checked, and was then pushed live.

## Timeline

| Date (2026) | Step |
|---|---|
| 25 Nov | Core pipeline: extract, classify, generate, verify |
| 10 Dec | Crawl of the live site; crawl pause/resume added after the site stopped answering |
| 14 Dec | Site generated; media download retries added |
| 15 Dec | Fidelity mode; Apache export; staging subdomain live |
| 17 Dec | Domain checker moved from rdap.org to the registries' own servers, with WHOIS fallback |
| 18 to 19 Dec | Owner feature rounds on staging |
| 20 Dec | Backups, dry run, owner sign-off, live push |

![Publishing: staging, checks, then live](img/staging-to-live.svg)

## Problems found, and what changed in wp-exit

Each problem below happened on this run. The "Fix" column says what is now in the
tool, or which guide covers it when the fix belongs to the deploy setup.

| # | Problem | Impact | Fix |
|---|---|---|---|
| 1 | The live verify sent redirect checks from 8 parallel workers. The host's firewall blocked the IP after 76 redirects in about 80 seconds. | The owner's IP was cut off from the web server, SSH and FTP for about an hour, until support lifted the block. | `verify.mjs --gap-ms`: one shared gate spaces **every** request (pages, redirect targets, 410 probes, host hops) however many workers run. Use `--gap-ms 3000` on shared hosting. |
| 2 | The route to the host was slow (about 8 KB/s at times) and dropped connections. 400 KB pages hit the 15-second limit. | False failures, and media bodies downloaded just to read a status code. | `--timeout-ms`; one retry after a dropped connection (never after an HTTP answer); non-HTML bodies are cancelled, not downloaded. |
| 3 | The staging `noindex` header was added by hand to the build's `_headers`. The live push needed its own script to strip it again. | One missed step would have de-indexed the live site. | `apache.mjs --noindex` adds it for staging. Without the flag, any `noindex` in `_headers` is dropped, so a live export is always indexable. |
| 4 | WordPress security plugins leave a `.user.ini` in the web root. | Readable server settings once the old `.htaccess` is replaced. | The generated `.htaccess` always denies `.user.ini`. |
| 5 | Forms were pointed at a Formspree placeholder, and the owner had no Formspree account. | Contact forms that silently send nowhere. | `apache.mjs` lists every page whose form still posts to the placeholder. On this run the forms went to a small PHP mailer with a honeypot on the same host. |
| 6 | Buttons that only worked through WordPress JavaScript (`#` links, Elementor popups, a chat widget whose script was gone). | 104 dead links across all 27 crawled pages. | `fidelity-report.json` now has `deadLinks` (per page), and the run prints the total. |
| 7 | The build sat on an exFAT drive, where every file is mode 0700 and modification times are unreliable. | Apache answered 403, and rsync re-sent unchanged files. | Deploy with `rsync --chmod=Du=rwx,Dgo=rx,Fu=rw,Fgo=r --checksum` (see the [deploy guide](deploy-shared-hosting.md)). |
| 8 | macOS writes `._*` files next to every file on non-Apple drives. | Junk files served from the web root. | The export skips them. Set `COPYFILE_DISABLE=1` when zipping. |
| 9 | Browser tests filled the system disk with temporary files. | Tests and builds failed with "no space left". | Point `TMPDIR` at the work drive for long runs. |
| 10 | The live WordPress site took over 5 minutes to render a page in a headless browser. | No side-by-side screenshots against live. | Compare against the crawl's saved HTML instead of live WordPress. |
| 11 | The static folders now sit in the same web root as WordPress and take priority over it. | Rollback is **not** "restore the old `.htaccess`": the new folders would still answer. | Every live push writes its file list to a log. A full rollback means removing those folders, or a host-side restore. |
| 12 | The old web root held malicious PHP in an unused subfolder, left over from an earlier compromise. | Moving to static does not remove it. It is still reachable. | Scan the old web root before cutover and report what you find to the owner (see the deploy guide). |
| 13 | The crawl stopped mid-way when the site stopped answering, and slow pages timed out mid-body. | Restarting meant crawling again from the start. | Fixed during the run: the crawl pauses and resumes from a checkpoint, and body timeouts are retried. |
| 14 | The domain checker plugin depended on rdap.org, which rate-limited it and lacked some TLDs. | Wrong "available" answers. | Fixed during the run: it asks each registry's RDAP server from the IANA list, falls back to WHOIS, and retries on 429. |

![Paced live verify](img/pacing.svg)

## What worked well

- **Deterministic URL handling.** Every one of the 312 baseline URLs was decided by
  a script, not by the model. The same baseline was checked on every build, on
  staging and on live.
- **Fidelity mode.** Keeping each page's rendered WordPress HTML, with its theme,
  layout and animations, is what made the move invisible to visitors. The plain
  Astro theme would have been a redesign.
- **One `.htaccess` from the same rules.** The Cloudflare rules (`_redirects`, edge
  rules, `_headers`) stayed the source of truth. The Apache export passed the same
  live verify as Cloudflare Pages would have.
- **Staging on the same account.** Pushing to a staging subdomain first caught
  every hosting problem (permissions, PHP routing, the firewall) before live.
- **Locked deploy keys.** Each SSH key could write to one folder only: no shell, no
  reads and no deletes. Asking Claude Code to "push it" could never touch anything
  outside the site.
- **Never-delete pushes with a dry run.** The live push sent exactly the files the
  dry run listed. WordPress stayed in place underneath as a fallback.

## Checklist for your own run

1. Take a full backup first: the database dump and the whole web root.
2. Run `extract` with a polite `--rate-ms`. Re-run it to resume if it pauses.
3. Decide each unknown plugin with `classify --decide`.
4. `generate`, then `fidelity` if the look must not change.
5. Read `generate-report.json` (blocking TODOs) and `fidelity-report.json` (`failed` assets, `deadLinks`).
6. Wire up every form. The export warns about placeholder forms.
7. Export a staging copy with `apache.mjs --noindex`, push it, and run the paced live verify.
8. Export the live copy without `--noindex`, do a dry run, get the owner's OK, then push.
9. Spot-check live, then run the full paced verify: `--gap-ms 3000`.
10. Keep the push logs. They are your rollback list.
