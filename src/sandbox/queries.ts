import { z } from 'zod'

/** The reader and MCP discovery use identical constraints, including cursor and context limits. */
export const filePath = z.string().min(1).regex(/^[^\0\r\n]+$/)
export const baseRef = z.string().max(256).regex(/^(?!.*\.\.)[a-zA-Z0-9_][a-zA-Z0-9._/-]*(?:[~^]\d*)*$/)
const path = filePath.optional()
const cursor = z.string().min(1).max(256).optional()
const context = z.int().min(0).max(100).optional()
const glob = z.string().min(1).max(512).optional()
const positive = z.int().positive()
export const slice = z.strictObject({
  path: filePath, start_line: positive.optional(), end_line: positive.optional(),
}).refine(item => (item.start_line ?? 1) <= (item.end_line ?? Infinity))
export const batch = z.strictObject({ items: z.array(slice).min(1).max(10), cursor })
export const outline = z.strictObject({ path, glob, cursor })
export const search = z.strictObject({
  path, glob, context, cursor, pattern: z.string().min(1).max(4096), literal: z.boolean().optional(),
})
export const diff = z.strictObject({
  view: z.enum(['unstaged', 'staged', 'base', 'turn']).optional(),
  base_ref: baseRef.optional(), context, path, cursor,
})
export function validDiff(input: z.infer<typeof diff>) {
  return input.base_ref ? !input.view || input.view === 'base' : input.view !== 'base'
}
