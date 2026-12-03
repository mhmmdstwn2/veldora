import { openDB, IDBPDatabase } from 'idb'
import {
  AnnotationItem,
  PageNumberOptions,
  PdfImageElement,
  PdfTextElement,
  WatermarkOptions,
} from '@/types'

const DB_NAME = 'veldora-drafts'
const DB_VERSION = 1
const STORE_NAME = 'drafts'
const LATEST_KEY = 'latest_draft'
const MAX_DRAFT_BYTES = 45 * 1024 * 1024 // 45 MB safety limit

export interface SavedDraft {
  id: string
  name: string
  path?: string
  savedAt: number
  pageCount: number
  currentPage: number
  originalDocBytes: Uint8Array
  annotations: AnnotationItem[]
  originalTexts: PdfTextElement[]
  originalImages: PdfImageElement[]
  pages: Array<{
    pageNumber: number
    width: number
    height: number
    rotation: number
  }>
  watermarkOptions: WatermarkOptions | null
  pageNumberOptions: PageNumberOptions | null
}

let dbPromise: Promise<IDBPDatabase> | null = null

function getDb(): Promise<IDBPDatabase> {
  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'id' })
        }
      },
    })
  }
  return dbPromise
}

export async function saveLatestDraft(
  payload: Omit<SavedDraft, 'id' | 'savedAt'>
): Promise<boolean> {
  try {
    if (!payload.originalDocBytes || payload.originalDocBytes.byteLength > MAX_DRAFT_BYTES) {
      return false
    }
    const db = await getDb()
    const record: SavedDraft = {
      ...payload,
      id: LATEST_KEY,
      savedAt: Date.now(),
    }
    await db.put(STORE_NAME, record)
    return true
  } catch (err) {
    console.warn('Auto-save draft skipped:', err)
    return false
  }
}

export async function getLatestDraft(): Promise<SavedDraft | null> {
  try {
    const db = await getDb()
    const record = await db.get(STORE_NAME, LATEST_KEY)
    if (!record || !record.originalDocBytes) return null
    return record as SavedDraft
  } catch (err) {
    console.warn('Failed to read draft:', err)
    return null
  }
}

export async function clearLatestDraft(): Promise<void> {
  try {
    const db = await getDb()
    await db.delete(STORE_NAME, LATEST_KEY)
  } catch (err) {
    console.warn('Failed to clear draft:', err)
  }
}
