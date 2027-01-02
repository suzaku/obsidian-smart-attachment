import { type App, normalizePath, TFile } from 'obsidian';
import { ImageFormat, imageFormatForExtension } from './media-file';

export type CompressFormatId = 'webp' | 'jpeg';

export interface CompressFormat {
	readonly id: CompressFormatId;
	readonly label: string;
	readonly mimeType: string;
	/** Extension used when the encoded file needs a new name. */
	readonly extension: string;
	/** Extensions that already match this format and can be overwritten in place. */
	readonly extensions: readonly string[];
}

const WEBP_FORMAT: CompressFormat = {
	id: 'webp',
	label: 'WebP',
	mimeType: 'image/webp',
	extension: 'webp',
	extensions: ImageFormat.Webp.extensions,
};

const JPEG_FORMAT: CompressFormat = {
	id: 'jpeg',
	label: 'JPEG',
	mimeType: 'image/jpeg',
	extension: 'jpg',
	extensions: ImageFormat.Jpeg.extensions,
};

/** Inclusive percent steps offered by the preview slider and plugin settings. */
export const QUALITY_PERCENT_MIN = 10;
export const QUALITY_PERCENT_MAX = 100;
export const QUALITY_PERCENT_STEP = 10;
/** Saved default, and the fallback when a quality is missing or invalid. */
export const DEFAULT_QUALITY_PERCENT = 80;

/** WebP is the saved default. JPEG can be chosen in the preview for the whole selection. */
export const COMPRESS_FORMATS: readonly CompressFormat[] = [WEBP_FORMAT, JPEG_FORMAT];

export const DEFAULT_COMPRESS_FORMAT = WEBP_FORMAT;

export function compressFormatById(id: string): CompressFormat | null {
	return COMPRESS_FORMATS.find((format) => format.id === id) ?? null;
}

export function qualityLabel(percent: number): string {
	return `${Math.round(percent)}%`;
}

/** Snap to the slider steps so a drag cannot ask for a quality we do not cache. */
export function normalizeQuality(percent: number): number {
	if (!Number.isFinite(percent)) {
		return DEFAULT_QUALITY_PERCENT;
	}
	const snapped = Math.round(percent / QUALITY_PERCENT_STEP) * QUALITY_PERCENT_STEP;
	return Math.min(QUALITY_PERCENT_MAX, Math.max(QUALITY_PERCENT_MIN, snapped));
}

export function encodedPreviewUrl(bytes: ArrayBuffer, format: CompressFormat): string {
	return URL.createObjectURL(new Blob([bytes], { type: format.mimeType }));
}

export interface EncodedImage {
	file: TFile;
	originalSize: number;
	compressed: ArrayBuffer;
	note: string | null;
	format: CompressFormat;
	/** Stepped percent, 10–100. */
	quality: number;
}

/**
 * Read a vault image and encode it.
 * Throws if the file disappears or the bytes cannot be encoded. Callers decide
 * whether a thrown error is a failed row or a failed dialog.
 */
export async function encodeVaultImage(
	app: App,
	file: TFile,
	format: CompressFormat,
	qualityPercent: number,
): Promise<EncodedImage> {
	const quality = normalizeQuality(qualityPercent);
	const current = app.vault.getAbstractFileByPath(file.path);
	if (!(current instanceof TFile)) {
		throw new Error('File no longer exists');
	}
	const original = await app.vault.readBinary(current);
	const compressed = await encodeCanvas(original, mimeTypeFor(current), format, quality);
	if (!(app.vault.getAbstractFileByPath(current.path) instanceof TFile)) {
		throw new Error('File no longer exists');
	}
	return {
		file: current,
		originalSize: original.byteLength,
		compressed,
		note: compressionNote(current, original),
		format,
		quality,
	};
}

/**
 * Resource paths can taint a canvas, and a tainted canvas cannot be encoded.
 * A blob URL stays same-origin, so `toBlob` is allowed to read the pixels.
 */
async function encodeCanvas(
	bytes: ArrayBuffer,
	mimeType: string,
	format: CompressFormat,
	qualityPercent: number,
): Promise<ArrayBuffer> {
	if (bytes.byteLength === 0) {
		throw new Error('The file is empty');
	}
	const url = URL.createObjectURL(new Blob([bytes], { type: mimeType }));
	try {
		const image = await loadImage(url);
		return await encodeImage(image, format, qualityPercent);
	} finally {
		URL.revokeObjectURL(url);
	}
}

async function loadImage(url: string): Promise<HTMLImageElement> {
	const image = new Image();
	image.src = url;
	try {
		await image.decode();
	} catch {
		throw new Error('This image cannot be decoded');
	}
	return image;
}

async function encodeImage(
	image: HTMLImageElement,
	format: CompressFormat,
	qualityPercent: number,
): Promise<ArrayBuffer> {
	const width = image.naturalWidth;
	const height = image.naturalHeight;
	if (width <= 0 || height <= 0) {
		throw new Error('This image has no pixels');
	}

	const canvas = document.createElement('canvas');
	try {
		try {
			canvas.width = width;
			canvas.height = height;
		} catch {
			throw new Error('This image is too large to compress');
		}
		const ctx = canvas.getContext('2d');
		if (!ctx) {
			throw new Error('Canvas is unavailable');
		}
		try {
			if (format.id === 'jpeg') {
				// JPEG has no alpha. A transparent canvas otherwise encodes as black.
				ctx.fillStyle = '#ffffff';
				ctx.fillRect(0, 0, width, height);
			}
			ctx.drawImage(image, 0, 0);
		} catch {
			throw new Error('This image cannot be encoded');
		}
		const blob = await canvasToEncoded(canvas, format, qualityPercent);
		const encoded = await blob.arrayBuffer();
		if (encoded.byteLength === 0) {
			throw new Error(`${format.label} encoding failed`);
		}
		return encoded;
	} finally {
		// Drop the pixel buffer. The encoded blob already owns its bytes.
		canvas.width = 0;
		canvas.height = 0;
	}
}

