import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { previewHostname, previewUrl, publicUrlFromEnv } from '../preview-url.js'

const SID = '9325accd-5faa-42e2-8d0d-12cb00374a14'
const KEYS = ['SGENT_PREVIEW_BASE_URL', 'SGENT_PUBLIC_URL', 'CADDY_HTTP_PORT'] as const
const original = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]))

beforeEach(() => {
  for (const k of KEYS) delete process.env[k]
})
afterEach(() => {
  for (const k of KEYS) {
    if (original[k] === undefined) delete process.env[k]
    else process.env[k] = original[k]
  }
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

  // v1.0 phase 29: Compose serves the app and previews on one port.
  test('public URL: previews live under preview.<public host> on the public port', () => {
    process.env['SGENT_PUBLIC_URL'] = 'http://localhost:3000'
    process.env['CADDY_HTTP_PORT'] = '3000'
    expect(previewUrl(SID, 5173)).toBe(`http://${SID}-5173.preview.localhost:3000/`)
    // The host port can differ from Caddy's in-container port.
    process.env['SGENT_PUBLIC_URL'] = 'http://localhost:4000/'
    expect(previewUrl(SID, 3000)).toBe(`http://${SID}-3000.preview.localhost:4000/`)
  })

  test('public URL: https on the default port keeps scheme and omits the port', () => {
    process.env['SGENT_PUBLIC_URL'] = 'https://sgent.example.com'
    expect(previewUrl(SID, 3000)).toBe(`https://${SID}-3000.preview.sgent.example.com/`)
    expect(previewHostname(SID, 3000)).toBe(`${SID}-3000.preview.sgent.example.com`)
  })

  test('SGENT_PREVIEW_BASE_URL wins over the public URL', () => {
    process.env['SGENT_PUBLIC_URL'] = 'http://localhost:3000'
    process.env['SGENT_PREVIEW_BASE_URL'] = 'https://p.example.com'
    expect(previewUrl(SID, 3000)).toBe(`https://${SID}-3000.p.example.com/`)
  })

  test('an unusable public URL is ignored, not fatal here', () => {
    for (const bad of ['not a url', 'ftp://x', '  ']) {
      process.env['SGENT_PUBLIC_URL'] = bad
      expect(publicUrlFromEnv()).toBeNull()
      expect(previewUrl(SID, 3000)).toBe(`http://${SID}-3000.preview.localhost:8080/`)
    }
  })
})
