import { type App, Modal } from 'obsidian';

const MIN_ZOOM = 1;
const MAX_ZOOM = 10;
/** Same inspect zoom the editor image lightbox uses for a double-click. */
const INSPECT_ZOOM = 2.5;
const OPEN_MS = 200;
const OPEN_EASING = 'cubic-bezier(0.4, 0, 0.22, 1)';

interface Point {
	x: number;
	y: number;
}

interface Pinch {
	distance: number;
	zoom: number;
	panX: number;
	panY: number;
	centerX: number;
	centerY: number;
}

interface PanStart {
	x: number;
	y: number;
	panX: number;
	panY: number;
	moved: boolean;
}

export interface ImageLightboxOptions {
	src: string;
	alt: string;
	title: string;
	/** Thumbnail the preview grows out of, matching the editor lightbox. */
	sourceEl?: HTMLElement | null;
}

/**
 * Full-window preview for judging a compressed image.
 * Stacked on the compress dialog so Escape and the mobile back button
 * dismiss the preview only, the same way the editor image lightbox does.
 */
export class ImageLightbox extends Modal {
	private readonly options: ImageLightboxOptions;
	private stageEl: HTMLElement | null = null;
	private imageEl: HTMLImageElement | null = null;
	private abort: AbortController | null = null;
	private zoom = MIN_ZOOM;
	private panX = 0;
	private panY = 0;
	private pointers = new Map<number, Point>();
	private pinch: Pinch | null = null;
	private panStart: PanStart | null = null;
	private ignoreClick = false;
	private lastTap = 0;
	private opening = false;

	constructor(app: App, options: ImageLightboxOptions) {
		super(app);
		this.options = options;
		// Phone modals animate in as a sheet. Skip that so this can open like the image lightbox.
		(this as Modal & { shouldAnimateOpen?: boolean }).shouldAnimateOpen = false;
	}

	onOpen(): void {
		const { contentEl, modalEl, containerEl, options } = this;
		containerEl.addClass('smart-attachment-image-lightbox');
		modalEl.addClass('smart-attachment-image-lightbox-frame');
		this.setTitle(options.title);
		modalEl.querySelector('.modal-header-button')?.setAttribute('aria-label', 'Close preview');

		contentEl.empty();
		const stage = contentEl.createDiv({ cls: 'smart-attachment-image-lightbox-stage' });
		const image = stage.createEl('img', {
			cls: 'smart-attachment-image-lightbox-image',
			attr: {
				src: options.src,
				alt: options.alt,
				draggable: 'false',
				decoding: 'async',
			},
		});
		this.stageEl = stage;
		this.imageEl = image;

		const abort = new AbortController();
		this.abort = abort;
		const signal = abort.signal;
		stage.addEventListener('click', this.onClick, { signal });
		stage.addEventListener('dblclick', this.onDoubleClick, { signal });
		stage.addEventListener('pointerdown', this.onPointerDown, { signal });
		stage.addEventListener('pointermove', this.onPointerMove, { signal });
		stage.addEventListener('pointerup', this.onPointerUp, { signal });
		stage.addEventListener('pointercancel', this.onPointerUp, { signal });
		stage.addEventListener('wheel', this.onWheel, { signal, passive: false });

		this.scope.register([], '=', () => {
			this.stepZoom(1);
			return false;
		});
		this.scope.register([], '+', () => {
			this.stepZoom(1);
			return false;
		});
		this.scope.register([], '-', () => {
			this.stepZoom(-1);
			return false;
		});
		this.scope.register([], ' ', (evt) => {
			if (!evt.repeat) {
				this.close();
			}
			return false;
		});

		this.animateOpen(image, options.sourceEl ?? null);
	}

	onClose(): void {
		this.abort?.abort();
		this.abort = null;
		this.opening = false;
		this.containerEl.ownerDocument.body.removeClass('is-grabbing');
		this.contentEl.empty();
		this.stageEl = null;
		this.imageEl = null;
	}

