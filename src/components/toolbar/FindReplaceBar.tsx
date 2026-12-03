import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  Search,
  ChevronUp,
  ChevronDown,
  X,
  Replace,
  CheckCheck,
  Loader2,
} from 'lucide-react'
import { usePdfStore } from '@/stores/usePdfStore'

interface FindMatch {
  kind: 'orig-text' | 'ann-text'
  id: string
  pageNumber: number
  y: number
  x: number
  occurrenceIndex: number
  preview: string
}

export const FindReplaceBar: React.FC = () => {
  const {
    isFindOpen,
    setFindOpen,
    originalTexts,
    annotations,
    currentPage,
    setCurrentPage,
    setSelectedObject,
    setActiveFindHighlight,
    ensureAllPagesExtracted,
    replaceTextMatch,
    replaceAllTextMatches,
    showToast,
  } = usePdfStore()

  const [query, setQuery] = useState('')
  const [replacement, setReplacement] = useState('')
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [showReplace, setShowReplace] = useState(true)
  const [activeIdx, setActiveIdx] = useState(0)
  const [isIndexing, setIsIndexing] = useState(false)

  const searchInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (!isFindOpen) {
      setActiveFindHighlight(null)
      return
    }
    setTimeout(() => {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    }, 30)

    let cancelled = false
    setIsIndexing(true)
    ensureAllPagesExtracted()
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setIsIndexing(false)
      })
    return () => {
      cancelled = true
    }
  }, [isFindOpen, ensureAllPagesExtracted, setActiveFindHighlight])

  const matches = useMemo<FindMatch[]>(() => {
    const q = query
    if (!q) return []
    const needle = caseSensitive ? q : q.toLowerCase()
    const results: FindMatch[] = []

    const collectOccurrences = (
      kind: 'orig-text' | 'ann-text',
      id: string,
      pageNumber: number,
      x: number,
      y: number,
      rawText: string
    ) => {
      const hay = caseSensitive ? rawText : rawText.toLowerCase()
      let from = 0
      let occ = 0
      while (from <= hay.length - needle.length) {
        const idx = hay.indexOf(needle, from)
        if (idx === -1) break
        results.push({
          kind,
          id,
          pageNumber,
          x,
          y,
          occurrenceIndex: occ,
          preview: rawText,
        })
        occ++
        from = idx + Math.max(1, needle.length)
      }
    }

    for (const t of originalTexts) {
      if (t.isDeleted || !t.text) continue
      collectOccurrences('orig-text', t.id, t.pageNumber, t.x, t.y, t.text)
    }
    for (const a of annotations) {
      if (a.type !== 'text' || !a.text) continue
      collectOccurrences('ann-text', a.id, a.pageNumber, a.x, a.y, a.text)
    }

    results.sort((a, b) => {
      if (a.pageNumber !== b.pageNumber) return a.pageNumber - b.pageNumber
      if (Math.abs(a.y - b.y) > 0.5) return a.y - b.y
      if (Math.abs(a.x - b.x) > 0.5) return a.x - b.x
      return a.occurrenceIndex - b.occurrenceIndex
    })
    return results
  }, [query, caseSensitive, originalTexts, annotations])

  useEffect(() => {
    if (!isFindOpen || matches.length === 0) {
      setActiveFindHighlight(null)
      return
    }
    const clamped = Math.min(activeIdx, matches.length - 1)
    if (clamped !== activeIdx) {
      setActiveIdx(clamped)
      return
    }
    const current = matches[clamped]
    if (!current) return

    if (current.pageNumber !== currentPage) {
      setCurrentPage(current.pageNumber)
    }
    setActiveFindHighlight({
      id: current.id,
      query,
      caseSensitive,
    })

    if (current.kind === 'orig-text') {
      const t = originalTexts.find((item) => item.id === current.id)
      if (t) setSelectedObject({ type: 'text', id: t.id, data: t })
    } else {
      const a = annotations.find((item) => item.id === current.id)
      if (a) setSelectedObject({ type: 'text', id: a.id, data: a })
    }
  }, [
    isFindOpen,
    matches,
    activeIdx,
    query,
    caseSensitive,
    currentPage,
    originalTexts,
    annotations,
    setCurrentPage,
    setActiveFindHighlight,
    setSelectedObject,
  ])

  if (!isFindOpen) return null

  const goNext = () => {
    if (matches.length === 0) return
    setActiveIdx((prev) => (prev + 1) % matches.length)
  }

  const goPrev = () => {
    if (matches.length === 0) return
    setActiveIdx((prev) => (prev - 1 + matches.length) % matches.length)
  }

  const handleReplaceCurrent = () => {
    if (matches.length === 0 || !query) return
    const current = matches[Math.min(activeIdx, matches.length - 1)]
    if (!current) return
    const ok = replaceTextMatch(
      current.kind,
      current.id,
      query,
      replacement,
      caseSensitive,
      current.occurrenceIndex
    )
    if (ok) {
      showToast('1 teks diganti')
    }
  }

  const handleReplaceAll = () => {
    if (!query || matches.length === 0) return
    const count = replaceAllTextMatches(query, replacement, caseSensitive)
    if (count > 0) {
      setActiveIdx(0)
      showToast(`${count} kecocokan teks berhasil diganti`)
    }
  }

  const handleClose = () => {
    setActiveFindHighlight(null)
    setFindOpen(false)
  }

  return (
    <div
      className="absolute top-3 right-4 z-40 w-[340px] bg-[#141722]/95 backdrop-blur-md border border-[#2b3044] rounded-xl shadow-2xl p-3 text-xs text-slate-200"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation()
          handleClose()
        }
      }}
    >
      <div className="flex items-center justify-between mb-2">
        <div className="flex items-center gap-1.5 font-semibold text-white">
          <Search className="w-3.5 h-3.5 text-brand-violet" />
          <span>Cari & Ganti Teks</span>
          {isIndexing && <Loader2 className="w-3 h-3 text-slate-400 animate-spin ml-1" />}
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setShowReplace((v) => !v)}
            title="Tampilkan/Sembunyikan Opsi Ganti"
            className={`px-1.5 py-0.5 rounded text-[10px] border transition-colors ${
              showReplace
                ? 'bg-brand-violet/20 border-brand-violet/50 text-purple-200'
                : 'bg-[#1c2030] border-[#2c3144] text-slate-400 hover:text-white'
            }`}
          >
            Ganti
          </button>
          <button
            type="button"
            onClick={handleClose}
            title="Tutup (Esc)"
            className="p-1 rounded-md text-slate-400 hover:text-white hover:bg-[#222638]"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Search Row */}
      <div className="flex items-center gap-1.5">
        <div className="relative flex-1">
          <input
            ref={searchInputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setActiveIdx(0)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                if (e.shiftKey) goPrev()
                else goNext()
              }
            }}
            placeholder="Cari kata di seluruh halaman..."
            className="w-full bg-[#0e1017] border border-[#2a2e42] rounded-lg pl-2.5 pr-16 py-1.5 text-white placeholder:text-slate-500 focus:outline-none focus:border-brand-violet"
          />
          <span className="absolute right-2 top-1/2 -translate-y-1/2 text-[10px] font-mono text-slate-400">
            {query
              ? matches.length > 0
                ? `${Math.min(activeIdx + 1, matches.length)}/${matches.length}`
                : '0/0'
              : ''}
          </span>
        </div>

        <button
          type="button"
          onClick={() => {
            setCaseSensitive((v) => !v)
            setActiveIdx(0)
          }}
          title="Cocokkan Huruf Besar/Kecil (Match Case)"
          className={`px-2 py-1.5 rounded-lg border font-mono text-[11px] font-bold transition-colors ${
            caseSensitive
              ? 'bg-brand-violet text-white border-brand-violet'
              : 'bg-[#1a1d2a] border-[#2a2e42] text-slate-400 hover:text-white'
          }`}
        >
          Aa
        </button>

        <button
          type="button"
          onClick={goPrev}
          disabled={matches.length === 0}
          title="Sebelumnya (Shift+Enter)"
          className="p-1.5 rounded-lg bg-[#1a1d2a] border border-[#2a2e42] text-slate-300 hover:text-white disabled:opacity-40"
        >
          <ChevronUp className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          onClick={goNext}
          disabled={matches.length === 0}
          title="Berikutnya (Enter)"
          className="p-1.5 rounded-lg bg-[#1a1d2a] border border-[#2a2e42] text-slate-300 hover:text-white disabled:opacity-40"
        >
          <ChevronDown className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Replace Row */}
      {showReplace && (
        <div className="mt-2 pt-2 border-t border-[#232738] space-y-2">
          <input
            type="text"
            value={replacement}
            onChange={(e) => setReplacement(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                handleReplaceCurrent()
              }
            }}
            placeholder="Ganti dengan..."
            className="w-full bg-[#0e1017] border border-[#2a2e42] rounded-lg px-2.5 py-1.5 text-white placeholder:text-slate-500 focus:outline-none focus:border-brand-violet"
          />

          <div className="flex items-center justify-between gap-2">
            <span className="text-[10px] text-slate-400">
              {matches.length > 0 && matches[Math.min(activeIdx, matches.length - 1)]
                ? `Halaman ${matches[Math.min(activeIdx, matches.length - 1)].pageNumber}`
                : query
                  ? 'Tidak ditemukan'
                  : 'Semua halaman'}
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={handleReplaceCurrent}
                disabled={matches.length === 0}
                className="px-2.5 py-1 rounded-lg bg-[#1f2334] hover:bg-[#2a2f46] border border-[#303650] text-slate-200 flex items-center gap-1 disabled:opacity-40 transition-colors"
              >
                <Replace className="w-3 h-3 text-amber-400" />
                Ganti
              </button>
              <button
                type="button"
                onClick={handleReplaceAll}
                disabled={matches.length === 0}
                className="px-2.5 py-1 rounded-lg bg-brand-violet hover:bg-purple-500 text-white font-semibold flex items-center gap-1 disabled:opacity-40 transition-colors"
              >
                <CheckCheck className="w-3 h-3" />
                Ganti Semua
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
