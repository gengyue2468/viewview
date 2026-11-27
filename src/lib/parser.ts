import * as cheerio from "cheerio";
import { extract, toMarkdown } from "@mizchi/readability";
import TurndownService from "turndown";
import sanitizeHtml from "sanitize-html";

const LAZY_IMG_ATTRS = [
  "data-src",
  "data-original",
  "data-lazy-src",
  "data-actualsrc",
];

const turndownService = new TurndownService({
  headingStyle: "atx",
  codeBlockStyle: "fenced",
});

turndownService.addRule("fencedCodeWithLang", {
  filter(node) {
    return (
      node.nodeName === "PRE" &&
      node.firstChild !== null &&
      node.firstChild.nodeName === "CODE"
    );
  },
  replacement(_content, node) {
    const codeNode = node.firstChild as unknown as {
      getAttribute?: (name: string) => string | null;
      textContent?: string | null;
    };
    const className = codeNode.getAttribute?.("class") || "";
    const langMatch = className.match(/(?:^|\s)(?:language|lang)-([a-z0-9_+-]+)/i);
    const lang = langMatch?.[1] ?? "";
    const code = (codeNode.textContent || "").replace(/\n$/, "");
    const fence = code.includes("```") ? "~~~~" : "```";
    return `\n\n${fence}${lang}\n${code}\n${fence}\n\n`;
  },
});

function resolveUrlAttribute(
  rawValue: string | undefined,
  baseUrl: string,
  allowedProtocols: Set<string>,
): string | null {
  const trimmed = rawValue?.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("#")) return trimmed;

  try {
    const resolved = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
    if (!allowedProtocols.has(resolved.protocol)) return null;
    return resolved.href;
  } catch {
    return null;
  }
}

function isPlaceholderImageSrc(src: string | undefined): boolean {
  const trimmed = src?.trim();
  if (!trimmed) return true;
  return /^(?:data:|about:blank|javascript:)/i.test(trimmed);
}

/**
 * Clean non-content tags and normalize lazy-loaded images & relative URLs
 * while preserving semantic attributes (`class`, `id`, `role`) so Readability
 * can accurately score main content vs. boilerplate.
 */
export function prepareHtml(url: string, html: string): string {
  try {
    const $ = cheerio.load(html);
    $(
      "script, style, noscript, iframe, form, button, input, select, textarea, template",
    ).remove();

    const linkProtocols = new Set(["http:", "https:", "mailto:"]);
    $("a[href]").each((_, el) => {
      const href = $(el).attr("href");
      const resolved = resolveUrlAttribute(href, url, linkProtocols);
      if (resolved) {
        $(el).attr("href", resolved);
      } else {
        $(el).removeAttr("href");
      }
    });

    const imageProtocols = new Set(["http:", "https:"]);
    $("img").each((_, el) => {
      const currentSrc = $(el).attr("src");
      let candidate = currentSrc;
      if (isPlaceholderImageSrc(candidate)) {
        for (const attr of LAZY_IMG_ATTRS) {
          const lazy = $(el).attr(attr);
          if (lazy && !isPlaceholderImageSrc(lazy)) {
            candidate = lazy;
            break;
          }
        }
      }

      const resolved = resolveUrlAttribute(candidate, url, imageProtocols);
      if (resolved) {
        $(el).attr("src", resolved);
      } else if (isPlaceholderImageSrc(currentSrc)) {
        $(el).removeAttr("src");
      }
    });

    return $.html();
  } catch (error) {
    console.warn("HTML 预处理失败:", error);
    return html;
  }
}

function sanitizeForTurndown(html: string): string {
  try {
    const cleaned = sanitizeHtml(html, {
      allowedTags: [
        "p", "br", "strong", "em", "u", "h1", "h2", "h3", "h4", "h5", "h6",
        "ul", "ol", "li", "blockquote", "code", "pre", "a", "img", "table",
        "thead", "tbody", "tr", "td", "th", "section", "article", "div", "span",
        "hr", "del", "s", "sup", "sub",
      ],
      allowedAttributes: {
        a: ["href", "title"],
        img: ["src", "alt", "title"],
        code: ["class"],
      },
      allowedSchemes: ["http", "https", "mailto"],
    });

    const $ = cheerio.load(cleaned);
    $("div:empty, span:empty").remove();
    return $("body").html() ?? $("html").html() ?? cleaned;
  } catch (error) {
    console.warn("HTML 格式化失败:", error);
    return html;
  }
}

async function parseWithReadability(html: string): Promise<string> {
  try {
    const extracted = extract(html, {
      charThreshold: 100,
    });
    return toMarkdown(extracted.root);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Readability 解析失败: ${message}`);
    return "";
  }
}

async function parseWithTurndown(html: string): Promise<string> {
  try {
    return turndownService.turndown(html);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Turndown 解析失败: ${message}`);
    return "";
  }
}

async function htmlParser(url: string, html: string): Promise<string> {
  try {
    const preparedHtml = prepareHtml(url, html);

    const readabilityResult = await parseWithReadability(preparedHtml);
    if (readabilityResult.trim()) {
      return readabilityResult.trim();
    }

    const sanitizedHtml = sanitizeForTurndown(preparedHtml);
    const turndownResult = await parseWithTurndown(sanitizedHtml);
    return turndownResult.trim() ? turndownResult.trim() : "";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`HTML 解析失败: ${message}`);
    return "";
  }
}

export { htmlParser };
