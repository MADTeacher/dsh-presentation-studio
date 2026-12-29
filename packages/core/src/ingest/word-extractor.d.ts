/**
 * Minimal local typings for `word-extractor@1.0.4` (the package ships no types;
 * `@types/word-extractor` is deliberately not added). Only the API used by
 * `extract/docx.ts` is declared: `new WordExtractor().extract(input)` resolves
 * to a document whose `getBody()` is the plain body text.
 */
declare module 'word-extractor' {
  export interface ExtractedWordDocument {
    getBody(): string;
  }

  export default class WordExtractor {
    extract(input: string | Buffer): Promise<ExtractedWordDocument>;
  }
}
