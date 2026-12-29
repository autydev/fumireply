import { describe, expect, it } from 'vitest'
import { m } from '~/paraglide/messages'
import { customerDisplayName } from './customer-name'

describe('customerDisplayName', () => {
  it('returns the stored name', () => {
    expect(customerDisplayName('山田 太郎', '9876543210001234')).toBe('山田 太郎')
  })

  it.each([null, ''])('labels %j with the last 4 digits of the PSID', (name) => {
    expect(customerDisplayName(name, '9876543210001234')).toBe(m.customer_unnamed({ suffix: '1234' }))
  })
})
