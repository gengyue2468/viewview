import { expect, test } from "bun:test";
import { fetchDirectMarkdown, formatDirectMarkdown, isMarkdownContentType, requestPinned, UnsafeMarkdownNavigationError } from "../src/lib/markdown-fetch";
import { resolvePublicNavigationAddresses } from "../src/lib/valid";

test("recognizes Markdown media types without accepting HTML or unsupported charset", () => {
  expect(isMarkdownContentType("text/markdown; charset=utf-8")).toBe(true);
  expect(isMarkdownContentType("TEXT/X-MARKDOWN")).toBe(true);
  expect(isMarkdownContentType("text/html")).toBe(false);
  expect(isMarkdownContentType("text/markdown; charset=gbk")).toBe(false);
});

test("preserves existing frontmatter without nesting and adds the source URL", () => {
  const result = formatDirectMarkdown("---\ntitle: Hello\n---\n\n正文", "https://example.com");
  expect(result).toContain("title: Hello\nurl: https://example.com");
  expect(result).toContain("正文");
  expect(result.match(/^---$/gm)?.length).toBe(2);
  expect(formatDirectMarkdown("# Hi", "https://example.com")).toContain("url: https://example.com");
  expect(formatDirectMarkdown("---\n---\n# Hi", "https://example.com")).toBe("---\nurl: https://example.com\n---\n\n# Hi");
});

test("rejects private addresses and malformed navigation targets", async () => {
  expect(await resolvePublicNavigationAddresses("http://127.0.0.1/")).toEqual([]);
  expect(await resolvePublicNavigationAddresses("http://localhost/")).toEqual([]);
  expect(await resolvePublicNavigationAddresses("https://user:pass@example.com/")).toEqual([]);
  await expect(fetchDirectMarkdown("http://127.0.0.1/", 1000)).rejects.toBeInstanceOf(UnsafeMarkdownNavigationError);
});

test("uses the validated IP instead of resolving the hostname again", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      expect(req.headers.get("accept")).toBe("text/markdown");
      return new Response("你好", { headers: { "Content-Type": "text/markdown; charset=utf-8" } });
    },
  });
  try {
    const response = await requestPinned(
      new URL(`http://nonexistent.invalid:${server.port}/`),
      "127.0.0.1",
      4,
      AbortSignal.timeout(3000),
      false,
    );
    expect(response.body).toBe("你好");
  } finally {
    server.stop();
  }
});

test("does not accept HTML or oversized Markdown responses", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname === "/html") {
        return new Response("<h1>hello</h1>", { headers: { "Content-Type": "text/html" } });
      }
      return new Response("x".repeat(2 * 1024 * 1024 + 1), {
        headers: { "Content-Type": "text/markdown" },
      });
    },
  });
  try {
    const url = (path: string) => new URL(`http://example.invalid:${server.port}${path}`);
    expect((await requestPinned(url("/html"), "127.0.0.1", 4, AbortSignal.timeout(3000), false)).body).toBe("");
    await expect(requestPinned(url("/large"), "127.0.0.1", 4, AbortSignal.timeout(3000), false)).rejects.toThrow();
  } finally {
    server.stop();
  }
});
