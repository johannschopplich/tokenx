import { describe, expect, it } from 'vitest'
import { SegmentWalker } from '../src/segments'

describe('segment walk', () => {
  it('splits a text into word, punctuation and whitespace segments', () => {
    expect(collectSegments('Hello, world!\n\n  indented\tline\r\nend')).toEqual([
      ['Hello', 1],
      [',', 1],
      [' ', 0],
      ['world', 1],
      ['!', 1],
      ['\n\n  ', 1],
      ['indented', 1],
      ['\t', 0],
      ['line', 1],
      ['\r\n', 1],
      ['end', 1],
    ])
  })

  it('separates words at Unicode spaces, but not at a zero-width space', () => {
    expect(collectSegments('a\u00A0b\u3000c\u2028d\uFEFFe\u200Bf')).toEqual([
      ['a', 1],
      ['\u00A0', 0],
      ['b', 1],
      ['\u3000', 0],
      ['c', 1],
      ['\u2028', 0],
      ['d', 1],
      ['\uFEFF', 0],
      ['e\u200Bf', 1],
    ])
  })

  it('joins a CJK punctuation run to the CJK clause before it', () => {
    expect(collectSegments('人工智能、技术发展。Latin，word「引用」カタカナ・テスト')).toEqual([
      ['人工智能、', 5],
      ['技术发展。', 5],
      ['Latin', 1],
      ['，', 1],
      ['word', 1],
      ['「', 1],
      ['引用」', 3],
      ['カタカナ・', 4],
      ['テスト', 3],
    ])
  })

  it('merges a line break into preceding punctuation of either script', () => {
    expect(collectSegments('中文。\nword\n,\n。。\n')).toEqual([
      ['中文。', 3],
      ['\n', 0],
      ['word', 1],
      ['\n', 1],
      [',', 1],
      ['\n', 0],
      ['。。', 2],
      ['\n', 0],
    ])
  })

  it('counts a surrogate pair as one character and a lone surrogate as a word', () => {
    expect(collectSegments('😀🔥 \uD83D lone \uDE00 👍🏽 中文😀')).toEqual([
      ['😀🔥', 3],
      [' ', 0],
      ['\uD83D', 1],
      [' ', 0],
      ['lone', 1],
      [' ', 0],
      ['\uDE00', 1],
      [' ', 0],
      ['👍🏽', 3],
      [' ', 0],
      ['中文😀', 3],
    ])
  })

  it('ends a step on the segment that takes the token total past tokenLimit', () => {
    const text = 'one two\nthree four'
    const walker = new SegmentWalker(text)

    walker.next(2)
    expect([text.slice(walker.start, walker.end), walker.tokenCount]).toEqual(['one two\n', 3])
  })
})

function collectSegments(text: string): [segment: string, tokenCount: number][] {
  const walker = new SegmentWalker(text)
  const segments: [segment: string, tokenCount: number][] = []
  while (walker.next()) {
    segments.push([text.slice(walker.start, walker.end), walker.tokenCount])
  }

  return segments
}
