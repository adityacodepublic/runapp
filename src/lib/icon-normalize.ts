import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import pngToIco from "png-to-ico";
import sharp from "sharp";
import { extractLargestPng } from "./ico-parser.js";

const SUPPORTED_ICON_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".svg",
  ".ico",
  ".webp",
]);

const ACCEPTED_FORMATS_TEXT = ".png, .jpg, .jpeg, .svg, .ico, .webp";

type IconTarget = "windows" | "unix";

export interface PreparedIconAssets {
  windowsIcoPath?: string;
  unixPngPath?: string;
}

function hashBuffer(buffer: Buffer): string {
  return createHash("sha1").update(buffer).digest("hex").slice(0, 12);
}

function cleanupOldIconFiles(
  artifactsDir: string,
  extension: ".ico" | ".png",
  keepFileName: string,
): void {
  const prefix = ".runapp-icon-";
  const entries = fs.readdirSync(artifactsDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.startsWith(prefix)) continue;
    if (!entry.name.endsWith(extension)) continue;
    if (entry.name === keepFileName) continue;
    try {
      fs.unlinkSync(path.join(artifactsDir, entry.name));
    } catch {
      // Best effort cleanup only.
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function ensureReadableIconFile(iconPath: string): void {
  if (!fs.existsSync(iconPath)) {
    throw new Error(`Icon file not found: ${iconPath}`);
  }

  const stat = fs.statSync(iconPath);
  if (!stat.isFile()) {
    throw new Error(`Icon path is not a file: ${iconPath}`);
  }
}

function ensureSupportedExtension(iconPath: string): string {
  const ext = path.extname(iconPath).toLowerCase();
  if (!SUPPORTED_ICON_EXTENSIONS.has(ext)) {
    throw new Error(
      `Unsupported icon format "${ext || "(none)"}". Accepted formats: ${ACCEPTED_FORMATS_TEXT}.`,
    );
  }
  return ext;
}

async function renderInputToPng(iconPath: string, ext: string): Promise<Buffer> {
  if (ext === ".ico") {
    const icoBuffer = fs.readFileSync(iconPath);
    const png = extractLargestPng(icoBuffer);
    if (png) {
      return png;
    }

    try {
      return await sharp(icoBuffer).png().toBuffer();
    } catch {
      throw new Error(
        "ICO file does not contain PNG frames and could not be decoded.",
      );
    }
  }

  const source = ext === ".svg" ? sharp(iconPath, { density: 512 }) : sharp(iconPath);

  try {
    return await source
      .resize(1024, 1024, { fit: "inside", withoutEnlargement: true })
      .png()
      .toBuffer();
  } catch (error) {
    throw new Error(`Unable to decode icon image: ${errorMessage(error)}`);
  }
}

async function buildIcoFromPng(pngBuffer: Buffer): Promise<Buffer> {
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const frames = await Promise.all(
    sizes.map((size) =>
      sharp(pngBuffer)
        .resize(size, size, {
          fit: "contain",
          background: { r: 0, g: 0, b: 0, alpha: 0 },
        })
        .png()
        .toBuffer(),
    ),
  );

  try {
    return await pngToIco(frames);
  } catch (error) {
    throw new Error(`Failed to encode ICO: ${errorMessage(error)}`);
  }
}

export async function prepareIconAssets(
  icon: string | undefined,
  artifactsDir: string,
  target: IconTarget,
): Promise<PreparedIconAssets> {
  if (!icon) {
    return {};
  }

  const iconPath = path.resolve(icon);

  try {
    ensureReadableIconFile(iconPath);
    const ext = ensureSupportedExtension(iconPath);

    if (target === "windows") {
      let icoBuffer: Buffer;
      if (ext === ".ico") {
        icoBuffer = fs.readFileSync(iconPath);
      } else {
        const pngBuffer = await renderInputToPng(iconPath, ext);
        icoBuffer = await buildIcoFromPng(pngBuffer);
      }

      const hash = hashBuffer(icoBuffer);
      const icoName = `.runapp-icon-${hash}.ico`;
      const icoPath = path.join(artifactsDir, icoName);
      fs.writeFileSync(icoPath, icoBuffer);
      cleanupOldIconFiles(artifactsDir, ".ico", icoName);
      return { windowsIcoPath: icoPath };
    }

    const pngBuffer = await renderInputToPng(iconPath, ext);
    const hash = hashBuffer(pngBuffer);
    const pngName = `.runapp-icon-${hash}.png`;
    const pngPath = path.join(artifactsDir, pngName);
    fs.writeFileSync(pngPath, pngBuffer);
    cleanupOldIconFiles(artifactsDir, ".png", pngName);
    return { unixPngPath: pngPath };
  } catch (error) {
    throw new Error(`Failed to prepare icon \"${iconPath}\": ${errorMessage(error)}`);
  }
}
