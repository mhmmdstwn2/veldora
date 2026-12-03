import React from 'react'
import { Palette } from 'lucide-react'

export const ALL_COLOR_PRESETS = [
  '#000000',
  '#0f172a',
  '#475569',
  '#dc2626',
  '#ea580c',
  '#d97706',
  '#16a34a',
  '#059669',
  '#0284c7',
  '#2563eb',
  '#7c3aed',
  '#ffffff',
]

interface ColorPickerControlProps {
  label?: string
  value?: string
  onChange: (hex: string) => void
  presets?: string[]
  compact?: boolean
}

export const normalizeHexColor = (raw?: string, fallback = '#000000'): string => {
  if (!raw) return fallback
  const trimmed = raw.trim()
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) return trimmed.toLowerCase()
  if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
    const r = trimmed[1]
    const g = trimmed[2]
    const b = trimmed[3]
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase()
  }
  return fallback
}

export const ColorPickerControl: React.FC<ColorPickerControlProps> = ({
  label = 'Color',
  value = '#000000',
  onChange,
  presets = ALL_COLOR_PRESETS,
  compact = false,
}) => {
  const safeHex = normalizeHexColor(value, '#000000')

  return (
    <div>
      <div className="flex items-center justify-between mb-1.5 gap-2">
        <label className="text-[11px] font-medium text-slate-400">{label}</label>
        <div className="flex items-center gap-1.5">
          <label
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-[#181b26] border border-[#272b3c] hover:border-brand-violet cursor-pointer text-[10px] text-slate-300 hover:text-white transition-colors"
            title="Pilih semua warna (All Colors)"
          >
            <span
              className="w-3.5 h-3.5 rounded-sm border border-white/20 shrink-0"
              style={{ backgroundColor: safeHex }}
            />
            <Palette className="w-3 h-3 text-brand-purple" />
            <span>All</span>
            <input
              type="color"
              value={safeHex}
              onChange={(e) => onChange(e.target.value)}
              className="sr-only"
            />
          </label>
          {!compact && (
            <input
              type="text"
              value={value || safeHex}
              onChange={(e) => {
                const v = e.target.value
                if (/^#[0-9a-fA-F]{6}$/.test(v.trim())) {
                  onChange(v.trim().toLowerCase())
                }
              }}
              onBlur={(e) => {
                const norm = normalizeHexColor(e.target.value, safeHex)
                if (norm !== value) onChange(norm)
              }}
              maxLength={7}
              className="w-16 bg-[#181b26] border border-[#272b3c] focus:border-brand-violet rounded px-1.5 py-0.5 font-mono text-[10px] text-slate-200 focus:outline-none"
              title="Ketik kode warna Hex (#RRGGBB)"
            />
          )}
        </div>
      </div>

      <div className="flex items-center gap-1.5 flex-wrap">
        {presets.map((c) => (
          <button
            key={c}
            type="button"
            onClick={() => onChange(c)}
            title={c}
            className={`w-5 h-5 rounded-full border border-slate-700 transition-transform ${
              safeHex === c.toLowerCase()
                ? 'ring-2 ring-white scale-110'
                : 'hover:scale-105'
            }`}
            style={{ backgroundColor: c }}
          />
        ))}
      </div>
    </div>
  )
}
