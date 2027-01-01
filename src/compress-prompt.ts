import { type App, ButtonComponent, Modal, Notice, normalizePath, TFile } from 'obsidian';
import { ImageLightbox } from './image-lightbox';
import { imageFormatForExtension } from './media-file';

/** Long enough to read the file info, short enough that ignoring it does nothing. */
const PROMPT_DURATION_MS = 15_000;
const WEBP_MIME = 'image/webp';
/** 80% quality for canvas WebP encoding. */
const WEBP_QUALITY = 0.8;

const openPrompts = new Set<Notice>();
const openModals = new Set<Modal>();
let session = 0;

interface CompressionOffer {
	file: TFile;
	originalSize: number;
	compressed: ArrayBuffer;
	note: string | null;
}

interface Savings {
	text: string;
	larger: boolean;
}

export function dismissCompressPrompts(): void {
	session += 1;
	for (const notice of openPrompts) {
		notice.hide();
	}
	openPrompts.clear();
	for (const modal of [...openModals]) {
		modal.close();
	}
	openModals.clear();
}

export function promptToCompressImage(app: App, file: TFile, size: number): void {
	const promptSession = session;
	let notice: Notice | null = null;
	let settled = false;

	const finish = (compress: boolean) => {
		if (settled || !isCurrentSession(promptSession)) {
			return;
		}
		settled = true;
		if (notice) {
			openPrompts.delete(notice);
			notice.hide();
		}
		if (compress) {
			new CompressResultModal(app, file, size, promptSession).open();
		}
	};

	const fragment = createFragment((root) => {
		const prompt = root.createDiv({ cls: 'smart-attachment-compress-prompt' });
		prompt.createDiv({
			cls: 'smart-attachment-compress-prompt-name',
			text: file.name,
			title: file.path,
		});
		prompt.createDiv({
			cls: 'smart-attachment-compress-prompt-meta',
			text: describeImage(file, size),
		});
		prompt.createDiv({ text: 'Compress this image?' });

		const actions = prompt.createDiv({ cls: 'smart-attachment-compress-prompt-actions' });
		new ButtonComponent(actions)
			.setButtonText('Compress')
			.setCta()
			.onClick(() => {
				finish(true);
			});
		new ButtonComponent(actions).setButtonText('Cancel').onClick(() => {
			finish(false);
		});
	});

	notice = new Notice(fragment, PROMPT_DURATION_MS);
	openPrompts.add(notice);
	window.setTimeout(() => {
		if (notice) {
			openPrompts.delete(notice);
		}
	}, PROMPT_DURATION_MS);
}

class CompressResultModal extends Modal {
	private offer: CompressionOffer | null = null;
	private previewUrl: string | null = null;
	private replaceButton: ButtonComponent | null = null;
	private cancelButton: ButtonComponent | null = null;
	private previewButton: HTMLButtonElement | null = null;
	private lightbox: ImageLightbox | null = null;
	private replacing = false;
	private closed = false;

	constructor(
		app: App,
		private readonly file: TFile,
		private readonly knownSize: number,
		private readonly promptSession: number,
	) {
		super(app);
		openModals.add(this);
	}

	onOpen(): void {
		this.contentEl.addClass('smart-attachment-compress-result');
		this.modalEl.addClass('smart-attachment-compress-modal');
		this.renderPending();
		// Let the working state paint before canvas encoding blocks the main thread.
		const win = this.containerEl.ownerDocument.defaultView ?? window;
		win.requestAnimationFrame(() => {
			win.requestAnimationFrame(() => {
				if (!this.closed) {
					void this.runCompression();
				}
			});
		});
	}

