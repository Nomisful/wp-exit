import { getCollection } from 'astro:content';
import site from '../site.json';

const esc = (s) => String(s ?? '').replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]);
const toDate = (d) => (d ? new Date(`${d.replace(' ', 'T')}Z`) : null);

export async function GET() {
  const posts = (await getCollection('posts'))
    .sort((a, b) => (b.data.date ?? '').localeCompare(a.data.date ?? ''))
    .slice(0, 20);
  const items = posts.map((p) => {
    const link = new URL(p.data.path, site.productionOrigin).href;
    const date = toDate(p.data.date);
    return `<item><title>${esc(p.data.title)}</title><link>${esc(link)}</link><guid>${esc(link)}</guid>` +
      `${date && !isNaN(date) ? `<pubDate>${date.toUTCString()}</pubDate>` : ''}</item>`;
  }).join('');
  const xml = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>${esc(site.title)}</title>` +
    `<link>${esc(site.productionOrigin)}/</link><description>${esc(site.title)}</description>${items}</channel></rss>`;
  return new Response(xml, { headers: { 'content-type': 'application/rss+xml; charset=utf-8' } });
}
