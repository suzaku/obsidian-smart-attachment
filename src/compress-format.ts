import type { TFile } from 'obsidian';
import { imageFormatForExtension } from './media-file';

export interface Savings {
	text: string;
	larger: boolean;
}

export function describeImage(file: TFile, size: number): string {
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

export function formatLabel(file: TFile): string {
	return (
		imageFormatForExtension(file.extension)?.id.toUpperCase() ?? file.extension.toUpperCase()
	);
}

export function errorDetail(error: unknown): string {
	const message = error instanceof Error ? error.message.trim() : '';
	if (!message) {
		return 'Something went wrong';
	}
	return message.length > 180 ? `${message.slice(0, 177)}...` : message;
}

export function savingsPercent(originalSize: number, compressedSize: number): Savings {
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

export function describeSavings(originalSize: number, compressedSize: number): Savings {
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

export function formatBytes(size: number): string {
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
