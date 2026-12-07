import type { SplitByTokensOptions, TokenEstimationOptions } from './types.ts'
import { SegmentWalker } from './segments.ts'

export * from './types.ts'

export function isWithinTokenLimit(
  text: string,
  tokenLimit: number,
  options?: TokenEstimationOptions,
): boolean {
  if (!text) return tokenLimit >= 0

  const walker = new SegmentWalker(text, options)
  let tokenCount = 0
  while (walker.next()) {
    tokenCount += walker.tokenCount
    if (tokenCount > tokenLimit) return false
  }

  return tokenCount <= tokenLimit
}

/** Estimates the number of tokens in a text string using heuristic rules. */
export function estimateTokenCount(text?: string, options?: TokenEstimationOptions): number {
  if (!text) return 0

  const walker = new SegmentWalker(text, options)
  let tokenCount = 0
  while (walker.next()) tokenCount += walker.tokenCount

  return tokenCount
}

/** Extracts a portion of text based on token positions, similar to `Array.prototype.slice()`. */
export function sliceByTokens(
  text: string,
  start: number = 0,
  end?: number,
  options?: TokenEstimationOptions,
): string {
  if (!text) return ''

  const totalTokens =
    start < 0 || (end !== undefined && end < 0) ? estimateTokenCount(text, options) : 0
  const normalizedStart = start < 0 ? Math.max(0, totalTokens + start) : Math.max(0, start)
  const normalizedEnd =
    end === undefined ? Infinity : end < 0 ? Math.max(0, totalTokens + end) : end

  if (normalizedStart >= normalizedEnd) return ''

  const walker = new SegmentWalker(text, options)
  let sliceStart = -1
  let sliceEnd = 0
  let tokenPosition = 0

  while (tokenPosition < normalizedEnd && walker.next()) {
    const nextTokenPosition = tokenPosition + walker.tokenCount

    // A zero-token segment belongs to the slice that starts at its position.
    if (
      sliceStart < 0 &&
      (tokenPosition >= normalizedStart || nextTokenPosition > normalizedStart)
    ) {
      sliceStart =
        tokenPosition < normalizedStart
          ? toTextOffset(text, walker, normalizedStart - tokenPosition)
          : walker.start
      if (normalizedEnd === Infinity) return text.slice(sliceStart)
    }
    if (sliceStart >= 0) {
      sliceEnd =
        nextTokenPosition > normalizedEnd
          ? toTextOffset(text, walker, normalizedEnd - tokenPosition)
          : walker.end
    }

    tokenPosition = nextTokenPosition
  }

  return sliceStart < 0 ? '' : text.slice(sliceStart, sliceEnd)
}

export function splitByTokens(
  text: string,
  tokensPerChunk: number,
  options: SplitByTokensOptions = {},
): string[] {
  if (!text || tokensPerChunk <= 0) return []

  // The break below caps the overlap's tokens; the clamp also ends the walk at
  // that cap, before it collects zero-token whitespace.
  const overlap = Math.min(options.overlap ?? 0, tokensPerChunk - 1)

  const walker = new SegmentWalker(text, options)
  const chunks: string[] = []
  let segmentStarts: number[] = []
  let segmentTokenCounts: number[] = []
  let currentTokenCount = 0
  // Overlap segments alone don't justify a trailing chunk – it would only
  // duplicate the end of the previous chunk.
  let hasUnchunkedSegments = false

  while (walker.next()) {
    segmentStarts.push(walker.start)
    segmentTokenCounts.push(walker.tokenCount)
    currentTokenCount += walker.tokenCount
    hasUnchunkedSegments = true

    if (currentTokenCount >= tokensPerChunk) {
      chunks.push(text.slice(segmentStarts[0], walker.end))
      hasUnchunkedSegments = false

      let overlapIndex = segmentStarts.length
      currentTokenCount = 0
      while (overlapIndex > 0 && currentTokenCount < overlap) {
        const overlapCandidateTokenCount = segmentTokenCounts[overlapIndex - 1]!
        // Overlap that reaches the target would close the next chunk at once,
        // repeating a long segment chunk after chunk.
        if (currentTokenCount + overlapCandidateTokenCount >= tokensPerChunk) break

        currentTokenCount += overlapCandidateTokenCount
        overlapIndex--
      }

      segmentStarts = segmentStarts.slice(overlapIndex)
      segmentTokenCounts = segmentTokenCounts.slice(overlapIndex)
    }
  }

  if (hasUnchunkedSegments) chunks.push(text.slice(segmentStarts[0]))

  return chunks
}

/**
 * Maps a token offset inside the walker's current segment to a text offset.
 * Counts code points rather than UTF-16 units, so a cut never splits a
 * surrogate pair. Both ends of a slice round the same way, so adjacent slices
 * meet without a gap or a repeated character.
 */
function toTextOffset(
  text: string,
  { start, end, tokenCount }: SegmentWalker,
  tokenOffset: number,
): number {
  const characters = Array.from(text.slice(start, end))
  const characterIndex = Math.round((tokenOffset / tokenCount) * characters.length)
  return start + characters.slice(0, characterIndex).join('').length
}
