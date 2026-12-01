import { afterEach, describe, expect, test } from 'bun:test'
import { previewHostname, previewUrl } from '../preview-url.js'

const SID = '9325accd-5faa-42e2-8d0d-12cb00374a14'
const original = process.env['SGENT_PREVIEW_BASE_URL']

afterEach(() => {
  if (original === undefined) delete process.env['SGENT_PREVIEW_BASE_URL']
  else process.env['SGENT_PREVIEW_BASE_URL'] = original
})

describe('preview URLs', () => {
  test('default: one *.localhost origin per session and port', () => {
    delete process.env['SGENT_PREVIEW_BASE_URL']
    expect(previewHostname(SID, 3000)).toBe(`${SID}-3000.preview.localhost`)
    expect(previewUrl(SID, 3000)).toBe(`http://${SID}-3000.preview.localhost:8080/`)
  })

  test('different ports of one session get different origins', () => {
    delete process.env['SGENT_PREVIEW_BASE_URL']
    expect(new URL(previewUrl(SID, 3000)).origin).not.toBe(new URL(previewUrl(SID, 5173)).origin)
  })

  test('hosted base URL: scheme and host follow it, default port is omitted', () => {
    process.env['SGENT_PREVIEW_BASE_URL'] = 'https://preview.example.com'
    expect(previewUrl(SID, 3000)).toBe(`https://${SID}-3000.preview.example.com/`)
  })

  test('the session label fits in one DNS label (max 63 chars)', () => {
    delete process.env['SGENT_PREVIEW_BASE_URL']
    expect(previewHostname(SID, 65535).split('.')[0]!.length).toBeLessThanOrEqual(63)
  })
})
