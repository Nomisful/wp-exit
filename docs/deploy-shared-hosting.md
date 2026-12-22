# Deploying to Apache/PHP shared hosting

wp-exit builds for Cloudflare Pages by default. `scripts/apache.mjs` turns the same
build into a folder any Apache + PHP host can serve. This guide is the setup that
worked on the first production run (see the [case study](case-study.md)). Replace
every `<placeholder>`.

## 1. Export

```bash
npm run build                                                          # in the site repo
node scripts/apache.mjs --site ../client-site --out ../export-staging --noindex
node scripts/apache.mjs --site ../client-site --out ../export-live
```

- The staging export sends `X-Robots-Tag: noindex` on every response. The live export
  never does, even if `_headers` has it.
- Watch for the placeholder-form warning. Every listed page has a form that sends nowhere.
- If the site uses the domain checker, `api/domain-check.php` is included.

## 2. A deploy key that can only write to one folder

Make a key per target (staging and live), each without a passphrase, for scripted pushes:

```bash
ssh-keygen -t ed25519 -f ~/.ssh/<site>_staging_deploy -C "<site> staging deploy"
```

On the server, lock it in `~/.ssh/authorized_keys` with `rrsync` (it ships with rsync):

```
command="/usr/bin/rrsync -wo -no-del -munge <absolute path to the staging folder>",restrict ssh-ed25519 AAAA... <site> staging deploy
```

- `-wo`: write only. The key cannot read files back.
- `-no-del`: the key cannot delete anything.
- `-munge`: symlinks cannot point outside the folder.
- `restrict`: no shell, no port forwarding, no agent.

Staging and live often share one hosting account. With these locks, a staging key
can never touch the live site, and neither key can delete WordPress.

## 3. Push

```bash
COPYFILE_DISABLE=1 rsync -rlt --checksum --itemize-changes \
  --chmod=Du=rwx,Dgo=rx,Fu=rw,Fgo=r \
  --exclude='._*' --exclude='.DS_Store' \
  -e "ssh -p <port> -o BatchMode=yes -o IdentitiesOnly=yes -i ~/.ssh/<site>_staging_deploy" \
  ../export-staging/ <user>@<host>:./ | tee push-$(date +%Y%m%d-%H%M%S).log
```

- `--checksum`: send only files whose content changed. Drives like exFAT have
  unreliable modification times.
- `--chmod`: files copied from exFAT or some USB drives are mode 0700, and Apache then answers 403.
- No `--delete`. Old WordPress files stay in place underneath.
- For live, run it with `-n` (dry run) first. Read the list, get the owner's OK, then run it for real with the live key.
- Keep every log. A live push log is your rollback list.

## 4. Verify without getting blocked

Shared hosts often block an IP that triggers a burst of redirects. On the first run
the block came after 76 redirects in about 80 seconds, and it covered SSH and FTP too.

```bash
# quick, after every push: a few pages and one old URL, a few seconds apart
for u in / /contact/ /old-page/; do curl -sI "https://<staging host>$u" | head -1; sleep 3; done
# full: every baseline URL, every 410 probe (285 redirects took about 15 minutes)
node scripts/verify.mjs --target https://<live host> --mode guard --gap-ms 3000 --timeout-ms 300000
```

`--gap-ms` spaces every request the check makes, so `--concurrency` no longer
matters for the host.

## 5. Before the live cutover

- **Backups:** the database dump and the whole web root, checked complete. Note how
  long your host keeps its own restore points.
- **Scan the old web root** for PHP that should not be there. Look for obfuscated
  code (`eval(`, `base64_decode(`, `gzinflate(`, long encoded strings) in folders no
  site uses. A static move does not remove it. Report it to the owner instead of
  deleting it yourself.
- **Settings files:** the generated `.htaccess` already denies `.user.ini`. Copy any
  other deny rules your old `.htaccess` had that still apply.
- **Rollback plan:** the new static folders take priority over WordPress in the same
  web root. Restoring the old `.htaccess` is not enough. Remove the folders listed in
  the push log, or use the host's restore.
