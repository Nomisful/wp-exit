// WordPress content -> Markdown (design: "Content and media handling").
//
// Deterministic. Block comments are stripped, known shortcodes are mapped,
// unknown shortcodes become visible TODO markers that block handoff, and
// structures Markdown can't express (tables, embeds, forms, layout blocks)
// are kept as raw HTML, which Astro renders inside Markdown.

import TurndownService from 'turndown';
import { parse } from 'node-html-parser';

export const TODO_MARKER = 'WP-EXIT TODO';
export const FORM_MARKER = 'WP-EXIT FORM';
const KEEP_BLOCK_CLASSES = /\b(wp-block-(columns|buttons|group|cover|media-text|embed)|wp-gallery|wp-exit-form)\b/;
const MAIN_SELECTORS = ['main .entry-content', 'article .entry-content', '.entry-content', 'main', 'article', '#content', '.site-content', 'body'];
const FORM_SHORTCODES = new Set(['contact-form-7', 'wpforms']);

export function stripBlockComments(html) {
  return html.replace(/<!--\s*\/?wp:[\s\S]*?-->/g, '');
}

export function parseShortcodeAttrs(text = '') {
  const attrs = {};
  const re = /([a-z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))/gi;
  let m;
  while ((m = re.exec(text))) attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4];
  return attrs;
}

// Shortcodes look like [name attrs] or [/name]. Names must start with a
// letter so footnotes like [1] are left alone.
const SHORTCODE = /\[(\/?)([a-z][a-z0-9_-]*)((?:\s[^\]]*)?)\]/gi;

export function replaceShortcodes(html, { attachmentsById = new Map() } = {}) {
  const forms = [];
  const todos = [];
  const out = html.replace(SHORTCODE, (raw, closing, nameRaw, attrText) => {
    const name = nameRaw.toLowerCase();
    if (closing) {
      if (FORM_SHORTCODES.has(name) || name === 'gallery') return '';
      todos.push(raw);
      return `<!-- ${TODO_MARKER}: ${raw} -->`;
    }
    const attrs = parseShortcodeAttrs(attrText);
    if (FORM_SHORTCODES.has(name)) {
      const ref = `${name}:${attrs.id ?? '?'}`;
      forms.push({ ref, attrs });
      return `<div class="wp-exit-form" data-wp-exit-form="${ref}"><!-- ${FORM_MARKER}: ${ref}; wire to Formspree --></div>`;
    }
    if (name === 'gallery') {
      const ids = (attrs.ids ?? '').split(',').map((x) => x.trim()).filter(Boolean);
      const imgs = ids.map((id) => attachmentsById.get(id)).filter((a) => a?.attachmentUrl);
      if (!ids.length || imgs.length !== ids.length) {
        todos.push(raw);
        return `<!-- ${TODO_MARKER}: ${raw} (gallery images not found in the export) -->`;
      }
      const figures = imgs.map((a) => `<img src="${a.attachmentUrl}" alt="${escapeAttr(a.title)}" loading="lazy">`).join('');
      return `<div class="wp-gallery">${figures}</div>`;
    }
    todos.push(raw);
    return `<!-- ${TODO_MARKER}: ${raw} -->`;
  });
  return { html: out, forms, todos };
}

function escapeAttr(s = '') {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

// Content area of a rendered page, for page-builder pages and the homepage.
export function mainRegion(html) {
  const root = parse(html);
  root.querySelectorAll('script, style, noscript, header.site-header, footer.site-footer, nav').forEach((n) => n.remove());
  for (const sel of MAIN_SELECTORS) {
    const el = root.querySelector(sel);
    if (el && el.innerHTML.trim()) return el.innerHTML.trim();
  }
  return '';
}

let turndown;
function converter() {
  if (turndown) return turndown;
  turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-', emDelimiter: '*' });
  turndown.keep(['table', 'iframe', 'video', 'audio', 'form', 'figure']);
  turndown.addRule('keepLayoutBlocks', {
    filter: (node) => node.nodeName === 'DIV' && KEEP_BLOCK_CLASSES.test(node.getAttribute('class') || ''),
    replacement: (_content, node) => `\n\n${node.outerHTML}\n\n`,
  });
  return turndown;
}

// Turndown drops HTML comments, so markers are swapped for tokens and restored.
export function htmlToMarkdown(html) {
  const markers = [];
  const tokenized = html.replace(/<!--\s*(WP-EXIT [^>]*?)\s*-->/g, (_m, text) => {
    markers.push(`<!-- ${text} -->`);
    return `<p>WPEXITMARKER${markers.length - 1}X</p>`;
  });
  let md = converter().turndown(tokenized);
  md = md.replace(/WPEXITMARKER(\d+)X/g, (_m, i) => markers[Number(i)]);
  return md.replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

export function convertContent(html, opts = {}) {
  const { html: withCodes, forms, todos } = replaceShortcodes(stripBlockComments(html), opts);
  return { markdown: htmlToMarkdown(withCodes), forms, todos };
}

// ---- media ----

const UPLOADS = /(?:(?:https?:)?\/\/([a-z0-9.:-]+))?(\/wp-content\/uploads\/[^\s"'()<>\\]+)/gi;

// Paths under /wp-content/uploads/ referenced from our own hosts, and images hotlinked elsewhere.
export function collectMedia(html, ownHosts) {
  const paths = new Set();
  let m;
  UPLOADS.lastIndex = 0;
  while ((m = UPLOADS.exec(html))) {
    const host = m[1]?.toLowerCase();
    if (!host || ownHosts.includes(host)) paths.add(decodeURI(m[2]).replace(/[.,;]+$/, ''));
  }
  const hotlinks = [];
  const root = parse(html);
  for (const img of root.querySelectorAll('img[src]')) {
    try {
      const u = new URL(img.getAttribute('src'), 'https://own.invalid');
      if (u.hostname !== 'own.invalid' && !ownHosts.includes(u.host.toLowerCase())) hotlinks.push(u.href);
    } catch { /* ignore */ }
  }
  return { paths: [...paths].sort(), hotlinks };
}

export function rewriteMediaUrls(text, ownHosts) {
  return text.replace(UPLOADS, (all, host, path) => (!host || ownHosts.includes(host.toLowerCase()) ? path : all));
}
