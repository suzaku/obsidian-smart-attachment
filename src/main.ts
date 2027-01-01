import { Notice, Plugin } from 'obsidian';
import { detectMediaFile, type MediaFile } from './media-file';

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
	}

	onunload() {
		// Release any resources configured by the plugin.
	}
}
