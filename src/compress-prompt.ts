import { type App, ButtonComponent, MarkdownView, type TFile } from 'obsidian';
import { describeImage, formatBytes } from './compress-format';
import { type CompressInput, dismissCompressModals, openCompressModal } from './compress-modal';
import type { SmartAttachmentSettings } from './settings';

/** Long enough to read the file info, short enough that ignoring it does nothing. */
const PROMPT_DURATION_MS = 15_000;
/** A list takes longer to read than a single file, and ignoring it still does nothing. */
const BATCH_PROMPT_DURATION_MS = 30_000;
/** Gap between two offers that share an editor, so a second paste does not cover the first. */
const OFFER_STACK_GAP_PX = 8;

const openPrompts = new Set<OpenOffer>();
let session = 0;

export interface AttachmentPromptEntry {
	readonly name: string;
	readonly file: TFile | null;
	readonly size: number;
	readonly image: boolean;
}

export function dismissCompressPrompts(): void {
	session += 1;
	for (const offer of [...openPrompts]) {
		offer.hide();
	}
	openPrompts.clear();
	dismissCompressModals();
}

/** One offer for the whole paste or drop, listing images at least the size threshold. */
export function promptForAttachments(
	app: App,
	entries: readonly AttachmentPromptEntry[],
	settings: SmartAttachmentSettings,
): void {
	const compressible = entries.filter((entry) => canCompress(entry, settings.compressMinBytes));
	if (compressible.length === 0) {
		return;
	}
	if (compressible.length === 1) {
		const only = compressible[0];
		if (only?.file) {
			promptToCompressImage(app, only.file, only.size, settings);
		}
		return;
	}
	promptToCompressSelection(app, compressible, settings);
}

function canCompress(entry: AttachmentPromptEntry, minBytes: number): boolean {
	return entry.image && entry.file !== null && entry.size >= minBytes;
}

function promptToCompressImage(
	app: App,
	file: TFile,
	size: number,
	settings: SmartAttachmentSettings,
): void {
	const prompt = beginPrompt();
	const fragment = createFragment((root) => {
		const notice = root.createDiv({ cls: 'smart-attachment-compress-prompt' });
		notice.createDiv({
			cls: 'smart-attachment-compress-prompt-name',
			text: file.name,
			title: file.path,
		});
		notice.createDiv({
			cls: 'smart-attachment-compress-prompt-meta',
			text: describeImage(file, size),
		});
		notice.createDiv({ text: 'Compress this image?' });

		const actions = notice.createDiv({ cls: 'smart-attachment-compress-prompt-actions' });
		new ButtonComponent(actions)
			.setButtonText('Compress')
			.setCta()
			.onClick(() => {
				if (prompt.finish(true)) {
					openCompressModal(app, [{ file, size }], prompt.isCurrent, settings);
				}
			});
		new ButtonComponent(actions).setButtonText('Cancel').onClick(() => {
			prompt.finish(false);
		});
	});
	prompt.show(app, fragment, PROMPT_DURATION_MS);
}

