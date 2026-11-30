import type { LanguageConfig, TokenEstimationOptions } from './types.ts'

const PATTERNS = {
  whitespace: /^\s+$/,
  structuredWhitespace: /\n\s/,
  nonAscii: /[\u0080-\uFFFF]/,
  cjk: /[\u4E00-\u9FFF\u3400-\u4DBF\u3000-\u30FF\uFF00-\uFFEF\u2E80-\u2EFF\u31C0-\u31EF\u3200-\u32FF\u3300-\u33FF\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F\uA960-\uA97F\uD7B0-\uD7FF]/,
  numeric: /^\d+$/,
  punctuation: /[.,!?;(){}[\]<>:/\\|@#$%^&*+=`~_"-]/,
  // Ideographic and fullwidth punctuation – Chinese and Japanese put no spaces
  // between words, so without it a whole paragraph would form a single segment.
  cjkPunctuation:
    /[\u3001-\u3003\u3008-\u3011\u3014-\u301F\u3030\u30FB\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65]/,
  lowercaseWord: /^[a-z]+$/,
} as const

const TOKEN_SPLIT_PATTERN = new RegExp(
  `(\\s+|${PATTERNS.punctuation.source}+|${PATTERNS.cjkPunctuation.source}+)`,
)

// All ratios are calibrated against OpenAI's o200k_base encoding.
const DEFAULT_CHARS_PER_TOKEN = 7
const SHORT_TOKEN_THRESHOLD = 3
const LOWERCASE_WORD_SINGLE_TOKEN_LENGTH = 8
const PUNCTUATION_CHARS_PER_TOKEN = 6
const KANA_CHARS_PER_TOKEN = 1.35
const HANGUL_CHARS_PER_TOKEN = 1.65
const HANZI_CHARS_PER_TOKEN = 1.2

export const DEFAULT_LANGUAGE_CONFIGS: LanguageConfig[] = [
  // An accent rule prices a whole language through the minority of its words
  // that carry an accent, so each ratio is fitted against running text in that
  // language rather than against the segments the pattern matches.
  { pattern: /[äöüßẞ]/i, averageCharsPerToken: 3 },
  { pattern: /[éèêëàâîïôûùüÿçœæáíóúñ]/i, averageCharsPerToken: 4.5 },
  // Set below what the accented segments alone would fit: unaccented Slavic
  // words fall through to the default ratio, and this compensates the shortfall.
  { pattern: /[ąćęłńóśźżěščřžýůúďťň]/i, averageCharsPerToken: 2.5 },
  { pattern: /[\u0430-\u044F\u0451]/i, averageCharsPerToken: 6 },
  { pattern: /[\u03AC-\u03CE]/i, averageCharsPerToken: 3 },
  // Anchored to pure emoji runs – symbols like ™ are Extended_Pictographic
  // too, and an unanchored match would misprice the whole attached word.
  {
    pattern: /^\p{Extended_Pictographic}[\p{Extended_Pictographic}\p{Emoji_Component}]*$/u,
    averageCharsPerToken: 0.9,
  },
]

export interface SegmentEstimate {
  segment: string
  tokenCount: number
}

/**
 * Walks a text as (segment, estimated token count) pairs. The segments
 * concatenate back to the original text; whitespace segments count zero
 * tokens unless they carry structure (indentation or blank lines).
 */
export function* walkSegments(
  text: string,
  options: TokenEstimationOptions = {},
): Generator<SegmentEstimate> {
  if (!text) return

  const resolvedOptions = resolveOptions(options)

  let previousSegment = ''
  const parts = text.split(TOKEN_SPLIT_PATTERN)

  for (let i = 0; i < parts.length; i++) {
    let segment = parts[i]!

    // A CJK punctuation run joins the clause before it, so a chunk doesn't open
    // on a comma or a full stop. Only a clause with CJK in it takes the run, so a
    // Latin word before fullwidth punctuation keeps its own pricing.
    if (PATTERNS.cjkPunctuation.test(parts[i + 1] ?? '') && PATTERNS.cjk.test(segment))
      segment += parts[++i]

    if (segment) {
      yield {
        segment,
        tokenCount: estimateSegmentTokens(segment, resolvedOptions, previousSegment),
      }
      previousSegment = segment
    }
  }
}

interface ResolvedTokenEstimationOptions {
  defaultCharsPerToken: number
  customLanguageConfigs: LanguageConfig[]
}

function resolveOptions(options: TokenEstimationOptions): ResolvedTokenEstimationOptions {
  return {
    defaultCharsPerToken: options.defaultCharsPerToken ?? DEFAULT_CHARS_PER_TOKEN,
    customLanguageConfigs: options.languageConfigs ?? [],
  }
}

function estimateSegmentTokens(
  segment: string,
  { customLanguageConfigs, defaultCharsPerToken }: ResolvedTokenEstimationOptions,
  previousSegment: string,
): number {
  if (PATTERNS.whitespace.test(segment)) {
    // Indentation and blank lines cost a token in o200k.
    if (PATTERNS.structuredWhitespace.test(segment)) return 1

    // Whitespace without a line break always merges. A line break merges into
    // a preceding punctuation token but stands on its own after a word.
    if (!segment.includes('\n')) return 0

    const previousCharacter = previousSegment.slice(-1)
    return PATTERNS.punctuation.test(previousCharacter) ||
      PATTERNS.cjkPunctuation.test(previousCharacter)
      ? 0
      : 1
  }

  // Custom configs take precedence over every rule but whitespace.
  const customCharsPerToken = findLanguageCharsPerToken(segment, customLanguageConfigs)
  if (customCharsPerToken !== undefined) {
    return Math.ceil(getCharacterCount(segment) / customCharsPerToken)
  }

  if (PATTERNS.cjk.test(segment)) {
    return estimateCjkTokens(segment)
  }

  // Every built-in config needs a non-ASCII character to match, so ASCII-only
  // segments skip them.
  const builtInCharsPerToken = PATTERNS.nonAscii.test(segment)
    ? findLanguageCharsPerToken(segment, DEFAULT_LANGUAGE_CONFIGS)
    : undefined
  if (builtInCharsPerToken !== undefined) {
    return Math.ceil(getCharacterCount(segment) / builtInCharsPerToken)
  }

  if (PATTERNS.numeric.test(segment)) {
    // o200k chunks digit runs into groups of up to three digits.
    return Math.ceil(segment.length / 3)
  }

  if (segment.length <= SHORT_TOKEN_THRESHOLD) {
    return 1
  }

  // o200k merges common lowercase words of up to eight characters into a
  // single token. The lowercase gate keeps capitalized compounds and scripts
  // without a built-in rule at the default ratio.
  if (
    segment.length <= LOWERCASE_WORD_SINGLE_TOKEN_LENGTH &&
    PATTERNS.lowercaseWord.test(segment)
  ) {
    return 1
  }

  if (PATTERNS.punctuation.test(segment)) {
    return Math.ceil(segment.length / PUNCTUATION_CHARS_PER_TOKEN)
  }

  return Math.ceil(segment.length / defaultCharsPerToken)
}

function findLanguageCharsPerToken(
  segment: string,
  languageConfigs: LanguageConfig[],
): number | undefined {
  for (const config of languageConfigs) {
    // `search` instead of `test`: it ignores `lastIndex`, so stateful flags
    // (`/g`, `/y`) on user-supplied patterns can't skew matching.
    if (segment.search(config.pattern) !== -1) {
      return config.averageCharsPerToken
    }
  }
}

function getCharacterCount(text: string): number {
  return Array.from(text).length
}

function estimateCjkTokens(segment: string): number {
  let kanaCount = 0
  let hangulCount = 0
  let hanziCount = 0

  for (const character of segment) {
    const codePoint = character.codePointAt(0)!

    if (codePoint >= 0x3040 && codePoint <= 0x30ff) kanaCount++
    else if (isHangulCodePoint(codePoint)) hangulCount++
    else hanziCount++
  }

  // One rounding for the whole segment: rounding each script on its own would
  // charge a token for every script boundary in mixed CJK text.
  return Math.ceil(
    hanziCount / HANZI_CHARS_PER_TOKEN +
      kanaCount / KANA_CHARS_PER_TOKEN +
      hangulCount / HANGUL_CHARS_PER_TOKEN,
  )
}

function isHangulCodePoint(codePoint: number): boolean {
  return (
    (codePoint >= 0xac00 && codePoint <= 0xd7af) ||
    (codePoint >= 0x1100 && codePoint <= 0x11ff) ||
    (codePoint >= 0x3130 && codePoint <= 0x318f) ||
    (codePoint >= 0xa960 && codePoint <= 0xa97f) ||
    (codePoint >= 0xd7b0 && codePoint <= 0xd7ff)
  )
}
