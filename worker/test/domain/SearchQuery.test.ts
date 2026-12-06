import { describe, expect, it } from "vitest";
import { SearchQuery } from "../../src/domain/message/SearchQuery";

describe("SearchQuery", () => {
  it("turns words into prefix terms that must all match", () => {
    expect(SearchQuery.parse("deploy fail").fts).toBe('"deploy"* "fail"*');
  });

  it("drops FTS operators and punctuation so users can't write broken or costly queries", () => {
    expect(SearchQuery.parse('NEAR(a b) OR "x* -y" ^z:').fts).toBe('"near"* "a"* "b"* "or"* "x"* "y"* "z"*');
  });

  it("keeps non-English letters and numbers", () => {
    expect(SearchQuery.parse("café 2+2").fts).toBe('"café"* "2"* "2"*');
  });

  it("is empty when there is nothing to search for", () => {
    expect(SearchQuery.parse("  !!! ").isEmpty).toBe(true);
    expect(SearchQuery.parse("").fts).toBe("");
  });

  it("caps the number of terms and their length", () => {
    const q = SearchQuery.parse(`${"a ".repeat(30)}${"b".repeat(200)}`);
    expect(q.fts.split(" ")).toHaveLength(SearchQuery.MAX_TERMS);
    expect(SearchQuery.parse("x".repeat(200)).fts).toBe(`"${"x".repeat(SearchQuery.MAX_TERM_CHARS)}"*`);
  });
});