function promptToCompressSelection(
	app: App,
	entries: readonly AttachmentPromptEntry[],
	settings: SmartAttachmentSettings,
): void {
	const prompt = beginPrompt();
	const minBytes = settings.compressMinBytes;
	const selected = new Set<TFile>();
	for (const entry of entries) {
		if (canCompress(entry, minBytes) && entry.file) {
			selected.add(entry.file);
		}
	}
	const compressibleCount = selected.size;
	let compressButton: ButtonComponent | null = null;

	const finish = (compress: boolean) => {
		if (!prompt.finish(compress)) {
			return;
		}
		const chosen = chosenFiles(entries, selected);
		if (chosen.length === 0) {
			return;
		}
		// One remaining checkbox still gets the large preview. The modal owns that branch.
		openCompressModal(app, chosen, prompt.isCurrent, settings);
	};

	const updateButton = () => {
		if (!compressButton) {
			return;
		}
		const count = selected.size;
		compressButton.setDisabled(count === 0);
		if (count === compressibleCount && count > 1) {
			compressButton.setButtonText('Compress all');
			return;
		}
		compressButton.setButtonText(count > 1 ? `Compress ${count}` : 'Compress');
	};

	const fragment = createFragment((root) => {
		const notice = root.createDiv({ cls: 'smart-attachment-compress-prompt' });
		// A click on the offer dismisses it. Keep checkbox clicks from dismissing the list.
		notice.addEventListener('click', (evt) => {
			evt.stopPropagation();
		});
		notice.createDiv({
			cls: 'smart-attachment-compress-prompt-name',
			text: selectionSummary(entries.length, minBytes),
		});

		const list = notice.createEl('ul', { cls: 'smart-attachment-compress-prompt-list' });
		for (const entry of entries) {
			const file = entry.file;
			if (!file) {
				continue;
			}
			const row = list.createEl('li', { cls: 'smart-attachment-compress-prompt-row' });
			const choice = row.createEl('label', {
				cls: 'smart-attachment-compress-prompt-choice',
			});
			const checkbox = choice.createEl('input', { attr: { type: 'checkbox' } });
			if (checkbox instanceof HTMLInputElement) {
				checkbox.checked = true;
				checkbox.addEventListener('change', () => {
					if (checkbox.checked) {
						selected.add(file);
					} else {
						selected.delete(file);
					}
					updateButton();
				});
			}
			const text = choice.createDiv();
			text.createDiv({
				cls: 'smart-attachment-compress-prompt-name',
				text: file.name,
				title: file.path,
			});
			text.createDiv({
				cls: 'smart-attachment-compress-prompt-meta',
				text: describeImage(file, entry.size),
			});
		}

		notice.createDiv({ text: 'Compress selected images?' });
		const actions = notice.createDiv({ cls: 'smart-attachment-compress-prompt-actions' });
		compressButton = new ButtonComponent(actions)
			.setButtonText(compressibleCount > 1 ? 'Compress all' : 'Compress')
			.setCta()
			.onClick(() => {
				finish(true);
			});
		new ButtonComponent(actions).setButtonText('Cancel').onClick(() => {
			finish(false);
		});
	});
	prompt.show(app, fragment, BATCH_PROMPT_DURATION_MS);
}

function chosenFiles(
	entries: readonly AttachmentPromptEntry[],
	selected: ReadonlySet<TFile>,
): CompressInput[] {
	return entries.flatMap((entry) => {
		if (!entry.file || !selected.has(entry.file)) {
			return [];
		}
		return [{ file: entry.file, size: entry.size }];
	});
}

function selectionSummary(count: number, minBytes: number): string {
	const noun = count === 1 ? 'file' : 'files';
	if (minBytes <= 0) {
		return `${count} ${noun}`;
	}
	return `${count} ${noun} of ${formatBytes(minBytes)} or larger`;
}

interface PromptHandle {
	finish(compress: boolean): boolean;
	show(app: App, fragment: DocumentFragment, durationMs: number): void;
	isCurrent(): boolean;
}

interface OpenOffer {
	readonly element: HTMLElement;
	readonly anchor: Element;
	hide(): void;
}

function beginPrompt(): PromptHandle {
	const promptSession = session;
	let offer: OpenOffer | null = null;
	let settled = false;
	return {
		isCurrent: () => isCurrentSession(promptSession),
		finish(compress) {
			if (settled || !isCurrentSession(promptSession)) {
				return false;
			}
			settled = true;
			offer?.hide();
			offer = null;
			return compress;
		},
		show(app, fragment, durationMs) {
			offer = showCenteredOffer(app, fragment, durationMs);
		},
	};
}

/**
 * Obsidian's Notice is pinned to the top-right and clipped by that container.
 * The offer is shown over the editor instead, near where the paste or drop landed.
 */
