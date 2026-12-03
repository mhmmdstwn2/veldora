import * as pdfjsLib from 'pdfjs-dist'

// Configure PDF.js worker using purely local bundled assets (100% offline)
if (typeof window !== 'undefined') {
  try {
    pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
      'pdfjs-dist/build/pdf.worker.min.mjs',
      import.meta.url
    ).toString()
  } catch {
    pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
      './pdf.worker.min.mjs',
      window.location.href
    ).toString()
  }
}

export interface RenderPageOptions {
  scale?: number
  rotation?: number
}

export class PdfLoader {
  private static activeRenderTasks = new WeakMap<HTMLCanvasElement, any>()
  private static canvasRenderTokens = new WeakMap<HTMLCanvasElement, number>()
  private static canvasRenderQueues = new WeakMap<HTMLCanvasElement, Promise<void>>()

  static async loadDocument(data: Uint8Array) {
    // CRITICAL: Clone the buffer using data.slice() so the PDF.js Web Worker never detaches the original ArrayBuffer!
    const bufferClone = new Uint8Array(data.slice())
    const resolveAssetDir = (dir: string) =>
      typeof window !== 'undefined' ? new URL(dir, window.location.href).href : dir

    const loadingTask = pdfjsLib.getDocument({
      data: bufferClone,
      cMapUrl: resolveAssetDir('./cmaps/'),
      cMapPacked: true,
      standardFontDataUrl: resolveAssetDir('./standard_fonts/'),
    })
    return loadingTask.promise
  }

  static async renderPageToCanvas(
    pdfDoc: pdfjsLib.PDFDocumentProxy,
    pageNumber: number,
    canvas: HTMLCanvasElement,
    options: RenderPageOptions = {}
  ): Promise<{ width: number; height: number; cancelled?: boolean }> {
    const myToken = (this.canvasRenderTokens.get(canvas) ?? 0) + 1
    this.canvasRenderTokens.set(canvas, myToken)

    // Cancel any currently active PDF.js render task immediately
    const existingTask = this.activeRenderTasks.get(canvas)
    if (existingTask) {
      try {
        existingTask.cancel()
      } catch {
        // ignore
      }
    }

    const prevQueue = this.canvasRenderQueues.get(canvas) ?? Promise.resolve()
    let result: { width: number; height: number; cancelled?: boolean } = {
      width: canvas.width,
      height: canvas.height,
      cancelled: true,
    }

    const currentQueue = prevQueue
      .catch(() => {})
      .then(async () => {
        // If a newer render call arrived while waiting for the previous one to settle, bail out
        if (this.canvasRenderTokens.get(canvas) !== myToken) {
          return
        }

        const page = await pdfDoc.getPage(pageNumber)
        if (this.canvasRenderTokens.get(canvas) !== myToken) {
          return
        }

        const scale = options.scale ?? 1.5
        const rotation = (page.rotate + (options.rotation ?? 0)) % 360

        const viewport = page.getViewport({ scale, rotation })
        canvas.width = viewport.width
        canvas.height = viewport.height

        const ctx = canvas.getContext('2d')
        if (!ctx) throw new Error('Canvas 2D context not available')

        ctx.clearRect(0, 0, canvas.width, canvas.height)

        const renderContext = {
          canvasContext: ctx,
          viewport,
        }

        const renderTask = page.render(renderContext)
        this.activeRenderTasks.set(canvas, renderTask)

        if (this.canvasRenderTokens.get(canvas) !== myToken) {
          try {
            renderTask.cancel()
          } catch {
            // ignore
          }
        }

        try {
          await renderTask.promise
          result = { width: viewport.width, height: viewport.height }
        } catch (err: any) {
          if (
            err?.name === 'RenderingCancelledException' ||
            this.canvasRenderTokens.get(canvas) !== myToken
          ) {
            result = { width: viewport.width, height: viewport.height, cancelled: true }
            return
          }
          throw err
        } finally {
          if (this.activeRenderTasks.get(canvas) === renderTask) {
            this.activeRenderTasks.delete(canvas)
          }
        }
      })

    this.canvasRenderQueues.set(canvas, currentQueue)
    await currentQueue
    return result
  }

  static async generateThumbnail(
    pdfDoc: pdfjsLib.PDFDocumentProxy,
    pageNumber: number,
    maxWidth = 160,
    extraRotation = 0
  ): Promise<string> {
    const page = await pdfDoc.getPage(pageNumber)
    const rotation = (((page.rotate + extraRotation) % 360) + 360) % 360
    const viewport = page.getViewport({ scale: 1.0, rotation })
    const scale = maxWidth / viewport.width
    const scaledViewport = page.getViewport({ scale, rotation })

    const canvas = document.createElement('canvas')
    canvas.width = scaledViewport.width
    canvas.height = scaledViewport.height

    const ctx = canvas.getContext('2d')
    if (!ctx) return ''

    await page.render({
      canvasContext: ctx,
      viewport: scaledViewport,
    }).promise

    return canvas.toDataURL('image/jpeg', 0.8)
  }
}
