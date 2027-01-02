import {
	type App,
	type Plugin,
	PluginSettingTab,
	Setting,
	type SliderComponent,
	type TextComponent,
} from 'obsidian';
import { formatBytes } from './compress-format';
import {
	COMPRESS_FORMATS,
	type CompressFormatId,
	compressFormatById,
	DEFAULT_COMPRESS_FORMAT,
	DEFAULT_QUALITY_PERCENT,
	normalizeQuality,
	QUALITY_PERCENT_MAX,
	QUALITY_PERCENT_MIN,
	QUALITY_PERCENT_STEP,
	qualityLabel,
} from './encode';

/** Images at least this large are offered for compression. */
const DEFAULT_COMPRESS_MIN_BYTES = 1024 * 1024;

/** Persisted in data.json. Missing or invalid values fall back to these defaults. */
export interface SmartAttachmentSettings {
	/** Bytes. Images smaller than this are attached without a compress prompt. */
	compressMinBytes: number;
	/** Format selected when the compress dialog opens. */
	defaultFormat: CompressFormatId;
	/** Stepped percent selected when the compress dialog opens. */
	defaultQuality: number;
}

export const DEFAULT_SETTINGS: SmartAttachmentSettings = {
	compressMinBytes: DEFAULT_COMPRESS_MIN_BYTES,
	defaultFormat: DEFAULT_COMPRESS_FORMAT.id,
	defaultQuality: DEFAULT_QUALITY_PERCENT,
};

interface SettingsOwner {
	settings: SmartAttachmentSettings;
	saveSettings(): Promise<void>;
}

export function normalizeSettings(data: unknown): SmartAttachmentSettings {
	const raw = isRecord(data) ? data : {};
	return {
		compressMinBytes: normalizeMinBytes(raw.compressMinBytes),
		defaultFormat: normalizeFormat(raw.defaultFormat),
		defaultQuality: normalizeQuality(numberOr(raw.defaultQuality, DEFAULT_QUALITY_PERCENT)),
	};
}

export class SmartAttachmentSettingTab extends PluginSettingTab {
	private sizeInput: TextComponent | null = null;
	/** Canonical text last written into the size field, so a blur does not re-save it. */
	private sizeShown = '';

	constructor(
		app: App,
		private readonly owner: Plugin & SettingsOwner,
	) {
		super(app, owner);
	}

	display(): void {
		this.commitSizeThreshold();
		this.sizeInput = null;
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl).setName('Compression').setHeading();
		this.renderFormatSetting(containerEl);
		this.renderQualitySetting(containerEl);
		this.renderSizeSetting(containerEl);
	}

	hide(): void {
		this.commitSizeThreshold();
		super.hide();
	}

	private renderFormatSetting(containerEl: HTMLElement): void {
		new Setting(containerEl)
			.setName('Default format')
			.setDesc('Selected when the compress dialog opens.')
			.addDropdown((dropdown) => {
				for (const format of COMPRESS_FORMATS) {
					dropdown.addOption(format.id, format.label);
				}
				dropdown.setValue(this.owner.settings.defaultFormat);
				dropdown.onChange(async (value) => {
					const format = compressFormatById(value);
					if (!format) {
						return;
					}
					this.owner.settings.defaultFormat = format.id;
					await this.owner.saveSettings();
				});
			});
	}

	private renderQualitySetting(containerEl: HTMLElement): void {
		new Setting(containerEl)
			.setName('Default quality')
			.setDesc('Selected when the compress dialog opens.')
			.addSlider((slider) => {
				slider
					.setLimits(QUALITY_PERCENT_MIN, QUALITY_PERCENT_MAX, QUALITY_PERCENT_STEP)
					.setValue(this.owner.settings.defaultQuality);
				showQualityPercent(slider);
				slider.onChange(async (value) => {
					this.owner.settings.defaultQuality = normalizeQuality(value);
					await this.owner.saveSettings();
				});
			});
	}

	private renderSizeSetting(containerEl: HTMLElement): void {
		new Setting(containerEl)
			.setName('Size threshold')
			.setDesc(
				'Offer to compress images at least this large. Examples: 500 KB, 1 MB. ' +
					'A bare number is megabytes. Use 0 to offer every image.',
			)
			.setClass('smart-attachment-size-threshold')
			.addText((text) => {
				this.sizeInput = text;
				this.sizeShown = formatBytes(this.owner.settings.compressMinBytes);
				text.setPlaceholder('1 MB');
				text.setValue(this.sizeShown);
				text.inputEl.spellcheck = false;
				// TextComponent.onChange fires per keystroke, which would save a half-typed size.
				text.inputEl.addEventListener('blur', () => {
					this.commitSizeThreshold();
				});
				text.inputEl.addEventListener('keydown', (evt) => {
					if (evt.key === 'Enter') {
						text.inputEl.blur();
					}
				});
			});
	}

	private commitSizeThreshold(): void {
		const text = this.sizeInput;
		if (!text) {
			return;
		}
		const raw = text.getValue();
		if (raw.trim() === this.sizeShown) {
			text.setValue(this.sizeShown);
			return;
		}
		const parsed = parseSize(raw);
		if (parsed === null) {
			text.setValue(this.sizeShown);
			return;
		}
		this.sizeShown = formatBytes(parsed);
		text.setValue(this.sizeShown);
		if (parsed === this.owner.settings.compressMinBytes) {
			return;
		}
		this.owner.settings.compressMinBytes = parsed;
		void this.owner.saveSettings();
	}
}

/** setDisplayFormat is newer than this plugin's minimum app version. */
function showQualityPercent(slider: SliderComponent): void {
	if (typeof slider.setDisplayFormat === 'function') {
		slider.setDisplayFormat((value) => qualityLabel(value));
		return;
	}
	slider.setDynamicTooltip();
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function numberOr(value: unknown, fallback: number): number {
	return typeof value === 'number' ? value : fallback;
}

function normalizeMinBytes(value: unknown): number {
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
		return DEFAULT_COMPRESS_MIN_BYTES;
	}
	const bytes = Math.round(value);
	return Number.isSafeInteger(bytes) ? bytes : DEFAULT_COMPRESS_MIN_BYTES;
}

function normalizeFormat(value: unknown): CompressFormatId {
	if (typeof value !== 'string') {
		return DEFAULT_COMPRESS_FORMAT.id;
	}
	return compressFormatById(value)?.id ?? DEFAULT_COMPRESS_FORMAT.id;
}

const SIZE_UNIT_BYTES: Record<string, number> = {
	b: 1,
	k: 1024,
	kb: 1024,
	m: 1024 * 1024,
	mb: 1024 * 1024,
	g: 1024 * 1024 * 1024,
	gb: 1024 * 1024 * 1024,
	t: 1024 * 1024 * 1024 * 1024,
	tb: 1024 * 1024 * 1024 * 1024,
};

/** Parse "1 MB", "500KB", or "1.5". A bare number is megabytes. */
function parseSize(input: string): number | null {
	const match = /^(\d+(?:\.\d+)?)\s*([a-z]+)?$/i.exec(input.trim());
	if (!match) {
		return null;
	}
	const amount = Number(match[1]);
	const unit = (match[2] ?? 'mb').toLowerCase();
	const factor = SIZE_UNIT_BYTES[unit];
	if (!Number.isFinite(amount) || amount < 0 || factor === undefined) {
		return null;
	}
	const bytes = Math.round(amount * factor);
	return Number.isSafeInteger(bytes) ? bytes : null;
}
