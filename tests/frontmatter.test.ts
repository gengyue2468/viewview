import { describe, expect, test } from "bun:test";
import {
  buildFrontmatter,
  formatMarkdownDocument,
  formatYamlScalar,
} from "../src/lib/frontmatter";

describe("frontmatter YAML formatting", () => {
  test("keeps plain safe values unquoted and quotes YAML-unsafe values", () => {
    expect(formatYamlScalar("Simple Title")).toBe("Simple Title");
    expect(formatYamlScalar("https://example.com/path?a=1&b=2")).toBe(
      "https://example.com/path?a=1&b=2",
    );
    expect(formatYamlScalar("Post: Part 1")).toBe('"Post: Part 1"');
    expect(formatYamlScalar("Line 1\nLine 2")).toBe("Line 1 Line 2");
    expect(formatYamlScalar('Quoted "Title"')).toBe('"Quoted \\"Title\\""');
    expect(formatYamlScalar("---")).toBe('"---"');
    expect(formatYamlScalar("true")).toBe('"true"');
    expect(formatYamlScalar("12345")).toBe('"12345"');
    expect(formatYamlScalar("# heading")).toBe('"# heading"');
  });

  test("builds clean frontmatter and markdown document without trailing spaces", () => {
    const fm = buildFrontmatter(
      "Title: With Colon",
      "First line\nSecond line",
      {
        siteName: "Example",
        canonicalUrl: "https://example.com/canonical",
      },
      ["Alice", "Bob"],
      "https://example.com/post",
      true,
    );

    expect(fm).toEqual([
      'title: "Title: With Colon"',
      "description: First line Second line",
      "site_name: Example",
      "author: Alice, Bob",
      "canonical_url: https://example.com/canonical",
      "url: https://example.com/post",
      "partial: true",
    ]);

    const doc = formatMarkdownDocument(fm, "# Hello");
    expect(doc.endsWith("# Hello\n")).toBe(true);
    expect(doc).not.toMatch(/ {5,}\n?$/);
  });
});
