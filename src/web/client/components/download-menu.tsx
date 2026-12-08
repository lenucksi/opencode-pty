import { useEffect, useRef } from 'react'

import { getAuthToken } from '../../shared/auth-token.ts'

interface DownloadMenuProps {
  sessionId: string
}

const OPTIONS = [
  {
    format: 'plain',
    extension: 'txt',
    label: 'Text (.txt)',
    hint: 'Readable text: control characters removed',
  },
  {
    format: 'raw',
    extension: 'log',
    label: 'Raw with control characters (.log)',
    hint: 'Exactly what the process emitted, escape sequences included',
  },
] as const

/**
 * Download the session transcript.
 *
 * A native `<details>` keeps this dependency-free and keyboard reachable. There
 * are two formats because a transcript has two audiences: people want readable
 * text, tools (and colour debugging) want every escape sequence.
 */
export function DownloadMenu({ sessionId }: DownloadMenuProps) {
  const detailsRef = useRef<HTMLDetailsElement>(null)

  // The log route is authenticated like every other one, and a link cannot carry
  // the header - so the bytes are fetched here and handed to the browser as a blob.
  const download = async (format: string, extension: string) => {
    detailsRef.current?.removeAttribute('open')
    const token = getAuthToken()
    const response = await fetch(`/api/sessions/${sessionId}/log?format=${format}`, {
      headers: token === null ? {} : { Authorization: `Bearer ${token}` },
    })
    if (!response.ok) {
      console.error(`download failed: ${response.status} ${response.statusText}`)
      return
    }
    const url = URL.createObjectURL(await response.blob())
    const link = document.createElement('a')
    link.href = url
    link.download = `${sessionId}.${extension}`
    document.body.append(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  useEffect(() => {
    const close = () => detailsRef.current?.removeAttribute('open')

    const onPointerDown = (event: PointerEvent) => {
      const details = detailsRef.current
      if (!details?.open) return
      if (event.target instanceof Node && !details.contains(event.target)) close()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close()
    }

    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [])

  return (
    <details className="download-menu" ref={detailsRef}>
      <summary className="copy-btn download-menu-toggle" title="Download this session's output">
        Download
      </summary>
      <div className="download-menu-items">
        {OPTIONS.map((option) => (
          <button
            key={option.format}
            type="button"
            className="download-menu-item"
            title={option.hint}
            onClick={() => void download(option.format, option.extension)}
          >
            {option.label}
          </button>
        ))}
      </div>
    </details>
  )
}
