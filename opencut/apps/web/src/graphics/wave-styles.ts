/**
 * Các kiểu vẽ và cách tô màu của nhãn dán Sóng âm.
 *
 * Hình dạng: mỗi kiểu là một quy tắc cho từng điểm ảnh của vùng sóng — điểm (x, y) sáng khi biên độ của cột `col`
 * (0–1, sau khi nhân độ nhạy) đạt ít nhất `need`. OpenCut vẽ trực tiếp theo quy tắc này; khi xuất nhanh, cùng quy tắc
 * được đổi thành bảng tra (remap) cho ffmpeg.
 * Màu: một lớp tô (một màu / chuyển màu / cầu vồng) cắt theo hình sóng. Lớp tô do cùng một hàm vẽ ra cho cả hai bên,
 * nên bản xem trước và bản xuất nhanh trông như nhau.
 */
export type WaveStyle =
	| "mirror"
	| "bars"
	| "thin"
	| "pill"
	| "dots"
	| "ledMirror"
	| "bottom"
	| "pillBottom"
	| "led"
	| "hill"
	| "top"
	| "vertical"
	| "circle"
	| "ring"
	| "arc";

export const WAVE_STYLES: Array<{ value: WaveStyle; label: string }> = [
	{ value: "mirror", label: "Sóng liền" },
	{ value: "bars", label: "Vạch đối xứng" },
	{ value: "thin", label: "Nét mảnh" },
	{ value: "pill", label: "Vạch bo tròn" },
	{ value: "dots", label: "Chấm tròn" },
	{ value: "ledMirror", label: "LED đối xứng" },
	{ value: "bottom", label: "Cột từ đáy" },
	{ value: "pillBottom", label: "Cột bo tròn" },
	{ value: "led", label: "Đèn LED" },
	{ value: "hill", label: "Đồi sóng" },
	{ value: "top", label: "Cột rủ xuống" },
	{ value: "vertical", label: "Sóng dọc" },
	{ value: "circle", label: "Vòng tròn" },
	{ value: "ring", label: "Vòng đối xứng" },
	{ value: "arc", label: "Bán nguyệt" },
];

export function readWaveStyle(value: unknown): WaveStyle {
	return WAVE_STYLES.some((style) => style.value === value) ? (value as WaveStyle) : "mirror";
}

export type WaveColorMode = "solid" | "gradientH" | "gradientV" | "radial" | "rainbow";

export const WAVE_COLOR_MODES: Array<{ value: WaveColorMode; label: string }> = [
	{ value: "solid", label: "Một màu" },
	{ value: "gradientH", label: "Chuyển màu ngang" },
	{ value: "gradientV", label: "Chuyển màu dọc" },
	{ value: "radial", label: "Chuyển màu từ tâm" },
	{ value: "rainbow", label: "Cầu vồng" },
];

export function readWaveColorMode(value: unknown): WaveColorMode {
	return WAVE_COLOR_MODES.some((mode) => mode.value === value) ? (value as WaveColorMode) : "solid";
}

/** Phần bề ngang mỗi cột được tô (còn lại là khe hở). */
const BAR_FILL: Record<WaveStyle, number> = {
	mirror: 1,
	bars: 0.6,
	thin: 0.3,
	pill: 0.6,
	dots: 0.7,
	ledMirror: 0.75,
	bottom: 0.7,
	pillBottom: 0.6,
	led: 0.75,
	hill: 1,
	top: 0.7,
	vertical: 0.6,
	circle: 0.55,
	ring: 0.5,
	arc: 0.6,
};
/** Kiểu tròn: bỏ qua "thu nhỏ hai đầu" (vòng khép kín). */
const ROUND_STYLES = new Set<WaveStyle>(["circle", "ring"]);

export interface WaveMap {
	width: number;
	height: number;
	/** Cột của từng điểm ảnh, -1 = luôn tắt. */
	col: Int16Array;
	/** Biên độ cần có để điểm ảnh sáng (đã tính phần thu nhỏ hai đầu). */
	need: Float32Array;
}

const frac = (v: number) => v - Math.floor(v);

/** Hai đầu nhỏ dần (cột giữa giữ nguyên). */
export function taperAt({ c, cols }: { c: number; cols: number }): number {
	return Math.sin((Math.PI * (c + 0.5)) / cols);
}

