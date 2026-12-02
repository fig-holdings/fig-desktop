// Helpers the hand-off packaging scripts share (package-invite, package-windows-pilot, package-windows-installer).
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open } from 'node:fs/promises'

/** A file's SHA-256 in hex, read as a stream. @param {string} path */
export async function fileSha256(path) {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(path)) hash.update(bytes)
  return hash.digest('hex')
}

/** Throws unless the file is a Windows x64 PE (DOS header, PE signature, AMD64 machine). @param {string} path */
export async function verifyWindowsX64(path) {
  const file = await open(path, 'r')
  try {
    const dos = Buffer.alloc(64), pe = Buffer.alloc(6)
    if ((await file.read(dos)).bytesRead !== 64 || dos.toString('ascii', 0, 2) !== 'MZ') throw new Error(`Missing DOS header: ${path}`)
    await file.read(pe, 0, 6, dos.readUInt32LE(60))
    if (pe.readUInt32LE(0) !== 0x4550 || pe.readUInt16LE(4) !== 0x8664) throw new Error(`Expected a Windows x64 PE: ${path}`)
  } finally { await file.close() }
}
