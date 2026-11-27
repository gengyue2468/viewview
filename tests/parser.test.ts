import { describe, expect, test } from "bun:test";
import { htmlParser, prepareHtml } from "../src/lib/parser";

describe("html parser", () => {
  test("promotes lazy image attributes and resolves relative URLs while preserving semantic classes", () => {
    const html = `<!DOCTYPE html>
    <html>
      <body>
        <article class="post-content" id="main-article">
          <a href="/docs/guide">Guide</a>
          <a href="javascript:alert(1)">Bad Link</a>
          <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-src="/images/hero.png" alt="Hero" />
          <img data-original="https://cdn.example.com/pic.jpg" alt="Pic" />
        </article>
        <script>window.bad = true;</script>
      </body>
    </html>`;

    const prepared = prepareHtml("https://example.com/blog/post-1", html);

    expect(prepared).toContain('class="post-content"');
    expect(prepared).toContain('id="main-article"');
    expect(prepared).toContain('href="https://example.com/docs/guide"');
    expect(prepared).not.toContain("javascript:alert");
    expect(prepared).toContain('src="https://example.com/images/hero.png"');
    expect(prepared).toContain('src="https://cdn.example.com/pic.jpg"');
    expect(prepared).not.toContain("window.bad");
  });

  test("extracts main article with resolved links and lazy images", async () => {
    const bodyParagraph =
      "This is a detailed engineering article explaining how web content extraction preserves links and images reliably across modern sites. ".repeat(
        4,
      );
    const html = `<!DOCTYPE html>
    <html>
      <body>
        <nav class="sidebar">Navigation item 1 Navigation item 2</nav>
        <article class="article-body">
          <h1>Deep Dive</h1>
          <p>${bodyParagraph}</p>
          <p>Read <a href="/more">more details</a> here.</p>
          <p><img data-src="https://mmbiz.qpic.cn/demo.jpg" alt="WeChat Image" /></p>
        </article>
      </body>
    </html>`;

    const markdown = await htmlParser("https://example.com/posts/1", html);

    expect(markdown).toContain("detailed engineering article");
    expect(markdown).toContain("https://example.com/more");
    expect(markdown).toContain("https://mmbiz.qpic.cn/demo.jpg");
  });

  test("falls back to turndown with fenced code language when readability returns short/empty content", async () => {
    const html = `<div><pre><code class="language-ts">const x = 1;</code></pre></div>`;

    const markdown = await htmlParser("https://example.com/", html);

    expect(markdown).toContain("const x = 1;");
    expect(markdown).toContain("```");
  });
});
