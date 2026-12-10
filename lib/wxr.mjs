// Parses a WordPress WXR export into plain objects for the inventory.
//
// Privacy: user and commenter emails, commenter IPs and commenter URLs are
// never copied out. Authors keep only their public display name. Only
// approved, regular comments are kept.

import { XMLParser } from 'fast-xml-parser';

const ARRAYS = new Set([
  'rss.channel.item',
  'rss.channel.wp:author',
  'rss.channel.wp:category',
  'rss.channel.wp:tag',
  'rss.channel.wp:term',
  'rss.channel.item.category',
  'rss.channel.item.wp:postmeta',
  'rss.channel.item.wp:comment',
]);

// Postmeta worth keeping: SEO hints (the crawl is the source of truth; these
// are hints only) and markers used to detect page builders.
const META_KEEP = new Set([
  '_yoast_wpseo_title', '_yoast_wpseo_metadesc', '_yoast_wpseo_canonical',
  '_yoast_wpseo_meta-robots-noindex', 'rank_math_title', 'rank_math_description',
  'rank_math_canonical_url', 'rank_math_robots', '_wp_page_template',
  '_thumbnail_id', '_wp_attached_file', '_elementor_edit_mode',
  '_et_pb_use_builder', '_wpb_vc_js_status',
]);

// Content types that are never public pages: WordPress internals and common
// plugin internals (templates, popups, form definitions). Unknown custom types
// are handled by urlmap: they become pages only if they were crawled live.
export const INTERNAL_TYPES = new Set([
  'nav_menu_item', 'revision', 'wp_template', 'wp_template_part', 'wp_global_styles', 'wp_navigation',
  'wp_font_family', 'wp_font_face', 'custom_css', 'customize_changeset', 'oembed_cache', 'user_request', 'wp_block',
  'elementor_library', 'elementor_font', 'elementor_icons', 'elementor_snippet', 'elementor-hf',
  'popup', 'popup_theme', 'popupbuilder', 'wpcf7_contact_form', 'wpforms', 'wpforms-log', 'mc4wp-form',
  'acf-field-group', 'acf-field', 'shop_order', 'scheduled-action', 'cmplz-dataleak', 'cmplz-processing',
  'depicter_document', 'smart_slider', 'omapi', 'maxbutton',
]);

const text = (v) => (v === undefined || v === null ? '' : String(v)).trim();
const asArray = (v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

export function pathOf(link) {
  if (!link) return null;
  try {
    const u = new URL(link);
    return u.pathname + u.search;
  } catch {
    return null;
  }
}

export function detectBuilder(meta, content) {
  if (meta._elementor_edit_mode === 'builder' || meta._elementor_data !== undefined) return 'elementor';
  if (meta._et_pb_use_builder === 'on') return 'divi';
  if (meta._wpb_vc_js_status === 'true' || /\[vc_row[\s\]]/.test(content)) return 'wpbakery';
  return null;
}

export function parseWxr(xml) {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@',
    parseTagValue: false,
    trimValues: false,
    isArray: (_name, jpath) => ARRAYS.has(jpath),
  });
  const doc = parser.parse(xml);
  const channel = doc?.rss?.channel;
  if (!channel) throw new Error('not a WordPress export: missing <rss><channel>');
  if (!channel['wp:wxr_version']) throw new Error('not a WordPress export: missing <wp:wxr_version>');

  const authors = asArray(channel['wp:author']).map((a) => ({
    login: text(a['wp:author_login']),
    displayName: text(a['wp:author_display_name']) || text(a['wp:author_login']),
  }));
  const displayNameByLogin = new Map(authors.map((a) => [a.login, a.displayName]));

  const items = asArray(channel.item).map((it) => {
    const rawMeta = {};
    for (const m of asArray(it['wp:postmeta'])) rawMeta[text(m['wp:meta_key'])] = text(m['wp:meta_value']);
    const content = String(it['content:encoded'] ?? '');
    const meta = {};
    for (const [k, v] of Object.entries(rawMeta)) if (META_KEEP.has(k)) meta[k] = v;

    const comments = asArray(it['wp:comment'])
      .filter((c) => text(c['wp:comment_approved']) === '1')
      .filter((c) => ['', 'comment'].includes(text(c['wp:comment_type'])))
      .map((c) => ({
        id: text(c['wp:comment_id']),
        parent: text(c['wp:comment_parent']) || '0',
        author: text(c['wp:comment_author']),
        date: text(c['wp:comment_date']),
        content: text(c['wp:comment_content']),
      }));

    const link = text(it.link);
    return {
      id: text(it['wp:post_id']),
      type: text(it['wp:post_type']),
      status: text(it['wp:status']),
      slug: text(it['wp:post_name']),
      title: text(it.title),
      link,
      path: pathOf(link),
      date: text(it['wp:post_date']),
      modified: text(it['wp:post_modified']),
      parent: text(it['wp:post_parent']) || '0',
      menuOrder: Number(text(it['wp:menu_order']) || 0),
      author: displayNameByLogin.get(text(it['dc:creator'])) ?? text(it['dc:creator']),
      content,
      excerpt: String(it['excerpt:encoded'] ?? ''),
      terms: asArray(it.category).map((c) => ({
        taxonomy: c['@domain'] ?? 'category',
        slug: c['@nicename'] ?? '',
        name: text(c['#text'] ?? c),
      })),
      meta,
      builder: detectBuilder(rawMeta, content),
      attachmentUrl: text(it['wp:attachment_url']) || undefined,
      comments,
    };
  });

  return {
    site: {
      title: text(channel.title),
      link: text(channel.link),
      baseSiteUrl: text(channel['wp:base_site_url']),
      baseBlogUrl: text(channel['wp:base_blog_url']),
      language: text(channel.language),
      wxrVersion: text(channel['wp:wxr_version']),
    },
    authors: authors.map(({ displayName }) => ({ displayName })),
    items,
  };
}
