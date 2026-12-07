import type { LanguageConfig, TokenEstimationOptions } from './types.ts'

const PATTERNS = {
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
  const cursor: SegmentCursor = { start: 0, end: 0, tokenCount: 0 }
  while (advanceSegment(text, resolvedOptions, cursor))
    yield { segment: text.slice(cursor.start, cursor.end), tokenCount: cursor.tokenCount }
}

/**
 * Sums the token counts of a text's segments without materializing them, and
 * stops as soon as the sum exceeds `stopAbove`.
 */
export function sumSegmentTokens(
  text: string,
  options: TokenEstimationOptions = {},
  stopAbove: number = Infinity,
): number {
  if (!text) return 0

  const resolvedOptions = resolveOptions(options)
  const cursor: SegmentCursor = { start: 0, end: 0, tokenCount: 0 }
  let tokenCount = 0
  while (tokenCount <= stopAbove && advanceSegment(text, resolvedOptions, cursor))
    tokenCount += cursor.tokenCount
  return tokenCount
}

// Ordered so that every punctuation class compares `>= PUNCTUATION`.
const WORD = 0
const WHITESPACE = 1
const PUNCTUATION = 2
const CJK_PUNCTUATION = 3

const ASCII_CLASSES = Uint8Array.from({ length: 128 }, (_, code) => {
  const character = String.fromCharCode(code)
  if (/\s/.test(character)) return WHITESPACE
  if (PATTERNS.punctuation.test(character)) return PUNCTUATION
  return WORD
})

// Classified on first sight from the same patterns, so the tables can't drift from them.
let nonAsciiClasses: Uint8Array | undefined

function classifyCharacter(code: number): number {
  if (code < 128) return ASCII_CLASSES[code]!

  nonAsciiClasses ??= new Uint8Array(0x10000)
  let cached = nonAsciiClasses[code]!
  if (cached === 0) {
    const character = String.fromCharCode(code)
    const characterClass = /\s/.test(character)
      ? WHITESPACE
      : PATTERNS.cjkPunctuation.test(character)
        ? CJK_PUNCTUATION
        : WORD
    cached = characterClass + 1
    nonAsciiClasses[code] = cached
  }
  return cached - 1
}

const LINE_FEED = 0x0a

interface SegmentCursor {
  start: number
  end: number
  tokenCount: number
}

/**
 * Moves the cursor to the next segment and prices it. Pure ASCII words and
 * separator runs are priced from the characters already scanned, so the common
 * case allocates no substrings; everything else goes through
 * `estimateSegmentTokens`. Returns `false` once the text is exhausted.
 */
function advanceSegment(
  text: string,
  options: ResolvedTokenEstimationOptions,
  cursor: SegmentCursor,
): boolean {
  const { customLanguageConfigs, defaultCharsPerToken } = options
  const hasCustomConfigs = customLanguageConfigs.length > 0
  const length = text.length
  const start = cursor.end
  if (start >= length) return false

  const firstCode = text.charCodeAt(start)
  const runClass = classifyCharacter(firstCode)
  let end = start + 1
  let tokenCount: number

  if (runClass === WHITESPACE) {
    let lineFeed = firstCode === LINE_FEED ? start : -1
    while (end < length) {
      const code = text.charCodeAt(end)
      if (classifyCharacter(code) !== WHITESPACE) break
      if (code === LINE_FEED && lineFeed < 0) lineFeed = end
      end++
    }

    // Indentation and blank lines cost a token in o200k. Whitespace without a
    // line break always merges. A line break merges into a preceding
    // punctuation token but stands on its own after a word.
    tokenCount =
      lineFeed < 0
        ? 0
        : lineFeed < end - 1
          ? 1
          : start > 0 && classifyCharacter(text.charCodeAt(start - 1)) >= PUNCTUATION
            ? 0
            : 1
  } else if (runClass === WORD) {
    let isAscii = firstCode < 128
    let isNumeric = firstCode >= 0x30 && firstCode <= 0x39
    let isLowercase = firstCode >= 0x61 && firstCode <= 0x7a
    while (end < length) {
      const code = text.charCodeAt(end)
      if (code < 128) {
        if (ASCII_CLASSES[code] !== WORD) break
        if (code < 0x30 || code > 0x39) isNumeric = false
        if (code < 0x61 || code > 0x7a) isLowercase = false
      } else {
        if (classifyCharacter(code) !== WORD) break
        isAscii = isNumeric = isLowercase = false
      }
      end++
    }

    // A CJK punctuation run joins the clause before it, so a chunk doesn't open
    // on a comma or a full stop. Only a clause with CJK in it takes the run, so a
    // Latin word before fullwidth punctuation keeps its own pricing.
    if (
      !isAscii &&
      end < length &&
      classifyCharacter(text.charCodeAt(end)) === CJK_PUNCTUATION &&
      PATTERNS.cjk.test(text.slice(start, end))
    ) {
      while (end < length && classifyCharacter(text.charCodeAt(end)) === CJK_PUNCTUATION) end++
    }

    const wordLength = end - start
    if (!isAscii || hasCustomConfigs) {
      tokenCount = estimateSegmentTokens(text.slice(start, end), options)
    } else if (isNumeric) {
      tokenCount = Math.ceil(wordLength / 3)
    } else if (wordLength <= SHORT_TOKEN_THRESHOLD) {
      tokenCount = 1
    } else if (wordLength <= LOWERCASE_WORD_SINGLE_TOKEN_LENGTH && isLowercase) {
      tokenCount = 1
    } else {
      tokenCount = Math.ceil(wordLength / defaultCharsPerToken)
    }
  } else {
    while (end < length && classifyCharacter(text.charCodeAt(end)) === runClass) end++

    if (runClass === CJK_PUNCTUATION || hasCustomConfigs) {
      tokenCount = estimateSegmentTokens(text.slice(start, end), options)
    } else {
      const runLength = end - start
      tokenCount =
        runLength <= SHORT_TOKEN_THRESHOLD ? 1 : Math.ceil(runLength / PUNCTUATION_CHARS_PER_TOKEN)
    }
  }

  cursor.start = start
  cursor.end = end
  cursor.tokenCount = tokenCount
  return true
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

// Whitespace never reaches this function; `advanceSegment` prices it.
function estimateSegmentTokens(
  segment: string,
  { customLanguageConfigs, defaultCharsPerToken }: ResolvedTokenEstimationOptions,
): number {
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
