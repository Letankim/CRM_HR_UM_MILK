const HTML_ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtmlText(raw: unknown): string {
  return String(raw ?? '').replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch] ?? ch);
}

const BLOCK_DANGEROUS_TAGS_RE =
  /<\s*(script|iframe|object|embed|svg|math|style|noscript|template)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi;
const ORPHAN_DANGEROUS_TAGS_RE =
  /<\s*\/?\s*(script|iframe|object|embed|svg|math|style|noscript|template|form|input|button|textarea|select|option|meta|link|base)\b[^>]*>/gi;
const COMMENT_RE = /<!--[\s\S]*?-->/g;
const EVENT_HANDLER_RE = /[\s/]+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,[a-z0-9+/=\s]+$/i;
const URL_ATTR_RE =
  /([\s/]+(?:href|src|srcset|poster|background|data|xlink:href|action|formaction)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
const STYLE_ATTR_RE = /\s+style\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;

function isSafeHtmlUrl(rawUrl: string): boolean {
  const cleaned = rawUrl.replace(/[\u0000-\u0020\u007f]+/g, '').trim();
  if (!cleaned) return true;
  if (cleaned.startsWith('#') || (cleaned.startsWith('/') && !cleaned.startsWith('//')) || cleaned.startsWith('./') || cleaned.startsWith('../')) {
    return true;
  }
  const lower = cleaned.toLowerCase();
  if (lower.startsWith('http://') || lower.startsWith('https://') || lower.startsWith('mailto:') || lower.startsWith('tel:')) {
    return true;
  }
  return SAFE_DATA_IMAGE_RE.test(cleaned);
}

/**
 * Làm sạch HTML nội dung truyền thông/thông báo trước khi render:
 * loại bỏ toàn bộ thẻ nguy hiểm (script/iframe/svg/style/form), event handler `on*`,
 * URL giao thức `javascript:`/`vbscript:`/`data:text/html` và biểu thức CSS nguy hiểm.
 */
export function sanitizeRichHtml(raw: unknown): string {
  let html = String(raw ?? '');
  if (!html.trim()) return '';
  html = html.replace(COMMENT_RE, '');
  let prev = '';
  for (let i = 0; i < 12 && html !== prev; i++) {
    prev = html;
    html = html.replace(BLOCK_DANGEROUS_TAGS_RE, '');
    html = html.replace(ORPHAN_DANGEROUS_TAGS_RE, '');
    html = html.replace(EVENT_HANDLER_RE, '');
  }
  html = html.replace(URL_ATTR_RE, (_m, prefix: string, q1?: string, q2?: string, q3?: string) => {
    const val = q1 ?? q2 ?? q3 ?? '';
    return isSafeHtmlUrl(val) ? `${prefix}"${escapeHtmlText(val)}"` : `${prefix}"#"`;
  });
  html = html.replace(STYLE_ATTR_RE, (full, q1?: string, q2?: string) => {
    const val = (q1 ?? q2 ?? '').replace(/\/\*[\s\S]*?\*\//g, '');
    if (/(?:expression|behavior|-moz-binding|javascript:|vbscript:|@import|url\s*\()/i.test(val)) return '';
    return full;
  });
  return html;
}
