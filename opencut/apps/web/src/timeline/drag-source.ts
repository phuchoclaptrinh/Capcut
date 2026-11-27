import type { TimelineDragData } from "@/timeline/drag";

const TIMELINE_DRAG_MIME = "application/x-timeline-drag";

/**
 * Sự kiện kéo giả lập cho chế độ kéo bằng chuột (pointer): đủ những gì
 * vùng nhận thả của timeline dùng tới (vị trí chuột, preventDefault, dataTransfer).
 */
export interface PointerDragEvent {
	clientX: number;
	clientY: number;
	preventDefault: () => void;
	dataTransfer: { types: string[]; files: File[]; dropEffect: string };
}

/** Vùng nhận thả khi kéo bằng chuột (timeline đăng ký vào đây). */
export interface PointerDropTarget {
	getElement: () => HTMLElement | null;
	enter: (event: PointerDragEvent) => void;
	over: (event: PointerDragEvent) => void;
	leave: (event: PointerDragEvent) => void;
	drop: (event: PointerDragEvent) => void;
}

/**
 * Kéo-thả HTML5 trong WebView2 (cửa sổ app desktop) có lỗi chưa được Microsoft sửa:
 * thả ra ngoài vùng nhận thả là khung trình duyệt bị khoá, không nhận chuột nữa
 * (MicrosoftEdge/WebView2Feedback#5141). Trong app desktop ta kéo bằng sự kiện chuột thay thế.
 */
export function shouldUsePointerDrag(): boolean {
	if (typeof window === "undefined") return false;
	const w = window as Window & { chrome?: { webview?: unknown } };
	return !!w.chrome?.webview;
}

function toPointerEvent({
	clientX,
	clientY,
}: {
	clientX: number;
	clientY: number;
}): PointerDragEvent {
	return {
		clientX,
		clientY,
		preventDefault: () => {},
		dataTransfer: { types: [], files: [], dropEffect: "none" },
	};
}

/**
 * Owns the state of an in-progress timeline drag session.
 *
 * Exists because browsers restrict `DataTransfer.getData()` to the `drop`
 * event for security — during `dragover`/`dragenter` only `types` is
 * readable. The drop target needs the payload (element type, target
 * element types, source duration) while the pointer is hovering, so we
 * keep a live copy here and hand it out via {@link getActive}.
 */
export class TimelineDragSource {
	private active: TimelineDragData | null = null;
	private readonly pointerTargets = new Set<PointerDropTarget>();
	private hovered: PointerDropTarget | null = null;

	begin({
		dataTransfer,
		dragData,
	}: {
		dataTransfer: DataTransfer;
		dragData: TimelineDragData;
	}): void {
		dataTransfer.setData(TIMELINE_DRAG_MIME, JSON.stringify(dragData));
		dataTransfer.effectAllowed = "copy";
		this.active = dragData;
	}

	end(): void {
		this.active = null;
	}

	getActive(): TimelineDragData | null {
		return this.active;
	}

	isActive(): boolean {
		return this.active !== null;
	}

	// --- Kéo bằng chuột (pointer) ---

	registerPointerTarget(target: PointerDropTarget): () => void {
		this.pointerTargets.add(target);
		return () => {
			this.pointerTargets.delete(target);
			if (this.hovered === target) this.hovered = null;
		};
	}

	beginPointer({ dragData }: { dragData: TimelineDragData }): void {
		this.active = dragData;
		this.hovered = null;
	}

	movePointer({ clientX, clientY }: { clientX: number; clientY: number }): void {
		if (!this.active) return;
		const event = toPointerEvent({ clientX, clientY });
		const target = this.targetAt({ clientX, clientY });
		if (target !== this.hovered) {
			this.hovered?.leave(event);
			target?.enter(event);
			this.hovered = target;
		}
		target?.over(event);
	}

	endPointer({
		clientX,
		clientY,
		cancelled,
	}: {
		clientX: number;
		clientY: number;
		cancelled: boolean;
	}): void {
		const event = toPointerEvent({ clientX, clientY });
		const target = this.hovered;
		this.hovered = null;
		try {
			if (!cancelled && target && this.targetAt({ clientX, clientY }) === target) {
				target.drop(event);
			} else {
				target?.leave(event);
			}
		} finally {
			this.active = null;
		}
	}

	private targetAt({
		clientX,
		clientY,
	}: {
		clientX: number;
		clientY: number;
	}): PointerDropTarget | null {
		const hit = document.elementFromPoint(clientX, clientY);
		if (!hit) return null;
		for (const target of this.pointerTargets) {
			const el = target.getElement();
			if (el?.contains(hit)) return target;
		}
		return null;
	}
}
