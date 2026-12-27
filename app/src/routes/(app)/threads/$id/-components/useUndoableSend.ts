import { useCallback, useEffect, useRef, useState } from 'react'

// #86: 送信を数秒遅らせて、取り消せるようにする。猶予の間に画面を離れる (別の会話に移る、
// 画面が隠れる) ときはすぐ送る。送ったつもりの返信が、黙って消えないようにするため。
// タブを閉じようとしたときはブラウザの警告を出す。
export function useUndoableSend(delaySeconds = 5) {
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null)
  const jobRef = useRef<(() => void) | null>(null)
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)

  // 待っている送信を取り出して、タイマーを止める
  const take = useCallback(() => {
    if (timerRef.current !== null) clearInterval(timerRef.current)
    timerRef.current = null
    const job = jobRef.current
    jobRef.current = null
    setSecondsLeft(null)
    return job
  }, [])

  const flush = useCallback(() => take()?.(), [take])
  const cancel = useCallback(() => void take(), [take])
  const isQueued = useCallback(() => jobRef.current !== null, [])

  const start = useCallback(
    (job: () => void) => {
      if (jobRef.current) return
      jobRef.current = job
      // 端末の休止などでタイマーが遅れても、猶予が延びないように期限の時刻で数える
      const deadline = Date.now() + delaySeconds * 1000
      setSecondsLeft(delaySeconds)
      timerRef.current = setInterval(() => {
        const left = Math.ceil((deadline - Date.now()) / 1000)
        if (left <= 0) flush()
        else setSecondsLeft(left)
      }, 1000)
    },
    [delaySeconds, flush],
  )

  useEffect(() => {
    // スマホではアプリを切り替えるとタイマーが止まり、そのまま破棄されることがある
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flush()
    }
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!jobRef.current) return
      e.preventDefault()
      e.returnValue = ''
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('beforeunload', onBeforeUnload)
      flush()
    }
  }, [flush])

  return { secondsLeft, start, cancel, flush, isQueued }
}
