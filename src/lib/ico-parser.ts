/**
 * Pure-JS ICO parser. Extracts embedded PNG frames from ICO files.
 *
 * The ICO format is simple:
 *   - 6-byte header: reserved (2), type (2, 1=ICO), image count (2)
 *   - 16-byte directory entry per image: width, height, bpp, data offset, size
 *   - Image data: either raw BMP (without BITMAPFILEHEADER) or embedded PNG
 *
 * Modern ICO files (Windows Vista+) store 256x256 frames as PNG-compressed
 * data. We detect PNG frames by checking for the PNG magic bytes (\x89PNG)
 * and extract them verbatim — no decoding or re-encoding required.
 *
 * Zero dependencies.
 */

/** PNG file signature: \x89PNG\r\n\x1a\n */
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

interface IcoImage {
  width: number;
  height: number;
  bpp: number;
  isPng: boolean;
  data: Buffer;
}

/**
 * Parse an ICO file buffer and return all image frames.
 */
export function parseIco(buffer: Buffer): IcoImage[] {
  if (buffer.length < 6) {
    throw new Error("Invalid ICO: file too short");
  }

  const reserved = buffer.readUInt16LE(0);
  const type = buffer.readUInt16LE(2);
  const imageCount = buffer.readUInt16LE(4);

  if (reserved !== 0) {
    throw new Error("Invalid ICO: reserved bytes must be 0");
  }
  if (type !== 1 && type !== 2) {
    throw new Error(`Invalid ICO: type must be 1 (ico) or 2 (cur), got ${type}`);
  }
  if (imageCount === 0) {
    throw new Error("Invalid ICO: no images");
  }

  const images: IcoImage[] = [];

  for (let i = 0; i < imageCount; i++) {
    const entryOffset = 6 + i * 16;
    if (entryOffset + 16 > buffer.length) {
      throw new Error("Invalid ICO: directory entry out of bounds");
    }

    const width = buffer[entryOffset] || 256; // 0 means 256
    const height = buffer[entryOffset + 1] || 256;
    const bpp = buffer.readUInt16LE(entryOffset + 6);
    const dataSize = buffer.readUInt32LE(entryOffset + 8);
    const dataOffset = buffer.readUInt32LE(entryOffset + 12);

    if (dataOffset + dataSize > buffer.length) {
      throw new Error("Invalid ICO: image data out of bounds");
    }

    const data = Buffer.from(buffer.subarray(dataOffset, dataOffset + dataSize));
    const isPng =
      data.length >= PNG_MAGIC.length &&
      data.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC);

    images.push({ width, height, bpp, isPng, data });
  }

  return images;
}

/**
 * Extract the largest PNG frame from an ICO file buffer.
 *
 * Returns the raw PNG bytes (a valid .png file), or `null` if the ICO
 * contains only BMP frames (pre-Vista icons).
 */
export function extractLargestPng(icoBuffer: Buffer): Buffer | null {
  const images = parseIco(icoBuffer);

  const pngFrames = images
    .filter((img) => img.isPng)
    .sort((a, b) => b.width * b.height - a.width * a.height);

  return pngFrames.length > 0 ? pngFrames[0].data : null;
}
