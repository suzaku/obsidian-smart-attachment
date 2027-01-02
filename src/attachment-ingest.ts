import {
	type App,
	type MarkdownFileInfo,
	normalizePath,
	Platform,
	type TAbstractFile,
	TFile,
	TFolder,
} from 'obsidian';
import { detectMediaFile } from './media-file';

/**
 * Quiet time before an incomplete batch settles.
 * A paste whose files all land settles immediately; this only covers the gap
 * between sequential attachment writes, or a file Obsidian never creates.
 */
const BATCH_QUIET_MS = 20_000;
/** Do not keep a batch open longer than this, even if creates keep arriving. */
const BATCH_MAX_MS = 3 * 60_000;

export type RecordedAttachmentKind = 'image' | 'video' | 'other';

/**
 * One entry from a paste or drop, paired with the vault file Obsidian wrote for it.
 * `created` stays null for directories, files that were already in the vault, and
 * entries that never arrived before the batch settled.
 */
export interface RecordedAttachment {
	/** Name from the clipboard or drag. Obsidian may store a different name. */
	readonly name: string;
	/** Bytes reported by the paste or drop. Zero when the source did not report a size. */
	readonly size: number;
	readonly mimeType: string;
	readonly extension: string;
	readonly kind: RecordedAttachmentKind;
	readonly directory: boolean;
	readonly created: TFile | null;
}

export interface AttachmentBatch {
	/** Note that received the paste or drop. Empty when no note was active. */
	readonly sourcePath: string;
	readonly attachments: readonly RecordedAttachment[];
}

interface IncomingFile {
	name: string;
	size: number;
	mimeType: string;
	extension: string;
	kind: RecordedAttachmentKind;
	directory: boolean;
	stem: string;
}

interface Slot {
	incoming: IncomingFile;
	created: TFile | null;
}

interface OpenBatch {
	sourcePath: string;
	parentPath: string;
	slots: Slot[];
	openedAt: number;
	timer: number;
}

/**
 * Groups a paste or drop into one batch, then fills it from `vault` `create` events.
 * A create with no open batch is ignored, so sync and other background writes never prompt.
 */
export class AttachmentIngest {
	private readonly batches: OpenBatch[] = [];
	private unloaded = false;

	constructor(
		private readonly app: App,
		private readonly onSettled: (batch: AttachmentBatch) => void,
	) {}

	observePaste(evt: ClipboardEvent, info: MarkdownFileInfo): void {
		if (this.unloaded || evt.defaultPrevented) {
			return;
		}
		const files = filesFromTransfer(evt.clipboardData);
		if (files.length > 0) {
			this.open(info, files);
			return;
		}
		const native = nativeClipboardImage(evt);
		if (native) {
			this.open(info, [native]);
		}
	}

	observeDrop(evt: DragEvent, info: MarkdownFileInfo): void {
		if (this.unloaded || evt.defaultPrevented) {
			return;
		}
		const files = filesFromTransfer(evt.dataTransfer);
		if (files.length === 0) {
			return;
		}
		this.open(info, files);
	}

	observeCreate(file: TAbstractFile): void {
		if (this.unloaded || this.batches.length === 0 || !(file instanceof TFile)) {
			return;
		}
		const parentPath = file.parent?.path;
		if (!parentPath) {
			return;
		}
		const slot = this.claim(parentPath, file);
		if (!slot) {
			return;
		}
		slot.created = file;
		const batch = this.batches.find((candidate) => candidate.slots.includes(slot));
		if (!batch) {
			return;
		}
		if (isComplete(batch)) {
			this.settle(batch);
			return;
		}
		this.arm(batch);
	}

	unload(): void {
		this.unloaded = true;
		for (const batch of this.batches) {
			window.clearTimeout(batch.timer);
		}
		this.batches.length = 0;
	}

