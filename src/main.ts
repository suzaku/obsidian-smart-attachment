import { Notice, Plugin, TAbstractFile, TFile } from 'obsidian';
import { dismissCompressPrompts, promptToCompressImage } from './compress-prompt';
import { detectMediaFile, imageFormatForExtension, type MediaFile } from './media-file';

function filesFromTransfer(transfer: DataTransfer | null): File[] {
	if (!transfer) {
		return [];
	}
	if (transfer.files.length > 0) {
		return Array.from(transfer.files);
	}

	const files: File[] = [];
	for (const item of Array.from(transfer.items)) {
		if (item.kind !== 'file') {
			continue;
		}
		const file = item.getAsFile();
		if (file) {
			files.push(file);
		}
	}
	return files;
}

function detectMediaFiles(transfer: DataTransfer | null): MediaFile[] {
	const media: MediaFile[] = [];
	for (const file of filesFromTransfer(transfer)) {
		const detected = detectMediaFile(file);
		if (detected) {
			media.push(detected);
		}
	}
	return media;
}

function noticeDetectedMedia(action: 'Pasted' | 'Dropped', transfer: DataTransfer | null): void {
	const media = detectMediaFiles(transfer);
	if (media.length === 0) {
		return;
	}
	const summary = media.map((item) => `${item.kind} - (${item.format.id})`).join(', ');
	new Notice(`${action} ${summary}`);
}

export default class SmartAttachmentPlugin extends Plugin {
	private unloaded = false;

	async onload() {
		this.registerEvent(
			this.app.workspace.on('editor-paste', (evt) => {
				noticeDetectedMedia('Pasted', evt.clipboardData);
			}),
		);

		this.registerEvent(
			this.app.workspace.on('editor-drop', (evt) => {
				noticeDetectedMedia('Dropped', evt.dataTransfer);
			}),
		);

		// `create` also fires for every existing file while the layout is initializing.
		this.app.workspace.onLayoutReady(() => {
			if (this.unloaded) {
				return;
			}
			this.registerEvent(
				this.app.vault.on('create', (file) => {
					void this.onFileCreated(file);
				}),
			);
		});
	}

	onunload() {
		this.unloaded = true;
		dismissCompressPrompts();
	}

	private async onFileCreated(created: TAbstractFile): Promise<void> {
		if (!(created instanceof TFile) || !imageFormatForExtension(created.extension)) {
			return;
		}
		const path = created.path;
		const size = await this.fileSize(created);
		if (this.unloaded) {
			return;
		}
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile) || !imageFormatForExtension(file.extension)) {
			return;
		}
		promptToCompressImage(this.app, file, size);
	}

	private async fileSize(file: TFile): Promise<number> {
		const read = async (): Promise<number> => {
			try {
				const stat = await this.app.vault.adapter.stat(file.path);
				if (stat?.type === 'file') {
					return stat.size;
				}
			} catch {
				// Fall back to the size reported on the file.
			}
			return file.stat.size;
		};

		const size = file.stat.size > 0 ? file.stat.size : await read();
		if (size > 0) {
			return size;
		}
		// Paste can emit `create` before the bytes are visible.
		await delay(50);
		return read();
	}
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => {
		window.setTimeout(resolve, ms);
	});
}
