// Domain availability (replaces the
// web-domain-checker WordPress plugin). GET /api/domain-check?domain=example.co.za
// -> { domain, available } | { error }.
// .za names: the ZACR registry has no RDAP service, so its WHOIS server is asked over TCP.
// Everything else: RDAP via rdap.org (404 = not registered).

const NAME = /^(?=.{3,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

async function zaWhois(domain) {
  const { connect } = await import('cloudflare:sockets');
  const socket = connect({ hostname: 'whois.registry.net.za', port: 43 });
  const writer = socket.writable.getWriter();
  await writer.write(new TextEncoder().encode(`${domain}\r\n`));
  let text = '';
  const reader = socket.readable.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    text += new TextDecoder().decode(value);
  }
  await socket.close();
  return text;
}

export async function onRequestGet(context) {
  const raw = new URL(context.request.url).searchParams.get('domain') || '';
  const domain = raw.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
  if (!NAME.test(domain)) return json({ error: 'Enter a domain name such as example.co.za' }, 400);

  try {
    if (domain.endsWith('.za')) {
      const text = await (context.whois ?? zaWhois)(domain); // context.whois: test hook
      if (/^\s*Available/m.test(text) || /No information was found/i.test(text)) return json({ domain, available: true });
      if (/Domain Name:/i.test(text)) return json({ domain, available: false });
      return json({ error: 'The .za registry did not give a clear answer; try again shortly.' }, 502);
    }
    const res = await fetch(`https://rdap.org/domain/${domain}`, { headers: { accept: 'application/rdap+json' }, redirect: 'follow' });
    if (res.status === 200) return json({ domain, available: false });
    if (res.status === 404) {
      const body = await res.json().catch(() => ({}));
      if (/No RDAP service/i.test(body.title || '')) return json({ error: `We can't check .${domain.split('.').pop()} names automatically; contact us.` }, 502);
      return json({ domain, available: true });
    }
    return json({ error: 'The registry lookup failed; try again shortly.' }, 502);
  } catch {
    return json({ error: 'The registry lookup failed; try again shortly.' }, 502);
  }
}
