const WORD = /[\p{L}\p{N}_]+/gu;

/**
 * Value object: what someone typed in the search box, as a safe FTS5 query.
 * Only words survive (no operators, columns or quotes), each a prefix term,
 * and all of them must match.
 */
export class SearchQuery {
  static readonly MAX_TERMS = 10;
  static readonly MAX_TERM_CHARS = 40;

  private constructor(readonly fts: string) {}

  static parse(raw: string): SearchQuery {
    const terms = (raw.toLowerCase().match(WORD) ?? [])
      .slice(0, SearchQuery.MAX_TERMS)
      .map((t) => `"${t.slice(0, SearchQuery.MAX_TERM_CHARS)}"*`);
    return new SearchQuery(terms.join(" "));
  }

  get isEmpty(): boolean {
    return this.fts === "";
  }
}
