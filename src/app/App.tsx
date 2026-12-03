import React, { useEffect, useState } from 'react'
import { Sidebar } from '@/components/sidebar/Sidebar'
import { DashboardView } from '@/features/dashboard/DashboardView'
import { Header } from '@/components/layout/Header'
import { EditorToolbar } from '@/components/toolbar/EditorToolbar'
import { ThumbnailPanel } from '@/components/sidebar/ThumbnailPanel'
import { PropertiesPanel } from '@/components/sidebar/PropertiesPanel'
import { PdfCanvasViewer } from '@/features/viewer/PdfCanvasViewer'
import { EmbedPdfViewer } from '@/features/review/EmbedPdfViewer'
import { SplitDialog } from '@/components/dialogs/SplitDialog'
import { MergeDialog } from '@/components/dialogs/MergeDialog'
import { CompressDialog } from '@/components/dialogs/CompressDialog'
import { ConvertDialog } from '@/components/dialogs/ConvertDialog'
import { SignatureDialog } from '@/components/dialogs/SignatureDialog'
import { ImageDialog } from '@/components/dialogs/ImageDialog'
import { PageManagerDialog } from '@/components/dialogs/PageManagerDialog'
import { SettingsDialog } from '@/components/dialogs/SettingsDialog'
import { OcrDialog } from '@/components/dialogs/OcrDialog'
import { WatermarkDialog } from '@/components/dialogs/WatermarkDialog'
import { PageNumberDialog } from '@/components/dialogs/PageNumberDialog'
import { CropDialog } from '@/components/dialogs/CropDialog'
import { SecurityDialog } from '@/components/dialogs/SecurityDialog'
import { LiveShareDialog } from '@/components/dialogs/LiveShareDialog'
import { UpdateBanner } from '@/components/layout/UpdateBanner'
import { FindReplaceBar } from '@/components/toolbar/FindReplaceBar'
import { saveLatestDraft } from '@/services/draft-storage'
import { usePdfStore } from '@/stores/usePdfStore'
import { Loader2, AlertCircle, CheckCircle2, X, AlertTriangle } from 'lucide-react'