	private open(info: MarkdownFileInfo, files: readonly IncomingFile[]): void {
		const source = info.file ?? this.app.workspace.getActiveFile();
		const sourcePath = source?.path ?? '';
		const parentPath = attachmentParentPath(this.app, source);
		let batch = this.batches.find(
			(candidate) =>
				candidate.sourcePath === sourcePath && candidate.parentPath === parentPath,
		);
		if (!batch) {
			batch = {
				sourcePath,
				parentPath,
				slots: [],
				openedAt: Date.now(),
				timer: 0,
			};
			this.batches.push(batch);
		}
		for (const file of files) {
			batch.slots.push({ incoming: file, created: null });
		}
		if (isComplete(batch)) {
			this.settle(batch);
			return;
		}
		this.arm(batch);
	}

	/**
	 * Name match first, then the oldest open slot with the same extension.
	 * Clipboard images are stored as "Pasted image …", so the original name often will not match.
	 * Parent alone is not enough: an unrelated create in that folder must not consume a slot.
	 */
	private claim(parentPath: string, file: TFile): Slot | null {
		const available: Slot[] = [];
		for (const batch of this.batches) {
			if (batch.parentPath !== parentPath) {
				continue;
			}
			for (const slot of batch.slots) {
				if (slot.incoming.directory || slot.created) {
					continue;
				}
				available.push(slot);
			}
		}
		const named = available.filter((slot) => namesMatch(slot.incoming, file));
		if (named.length > 0) {
			return named[0] ?? null;
		}
		const extension = file.extension.toLowerCase();
		return available.find((slot) => slot.incoming.extension === extension) ?? null;
	}

	private arm(batch: OpenBatch): void {
		window.clearTimeout(batch.timer);
		const delay = Math.min(BATCH_QUIET_MS, batch.openedAt + BATCH_MAX_MS - Date.now());
		if (delay <= 0) {
			this.settle(batch);
			return;
		}
		batch.timer = window.setTimeout(() => {
			this.settle(batch);
		}, delay);
	}

	private settle(batch: OpenBatch): void {
		const index = this.batches.indexOf(batch);
		if (index === -1) {
			return;
		}
		window.clearTimeout(batch.timer);
		this.batches.splice(index, 1);
		if (this.unloaded) {
			return;
		}
		this.onSettled({
			sourcePath: batch.sourcePath,
			attachments: batch.slots.map((slot) => ({
				name: slot.incoming.name,
				size: slot.incoming.size,
				mimeType: slot.incoming.mimeType,
				extension: slot.incoming.extension,
				kind: slot.incoming.kind,
				directory: slot.incoming.directory,
				created: slot.created,
			})),
		});
	}
}

function isComplete(batch: OpenBatch): boolean {
	return batch.slots.every((slot) => slot.incoming.directory || slot.created !== null);
}

function filesFromTransfer(data: DataTransfer | null): IncomingFile[] {
	if (!data) {
		return [];
	}
	const fromItems = filesFromItems(data.items);
	if (fromItems.length > 0) {
		return fromItems;
	}
	const files: IncomingFile[] = [];
	for (let index = 0; index < data.files.length; index++) {
		const file = data.files[index];
		if (file) {
			files.push(describeFile(file, false));
		}
	}
	return files;
}

function filesFromItems(items: DataTransferItemList): IncomingFile[] {
	const files: IncomingFile[] = [];
	for (let index = 0; index < items.length; index++) {
		const item = items[index];
		if (item?.kind !== 'file') {
			continue;
		}
		const file = item.getAsFile();
		if (!file) {
			continue;
		}
		files.push(describeFile(file, entryIsDirectory(item)));
	}
	return files;
}

function entryIsDirectory(item: DataTransferItem): boolean {
	try {
		return item.webkitGetAsEntry?.()?.isDirectory ?? false;
	} catch {
		return false;
	}
}

function describeFile(file: File, directory: boolean): IncomingFile {
	if (directory) {
		return {
			name: file.name || 'folder',
			size: file.size,
			mimeType: file.type,
			extension: '',
			kind: 'other',
			directory: true,
			stem: '',
		};
	}
	const media = detectMediaFile(file);
	const extension = extensionOf(file.name) || media?.format.extensions[0] || '';
	const name = file.name || 'file';
	return {
		name,
		size: file.size,
		mimeType: file.type,
		extension,
		kind: media?.kind ?? 'other',
		directory: false,
		stem: storedStem(name),
	};
}

