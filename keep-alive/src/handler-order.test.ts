// #129: keep-alive の失敗で 90 日削除が止まらないこと
import { describe, expect, it, vi } from 'vitest'

const { queries } = vi.hoisted(() => ({ queries: [] as string[] }))

vi.mock('postgres', () => ({
  default: (url: string) => {
    const sql = (strings: TemplateStringsArray) => {
      queries.push(url)
      if (url === 'ping-url') return Promise.reject(new Error(`ping failed: ${strings[0]}`))
      return Promise.resolve(Object.assign([], { count: 0 }))
    }
    return Object.assign(sql, { end: () => Promise.resolve() })
  },
}))
vi.mock('@aws-sdk/client-ssm', () => ({
  SSMClient: class {
    send = (cmd: { input: { Name: string } }) =>
      Promise.resolve({
        Parameter: { Value: cmd.input.Name.endsWith('service-role') ? 'admin-url' : 'ping-url' },
      })
  },
  GetParameterCommand: class {
    constructor(public input: unknown) {}
  },
}))
vi.mock('@aws-sdk/client-sns', () => ({
  SNSClient: class {
    send = () => Promise.resolve({})
  },
  PublishCommand: class {},
}))

describe('handler', () => {
  it('ping が失敗し続けても削除を実行し、最後に例外を出す', async () => {
    vi.useFakeTimers()
    vi.stubEnv('AWS_REGION', 'ap-northeast-1')
    const { handler } = await import('./handler')

    const result = handler()
    result.catch(() => {})
    await vi.runAllTimersAsync()

    await expect(result).rejects.toThrow('ping failed')
    expect(queries).toContain('admin-url')
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })
})
