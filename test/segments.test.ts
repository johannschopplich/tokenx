import { describe, expect, it } from 'vitest'
import { walkSegments } from '../src/segments'

const CJK =
  /[\u4E00-\u9FFF\u3400-\u4DBF\u3000-\u30FF\uFF00-\uFFEF\u2E80-\u2EFF\u31C0-\u31EF\u3200-\u32FF\u3300-\u33FF\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F\uA960-\uA97F\uD7B0-\uD7FF]/
const CJK_PUNCTUATION =
  /[\u3001-\u3003\u3008-\u3011\u3014-\u301F\u3030\u30FB\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65]/
const SEPARATORS = new RegExp(
  `(\\s+|[.,!?;(){}[\\]<>:/\\\\|@#$%^&*+=\`~_"-]+|${CJK_PUNCTUATION.source}+)`,
)

/** The segmentation the scanner replaced: a regex split, with CJK punctuation joining a CJK clause. */
function splitSegments(text: string): string[] {
  const parts = text.split(SEPARATORS)
  const segments: string[] = []
  for (let i = 0; i < parts.length; i++) {
    let segment = parts[i]!
    if (CJK_PUNCTUATION.test(parts[i + 1] ?? '') && CJK.test(segment)) segment += parts[++i]
    if (segment) segments.push(segment)
  }
  return segments
}

describe('walkSegments', () => {
  it.each([
    'Hello, world!\n\n  indented\tline\r\nend',
    'a\u00A0b\u3000c\u2028d\uFEFFe\u200Bf\u0085g',
    '人工智能、技术发展。Latin，word「引用」カタカナ・テスト',
    '中文。\nword\n,\n。。\n',
    '😀🔥 \uD83D lone \uDE00 👍🏽 #️⃣',
    'über-straße 123456 lowercase CamelCase ____ ... ??? x',
    '{"key": [1, 2.5, "va\\"lue"], "path": "/usr/local/bin"}',
  ])('splits %j like the regex split', (text) => {
    expect(Array.from(walkSegments(text), ({ segment }) => segment)).toEqual(splitSegments(text))
  })
})