	private renderPending(): void {
		const { contentEl, file } = this;
		this.resetContent();
		this.setTitle('Compressing');
		this.modalEl.setAttribute('aria-busy', 'true');

		const pending = contentEl.createDiv({ cls: 'smart-attachment-compress-pending' });
		pending.setAttribute('role', 'status');
		pending.setAttribute('aria-live', 'polite');
		pending.createDiv({
			cls: 'smart-attachment-compress-spinner',
			attr: { 'aria-hidden': 'true' },
		});
		pending.createDiv({
			cls: 'smart-attachment-compress-pending-name',
			text: file.name,
			title: file.path,
		});
		pending.createDiv({
			cls: 'smart-attachment-compress-pending-status',
			text: `Encoding WebP at ${webpQualityLabel()}`,
		});
		const meta = this.pendingMeta();
		if (meta) {
			pending.createDiv({
				cls: 'smart-attachment-compress-result-meta',
				text: meta,
			});
		}
		this.renderClose('Cancel');
	}

	private async runCompression(): Promise<void> {
		try {
			const current = this.app.vault.getAbstractFileByPath(this.file.path);
			if (!(current instanceof TFile)) {
				throw new Error('File no longer exists');
			}
			const original = await this.app.vault.readBinary(current);
			if (!this.canShowResult()) {
				return;
			}
			const compressed = await encodeCanvasWebp(original, mimeTypeFor(current));
			if (!this.canShowResult()) {
				return;
			}
			if (!(this.app.vault.getAbstractFileByPath(current.path) instanceof TFile)) {
				throw new Error('File no longer exists');
			}
			this.renderResult({
				file: current,
				originalSize: original.byteLength,
				compressed,
				note: compressionNote(current, original),
			});
		} catch (error) {
			if (this.canShowResult()) {
				this.renderFailure(error);
			}
		}
	}

	private renderResult(offer: CompressionOffer): void {
		this.offer = offer;
		const { contentEl } = this;
		this.resetContent();
		this.setTitle('Compressed WebP');
		this.modalEl.setAttribute('aria-busy', 'false');

		this.previewUrl = URL.createObjectURL(new Blob([offer.compressed], { type: WEBP_MIME }));
		const preview = contentEl.createEl('button', {
			cls: 'smart-attachment-compress-preview-button',
			attr: {
				type: 'button',
				'aria-label': 'Inspect the compressed WebP',
				title: 'Inspect the compressed WebP',
			},
		});
		this.previewButton = preview;
		const previewImage = preview.createEl('img', {
			cls: 'smart-attachment-compress-preview',
			attr: {
				src: this.previewUrl,
				alt: '',
				draggable: 'false',
			},
		});
		preview.addEventListener('click', () => {
			this.openPreview(previewImage);
		});
		this.renderComparison(contentEl, offer);
		if (offer.note) {
			contentEl.createDiv({
				cls: 'smart-attachment-compress-result-note',
				text: offer.note,
			});
		}

		const savings = describeSavings(offer.originalSize, offer.compressed.byteLength);

		const actions = contentEl.createDiv({
			cls: 'smart-attachment-compress-result-actions modal-button-container',
		});
		this.cancelButton = new ButtonComponent(actions).setButtonText('Cancel').onClick(() => {
			this.close();
		});
		this.replaceButton = new ButtonComponent(actions).setButtonText('Replace').onClick(() => {
			void this.accept();
		});
		if (!savings.larger) {
			this.replaceButton.setCta();
		}
	}

	private renderComparison(parent: HTMLElement, offer: CompressionOffer): void {
		const table = parent.createEl('table', { cls: 'smart-attachment-compress-compare' });
		appendCompareHeader(table);
		const body = table.createEl('tbody');
		const originalLabel = formatLabel(offer.file);
		const savings = savingsPercent(offer.originalSize, offer.compressed.byteLength);
		appendCompareRow(
			body,
			originalLabel ? `Original · ${originalLabel}` : 'Original',
			formatBytes(offer.originalSize),
			'—',
			'—',
			false,
		);
		appendCompareRow(
			body,
			'WebP',
			formatBytes(offer.compressed.byteLength),
			webpQualityLabel(),
			savings.text,
			savings.larger,
		);
	}

