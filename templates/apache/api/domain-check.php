<?php
// Domain availability for Apache/PHP hosts: the same contract as the Cloudflare Function
// templates/fidelity/functions/api/domain-check.js.
// GET /api/domain-check?domain=example.co.za -> { domain, available } | { error }
// GET /api/domain-check?list=1              -> { tlds: [...] } every extension we can look up
// .za names: the ZACR registry has no RDAP service, so its WHOIS server is asked over TCP.
// Other TLDs: RDAP at the registry IANA lists for the TLD (404 = not registered); TLDs
// without RDAP fall back to the WHOIS server IANA names for them.

header('Content-Type: application/json');
header('Cache-Control: no-store');

function reply($body, $status = 200) {
  http_response_code($status);
  echo json_encode($body);
  exit;
}

function http_get($url, $accept) {
  $ch = curl_init($url);
  curl_setopt_array($ch, [
    CURLOPT_RETURNTRANSFER => true, CURLOPT_FOLLOWLOCATION => true, CURLOPT_MAXREDIRS => 5,
    CURLOPT_TIMEOUT => 15, CURLOPT_HTTPHEADER => ["Accept: $accept"], CURLOPT_USERAGENT => 'domain-check/1.0',
  ]);
  $body = curl_exec($ch);
  // Some registries (Verisign) cut TLS short after a 404; the status line still arrived.
  $status = curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
  if (curl_errno($ch) && $status !== 404) $status = 0;
  curl_close($ch);
  return [$status, $body];
}

// IANA files change rarely; cache them for a day.
function iana_file($url, $name) {
  $cache = sys_get_temp_dir() . "/iana-$name";
  if (is_file($cache) && time() - filemtime($cache) < 86400) return file_get_contents($cache);
  [$status, $body] = http_get($url, '*/*');
  if ($status !== 200) throw new Exception("IANA $name HTTP $status");
  @file_put_contents($cache, $body);
  return $body;
}

function rdap_base($tld) {
  $json = iana_file('https://data.iana.org/rdap/dns.json', 'rdap-dns.json');
  foreach (json_decode($json, true)['services'] ?? [] as [$tlds, $urls]) {
    if (!in_array($tld, $tlds, true)) continue;
    foreach ($urls as $u) if (strpos($u, 'https:') === 0) return $u;
    return $urls[0] ?? null;
  }
  return null;
}

function whois($server, $query) {
  $fp = @fsockopen($server, 43, $errno, $errstr, 10);
  if (!$fp) throw new Exception("whois: $errstr");
  stream_set_timeout($fp, 10);
  fwrite($fp, "$query\r\n");
  $text = stream_get_contents($fp);
  fclose($fp);
  return $text;
}

function za_whois($domain) { return whois('whois.registry.net.za', $domain); }

// The WHOIS server for a TLD without RDAP, as IANA's root WHOIS reports it (cached per TLD).
function whois_server($tld) {
  $cache = sys_get_temp_dir() . "/iana-whois-$tld";
  if (is_file($cache) && time() - filemtime($cache) < 86400 * 7) return file_get_contents($cache);
  $server = preg_match('/^whois:\s*(\S+)/mi', whois('whois.iana.org', $tld), $m) ? $m[1] : '';
  @file_put_contents($cache, $server);
  return $server;
}

// Registries word "not registered" differently; these cover the common replies.
function whois_available($text) {
  if (preg_match('/creat(ed|ion date)\s*:|registered\s*:|registrar\s*:|status:\s*(connect|active|registered|ok)\b/i', $text)) return false;
  if (preg_match('/no match|not found|no data found|no entries found|no object found|object does not exist|status:\s*(free|available)|is (free|available)/i', $text)) return true;
  return null;
}

if (isset($_GET['list'])) {
  try {
    $tlds = [];
    foreach (explode("\n", iana_file('https://data.iana.org/TLD/tlds-alpha-by-domain.txt', 'tlds.txt')) as $line) {
      $t = strtolower(trim($line));
      if ($t !== '' && $t[0] !== '#' && strpos($t, 'xn--') !== 0 && $t !== 'za') $tlds[] = $t;
    }
    header('Cache-Control: public, max-age=86400');
    reply(['tlds' => array_merge(['co.za', 'org.za', 'net.za', 'web.za'], $tlds)]);
  } catch (Exception $e) {
    reply(['error' => 'The extension list is unavailable; try again shortly.'], 502);
  }
}

$raw = $_GET['domain'] ?? '';
$domain = preg_replace(['#^https?://#', '#^www\.#', '#/.*$#'], '', strtolower(trim($raw)));
if (!preg_match('/^(?=.{3,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/', $domain)) {
  reply(['error' => 'Enter a domain name such as example.co.za'], 400);
}
$tld = substr(strrchr($domain, '.'), 1);

try {
  if ($tld === 'za') {
    $text = za_whois($domain);
    if (preg_match('/^\s*Available/m', $text) || stripos($text, 'No information was found') !== false) reply(['domain' => $domain, 'available' => true]);
    if (stripos($text, 'Domain Name:') !== false) reply(['domain' => $domain, 'available' => false]);
    reply(['error' => 'The .za registry did not give a clear answer; try again shortly.'], 502);
  }
  $base = rdap_base($tld);
  if (!$base) {
    $server = whois_server($tld);
    $available = $server ? whois_available(whois($server, $domain)) : null;
    if ($available === null) reply(['error' => "We can't check .$tld names automatically; contact us."], 502);
    reply(['domain' => $domain, 'available' => $available]);
  }
  [$status] = http_get(rtrim($base, '/') . "/domain/$domain", 'application/rdap+json');
  if ($status === 429) { sleep(2); [$status] = http_get(rtrim($base, '/') . "/domain/$domain", 'application/rdap+json'); }
  if ($status === 200) reply(['domain' => $domain, 'available' => false]);
  if ($status === 404) reply(['domain' => $domain, 'available' => true]);
  // RDAP refused or rate-limited us (e.g. 429): ask the registry's WHOIS instead.
  $server = whois_server($tld);
  $available = $server ? whois_available(whois($server, $domain)) : null;
  if ($available !== null) reply(['domain' => $domain, 'available' => $available]);
  reply(['error' => 'The registry lookup failed; try again shortly.'], 502);
} catch (Exception $e) {
  reply(['error' => 'The registry lookup failed; try again shortly.'], 502);
}