function canvasToEncoded(
	canvas: HTMLCanvasElement,
	format: CompressFormat,
	qualityPercent: number,
): Promise<Blob> {
	// `toBlob` takes a 0–1 fraction. The slider and cache speak in percent.
	const quality = qualityPercent / 100;
	return new Promise((resolve, reject) => {
		try {
			canvas.toBlob(
				(blob) => {
					if (!blob || !isEncodedBlob(blob, format)) {
						reject(new Error(`${format.label} encoding is not supported`));
						return;
					}
					resolve(blob);
				},
				format.mimeType,
				quality,
			);
		} catch (error) {
			reject(error instanceof Error ? error : new Error(`${format.label} encoding failed`));
		}
	});
}

function isEncodedBlob(blob: Blob, format: CompressFormat): boolean {
	const [type] = blob.type.split(';', 1);
	return type?.trim().toLowerCase() === format.mimeType;
}

/**
 * Write the encoded bytes, then rename when the extension has to change.
 * Writing first means a failed rename can restore the original bytes.
 * `fileManager.renameFile` keeps links pointed at the attachment.
 */
export async function replaceWithEncoded(
	app: App,
	file: TFile,
	compressed: ArrayBuffer,
	format: CompressFormat,
): Promise<string> {
	const current = app.vault.getAbstractFileByPath(file.path);
	if (!(current instanceof TFile)) {
		throw new Error('File no longer exists');
	}

	const destination = encodedDestination(app, current, format);
	if (destination === current.path) {
		await app.vault.modifyBinary(current, compressed);
		return current.path;
	}

	const rollback = await app.vault.readBinary(current);
	await app.vault.modifyBinary(current, compressed);
	try {
		await app.fileManager.renameFile(current, destination);
	} catch (error) {
		try {
			await app.vault.modifyBinary(current, rollback);
		} catch {
			throw new Error(
				`Could not rename ${current.name}, and the original could not be restored`,
			);
		}
		throw error instanceof Error ? error : new Error(`Could not rename ${current.name}`);
	}
	return destination;
}

function encodedDestination(app: App, file: TFile, format: CompressFormat): string {
	if (format.extensions.includes(file.extension.toLowerCase())) {
		return file.path;
	}
	return availablePath(app, parentPath(file.path), file.basename, format.extension);
}

function availablePath(app: App, folder: string, basename: string, extension: string): string {
	const first = joinPath(folder, `${basename}.${extension}`);
	if (!app.vault.getAbstractFileByPath(first)) {
		return first;
	}
	for (let index = 1; index < 1000; index += 1) {
		const candidate = joinPath(folder, `${basename} ${index}.${extension}`);
		if (!app.vault.getAbstractFileByPath(candidate)) {
			return candidate;
		}
	}
	throw new Error('No available file name');
}

function parentPath(path: string): string {
	const slash = path.lastIndexOf('/');
	return slash === -1 ? '' : path.slice(0, slash);
}

function joinPath(folder: string, name: string): string {
	return normalizePath(folder ? `${folder}/${name}` : name);
}

function mimeTypeFor(file: TFile): string {
	const mime = imageFormatForExtension(file.extension)?.mimeTypes[0];
	if (!mime) {
		throw new Error('Unknown image type');
	}
	return mime;
}

function compressionNote(file: TFile, original: ArrayBuffer): string | null {
	const extension = file.extension.toLowerCase();
	if (extension === 'svg' || extension === 'svgz') {
		return 'The vector image will be rasterized.';
	}
	if (
		extension === 'gif' ||
		(extension === 'png' && isAnimatedPng(original)) ||
		(extension === 'webp' && isAnimatedWebp(original))
	) {
		return 'Only the first frame is kept.';
	}
	return null;
}

function isAnimatedWebp(bytes: ArrayBuffer): boolean {
	if (bytes.byteLength < 12) {
		return false;
	}
	const view = new DataView(bytes);
	if (fourCc(view, 0) !== 'RIFF' || fourCc(view, 8) !== 'WEBP') {
		return false;
	}
	let offset = 12;
	while (offset + 8 <= view.byteLength) {
		if (fourCc(view, offset) === 'ANIM') {
			return true;
		}
		const size = view.getUint32(offset + 4, true);
		const next = offset + 8 + size + (size & 1);
		if (next <= offset || next > view.byteLength) {
			return false;
		}
		offset = next;
	}
	return false;
}

function isAnimatedPng(bytes: ArrayBuffer): boolean {
	if (bytes.byteLength < 8) {
		return false;
	}
	const view = new DataView(bytes);
	if (view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a) {
		return false;
	}
	let offset = 8;
	while (offset + 8 <= view.byteLength) {
		const type = fourCc(view, offset + 4);
		if (type === 'acTL') {
			return true;
		}
		if (type === 'IDAT' || type === 'IEND') {
			return false;
		}
		const length = view.getUint32(offset);
		const next = offset + 12 + length;
		if (next <= offset || next > view.byteLength) {
			return false;
		}
		offset = next;
	}
	return false;
}

function fourCc(view: DataView, offset: number): string {
	if (offset < 0 || offset + 4 > view.byteLength) {
		return '';
	}
	return String.fromCharCode(
		view.getUint8(offset),
		view.getUint8(offset + 1),
		view.getUint8(offset + 2),
		view.getUint8(offset + 3),
	);
}
