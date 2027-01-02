import { type App, ButtonComponent, DropdownComponent, Modal, Notice, type TFile } from 'obsidian';
import {
	describeSavings,
	errorDetail,
	formatBytes,
	formatLabel,
	savingsPercent,
} from './compress-format';
import {
	COMPRESS_FORMATS,
	type CompressFormat,
	compressFormatById,
	DEFAULT_COMPRESS_FORMAT,
	type EncodedImage,
	encodedPreviewUrl,
	encodeVaultImage,
	qualityLabel,
	replaceWithEncoded,
} from './encode';
import { ImageLightbox } from './image-lightbox';

export interface CompressInput {
	readonly file: TFile;
	readonly size: number;
}

interface CompressOffer {
	file: TFile;
	originalSize: number;
	compressed: ArrayBuffer | null;
	note: string | null;
	error: string | null;
	previewUrl: string | null;
	selected: boolean;
	format: CompressFormat;
}

/** One finished compression round. Preview URLs stay valid until the dialog closes. */
interface CachedRound {
	readonly format: CompressFormat;
	offers: CompressOffer[];
	single: EncodedImage | null;
	failureFile: TFile | null;
	failure: unknown;
	previewUrl: string | null;
}

const openModals = new Set<Modal>();
let formatControlSeq = 0;

/** One dialog for every selection. A single file uses the large preview; more than one uses the list. */
export function openCompressModal(
	app: App,
	files: readonly CompressInput[],
	isCurrent: () => boolean,
): void {
	if (files.length === 0) {
		return;
	}
	new CompressModal(app, files, isCurrent).open();
}

export function dismissCompressModals(): void {
	for (const modal of [...openModals]) {
		modal.close();
	}
	openModals.clear();
}

class CompressModal extends Modal {
	private readonly single: boolean;
	private format: CompressFormat = DEFAULT_COMPRESS_FORMAT;
	private singleOffer: EncodedImage | null = null;
	private offers: CompressOffer[] = [];
	private previewUrl: string | null = null;
	private progressName: HTMLElement | null = null;
	private progressStatus: HTMLElement | null = null;
	private summaryEl: HTMLElement | null = null;
	private replaceButton: ButtonComponent | null = null;
	private cancelButton: ButtonComponent | null = null;
	private formatDropdown: DropdownComponent | null = null;
	private previewButton: HTMLButtonElement | null = null;
	private lightbox: ImageLightbox | null = null;
	private replacing = false;
	private compressing = false;
	private generation = 0;
	private focusFormatOnRender = false;
	private closed = false;
	/**
	 * Encoded bytes for formats already tried in this dialog.
	 * Switching back must not encode again. Revoked only when the user decides.
	 */
	private readonly rounds = new Map<string, CachedRound>();

	constructor(
		app: App,
		private readonly files: readonly CompressInput[],
		private readonly isCurrent: () => boolean,
	) {
		super(app);
		this.single = files.length === 1;
		openModals.add(this);
	}

	onOpen(): void {
		this.contentEl.addClass('smart-attachment-compress-result');
		this.modalEl.addClass('smart-attachment-compress-modal');
		this.beginCompression();
	}

	onClose(): void {
		super.onClose();
		this.closed = true;
		this.generation += 1;
		openModals.delete(this);
		this.lightbox?.close();
		this.lightbox = null;
		this.revokeCache();
		this.contentEl.empty();
	}

	private beginCompression(): void {
		const generation = ++this.generation;
		this.compressing = true;
		this.renderPending();
		// Let the working state paint before canvas encoding blocks the main thread.
		const win = this.containerEl.ownerDocument.defaultView ?? window;
		win.requestAnimationFrame(() => {
			win.requestAnimationFrame(() => {
				if (this.isCurrentRun(generation)) {
					void this.run(generation);
				}
			});
		});
	}

	private async run(generation: number): Promise<void> {
		if (this.single) {
			await this.runSingle(generation);
			return;
		}
		await this.runBatch(generation);
	}