export function buildWaveMap({
	style,
	width,
	height,
	cols,
	taper,
}: {
	style: WaveStyle;
	width: number;
	height: number;
	cols: number;
	taper: boolean;
}): WaveMap {
	const w = Math.max(1, Math.round(width));
	const h = Math.max(1, Math.round(height));
	const col = new Int16Array(w * h).fill(-1);
	const need = new Float32Array(w * h).fill(2);
	const fill = BAR_FILL[style];
	const useTaper = taper && !ROUND_STYLES.has(style);
	const tapers = Float32Array.from({ length: cols }, (_, c) =>
		useTaper ? Math.max(1e-3, taperAt({ c, cols })) : 1,
	);
	const set = (i: number, c: number, k: number) => {
		if (c < 0 || c >= cols) return;
		const required = k / tapers[c];
		if (required > 1) return;
		col[i] = c;
		need[i] = Math.max(0, required);
	};

	// Các kiểu hình tròn: cột chạy quanh tâm, biên độ theo bán kính
	if (style === "circle" || style === "ring" || style === "arc") {
		const arc = style === "arc";
		const cx = w / 2;
		const cy = arc ? h * 0.95 : h / 2;
		const half = arc ? Math.min(w / 2, h * 0.9) : Math.min(w, h) / 2;
		const inner = half * (style === "circle" ? 0.42 : style === "ring" ? 0.45 : 0.38);
		const length = half - inner;
		const mid = half * 0.7; // vòng đối xứng: vạch toả cả vào trong lẫn ra ngoài
		const ringLength = half - mid;
		for (let y = 0; y < h; y++) {
			for (let x = 0; x < w; x++) {
				const dx = x + 0.5 - cx;
				const dy = y + 0.5 - cy;
				const r = Math.hypot(dx, dy);
				let angle = Math.atan2(dx, -dy);
				let u: number;
				if (arc) {
					if (dy > 0 || angle < -Math.PI / 2 || angle > Math.PI / 2) continue;
					u = ((angle + Math.PI / 2) / Math.PI) * cols;
				} else {
					if (angle < 0) angle += Math.PI * 2;
					u = (angle / (Math.PI * 2)) * cols;
				}
				if (frac(u) >= fill) continue;
				const c = Math.min(cols - 1, Math.floor(u));
				if (style === "ring") {
					const d = Math.abs(r - mid);
					if (d > ringLength) continue;
					set(y * w + x, c, d / ringLength);
					continue;
				}
				const d = r - inner;
				if (d < 0 || d > length) continue;
				set(y * w + x, c, d / length);
			}
		}
		return { width: w, height: h, col, need };
	}

	if (style === "vertical") {
		// Như "Vạch đối xứng" nhưng xoay đứng: cột xếp từ trên xuống, vạch toả sang hai bên
		const rowH = h / cols;
		for (let y = 0; y < h; y++) {
			const u = (y + 0.5) / rowH;
			if (frac(u) >= fill) continue;
			const c = Math.floor(u);
			for (let x = 0; x < w; x++) {
				set(y * w + x, c, Math.abs(x + 0.5 - w / 2) / (w / 2));
			}
		}
		return { width: w, height: h, col, need };
	}

	const colW = w / cols;
	const pitch = colW; // ô vuông cho kiểu chấm / LED
	const radius = (fill * colW) / 2; // bo tròn đầu vạch
	for (let y = 0; y < h; y++) {
		const yc = y + 0.5;
		for (let x = 0; x < w; x++) {
			const u = (x + 0.5) / colW;
			if (frac(u) >= fill) continue;
			const c = Math.floor(u);
			const i = y * w + x;
			const fromBottom = h - yc;
			const offset = Math.abs(yc - h / 2);
			switch (style) {
				case "bottom":
				case "hill":
					set(i, c, fromBottom / h);
					break;
				case "top":
					set(i, c, yc / h);
					break;
				case "led": {
					if (frac(fromBottom / pitch) >= 0.75) break;
					// Cả ô sáng cùng lúc, theo mép dưới của ô
					set(i, c, (Math.floor(fromBottom / pitch) * pitch + 0.5) / h);
					break;
				}
				case "ledMirror": {
					if (frac(offset / pitch) >= 0.75) break;
					set(i, c, (Math.floor(offset / pitch) * pitch + 0.5) / (h / 2));
					break;
				}
				case "dots": {
					const rel = (yc - h / 2) / pitch;
					const cell = Math.round(rel);
					const dotX = (c + fill / 2) * colW;
					const r = (Math.min(fill, 0.7) * pitch) / 2;
					if (Math.hypot(x + 0.5 - dotX, (rel - cell) * pitch) > r) break;
					set(i, c, (Math.abs(cell) * pitch) / (h / 2));
					break;
				}
				case "pill":
				case "pillBottom": {
					const dx = x + 0.5 - (c + fill / 2) * colW;
					const s = Math.sqrt(Math.max(0, radius * radius - dx * dx));
					if (style === "pill") {
						// Vạch đối xứng cao a·h, hai đầu là nửa hình tròn bán kính `radius`
						set(i, c, (offset + radius - s) / (h / 2));
					} else {
						if (fromBottom < radius - s) break; // bo tròn chân cột
						set(i, c, (fromBottom + radius - s) / h);
					}
					break;
				}
				default:
					set(i, c, offset / (h / 2));
			}
		}
	}
	return { width: w, height: h, col, need };
}

