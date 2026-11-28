/**
 * Reading a customer's web page for "Write it for me": the address is never trusted. The resolver and the transport
 * inside Site Scan's safe fetch are faked here — no test touches the network.
 */
import { afterEach, describe, expect, it } from "vitest";
import { makeSafeFetch, type Transport } from "../sitescan/http";
import { SOURCE_MAX_BYTES, SOURCE_MAX_CHARS, SOURCE_MAX_REDIRECTS, extractPage, fetchSourcePage, sourceDeps } from "./source-url";
import { SocialError } from "./client";

const real = sourceDeps.fetch;
afterEach(() => { sourceDeps.fetch = real; });

const article = `<!doctype html><html><head><title>Fallback title</title>
<meta property="og:title" content="Five ways to keep bread fresh">
<meta property="og:image" content="/img/bread.jpg"><meta name="description" content="Keep your loaf soft for days.">
<script>steal()</script><style>p{}</style></head><body><nav>Home | Shop</nav>
<article><h1>Five ways to keep bread fresh</h1><p>${"Wrap the loaf in a clean cotton towel and keep it on the counter. ".repeat(6)}</p><p>Never the fridge &amp; never plastic.</p></article>
<footer>© The bakery, call 555-0100</footer></body></html>`;

/** A fake internet: host → addresses, url → answer. Records every request that was actually sent. */
function net(hosts: Record<string, string[]>, pages: Record<string, { status?: number; body?: string; headers?: Record<string, string>; bytes?: number }>) {
  const sent: string[] = [];
  const resolve = async (host: string) => { if (!hosts[host]) throw new Error("ENOTFOUND"); return hosts[host].map((address) => ({ address, family: address.includes(":") ? 6 : 4 })); };
  const send: Transport = async (url) => {
    sent.push(url.href);
    const p = pages[url.href];
    if (!p) throw new Error("connect ECONNREFUSED");
    const body = p.body ?? "";
    return { status: p.status ?? 200, body, bytes: p.bytes ?? Buffer.byteLength(body), headers: { "content-type": "text/html; charset=utf-8", ...(p.headers ?? {}) } };
  };
  sourceDeps.fetch = makeSafeFetch(resolve as any, send, SOURCE_MAX_REDIRECTS);
  return sent;
}
const refused = async (url: string) => { const e = await fetchSourcePage(url).catch((x) => x); expect(e, url).toBeInstanceOf(SocialError); expect(e.status).toBe(400); return e.message as string; };

describe("extracting a page", () => {
  it("takes the title, the article's text and a public picture; drops scripts, menus and footers", () => {
    const page = extractPage(article, "https://bakery.example.com/blog/fresh");
    expect(page.title).toBe("Five ways to keep bread fresh");
    expect(page.image).toBe("https://bakery.example.com/img/bread.jpg");
    expect(page.text).toContain("Wrap the loaf in a clean cotton towel");
    expect(page.text).toContain("Never the fridge & never plastic.");
    expect(page.text.startsWith("Keep your loaf soft for days.")).toBe(true);
    expect(page.text).not.toMatch(/steal|Home \| Shop|555-0100/);
  });
  it("never offers a picture the composer would not accept, and caps the text", () => {
    expect(extractPage('<meta property="og:image" content="http://10.0.0.5/a.jpg"><body>x</body>', "https://e.example.com/").image).toBeNull();
    expect(extractPage('<meta property="og:image" content="http://plain.example.com/a.jpg"><body>x</body>', "https://e.example.com/").image).toBeNull();
    expect(extractPage(`<body><p>${"word ".repeat(10_000)}</p></body>`, "https://e.example.com/").text.length).toBeLessThanOrEqual(SOURCE_MAX_CHARS);
  });
});

describe("fetching a customer's address safely", () => {
  it("reads a public page", async () => {
    const sent = net({ "bakery.example.com": ["93.184.216.34"] }, { "https://bakery.example.com/blog/fresh": { body: article } });
    const page = await fetchSourcePage(" https://bakery.example.com/blog/fresh ");
    expect(page.title).toBe("Five ways to keep bread fresh");
    expect(sent).toEqual(["https://bakery.example.com/blog/fresh"]);
  });
  it("refuses private, loopback, link-local and metadata addresses without sending anything", async () => {
    const sent = net({ "intranet.example.com": ["10.1.2.3"], "rebind.example.com": ["93.184.216.34", "127.0.0.1"], "meta.example.com": ["169.254.169.254"], "six.example.com": ["fd00::1"] }, {});
    for (const url of ["http://127.0.0.1/", "http://localhost/admin", "http://169.254.169.254/latest/meta-data/", "http://[::1]/", "http://192.168.1.1/", "https://intranet.example.com/",
      "https://rebind.example.com/", "https://meta.example.com/", "https://six.example.com/", "http://metadata.google.internal/", "https://printer.local/"])
      expect(await refused(url)).toMatch(/can’t be read from here/);
    expect(sent).toEqual([]);
  });
  it("refuses other schemes, credentials and odd ports", async () => {
    const sent = net({ "e.example.com": ["93.184.216.34"] }, {});
    for (const url of ["file:///etc/passwd", "ftp://e.example.com/x", "https://user:pw@e.example.com/", "https://e.example.com:8443/", "gopher://e.example.com/", "not a url"]) await refused(url);
    expect(sent).toEqual([]);
  });
  it("checks every redirect: one that leads to a private address is refused", async () => {
    const sent = net({ "e.example.com": ["93.184.216.34"], "inside.example.com": ["192.168.0.10"] }, {
      "https://e.example.com/go": { status: 302, headers: { location: "https://inside.example.com/secret" } },
      "https://e.example.com/ip": { status: 301, headers: { location: "http://169.254.169.254/latest/" } },
    });
    expect(await refused("https://e.example.com/go")).toMatch(/can’t be read from here/);
    expect(await refused("https://e.example.com/ip")).toMatch(/can’t be read from here/);
    expect(sent).toEqual(["https://e.example.com/go", "https://e.example.com/ip"]);
  });
  it("gives up after three redirects", async () => {
    const hop = (n: number) => ({ status: 302, headers: { location: `https://e.example.com/${n}` } });
    net({ "e.example.com": ["93.184.216.34"] }, { "https://e.example.com/0": hop(1), "https://e.example.com/1": hop(2), "https://e.example.com/2": hop(3), "https://e.example.com/3": hop(4), "https://e.example.com/4": { body: article } });
    expect(await refused("https://e.example.com/0")).toMatch(/too many times/);
  });
  it("refuses a page that is too large, an error page, a file and a page with no text", async () => {
    net({ "e.example.com": ["93.184.216.34"] }, {
      "https://e.example.com/big": { body: article, bytes: SOURCE_MAX_BYTES + 1 },
      "https://e.example.com/missing": { status: 404, body: "nope" },
      "https://e.example.com/video.mp4": { body: "….", headers: { "content-type": "video/mp4" } },
      "https://e.example.com/empty": { body: "<html><body><p>Hi.</p></body></html>" },
    });
    expect(await refused("https://e.example.com/big")).toMatch(/too large/);
    expect(await refused("https://e.example.com/missing")).toMatch(/error \(404\)/);
    expect(await refused("https://e.example.com/video.mp4")).toMatch(/isn’t a web page/);
    expect(await refused("https://e.example.com/empty")).toMatch(/enough text/);
  });
  it("turns a timeout into a sentence", async () => {
    sourceDeps.fetch = async () => { throw new Error("Request timed out"); };
    expect(await refused("https://slow.example.com/")).toMatch(/took too long/);
  });
});
