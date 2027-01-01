abstract class MediaFormat {
	protected constructor(
		readonly id: string,
		readonly extensions: readonly string[],
		readonly mimeTypes: readonly string[],
	) {}

	matchesExtension(extension: string): boolean {
		return this.extensions.includes(extension);
	}

	matchesMimeType(mimeType: string): boolean {
		return this.mimeTypes.includes(mimeType);
	}
}

export class ImageFormat extends MediaFormat {
	readonly kind = 'image' as const;

	private constructor(
		id: string,
		extensions: readonly string[],
		mimeTypes: readonly string[],
	) {
		super(id, extensions, mimeTypes);
	}

	static readonly Jpeg = new ImageFormat(
		'jpeg',
		['jpg', 'jpeg', 'jpe', 'jfif'],
		['image/jpeg', 'image/jpg', 'image/pjpeg'],
	);
	static readonly Png = new ImageFormat(
		'png',
		['png'],
		['image/png', 'image/x-png'],
	);
	static readonly Gif = new ImageFormat('gif', ['gif'], ['image/gif']);
	static readonly Webp = new ImageFormat('webp', ['webp'], ['image/webp']);
	static readonly Svg = new ImageFormat(
		'svg',
		['svg', 'svgz'],
		['image/svg+xml'],
	);
	static readonly Bmp = new ImageFormat(
		'bmp',
		['bmp'],
		['image/bmp', 'image/x-bmp', 'image/x-ms-bmp'],
	);
	static readonly Avif = new ImageFormat('avif', ['avif'], ['image/avif']);
	static readonly Heic = new ImageFormat('heic', ['heic'], ['image/heic']);
	static readonly Heif = new ImageFormat('heif', ['heif'], ['image/heif']);
	static readonly Tiff = new ImageFormat(
		'tiff',
		['tif', 'tiff'],
		['image/tiff', 'image/tif', 'image/x-tiff'],
	);
}

export class VideoFormat extends MediaFormat {
	readonly kind = 'video' as const;

	private constructor(
		id: string,
		extensions: readonly string[],
		mimeTypes: readonly string[],
	) {
		super(id, extensions, mimeTypes);
	}

	static readonly Mp4 = new VideoFormat(
		'mp4',
		['mp4'],
		['video/mp4', 'video/x-mp4', 'application/mp4'],
	);
	static readonly M4v = new VideoFormat(
		'm4v',
		['m4v'],
		['video/mp4', 'video/x-m4v', 'video/m4v'],
	);
	static readonly Webm = new VideoFormat('webm', ['webm'], ['video/webm']);
	static readonly Mov = new VideoFormat(
		'mov',
		['mov', 'qt'],
		['video/quicktime'],
	);
	static readonly Mkv = new VideoFormat(
		'mkv',
		['mkv'],
		['video/x-matroska', 'video/matroska', 'application/x-matroska'],
	);
	static readonly Avi = new VideoFormat(
		'avi',
		['avi'],
		['video/x-msvideo', 'video/avi', 'video/msvideo'],
	);
	static readonly Ogv = new VideoFormat('ogv', ['ogv'], ['video/ogg']);
	static readonly Wmv = new VideoFormat('wmv', ['wmv'], ['video/x-ms-wmv']);
	static readonly Mpeg = new VideoFormat(
		'mpeg',
		['mpg', 'mpeg'],
		['video/mpeg', 'video/mpg'],
	);
}

const imageFormats = [
	ImageFormat.Jpeg,
	ImageFormat.Png,
	ImageFormat.Gif,
	ImageFormat.Webp,
	ImageFormat.Svg,
	ImageFormat.Bmp,
	ImageFormat.Avif,
	ImageFormat.Heic,
	ImageFormat.Heif,
	ImageFormat.Tiff,
] as const;

const videoFormats = [
	VideoFormat.Mp4,
	VideoFormat.M4v,
	VideoFormat.Webm,
	VideoFormat.Mov,
	VideoFormat.Mkv,
	VideoFormat.Avi,
	VideoFormat.Ogv,
	VideoFormat.Wmv,
	VideoFormat.Mpeg,
] as const;

const mediaFormats = [...imageFormats, ...videoFormats];

const genericMimeTypes = new Set([
	'application/octet-stream',
	'binary/octet-stream',
	'application/x-download',
	'application/unknown',
	'application/binary',
]);

export class ImageFile {
	readonly kind = 'image' as const;

	constructor(
		readonly format: ImageFormat,
		readonly file: File,
	) {}
}

export class VideoFile {
	readonly kind = 'video' as const;

	constructor(
		readonly format: VideoFormat,
		readonly file: File,
	) {}
}

export type MediaFile = ImageFile | VideoFile;

export function imageFormatForExtension(extension: string): ImageFormat | null {
	const normalized = extension.trim().replace(/^\./, '').toLowerCase();
	if (!normalized) {
		return null;
	}
	return imageFormats.find((format) => format.matchesExtension(normalized)) ?? null;
}

export function detectMediaFile(file: File): MediaFile | null {
	const format = detectFormat(normalizeMimeType(file.type), extensionOf(file.name));
	if (!format) {
		return null;
	}
	if (format instanceof ImageFormat) {
		return new ImageFile(format, file);
	}
	return new VideoFile(format, file);
}

// A specific MIME type wins. The extension only breaks ties — video/mp4 is shared
// by .mp4 and .m4v — or fills in when the type is missing or generic.
function detectFormat(mimeType: string, extension: string): ImageFormat | VideoFormat | null {
	const mimeIsSpecific = mimeType !== '' && !genericMimeTypes.has(mimeType);
	if (mimeIsSpecific) {
		const mimeHits = mediaFormats.filter((format) => format.matchesMimeType(mimeType));
		if (mimeHits.length === 0) {
			return null;
		}
		if (extension) {
			const exact = mimeHits.find((format) => format.matchesExtension(extension));
			if (exact) {
				return exact;
			}
		}
		return mimeHits[0] ?? null;
	}

	if (!extension) {
		return null;
	}
	return mediaFormats.find((format) => format.matchesExtension(extension)) ?? null;
}

function normalizeMimeType(mimeType: string): string {
	const [type] = mimeType.split(';', 1);
	return (type ?? '').trim().toLowerCase();
}

function extensionOf(name: string): string {
	const base = name.split(/[\\/]/).pop() ?? '';
	const dot = base.lastIndexOf('.');
	if (dot <= 0 || dot === base.length - 1) {
		return '';
	}
	return base.slice(dot + 1).toLowerCase();
}