	private animateOpen(image: HTMLImageElement, sourceEl: HTMLElement | null): void {
		const win = this.containerEl.ownerDocument.defaultView ?? window;
		const reduceMotion = win.matchMedia('(prefers-reduced-motion: reduce)').matches;
		const sourceRect = sourceEl?.isConnected ? sourceEl.getBoundingClientRect() : null;
		if (reduceMotion || !sourceRect || sourceRect.width <= 0 || sourceRect.height <= 0) {
			return;
		}

		image.style.opacity = '0';
		const start = (): void => {
			if (!image.isConnected) {
				return;
			}
			const rect = image.getBoundingClientRect();
			if (rect.width <= 0 || rect.height <= 0) {
				image.style.opacity = '';
				return;
			}
			const padding = Number.parseFloat(win.getComputedStyle(image).paddingLeft) || 0;
			const innerWidth = Math.max(1, rect.width - padding * 2);
			const innerHeight = Math.max(1, rect.height - padding * 2);
			const scale = Math.max(sourceRect.width / innerWidth, sourceRect.height / innerHeight);
			const dx = sourceRect.left + sourceRect.width / 2 - (rect.left + rect.width / 2);
			const dy = sourceRect.top + sourceRect.height / 2 - (rect.top + rect.height / 2);
			const from = `translate(${dx}px, ${dy}px) scale(${scale})`;
			image.style.transform = from;
			image.style.opacity = '1';
			this.opening = true;
			win.requestAnimationFrame(() => {
				if (!image.isConnected) {
					return;
				}
				image.style.transition = `transform ${OPEN_MS}ms ${OPEN_EASING}`;
				image.style.transform = 'translate(0px, 0px) scale(1)';
				image.addEventListener(
					'transitionend',
					() => {
						if (!this.opening) {
							return;
						}
						this.opening = false;
						image.style.transition = '';
						if (this.zoom === MIN_ZOOM && this.panX === 0 && this.panY === 0) {
							image.style.transform = '';
						}
					},
					{ once: true },
				);
			});
		};

		if (image.complete && image.naturalWidth > 0) {
			win.requestAnimationFrame(start);
		} else {
			image.addEventListener(
				'load',
				() => {
					win.requestAnimationFrame(start);
				},
				{ once: true },
			);
		}
	}

	private onClick = (event: MouseEvent): void => {
		if (this.ignoreClick) {
			this.ignoreClick = false;
			return;
		}
		if (event.target !== this.imageEl) {
			this.close();
		}
	};

	private onDoubleClick = (event: MouseEvent): void => {
		if (event.target !== this.imageEl) {
			return;
		}
		event.preventDefault();
		this.toggleZoom(event.clientX, event.clientY);
	};

