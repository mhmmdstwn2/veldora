import { create } from 'zustand'
import {
  DocumentInfo,
  PageThumbnail,
  ToolType,
  FitMode,
  AnnotationItem,
  RecentDocument,
  DetectedSignatureSpot,
  PdfTextElement,
  PdfImageElement,
  PdfOutlineItem,
  SelectedObject,
  WatermarkOptions,
  PageNumberOptions,
  CropOptions,
  OcrProgress,
  TextRun,
} from '@/types'
import { PdfLoader } from '@/core/pdf/pdf-loader'
import { PdfContentExtractor } from '@/core/pdf/pdf-content-extractor'
import { SignatureDetector } from '@/core/pdf/signature-detector'
import { PdfEditor } from '@/core/pdf/pdf-editor'
import { getEffectiveRuns, normalizeRuns, runsToPlainText } from '@/core/pdf/rich-text'
import { getFileAdapter } from '@/adapters'
import { SavedDraft, clearLatestDraft } from '@/services/draft-storage'

export interface ConfirmDialogState {
  title: string
  message: string
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
  onConfirm: () => void | Promise<void>
}

interface UpdateOpts {
  recordHistory?: boolean
}

const MAX_HISTORY_ENTRIES = 45

function pushBoundedHistory(
  history: {
    annotations: AnnotationItem[]
    originalTexts: PdfTextElement[]
    originalImages: PdfImageElement[]
  }[],
  historyIndex: number,
  entry: {
    annotations: AnnotationItem[]
    originalTexts: PdfTextElement[]
    originalImages: PdfImageElement[]
  }
) {
  const sliced = history.slice(0, historyIndex + 1)
  sliced.push(entry)
  if (sliced.length > MAX_HISTORY_ENTRIES) {
    sliced.shift()
  }
  return {
    history: sliced,
    historyIndex: sliced.length - 1,
  }
}

function rotateRectCW(
  x: number,
  y: number,
  w: number,
  h: number,
  steps90: number,
  swapDimensions: boolean
) {
  let nx = x
  let ny = y
  let nw = w
  let nh = h
  const s = ((steps90 % 4) + 4) % 4
  for (let i = 0; i < s; i++) {
    const prevX = nx
    const prevY = ny
    const prevW = nw
    const prevH = nh
    nx = Math.max(0, Math.min(98, 100 - prevY - prevH))
    ny = Math.max(0, Math.min(98, prevX))
    if (swapDimensions) {
      nw = prevH
      nh = prevW
    }
  }
  return {
    x: Math.round(nx * 100) / 100,
    y: Math.round(ny * 100) / 100,
    width: Math.round(nw * 100) / 100,
    height: Math.round(nh * 100) / 100,
  }
}

function rotatePointsCW(points: Array<{ x: number; y: number }>, steps90: number) {
  const s = ((steps90 % 4) + 4) % 4
  let out = points
  for (let i = 0; i < s; i++) {
    out = out.map((pt) => ({
      x: Math.round((100 - pt.y) * 100) / 100,
      y: Math.round(pt.x * 100) / 100,
    }))
  }
  return out
}

function replaceTextInRuns(
  runs: TextRun[],
  query: string,
  replacement: string,
  caseSensitive: boolean,
  targetOccurrence?: number
): { runs: TextRun[]; text: string; count: number } {
  if (!query) {
    const text = runsToPlainText(runs)
    return { runs, text, count: 0 }
  }

  interface StyledChar {
    ch: string
    bold?: boolean
    italic?: boolean
    underline?: boolean
    color?: string
  }

  const chars: StyledChar[] = []
  for (const r of runs) {
    for (const ch of r.text) {
      chars.push({
        ch,
        bold: r.bold,
        italic: r.italic,
        underline: r.underline,
        color: r.color,
      })
    }
  }

  const plain = chars.map((c) => c.ch).join('')
  const haystack = caseSensitive ? plain : plain.toLowerCase()
  const needle = caseSensitive ? query : query.toLowerCase()

  const matchStarts: number[] = []
  let from = 0
  while (from <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, from)
    if (idx === -1) break
    matchStarts.push(idx)
    from = idx + Math.max(1, needle.length)
  }

  if (matchStarts.length === 0) {
    return { runs, text: plain, count: 0 }
  }

  const indicesToReplace =
    targetOccurrence !== undefined
      ? matchStarts[targetOccurrence] !== undefined
        ? [matchStarts[targetOccurrence]]
        : []
      : matchStarts

  if (indicesToReplace.length === 0) {
    return { runs, text: plain, count: 0 }
  }

  // Apply replacements from end to start so earlier indices remain valid
  const nextChars = [...chars]
  for (let i = indicesToReplace.length - 1; i >= 0; i--) {
    const start = indicesToReplace[i]
    const styleRef = nextChars[start] || { bold: false, italic: false }
    const repChars: StyledChar[] = Array.from(replacement).map((ch) => ({
      ch,
      bold: styleRef.bold,
      italic: styleRef.italic,
      underline: styleRef.underline,
      color: styleRef.color,
    }))
    nextChars.splice(start, query.length, ...repChars)
  }

  const rebuilt: TextRun[] = []
  for (const c of nextChars) {
    const prev = rebuilt[rebuilt.length - 1]
    if (
      prev &&
      Boolean(prev.bold) === Boolean(c.bold) &&
      Boolean(prev.italic) === Boolean(c.italic) &&
      Boolean(prev.underline) === Boolean(c.underline) &&
      (prev.color || '') === (c.color || '')
    ) {
      prev.text += c.ch
    } else {
      rebuilt.push({
        text: c.ch,
        bold: c.bold,
        italic: c.italic,
        underline: c.underline,
        color: c.color,
      })
    }
  }

  const normalized = normalizeRuns(rebuilt)
  return {
    runs: normalized,
    text: runsToPlainText(normalized),
    count: indicesToReplace.length,
  }
}

interface PdfState {
  originalDocBytes: Uint8Array | null
  currentDoc: DocumentInfo | null
  pdfJsDoc: any | null
  pages: PageThumbnail[]
  currentPage: number
  zoom: number
  fitMode: FitMode
  rotation: number
  activeTool: ToolType
  activeModal: string | null
  annotations: AnnotationItem[]
  history: {
    annotations: AnnotationItem[]
    originalTexts: PdfTextElement[]
    originalImages: PdfImageElement[]
  }[]
  historyIndex: number
  isLoading: boolean
  errorMessage: string | null
  recentFiles: RecentDocument[]
  color: string
  fontSize: number
  hasStructuralEdits: boolean

  // Confirmation modal state (replaces window.confirm)
  confirmDialog: ConfirmDialogState | null
  openConfirm: (opts: ConfirmDialogState) => void
  closeConfirm: () => void
  showError: (msg: string) => void
  clearError: () => void

  // Original PDF content elements (True PDF Editing)
  originalTexts: PdfTextElement[]
  originalImages: PdfImageElement[]
  outline: PdfOutlineItem[]
  selectedObject: SelectedObject | null
  selectedIds: string[]

  // Clipboard & Find/Replace
  clipboardItem: Omit<AnnotationItem, 'id' | 'createdAt' | 'pageNumber'> | null
  clipboardItems: Array<Omit<AnnotationItem, 'id' | 'createdAt' | 'pageNumber'>>
  isFindOpen: boolean
  setFindOpen: (open: boolean) => void
  activeFindHighlight: { id: string; query: string; caseSensitive: boolean } | null
  setActiveFindHighlight: (
    target: { id: string; query: string; caseSensitive: boolean } | null
  ) => void

  // UI Panels state
  isPropertiesOpen: boolean
  leftSidebarTab: 'pages' | 'outline' | 'layers'

  // Document enhancements
  watermarkOptions: WatermarkOptions | null
  pageNumberOptions: PageNumberOptions | null

  // Mode: Canva-style Content Editor vs EmbedPDF Review/Form
  editorMode: 'content' | 'review'
  setEditorMode: (mode: 'content' | 'review') => void
  reviewDocBytes: Uint8Array | null
  reviewLastSyncedAt: number | null
  toastMessage: string | null
  showToast: (msg: string) => void
  syncToReview: () => Promise<Uint8Array | null>
  setReviewDocBytes: (bytes: Uint8Array | null, docName?: string) => void

  // Signature Detection
  detectedSignatureSpots: DetectedSignatureSpot[]
  activeSignatureSpot: DetectedSignatureSpot | null
  savedSignature: string | null

  // OCR state
  isOcrRunning: boolean
  ocrProgress: OcrProgress | null

  // Actions
  loadDocumentFromData: (data: Uint8Array, name: string, path?: string) => Promise<void>
  restoreFromDraft: (draft: SavedDraft) => Promise<void>
  openFileWithPicker: () => Promise<void>
  closeDocument: () => void
  setCurrentPage: (page: number) => void
  setZoom: (zoom: number) => void
  setFitMode: (mode: FitMode) => void
  setRotation: (deg: number) => void
  rotateCurrentPage: (deg: number, targetPageNumber?: number) => void
  setActiveTool: (tool: ToolType) => void
  setActiveModal: (modal: string | null) => void
  setColor: (color: string) => void
  setFontSize: (size: number) => void

  // Original Content Extraction & Actions
  extractPageContent: (pageNumber: number) => Promise<void>
  ensureAllPagesExtracted: () => Promise<void>
  extractDocumentOutline: () => Promise<void>
  updateOriginalText: (id: string, updates: Partial<PdfTextElement>, opts?: UpdateOpts) => void
  commitTextEdit: (id: string, updates: Partial<PdfTextElement>) => Promise<void>
  deleteOriginalText: (id: string) => Promise<void>
  updateOriginalImage: (id: string, updates: Partial<PdfImageElement>, opts?: UpdateOpts) => void
  deleteOriginalImage: (id: string) => void
  replaceOriginalImage: (id: string, dataUrl: string) => void

