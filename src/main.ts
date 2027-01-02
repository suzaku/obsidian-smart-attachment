import { Plugin, TFile } from 'obsidian';
import {
	type AttachmentBatch,
	AttachmentIngest,
	type RecordedAttachment,
} from './attachment-ingest';
import {
	type AttachmentPromptEntry,
	dismissCompressPrompts,
	promptForAttachments,
} from './compress-prompt';
import { imageFormatForExtension } from './media-file';
import {
	DEFAULT_SETTINGS,
	normalizeSettings,
	type SmartAttachmentSettings,
	SmartAttachmentSettingTab,
} from './settings';

export default class SmartAttachmentPlugin extends Plugin {
	settings: SmartAttachmentSettings = { ...DEFAULT_SETTINGS };

	private unloaded = false;
	private ingest: AttachmentIngest | null = null;

	async onload(): Promise<void> {
		await this.loadSettings();
		this.addSettingTab(new SmartAttachmentSettingTab(this.app, this));
		this.ingest = new AttachmentIngest(this.app, (batch) => {
			void this.promptBatch(batch);
		});
		this.registerEvent(
			this.app.workspace.on('editor-paste', (evt, _editor, info) => {
				this.ingest?.observePaste(evt, info);
			}),
		);
		this.registerEvent(
			this.app.workspace.on('editor-drop', (evt, _editor, info) => {
				this.ingest?.observeDrop(evt, info);
			}),
		);
		// Fills an open paste or drop batch only. A bare `create` (sync, another plugin)
		// has no batch, so it does not prompt.
		this.registerEvent(
			this.app.vault.on('create', (file) => {
				this.ingest?.observeCreate(file);
			}),
		);
	}

	onunload(): void {
		this.unloaded = true;
		this.ingest?.unload();
		this.ingest = null;
		dismissCompressPrompts();
	}

	private async promptBatch(batch: AttachmentBatch): Promise<void> {
		const entries: AttachmentPromptEntry[] = [];
		for (const attachment of batch.attachments) {
			if (this.unloaded) {
				return;
			}
			entries.push(await this.promptEntry(attachment));
		}
		if (!this.unloaded) {
			promptForAttachments(this.app, entries, this.settings);
		}
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	private async loadSettings(): Promise<void> {
		this.settings = normalizeSettings(await this.loadData());
	}

	private async promptEntry(attachment: RecordedAttachment): Promise<AttachmentPromptEntry> {
		const missing = {
			name: attachment.name,
			file: null,
			size: attachment.size,
			image: false,
		};
		if (attachment.directory || !attachment.created) {
			return missing;
		}
		const created = this.app.vault.getAbstractFileByPath(attachment.created.path);
		if (!(created instanceof TFile)) {
			return missing;
		}
		const image = imageFormatForExtension(created.extension) !== null;
		const measured = image ? await this.fileSize(created) : attachment.size;
		const size = measured > 0 ? measured : attachment.size;
		const file = this.app.vault.getAbstractFileByPath(created.path);
		if (!(file instanceof TFile)) {
			return { name: created.name, file: null, size, image };
		}
		return { name: file.name, file, size, image };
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
