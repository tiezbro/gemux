import { isAbsolute, relative, sep } from 'node:path'
import picomatch from 'picomatch'

export function inside(root: string, path: string) {
  const subpath = relative(root, path)
  return !isAbsolute(subpath) && subpath !== '..' && !subpath.startsWith('..' + sep)
}

// Advance the restricted glob by the directory prefix. A globstar consumes zero
// or more components. Keep both possible matches without re-rooting a grant.
export function narrow(globs: string[], prefix: string, nocase = false) {
  let states = new Set(globs)
  for (const part of prefix.split(sep)) {
    const next = new Set<string>()
    for (const pattern of states) {
      const pieces = pattern.split('/')
      let index = 0
      while (pieces[index] === '**') {
        next.add(pieces.slice(index).join('/'))
        index++
      }
      if (pieces[index] && pieces.length > index + 1 &&
          picomatch.isMatch(part, pieces[index], { dot: true, noext: true, nonegate: true, nocase })) {
        next.add(pieces.slice(index + 1).join('/'))
      }
    }
    states = next
  }
  return [...states]
}