/**
 * Desktop screenshot paste can miss `clipboardData.files` and still be imported
 * from the native clipboard as one "Pasted image".
 */
function nativeClipboardImage(evt: ClipboardEvent): IncomingFile | null {
	if (!Platform.isDesktopApp) {
		return null;
	}
	const data = evt.clipboardData;
	if (!data || data.getData('text/plain')) {
		return null;
	}
	const types = new Set(Array.from(data.types));
	const mime = types.has('image/png') ? 'image/png' : types.has('image/jpeg') ? 'image/jpeg' : '';
	if (!mime) {
		return null;
	}
	const extension = mime === 'image/png' ? 'png' : 'jpg';
	const name = `Pasted image.${extension}`;
	return {
		name,
		size: 0,
		mimeType: mime,
		extension,
		kind: 'image',
		directory: false,
		stem: 'Pasted image',
	};
}

function namesMatch(incoming: IncomingFile, file: TFile): boolean {
	if (!incoming.extension || incoming.extension !== file.extension.toLowerCase()) {
		return false;
	}
	return stemMatches(incoming.stem, file.basename.normalize('NFC'));
}

function stemMatches(expected: string, created: string): boolean {
	if (!expected || created === expected) {
		return created === expected;
	}
	if (!created.startsWith(`${expected} `)) {
		return false;
	}
	const suffix = created.slice(expected.length + 1);
	if (/^\d+$/.test(suffix)) {
		return true;
	}
	return expected === 'Pasted image' && /^\d{14} \d+$/.test(suffix);
}

function extensionOf(name: string): string {
	const base = name.split(/[\\/]/).pop() ?? '';
	const dot = base.lastIndexOf('.');
	if (dot <= 0 || dot === base.length - 1) {
		return '';
	}
	return base.slice(dot + 1).toLowerCase();
}

/** Mirrors the basename sanitizing Obsidian applies before `saveAttachment`. */
function storedStem(name: string): string {
	const base = name.split(/[\\/]/).pop() ?? name;
	const dot = base.lastIndexOf('.');
	const stem = (dot > 0 ? base.slice(0, dot) : base).normalize('NFC');
	return stem
		.replace(/[:#|^\\\r\n]/g, ' ')
		.replace(/%%|\[\[|\]\]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 250);
}

/**
 * Folder a pasted or dropped file is written to.
 * `getNewFileParent` is the new-note location, not the attachment location.
 * Core reads `attachmentFolderPath` for that. It is not on the public Vault type.
 */
function attachmentParentPath(app: App, source: TFile | null): string {
	const setting = attachmentFolderSetting(app);
	const parent = source?.parent ?? null;
	if (setting === '.' || setting === './') {
		return parent?.path ?? '/';
	}
	if (setting.startsWith('./')) {
		const prefix = parent && !parent.isRoot() ? `${parent.path}/` : '';
		return existingFolderPath(app, normalizePath(`${prefix}${setting.slice(2)}`));
	}
	return existingFolderPath(app, normalizePath(setting));
}

function attachmentFolderSetting(app: App): string {
	try {
		const value = (app.vault as unknown as { getConfig(key: string): unknown }).getConfig(
			'attachmentFolderPath',
		);
		if (typeof value === 'string' && value.length > 0) {
			return value;
		}
	} catch {
		// Use the default attachment location below.
	}
	return '/';
}

function existingFolderPath(app: App, path: string): string {
	const direct = app.vault.getAbstractFileByPath(path);
	if (direct instanceof TFolder) {
		return direct.path;
	}
	const lower = path.toLowerCase();
	const match = app.vault
		.getAllFolders(true)
		.find(
			(folder) => folder.path.length === lower.length && folder.path.toLowerCase() === lower,
		);
	return match?.path ?? path;
}