	private renderFailure(error: unknown): void {
		this.offer = null;
		this.resetContent();
		this.setTitle('Could not compress');
		this.modalEl.setAttribute('aria-busy', 'false');
		this.contentEl.createDiv({
			cls: 'smart-attachment-compress-pending-name',
			text: this.file.name,
			title: this.file.path,
		});
		this.contentEl.createDiv({
			cls: 'smart-attachment-compress-result-note',
			text: errorDetail(error),
		});
		this.renderClose('Close');
	}

	private renderClose(label: string): void {
		const actions = this.contentEl.createDiv({
			cls: 'smart-attachment-compress-result-actions modal-button-container',
		});
		this.cancelButton = new ButtonComponent(actions).setButtonText(label).onClick(() => {
			this.close();
		});
	}

	private resetContent(): void {
		this.previewButton = null;
		this.replaceButton = null;
		this.cancelButton = null;
		if (this.previewUrl) {
			URL.revokeObjectURL(this.previewUrl);
			this.previewUrl = null;
		}
		this.contentEl.empty();
	}

	private pendingMeta(): string {
		const parts: string[] = [];
		const format = formatLabel(this.file);
		if (format) {
			parts.push(format);
		}
		if (this.knownSize > 0) {
			parts.push(formatBytes(this.knownSize));
		}
		return parts.join(' · ');
	}

	private canShowResult(): boolean {
		return !this.closed && isCurrentSession(this.promptSession);
	}

	onClose(): void {
		super.onClose();
		this.closed = true;
		openModals.delete(this);
		this.lightbox?.close();
		this.lightbox = null;
		if (this.previewUrl) {
			URL.revokeObjectURL(this.previewUrl);
			this.previewUrl = null;
		}
		this.contentEl.empty();
	}

	private openPreview(sourceEl: HTMLElement): void {
		if (this.closed || this.replacing || !this.previewUrl || this.lightbox) {
			return;
		}
		const lightbox = new ImageLightbox(this.app, {
			src: this.previewUrl,
			alt: 'Compressed WebP preview',
			title: 'Compressed WebP',
			sourceEl,
		});
		this.lightbox = lightbox;
		lightbox.setCloseCallback(() => {
			if (this.lightbox === lightbox) {
				this.lightbox = null;
			}
			if (!this.closed) {
				this.previewButton?.focus();
			}
		});
		lightbox.open();
	}

	private async accept(): Promise<void> {
		const offer = this.offer;
		if (!offer || this.closed || this.replacing) {
			return;
		}
		this.replacing = true;
		this.setBusy(true);
		try {
			const destination = await replaceWithWebp(this.app, offer.file, offer.compressed);
			if (!this.closed) {
				this.close();
			}
			if (isCurrentSession(this.promptSession)) {
				new Notice(replacedMessage(offer, destination));
			}
		} catch (error) {
			this.replacing = false;
			if (!this.closed) {
				this.setBusy(false);
			}
			if (isCurrentSession(this.promptSession)) {
				notifyFailure('replace', offer.file.name, error);
			}
		}
	}