const mapCache = new Map<string, WaveMap>();

/** Bảng tra đã dựng (dùng lại giữa các khung). */
export function getWaveMap(args: Parameters<typeof buildWaveMap>[0]): WaveMap {
	const key = `${args.style}:${Math.round(args.width)}x${Math.round(args.height)}:${args.cols}:${args.taper}`;
	let map = mapCache.get(key);
	if (!map) {
		if (mapCache.size > 32) mapCache.clear();
		map = buildWaveMap(args);
		mapCache.set(key, map);
	}
	return map;
}

type Ctx2D = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

/** Tô lớp màu cho vùng sóng (w × h). Dùng chung cho OpenCut và ảnh màu gửi ffmpeg. */
export function paintWaveFill({
	ctx,
	width,
	height,
	mode,
	color,
	color2,
	style,
}: {
	ctx: Ctx2D;
	width: number;
	height: number;
	mode: WaveColorMode;
	color: string;
	color2: string;
	style: WaveStyle;
}) {
	const round = style === "circle" || style === "ring";
	const cx = width / 2;
	const cy = style === "arc" ? height * 0.95 : height / 2;
	let paint: string | CanvasGradient = color;
	if (mode === "gradientH") {
		const g = ctx.createLinearGradient(0, 0, width, 0);
		g.addColorStop(0, color);
		g.addColorStop(1, color2);
		paint = g;
	} else if (mode === "gradientV") {
		// Màu 1 ở trên, màu 2 ở dưới
		const g = ctx.createLinearGradient(0, 0, 0, height);
		g.addColorStop(0, color);
		g.addColorStop(1, color2);
		paint = g;
	} else if (mode === "radial") {
		const r = style === "arc" ? Math.min(width / 2, height * 0.9) : Math.min(width, height) / 2;
		const g = ctx.createRadialGradient(cx, cy, round || style === "arc" ? r * 0.35 : 0, cx, cy, round || style === "arc" ? r : Math.hypot(width, height) / 2);
		g.addColorStop(0, color);
		g.addColorStop(1, color2);
		paint = g;
	} else if (mode === "rainbow") {
		const hues = [0, 45, 90, 160, 210, 270, 320, 360];
		if (round) {
			const g = ctx.createConicGradient(-Math.PI / 2, cx, cy);
			for (const [i, hue] of hues.entries()) g.addColorStop(i / (hues.length - 1), `hsl(${hue % 360} 95% 60%)`);
			paint = g;
		} else {
			const vertical = style === "vertical";
			const g = vertical ? ctx.createLinearGradient(0, 0, 0, height) : ctx.createLinearGradient(0, 0, width, 0);
			for (const [i, hue] of hues.slice(0, -1).entries()) g.addColorStop(i / (hues.length - 2), `hsl(${hue} 95% 60%)`);
			paint = g;
		}
	}
	ctx.fillStyle = paint;
	ctx.fillRect(0, 0, width, height);
}

/** Số hàng của ảnh sóng nguồn trong ffmpeg (showwaves, mode=cline). */
export const WAVE_SOURCE_ROWS = 256;

/**
 * Bảng tra cho bộ lọc remap của ffmpeg (ảnh PGM 16 bit): điểm ảnh lấy màu từ ảnh showwaves
 * (`cols` × WAVE_SOURCE_ROWS, mỗi cột là vạch đối xứng cao `biên độ × số hàng`).
 * Chọn hàng nguồn sao cho điểm sáng đúng khi biên độ ≥ need.
 */
export function buildRemapFiles(map: WaveMap): { x: Blob; y: Blob } {
	const n = map.width * map.height;
	const header = new TextEncoder().encode(`P5\n${map.width} ${map.height}\n65535\n`);
	const xs = new Uint8Array(header.length + n * 2);
	const ys = new Uint8Array(header.length + n * 2);
	xs.set(header);
	ys.set(header);
	const half = WAVE_SOURCE_ROWS / 2;
	for (let i = 0; i < n; i++) {
		const c = map.col[i];
		const o = header.length + i * 2;
		let xv = 0xffff;
		let yv = 0xffff;
		if (c >= 0) {
			xv = c;
			// Hàng nguồn sáng khi |hàng + 0,5 − half| ≤ biên độ × half
			yv = Math.min(WAVE_SOURCE_ROWS - 1, Math.max(Math.ceil(half), Math.floor(half + map.need[i] * half)));
		}
		xs[o] = xv >> 8;
		xs[o + 1] = xv & 0xff;
		ys[o] = yv >> 8;
		ys[o + 1] = yv & 0xff;
	}
	return { x: new Blob([xs]), y: new Blob([ys]) };
}
