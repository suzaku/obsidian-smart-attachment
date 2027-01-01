import { Plugin, type TAbstractFile, TFile } from 'obsidian';
import { dismissCompressPrompts, promptToCompressImage } from './compress-prompt';
import { imageFormatForExtension } from './media-file';

const ONE_MB = 1024 * 1024;

export default class SmartAttachmentPlugin extends Plugin {
	private unloaded = false;

	async onload() {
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
		if (this.unloaded || size < ONE_MB) {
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