	private onWheel = (event: WheelEvent): void => {
		event.preventDefault();
		let delta = event.deltaY;
		if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) {
			delta *= 16;
		} else if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) {
			delta *= this.stageEl?.clientHeight ?? 800;
		}
		const next = clamp(this.zoom * Math.exp(-delta / 220), MIN_ZOOM, MAX_ZOOM);
		this.zoomAt(event.clientX, event.clientY, next);
	};

	private onPointerDown = (event: PointerEvent): void => {
		this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
		if (this.pointers.size >= 2) {
			for (const pointerId of this.pointers.keys()) {
				this.capture(pointerId);
			}
			this.panStart = null;
			this.containerEl.ownerDocument.body.removeClass('is-grabbing');
			this.pinch = this.currentPinch();
			return;
		}
		if (event.pointerType !== 'touch' && event.button !== 0) {
			return;
		}
		this.panStart = {
			x: event.clientX,
			y: event.clientY,
			panX: this.panX,
			panY: this.panY,
			moved: false,
		};
		// Capturing a plain click retargets it onto the stage and would close the preview.
		if (this.zoom > MIN_ZOOM) {
			this.capture(event.pointerId);
		}
	};

	private capture(pointerId: number): void {
		try {
			this.stageEl?.setPointerCapture(pointerId);
		} catch {
			// The pointer may already have been released.
		}
	}

	private onPointerMove = (event: PointerEvent): void => {
		if (!this.pointers.has(event.pointerId)) {
			return;
		}
		this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
		if (this.pinch && this.pointers.size >= 2) {
			this.applyPinch();
			return;
		}
		if (!this.panStart) {
			return;
		}
		const dx = event.clientX - this.panStart.x;
		const dy = event.clientY - this.panStart.y;
		if (Math.hypot(dx, dy) > 4) {
			this.panStart.moved = true;
		}
		if (this.zoom <= MIN_ZOOM) {
			return;
		}
		if (this.panStart.moved) {
			this.containerEl.ownerDocument.body.addClass('is-grabbing');
		}
		this.panX = this.panStart.panX + dx;
		this.panY = this.panStart.panY + dy;
		this.clampPan();
		this.applyZoom();
	};

	private onPointerUp = (event: PointerEvent): void => {
		const start = this.panStart;
		this.pointers.delete(event.pointerId);
		if (this.pointers.size < 2) {
			this.pinch = null;
		}
		if (this.pointers.size === 0) {
			this.panStart = null;
			this.containerEl.ownerDocument.body.removeClass('is-grabbing');
			if (start?.moved) {
				this.ignoreClick = true;
			} else if (event.pointerType === 'touch' && !start?.moved) {
				this.onTap(event);
			}
		}
	};

	private onTap(event: PointerEvent): void {
		const now = Date.now();
		if (now - this.lastTap < 300) {
			this.lastTap = 0;
			this.toggleZoom(event.clientX, event.clientY);
			return;
		}
		this.lastTap = now;
	}

	private currentPinch(): Pinch | null {
		const points = [...this.pointers.values()];
		const a = points[0];
		const b = points[1];
		if (!a || !b) {
			return null;
		}
		return {
			distance: Math.hypot(a.x - b.x, a.y - b.y),
			zoom: this.zoom,
			panX: this.panX,
			panY: this.panY,
			centerX: (a.x + b.x) / 2,
			centerY: (a.y + b.y) / 2,
		};
	}

	private applyPinch(): void {
		const baseline = this.pinch;
		if (!baseline || baseline.distance <= 0) {
			return;
		}
		const points = [...this.pointers.values()];
		const a = points[0];
		const b = points[1];
		if (!a || !b) {
			return;
		}
		const next = clamp(
			baseline.zoom * (Math.hypot(a.x - b.x, a.y - b.y) / baseline.distance),
			MIN_ZOOM,
			MAX_ZOOM,
		);
		this.zoom = baseline.zoom;
		this.panX = baseline.panX;
		this.panY = baseline.panY;
		this.zoomAt(baseline.centerX, baseline.centerY, next);
		this.panX += (a.x + b.x) / 2 - baseline.centerX;
		this.panY += (a.y + b.y) / 2 - baseline.centerY;
		if (this.zoom <= MIN_ZOOM) {
			this.panX = 0;
			this.panY = 0;
		}
		this.clampPan();
		this.applyZoom();
	}

	private stepZoom(direction: 1 | -1): void {
		const factor = direction > 0 ? 1.2 : 1 / 1.2;
		const rect = this.stageEl?.getBoundingClientRect();
		const x = rect ? rect.left + rect.width / 2 : 0;
		const y = rect ? rect.top + rect.height / 2 : 0;
		this.zoomAt(x, y, clamp(this.zoom * factor, MIN_ZOOM, MAX_ZOOM));
	}

	private toggleZoom(clientX: number, clientY: number): void {
		if (this.zoom > MIN_ZOOM) {
			this.zoom = MIN_ZOOM;
			this.panX = 0;
			this.panY = 0;
			this.applyZoom();
			return;
		}
		this.zoomAt(clientX, clientY, INSPECT_ZOOM);
	}

	private zoomAt(clientX: number, clientY: number, nextZoom: number): void {
		const rect = this.stageEl?.getBoundingClientRect();
		if (!rect) {
			this.zoom = nextZoom;
			this.applyZoom();
			return;
		}
		const offsetX = clientX - rect.left - rect.width / 2;
		const offsetY = clientY - rect.top - rect.height / 2;
		if (nextZoom <= MIN_ZOOM) {
			this.zoom = MIN_ZOOM;
			this.panX = 0;
			this.panY = 0;
		} else {
			const imageX = (offsetX - this.panX) / this.zoom;
			const imageY = (offsetY - this.panY) / this.zoom;
			this.zoom = nextZoom;
			this.panX = offsetX - imageX * nextZoom;
			this.panY = offsetY - imageY * nextZoom;
		}
		this.clampPan();
		this.applyZoom();
	}

	private clampPan(): void {
		const stage = this.stageEl;
		const image = this.imageEl;
		if (!stage || !image) {
			return;
		}
		const maxX = Math.max(0, (image.offsetWidth * this.zoom - stage.clientWidth) / 2);
		const maxY = Math.max(0, (image.offsetHeight * this.zoom - stage.clientHeight) / 2);
		this.panX = clamp(this.panX, -maxX, maxX);
		this.panY = clamp(this.panY, -maxY, maxY);
	}

	private applyZoom(): void {
		const image = this.imageEl;
		if (!image) {
			return;
		}
		this.opening = false;
		image.style.transition = '';
		this.containerEl.toggleClass('is-zoomed', this.zoom > MIN_ZOOM);
		image.style.transform = `translate(${this.panX}px, ${this.panY}px) scale(${this.zoom})`;
	}
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}
