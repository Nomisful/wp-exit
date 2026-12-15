<?php
// Domain availability for Apache/PHP hosts: the same contract as the Cloudflare Function
// templates/fidelity/functions/api/domain-check.js.
// GET /api/domain-check?domain=example.co.za -> { domain, available } | { error }
// .za names: the ZACR registry has no RDAP service, so its WHOIS server is asked over TCP.
// Everything else: RDAP at the registry IANA lists for the TLD (404 = not registered).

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

function rdap_base($tld) {
  // IANA's bootstrap list changes rarely; cache it for a day.
  $cache = sys_get_temp_dir() . '/iana-rdap-dns.json';
  if (is_file($cache) && time() - filemtime($cache) < 86400) $json = file_get_contents($cache);
  else {
    [$status, $json] = http_get('https://data.iana.org/rdap/dns.json', 'application/json');
    if ($status !== 200) throw new Exception("IANA bootstrap HTTP $status");
    @file_put_contents($cache, $json);
  }
  foreach (json_decode($json, true)['services'] ?? [] as [$tlds, $urls]) {
    if (!in_array($tld, $tlds, true)) continue;
    foreach ($urls as $u) if (strpos($u, 'https:') === 0) return $u;
    return $urls[0] ?? null;
  }
  return null;
}

function za_whois($domain) {
  $fp = @fsockopen('whois.registry.net.za', 43, $errno, $errstr, 10);
  if (!$fp) throw new Exception("whois: $errstr");
  stream_set_timeout($fp, 10);
  fwrite($fp, "$domain\r\n");
  $text = stream_get_contents($fp);
  fclose($fp);
  return $text;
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
  if (!$base) reply(['error' => "We can't check .$tld names automatically; contact us."], 502);
  [$status] = http_get(rtrim($base, '/') . "/domain/$domain", 'application/rdap+json');
  if ($status === 200) reply(['domain' => $domain, 'available' => false]);
  if ($status === 404) reply(['domain' => $domain, 'available' => true]);
  reply(['error' => 'The registry lookup failed; try again shortly.'], 502);
} catch (Exception $e) {
  reply(['error' => 'The registry lookup failed; try again shortly.'], 502);
}