	private async runSingle(generation: number): Promise<void> {
		const item = this.files[0];
		if (!item) {
			return;
		}
		const format = this.format;
		try {
			const encoded = await encodeVaultImage(this.app, item.file, format);
			if (!this.isCurrentRun(generation)) {
				return;
			}
			this.compressing = false;
			this.rememberRound({
				format,
				offers: [],
				single: encoded,
				failureFile: null,
				failure: null,
				previewUrl: encodedPreviewUrl(encoded.compressed, format),
			});
			this.renderSingle(encoded);
		} catch (error) {
			if (!this.isCurrentRun(generation)) {
				return;
			}
			this.compressing = false;
			this.rememberRound({
				format,
				offers: [],
				single: null,
				failureFile: item.file,
				failure: error,
				previewUrl: null,
			});
			this.renderFailure(item.file, error);
		}
	}

	private async runBatch(generation: number): Promise<void> {
		const format = this.format;
		const offers: CompressOffer[] = [];
		for (let index = 0; index < this.files.length; index++) {
			if (!this.isCurrentRun(generation)) {
				this.revokeOffers(offers);
				return;
			}
			const item = this.files[index];
			if (!item) {
				continue;
			}
			this.setProgress(index + 1, item.file.name);
			await this.paint();
			if (!this.isCurrentRun(generation)) {
				this.revokeOffers(offers);
				return;
			}
			offers.push(await this.encodeOffer(item, format));
		}
		if (!this.isCurrentRun(generation)) {
			this.revokeOffers(offers);
			return;
		}
		this.compressing = false;
		this.rememberRound({
			format,
			offers,
			single: null,
			failureFile: null,
			failure: null,
			previewUrl: null,
		});
		this.offers = offers;
		this.renderBatch();
	}

	private async encodeOffer(item: CompressInput, format: CompressFormat): Promise<CompressOffer> {
		try {
			const encoded = await encodeVaultImage(this.app, item.file, format);
			return {
				file: encoded.file,
				originalSize: encoded.originalSize,
				compressed: encoded.compressed,
				note: encoded.note,
				error: null,
				previewUrl: encodedPreviewUrl(encoded.compressed, format),
				selected: encoded.compressed.byteLength <= encoded.originalSize,
				format,
			};
		} catch (error) {
			return {
				file: item.file,
				originalSize: item.size,
				compressed: null,
				note: null,
				error: errorDetail(error),
				previewUrl: null,
				selected: false,
				format,
			};
		}
	}

	private renderPending(): void {
		this.resetContent();
		this.setTitle('Compressing');
		this.modalEl.setAttribute('aria-busy', 'true');
		this.renderFormatControl();
		const pending = this.contentEl.createDiv({ cls: 'smart-attachment-compress-pending' });
		pending.setAttribute('role', 'status');
		pending.setAttribute('aria-live', 'polite');
		pending.createDiv({
			cls: 'smart-attachment-compress-spinner',
			attr: { 'aria-hidden': 'true' },
		});
		if (this.single) {
			const file = this.files[0]?.file;
			if (file) {
				pending.createDiv({
					cls: 'smart-attachment-compress-pending-name',
					text: file.name,
					title: file.path,
				});
			}
			pending.createDiv({
				cls: 'smart-attachment-compress-pending-status',
				text: this.encodingStatus(),
			});
			const meta = this.pendingMeta();
			if (meta) {
				pending.createDiv({
					cls: 'smart-attachment-compress-result-meta',
					text: meta,
				});
			}
		} else {
			this.progressName = pending.createDiv({
				cls: 'smart-attachment-compress-pending-name',
			});
			this.progressStatus = pending.createDiv({
				cls: 'smart-attachment-compress-pending-status',
				text: this.encodingStatus(),
			});
		}
		this.renderClose('Cancel', true);
	}

	private pendingMeta(): string {
		const file = this.files[0]?.file;
		const knownSize = this.files[0]?.size ?? 0;
		if (!file) {
			return '';
		}
		const parts: string[] = [];
		const format = formatLabel(file);
		if (format) {
			parts.push(format);
		}
		if (knownSize > 0) {
			parts.push(formatBytes(knownSize));
		}
		return parts.join(' · ');
	}

