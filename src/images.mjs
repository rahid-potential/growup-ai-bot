/** Product image validation. Only real JPEG, PNG and WebP files up to 1 MB; never SVG or HTML. */
import { AppError } from './security.mjs';

export const MAX_IMAGE_BYTES = 1024 * 1024;
// Base64 is 4/3 the size of the bytes, plus the data-URL prefix and JSON wrapper.
export const MAX_IMAGE_REQUEST_BYTES = Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 4096;

const SIGNATURES = {
  'image/png': bytes => bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/jpeg': bytes => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
  'image/webp': bytes => bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP',
};

/** Accepts "data:image/png;base64,...." and returns { mime, bytes }. */
export function parseImageDataUrl(value) {
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(typeof value === 'string' ? value : '');
  if (!match) throw new AppError(400, 'Image must be a JPG, PNG or WebP file');
  const [, mime, base64] = match;
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length < 12) throw new AppError(400, 'Image file is empty or damaged');
  if (bytes.length > MAX_IMAGE_BYTES) throw new AppError(413, 'Image must be 1 MB or smaller');
  if (!SIGNATURES[mime](bytes)) throw new AppError(400, 'File content does not match a JPG, PNG or WebP image');
  return { mime, bytes };
}
