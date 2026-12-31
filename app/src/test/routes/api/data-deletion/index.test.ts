import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createHmac } from 'node:crypto'

// vi.mock is hoisted — use vi.hoisted() so factory functions can reference these mocks
const { mockSsmSend, mockDeleteUserData } = vi.hoisted(() => ({
  mockSsmSend: vi.fn(),
  mockDeleteUserData: vi.fn(),
}))

vi.mock('@aws-sdk/client-ssm', () => ({
  // Regular (non-arrow) function so `new SSMClient()` works as a constructor
  SSMClient: vi.fn().mockImplementation(function (this: { send: unknown }) {
    this.send = mockSsmSend
  }),
  GetParameterCommand: vi.fn().mockImplementation(function (
    this: unknown,
    input: { Name: string },
  ) {
    return { Name: input.Name }
  }),
}))

vi.mock('~/routes/api/data-deletion/-lib/delete-user-data', () => ({
  deleteUserData: mockDeleteUserData,
}))

// ---------------------------------------------------------------------------

const TEST_APP_SECRET = 'test-app-secret-abc'
const TEST_HASH_SALT = 'test-hash-salt-xyz'
const TEST_PSID = 'psid_67890'
const TEST_CODE = 'abcdef1234567890abcdef1234567890'

function encodePayload(payload: string): string {
  return Buffer.from(payload).toString('base64url')
}

// 任意の payload 文字列に、正しい秘密鍵で署名する
function signPayload(payload: string, appSecret: string): string {
  const payloadB64 = encodePayload(payload)
  const sigB64 = createHmac('sha256', appSecret).update(payloadB64).digest('base64url')
  return `${sigB64}.${payloadB64}`
}

function payloadObject(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    algorithm: 'HMAC-SHA256',
    issued_at: Math.floor(Date.now() / 1000),
    user_id: TEST_PSID,
    ...overrides,
  }
}

function buildSignedRequest(psid: string, appSecret: string): string {
  return signPayload(JSON.stringify(payloadObject({ user_id: psid })), appSecret)
}

