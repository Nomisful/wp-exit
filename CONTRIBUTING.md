# Contributing to wp-exit

wp-exit is MIT licensed and open to contributions. It is maintained by
[Nomisful](https://github.com/Nomisful) in collaboration with
[Simon Banda](https://github.com/simonbanda).

## Good first contributions

- **A migration report.** You ran wp-exit on a real site? Open an issue with what broke
  and what you did about it. Leave out the client's domain and any keys. The
  [case study](docs/case-study.md) shows the level of detail that helps.
- **Plugin decisions.** Add plugins you met to `plugin-map.json` with their outcome and a one-line reason.
- **Hosts.** Notes or fixes for hosts other than Cloudflare Pages and Apache.

## Rules for code changes

- Every change to URLs, redirects or SEO stays deterministic: done by a script and covered by a test.
- Run `npm test` before you open a pull request. Node 20 or newer.
- New behaviour gets a test that fails without the change.
- Never commit client data: exports, crawls, `.wp-exit-work/`, keys, `.env` files or real domains in fixtures.

## Support

wp-exit is free. If it saved you a migration, you can
[buy us a coffee](https://buymeacoffee.com/nomisful).
