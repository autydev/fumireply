import { m } from '~/paraglide/messages'

// 名前を取得できていない会話は、PSID の全桁の代わりに末尾 4 桁で区別する (#74)。
export function customerDisplayName(name: string | null, psid: string): string {
  return name || m.customer_unnamed({ suffix: psid.slice(-4) })
}