function buildPostRequest(signedRequest: string): Request {
  const body = new URLSearchParams({ signed_request: signedRequest }).toString()
  return new Request('http://localhost/api/data-deletion/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  })
}

// Import handler after mocks are in place
const { handleDataDeletion } = await import('~/routes/api/data-deletion/index')

beforeEach(() => {
  // Use mockReset() rather than vi.clearAllMocks() so the "once" queues are
  // fully flushed between tests (clearAllMocks only clears call history).
  mockSsmSend.mockReset()
  mockDeleteUserData.mockReset()

  vi.stubEnv('META_APP_SECRET_SSM_KEY', '/fumireply/review/meta/app-secret')
  vi.stubEnv('DELETION_LOG_HASH_SALT_SSM_KEY', '/fumireply/review/deletion-log/hash-salt')
  vi.stubEnv('AWS_REGION', 'ap-northeast-1')
  vi.stubEnv('PUBLIC_APP_ORIGIN', 'https://fumireply.example.com')

  // First SSM call → app secret, second → hash salt
  mockSsmSend
    .mockResolvedValueOnce({ Parameter: { Value: TEST_APP_SECRET } })
    .mockResolvedValueOnce({ Parameter: { Value: TEST_HASH_SALT } })

  mockDeleteUserData.mockResolvedValue({ confirmationCode: TEST_CODE, conversationCount: 1 })
})

describe('POST /api/data-deletion/ (handleDataDeletion)', () => {
  it('logs data_deletion_no_match without any ID, and still returns 200', async () => {
    mockDeleteUserData.mockResolvedValueOnce({ confirmationCode: TEST_CODE, conversationCount: 0 })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const sr = buildSignedRequest(TEST_PSID, TEST_APP_SECRET)
    const response = await handleDataDeletion(buildPostRequest(sr))

    expect(response.status).toBe(200)
    expect(warn.mock.calls).toEqual([['{"event":"data_deletion_no_match"}']])
    warn.mockRestore()
  })

  it('returns 200 with url and confirmation_code for valid signed_request', async () => {
    const sr = buildSignedRequest(TEST_PSID, TEST_APP_SECRET)
    const response = await handleDataDeletion(buildPostRequest(sr))

    expect(response.status).toBe(200)
    const body = (await response.json()) as { url: string; confirmation_code: string }
    expect(body.confirmation_code).toBe(TEST_CODE)
    expect(body.url).toBe(`https://fumireply.example.com/data-deletion-status/${TEST_CODE}`)
    expect(body.url).toContain('/data-deletion-status/')
    expect(mockDeleteUserData).toHaveBeenCalledWith(TEST_PSID, TEST_HASH_SALT)
  })

  it('returns 400 for invalid signature (wrong secret)', async () => {
    const sr = buildSignedRequest(TEST_PSID, 'wrong-secret')
    // SSM still returns the correct app secret, but the signed request used a different key
    const response = await handleDataDeletion(buildPostRequest(sr))

    expect(response.status).toBe(400)
    expect(mockDeleteUserData).not.toHaveBeenCalled()
  })

  it('returns 400 when signed_request field is absent', async () => {
    const body = new URLSearchParams({ other_field: 'value' }).toString()
    const request = new Request('http://localhost/api/data-deletion/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    })
    const response = await handleDataDeletion(request)

    expect(response.status).toBe(400)
    expect(mockDeleteUserData).not.toHaveBeenCalled()
  })

  it('returns 500 on database error', async () => {
    mockDeleteUserData.mockRejectedValueOnce(new Error('DB connection failed'))
    const sr = buildSignedRequest(TEST_PSID, TEST_APP_SECRET)
    const response = await handleDataDeletion(buildPostRequest(sr))

    expect(response.status).toBe(500)
  })

  it('returns 500 when META_APP_SECRET_SSM_KEY env var is missing', async () => {
    vi.stubEnv('META_APP_SECRET_SSM_KEY', '')
    const sr = buildSignedRequest(TEST_PSID, TEST_APP_SECRET)
    const response = await handleDataDeletion(buildPostRequest(sr))

    expect(response.status).toBe(500)
    expect(mockDeleteUserData).not.toHaveBeenCalled()
  })

  it('returns 500 when PUBLIC_APP_ORIGIN env var is missing', async () => {
    vi.stubEnv('PUBLIC_APP_ORIGIN', '')
    const sr = buildSignedRequest(TEST_PSID, TEST_APP_SECRET)
    const response = await handleDataDeletion(buildPostRequest(sr))

    expect(response.status).toBe(500)
  })

  it('returns 500 when PUBLIC_APP_ORIGIN is not a valid URL', async () => {
    vi.stubEnv('PUBLIC_APP_ORIGIN', 'not-a-valid-url')
    const sr = buildSignedRequest(TEST_PSID, TEST_APP_SECRET)
    const response = await handleDataDeletion(buildPostRequest(sr))

    expect(response.status).toBe(500)
  })
})

// SSM の値はモジュール内に 5 分間キャッシュされるため、ケースごとに別のパラメータ名を使う。
// 戻り値は呼び出し順ではなくパラメータ名で決める。
describe('handleDataDeletion: 拒否する分岐', () => {
  let seq = 0
  let appSecretKey: string
  let hashSaltKey: string
  let ssmValues: Record<string, string | Error>

  beforeEach(() => {
    seq += 1
    appSecretKey = `/test/${seq}/app-secret`
    hashSaltKey = `/test/${seq}/hash-salt`
    ssmValues = { [appSecretKey]: TEST_APP_SECRET, [hashSaltKey]: TEST_HASH_SALT }

    vi.stubEnv('META_APP_SECRET_SSM_KEY', appSecretKey)
    vi.stubEnv('DELETION_LOG_HASH_SALT_SSM_KEY', hashSaltKey)

    mockSsmSend.mockReset()
    mockSsmSend.mockImplementation(async ({ Name }: { Name: string }) => {
      const value = ssmValues[Name]
      if (value instanceof Error) throw value
      return { Parameter: { Value: value } }
    })
  })

  async function expectStatus(signedRequest: string, status: number): Promise<Response> {
    const response = await handleDataDeletion(buildPostRequest(signedRequest))

    expect(response.status).toBe(status)
    expect(mockDeleteUserData).not.toHaveBeenCalled()
    return response
  }

  // A1〜A4 は署名を正しいままにして、payload だけを変える
  const expectSignedPayloadRejected = (payload: string) =>
    expectStatus(signPayload(payload, TEST_APP_SECRET), 400)

  it.each([
    ['欠落', undefined],
    ['none', 'none'],
    ['HMAC-SHA1', 'HMAC-SHA1'],
  ])('A1: algorithm が HMAC-SHA256 でなければ拒否する (%s)', async (_label, algorithm) => {
    await expectSignedPayloadRejected(JSON.stringify(payloadObject({ algorithm })))
  })

  it.each([
    ['欠落', undefined],
    ['空文字', ''],
    ['数値', 67890],
    ['null', null],
  ])('A2: user_id が空でない文字列でなければ拒否する (%s)', async (_label, userId) => {
    await expectSignedPayloadRejected(JSON.stringify(payloadObject({ user_id: userId })))
  })

  it.each(['{', 'not-json', ''])(
    'A3: payload が JSON として壊れていれば拒否する (%j)',
    async (payload) => {
      await expectSignedPayloadRejected(payload)
    },
  )

  it.each(['null', '123', '"text"', '[]'])(
    'A4: payload がオブジェクトでなければ拒否する (%s)',
    async (payload) => {
      await expectSignedPayloadRejected(payload)
    },
  )

  it('A5: 署名後に user_id を差し替えたら拒否する', async () => {
    const [signature] = buildSignedRequest(TEST_PSID, TEST_APP_SECRET).split('.')
    const forged = encodePayload(JSON.stringify(payloadObject({ user_id: 'psid_other' })))

    await expectStatus(`${signature}.${forged}`, 400)
  })

  it.each([
    ['途中で切った署名', 10],
    ['空の署名', 0],
  ])('A6: 長さの違う署名は例外にせず拒否する (%s)', async (_label, length) => {
    const [signature, payload] = buildSignedRequest(TEST_PSID, TEST_APP_SECRET).split('.')

    await expectStatus(`${signature.slice(0, length)}.${payload}`, 400)
  })

  it('A7: "." がなければ拒否する', async () => {
    await expectStatus('signed-request-without-separator', 400)
  })

  it.each([
    ['SSM が例外を返す', new Error('SSM unavailable')],
    ['値が空', ''],
  ])('A8: app secret を取得できなければ 500 (%s)', async (_label, value) => {
    ssmValues[appSecretKey] = value

    const response = await expectStatus(buildSignedRequest(TEST_PSID, TEST_APP_SECRET), 500)
    expect(await response.text()).toBe('Failed to fetch app secret')
  })

  it('A9: hash salt を取得できなければ 500', async () => {
    ssmValues[hashSaltKey] = new Error('SSM unavailable')

    const response = await expectStatus(buildSignedRequest(TEST_PSID, TEST_APP_SECRET), 500)
    expect(await response.text()).toBe('Failed to fetch hash salt')
  })

  it('A10: hash salt の環境変数がなければ 500', async () => {
    vi.stubEnv('DELETION_LOG_HASH_SALT_SSM_KEY', '')

    const response = await expectStatus(buildSignedRequest(TEST_PSID, TEST_APP_SECRET), 500)
    expect(await response.text()).toBe('Server misconfiguration')
  })
})