	private setBusy(busy: boolean): void {
		this.cancelButton?.setDisabled(busy);
		this.replaceButton?.setDisabled(busy);
		this.replaceButton?.setButtonText(busy ? 'Replacing…' : 'Replace');
		if (this.previewButton) {
			this.previewButton.disabled = busy;
		}
	}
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
async function replaceWithWebp(app: App, file: TFile, compressed: ArrayBuffer): Promise<string> {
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

function fileName(path: string): string {
	const slash = path.lastIndexOf('/');
	return slash === -1 ? path : path.slice(slash + 1);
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

function replacedMessage(offer: CompressionOffer, destination: string): string {
	const savings = describeSavings(offer.originalSize, offer.compressed.byteLength);
	const destinationName = fileName(destination);
	if (destinationName !== offer.file.name) {
		return `Replaced ${offer.file.name} with ${destinationName}. ${savings.text}.`;
	}
	return `Compressed ${offer.file.name}. ${savings.text}.`;
}

function notifyFailure(action: string, name: string, error: unknown): void {
	new Notice(`Could not ${action} ${name}. ${errorDetail(error)}`);
}

function errorDetail(error: unknown): string {
	const message = error instanceof Error ? error.message.trim() : '';
	if (!message) {
		return 'Something went wrong';
	}
	return message.length > 180 ? `${message.slice(0, 177)}...` : message;
}

function isCurrentSession(promptSession: number): boolean {
	return promptSession === session;
}

function describeImage(file: TFile, size: number): string {
	const parts: string[] = [];
	const parent = file.parent;
	if (parent && !parent.isRoot()) {
		parts.push(parent.path);
	}
	const format = formatLabel(file);
	if (format) {
		parts.push(format);
	}
	parts.push(formatBytes(size));
	return parts.join(' · ');
}

function formatLabel(file: TFile): string {
	return (
		imageFormatForExtension(file.extension)?.id.toUpperCase() ?? file.extension.toUpperCase()
	);
}

function webpQualityLabel(): string {
	return `${Math.round(WEBP_QUALITY * 100)}%`;
}

function appendCompareHeader(table: HTMLTableElement): void {
	const row = table.createEl('thead').createEl('tr');
	row.createEl('th', { attr: { scope: 'col' } });
	row.createEl('th', { text: 'Size', attr: { scope: 'col' } });
	row.createEl('th', { text: 'Quality', attr: { scope: 'col' } });
	row.createEl('th', { text: 'Saves', attr: { scope: 'col' } });
}

function appendCompareRow(
	body: HTMLElement,
	label: string,
	size: string,
	quality: string,
	savings: string,
	larger: boolean,
): void {
	const row = body.createEl('tr');
	row.createEl('th', { text: label, attr: { scope: 'row' } });
	row.createEl('td', { text: size });
	const qualityCell = row.createEl('td', { text: quality });
	const savingsCell = row.createEl('td', { text: savings });
	if (quality === '—') {
		qualityCell.addClass('is-empty');
	}
	if (savings === '—') {
		savingsCell.addClass('is-empty');
	} else if (larger) {
		savingsCell.addClass('is-larger');
	}
}

function savingsPercent(originalSize: number, compressedSize: number): Savings {
	if (originalSize <= 0) {
		return { text: '—', larger: compressedSize > originalSize };
	}
	const saved = originalSize - compressedSize;
	if (saved === 0) {
		return { text: '0%', larger: false };
	}
	const percent = formatPercent((Math.abs(saved) / originalSize) * 100);
	if (saved > 0) {
		return { text: percent, larger: false };
	}
	return { text: `−${percent}`, larger: true };
}

function describeSavings(originalSize: number, compressedSize: number): Savings {
	const saved = originalSize - compressedSize;
	if (saved === 0) {
		return { text: 'No size change', larger: false };
	}
	const amount = formatBytes(Math.abs(saved));
	if (originalSize <= 0) {
		return saved > 0
			? { text: `Saves ${amount}`, larger: false }
			: { text: `${amount} larger`, larger: true };
	}
	const percent = formatPercent((Math.abs(saved) / originalSize) * 100);
	if (saved > 0) {
		return { text: `Saves ${amount} (${percent})`, larger: false };
	}
	return { text: `${amount} larger (${percent})`, larger: true };
}

function formatPercent(value: number): string {
	if (value > 0 && value < 0.05) {
		return '<0.1%';
	}
	const digits = value >= 10 ? 0 : 1;
	return `${value.toFixed(digits).replace(/\.0$/, '')}%`;
}

function formatBytes(size: number): string {
	const bytes = Math.max(0, Math.round(size));
	if (bytes < 1024) {
		return `${bytes} B`;
	}
	const units = ['KB', 'MB', 'GB', 'TB'];
	let value = bytes / 1024;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit += 1;
	}
	const rounded = value >= 10 ? value.toFixed(0) : value.toFixed(1);
	return `${rounded.replace(/\.0$/, '')} ${units[unit] ?? 'TB'}`;
}
