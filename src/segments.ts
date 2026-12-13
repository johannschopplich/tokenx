import type { LanguageConfig, TokenEstimationOptions } from './types.ts'

// All ratios are calibrated against OpenAI's o200k_base encoding.
const DEFAULT_CHARS_PER_TOKEN = 7
const SHORT_TOKEN_THRESHOLD = 3
const LOWERCASE_WORD_SINGLE_TOKEN_LENGTH = 8
const PUNCTUATION_CHARS_PER_TOKEN = 6
const KANA_CHARS_PER_TOKEN = 1.35
const HANGUL_CHARS_PER_TOKEN = 1.65
const HANZI_CHARS_PER_TOKEN = 1.2

// Every pattern is a character class, so a segment matches a config exactly
// when one of its code units does. That lets each code unit's kind carry the
// config, and a segment find its config without running a pattern.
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
]

// Anchored to pure emoji runs – symbols like ™ are Extended_Pictographic
// too, and an unanchored match would misprice the whole attached word.
export const EMOJI_RUN_PATTERN: RegExp =
  /^\p{Extended_Pictographic}[\p{Extended_Pictographic}\p{Emoji_Component}]*$/u
const EMOJI_CHARS_PER_TOKEN = 0.9

// The separator kinds sit below `DIGIT`; the word kinds are flags, so a word
// collects every kind in it.
const WHITESPACE = 1
const PUNCTUATION = 2
const CJK_PUNCTUATION = 4
const DIGIT = 8
const LOWERCASE_LETTER = 16
const OTHER_ASCII = 32
const NON_ASCII = 64
const CJK = 128
// A surrogate half or a pictograph – the code units an emoji run can open with.
const EMOJI_CANDIDATE = 256
// Shifted right by the index of the first built-in language config the code
// unit matches. The configs take the highest bits in their order, so the
// highest bit of a segment's kinds names the first config that matches it.
// Six configs fit above `EMOJI_CANDIDATE`.
const LANGUAGE = 0x8000

const LINE_FEED = 0x0a

// Filled on first sight of a code unit, so the patterns in `classifyCodeUnit`
// stay the only source of the kinds.
const CODE_UNIT_KINDS = new Uint16Array(0x10000)

/** The segments it walks tile the text. */
export class SegmentWalker {
  /** Text offset of the first segment the last step walked. */
  start = 0
  /** Text offset just past the last segment it walked. */
  end = 0
  /** Token total of the last step. */
  tokenCount = 0

  private text: string
  private defaultCharsPerToken: number
  private customLanguageConfigs: LanguageConfig[]
  private previousKinds = 0

  constructor(text: string, options: TokenEstimationOptions = {}) {
    this.text = text
    this.defaultCharsPerToken = options.defaultCharsPerToken ?? DEFAULT_CHARS_PER_TOKEN
    this.customLanguageConfigs = options.languageConfigs ?? []
  }

  /**
   * Steps through segments until their token total exceeds `tokenLimit`, so
   * the default takes exactly one segment. A caller that only needs a total
   * takes one step, which spares it a call per segment.
   */
  next(tokenLimit = -1): boolean {
    const { text } = this
    const { length } = text
    let end = this.end
    if (end >= length) return false

    let kinds = this.previousKinds
    let tokenCount = 0
    this.start = end

    do {
      const start = end++
      const previousKinds = kinds
      kinds = getCodeUnitKind(text, start)

      if (kinds === WHITESPACE) {
        let hasStructure = false
        while (end < length && getCodeUnitKind(text, end) === WHITESPACE) {
          // Indentation and blank lines cost a token in o200k.
          if (text.charCodeAt(end - 1) === LINE_FEED) hasStructure = true
          end++
        }

        // Whitespace without a line break always merges. A line break merges into
        // a preceding punctuation token but stands on its own after a word.
        if (
          hasStructure ||
          (text.charCodeAt(end - 1) === LINE_FEED &&
            !(previousKinds & (PUNCTUATION | CJK_PUNCTUATION)))
        ) {
          tokenCount++
        }
      } else {
        if (kinds < DIGIT) {
          while (end < length && getCodeUnitKind(text, end) === kinds) end++
        } else {
          let nextKind = 0
          while (end < length) {
            nextKind = getCodeUnitKind(text, end)
            if (nextKind < DIGIT) break

            kinds |= nextKind
            end++
          }

          // A CJK punctuation run joins the clause before it, so a chunk doesn't
          // open on a comma or a full stop. Only a clause with CJK in it takes the
          // run, so a Latin word before fullwidth punctuation keeps its own pricing.
          if (kinds & CJK && nextKind === CJK_PUNCTUATION) {
            kinds |= CJK_PUNCTUATION
            while (end < length && getCodeUnitKind(text, end) === CJK_PUNCTUATION) end++
          }
        }

        tokenCount += this.estimateTokens(start, end, kinds)
      }
    } while (tokenCount <= tokenLimit && end < length)

    this.previousKinds = kinds
    this.end = end
    this.tokenCount = tokenCount
    return true
  }

