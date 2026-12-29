import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "@pa/memory";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isNoisyOrSensitiveBrowserUrl } from "./browser-collector.js";
import { extractPage, fetchBrowserPages, pageSkipReason } from "./browser-pages.js";

const base = "https://docs.example.org/";
const day = 86_400_000;
const now = Date.UTC(2026, 0, 1);
const isPublic = async () => true;
const html = () =>
  new Response("<title>Guide</title><main>Article keyword</main>", {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });

it("strips chrome, prefers content landmarks, decodes entities and caps UTF-8", () => {
  const fixture =
    "<head><title>A &amp; B</title></head><body>junk<article><nav>menu</nav>" +
    "<style>css</style><header>top</header><script>bad()</script><aside>side</aside>" +
    "<p>&#x4e2d;&#25991;&nbsp; &lt;tag&gt;</p><footer>end</footer></article></body>";
  expect(extractPage(fixture)).toEqual({ title: "A & B", text: "中文 <tag>" });
  expect(extractPage("<body>other<main> preferred </main></body>").text).toBe("preferred");
  expect(extractPage("<body>one\n <b>two</b></body>").text).toBe("one two");
  expect(extractPage("<b>text</b>", true).text).toBe("<b>text</b>");
  const text = extractPage("汉".repeat(9000)).text;
  expect(Buffer.byteLength(text)).toBe(20478);
  expect(text.endsWith("汉")).toBe(true);
});

it("rejects accounts, settings, t.co, login walls and private destinations, not similar articles", () => {
  for (const path of ["account", "user/settings/profile", "account?tab=privacy", "#/settings"]) {
    expect(isNoisyOrSensitiveBrowserUrl(base + path)).toBe(true);
  }
  for (const host of [
    "mail.google.com",
    "accounts.google.com",
    "myaccount.google.com",
    "x.com",
    "www.twitter.com",
    "t.co",
    "claude.ai",
    "chatgpt.com",
    "a.chatgpt.site",
    "app.notion.com",
    "notion.so",
    "192.168.1.2",
    "[::1]",
    "localhost",
    "test.local",
  ]) {
    expect(pageSkipReason(`https://${host}/example`)).toBeTruthy();
  }
  expect(isNoisyOrSensitiveBrowserUrl("https://t.co/abc")).toBe(true);
  expect(pageSkipReason(`${base}read?access_token=example`)).toBeTruthy();
  expect(pageSkipReason("https://examplex.com/docs/settings-guide")).toBeNull();
});