	private encodingStatus(index?: number): string {
		const status = `Encoding ${this.format.label} at ${qualityLabel(this.format)}`;
		if (index === undefined) {
			return status;
		}
		return `${status} · ${index} of ${this.files.length}`;
	}

	private setProgress(index: number, name: string): void {
		if (this.progressName) {
			this.progressName.textContent = name;
			this.progressName.title = name;
		}
		if (this.progressStatus) {
			this.progressStatus.textContent = this.encodingStatus(index);
		}
	}

	private renderSingle(offer: EncodedImage): void {
		this.singleOffer = offer;
		const { contentEl } = this;
		this.resetContent();
		this.setTitle(`Compressed ${offer.format.label}`);
		this.modalEl.setAttribute('aria-busy', 'false');
		this.renderFormatControl();

		this.previewUrl = this.retainedPreviewUrl(offer);
		const preview = contentEl.createEl('button', {
			cls: 'smart-attachment-compress-preview-button',
			attr: {
				type: 'button',
				'aria-label': `Inspect the compressed ${offer.format.label}`,
				title: `Inspect the compressed ${offer.format.label}`,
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
			this.openPreview(previewImage, {
				src: this.previewUrl ?? '',
				alt: `Compressed ${offer.format.label} preview`,
				title: `Compressed ${offer.format.label}`,
				restoreFocus: true,
			});
		});
		appendCompressionComparison(
			contentEl,
			offer.file,
			offer.originalSize,
			offer.compressed.byteLength,
			offer.format,
		);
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

	private renderFailure(file: TFile, error: unknown): void {
		this.singleOffer = null;
		this.resetContent();
		this.setTitle('Could not compress');
		this.modalEl.setAttribute('aria-busy', 'false');
		this.renderFormatControl();
		this.contentEl.createDiv({
			cls: 'smart-attachment-compress-pending-name',
			text: file.name,
			title: file.path,
		});
		this.contentEl.createDiv({
			cls: 'smart-attachment-compress-result-note',
			text: errorDetail(error),
		});
		this.renderClose('Close');
	}

	private renderBatch(): void {
		this.resetContent();
		this.setTitle(`Compressed ${this.format.label}`);
		this.modalEl.setAttribute('aria-busy', 'false');
		this.renderFormatControl();
		const list = this.contentEl.createEl('ul', { cls: 'smart-attachment-compress-batch-list' });
		for (const offer of this.offers) {
			this.renderOffer(list, offer);
		}
		this.summaryEl = this.contentEl.createDiv({
			cls: 'smart-attachment-compress-result-meta smart-attachment-compress-batch-summary',
		});
		this.updateSummary();

		const actions = this.contentEl.createDiv({
			cls: 'smart-attachment-compress-result-actions modal-button-container',
		});
		this.cancelButton = new ButtonComponent(actions).setButtonText('Cancel').onClick(() => {
			this.close();
		});
		this.replaceButton = new ButtonComponent(actions).setButtonText('Replace').onClick(() => {
			void this.accept();
		});
		this.updateActions();
	}

	private renderOffer(list: HTMLElement, offer: CompressOffer): void {
		const failed = offer.error !== null || !offer.compressed || !offer.previewUrl;
		const row = list.createEl('li', {
			cls: failed
				? 'smart-attachment-compress-batch-row is-failed'
				: 'smart-attachment-compress-batch-row',
		});
		if (failed || !offer.previewUrl || !offer.compressed) {
			row.createDiv({
				cls: 'smart-attachment-compress-pending-name',
				text: offer.file.name,
				title: offer.file.path,
			});
			row.createDiv({
				cls: 'smart-attachment-compress-result-note',
				text: offer.error ?? 'Could not compress this image',
			});
			return;
		}

		const checkbox = row.createEl('input', { attr: { type: 'checkbox' } });
		if (checkbox instanceof HTMLInputElement) {
			checkbox.checked = offer.selected;
			checkbox.addEventListener('change', () => {
				offer.selected = checkbox.checked;
				this.updateSummary();
				this.updateActions();
			});
		}
		const body = row.createDiv({ cls: 'smart-attachment-compress-batch-body' });
		const previewUrl = offer.previewUrl;
		const head = body.createDiv({ cls: 'smart-attachment-compress-batch-head' });
		const preview = head.createEl('button', {
			cls: 'smart-attachment-compress-batch-thumb',
			attr: { type: 'button', 'aria-label': `Inspect ${offer.file.name}` },
		});
		const image = preview.createEl('img', {
			attr: { src: previewUrl, alt: '', draggable: 'false' },
		});
		preview.addEventListener('click', () => {
			this.openPreview(image, {
				src: previewUrl,
				alt: `Compressed ${offer.file.name}`,
				title: offer.file.name,
			});
		});
		head.createDiv({
			cls: 'smart-attachment-compress-pending-name',
			text: offer.file.name,
			title: offer.file.path,
		});
		appendCompressionComparison(
			body,
			offer.file,
			offer.originalSize,
			offer.compressed.byteLength,
			offer.format,
		);
		if (offer.note) {
			body.createDiv({
				cls: 'smart-attachment-compress-result-note smart-attachment-compress-batch-note',
				text: offer.note,
			});
		}
	}

	private updateSummary(): void {
		if (!this.summaryEl) {
			return;
		}
		const chosen = this.offers.filter((offer) => offer.selected && offer.compressed);
		if (chosen.length === 0) {
			this.summaryEl.textContent = 'Nothing selected';
			return;
		}
		const saved = chosen.reduce(
			(sum, offer) => sum + offer.originalSize - (offer.compressed?.byteLength ?? 0),
			0,
		);
		const noun = chosen.length === 1 ? 'image' : 'images';
		const change =
			saved > 0
				? `Saves ${formatBytes(saved)}`
				: saved < 0
					? `${formatBytes(-saved)} larger`
					: 'No size change';
		this.summaryEl.textContent = `${chosen.length} ${noun} · ${change}`;
	}

	private updateActions(): void {
		const count = this.offers.filter((offer) => offer.selected && offer.compressed).length;
		const replaceable = this.offers.filter((offer) => offer.compressed && !offer.error).length;
		const label =
			count > 1 && count === replaceable
				? 'Replace all'
				: count > 1
					? `Replace ${count}`
					: 'Replace';
		const locked = this.controlsLocked();
		this.replaceButton?.setButtonText(this.replacing ? 'Replacing…' : label);
		this.replaceButton?.setDisabled(locked || count === 0);
		this.cancelButton?.setDisabled(locked);
		this.formatDropdown?.setDisabled(locked);
		if (!locked && this.offers.some((offer) => offer.selected && offerSaves(offer))) {
			this.replaceButton?.setCta();
			return;
		}
		this.replaceButton?.removeCta();
	}

	private async accept(): Promise<void> {
		if (this.controlsLocked()) {
			return;
		}
		if (this.single) {
			await this.acceptSingle();
			return;
		}
		await this.acceptBatch();
	}

	private async acceptSingle(): Promise<void> {
		const offer = this.singleOffer;
		if (!offer || this.closed || this.replacing) {
			return;
		}
		this.replacing = true;
		this.setBusy(true);
		try {
			const destination = await replaceWithEncoded(
				this.app,
				offer.file,
				offer.compressed,
				offer.format,
			);
			if (!this.closed) {
				this.close();
			}
			if (this.isCurrent()) {
				new Notice(replacedMessage(offer, destination));
			}
		} catch (error) {
			this.replacing = false;
			if (!this.closed) {
				this.setBusy(false);
			}
			if (this.isCurrent()) {
				notifyFailure(offer.file.name, error);
			}
		}
	}

	private async acceptBatch(): Promise<void> {
		const chosen = this.offers.filter((offer) => offer.selected && offer.compressed);
		if (chosen.length === 0 || this.replacing || this.closed) {
			return;
		}
		this.replacing = true;
		this.contentEl.addClass('is-busy');
		this.updateActions();
		let saved = 0;
		let replaced = 0;
		const failed: string[] = [];
		for (const offer of chosen) {
			if (!offer.compressed || !this.canShow()) {
				break;
			}
			try {
				await replaceWithEncoded(this.app, offer.file, offer.compressed, offer.format);
				replaced += 1;
				saved += offer.originalSize - offer.compressed.byteLength;
			} catch {
				failed.push(offer.file.name);
			}
		}
		if (!this.closed) {
			this.close();
		}
		if (!this.isCurrent()) {
			return;
		}
		if (replaced === 0 && failed.length === 0) {
			return;
		}
		new Notice(batchReplacedMessage(replaced, saved, failed));
	}

	private setBusy(busy: boolean): void {
		this.cancelButton?.setDisabled(busy);
		this.replaceButton?.setDisabled(busy);
		this.replaceButton?.setButtonText(busy ? 'Replacing…' : 'Replace');
		this.formatDropdown?.setDisabled(busy || this.compressing);
		if (this.previewButton) {
			this.previewButton.disabled = busy;
		}
	}

	/** One format for the whole selection. A format already encoded is shown from cache. */
	private renderFormatControl(): void {
		const row = this.contentEl.createDiv({ cls: 'smart-attachment-compress-format' });
		const id = `smart-attachment-compress-format-${++formatControlSeq}`;
		row.createEl('label', {
			cls: 'smart-attachment-compress-format-label',
			text: 'Format',
			attr: { for: id },
		});
		const dropdown = new DropdownComponent(row);
		this.formatDropdown = dropdown;
		for (const format of COMPRESS_FORMATS) {
			dropdown.addOption(format.id, format.label);
		}
		dropdown.setValue(this.format.id);
		dropdown.selectEl.id = id;
		dropdown.setDisabled(this.controlsLocked());
		dropdown.onChange((value) => {
			this.changeFormat(value);
		});
		if (!this.controlsLocked() && this.focusFormatOnRender) {
			this.focusFormatOnRender = false;
			dropdown.selectEl.focus();
		}
	}

	private changeFormat(value: string): void {
		if (this.controlsLocked() || this.closed) {
			return;
		}
		const format = compressFormatById(value);
		if (!format || format.id === this.format.id) {
			return;
		}
		const doc = this.containerEl.ownerDocument;
		this.focusFormatOnRender = this.formatDropdown?.selectEl === doc.activeElement;
		this.format = format;
		const cached = this.rounds.get(format.id);
		if (cached) {
			this.showCached(cached);
			return;
		}
		this.beginCompression();
	}

	private showCached(round: CachedRound): void {
		this.compressing = false;
		if (round.single) {
			this.renderSingle(round.single);
			return;
		}
		if (round.failureFile) {
			this.renderFailure(round.failureFile, round.failure);
			return;
		}
		this.offers = round.offers;
		this.renderBatch();
	}

	private rememberRound(round: CachedRound): void {
		this.rounds.set(round.format.id, round);
	}

	private retainedPreviewUrl(offer: EncodedImage): string {
		const round = this.rounds.get(offer.format.id);
		if (round?.previewUrl) {
			return round.previewUrl;
		}
		const url = encodedPreviewUrl(offer.compressed, offer.format);
		if (round) {
			round.previewUrl = url;
		}
		return url;
	}

	private openPreview(
		sourceEl: HTMLElement,
		options: { src: string; alt: string; title: string; restoreFocus?: boolean },
	): void {
		if (this.closed || this.controlsLocked() || !options.src || this.lightbox) {
			return;
		}
		const lightbox = new ImageLightbox(this.app, {
			src: options.src,
			alt: options.alt,
			title: options.title,
			sourceEl,
		});
		this.lightbox = lightbox;
		lightbox.setCloseCallback(() => {
			if (this.lightbox === lightbox) {
				this.lightbox = null;
			}
			if (options.restoreFocus && !this.closed) {
				this.previewButton?.focus();
			}
		});
		lightbox.open();
	}

	private renderClose(label: string, disabled = false): void {
		const actions = this.contentEl.createDiv({
			cls: 'smart-attachment-compress-result-actions modal-button-container',
		});
		this.cancelButton = new ButtonComponent(actions).setButtonText(label).onClick(() => {
			this.close();
		});
		this.cancelButton.setDisabled(disabled);
	}

	private resetContent(): void {
		this.previewButton = null;
		this.replaceButton = null;
		this.cancelButton = null;
		this.formatDropdown = null;
		this.summaryEl = null;
		this.progressName = null;
		this.progressStatus = null;
		// The displayed URL is owned by the format cache. Drop the reference only.
		this.previewUrl = null;
		this.contentEl.empty();
		this.contentEl.removeClass('is-busy');
	}

	private revokeCache(): void {
		for (const round of this.rounds.values()) {
			if (round.previewUrl) {
				URL.revokeObjectURL(round.previewUrl);
				round.previewUrl = null;
			}
			this.revokeOffers(round.offers);
		}
		this.rounds.clear();
		this.previewUrl = null;
	}

	private revokeOffers(offers: readonly CompressOffer[]): void {
		for (const offer of offers) {
			if (offer.previewUrl) {
				URL.revokeObjectURL(offer.previewUrl);
				offer.previewUrl = null;
			}
		}
	}

	private controlsLocked(): boolean {
		return this.compressing || this.replacing;
	}

	private isCurrentRun(generation: number): boolean {
		return generation === this.generation && this.canShow();
	}

	private canShow(): boolean {
		return !this.closed && this.isCurrent();
	}

	private paint(): Promise<void> {
		const win = this.containerEl.ownerDocument.defaultView ?? window;
		return new Promise((resolve) => {
			win.requestAnimationFrame(() => {
				win.requestAnimationFrame(() => {
					resolve();
				});
			});
		});
	}
}

function offerSaves(offer: CompressOffer): boolean {
	return offer.compressed !== null && offer.compressed.byteLength < offer.originalSize;
}

function replacedMessage(offer: EncodedImage, destination: string): string {
	const savings = describeSavings(offer.originalSize, offer.compressed.byteLength);
	const destinationName = fileName(destination);
	if (destinationName !== offer.file.name) {
		return `Replaced ${offer.file.name} with ${destinationName}. ${savings.text}.`;
	}
	return `Compressed ${offer.file.name}. ${savings.text}.`;
}

function batchReplacedMessage(count: number, saved: number, failed: readonly string[]): string {
	if (count === 0) {
		return failed.length === 1
			? `Could not replace ${failed[0]}.`
			: `Could not replace ${failed.length} images.`;
	}
	const noun = count === 1 ? 'image' : 'images';
	let text = `Compressed ${count} ${noun}.`;
	if (saved > 0) {
		text += ` Saves ${formatBytes(saved)}.`;
	} else if (saved < 0) {
		text += ` ${formatBytes(-saved)} larger.`;
	}
	if (failed.length === 1) {
		text += ` Could not replace ${failed[0]}.`;
	} else if (failed.length > 1) {
		text += ` Could not replace ${failed.length} images.`;
	}
	return text;
}

function notifyFailure(name: string, error: unknown): void {
	new Notice(`Could not replace ${name}. ${errorDetail(error)}`);
}

function fileName(path: string): string {
	const slash = path.lastIndexOf('/');
	return slash === -1 ? path : path.slice(slash + 1);
}

function appendCompressionComparison(
	parent: HTMLElement,
	file: TFile,
	originalSize: number,
	compressedSize: number,
	format: CompressFormat,
): void {
	const table = parent.createEl('table', {
		cls: 'smart-attachment-compress-compare',
	});
	appendCompareHeader(table);
	const body = table.createEl('tbody');
	const originalLabel = formatLabel(file);
	const savings = savingsPercent(originalSize, compressedSize);
	appendCompareRow(
		body,
		originalLabel ? `Original · ${originalLabel}` : 'Original',
		formatBytes(originalSize),
		'—',
		'—',
		false,
	);
	appendCompareRow(
		body,
		format.label,
		formatBytes(compressedSize),
		qualityLabel(format),
		savings.text,
		savings.larger,
	);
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