function showCenteredOffer(app: App, fragment: DocumentFragment, durationMs: number): OpenOffer {
	const anchor = promptAnchor(app);
	const doc = anchor.ownerDocument;
	const win = doc.defaultView ?? window;
	const element = doc.createElement('div');
	element.className = 'smart-attachment-compress-offer';
	element.append(fragment);

	let hidden = false;
	let timer = 0;
	const onResize = () => {
		layoutOpenPrompts();
	};
	const observer = new win.ResizeObserver(onResize);
	const offer: OpenOffer = {
		element,
		anchor,
		hide() {
			if (hidden) {
				return;
			}
			hidden = true;
			win.clearTimeout(timer);
			observer.disconnect();
			win.removeEventListener('resize', onResize);
			win.removeEventListener('pagehide', offer.hide);
			openPrompts.delete(offer);
			element.remove();
			layoutOpenPrompts();
		},
	};

	const arm = (delayMs: number) => {
		win.clearTimeout(timer);
		timer = win.setTimeout(offer.hide, delayMs);
	};
	// A drop often leaves the pointer where the card appears. Pausing while hovered
	// keeps the buttons reachable; leaving restarts the full read time.
	element.addEventListener('mouseenter', () => {
		win.clearTimeout(timer);
	});
	element.addEventListener('mouseleave', () => {
		if (!hidden) {
			arm(durationMs);
		}
	});
	element.addEventListener('click', () => {
		offer.hide();
	});

	if (anchor.isConnected) {
		observer.observe(anchor);
	}
	win.addEventListener('resize', onResize);
	win.addEventListener('pagehide', offer.hide);

	doc.body.append(element);
	openPrompts.add(offer);
	layoutOpenPrompts();
	arm(durationMs);
	return offer;
}

function layoutOpenPrompts(): void {
	const groups = new Map<Element, OpenOffer[]>();
	for (const offer of openPrompts) {
		const anchor = offer.anchor.isConnected ? offer.anchor : offer.element.ownerDocument.body;
		const group = groups.get(anchor);
		if (group) {
			group.push(offer);
		} else {
			groups.set(anchor, [offer]);
		}
	}
	for (const [anchor, offers] of groups) {
		const heights = offers.map((offer) => offer.element.offsetHeight);
		const total =
			heights.reduce((sum, height) => sum + height, 0) +
			OFFER_STACK_GAP_PX * Math.max(0, offers.length - 1);
		let top = -total / 2;
		for (let index = 0; index < offers.length; index++) {
			const offer = offers[index];
			const height = heights[index] ?? 0;
			if (!offer) {
				continue;
			}
			offer.element.style.setProperty(
				'--smart-attachment-prompt-shift',
				`${top + height / 2}px`,
			);
			placeOffer(offer.element, anchor);
			top += height + OFFER_STACK_GAP_PX;
		}
	}
}

function placeOffer(element: HTMLElement, anchor: Element): void {
	const win = element.ownerDocument.defaultView ?? window;
	const center = anchorCenter(anchor);
	let x = center?.x ?? win.innerWidth / 2;
	let y = center?.y ?? win.innerHeight / 2;
	// Keep a tall batch, or an offer on a split at the window edge, fully on screen.
	const margin = 12;
	x = clamp(
		x,
		margin + element.offsetWidth / 2,
		win.innerWidth - margin - element.offsetWidth / 2,
	);
	y = clamp(
		y,
		margin + element.offsetHeight / 2,
		win.innerHeight - margin - element.offsetHeight / 2,
	);
	element.style.left = `${x}px`;
	element.style.top = `${y}px`;
}

function anchorCenter(anchor: Element): { x: number; y: number } | null {
	const doc = anchor.ownerDocument;
	if (!anchor.isConnected || anchor === doc.body || anchor === doc.documentElement) {
		return null;
	}
	const rect = anchor.getBoundingClientRect();
	if (rect.width <= 0 || rect.height <= 0) {
		return null;
	}
	return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

function clamp(value: number, min: number, max: number): number {
	if (min > max) {
		return (min + max) / 2;
	}
	return Math.min(max, Math.max(min, value));
}

/** Visible editor the paste or drop landed in, or the workspace if that leaf is gone. */
function promptAnchor(app: App): Element {
	const focused = editorSurface(activeDocument.activeElement);
	if (focused) {
		return focused;
	}
	const view = app.workspace.getActiveViewOfType(MarkdownView);
	const fromView = editorSurface(view?.containerEl ?? null);
	if (fromView) {
		return fromView;
	}
	if (view?.containerEl.isConnected) {
		return view.containerEl;
	}
	return app.workspace.containerEl;
}

function editorSurface(node: Element | null): Element | null {
	if (!node) {
		return null;
	}
	const editor = node.closest('.cm-editor') ?? node.querySelector('.cm-editor');
	if (!editor?.isConnected) {
		return null;
	}
	return editor;
}

function isCurrentSession(promptSession: number): boolean {
	return promptSession === session;
}
