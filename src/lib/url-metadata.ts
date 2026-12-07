import { isBlockedTitle } from "@/lib/link-utils";

/** Decode HTML entities like &quot; &amp; &#39; etc. */
function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&[lr]squo;/g, "'")
    .replace(/&[lr]dquo;/g, '"')
    .replace(/&mdash;/g, "—")
    .replace(/&ndash;/g, "–")
    .replace(/&hellip;/g, "…")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

const USER_AGENT = "Mozilla/5.0 (compatible; SnapshotBuilder/1.0)";

// One <meta> tag; a quoted value may contain ">". Each alternative starts with a different
// character, so this scans in linear time.
const META_TAG = /<meta\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
const ATTR = /([^\s=/>"']+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/g;

function metaContent(html: string, attr: "property" | "name", key: string): string | null {
  // Isolate each tag first, then read its attributes. A single regex that spans the
  // attributes (the old approach) backtracks badly on big one-line pages: nikkei.com
  // articles (340 KB on one line) took ~50 s of CPU and hung "Add Links" in production.
  // Values keep their own quote kind: "Micron's $4.5 billion…" doesn't stop at the apostrophe.
  for (const tag of html.match(META_TAG) ?? []) {
    const attrs: Record<string, string> = {};
    ATTR.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = ATTR.exec(tag))) {
      attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? "";
    }
    if (attrs[attr]?.toLowerCase() === key.toLowerCase() && attrs.content) {
      return attrs.content;
    }
  }
  return null;
}

async function fetchHtml(url: string): Promise<string | null> {
  const res = await fetch(url, {
    headers: { "User-Agent": USER_AGENT, Accept: "text/html" },
    signal: AbortSignal.timeout(8000),
  });
  return res.ok ? await res.text() : null;
}

/**
 * Fetches basic metadata (title, description) from a URL.
 * Falls back gracefully (null title → the UI shows the URL) if the page blocks scraping.
 */
export async function fetchUrlMetadata(
  url: string
): Promise<{ title: string | null; description: string | null }> {
  try {
    const html = await fetchHtml(url);
    if (!html) return { title: null, description: null };

    // og:title / citation_title are the clean headline (no " | Site name" suffix).
    const candidates = [
      metaContent(html, "property", "og:title"),
      metaContent(html, "name", "citation_title"),
      metaContent(html, "name", "twitter:title"),
      html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1] ?? null,
    ]
      .filter((t): t is string => !!t)
      .map((t) => decodeHtmlEntities(t.trim()));
    const title = candidates.find((t) => !isBlockedTitle(t)) ?? null;

    const description =
      // og:description is the article summary; some sites put a teaser in <meta name="description">.
      metaContent(html, "property", "og:description") ?? metaContent(html, "name", "description");

    return {
      title,
      // A challenge page's description is junk too.
      description: title && description ? decodeHtmlEntities(description) : null,
    };
  } catch {
    // Network error, timeout, or blocked. Fall back silently.
    return { title: null, description: null };
  }
}