describe("browser page capture", () => {
  let dir: string;
  let store: MemoryStore;
  beforeEach(() => {
    vi.stubEnv("PA_EMBEDDING_DISABLED", "1");
    dir = mkdtempSync(join(tmpdir(), "pa-pages-"));
    store = new MemoryStore({ dbPath: join(dir, "test.db"), l0Dir: join(dir, "l0") });
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });
  function seed(path: string, visitCount?: number) {
    const type = visitCount === undefined ? "bookmarks" : "history";
    return store.vault.ingestItem({
      sourceId: `browser:p:${type}`,
      connectorKind: `chromium_${type}`,
      domain: type === "history" ? "browser" : "highlights",
      sourceUri: base + path,
      externalId: base + path,
      title: "Original",
      rawText: "Original",
      meta: { visitCount },
      privacyTier: "local_only_sensitive",
    });
  }
  const pages = () =>
    store.vault.db
      .prepare(
        "SELECT title,raw_text,external_id,privacy_tier FROM l3_vault_items WHERE source_id='browser:p:pages' ORDER BY external_id",
      )
      .all();

  it("fetches only bookmarks and frequent URLs, without credentials even on redirects", async () => {
    await seed("a#anchor");
    await seed("a", 7);
    await seed("b", 5);
    await seed("c", 4);
    await seed("settings", 8);
    const request = vi.fn<typeof fetch>(async (url, init) => {
      expect(init?.credentials).toBe("omit");
      expect(init?.redirect).toBe("manual");
      expect([...new Headers(init?.headers).keys()]).toEqual(["user-agent"]);
      if (url === `${base}b`)
        return new Response(null, {
          status: 302,
          headers: { location: "/next", "set-cookie": "id=test" },
        });
      return html();
    });
    const stats = await fetchBrowserPages(store.vault, { request, isPublic });
    expect(stats).toMatchObject({ selected: 4, fetched: 2, skipped: { duplicate: 1, noise: 1 } });
    expect(request).toHaveBeenCalledTimes(3);
    expect(pages()[0]).toEqual({
      title: "Guide",
      raw_text: "Article keyword",
      external_id: `${base}a`,
      privacy_tier: "local_only_sensitive",
    });
    expect(store.vault.getSource("browser:p:pages")?.connectorKind).toBe("web_page");
    expect(
      store.vault.db.prepare("SELECT count(*) n FROM l3_vault_items WHERE title='Original'").get(),
    ).toEqual({ n: 5 });
  });

  it("honors source URI blocks, deleted items, redirects and forgetting during fetch", async () => {
    const forgotten = await seed("forgotten");
    await seed("forgotten", 5);
    if (!forgotten.itemId) throw new Error("Missing fixture");
    store.forget({ selector: forgotten.itemId, mode: "execute" });
    const deleted = await seed("deleted");
    store.vault.db
      .prepare("UPDATE l3_vault_items SET deleted_at=? WHERE id=?")
      .run(new Date().toISOString(), deleted.itemId);
    await seed("redirect");
    await seed("race");
    await seed("wall");
    const fragment = await seed("fragment#first");
    await seed("fragment#second", 5);
    if (!fragment.itemId) throw new Error("Missing fixture");
    store.forget({ selector: fragment.itemId, mode: "execute" });
    const request = vi.fn<typeof fetch>(async (url) => {
      if (url === `${base}race`) {
        store.forget({ selector: `${base}race`, mode: "execute" });
        return html();
      }
      return Response.redirect(
        url === `${base}redirect` ? `${base}forgotten` : "https://x.com/wall",
      );
    });
    const result = await fetchBrowserPages(store.vault, { isPublic, request });
    expect(result.skipped).toEqual({ blocked: 5, redirect: 1 });
    expect(request).toHaveBeenCalledTimes(3);
    expect(pages()).toEqual([]);
  });

  it("persists 30-day refresh and 7-day failure backoff, retaining a good body", async () => {
    await seed("a");
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(html())
      .mockResolvedValueOnce(new Response("oops", { status: 503 }))
      .mockResolvedValueOnce(new Response("fresh"));
    const tick = (days: number) =>
      fetchBrowserPages(store.vault, { now: now + days * day, request, isPublic });
    expect((await tick(0)).fetched).toBe(1);
    expect((await tick(29)).skipped.fresh).toBe(1);
    expect((await tick(30)).failed).toBe(1);
    expect((await tick(36)).skipped.backoff).toBe(1);
    expect(pages()[0]).toMatchObject({ raw_text: "Article keyword" });
    expect((await tick(37)).fetched).toBe(1);
    expect(pages()).toEqual([expect.objectContaining({ raw_text: "fresh" })]);
  });

  it("rejects binary and oversized streamed bodies without trusting Content-Length", async () => {
    await seed("a");
    await seed("b");
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response("pdf", { headers: { "content-type": "application/pdf" } }),
      )
      .mockResolvedValueOnce(new Response("x".repeat(2 * 1024 * 1024 + 1)));
    expect((await fetchBrowserPages(store.vault, { isPublic, request })).failed).toBe(2);
    expect(pages()).toHaveLength(0);
  });

  it("serializes an overlapping full drain behind a limited tick and respects its backoff", async () => {
    for (let i = 0; i < 6; i++) await seed(`doc${i}`);
    const request = vi
      .fn(async () => html())
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    const [tick, drain] = await Promise.all([
      fetchBrowserPages(store.vault, { isPublic, request, maxPerRun: 2 }),
      fetchBrowserPages(store.vault, { isPublic, request, maxPerRun: Infinity }),
    ]);
    expect(tick).toMatchObject({ fetched: 1, failed: 1, skipped: { cap: 4 } });
    expect(drain).toMatchObject({ fetched: 4, failed: 0, skipped: { fresh: 1, backoff: 1 } });
    expect(request).toHaveBeenCalledTimes(6);
  });

  it("runs at most two requests at once and defers overflow", async () => {
    for (let i = 0; i < 101; i++) await seed(`doc${i}`);
    let active = 0,
      peak = 0;
    const request = async () => {
      peak = Math.max(++active, peak);
      await Promise.resolve();
      active--;
      return html();
    };
    expect(await fetchBrowserPages(store.vault, { isPublic, request })).toMatchObject({
      fetched: 100,
      skipped: { cap: 1 },
    });
    expect(peak).toBe(2);
  });
});