  private estimateTokens(start: number, end: number, kinds: number): number {
    const { text, customLanguageConfigs } = this

    // Custom configs take precedence over every rule but whitespace.
    let charsPerToken =
      customLanguageConfigs.length > 0
        ? findLanguageCharsPerToken(text.slice(start, end), customLanguageConfigs)
        : undefined

    if (charsPerToken === undefined) {
      // A CJK punctuation run on its own is priced at the script rates as well.
      if (kinds & (CJK | CJK_PUNCTUATION)) return estimateCjkTokens(text, start, end)

      // Every built-in config needs a non-ASCII character to match, so ASCII-only
      // segments skip them.
      if (kinds & NON_ASCII) {
        charsPerToken =
          kinds & EMOJI_CANDIDATE && EMOJI_RUN_PATTERN.test(text.slice(start, end))
            ? EMOJI_CHARS_PER_TOKEN
            : DEFAULT_LANGUAGE_CONFIGS[Math.clz32(kinds) - 16]?.averageCharsPerToken
      }
    }

    if (charsPerToken !== undefined) {
      return Math.ceil(countCodePoints(text, start, end) / charsPerToken)
    }

    const length = end - start

    // o200k chunks digit runs into groups of up to three digits.
    if (kinds === DIGIT) return Math.ceil(length / 3)

    // o200k merges common lowercase words of up to eight characters into a
    // single token. The lowercase gate keeps capitalized compounds and scripts
    // without a built-in rule at the default ratio.
    if (
      length <= SHORT_TOKEN_THRESHOLD ||
      (kinds === LOWERCASE_LETTER && length <= LOWERCASE_WORD_SINGLE_TOKEN_LENGTH)
    ) {
      return 1
    }

    return Math.ceil(
      length / (kinds === PUNCTUATION ? PUNCTUATION_CHARS_PER_TOKEN : this.defaultCharsPerToken),
    )
  }
}

function getCodeUnitKind(text: string, index: number): number {
  const codeUnit = text.charCodeAt(index)
  return (CODE_UNIT_KINDS[codeUnit] ||= classifyCodeUnit(codeUnit))
}

function classifyCodeUnit(codeUnit: number): number {
  const character = String.fromCharCode(codeUnit)

  if (/\s/.test(character)) return WHITESPACE
  if (/[.,!?;(){}[\]<>:/\\|@#$%^&*+=`~_"-]/.test(character)) return PUNCTUATION
  // Ideographic and fullwidth punctuation – Chinese and Japanese put no spaces
  // between words, so without it a whole paragraph would form a single segment.
  if (
    /[\u3001-\u3003\u3008-\u3011\u3014-\u301F\u3030\u30FB\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65]/.test(
      character,
    )
  ) {
    return CJK_PUNCTUATION
  }
  if (/\d/.test(character)) return DIGIT
  if (/[a-z]/.test(character)) return LOWERCASE_LETTER
  if (codeUnit < 0x80) return OTHER_ASCII

  if (
    /[\u4E00-\u9FFF\u3400-\u4DBF\u3000-\u30FF\uFF00-\uFFEF\u2E80-\u2EFF\u31C0-\u31EF\u3200-\u32FF\u3300-\u33FF\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F\uA960-\uA97F\uD7B0-\uD7FF]/.test(
      character,
    )
  ) {
    return NON_ASCII | CJK
  }
  if ((codeUnit & 0xf800) === 0xd800 || EMOJI_RUN_PATTERN.test(character)) {
    return NON_ASCII | EMOJI_CANDIDATE
  }

  const index = DEFAULT_LANGUAGE_CONFIGS.findIndex(({ pattern }) => pattern.test(character))
  return index < 0 ? NON_ASCII : NON_ASCII | (LANGUAGE >> index)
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

function estimateCjkTokens(text: string, start: number, end: number): number {
  let kanaCount = 0
  let hangulCount = 0
  let hanziCount = 0

  for (let index = start; index < end; index++) {
    const codePoint = text.codePointAt(index)!
    if (codePoint > 0xffff) index++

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

function countCodePoints(text: string, start: number, end: number): number {
  let count = 0
  for (let index = start; index < end; index++) {
    if (text.codePointAt(index)! > 0xffff) index++
    count++
  }
  return count
}
