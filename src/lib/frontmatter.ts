import type { PageMeta } from "./snapshot";

const YAML_RESERVED_SCALARS = /^(?:true|false|yes|no|on|off|null|~|[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?|0x[\da-fA-F]+|0o[0-7]+|\.inf|-\.inf|\.nan)$/i;

/**
 * Format a single-line YAML scalar safely. Plain safe strings remain unquoted
 * for readability; anything that could break YAML frontmatter (colons,
 * comments, quotes, leading indicators, newlines, reserved words, or `---`)
 * is safely JSON-quoted.
 */
export function formatYamlScalar(value: string): string {
  const singleLine = value.replace(/[\r\n]+/g, " ").trim();
  if (!singleLine) return '""';

  const needsQuoting =
    YAML_RESERVED_SCALARS.test(singleLine) ||
    /^[-?:,[\]{}#&*!|>'"%@`]/.test(singleLine) ||
    /:\s|:$|\s#|["'\\]|\t/.test(singleLine) ||
    singleLine.includes("---") ||
    singleLine.includes("...");

  return needsQuoting ? JSON.stringify(singleLine) : singleLine;
}

export function buildFrontmatter(
  title: string,
  description: string,
  pageMeta: Partial<PageMeta> | null,
  authors: string[],
  url: string,
  partial: boolean,
): string[] {
  const meta = pageMeta || {};
  const field = (key: string, value: string | undefined) => {
    const cleaned = value?.replace(/[\r\n]+/g, " ").trim();
    return cleaned ? `${key}: ${formatYamlScalar(cleaned)}` : null;
  };

  return [
    `title: ${formatYamlScalar(title || "无题")}`,
    field("description", description),
    field("site_name", meta.siteName),
    field("type", meta.pageType),
    authors.length > 0 ? field("author", authors.join(", ")) : null,
    field("published_time", meta.publishedTime),
    field("modified_time", meta.modifiedTime),
    field("section", meta.section),
    field("keywords", meta.keywords),
    meta.canonicalUrl && meta.canonicalUrl !== url
      ? field("canonical_url", meta.canonicalUrl)
      : null,
    `url: ${formatYamlScalar(url)}`,
    partial ? "partial: true" : null,
  ].filter((value): value is string => value !== null);
}

export function formatMarkdownDocument(
  frontmatter: string[],
  body: string,
): string {
  return `---\n${frontmatter.join("\n")}\n---\n\n${body}\n`;
}
