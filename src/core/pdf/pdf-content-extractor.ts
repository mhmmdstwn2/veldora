import * as pdfjsLib from 'pdfjs-dist'
import pako from 'pako'
import { PDFDocument, PDFName, PDFDict, PDFArray, PDFNumber } from 'pdf-lib'
import { PdfTextElement, PdfImageElement, PdfOutlineItem, TextRun } from '@/types'
import { extractImageWithContentBounds } from '@/utils/image-utils'
import { normalizeRuns } from './rich-text'
import { findBundledFont, findCachedSystemFont } from './font-registry'

interface PdfNativeFontMeta {
  resourceName: string
  baseFont: string
  isBold: boolean
  isItalic: boolean
}

function parseEmbeddedTtfFlags(rawBytes: Uint8Array): { isBold: boolean; isItalic: boolean } {
  try {
    let bytes = rawBytes
    // Decompress FlateDecode stream if needed (zlib header 0x78)
    if (bytes.length > 2 && bytes[0] === 0x78) {
      try {
        bytes = pako.inflate(bytes)
      } catch {
        // already uncompressed or different stream
      }
    }
    if (bytes.length < 16) return { isBold: false, isItalic: false }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const numTables = view.getUint16(4, false)
    if (numTables > 128 || 12 + numTables * 16 > bytes.length) {
      return { isBold: false, isItalic: false }
    }

    let headOff = 0
    let os2Off = 0
    let postOff = 0
    for (let i = 0; i < numTables; i++) {
      const base = 12 + i * 16
      const tag = String.fromCharCode(bytes[base], bytes[base + 1], bytes[base + 2], bytes[base + 3])
      const off = view.getUint32(base + 8, false)
      const len = view.getUint32(base + 12, false)
      if (off + len > bytes.length) continue
      if (tag === 'head') headOff = off
      else if (tag === 'OS/2') os2Off = off
      else if (tag === 'post') postOff = off
    }

    let isBold = false
    let isItalic = false

    if (headOff && headOff + 46 <= bytes.length) {
      const macStyle = view.getUint16(headOff + 44, false)
      if (macStyle & 1) isBold = true
      if (macStyle & 2) isItalic = true
    }
    if (os2Off && os2Off + 64 <= bytes.length) {
      const usWeight = view.getUint16(os2Off + 4, false)
      const fsSel = view.getUint16(os2Off + 62, false)
      if (usWeight >= 600 || (fsSel & 32) !== 0) isBold = true
      if ((fsSel & 1) !== 0) isItalic = true
    }
    if (postOff && postOff + 8 <= bytes.length) {
      const italicAngle = view.getInt32(postOff + 4, false) / 65536
      if (Math.abs(italicAngle) > 2) isItalic = true
    }

    return { isBold, isItalic }
  } catch {
    return { isBold: false, isItalic: false }
  }
}

