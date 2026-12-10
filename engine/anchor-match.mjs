export const MATCH_LOGIC = {
  ANY: 'any',
  ALL: 'all',
  NOT: 'not',
  NOT_ANY: 'notAny',
}

export function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function parseRegexFromString(key) {
  const m = /^\/([\s\S]+?)\/([gimsuy]*)$/u.exec(key)
  if (m === null) return undefined
  if (/(^|[^\\])\//.test(m[1])) return undefined
  try {
    return new RegExp(m[1].replaceAll('\\/', '/'), m[2])
  } catch {
    return undefined
  }
}

function compileSingle(key, { caseSensitive, wholeWords, useRegex, wordBoundary }) {
  const flags = caseSensitive ? '' : 'i'
  if (useRegex === true) {
    return new RegExp(key, flags)
  }
  if (useRegex === undefined) {
    const auto = parseRegexFromString(key)
    if (auto !== undefined) return auto
  }
  if (wholeWords) {
    if (wordBoundary === 'ascii-token') return new RegExp(key.split(/\s+/).length > 1 ? escapeRegExp(key) : `(?:^|\\W)(${escapeRegExp(key)})(?:$|\\W)`, flags)
    return new RegExp(`(^|[^\\p{L}\\p{N}])(${escapeRegExp(key)})(?![\\p{L}\\p{N}])`, `${flags}u`)
  }
  return new RegExp(escapeRegExp(key), flags)
}

function compileKeyList(list, options) {
  return (Array.isArray(list) ? list : [])
    .map((key) => String(key).trim())
    .filter((key) => key.length > 0)
    .map((key) => ({ key, re: compileSingle(key, options) }))
}

/**
 * @param {object} options
 * @param {string[]} options.keys
 * @param {string[]} [options.secondaryKeys]
 * @param {boolean} [options.caseSensitive]
 * @param {boolean} [options.wholeWords]
 * @param {boolean} [options.useRegex]
 * @param {'any'|'all'|'not'|'notAny'} [options.logic]
 * @param {'scan'|'prefix'} [options.mode]
 * @param {'ascii-token'|'unicode'} [options.wordBoundary]
 * @returns {{ scan: (text: string) => { primary: number, secondary: number, active: boolean } }}
 */
export function createAnchorMatcher(options = {}) {
  const {
    keys = [],
    secondaryKeys = [],
    caseSensitive = false,
    wholeWords = false,
    useRegex = undefined,
    logic = MATCH_LOGIC.ANY,
    mode = 'scan',
    wordBoundary = 'unicode',
  } = options
  if (Object.hasOwn(options, 'stWords')) throw new TypeError('stWords is retired; use wordBoundary')
  if (!['ascii-token', 'unicode'].includes(wordBoundary)) throw new TypeError('Unknown wordBoundary')
  const primaryList = compileKeyList(keys, { caseSensitive, wholeWords, useRegex, wordBoundary })
  const secondaryList = compileKeyList(secondaryKeys, { caseSensitive, wholeWords, useRegex, wordBoundary })

  const scan = (raw) => {
    const text = String(raw ?? '')
    if (mode === 'prefix') {
      const words = (Array.isArray(keys) ? keys : []).map((key) => String(key).trim())
        .filter((key) => key.length > 0)
      if (words.length === 0 || text.length === 0) return { primary: 0, secondary: 0, active: false }
      const hit = words.some((word) => /^[\x20-\x7E]+$/.test(word)
        ? new RegExp(`^${escapeRegExp(word.toLowerCase())}\\b`, 'i').test(text)
        : text.startsWith(word))
      return { primary: hit ? 1 : 0, secondary: 0, active: hit }
    }
    if (primaryList.length === 0 && secondaryList.length === 0) {
      return { primary: 0, secondary: 0, active: false }
    }
    const countHits = (list) => {
      let hits = 0
      for (const { re } of list) {
        re.lastIndex = 0
        if (re.test(text)) hits += 1
      }
      return hits
    }
    const primary = countHits(primaryList)
    const secondary = countHits(secondaryList)
    let active = false
    if (logic === MATCH_LOGIC.ALL) {
      active = primary > 0 && (secondaryList.length === 0 || secondary === secondaryList.length)
    } else if (logic === MATCH_LOGIC.NOT) {
      active = primary > 0 && secondary === 0
    } else if (logic === MATCH_LOGIC.NOT_ANY) {
      active = primary > 0 && secondaryList.length > 0 && secondary < secondaryList.length
    } else {
      active = primary > 0 || secondary > 0
    }
    return { primary, secondary, active }
  }

  return { scan }
}