  // Object Selection & Panels
  setSelectedObject: (obj: SelectedObject | null) => void
  setSelectedIds: (ids: string[]) => void
  toggleSelectedId: (id: string) => void
  clearSelection: () => void
  selectAllOnPage: (pageNumber?: number) => number
  moveObjectsByDelta: (
    items: Array<{ id: string; kind: 'annotation' | 'orig-text' | 'orig-image'; x: number; y: number }>,
    opts?: UpdateOpts
  ) => void
  deleteSelectedObjects: (ids?: string[]) => number
  applyBulkAlignment: (ids: string[], alignment: 'left' | 'center' | 'right' | 'justify') => void
  applyBulkTextFormat: (ids: string[], format: 'bold' | 'italic' | 'underline') => void
  applyBulkColor: (ids: string[], color: string) => void
  setPropertiesOpen: (open: boolean) => void
  setLeftSidebarTab: (tab: 'pages' | 'outline' | 'layers') => void

  // Page Operations
  insertBlankPage: (afterPageNumber?: number) => Promise<void>
  deletePageFromDoc: (pageNumber: number) => Promise<void>
  duplicateCurrentPage: () => Promise<void>
  cropCurrentPage: (crop: CropOptions) => Promise<void>
  setWatermark: (options: WatermarkOptions | null) => void
  setPageNumbers: (options: PageNumberOptions | null) => void

  // Annotations & History & Clipboard
  addAnnotation: (item: Omit<AnnotationItem, 'id' | 'createdAt'>) => string
  updateAnnotation: (id: string, updates: Partial<AnnotationItem>, opts?: UpdateOpts) => void
  removeAnnotation: (id: string) => void
  clearAnnotations: () => void
  commitHistorySnapshot: () => void
  undo: () => void
  redo: () => void
  canUndo: () => boolean
  canRedo: () => boolean
  copySelectedObject: (fallbackAnnId?: string | string[] | null) => boolean
  pasteClipboardObject: () => string | null
  duplicateSelectedObject: (fallbackAnnId?: string | string[] | null) => string | null

  // Find & Replace
  replaceTextMatch: (
    kind: 'orig-text' | 'ann-text',
    id: string,
    search: string,
    replaceWith: string,
    caseSensitive: boolean,
    occurrenceIndex?: number
  ) => boolean
  replaceAllTextMatches: (
    search: string,
    replaceWith: string,
    caseSensitive: boolean
  ) => number

  // Signature Spot Actions
  scanSignatureSpots: (pageNumber?: number) => Promise<void>
  setActiveSignatureSpot: (spot: DetectedSignatureSpot | null) => void
  setSavedSignature: (dataUrl: string) => void

  // OCR Actions
  setOcrRunning: (running: boolean) => void
  setOcrProgress: (progress: OcrProgress | null) => void
  applyOcrEditableText: (elements: PdfTextElement[]) => void

  // Recent files
  loadRecentFiles: () => Promise<void>
}

