import { type App, normalizePath, TFile } from 'obsidian';
import { imageFormatForExtension } from './media-file';

const WEBP_MIME = 'image/webp';
/** 80% quality for canvas WebP encoding. */
const WEBP_QUALITY = 0.8;

export interface EncodedImage {
	file: TFile;
	originalSize: number;
	compressed: ArrayBuffer;
	note: string | null;
}

export function webpQualityLabel(): string {
	return `${Math.round(WEBP_QUALITY * 100)}%`;
}

export function webpPreviewUrl(bytes: ArrayBuffer): string {
	return URL.createObjectURL(new Blob([bytes], { type: WEBP_MIME }));
}

/**
 * Read a vault image and encode it as WebP.
 * Throws if the file disappears or the bytes cannot be encoded. Callers decide
 * whether a thrown error is a failed row or a failed dialog.
 */
export async function encodeVaultImage(app: App, file: TFile): Promise<EncodedImage> {
	const current = app.vault.getAbstractFileByPath(file.path);
	if (!(current instanceof TFile)) {
		throw new Error('File no longer exists');
	}
	const original = await app.vault.readBinary(current);
	const compressed = await encodeCanvasWebp(original, mimeTypeFor(current));
	if (!(app.vault.getAbstractFileByPath(current.path) instanceof TFile)) {
		throw new Error('File no longer exists');
	}
	return {
		file: current,
		originalSize: original.byteLength,
		compressed,
		note: compressionNote(current, original),
	};
}

/**
 * Resource paths can taint a canvas, and a tainted canvas cannot be encoded.
 * A blob URL stays same-origin, so `toBlob` is allowed to read the pixels.
 */
async function encodeCanvasWebp(bytes: ArrayBuffer, mimeType: string): Promise<ArrayBuffer> {
	if (bytes.byteLength === 0) {
		throw new Error('The file is empty');
	}
	const url = URL.createObjectURL(new Blob([bytes], { type: mimeType }));
	try {
		const image = await loadImage(url);
		return await encodeImage(image);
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

async function encodeImage(image: HTMLImageElement): Promise<ArrayBuffer> {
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
			ctx.drawImage(image, 0, 0);
		} catch {
			throw new Error('This image cannot be encoded');
		}
		const blob = await canvasToWebp(canvas);
		const encoded = await blob.arrayBuffer();
		if (encoded.byteLength === 0) {
			throw new Error('WebP encoding failed');
		}
		return encoded;
	} finally {
		// Drop the pixel buffer. The encoded blob already owns its bytes.
		canvas.width = 0;
		canvas.height = 0;
	}
}

function canvasToWebp(canvas: HTMLCanvasElement): Promise<Blob> {
	return new Promise((resolve, reject) => {
		try {
			canvas.toBlob(
				(blob) => {
					if (!blob || !isWebpBlob(blob)) {
						reject(new Error('WebP encoding is not supported'));
						return;
					}
					resolve(blob);
				},
				WEBP_MIME,
				WEBP_QUALITY,
			);
		} catch (error) {
			reject(error instanceof Error ? error : new Error('WebP encoding failed'));
		}
	});
}

function isWebpBlob(blob: Blob): boolean {
	const [type] = blob.type.split(';', 1);
	return type?.trim().toLowerCase() === WEBP_MIME;
}

/**
 * Write the WebP bytes, then rename when the extension has to change.
 * Writing first means a failed rename can restore the original bytes.
 * `fileManager.renameFile` keeps links pointed at the attachment.
 */
export async function replaceWithWebp(
	app: App,
	file: TFile,
	compressed: ArrayBuffer,
): Promise<string> {
	const current = app.vault.getAbstractFileByPath(file.path);
	if (!(current instanceof TFile)) {
		throw new Error('File no longer exists');
	}

	const destination = webpDestination(app, current);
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

function webpDestination(app: App, file: TFile): string {
	if (file.extension.toLowerCase() === 'webp') {
		return file.path;
	}
	return availablePath(app, parentPath(file.path), file.basename, 'webp');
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
