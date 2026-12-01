// Shrink a photo in the browser before it is uploaded: a phone photo (4–10 MB,
// 4000 px) becomes a JPEG of a few hundred KB, so the upload is quick on mobile
// data and the server has little to decode. The server still caps the size
// (INSTALLATION_PHOTO_MAX_PX in backend/app/routers/uploads.py) for anything
// that arrives unshrunk.

export const PHOTO_MAX_PX = 1280
const PHOTO_QUALITY = 0.8

async function decode(file) {
  try {
    // Apply the camera's rotation (EXIF) so the photo isn't sideways.
    return await createImageBitmap(file, { imageOrientation: 'from-image' })
  } catch {
    try {
      return await createImageBitmap(file)   // older browsers: no options
    } catch {
      return null
    }
  }
}

// Returns a smaller JPEG File, or the original file when it can't be read here
// or is already smaller than the shrunk copy.
export async function shrinkPhoto(file, maxPx = PHOTO_MAX_PX, quality = PHOTO_QUALITY) {
  if (!file?.type?.startsWith('image/') || typeof createImageBitmap !== 'function') return file
  const bitmap = await decode(file)
  if (!bitmap) return file
  try {
    const scale = Math.min(1, maxPx / Math.max(bitmap.width, bitmap.height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#ffffff'   // a PNG's transparent parts turn white, not black
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality))
    if (!blob || (scale === 1 && blob.size >= file.size)) return file
    const name = (file.name || 'photo').replace(/\.[^.]+$/, '') + '.jpg'
    return new File([blob], name, { type: 'image/jpeg' })
  } finally {
    bitmap.close?.()
  }
}
