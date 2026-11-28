/**
 * "Write it for me" from a web page: the customer pastes an address (an article, a blog post, a product page) and we
 * read its title, its main text and its picture. The address is the customer's, so the fetch is the dangerous part:
 * it goes through Site Scan's safe fetch (../sitescan/http.ts makeSafeFetch) — http/https on 80/443 only, no
 * credentials, the host is resolved first and refused unless EVERY address is public (no loopback, private,
 * link-local or metadata ranges), the checked address is pinned into the socket (no second lookup to rebind), each
 * redirect is checked the same way (3 at most), 10 seconds, 2 MB. Only HTML is read; nothing is executed.
 * No AI here: ./writer.ts hands the text to the model as untrusted material.
 */
import { load } from "cheerio";
import { makeSafeFetch, type PageResponse } from "../sitescan/http";
import { publicMediaUrl } from "../../shared/social";
import { SocialError } from "./client";

export const SOURCE_MAX_BYTES = 2_000_000;
export const SOURCE_MAX_REDIRECTS = 3;
/** How much of a page's text is kept (and sent on): enough for a long article's substance. */
export const SOURCE_MAX_CHARS = 12_000;
export const SOURCE_MIN_CHARS = 200;

export type SourcePage = { url: string; title: string; text: string; image: string | null };
export type SafeFetch = (url: string) => Promise<PageResponse>;
/** Tests swap the fetch (a fake resolver and transport inside makeSafeFetch): the real network is never touched there. */
export const sourceDeps: { fetch: SafeFetch } = { fetch: makeSafeFetch(undefined, undefined, SOURCE_MAX_REDIRECTS) };

const clean = (s: string) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " ").replace(/[ \t ]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();

/** Title, main text and picture of an HTML page. Pure. The picture is offered only as a public HTTPS address the composer would accept. */
export function extractPage(html: string, pageUrl: string): Omit<SourcePage, "url"> {
  const $ = load(html);
  const meta = (name: string) => clean($(`meta[property="${name}"],meta[name="${name}"]`).first().attr("content") ?? "");
  const title = (meta("og:title") || clean($("title").first().text()) || clean($("h1").first().text())).slice(0, 300);
  let image: string | null = null;
  try {
    const raw = meta("og:image") || meta("twitter:image");
    const abs = raw ? new URL(raw, pageUrl).href : "";
    if (abs && publicMediaUrl.safeParse(abs).success) image = abs;
  } catch { image = null; }
  const description = meta("og:description") || meta("description");
  $("script,style,noscript,template,svg,iframe,nav,header,footer,aside,form,button,figure figcaption,[aria-hidden='true']").remove();
  // The article when the page marks one; the whole body otherwise.
  const main = $("article").first().length ? $("article").first() : $("main").first().length ? $("main").first() : $("body");
  main.find("p,li,h1,h2,h3,h4,h5,h6,br,div,tr,blockquote").each((_, el) => { $(el).append("\n"); });
  let text = clean(main.text());
  if (description && !text.includes(description.slice(0, 60))) text = `${description}\n\n${text}`;
  return { title, text: text.slice(0, SOURCE_MAX_CHARS), image };
}

const plain = (e: unknown): string => {
  const m = String((e as Error)?.message ?? "");
  if (/non-public|Private network|public HTTP/i.test(m)) return "That address can’t be read from here. Use the address of a public web page.";
  if (/Redirect/i.test(m)) return "That page sends visitors on too many times to follow. Paste the page’s final address, or paste its text.";
  if (/2 MB|too large/i.test(m)) return "That page is too large to read. Paste the part of its text you want to use instead.";
  if (/timed out|timeout/i.test(m)) return "That page took too long to answer. Try again, or paste its text instead.";
  return "We couldn’t open that page. Check the address, or paste the text instead.";
};

/** Read a customer-supplied page safely. Every failure is a 400 with a sentence a person can act on. */
export async function fetchSourcePage(raw: string): Promise<SourcePage> {
  let r: PageResponse;
  try { r = await sourceDeps.fetch(raw.trim()); } catch (e) { throw new SocialError(plain(e)); }
  if (r.bytes > SOURCE_MAX_BYTES) throw new SocialError(plain(new Error("too large")));
  if (r.status < 200 || r.status >= 300) throw new SocialError(`That page answered with an error (${r.status}). Check the address, or paste the text instead.`);
  if (!/html|text\/plain/i.test(r.headers["content-type"] ?? "")) throw new SocialError("That address isn’t a web page we can read (it may be a file or a video). Paste the text instead.");
  const page = /text\/plain/i.test(r.headers["content-type"] ?? "") ? { title: "", text: clean(r.body).slice(0, SOURCE_MAX_CHARS), image: null } : extractPage(r.body, r.url);
  if (page.text.length < SOURCE_MIN_CHARS) throw new SocialError("We couldn’t find enough text on that page to write from. Paste the text instead.");
  return { url: r.url, ...page };
}
