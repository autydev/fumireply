// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

const { send } = vi.hoisted(() => ({ send: vi.fn() }))
vi.mock('@aws-sdk/client-sqs', () => ({
  SQSClient: class {
    send = send
  },
  SendMessageCommand: class {
    constructor(public input: { MessageBody: string }) {}
  },
}))
vi.mock('~/server/env', () => ({
  env: { AWS_REGION: 'ap-northeast-1', SQS_QUEUE_URL: 'https://sqs.test/q' },
}))

import { enqueueDraftJob } from './sqs'

describe('enqueueDraftJob', () => {
  // #85: ワーカーは draftId の行に本文を書く
  it('再生成する下書きの ID を送る', async () => {
    await enqueueDraftJob({ conversationId: 'c', triggerType: 'regenerate', draftId: 'd' })

    expect(JSON.parse(send.mock.calls[0][0].input.MessageBody)).toEqual({
      jobType: 'draft',
      conversationId: 'c',
      triggerType: 'regenerate',
      draftId: 'd',
    })
  })
})