async function extractNativePageFonts(
  pdfBytes: Uint8Array | null | undefined,
  pageNumber: number
): Promise<Map<string, PdfNativeFontMeta>> {
  const map = new Map<string, PdfNativeFontMeta>()
  if (!pdfBytes || pdfBytes.byteLength === 0) return map
  try {
    const doc = await PDFDocument.load(pdfBytes, {
      ignoreEncryption: true,
      updateMetadata: false,
    })
    const page = doc.getPage(pageNumber - 1)
    if (!page) return map
    const resources = page.node.Resources()
    if (!resources) return map
    const fontDict = resources.lookup(PDFName.of('Font'), PDFDict)
    if (!fontDict) return map

    for (const [key, val] of fontDict.entries()) {
      const resName = key.decodeText ? key.decodeText() : key.toString().replace(/^\//, '')
      const fDict = doc.context.lookupMaybe(val, PDFDict)
      if (!fDict) continue

      const baseFontObj = fDict.lookup(PDFName.of('BaseFont'))
      let baseFont = baseFontObj ? baseFontObj.toString().replace(/^\//, '') : resName
      baseFont = baseFont.replace(/^[A-Z]{6}\+/, '')

      let descriptor = fDict.lookupMaybe(PDFName.of('FontDescriptor'), PDFDict)
      if (!descriptor) {
        const descendants = fDict.lookupMaybe(PDFName.of('DescendantFonts'), PDFArray)
        if (descendants && descendants.size() > 0) {
          const cidFont = doc.context.lookupMaybe(descendants.get(0), PDFDict)
          if (cidFont) {
            const cidBase = cidFont.lookup(PDFName.of('BaseFont'))
            if (cidBase) {
              baseFont = cidBase.toString().replace(/^\//, '').replace(/^[A-Z]{6}\+/, '')
            }
            descriptor = cidFont.lookupMaybe(PDFName.of('FontDescriptor'), PDFDict)
          }
        }
      }

      let flags = 0
      let italicAngle = 0
      let fontWeight = 400
      let ttfFlags = { isBold: false, isItalic: false }
      if (descriptor) {
        const fdName = descriptor.lookup(PDFName.of('FontName'))
        if (fdName && baseFont === resName) {
          baseFont = fdName.toString().replace(/^\//, '').replace(/^[A-Z]{6}\+/, '')
        }
        const fl = descriptor.lookupMaybe(PDFName.of('Flags'), PDFNumber)
        if (fl) flags = fl.asNumber()
        const ia = descriptor.lookupMaybe(PDFName.of('ItalicAngle'), PDFNumber)
        if (ia) italicAngle = ia.asNumber()
        const fw = descriptor.lookupMaybe(PDFName.of('FontWeight'), PDFNumber)
        if (fw) fontWeight = fw.asNumber()
        const ff2 = descriptor.lookup(PDFName.of('FontFile2')) as any
        if (ff2 && ff2.contents instanceof Uint8Array) {
          ttfFlags = parseEmbeddedTtfFlags(ff2.contents)
        }
      }

      const lower = baseFont.toLowerCase()
      const isItalic =
        ttfFlags.isItalic ||
        (flags & 64) !== 0 ||
        Math.abs(italicAngle) > 2 ||
        lower.includes('italic') ||
        lower.includes('oblique') ||
        /(?:^|[-_,])(it|ital|obl)(?:$|[-_,0-9])/.test(lower)
      const isBold =
        ttfFlags.isBold ||
        (flags & 262144) !== 0 ||
        fontWeight >= 600 ||
        lower.includes('bold') ||
        lower.includes('black') ||
        lower.includes('heavy') ||
        /(?:^|[-_,])bd(?:$|[-_,0-9])/.test(lower)

      map.set(resName, { resourceName: resName, baseFont, isBold, isItalic })
      map.set(baseFont.toLowerCase(), { resourceName: resName, baseFont, isBold, isItalic })
    }
  } catch {
    // ignore native font scan errors
  }
  return map
}

function toHexByte(n: number): string {
  return Math.max(0, Math.min(255, Math.round(n)))
    .toString(16)
    .padStart(2, '0')
}

function rgbToHex(r: number, g: number, b: number): string {
  const scale = r <= 1 && g <= 1 && b <= 1 ? 255 : 1
  return `#${toHexByte(r * scale)}${toHexByte(g * scale)}${toHexByte(b * scale)}`
}

function cmykToHex(c: number, m: number, y: number, k: number): string {
  const r = 255 * (1 - c) * (1 - k)
  const g = 255 * (1 - m) * (1 - k)
  const b = 255 * (1 - y) * (1 - k)
  return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`
}

function parseColorArgs(args: any[]): string | null {
  if (!args || args.length === 0) return null
  const first = args[0]
  if (typeof first === 'string' && /^#[0-9a-fA-F]{6}$/.test(first)) {
    return first.toLowerCase()
  }
  if (args.length === 1 && typeof first === 'number') {
    const v = first <= 1 ? first * 255 : first
    return `#${toHexByte(v)}${toHexByte(v)}${toHexByte(v)}`
  }
  if (args.length >= 3 && typeof first === 'number') {
    return rgbToHex(args[0], args[1], args[2])
  }
  if (first && typeof first.length === 'number') {
    if (first.length === 3) return rgbToHex(first[0], first[1], first[2])
    if (first.length === 4) return cmykToHex(first[0], first[1], first[2], first[3])
    if (first.length === 1) {
      const v = first[0] <= 1 ? first[0] * 255 : first[0]
      return `#${toHexByte(v)}${toHexByte(v)}${toHexByte(v)}`
    }
  }
  return null
}

function detectPdfFontFlags(
  rawFontName: string,
  fontObj: any,
  transform: number[],
  styleFontFamily?: string
): { isBold: boolean; isItalic: boolean } {
  const name = rawFontName || ''
  const lower = name.toLowerCase()
  const styleLower = (styleFontFamily || '').toLowerCase()

  const cssWeight = Number(fontObj?.cssFontInfo?.fontWeight || 0)
  const cssItalicAngle = Number(fontObj?.cssFontInfo?.italicAngle || 0)

  // Detect Bold from font name patterns (including LaTeX CMBX/SFBX/LMRoman-Bold, -Bd, Bold, Weight>=600)
  const isBold =
    lower.includes('bold') ||
    lower.includes('black') ||
    lower.includes('heavy') ||
    lower.includes('semibold') ||
    lower.includes('demi') ||
    lower.includes('extrabold') ||
    lower.includes('ultrabold') ||
    /(?:^|[-_,])bd(?:$|[-_,0-9])/.test(lower) ||
    /(?:cmbx|sfbx|lmbx|ptmb|phvb|pcrb|utmr8a.*bold)/.test(lower) ||
    Boolean(fontObj?.bold) ||
    Boolean(fontObj?.black) ||
    cssWeight >= 600 ||
    String(fontObj?.cssFontInfo?.fontWeight || '').toLowerCase() === 'bold'

  // Detect Italic/Oblique from font name, fontObj metadata, or synthetic skew in text matrix (transform[2])
  const skewRatio =
    transform && transform.length >= 4 && Math.abs(transform[3]) > 0.01
      ? Math.abs(transform[2] / transform[3])
      : 0
  const hasSyntheticSkew = skewRatio > 0.12

  const isItalic =
    lower.includes('italic') ||
    lower.includes('oblique') ||
    lower.includes('slant') ||
    lower.includes('kursiv') ||
    /(?:^|[-_,])(it|ital|obl|sl)(?:$|[-_,0-9])/.test(lower) ||
    /(?:cmti|cmsl|sfti|lmti|ptmri|phvro|pcrro)/.test(lower) ||
    styleLower.includes('italic') ||
    Boolean(fontObj?.italic) ||
    Math.abs(cssItalicAngle) > 2 ||
    hasSyntheticSkew

  return { isBold, isItalic }
}

function detectPdfFontFamily(rawFontName: string, styleFontFamily?: string): string {
  const cleaned = rawFontName
    .replace(/^[A-Z]{6}\+/, '')
    .replace(/,(Bold|Italic|BoldItalic|Regular)$/i, '')
    .replace(/[-_](Bold|Italic|Oblique|BoldItalic|BoldOblique|Regular|Medium|Light|SemiBold|Black|MT|PSMT|PS)$/gi, '')
    .trim()

  const lower = cleaned.toLowerCase()
  if (lower.includes('times') || lower.includes('roman')) return 'Times New Roman'
  if (lower.includes('calibri')) return 'Calibri'
  if (lower.includes('arial')) return 'Arial'
  if (lower.includes('helvetica')) return 'Helvetica'
  if (lower.includes('courier')) return 'Courier New'
  if (lower.includes('consola')) return 'Consolas'
  if (lower.includes('verdana')) return 'Verdana'
  if (lower.includes('tahoma')) return 'Tahoma'
  if (lower.includes('georgia')) return 'Georgia'
  if (lower.includes('trebuc')) return 'Trebuchet MS'
  if (lower.includes('segoe')) return 'Segoe UI'
  if (lower.includes('lato')) return 'Lato'
  if (lower.includes('roboto')) return 'Roboto'
  if (lower.includes('dejavu')) return 'DejaVuSans'

  const bundled = findBundledFont(cleaned)
  if (bundled) return bundled.id

  const sys = findCachedSystemFont(cleaned)
  if (sys) return sys.family

  const styleLower = (styleFontFamily || '').toLowerCase()
  if (styleLower.includes('monospace')) return 'Courier New'
  if (styleLower.includes('serif') && !styleLower.includes('sans')) return 'Times New Roman'
  return 'Helvetica'
}

export class PdfContentExtractor {
  /**
   * Extracts editable text elements from a PDF page, grouping inline words into natural sentences/phrases
   * with Canva-like tight bounding box accuracy, true font weight, exact color, and font family.
   */
  static async extractPageTextElements(
    pdfDoc: pdfjsLib.PDFDocumentProxy,
    pageNumber: number,
    pdfBytes?: Uint8Array | null,
    extraRotation = 0
  ): Promise<PdfTextElement[]> {
    try {
      const page = await pdfDoc.getPage(pageNumber)
      const [textContent, opList, nativeFonts] = await Promise.all([
        page.getTextContent(),
        page.getOperatorList(),
        extractNativePageFonts(pdfBytes, pageNumber),
      ])
      const viewportRotation = (((page.rotate + extraRotation) % 360) + 360) % 360
      const viewport = page.getViewport({ scale: 1.0, rotation: viewportRotation })

      // Ensure PDF.js has resolved all font objects in commonObjs before reading metadata
      const uniqueFontNames = Array.from(
        new Set(
          (textContent.items as any[])
            .map((it) => it?.fontName)
            .filter((fn): fn is string => typeof fn === 'string' && fn.length > 0)
        )
      )
      await Promise.all(
        uniqueFontNames.map(
          (fn) =>
            new Promise<void>((resolve) => {
              try {
                if (page.commonObjs.has(fn)) return resolve()
                page.commonObjs.get(fn, () => resolve())
                setTimeout(resolve, 250)
              } catch {
                resolve()
              }
            })
        )
      )

      // 1. Scan OperatorList to map text operations 1:1 to their exact active fill color & font
      interface TextOpRecord {
        str: string
        color: string
        opFontName?: string
        opFontSize?: number
      }
      const textOps: TextOpRecord[] = []
      let currentColor = '#000000'
      let currentOpFont = ''
      let currentOpSize = 0
      const colorStack: string[] = []

      for (let i = 0; i < opList.fnArray.length; i++) {
        const fn = opList.fnArray[i]
        const args = opList.argsArray[i]

        if (fn === pdfjsLib.OPS.save) {
          colorStack.push(currentColor)
        } else if (fn === pdfjsLib.OPS.restore) {
          if (colorStack.length > 0) {
            currentColor = colorStack.pop()!
          }
        } else if (fn === pdfjsLib.OPS.setFont) {
          if (typeof args?.[0] === 'string') currentOpFont = args[0]
          if (typeof args?.[1] === 'number' && args[1] > 0) currentOpSize = args[1]
        } else if (fn === pdfjsLib.OPS.setFillRGBColor) {
          const parsed = parseColorArgs(args)
          if (parsed) currentColor = parsed
        } else if (fn === pdfjsLib.OPS.setFillGray) {
          const g = typeof args?.[0] === 'number' ? args[0] : 0
          const v = g <= 1 ? g * 255 : g
          currentColor = `#${toHexByte(v)}${toHexByte(v)}${toHexByte(v)}`
        } else if (fn === pdfjsLib.OPS.setFillCMYKColor && args?.length >= 4) {
          currentColor = cmykToHex(args[0], args[1], args[2], args[3])
        } else if (
          fn === pdfjsLib.OPS.setFillColor ||
          fn === pdfjsLib.OPS.setFillColorN
        ) {
          if (args?.length === 4 && typeof args[0] === 'number') {
            currentColor = cmykToHex(args[0], args[1], args[2], args[3])
          } else {
            const parsed = parseColorArgs(args)
            if (parsed) currentColor = parsed
          }
        } else if (
          fn === pdfjsLib.OPS.showText ||
          fn === pdfjsLib.OPS.showSpacedText
        ) {
          const glyphs = args[0]
          const str = Array.isArray(glyphs)
            ? glyphs
              .map((g: any) =>
                typeof g === 'string'
                  ? g
                  : g && typeof g.unicode === 'string'
                    ? g.unicode
                    : ''
              )
              .join('')
            : typeof glyphs === 'string'
              ? glyphs
              : ''
          if (str.trim()) {
            textOps.push({
              str: str.trim(),
              color: currentColor,
              opFontName: currentOpFont,
              opFontSize: currentOpSize,
            })
          }
        }
      }

      interface RawItem {
        str: string
        blockIndex: number
        x: number
        y: number
        width: number
        height: number
        fontName: string
        cleanFontFamily: string
        isBold: boolean
        isItalic: boolean
        fontSize: number
        color: string
        transform: number[]
        pdfX?: number
        pdfBaselineY?: number
        pdfWidth?: number
        pdfHeight?: number
      }

      const rawItems: RawItem[] = []
      let blockCount = 0
      let opCursor = 0

      for (const item of textContent.items) {
        if (!('str' in item)) continue
        const textStr = item.str?.trim()
        if (!textStr) continue

        const currentBlockIdx = blockCount++

        const tx = pdfjsLib.Util.transform(viewport.transform, item.transform)
        const scaleY = Math.hypot(tx[2], tx[3])
        const scaleX = Math.hypot(tx[0], tx[1])
        const itemHeight = typeof item.height === 'number' && item.height > 0 ? item.height : 0

        // Match textOp early so we also get operator fontSize & color
        let itemColor = '#000000'
        let matchedOpSize = 0
        const normText = textStr.replace(/\s+/g, '')
        let foundOpIdx = -1
        for (let k = opCursor; k < textOps.length; k++) {
          const opNorm = textOps[k].str.replace(/\s+/g, '')
          if (!opNorm) continue
          if (
            opNorm.includes(normText) ||
            normText.includes(opNorm) ||
            (opNorm.length >= 2 && normText.startsWith(opNorm.slice(0, 2))) ||
            (normText.length >= 2 && opNorm.startsWith(normText.slice(0, 2)))
          ) {
            foundOpIdx = k
            break
          }
        }

        if (foundOpIdx !== -1) {
          itemColor = textOps[foundOpIdx].color
          matchedOpSize = textOps[foundOpIdx].opFontSize || 0
          const matchedOpNorm = textOps[foundOpIdx].str.replace(/\s+/g, '')
          opCursor = matchedOpNorm === normText ? foundOpIdx + 1 : foundOpIdx
        } else if (opCursor < textOps.length) {
          itemColor = textOps[opCursor].color
          matchedOpSize = textOps[opCursor].opFontSize || 0
        }

        // Calibrate fontSize: if text matrix scaleY is inflated relative to visual item.height (e.g. FontMatrix / CTM), prefer item.height
        let rawFontSize = scaleY || scaleX || itemHeight || 12
        if (itemHeight > 0 && (rawFontSize > itemHeight * 1.22 || rawFontSize < itemHeight * 0.75)) {
          rawFontSize = itemHeight
        } else if (matchedOpSize > 4 && matchedOpSize < 144 && itemHeight > 0 && Math.abs(matchedOpSize - itemHeight) < Math.abs(rawFontSize - itemHeight)) {
          rawFontSize = matchedOpSize
        }
        const halfRounded = Math.round(rawFontSize * 2) / 2
        const fontSize =
          Math.abs(rawFontSize - halfRounded) <= 0.12
            ? halfRounded
            : Math.round(rawFontSize * 10) / 10

        const left = tx[4]
        const baselineY = tx[5]
        const top = baselineY - fontSize * 0.78
        const width = item.width
        const height = fontSize * 0.98

        const xPercent = (left / viewport.width) * 100
        const yPercent = (top / viewport.height) * 100
        const widthPercent = (width / viewport.width) * 100
        const heightPercent = (height / viewport.height) * 100

        if (widthPercent <= 0 || heightPercent <= 0) continue

        // Resolve font metadata from commonObjs, native PDF FontDescriptor, & textContent.styles
        let fontObj: any = null
        try {
          if (page.commonObjs.has(item.fontName)) {
            fontObj = page.commonObjs.get(item.fontName)
          }
        } catch {
          // ignore
        }

        const styleMeta = (textContent.styles as any)?.[item.fontName]
        const rawFromCommon = (
          fontObj?.name ||
          fontObj?.fallbackName ||
          item.fontName ||
          'Helvetica'
        ).replace(/^[A-Z]{6}\+/, '')

        // Look up native PDF FontDescriptor match by name or loadedName
        const nativeMatch =
          nativeFonts.get(rawFromCommon.toLowerCase()) ||
          nativeFonts.get(item.fontName) ||
          nativeFonts.get(item.fontName.toLowerCase())

        const effectiveRawFontName = nativeMatch?.baseFont || rawFromCommon
        const resolvedFamily = detectPdfFontFamily(effectiveRawFontName, styleMeta?.fontFamily)
        const flags = detectPdfFontFlags(
          effectiveRawFontName,
          fontObj,
          item.transform,
          styleMeta?.fontFamily
        )
        const isBold = flags.isBold || Boolean(nativeMatch?.isBold)
        const isItalic = flags.isItalic || Boolean(nativeMatch?.isItalic)

        rawItems.push({
          str: textStr,
          blockIndex: currentBlockIdx,
          x: xPercent,
          y: yPercent,
          width: widthPercent,
          height: heightPercent,
          fontName: item.fontName,
          cleanFontFamily: resolvedFamily,
          isBold,
          isItalic,
          fontSize,
          color: itemColor,
          transform: item.transform,
          pdfX: item.transform[4],
          pdfBaselineY: item.transform[5],
          pdfWidth: item.width,
          pdfHeight: item.height || fontSize,
        })
      }

      // Group words on the exact same baseline that are adjacent into clean phrases/lines
      const groupedElements: PdfTextElement[] = []
      let currentGroup: RawItem[] = []

      const flushGroup = () => {
        if (currentGroup.length === 0) return

        let combinedText = ''
        const rawRuns: TextRun[] = []
        for (let i = 0; i < currentGroup.length; i++) {
          const r = currentGroup[i]
          if (i === 0) {
            combinedText = r.str
            rawRuns.push({
              text: r.str,
              bold: r.isBold,
              italic: r.isItalic,
              color: r.color,
            })
          } else {
            const prev = currentGroup[i - 1]
            const gap = r.x - (prev.x + prev.width)
            if (gap > 0.05 && !combinedText.endsWith(' ') && !r.str.startsWith(' ')) {
              combinedText += ' ' + r.str
              rawRuns.push({
                text: ' ',
                bold: prev.isBold && r.isBold,
                italic: prev.isItalic && r.isItalic,
                color: prev.color === r.color ? prev.color : r.color,
              })
              rawRuns.push({
                text: r.str,
                bold: r.isBold,
                italic: r.isItalic,
                color: r.color,
              })
            } else {
              combinedText += r.str
              rawRuns.push({
                text: r.str,
                bold: r.isBold,
                italic: r.isItalic,
                color: r.color,
              })
            }
          }
        }
        const normalizedRuns = normalizeRuns(rawRuns)

        if (!combinedText.trim()) {
          currentGroup = []
          return
        }

        const first = currentGroup[0]
        const minX = Math.min(...currentGroup.map((r) => r.x))
        const maxX = Math.max(...currentGroup.map((r) => r.x + r.width))
        const minY = Math.min(...currentGroup.map((r) => r.y))
        const maxH = Math.max(...currentGroup.map((r) => r.height))

        const roundedX = Math.max(0, Math.min(99, Math.round(minX * 100) / 100))
        const roundedY = Math.max(0, Math.min(99, Math.round(minY * 100) / 100))
        const roundedW = Math.min(100, Math.round((maxX - minX) * 100) / 100)
        const roundedH = Math.min(100, Math.round(maxH * 100) / 100)

        const fontFamily = first.cleanFontFamily || 'Helvetica'

        const minPdfX = Math.min(...currentGroup.map((r) => r.pdfX ?? (r.x / 100) * viewport.width))
        const maxPdfX = Math.max(...currentGroup.map((r) => (r.pdfX ?? (r.x / 100) * viewport.width) + (r.pdfWidth ?? (r.width / 100) * viewport.width)))

        groupedElements.push({
          id: `orig_txt_${pageNumber}_${first.blockIndex}`,
          pageNumber,
          text: combinedText,
          originalText: combinedText,
          runs: normalizedRuns,
          blockIndex: first.blockIndex,
          blockIndices: currentGroup.map((r) => r.blockIndex),
          opIndex: first.blockIndex,
          opIndices: currentGroup.map((r) => r.blockIndex),
          x: roundedX,
          y: roundedY,
          width: roundedW,
          height: roundedH,
          origX: roundedX,
          origY: roundedY,
          origWidth: roundedW,
          origHeight: roundedH,
          pdfX: Math.round(minPdfX * 100) / 100,
          pdfBaselineY: Math.round((first.pdfBaselineY ?? 0) * 100) / 100,
          pdfWidth: Math.round((maxPdfX - minPdfX) * 100) / 100,
          pdfHeight: first.fontSize,
          fontSize: first.fontSize,
          lineHeight: Math.round(first.fontSize * 1.35 * 10) / 10,
          fontFamily,
          fontWeight: first.isBold ? 700 : 400,
          fontStyle: first.isItalic ? 'italic' : 'normal',
          color: first.color,
          isModified: false,
          isDeleted: false,
        })

        currentGroup = []
      }

      // Sort top-to-bottom, left-to-right with tight baseline threshold
      rawItems.sort((a, b) => {
        const threshold = Math.min(a.height, b.height) * 0.4
        if (Math.abs(a.y - b.y) > threshold) {
          return a.y - b.y
        }
        return a.x - b.x
      })

      for (let i = 0; i < rawItems.length; i++) {
        const item = rawItems[i]

        if (currentGroup.length === 0) {
          currentGroup.push(item)
          continue
        }

        const prev = currentGroup[currentGroup.length - 1]
        // Same line check: baselines within 35% of font height
        const sameLine = Math.abs(item.y - prev.y) <= Math.min(item.height, prev.height) * 0.35
        // Horizontal adjacency check
        const gapX = item.x - (prev.x + prev.width)
        const maxWordGap = Math.min(1.8, (prev.fontSize / viewport.width) * 100 * 1.5)
        const isAdjacentX = gapX >= -0.2 && gapX <= maxWordGap

        if (sameLine && isAdjacentX) {
          currentGroup.push(item)
        } else {
          flushGroup()
          currentGroup.push(item)
        }
      }

      flushGroup()

      // 3. Canva-Grade Smart Paragraph Clustering
      // Merge consecutive lines that belong to the same continuous body paragraph into a unified paragraph block
      const clusteredParagraphs: PdfTextElement[] = []
      let currentParagraph: PdfTextElement[] = []

      const flushParagraph = () => {
        if (currentParagraph.length === 0) return

        if (currentParagraph.length === 1) {
          clusteredParagraphs.push(currentParagraph[0])
          currentParagraph = []
          return
        }

        const first = currentParagraph[0]
        const minX = Math.min(...currentParagraph.map((l) => l.x))
        const maxX = Math.max(...currentParagraph.map((l) => l.x + l.width))
        const minY = Math.min(...currentParagraph.map((l) => l.y))
        const maxY = Math.max(...currentParagraph.map((l) => l.y + l.height))

        const origMinX = Math.min(...currentParagraph.map((l) => l.origX ?? l.x))
        const origMaxX = Math.max(...currentParagraph.map((l) => (l.origX ?? l.x) + (l.origWidth ?? l.width)))
        const origMinY = Math.min(...currentParagraph.map((l) => l.origY ?? l.y))
        const origMaxY = Math.max(...currentParagraph.map((l) => (l.origY ?? l.y) + (l.origHeight ?? l.height)))

        const combinedText = currentParagraph.map((l) => l.text).join('\n')
        const mergedRuns: TextRun[] = []
        currentParagraph.forEach((l, idx) => {
          if (idx > 0) {
            mergedRuns.push({ text: '\n', bold: false, italic: false })
          }
          if (l.runs && l.runs.length > 0) {
            mergedRuns.push(...l.runs)
          } else {
            mergedRuns.push({
              text: l.text,
              bold: l.fontWeight === 700,
              italic: l.fontStyle === 'italic',
              underline: l.underline,
            })
          }
        })
        const allBlockIndices = currentParagraph.flatMap((l) => l.blockIndices || [l.blockIndex ?? 0])

        const deltaYpt =
          currentParagraph.length > 1
            ? ((currentParagraph[1].y - currentParagraph[0].y) / 100) * viewport.height
            : first.fontSize * 1.35

        clusteredParagraphs.push({
          id: `orig_para_${pageNumber}_${first.blockIndex}`,
          pageNumber,
          text: combinedText,
          originalText: combinedText,
          runs: normalizeRuns(mergedRuns),
          blockIndex: first.blockIndex,
          blockIndices: allBlockIndices,
          opIndex: first.opIndex,
          opIndices: allBlockIndices,
          x: Math.round(minX * 100) / 100,
          y: Math.round(minY * 100) / 100,
          width: Math.round((maxX - minX) * 100) / 100,
          height: Math.round((maxY - minY) * 100) / 100,
          origX: Math.round(origMinX * 100) / 100,
          origY: Math.round(origMinY * 100) / 100,
          origWidth: Math.round((origMaxX - origMinX) * 100) / 100,
          origHeight: Math.round((origMaxY - origMinY) * 100) / 100,
          fontSize: first.fontSize,
          lineHeight: Math.round(deltaYpt * 10) / 10,
          lineCount: currentParagraph.length,
          fontFamily: first.fontFamily,
          fontWeight: first.fontWeight,
          fontStyle: first.fontStyle,
          color: first.color,
          isModified: false,
          isDeleted: false,
        })

        currentParagraph = []
      }

      for (let i = 0; i < groupedElements.length; i++) {
        const line = groupedElements[i]
        if (currentParagraph.length === 0) {
          currentParagraph.push(line)
          continue
        }

        const prev = currentParagraph[currentParagraph.length - 1]

        const sameStyle =
          Math.abs(line.fontSize - prev.fontSize) <= 0.4 &&
          line.color === prev.color &&
          line.fontFamily === prev.fontFamily &&
          line.fontWeight === prev.fontWeight
        const alignedX = Math.abs(line.x - prev.x) <= 1.5
        const deltaYpt = ((line.y - prev.y) / 100) * viewport.height
        const validLineSpacing =
          deltaYpt >= prev.fontSize * 0.85 && deltaYpt <= prev.fontSize * 1.85
        const prevIsFilledLine = prev.width >= 20 || (prev.x + prev.width) >= 55
        const prevEndsWithColon = prev.text.endsWith(':')

        if (sameStyle && alignedX && validLineSpacing && prevIsFilledLine && !prevEndsWithColon) {
          currentParagraph.push(line)
        } else {
          flushParagraph()
          currentParagraph.push(line)
        }
      }

      flushParagraph()

      return clusteredParagraphs
    } catch (err) {
      console.warn('Failed to extract original text elements:', err)
      return []
    }
  }

  /**
   * Extracts embedded images from a PDF page using full CTM matrix stack tracking
   * and precise 4-corner viewport mapping.
   */
  static async extractPageImages(
    pdfDoc: pdfjsLib.PDFDocumentProxy,
    pageNumber: number,
    extraRotation = 0
  ): Promise<PdfImageElement[]> {
    try {
      const page = await pdfDoc.getPage(pageNumber)
      const opList = await page.getOperatorList()
      const viewportRotation = (((page.rotate + extraRotation) % 360) + 360) % 360
      const viewport = page.getViewport({ scale: 1.0, rotation: viewportRotation })

      const images: PdfImageElement[] = []
      const fnArray = opList.fnArray
      const argsArray = opList.argsArray

      let currentTransform = [1, 0, 0, 1, 0, 0]
      const transformStack: number[][] = []

      for (let i = 0; i < fnArray.length; i++) {
        const fn = fnArray[i]
        const args = argsArray[i]

        if (fn === pdfjsLib.OPS.save) {
          transformStack.push([...currentTransform])
        } else if (fn === pdfjsLib.OPS.restore) {
          currentTransform = transformStack.pop() || [1, 0, 0, 1, 0, 0]
        } else if (fn === pdfjsLib.OPS.transform) {
          currentTransform = pdfjsLib.Util.transform(currentTransform, args)
        } else if (
          fn === pdfjsLib.OPS.paintImageXObject ||
          fn === pdfjsLib.OPS.paintInlineImageXObject
        ) {
          const imgName = args[0]
          const a = currentTransform[0]
          const b = currentTransform[1]
          const c = currentTransform[2]
          const d = currentTransform[3]
          const e = currentTransform[4]
          const f = currentTransform[5]

          // 4 corners of unit image square [0,1]x[0,1] in PDF space
          const p0 = viewport.convertToViewportPoint(e, f)
          const p1 = viewport.convertToViewportPoint(a + e, b + f)
          const p2 = viewport.convertToViewportPoint(c + e, d + f)
          const p3 = viewport.convertToViewportPoint(a + c + e, b + d + f)

          const minVx = Math.min(p0[0], p1[0], p2[0], p3[0])
          const maxX = Math.max(p0[0], p1[0], p2[0], p3[0])
          const minVy = Math.min(p0[1], p1[1], p2[1], p3[1])
          const maxY = Math.max(p0[1], p1[1], p2[1], p3[1])

          let dataUrl: string | undefined = undefined
          let padLeftRatio = 0
          let padRightRatio = 0
          let padTopRatio = 0
          let padBottomRatio = 0

          try {
            const imgData = await new Promise<any>((resolve) => {
              const timer = setTimeout(() => resolve(null), 250)
              page.objs.get(imgName, (data: any) => {
                clearTimeout(timer)
                resolve(data)
              })
            })
            if (imgData) {
              const res = extractImageWithContentBounds(imgData)
              if (res) {
                dataUrl = res.dataUrl
                padLeftRatio = res.padLeftRatio
                padRightRatio = res.padRightRatio
                padTopRatio = res.padTopRatio
                padBottomRatio = res.padBottomRatio
              }
            }
          } catch {
            // ignore
          }

          const widthVx = maxX - minVx
          const heightVy = maxY - minVy

          // Content-aware bounding box that strictly trims transparent/empty edge padding
          // so adjacent lines, table borders, and headers are NEVER clipped or whited out!
          const contentMinVx = minVx + padLeftRatio * widthVx
          const contentMaxVx = maxX - padRightRatio * widthVx
          const contentMinVy = minVy + padTopRatio * heightVy
          const contentMaxVy = maxY - padBottomRatio * heightVy

          const xPercent = (contentMinVx / viewport.width) * 100
          const yPercent = (contentMinVy / viewport.height) * 100
          const widthPercent = ((contentMaxVx - contentMinVx) / viewport.width) * 100
          const heightPercent = ((contentMaxVy - contentMinVy) / viewport.height) * 100

          // Filter out tiny artifacts (<2%) or full-page backgrounds (>92%)
          if (widthPercent < 2 || heightPercent < 2) continue
          if (widthPercent > 92 && heightPercent > 92) continue

          // Filter out images completely outside or overflowing page boundaries
          if (
            xPercent < -5 ||
            yPercent < -5 ||
            xPercent > 98 ||
            yPercent > 98 ||
            xPercent + widthPercent > 105 ||
            yPercent + heightPercent > 105
          ) {
            continue
          }

          const roundedX = Math.max(0, Math.min(98, Math.round(xPercent * 100) / 100))
          const roundedY = Math.max(0, Math.min(98, Math.round(yPercent * 100) / 100))
          const roundedW = Math.min(100, Math.round(widthPercent * 100) / 100)
          const roundedH = Math.min(100, Math.round(heightPercent * 100) / 100)

          const pdfWidth = contentMaxVx - contentMinVx
          const pdfHeight = contentMaxVy - contentMinVy
          const pdfX = contentMinVx
          const pdfY = viewport.height - contentMaxVy

          images.push({
            id: `orig_img_${pageNumber}_${imgName}_${i}`,
            imgId: imgName,
            pageNumber,
            x: roundedX,
            y: roundedY,
            width: roundedW,
            height: roundedH,
            origX: roundedX,
            origY: roundedY,
            origWidth: roundedW,
            origHeight: roundedH,
            rotation: 0,
            dataUrl,
            isDeleted: false,
            isModified: false,
            pdfX,
            pdfY,
            pdfWidth,
            pdfHeight,
          })
        }
      }

      return images
    } catch (err) {
      console.warn('Failed to extract embedded images:', err)
      return []
    }
  }

  /**
   * Extracts document outline (TOC / Bookmarks)
   */
  static async extractDocumentOutline(
    pdfDoc: pdfjsLib.PDFDocumentProxy
  ): Promise<PdfOutlineItem[]> {
    try {
      const outline = await pdfDoc.getOutline()
      if (!outline || outline.length === 0) return []

      const processItems = async (items: any[]): Promise<PdfOutlineItem[]> => {
        const result: PdfOutlineItem[] = []

        for (const item of items) {
          let pageNum = 0
          if (typeof item.dest === 'string') {
            try {
              const dest = await pdfDoc.getDestination(item.dest)
              if (dest && dest[0]) {
                const pageIndex = await pdfDoc.getPageIndex(dest[0])
                pageNum = pageIndex + 1
              }
            } catch {
              // ignore
            }
          } else if (Array.isArray(item.dest) && item.dest[0]) {
            try {
              const pageIndex = await pdfDoc.getPageIndex(item.dest[0])
              pageNum = pageIndex + 1
            } catch {
              // ignore
            }
          }

          const children =
            item.items && item.items.length > 0 ? await processItems(item.items) : undefined

          result.push({
            title: item.title,
            pageNumber: pageNum,
            dest: item.dest,
            items: children,
          })
        }

        return result
      }

      return await processItems(outline)
    } catch (err) {
      console.warn('Failed to extract document outline:', err)
      return []
    }
  }
}
