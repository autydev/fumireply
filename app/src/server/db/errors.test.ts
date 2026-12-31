import { describe, expect, it } from 'vitest'
import { isUniqueViolation, META_MESSAGE_ID_UNIQUE } from './errors'

const violation = { code: '23505', constraint_name: META_MESSAGE_ID_UNIQUE }
// drizzle は DB のエラーを cause に入れて投げる (DrizzleQueryError)
const wrap = (cause: unknown) => new Error('Failed query', { cause })

describe('isUniqueViolation', () => {
  it.each([
    { name: '包まれていない違反', err: violation },
    { name: 'cause に包まれた違反', err: wrap(violation) },
    { name: 'cause が 2 段の違反', err: wrap(wrap(violation)) },
  ])('$name は true', ({ err }) => {
    expect(isUniqueViolation(err, META_MESSAGE_ID_UNIQUE)).toBe(true)
  })

  it.each([
    { name: '別の制約名', err: wrap({ ...violation, constraint_name: 'other_unique' }) },
    { name: '別のエラーコード', err: wrap({ ...violation, code: '23503' }) },
    { name: 'cause のないエラー', err: new Error('boom') },
    { name: 'null', err: null },
  ])('$name は false', ({ err }) => {
    expect(isUniqueViolation(err, META_MESSAGE_ID_UNIQUE)).toBe(false)
  })
})