export const usePdfStore = create<PdfState>((set, get) => ({
  originalDocBytes: null,
  currentDoc: null,
  pdfJsDoc: null,
  pages: [],
  currentPage: 1,
  zoom: 1.0,
  fitMode: 'custom',
  rotation: 0,
  activeTool: 'select',
  activeModal: null,
  annotations: [],
  history: [{ annotations: [], originalTexts: [], originalImages: [] }],
  historyIndex: 0,
  isLoading: false,
  errorMessage: null,
  recentFiles: [],
  color: '#8b5cf6',
  fontSize: 14,
  hasStructuralEdits: false,

  confirmDialog: null,
  openConfirm: (opts) => set({ confirmDialog: opts }),
  closeConfirm: () => set({ confirmDialog: null }),
  showError: (msg: string) => {
    set({ errorMessage: msg })
    setTimeout(() => {
      if (get().errorMessage === msg) {
        set({ errorMessage: null })
      }
    }, 5200)
  },
  clearError: () => set({ errorMessage: null }),

  originalTexts: [],
  originalImages: [],
  outline: [],
  selectedObject: null,
  selectedIds: [],

  clipboardItem: null,
  clipboardItems: [],
  isFindOpen: false,
  setFindOpen: (open: boolean) => set({ isFindOpen: open }),
  activeFindHighlight: null,
  setActiveFindHighlight: (target) => set({ activeFindHighlight: target }),

  isPropertiesOpen: false,
  leftSidebarTab: 'pages',
  watermarkOptions: null,
  pageNumberOptions: null,
  editorMode: 'content',
  setEditorMode: (mode: 'content' | 'review') => set({ editorMode: mode }),
  reviewDocBytes: null,
  reviewLastSyncedAt: null,
  toastMessage: null,
  showToast: (msg: string) => {
    set({ toastMessage: msg })
    setTimeout(() => {
      if (get().toastMessage === msg) {
        set({ toastMessage: null })
      }
    }, 3200)
  },
  syncToReview: async () => {
    const state = get()
    if (!state.originalDocBytes) return null
    try {
      const pageRotations: Record<number, number> = {}
      for (const p of state.pages) {
        if (p.rotation % 360 !== 0) {
          pageRotations[p.pageNumber] = p.rotation
        }
      }
      const rendered = await PdfEditor.exportFullEditedPdf(state.originalDocBytes, {
        annotations: state.annotations,
        originalTexts: state.originalTexts,
        originalImages: state.originalImages,
        watermark: state.watermarkOptions ?? undefined,
        pageNumbers: state.pageNumberOptions ?? undefined,
        pageRotations,
      })
      const copy = new Uint8Array(rendered.slice())
      set({
        reviewDocBytes: copy,
        reviewLastSyncedAt: Date.now(),
      })
      // Push live update to connected LAN viewers if hosting
      const api = (window as any)?.electronAPI
      if (api?.liveShareUpdatePdf) {
        api.liveShareUpdatePdf(copy, state.currentDoc?.name || 'document.pdf').catch(() => {})
      }
      state.showToast('Tersimpan ke Form & Review (POV Pembaca)')
      return copy
    } catch (err: any) {
      console.error('syncToReview failed:', err)
      state.showError(`Gagal sinkron ke Form & Review: ${err?.message || err}`)
      return null
    }
  },
  setReviewDocBytes: (bytes: Uint8Array | null, docName?: string) => {
    set((state) => ({
      reviewDocBytes: bytes,
      reviewLastSyncedAt: bytes ? Date.now() : null,
      currentDoc:
        bytes && !state.currentDoc
          ? {
              name: docName || 'Live Shared Review.pdf',
              size: bytes.byteLength,
              pageCount: 1,
              data: bytes,
            }
          : state.currentDoc,
    }))
  },

  detectedSignatureSpots: [],
  activeSignatureSpot: null,
  savedSignature:
    typeof localStorage !== 'undefined'
      ? localStorage.getItem('veldora_saved_signature')
      : null,

  isOcrRunning: false,
  ocrProgress: null,

  loadDocumentFromData: async (data: Uint8Array, name: string, path?: string) => {
    set({ isLoading: true, errorMessage: null })
    try {
      const originalDocBytes = new Uint8Array(data.slice())
      const pdfJsDoc = await PdfLoader.loadDocument(originalDocBytes.slice())
      const pageCount = pdfJsDoc.numPages

      const pages: PageThumbnail[] = []
      for (let i = 1; i <= pageCount; i++) {
        let w = 595
        let h = 842
        try {
          const p = await pdfJsDoc.getPage(i)
          const vp = p.getViewport({ scale: 1.0 })
          w = Math.round(vp.width)
          h = Math.round(vp.height)
        } catch {
          // fallback A4
        }
        pages.push({
          pageNumber: i,
          width: w,
          height: h,
          rotation: 0,
        })
      }

      const docInfo: DocumentInfo = {
        name,
        path,
        size: data.byteLength,
        pageCount,
        data: originalDocBytes.slice(),
      }

      set({
        originalDocBytes,
        reviewDocBytes: null,
        reviewLastSyncedAt: null,
        currentDoc: docInfo,
        pdfJsDoc,
        pages,
        currentPage: 1,
        zoom: 1.0,
        annotations: [],
        originalTexts: [],
        originalImages: [],
        outline: [],
        selectedObject: null,
        selectedIds: [],
        history: [{ annotations: [], originalTexts: [], originalImages: [] }],
        historyIndex: 0,
        isLoading: false,
        hasStructuralEdits: false,
        watermarkOptions: null,
        pageNumberOptions: null,
        isFindOpen: false,
        activeFindHighlight: null,
        detectedSignatureSpots: [],
        activeSignatureSpot: null,
      })

      // Add to recent files
      const adapter = getFileAdapter()
      await adapter.addRecentFile({
        name,
        path,
        size: data.byteLength,
        pageCount,
      })
      get().loadRecentFiles()

      // Extract outline and original content for page 1
      get().extractDocumentOutline()
      get().extractPageContent(1)
      get().scanSignatureSpots(1)

      // Generate thumbnails asynchronously in background
      setTimeout(async () => {
        const currentPdfJs = get().pdfJsDoc
        if (currentPdfJs !== pdfJsDoc) return
        const updatedPages = [...get().pages]
        for (let i = 1; i <= Math.min(pageCount, 25); i++) {
          try {
            const rot = updatedPages[i - 1]?.rotation || 0
            const thumb = await PdfLoader.generateThumbnail(pdfJsDoc, i, 160, rot)
            updatedPages[i - 1] = {
              ...updatedPages[i - 1],
              dataUrl: thumb,
            }
          } catch {
            // ignore
          }
        }
        if (get().pdfJsDoc === pdfJsDoc) {
          set({ pages: updatedPages })
        }
      }, 50)
    } catch (err: any) {
      console.error('Failed to open PDF:', err)
      set({
        isLoading: false,
        errorMessage: err.message || 'Failed to load PDF document.',
      })
    }
  },

  restoreFromDraft: async (draft: SavedDraft) => {
    set({ isLoading: true, errorMessage: null })
    try {
      const originalDocBytes = new Uint8Array(draft.originalDocBytes.slice())
      const pdfJsDoc = await PdfLoader.loadDocument(originalDocBytes.slice())
      const pageCount = pdfJsDoc.numPages

      const pages: PageThumbnail[] = []
      for (let i = 1; i <= pageCount; i++) {
        const savedPage = draft.pages.find((p) => p.pageNumber === i)
        pages.push({
          pageNumber: i,
          width: savedPage?.width || 595,
          height: savedPage?.height || 842,
          rotation: savedPage?.rotation || 0,
        })
      }

      const targetPage = Math.max(1, Math.min(pageCount, draft.currentPage || 1))
      const docInfo: DocumentInfo = {
        name: draft.name,
        path: draft.path,
        size: originalDocBytes.byteLength,
        pageCount,
        data: originalDocBytes.slice(),
      }

      set({
        originalDocBytes,
        reviewDocBytes: null,
        reviewLastSyncedAt: null,
        currentDoc: docInfo,
        pdfJsDoc,
        pages,
        currentPage: targetPage,
        zoom: 1.0,
        annotations: draft.annotations || [],
        originalTexts: draft.originalTexts || [],
        originalImages: draft.originalImages || [],
        outline: [],
        selectedObject: null,
        selectedIds: [],
        watermarkOptions: draft.watermarkOptions || null,
        pageNumberOptions: draft.pageNumberOptions || null,
        history: [
          {
            annotations: draft.annotations || [],
            originalTexts: draft.originalTexts || [],
            originalImages: draft.originalImages || [],
          },
        ],
        historyIndex: 0,
        isLoading: false,
        hasStructuralEdits: true,
        isFindOpen: false,
        activeFindHighlight: null,
        detectedSignatureSpots: [],
        activeSignatureSpot: null,
      })

      get().extractDocumentOutline()
      await get().extractPageContent(targetPage)
      get().scanSignatureSpots(targetPage)
      get().showToast(`Draft "${draft.name}" berhasil dipulihkan`)

      setTimeout(async () => {
        if (get().pdfJsDoc !== pdfJsDoc) return
        const updatedPages = [...get().pages]
        for (let i = 1; i <= Math.min(pageCount, 25); i++) {
          try {
            const rot = updatedPages[i - 1]?.rotation || 0
            const thumb = await PdfLoader.generateThumbnail(pdfJsDoc, i, 160, rot)
            updatedPages[i - 1] = { ...updatedPages[i - 1], dataUrl: thumb }
          } catch {
            // ignore
          }
        }
        if (get().pdfJsDoc === pdfJsDoc) {
          set({ pages: updatedPages })
        }
      }, 50)
    } catch (err: any) {
      console.error('Failed to restore draft:', err)
      set({
        isLoading: false,
        errorMessage: err?.message || 'Gagal memulihkan draft tersimpan.',
      })
    }
  },

  openFileWithPicker: async () => {
    const adapter = getFileAdapter()
    const doc = await adapter.openFile()
    if (doc) {
      await get().loadDocumentFromData(doc.data, doc.name, doc.path)
    }
  },

  closeDocument: () => {
    clearLatestDraft()
    set({
      originalDocBytes: null,
      currentDoc: null,
      pdfJsDoc: null,
      pages: [],
      currentPage: 1,
      annotations: [],
      originalTexts: [],
      originalImages: [],
      outline: [],
      selectedObject: null,
      selectedIds: [],
      watermarkOptions: null,
      pageNumberOptions: null,
      history: [{ annotations: [], originalTexts: [], originalImages: [] }],
      historyIndex: 0,
      activeModal: null,
      isFindOpen: false,
      activeFindHighlight: null,
      hasStructuralEdits: false,
      detectedSignatureSpots: [],
      activeSignatureSpot: null,
    })
  },

  setCurrentPage: (page: number) => {
    const total = get().pages.length
    const bounded = Math.max(1, Math.min(total, page))
    set({ currentPage: bounded, selectedObject: null, selectedIds: [] })
    get().extractPageContent(bounded)
    get().scanSignatureSpots(bounded)
  },

  setZoom: (zoom: number) => {
    const bounded = Math.max(0.25, Math.min(5.0, zoom))
    set({ zoom: bounded, fitMode: 'custom' })
  },

  setFitMode: (mode: FitMode) => {
    set({ fitMode: mode })
  },

  setRotation: (deg: number) => {
    set({ rotation: deg % 360 })
  },

  rotateCurrentPage: (deg: number, targetPageNumber?: number) => {
    const {
      currentPage,
      pages,
      annotations,
      originalTexts,
      originalImages,
      pdfJsDoc,
    } = get()
    const pageNum = targetPageNumber ?? currentPage
    const steps90 = (((Math.round(deg / 90) % 4) + 4) % 4)
    let nextRot = 0

    const updatedPages = pages.map((p) => {
      if (p.pageNumber !== pageNum) return p
      nextRot = (((p.rotation + deg) % 360) + 360) % 360
      const swap = steps90 % 2 === 1
      return {
        ...p,
        rotation: nextRot,
        width: swap ? p.height : p.width,
        height: swap ? p.width : p.height,
      }
    })

    // Transform annotations & modified items on that page so visual placement rotates 1:1
    const rotatedAnnotations = annotations.map((ann) => {
      if (ann.pageNumber !== pageNum) return ann
      if (ann.type === 'pen' && ann.points) {
        const w = ann.width ?? 10
        const h = ann.height ?? 10
        const rect = rotateRectCW(ann.x, ann.y, w, h, steps90, true)
        return {
          ...ann,
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          points: rotatePointsCW(ann.points, steps90),
        }
      }
      const w = ann.width ?? (ann.type === 'comment' ? 3 : 15)
      const h = ann.height ?? (ann.type === 'comment' ? 3 : 5)
      const swap = ann.type !== 'text' && ann.type !== 'comment'
      const rect = rotateRectCW(ann.x, ann.y, w, h, steps90, swap)
      return {
        ...ann,
        x: rect.x,
        y: rect.y,
        ...(ann.width !== undefined ? { width: rect.width } : {}),
        ...(ann.height !== undefined ? { height: rect.height } : {}),
      }
    })

    // Keep only modified/deleted original texts & images on target page (transformed)
    // and let extractPageContent re-extract unmodified items against the new viewport rotation
    const nextTexts = originalTexts
      .filter((t) => t.pageNumber !== pageNum || t.isModified || t.isDeleted)
      .map((t) => {
        if (t.pageNumber !== pageNum) return t
        const rect = rotateRectCW(t.x, t.y, t.width, t.height, steps90, false)
        const origRect = rotateRectCW(
          t.origX ?? t.x,
          t.origY ?? t.y,
          t.origWidth ?? t.width,
          t.origHeight ?? t.height,
          steps90,
          false
        )
        return {
          ...t,
          x: rect.x,
          y: rect.y,
          origX: origRect.x,
          origY: origRect.y,
        }
      })

    const nextImages = originalImages
      .filter((im) => im.pageNumber !== pageNum || im.isModified || im.isDeleted || im.replacementDataUrl)
      .map((im) => {
        if (im.pageNumber !== pageNum) return im
        const rect = rotateRectCW(im.x, im.y, im.width, im.height, steps90, true)
        const origRect = rotateRectCW(
          im.origX ?? im.x,
          im.origY ?? im.y,
          im.origWidth ?? im.width,
          im.origHeight ?? im.height,
          steps90,
          true
        )
        return {
          ...im,
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          origX: origRect.x,
          origY: origRect.y,
          origWidth: origRect.width,
          origHeight: origRect.height,
        }
      })

    set({
      pages: updatedPages,
      annotations: rotatedAnnotations,
      originalTexts: nextTexts,
      originalImages: nextImages,
      selectedObject: null,
      selectedIds: [],
    })

    // Re-extract content & update thumbnail cleanly for the rotated page
    get().extractPageContent(pageNum)
    if (pdfJsDoc) {
      PdfLoader.generateThumbnail(pdfJsDoc, pageNum, 160, nextRot)
        .then((thumb) => {
          set((state) => ({
            pages: state.pages.map((p) =>
              p.pageNumber === pageNum ? { ...p, dataUrl: thumb } : p
            ),
          }))
        })
        .catch(() => {})
    }
  },

  setActiveTool: (tool: ToolType) => {
    set({ activeTool: tool })
    if (tool === 'sign') {
      get().scanSignatureSpots(get().currentPage)
    }
  },

  setActiveModal: (modal: string | null) => {
    set({ activeModal: modal })
  },

  setColor: (color: string) => {
    set({ color })
  },

  setFontSize: (fontSize: number) => {
    set({ fontSize })
  },

  extractPageContent: async (pageNumber: number) => {
    const { pdfJsDoc, originalDocBytes, pages } = get()
    if (!pdfJsDoc) return
    const pageRot = pages.find((p) => p.pageNumber === pageNumber)?.rotation || 0
    try {
      const [texts, images] = await Promise.all([
        PdfContentExtractor.extractPageTextElements(pdfJsDoc, pageNumber, originalDocBytes, pageRot),
        PdfContentExtractor.extractPageImages(pdfJsDoc, pageNumber, pageRot),
      ])

      // Preserve existing edited, modified, or deleted elements on this page
      const existingPageTexts = get().originalTexts.filter((t) => t.pageNumber === pageNumber)
      const existingPageImages = get().originalImages.filter((img) => img.pageNumber === pageNumber)

      const mergedTexts = texts.map((newT) => {
        const existing = existingPageTexts.find(
          (et) =>
            et.id === newT.id ||
            (et.blockIndex !== undefined && et.blockIndex === newT.blockIndex) ||
            (et.blockIndices &&
              newT.blockIndices &&
              et.blockIndices.some((idx) => newT.blockIndices?.includes(idx)))
        )
        if (existing && (existing.isModified || existing.isDeleted)) {
          return {
            ...newT,
            ...existing,
            origX: newT.origX ?? existing.origX,
            origY: newT.origY ?? existing.origY,
            origWidth: Math.max(existing.origWidth ?? 0, newT.origWidth ?? 0),
            origHeight: Math.max(existing.origHeight ?? 0, newT.origHeight ?? 0),
            pdfX: newT.pdfX ?? existing.pdfX,
            pdfBaselineY: newT.pdfBaselineY ?? existing.pdfBaselineY,
            pdfWidth: Math.max(existing.pdfWidth ?? 0, newT.pdfWidth ?? 0),
            pdfHeight: newT.pdfHeight ?? existing.pdfHeight,
            blockIndices: newT.blockIndices || existing.blockIndices,
          }
        }
        return newT
      })
      const extraTexts = existingPageTexts.filter(
        (et) =>
          (et.isModified || et.isDeleted || et.id.startsWith('ocr_')) &&
          !texts.some(
            (newT) =>
              newT.id === et.id ||
              (et.blockIndices &&
                newT.blockIndices &&
                et.blockIndices.some((idx) => newT.blockIndices?.includes(idx)))
          )
      )

      const mergedImages = images.map((newImg) => {
        const existing = existingPageImages.find(
          (ei) => ei.id === newImg.id || ei.imgId === newImg.imgId
        )
        if (existing) {
          return {
            ...newImg,
            ...existing,
            dataUrl: existing.dataUrl || newImg.dataUrl,
            replacementDataUrl: existing.replacementDataUrl || newImg.replacementDataUrl,
          }
        }
        return newImg
      })
      const extraImages = existingPageImages.filter(
        (ei) =>
          (ei.isModified || ei.isDeleted || ei.replacementDataUrl) &&
          !images.some((newImg) => newImg.id === ei.id)
      )

      const otherPageTexts = get().originalTexts.filter((t) => t.pageNumber !== pageNumber)
      const otherPageImages = get().originalImages.filter((img) => img.pageNumber !== pageNumber)

      set({
        originalTexts: [...otherPageTexts, ...mergedTexts, ...extraTexts],
        originalImages: [...otherPageImages, ...mergedImages, ...extraImages],
      })
    } catch (e) {
      console.warn('Failed to extract page content:', e)
    }
  },

  ensureAllPagesExtracted: async () => {
    const { pdfJsDoc, pages, originalTexts } = get()
    if (!pdfJsDoc || pages.length === 0) return
    const extractedPages = new Set(originalTexts.map((t) => t.pageNumber))
    for (const p of pages) {
      if (!extractedPages.has(p.pageNumber)) {
        await get().extractPageContent(p.pageNumber)
      }
    }
  },

  extractDocumentOutline: async () => {
    const { pdfJsDoc } = get()
    if (!pdfJsDoc) return
    try {
      const outline = await PdfContentExtractor.extractDocumentOutline(pdfJsDoc)
      set({ outline })
    } catch (e) {
      console.warn('Failed to extract outline:', e)
    }
  },

  updateOriginalText: (id: string, updates: Partial<PdfTextElement>, opts?: UpdateOpts) => {
    const isActuallyModified =
      updates.isModified !== undefined
        ? updates.isModified
        : updates.text !== undefined ||
        updates.x !== undefined ||
        updates.y !== undefined ||
        updates.width !== undefined ||
        updates.height !== undefined ||
        updates.fontSize !== undefined ||
        updates.fontFamily !== undefined ||
        updates.fontWeight !== undefined ||
        updates.fontStyle !== undefined ||
        updates.underline !== undefined ||
        updates.runs !== undefined ||
        updates.alignment !== undefined ||
        updates.color !== undefined ||
        updates.isDeleted !== undefined

    const nextTexts = get().originalTexts.map((t) => {
      if (t.id !== id) return t
      const isMod = isActuallyModified ? true : (t.isModified ?? false)
      return { ...t, ...updates, isModified: isMod }
    })

    if (isActuallyModified && opts?.recordHistory !== false) {
      const { history, historyIndex, annotations, originalImages } = get()
      const pushed = pushBoundedHistory(history, historyIndex, {
        annotations,
        originalTexts: nextTexts,
        originalImages,
      })
      set({
        originalTexts: nextTexts,
        ...pushed,
      })
    } else {
      set({ originalTexts: nextTexts })
    }

    const selected = get().selectedObject
    if (selected && selected.id === id) {
      set({ selectedObject: { ...selected, data: { ...selected.data, ...updates } } })
    }
  },

  commitTextEdit: async (id: string, updates: Partial<PdfTextElement>) => {
    get().updateOriginalText(id, { ...updates, isModified: true })
  },

  deleteOriginalText: async (id: string) => {
    get().updateOriginalText(id, { isDeleted: true, isModified: true })
    set((state) => {
      const nextIds = state.selectedIds.filter((sid) => sid !== id)
      return {
        selectedObject: state.selectedObject?.id === id ? null : state.selectedObject,
        selectedIds: nextIds,
      }
    })
  },

  updateOriginalImage: (id: string, updates: Partial<PdfImageElement>, opts?: UpdateOpts) => {
    const nextImages = get().originalImages.map((img) =>
      img.id === id ? { ...img, ...updates, isModified: updates.isModified ?? true } : img
    )

    if (opts?.recordHistory !== false) {
      const { history, historyIndex, annotations, originalTexts } = get()
      const pushed = pushBoundedHistory(history, historyIndex, {
        annotations,
        originalTexts,
        originalImages: nextImages,
      })
      set({
        originalImages: nextImages,
        ...pushed,
      })
    } else {
      set({ originalImages: nextImages })
    }

    const selected = get().selectedObject
    if (selected && selected.id === id) {
      set({
        selectedObject: {
          ...selected,
          data: { ...selected.data, ...updates, isModified: updates.isModified ?? true },
        },
      })
    }
  },

  deleteOriginalImage: (id: string) => {
    const nextImages = get().originalImages.map((img) =>
      img.id === id ? { ...img, isDeleted: true, isModified: true } : img
    )

    const { history, historyIndex, annotations, originalTexts } = get()
    const pushed = pushBoundedHistory(history, historyIndex, {
      annotations,
      originalTexts,
      originalImages: nextImages,
    })

    set((state) => ({
      originalImages: nextImages,
      ...pushed,
      selectedObject: state.selectedObject?.id === id ? null : state.selectedObject,
      selectedIds: state.selectedIds.filter((sid) => sid !== id),
    }))
  },

  replaceOriginalImage: (id: string, dataUrl: string) => {
    const nextImages = get().originalImages.map((img) =>
      img.id === id ? { ...img, replacementDataUrl: dataUrl, isDeleted: false, isModified: true } : img
    )

    const { history, historyIndex, annotations, originalTexts } = get()
    const pushed = pushBoundedHistory(history, historyIndex, {
      annotations,
      originalTexts,
      originalImages: nextImages,
    })

    set({
      originalImages: nextImages,
      ...pushed,
    })

    const selected = get().selectedObject
    if (selected && selected.id === id) {
      set({
        selectedObject: {
          ...selected,
          data: {
            ...selected.data,
            replacementDataUrl: dataUrl,
            isDeleted: false,
            isModified: true,
          },
        },
      })
    }
  },

  setSelectedObject: (obj: SelectedObject | null) => {
    set({
      selectedObject: obj,
      selectedIds: obj ? [obj.id] : [],
      isPropertiesOpen: obj !== null,
    })
  },

  setSelectedIds: (ids: string[]) => {
    const unique = Array.from(new Set(ids))
    const { annotations, originalTexts, originalImages } = get()
    let singleObj: SelectedObject | null = null
    if (unique.length === 1) {
      const targetId = unique[0]
      const ann = annotations.find((a) => a.id === targetId)
      if (ann) {
        singleObj = {
          type: ann.type === 'text' ? 'text' : ann.type === 'image' ? 'image' : 'annotation',
          id: targetId,
          data: ann,
        }
      } else {
        const txt = originalTexts.find((t) => t.id === targetId && !t.isDeleted)
        if (txt) {
          singleObj = { type: 'text', id: targetId, data: txt }
        } else {
          const img = originalImages.find((im) => im.id === targetId && !im.isDeleted)
          if (img) {
            singleObj = { type: 'image', id: targetId, data: img }
          }
        }
      }
    }
    set({
      selectedIds: unique,
      selectedObject: singleObj,
      isPropertiesOpen: unique.length > 0,
    })
  },

  toggleSelectedId: (id: string) => {
    const { selectedIds, selectedObject, setSelectedIds } = get()
    const baseIds =
      selectedIds.length > 0
        ? selectedIds
        : selectedObject
          ? [selectedObject.id]
          : []
    const exists = baseIds.includes(id)
    const nextIds = exists ? baseIds.filter((sid) => sid !== id) : [...baseIds, id]
    setSelectedIds(nextIds)
  },

  clearSelection: () => {
    set({
      selectedIds: [],
      selectedObject: null,
    })
  },

  selectAllOnPage: (pageNumber?: number) => {
    const { currentPage, activeTool, originalTexts, originalImages, annotations, setSelectedIds } = get()
    const targetPage = pageNumber ?? currentPage
    const collected: string[] = []

    const includeTexts = activeTool === 'select' || activeTool === 'edit-text' || activeTool !== 'edit-image'
    const includeImages = activeTool === 'select' || activeTool === 'edit-image' || activeTool !== 'edit-text'

    if (includeImages) {
      for (const im of originalImages) {
        if (im.pageNumber === targetPage && !im.isDeleted) {
          collected.push(im.id)
        }
      }
    }
    if (includeTexts) {
      for (const t of originalTexts) {
        if (t.pageNumber === targetPage && !t.isDeleted) {
          collected.push(t.id)
        }
      }
    }
    for (const a of annotations) {
      if (a.pageNumber !== targetPage) continue
      if (activeTool === 'edit-text' && a.type !== 'text') continue
      if (activeTool === 'edit-image' && a.type !== 'image') continue
      collected.push(a.id)
    }

    const unique = Array.from(new Set(collected))
    setSelectedIds(unique)
    return unique.length
  },

  moveObjectsByDelta: (items, opts) => {
    if (items.length === 0) return
    const annUpdates = new Map<string, { x: number; y: number }>()
    const textUpdates = new Map<string, { x: number; y: number }>()
    const imgUpdates = new Map<string, { x: number; y: number }>()
    for (const it of items) {
      if (it.kind === 'annotation') annUpdates.set(it.id, { x: it.x, y: it.y })
      else if (it.kind === 'orig-text') textUpdates.set(it.id, { x: it.x, y: it.y })
      else if (it.kind === 'orig-image') imgUpdates.set(it.id, { x: it.x, y: it.y })
    }

    const { annotations, originalTexts, originalImages, selectedObject, history, historyIndex } = get()
    const nextAnnotations = annUpdates.size > 0
      ? annotations.map((a) => {
          const upd = annUpdates.get(a.id)
          return upd ? { ...a, x: upd.x, y: upd.y } : a
        })
      : annotations
    const nextTexts = textUpdates.size > 0
      ? originalTexts.map((t) => {
          const upd = textUpdates.get(t.id)
          return upd ? { ...t, x: upd.x, y: upd.y, isModified: true } : t
        })
      : originalTexts
    const nextImages = imgUpdates.size > 0
      ? originalImages.map((im) => {
          const upd = imgUpdates.get(im.id)
          return upd ? { ...im, x: upd.x, y: upd.y, isModified: true } : im
        })
      : originalImages

    let nextSelected = selectedObject
    if (selectedObject) {
      const upd =
        annUpdates.get(selectedObject.id) ||
        textUpdates.get(selectedObject.id) ||
        imgUpdates.get(selectedObject.id)
      if (upd) {
        nextSelected = {
          ...selectedObject,
          data: { ...selectedObject.data, x: upd.x, y: upd.y },
        }
      }
    }

    if (opts?.recordHistory !== false) {
      const pushed = pushBoundedHistory(history, historyIndex, {
        annotations: nextAnnotations,
        originalTexts: nextTexts,
        originalImages: nextImages,
      })
      set({
        annotations: nextAnnotations,
        originalTexts: nextTexts,
        originalImages: nextImages,
        selectedObject: nextSelected,
        ...pushed,
      })
    } else {
      set({
        annotations: nextAnnotations,
        originalTexts: nextTexts,
        originalImages: nextImages,
        selectedObject: nextSelected,
      })
    }
  },

  deleteSelectedObjects: (ids) => {
    const { selectedIds, selectedObject, annotations, originalTexts, originalImages, history, historyIndex } = get()
    const targetIds = ids ?? (selectedIds.length > 0 ? selectedIds : selectedObject ? [selectedObject.id] : [])
    const targetSet = new Set(targetIds)
    if (targetSet.size === 0) return 0

    let deletedCount = 0
    const nextAnnotations = annotations.filter((a) => {
      if (targetSet.has(a.id)) {
        deletedCount++
        return false
      }
      return true
    })
    const nextTexts = originalTexts.map((t) => {
      if (targetSet.has(t.id) && !t.isDeleted) {
        deletedCount++
        return { ...t, isDeleted: true, isModified: true }
      }
      return t
    })
    const nextImages = originalImages.map((im) => {
      if (targetSet.has(im.id) && !im.isDeleted) {
        deletedCount++
        return { ...im, isDeleted: true, isModified: true }
      }
      return im
    })

    if (deletedCount > 0) {
      const pushed = pushBoundedHistory(history, historyIndex, {
        annotations: nextAnnotations,
        originalTexts: nextTexts,
        originalImages: nextImages,
      })
      set({
        annotations: nextAnnotations,
        originalTexts: nextTexts,
        originalImages: nextImages,
        selectedIds: [],
        selectedObject: null,
        ...pushed,
      })
    } else {
      set({ selectedIds: [], selectedObject: null })
    }
    return deletedCount
  },

  applyBulkAlignment: (ids, alignment) => {
    const targetSet = new Set(ids)
    if (targetSet.size === 0) return
    const { originalTexts, annotations, originalImages, history, historyIndex } = get()
    let changed = false

    const nextTexts = originalTexts.map((t) => {
      if (!targetSet.has(t.id) || t.isDeleted) return t
      changed = true
      return { ...t, alignment, isModified: true }
    })

    const nextAnnotations = annotations.map((a) => {
      if (!targetSet.has(a.id) || a.type !== 'text') return a
      changed = true
      const patch: Partial<AnnotationItem> = { alignment }
      if (alignment !== 'left' && !a.width) {
        patch.width = Math.min(60, Math.max(25, 94 - a.x))
      }
      return { ...a, ...patch }
    })

    if (changed) {
      const pushed = pushBoundedHistory(history, historyIndex, {
        annotations: nextAnnotations,
        originalTexts: nextTexts,
        originalImages,
      })
      set({
        originalTexts: nextTexts,
        annotations: nextAnnotations,
        ...pushed,
      })
    }
  },

  applyBulkTextFormat: (ids, format) => {
    const targetSet = new Set(ids)
    if (targetSet.size === 0) return
    const { originalTexts, annotations, originalImages, history, historyIndex } = get()

    const matchedItems: Array<PdfTextElement | AnnotationItem> = [
      ...originalTexts.filter((t) => targetSet.has(t.id) && !t.isDeleted),
      ...annotations.filter((a) => targetSet.has(a.id) && a.type === 'text'),
    ]
    if (matchedItems.length === 0) return

    const allCurrentlySet = matchedItems.every((item) => {
      const runs = getEffectiveRuns(item)
      if (runs.length === 0) return false
      if (format === 'bold') return runs.every((r) => r.bold)
      if (format === 'italic') return runs.every((r) => r.italic)
      return runs.every((r) => r.underline)
    })
    const nextVal = !allCurrentlySet

    const nextTexts = originalTexts.map((t) => {
      if (!targetSet.has(t.id) || t.isDeleted) return t
      const runs = getEffectiveRuns(t)
      const updatedRuns = runs.map((r) => ({ ...r, [format]: nextVal }))
      return {
        ...t,
        runs: updatedRuns,
        ...(format === 'bold' ? { fontWeight: nextVal ? 700 : 400 } : {}),
        ...(format === 'italic' ? { fontStyle: nextVal ? 'italic' : 'normal' } : {}),
        ...(format === 'underline' ? { underline: nextVal } : {}),
        isModified: true,
      }
    })

    const nextAnnotations = annotations.map((a) => {
      if (!targetSet.has(a.id) || a.type !== 'text') return a
      const runs = getEffectiveRuns(a)
      const updatedRuns = runs.map((r) => ({ ...r, [format]: nextVal }))
      return {
        ...a,
        runs: updatedRuns,
        ...(format === 'bold' ? { fontWeight: nextVal ? 700 : 400 } : {}),
        ...(format === 'italic' ? { fontStyle: nextVal ? 'italic' : 'normal' } : {}),
        ...(format === 'underline' ? { underline: nextVal } : {}),
      }
    })

    const pushed = pushBoundedHistory(history, historyIndex, {
      annotations: nextAnnotations,
      originalTexts: nextTexts,
      originalImages,
    })
    set({
      originalTexts: nextTexts,
      annotations: nextAnnotations,
      ...pushed,
    })
  },

  applyBulkColor: (ids, color) => {
    const targetSet = new Set(ids)
    if (targetSet.size === 0) return
    const { originalTexts, annotations, originalImages, history, historyIndex } = get()
    let changed = false

    const nextTexts = originalTexts.map((t) => {
      if (!targetSet.has(t.id) || t.isDeleted) return t
      changed = true
      const runs = getEffectiveRuns(t).map((r) => ({ ...r, color }))
      return { ...t, color, runs, isModified: true }
    })

    const nextAnnotations = annotations.map((a) => {
      if (!targetSet.has(a.id)) return a
      changed = true
      if (a.type === 'text') {
        const runs = getEffectiveRuns(a).map((r) => ({ ...r, color }))
        return { ...a, color, runs }
      }
      return { ...a, color }
    })

    if (changed) {
      const pushed = pushBoundedHistory(history, historyIndex, {
        annotations: nextAnnotations,
        originalTexts: nextTexts,
        originalImages,
      })
      set({
        originalTexts: nextTexts,
        annotations: nextAnnotations,
        ...pushed,
      })
    }
  },

  setPropertiesOpen: (open: boolean) => {
    set({ isPropertiesOpen: open })
  },

  setLeftSidebarTab: (tab: 'pages' | 'outline' | 'layers') => {
    set({ leftSidebarTab: tab })
  },

  insertBlankPage: async (afterPageNumber?: number) => {
    const {
      currentDoc,
      originalDocBytes,
      currentPage,
      pdfJsDoc,
      annotations,
      originalTexts,
      originalImages,
      pages,
      zoom,
    } = get()
    if (!currentDoc) return

    const insertAfter = afterPageNumber ?? currentPage
    const targetPageNum = Math.max(1, insertAfter + 1)
    set({ isLoading: true, errorMessage: null })

    try {
      let pageW = 595.28
      let pageH = 841.89
      if (pdfJsDoc) {
        try {
          const refIdx = Math.max(1, Math.min(pdfJsDoc.numPages, insertAfter || 1))
          const refPage = await pdfJsDoc.getPage(refIdx)
          const vp = refPage.getViewport({ scale: 1.0 })
          pageW = vp.width
          pageH = vp.height
        } catch {
          // fallback A4
        }
      }

      const baseBytes = originalDocBytes || currentDoc.data
      const updatedBytes = await PdfEditor.insertBlankPage(baseBytes, targetPageNum, pageW, pageH)
      const nextOriginalBytes = new Uint8Array(updatedBytes.slice())
      const nextPdfJsDoc = await PdfLoader.loadDocument(nextOriginalBytes.slice())
      const pageCount = nextPdfJsDoc.numPages

      const shiftPage = (p: number) => (p >= targetPageNum ? p + 1 : p)
      const shiftedAnnotations = annotations.map((a) => ({ ...a, pageNumber: shiftPage(a.pageNumber) }))
      const shiftedTexts = originalTexts.map((t) => ({ ...t, pageNumber: shiftPage(t.pageNumber) }))
      const shiftedImages = originalImages.map((img) => ({ ...img, pageNumber: shiftPage(img.pageNumber) }))

      const nextPages: PageThumbnail[] = []
      for (let i = 1; i <= pageCount; i++) {
        if (i < targetPageNum) {
          const prev = pages.find((p) => p.pageNumber === i)
          nextPages.push(
            prev ? { ...prev, pageNumber: i } : { pageNumber: i, width: Math.round(pageW), height: Math.round(pageH), rotation: 0 }
          )
        } else if (i === targetPageNum) {
          nextPages.push({ pageNumber: i, width: Math.round(pageW), height: Math.round(pageH), rotation: 0 })
        } else {
          const prev = pages.find((p) => p.pageNumber === i - 1)
          nextPages.push(
            prev ? { ...prev, pageNumber: i } : { pageNumber: i, width: Math.round(pageW), height: Math.round(pageH), rotation: 0 }
          )
        }
      }

      const nextDocInfo: DocumentInfo = {
        ...currentDoc,
        size: nextOriginalBytes.byteLength,
        pageCount,
        data: nextOriginalBytes.slice(),
      }

      set({
        originalDocBytes: nextOriginalBytes,
        currentDoc: nextDocInfo,
        pdfJsDoc: nextPdfJsDoc,
        pages: nextPages,
        currentPage: targetPageNum,
        zoom,
        annotations: shiftedAnnotations,
        originalTexts: shiftedTexts,
        originalImages: shiftedImages,
        selectedObject: null,
        selectedIds: [],
        activeTool: 'select',
        history: [{ annotations: shiftedAnnotations, originalTexts: shiftedTexts, originalImages: shiftedImages }],
        historyIndex: 0,
        isLoading: false,
        hasStructuralEdits: true,
        detectedSignatureSpots: [],
        activeSignatureSpot: null,
      })

      get().extractPageContent(targetPageNum)
      get().scanSignatureSpots(targetPageNum)

      setTimeout(async () => {
        try {
          const thumb = await PdfLoader.generateThumbnail(nextPdfJsDoc, targetPageNum, 160)
          set((state) => ({
            pages: state.pages.map((p) =>
              p.pageNumber === targetPageNum ? { ...p, dataUrl: thumb } : p
            ),
          }))
        } catch {
          // ignore
        }
      }, 50)
    } catch (err: any) {
      console.error('Failed to insert blank page:', err)
      set({
        isLoading: false,
        errorMessage: err?.message || 'Failed to insert blank page.',
      })
    }
  },

  deletePageFromDoc: async (pageNumber: number) => {
    const {
      currentDoc,
      originalDocBytes,
      pages,
      annotations,
      originalTexts,
      originalImages,
      zoom,
    } = get()
    if (!currentDoc || pages.length <= 1) return

    set({ isLoading: true, errorMessage: null })
    try {
      const baseBytes = originalDocBytes || currentDoc.data
      const updatedBytes = await PdfEditor.deletePages(baseBytes, [pageNumber])
      const nextOriginalBytes = new Uint8Array(updatedBytes.slice())
      const nextPdfJsDoc = await PdfLoader.loadDocument(nextOriginalBytes.slice())
      const pageCount = nextPdfJsDoc.numPages

      const filterAndShift = <T extends { pageNumber: number }>(items: T[]) =>
        items
          .filter((item) => item.pageNumber !== pageNumber)
          .map((item) => ({
            ...item,
            pageNumber: item.pageNumber > pageNumber ? item.pageNumber - 1 : item.pageNumber,
          }))

      const shiftedAnnotations = filterAndShift(annotations)
      const shiftedTexts = filterAndShift(originalTexts)
      const shiftedImages = filterAndShift(originalImages)
      const nextPages = pages
        .filter((p) => p.pageNumber !== pageNumber)
        .map((p, idx) => ({ ...p, pageNumber: idx + 1 }))

      const nextPage = Math.max(1, Math.min(pageNumber, pageCount))
      const nextDocInfo: DocumentInfo = {
        ...currentDoc,
        size: nextOriginalBytes.byteLength,
        pageCount,
        data: nextOriginalBytes.slice(),
      }

      set({
        originalDocBytes: nextOriginalBytes,
        currentDoc: nextDocInfo,
        pdfJsDoc: nextPdfJsDoc,
        pages: nextPages,
        currentPage: nextPage,
        zoom,
        annotations: shiftedAnnotations,
        originalTexts: shiftedTexts,
        originalImages: shiftedImages,
        selectedObject: null,
        selectedIds: [],
        history: [{ annotations: shiftedAnnotations, originalTexts: shiftedTexts, originalImages: shiftedImages }],
        historyIndex: 0,
        isLoading: false,
        hasStructuralEdits: true,
        detectedSignatureSpots: [],
        activeSignatureSpot: null,
      })

      get().extractPageContent(nextPage)
      get().scanSignatureSpots(nextPage)
    } catch (err: any) {
      console.error('Failed to delete page:', err)
      set({
        isLoading: false,
        errorMessage: err?.message || 'Failed to delete page.',
      })
    }
  },

  duplicateCurrentPage: async () => {
    const {
      currentDoc,
      originalDocBytes,
      currentPage,
      pages,
      annotations,
      originalTexts,
      originalImages,
      zoom,
    } = get()
    if (!currentDoc) return

    set({ isLoading: true, errorMessage: null })
    try {
      const baseBytes = originalDocBytes || currentDoc.data
      const duplicated = await PdfEditor.duplicatePage(baseBytes, currentPage)
      const nextOriginalBytes = new Uint8Array(duplicated.slice())
      const nextPdfJsDoc = await PdfLoader.loadDocument(nextOriginalBytes.slice())
      const pageCount = nextPdfJsDoc.numPages
      const targetPage = currentPage + 1

      const genId = () => Math.random().toString(36).substring(2, 9)

      const nextAnnotations: AnnotationItem[] = []
      for (const a of annotations) {
        if (a.pageNumber > currentPage) {
          nextAnnotations.push({ ...a, pageNumber: a.pageNumber + 1 })
        } else {
          nextAnnotations.push(a)
          if (a.pageNumber === currentPage) {
            nextAnnotations.push({
              ...a,
              id: `${a.id}_dup_${genId()}`,
              pageNumber: targetPage,
              createdAt: Date.now(),
            })
          }
        }
      }

      const nextTexts: PdfTextElement[] = []
      for (const t of originalTexts) {
        if (t.pageNumber > currentPage) {
          nextTexts.push({ ...t, pageNumber: t.pageNumber + 1 })
        } else {
          nextTexts.push(t)
          if (t.pageNumber === currentPage) {
            nextTexts.push({
              ...t,
              id: `${t.id}_dup_${genId()}`,
              pageNumber: targetPage,
              runs: t.runs ? t.runs.map((r) => ({ ...r })) : undefined,
            })
          }
        }
      }

      const nextImages: PdfImageElement[] = []
      for (const im of originalImages) {
        if (im.pageNumber > currentPage) {
          nextImages.push({ ...im, pageNumber: im.pageNumber + 1 })
        } else {
          nextImages.push(im)
          if (im.pageNumber === currentPage) {
            nextImages.push({
              ...im,
              id: `${im.id}_dup_${genId()}`,
              pageNumber: targetPage,
            })
          }
        }
      }

      const srcThumb = pages.find((p) => p.pageNumber === currentPage)
      const nextPages: PageThumbnail[] = []
      for (const p of pages) {
        if (p.pageNumber < currentPage) {
          nextPages.push({ ...p })
        } else if (p.pageNumber === currentPage) {
          nextPages.push({ ...p })
          nextPages.push({
            ...(srcThumb || p),
            pageNumber: targetPage,
          })
        } else {
          nextPages.push({ ...p, pageNumber: p.pageNumber + 1 })
        }
      }

      const nextDocInfo: DocumentInfo = {
        ...currentDoc,
        size: nextOriginalBytes.byteLength,
        pageCount,
        data: nextOriginalBytes.slice(),
      }

      set({
        originalDocBytes: nextOriginalBytes,
        currentDoc: nextDocInfo,
        pdfJsDoc: nextPdfJsDoc,
        pages: nextPages,
        currentPage: targetPage,
        zoom,
        annotations: nextAnnotations,
        originalTexts: nextTexts,
        originalImages: nextImages,
        selectedObject: null,
        selectedIds: [],
        history: [{ annotations: nextAnnotations, originalTexts: nextTexts, originalImages: nextImages }],
        historyIndex: 0,
        isLoading: false,
        hasStructuralEdits: true,
        detectedSignatureSpots: [],
        activeSignatureSpot: null,
      })

      get().scanSignatureSpots(targetPage)
      get().showToast(`Halaman ${currentPage} berhasil diduplikasi`)
    } catch (err: any) {
      console.error('Failed to duplicate page:', err)
      set({
        isLoading: false,
        errorMessage: err?.message || 'Gagal menduplikasi halaman.',
      })
    }
  },

  cropCurrentPage: async (crop: CropOptions) => {
    const {
      currentDoc,
      originalDocBytes,
      pages,
      annotations,
      originalTexts,
      originalImages,
      zoom,
    } = get()
    if (!currentDoc) return

    set({ isLoading: true, errorMessage: null })
    try {
      const baseBytes = originalDocBytes || currentDoc.data
      const cropped = await PdfEditor.cropPage(baseBytes, crop)
      const nextOriginalBytes = new Uint8Array(cropped.slice())
      const nextPdfJsDoc = await PdfLoader.loadDocument(nextOriginalBytes.slice())

      const remainW = Math.max(10, 100 - crop.left - crop.right)
      const remainH = Math.max(10, 100 - crop.top - crop.bottom)
      const remapX = (x: number) => Math.round(((x - crop.left) / remainW) * 100 * 100) / 100
      const remapY = (y: number) => Math.round(((y - crop.top) / remainH) * 100 * 100) / 100
      const remapW = (w: number) => Math.round((w / remainW) * 100 * 100) / 100
      const remapH = (h: number) => Math.round((h / remainH) * 100 * 100) / 100

      const nextAnnotations = annotations.map((a) => {
        if (a.pageNumber !== crop.pageNumber) return a
        return {
          ...a,
          x: remapX(a.x),
          y: remapY(a.y),
          ...(a.width !== undefined ? { width: remapW(a.width) } : {}),
          ...(a.height !== undefined ? { height: remapH(a.height) } : {}),
        }
      })

      // Keep modified/deleted items with remapped coordinates; drop unmodified ones so extractor picks up fresh cropped bounds
      const nextTexts = originalTexts
        .filter((t) => t.pageNumber !== crop.pageNumber || t.isModified || t.isDeleted)
        .map((t) => {
          if (t.pageNumber !== crop.pageNumber) return t
          return {
            ...t,
            x: remapX(t.x),
            y: remapY(t.y),
            width: remapW(t.width),
            height: remapH(t.height),
            origX: remapX(t.origX ?? t.x),
            origY: remapY(t.origY ?? t.y),
            origWidth: remapW(t.origWidth ?? t.width),
            origHeight: remapH(t.origHeight ?? t.height),
          }
        })

      const nextImages = originalImages
        .filter((im) => im.pageNumber !== crop.pageNumber || im.isModified || im.isDeleted || im.replacementDataUrl)
        .map((im) => {
          if (im.pageNumber !== crop.pageNumber) return im
          return {
            ...im,
            x: remapX(im.x),
            y: remapY(im.y),
            width: remapW(im.width),
            height: remapH(im.height),
            origX: remapX(im.origX ?? im.x),
            origY: remapY(im.origY ?? im.y),
            origWidth: remapW(im.origWidth ?? im.width),
            origHeight: remapH(im.origHeight ?? im.height),
          }
        })

      let croppedW = 595
      let croppedH = 842
      try {
        const pageObj = await nextPdfJsDoc.getPage(crop.pageNumber)
        const pageRot = pages.find((p) => p.pageNumber === crop.pageNumber)?.rotation || 0
        const vp = pageObj.getViewport({ scale: 1.0, rotation: (pageObj.rotate + pageRot) % 360 })
        croppedW = Math.round(vp.width)
        croppedH = Math.round(vp.height)
      } catch {
        // fallback
      }

      const nextPages = pages.map((p) =>
        p.pageNumber === crop.pageNumber ? { ...p, width: croppedW, height: croppedH } : p
      )

      const nextDocInfo: DocumentInfo = {
        ...currentDoc,
        size: nextOriginalBytes.byteLength,
        data: nextOriginalBytes.slice(),
      }

      set({
        originalDocBytes: nextOriginalBytes,
        currentDoc: nextDocInfo,
        pdfJsDoc: nextPdfJsDoc,
        pages: nextPages,
        currentPage: crop.pageNumber,
        zoom,
        annotations: nextAnnotations,
        originalTexts: nextTexts,
        originalImages: nextImages,
        selectedObject: null,
        selectedIds: [],
        history: [{ annotations: nextAnnotations, originalTexts: nextTexts, originalImages: nextImages }],
        historyIndex: 0,
        isLoading: false,
        hasStructuralEdits: true,
      })

      await get().extractPageContent(crop.pageNumber)
      get().scanSignatureSpots(crop.pageNumber)

      const targetRot = nextPages.find((p) => p.pageNumber === crop.pageNumber)?.rotation || 0
      PdfLoader.generateThumbnail(nextPdfJsDoc, crop.pageNumber, 160, targetRot)
        .then((thumb) => {
          set((state) => ({
            pages: state.pages.map((p) =>
              p.pageNumber === crop.pageNumber ? { ...p, dataUrl: thumb } : p
            ),
          }))
        })
        .catch(() => {})

      get().showToast(`Halaman ${crop.pageNumber} berhasil di-crop`)
    } catch (err: any) {
      console.error('Failed to crop page:', err)
      set({
        isLoading: false,
        errorMessage: err?.message || 'Gagal memotong halaman PDF.',
      })
      throw err
    }
  },

  setWatermark: (options: WatermarkOptions | null) => {
    set({ watermarkOptions: options })
  },

  setPageNumbers: (options: PageNumberOptions | null) => {
    set({ pageNumberOptions: options })
  },

  addAnnotation: (item) => {
    const id = Math.random().toString(36).substring(2, 9)
    const newItem: AnnotationItem = {
      ...item,
      id,
      createdAt: Date.now(),
    }
    const current = get().annotations
    const next = [...current, newItem]
    const { history, historyIndex, originalTexts, originalImages } = get()
    const pushed = pushBoundedHistory(history, historyIndex, {
      annotations: next,
      originalTexts,
      originalImages,
    })

    set({
      annotations: next,
      ...pushed,
    })
    return id
  },

  updateAnnotation: (id: string, updates: Partial<AnnotationItem>, opts?: UpdateOpts) => {
    const current = get().annotations
    const next = current.map((a) => (a.id === id ? { ...a, ...updates } : a))
    const { history, historyIndex, originalTexts, originalImages, selectedObject } = get()

    const nextSelected =
      selectedObject && selectedObject.id === id
        ? { ...selectedObject, data: { ...selectedObject.data, ...updates } }
        : selectedObject

    if (opts?.recordHistory !== false) {
      const pushed = pushBoundedHistory(history, historyIndex, {
        annotations: next,
        originalTexts,
        originalImages,
      })
      set({
        annotations: next,
        ...pushed,
        selectedObject: nextSelected,
      })
    } else {
      set({
        annotations: next,
        selectedObject: nextSelected,
      })
    }
  },

  removeAnnotation: (id: string) => {
    const current = get().annotations
    const next = current.filter((a) => a.id !== id)
    const { history, historyIndex, originalTexts, originalImages } = get()
    const pushed = pushBoundedHistory(history, historyIndex, {
      annotations: next,
      originalTexts,
      originalImages,
    })

    set((state) => ({
      annotations: next,
      ...pushed,
      selectedObject: state.selectedObject?.id === id ? null : state.selectedObject,
      selectedIds: state.selectedIds.filter((sid) => sid !== id),
    }))
  },

  clearAnnotations: () => {
    const { history, historyIndex, originalTexts, originalImages } = get()
    const pushed = pushBoundedHistory(history, historyIndex, {
      annotations: [],
      originalTexts,
      originalImages,
    })
    set({
      annotations: [],
      ...pushed,
      selectedObject: null,
      selectedIds: [],
    })
  },

  commitHistorySnapshot: () => {
    const { history, historyIndex, annotations, originalTexts, originalImages } = get()
    const currentHead = history[historyIndex]
    if (
      currentHead &&
      currentHead.annotations === annotations &&
      currentHead.originalTexts === originalTexts &&
      currentHead.originalImages === originalImages
    ) {
      return
    }
    const pushed = pushBoundedHistory(history, historyIndex, {
      annotations,
      originalTexts,
      originalImages,
    })
    set(pushed)
  },

  undo: () => {
    const { history, historyIndex } = get()
    if (historyIndex > 0) {
      const nextIdx = historyIndex - 1
      const state = history[nextIdx]
      set({
        annotations: state.annotations,
        originalTexts: state.originalTexts,
        originalImages: state.originalImages,
        historyIndex: nextIdx,
        selectedObject: null,
        selectedIds: [],
      })
    }
  },

  redo: () => {
    const { history, historyIndex } = get()
    if (historyIndex < history.length - 1) {
      const nextIdx = historyIndex + 1
      const state = history[nextIdx]
      set({
        annotations: state.annotations,
        originalTexts: state.originalTexts,
        originalImages: state.originalImages,
        historyIndex: nextIdx,
        selectedObject: null,
        selectedIds: [],
      })
    }
  },

  canUndo: () => get().historyIndex > 0,
  canRedo: () => get().historyIndex < get().history.length - 1,

  copySelectedObject: (fallbackAnnId?: string | string[] | null) => {
    const { selectedIds, selectedObject, annotations, originalTexts, originalImages, showToast } = get()
    let targetIds: string[] = []
    if (Array.isArray(fallbackAnnId)) {
      targetIds = fallbackAnnId
    } else if (typeof fallbackAnnId === 'string' && fallbackAnnId) {
      targetIds = [fallbackAnnId]
    } else if (selectedIds.length > 0) {
      targetIds = selectedIds
    } else if (selectedObject?.id) {
      targetIds = [selectedObject.id]
    }
    targetIds = Array.from(new Set(targetIds))
    if (targetIds.length === 0) return false

    const copied: Array<Omit<AnnotationItem, 'id' | 'createdAt' | 'pageNumber'>> = []
    for (const targetId of targetIds) {
      const ann = annotations.find((a) => a.id === targetId)
      if (ann) {
        const { id: _id, createdAt: _created, pageNumber: _pg, ...rest } = ann
        copied.push({
          ...rest,
          runs: ann.runs ? ann.runs.map((r) => ({ ...r })) : undefined,
          points: ann.points ? ann.points.map((pt) => ({ ...pt })) : undefined,
        })
        continue
      }

      const origTxt = originalTexts.find((t) => t.id === targetId && !t.isDeleted)
      if (origTxt) {
        copied.push({
          type: 'text',
          x: origTxt.x,
          y: origTxt.y,
          width: origTxt.width,
          text: origTxt.text,
          runs: getEffectiveRuns(origTxt).map((r) => ({ ...r })),
          fontSize: origTxt.fontSize,
          fontFamily: origTxt.fontFamily,
          fontWeight: origTxt.fontWeight,
          fontStyle: origTxt.fontStyle,
          underline: origTxt.underline,
          color: origTxt.color,
          alignment: origTxt.alignment,
        })
        continue
      }

      const origImg = originalImages.find((im) => im.id === targetId && !im.isDeleted)
      const imgDataUrl = origImg?.replacementDataUrl || origImg?.dataUrl
      if (origImg && imgDataUrl) {
        copied.push({
          type: 'image',
          x: origImg.x,
          y: origImg.y,
          width: origImg.width,
          height: origImg.height,
          dataUrl: imgDataUrl,
        })
      }
    }

    if (copied.length === 0) return false

    set({
      clipboardItems: copied,
      clipboardItem: copied[0],
    })
    showToast(
      copied.length > 1
        ? `${copied.length} box disalin (Ctrl+V untuk tempel)`
        : 'Elemen disalin (Ctrl+V untuk tempel)'
    )
    return true
  },

  pasteClipboardObject: () => {
    const {
      clipboardItems,
      clipboardItem,
      currentPage,
      annotations,
      originalTexts,
      originalImages,
      history,
      historyIndex,
      setSelectedIds,
      showToast,
    } = get()
    const itemsToPaste =
      clipboardItems.length > 0 ? clipboardItems : clipboardItem ? [clipboardItem] : []
    if (itemsToPaste.length === 0) return null

    const createdList: AnnotationItem[] = itemsToPaste.map((clip) => {
      const id = Math.random().toString(36).substring(2, 9)
      const nextX = Math.min(88, Math.round((clip.x + 2.5) * 10) / 10)
      const nextY = Math.min(88, Math.round((clip.y + 2.5) * 10) / 10)
      return {
        ...clip,
        id,
        createdAt: Date.now(),
        pageNumber: currentPage,
        x: nextX,
        y: nextY,
        runs: clip.runs ? clip.runs.map((r) => ({ ...r })) : undefined,
        points: clip.points ? clip.points.map((pt) => ({ ...pt })) : undefined,
      }
    })

    const nextAnnotations = [...annotations, ...createdList]
    const pushed = pushBoundedHistory(history, historyIndex, {
      annotations: nextAnnotations,
      originalTexts,
      originalImages,
    })

    set({
      annotations: nextAnnotations,
      ...pushed,
    })

    const newIds = createdList.map((c) => c.id)
    setSelectedIds(newIds)
    showToast(createdList.length > 1 ? `${createdList.length} box ditempel` : 'Elemen ditempel')
    return newIds[0] ?? null
  },

  duplicateSelectedObject: (fallbackAnnId?: string | string[] | null) => {
    const ok = get().copySelectedObject(fallbackAnnId)
    if (!ok) return null
    return get().pasteClipboardObject()
  },

  replaceTextMatch: (kind, id, search, replaceWith, caseSensitive, occurrenceIndex) => {
    if (!search) return false
    const { originalTexts, annotations, updateOriginalText, updateAnnotation } = get()

    if (kind === 'orig-text') {
      const target = originalTexts.find((t) => t.id === id && !t.isDeleted)
      if (!target) return false
      const runs = getEffectiveRuns(target)
      const res = replaceTextInRuns(runs, search, replaceWith, caseSensitive, occurrenceIndex)
      if (res.count === 0) return false
      updateOriginalText(id, {
        text: res.text,
        runs: res.runs,
        isModified: true,
      })
      return true
    }

    const ann = annotations.find((a) => a.id === id && a.type === 'text')
    if (!ann || !ann.text) return false
    const runs = getEffectiveRuns(ann)
    const res = replaceTextInRuns(runs, search, replaceWith, caseSensitive, occurrenceIndex)
    if (res.count === 0) return false
    updateAnnotation(id, {
      text: res.text,
      runs: res.runs,
    })
    return true
  },

  replaceAllTextMatches: (search, replaceWith, caseSensitive) => {
    if (!search) return 0
    const { originalTexts, annotations, history, historyIndex, originalImages } = get()
    let totalReplaced = 0

    const nextTexts = originalTexts.map((t) => {
      if (t.isDeleted) return t
      const runs = getEffectiveRuns(t)
      const res = replaceTextInRuns(runs, search, replaceWith, caseSensitive)
      if (res.count === 0) return t
      totalReplaced += res.count
      return {
        ...t,
        text: res.text,
        runs: res.runs,
        isModified: true,
      }
    })

    const nextAnnotations = annotations.map((a) => {
      if (a.type !== 'text' || !a.text) return a
      const runs = getEffectiveRuns(a)
      const res = replaceTextInRuns(runs, search, replaceWith, caseSensitive)
      if (res.count === 0) return a
      totalReplaced += res.count
      return {
        ...a,
        text: res.text,
        runs: res.runs,
      }
    })

    if (totalReplaced > 0) {
      const pushed = pushBoundedHistory(history, historyIndex, {
        annotations: nextAnnotations,
        originalTexts: nextTexts,
        originalImages,
      })
      set({
        originalTexts: nextTexts,
        annotations: nextAnnotations,
        ...pushed,
      })
    }

    return totalReplaced
  },

  scanSignatureSpots: async (pageNumber?: number) => {
    const { pdfJsDoc, currentPage } = get()
    if (!pdfJsDoc) return
    const targetPage = pageNumber ?? currentPage
    try {
      const spots = await SignatureDetector.detectSignatureSpots(pdfJsDoc, targetPage)
      set({ detectedSignatureSpots: spots })
    } catch (e) {
      console.warn('Failed to scan signature spots:', e)
    }
  },

  setActiveSignatureSpot: (spot: DetectedSignatureSpot | null) => {
    set({ activeSignatureSpot: spot })
  },

  setSavedSignature: (dataUrl: string) => {
    set({ savedSignature: dataUrl })
    try {
      localStorage.setItem('veldora_saved_signature', dataUrl)
    } catch {
      // ignore
    }
  },

  setOcrRunning: (running: boolean) => {
    set({ isOcrRunning: running })
  },

  setOcrProgress: (progress: OcrProgress | null) => {
    set({ ocrProgress: progress })
  },

  applyOcrEditableText: (elements: PdfTextElement[]) => {
    const currentTexts = get().originalTexts
    const nextTexts = [...currentTexts, ...elements]
    const { history, historyIndex, annotations, originalImages } = get()
    const pushed = pushBoundedHistory(history, historyIndex, {
      annotations,
      originalTexts: nextTexts,
      originalImages,
    })
    set({
      originalTexts: nextTexts,
      ...pushed,
    })
  },

  loadRecentFiles: async () => {
    const adapter = getFileAdapter()
    const recents = await adapter.readRecentFiles()
    set({ recentFiles: recents })
  },
}))