export const App: React.FC = () => {
  const [currentView, setCurrentView] = useState<'dashboard' | 'editor'>('dashboard')
  const [confirmBusy, setConfirmBusy] = useState(false)
  const {
    currentDoc,
    originalDocBytes,
    pages,
    currentPage,
    annotations,
    originalTexts,
    originalImages,
    watermarkOptions,
    pageNumberOptions,
    hasStructuralEdits,
    isLoading,
    errorMessage,
    clearError,
    toastMessage,
    confirmDialog,
    closeConfirm,
    editorMode,
    setReviewDocBytes,
    setEditorMode,
    showToast,
  } = usePdfStore()

  useEffect(() => {
    const api = (window as any)?.electronAPI
    if (!api?.onLiveSharePdfReceived) return
    const off = api.onLiveSharePdfReceived(
      (data: { pdfBytes: Uint8Array; docName: string }) => {
        if (data?.pdfBytes) {
          setReviewDocBytes(new Uint8Array(data.pdfBytes), data.docName)
          setEditorMode('review')
          setCurrentView('editor')
          showToast('Dokumen Form & Review diperbarui secara live oleh Host')
        }
      }
    )
    return () => off?.()
  }, [setReviewDocBytes, setEditorMode, showToast])

  // Debounced auto-save draft to IndexedDB whenever edits exist
  useEffect(() => {
    if (!currentDoc) return
    const baseBytes = originalDocBytes || currentDoc.data
    if (!baseBytes || baseBytes.length === 0) return

    const editedTexts = originalTexts.filter(
      (t) => t.isModified || t.isDeleted || t.id.startsWith('ocr_')
    )
    const editedImages = originalImages.filter(
      (im) => im.isModified || im.isDeleted || Boolean(im.replacementDataUrl)
    )
    const pageRotations: Record<number, number> = {}
    pages.forEach((p) => {
      if (p.rotation) pageRotations[p.pageNumber] = p.rotation
    })
    const hasEdits =
      annotations.length > 0 ||
      editedTexts.length > 0 ||
      editedImages.length > 0 ||
      Object.keys(pageRotations).length > 0 ||
      watermarkOptions !== null ||
      pageNumberOptions !== null ||
      hasStructuralEdits

    if (!hasEdits) return

    const timer = window.setTimeout(() => {
      saveLatestDraft({
        name: currentDoc.name,
        path: currentDoc.path,
        pageCount: pages.length,
        currentPage,
        originalDocBytes: baseBytes,
        annotations,
        originalTexts: editedTexts,
        originalImages: editedImages,
        pages: pages.map((p) => ({
          pageNumber: p.pageNumber,
          width: p.width,
          height: p.height,
          rotation: p.rotation,
        })),
        watermarkOptions,
        pageNumberOptions,
      }).catch(() => {})
    }, 1200)

    return () => window.clearTimeout(timer)
  }, [
    currentDoc,
    originalDocBytes,
    pages,
    currentPage,
    annotations,
    originalTexts,
    originalImages,
    watermarkOptions,
    pageNumberOptions,
    hasStructuralEdits,
  ])

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-[#0c0d10] font-sans antialiased text-slate-100">
      {/* View Switching */}
      {currentView === 'dashboard' || !currentDoc ? (
        <div className="flex w-full h-full">
          <Sidebar
            currentView={currentView}
            onNavigate={(view) => setCurrentView(view)}
          />
          <DashboardView onOpenEditor={() => setCurrentView('editor')} />
        </div>
      ) : (
        <div className="flex flex-col w-full h-full">
          {/* Top Header with Mode Switcher */}
          <Header onBackToDashboard={() => setCurrentView('dashboard')} />

          {/* Editor Action Toolbar (Only shown in Canva Content Mode) */}
          {editorMode === 'content' && <EditorToolbar />}

          {/* Main Workspace Area */}
          <div className="flex flex-1 overflow-hidden relative">
            {editorMode === 'content' ? (
              <>
                {/* Left Page Thumbnails / Outline / Objects Strip */}
                <ThumbnailPanel />

                {/* Central Canvas Workspace (Canva-Grade True Editor) */}
                <div className="relative flex-1 flex overflow-hidden min-w-0">
                  <PdfCanvasViewer />
                  <FindReplaceBar />
                </div>

                {/* Right Contextual Properties Panel */}
                <PropertiesPanel />
              </>
            ) : (
              /* EmbedPDF Workspace (AcroForms, Annotations, Review, Measurements) */
              <EmbedPdfViewer />
            )}
          </div>
        </div>
      )}

      {/* Global Loading Overlay */}
      {isLoading && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex flex-col items-center justify-center gap-3">
          <Loader2 className="w-10 h-10 text-brand-violet animate-spin" />
          <p className="text-sm font-medium text-slate-200">Processing PDF Document...</p>
        </div>
      )}

      {/* Global Error Notice */}
      {errorMessage && (
        <div className="fixed bottom-6 right-6 z-[60] bg-rose-950/95 border border-rose-600 text-rose-100 px-4 py-3 rounded-xl shadow-2xl flex items-start gap-3 max-w-md backdrop-blur-md">
          <AlertCircle className="w-5 h-5 text-rose-400 shrink-0 mt-0.5" />
          <div className="text-xs flex-1">
            <p className="font-semibold text-white">Pemberitahuan</p>
            <p className="mt-0.5 text-rose-200">{errorMessage}</p>
          </div>
          <button
            onClick={clearError}
            className="p-0.5 rounded text-rose-300 hover:text-white hover:bg-rose-900/60"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Toast Notification */}
      {toastMessage && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-[60] bg-[#121622]/95 border border-emerald-500/40 text-emerald-100 px-4 py-2.5 rounded-xl shadow-2xl flex items-center gap-2.5 text-xs font-medium backdrop-blur-md">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>{toastMessage}</span>
        </div>
      )}

      {/* In-App Confirmation Dialog */}
      {confirmDialog && (
        <div className="fixed inset-0 z-[70] bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-sm bg-[#14161f] border border-[#2a2e40] rounded-2xl shadow-2xl overflow-hidden">
            <div className="p-5 flex items-start gap-3">
              <div
                className={`p-2 rounded-xl shrink-0 ${
                  confirmDialog.danger
                    ? 'bg-rose-500/15 text-rose-400 border border-rose-500/30'
                    : 'bg-brand-violet/15 text-brand-violet border border-brand-violet/30'
                }`}
              >
                <AlertTriangle className="w-5 h-5" />
              </div>
              <div className="text-xs">
                <h3 className="text-sm font-semibold text-white">{confirmDialog.title}</h3>
                <p className="text-slate-400 mt-1.5 leading-relaxed">{confirmDialog.message}</p>
              </div>
            </div>
            <div className="px-5 py-3.5 bg-[#0f1118] border-t border-[#212432] flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={confirmBusy}
                onClick={closeConfirm}
                className="px-3.5 py-1.5 text-xs font-medium text-slate-300 hover:text-white rounded-xl hover:bg-[#1d202d] transition-colors"
              >
                {confirmDialog.cancelLabel || 'Batal'}
              </button>
              <button
                type="button"
                disabled={confirmBusy}
                onClick={async () => {
                  setConfirmBusy(true)
                  try {
                    await confirmDialog.onConfirm()
                  } finally {
                    setConfirmBusy(false)
                    closeConfirm()
                  }
                }}
                className={`px-4 py-1.5 text-xs font-semibold text-white rounded-xl transition-colors disabled:opacity-50 ${
                  confirmDialog.danger
                    ? 'bg-rose-600 hover:bg-rose-500'
                    : 'bg-brand-violet hover:bg-purple-500'
                }`}
              >
                {confirmBusy ? 'Memproses...' : confirmDialog.confirmLabel || 'Lanjutkan'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modals & Dialogs */}
      <SplitDialog />
      <MergeDialog />
      <CompressDialog />
      <ConvertDialog />
      <SignatureDialog />
      <ImageDialog />
      <PageManagerDialog />
      <SettingsDialog />
      <OcrDialog />
      <WatermarkDialog />
      <PageNumberDialog />
      <CropDialog />
      <SecurityDialog />
      <LiveShareDialog />
      <UpdateBanner />
    </div>
  )
}

export default App
