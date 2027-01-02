import { type App, ButtonComponent, Notice, type TFile } from 'obsidian';
import { describeImage, formatBytes } from './compress-format';
import { type CompressInput, dismissCompressModals, openCompressModal } from './compress-modal';
import type { SmartAttachmentSettings } from './settings';

/** Long enough to read the file info, short enough that ignoring it does nothing. */
const PROMPT_DURATION_MS = 15_000;
/** A list takes longer to read than a single file, and ignoring it still does nothing. */
const BATCH_PROMPT_DURATION_MS = 30_000;

const openPrompts = new Set<Notice>();
let session = 0;

export interface AttachmentPromptEntry {
	readonly name: string;
	readonly file: TFile | null;
	readonly size: number;
	readonly image: boolean;
}

export function dismissCompressPrompts(): void {
	session += 1;
	for (const notice of openPrompts) {
		notice.hide();
	}
	openPrompts.clear();
	dismissCompressModals();
}

/** One notice for the whole paste or drop, listing images at least the size threshold. */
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
	prompt.show(fragment, PROMPT_DURATION_MS);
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
		// A notice hides itself on click. Keep checkbox clicks from dismissing the list.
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
	prompt.show(fragment, BATCH_PROMPT_DURATION_MS);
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
	show(fragment: DocumentFragment, durationMs: number): void;
	isCurrent(): boolean;
}

function beginPrompt(): PromptHandle {
	const promptSession = session;
	let notice: Notice | null = null;
	let settled = false;
	return {
		isCurrent: () => isCurrentSession(promptSession),
		finish(compress) {
			if (settled || !isCurrentSession(promptSession)) {
				return false;
			}
			settled = true;
			if (notice) {
				openPrompts.delete(notice);
				notice.hide();
			}
			return compress;
		},
		show(fragment, durationMs) {
			const shown = new Notice(fragment, durationMs);
			notice = shown;
			openPrompts.add(shown);
			window.setTimeout(() => {
				openPrompts.delete(shown);
			}, durationMs);
		},
	};
}

function isCurrentSession(promptSession: number): boolean {
	return promptSession === session;
}
