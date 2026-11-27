import { getElementKeyframes } from "@/animation/keyframe-query";
import { DEFAULT_BACKGROUND_BLUR_INTENSITY } from "@/background/blur";
import { intensityToSigma } from "@/effects/definitions/blur";
import type { ExportOptions } from "@/export";
import { loadFonts } from "@/fonts/google-fonts";
import { createTimelineAudioBuffer } from "@/media/audio";
import type { MediaAsset } from "@/media/types";
import type { TProjectSettings } from "@/project/types";
import {
	buildTransformFromParams,
	readBlendModeFromParams,
	readOpacityFromParams,
} from "@/rendering";
import { CanvasRenderer } from "@/services/renderer/canvas-renderer";
import type { RootNode } from "@/services/renderer/nodes/root-node";
import { buildScene } from "@/services/renderer/scene-builder";
import {
	calculateTotalDuration,
	type SceneTracks,
	type TimelineElement,
	type VideoElement,
} from "@/timeline";
import { isSourceAudioEnabled } from "@/timeline/audio-separation";
import {
	hasAnimatedVolume,
	resolveEffectiveAudioGain,
} from "@/timeline/audio-state";
import { getElementFontFamilies } from "@/timeline/element-utils";
import { generateUUID } from "@/utils/id";
import {
	AUDIO_WAVE_ID,
	setWaveSuppressed,
	waveSamplesPerColumn,
} from "@/graphics/wave-audio";
import { readAudioWaveParams } from "@/graphics/definitions/audio-wave";
import { DEFAULT_GRAPHIC_SOURCE_SIZE } from "@/graphics/types";
import {
	buildRemapFiles,
	buildWaveMap,
	paintWaveFill,
	WAVE_SOURCE_ROWS,
} from "@/graphics/wave-styles";
import { TICKS_PER_SECOND } from "@/wasm";
import type { BatchItem } from "./run";
import {
	buildBatchVariant,
	findTemplateVideo,
	titleFromFileName,
} from "./variant";

/**
 * Xuất nhanh: OpenCut chỉ vẽ các lớp tĩnh (chữ, logo, ảnh, nền) thành ảnh PNG,
 * còn việc giải mã, đặt video vào khung và mã hoá do ffmpeg của app desktop làm
 * (mã hoá bằng GPU, nhiều video song song thật).
 *
 * Chỉ dùng được khi mọi thứ ngoài video mẫu đều đứng yên trong từng đoạn thời gian;
 * project có chuyển động/hiệu ứng trên video thì xuất bằng OpenCut như thường.
 */

type ExportSettings = Pick<
	TProjectSettings,
	"fps" | "canvasSize" | "background"
>;

/** Video do app desktop chọn và đọc thông tin bằng ffprobe. */
export interface FastVideo {
	path: string;
	name: string;
	duration: number;
	width: number;
	height: number;
	hasAudio: boolean;
	/** Bỏ ngần này giây ở đầu video (vd. intro). */
	trimStart?: number;
}

export interface FastJobStatus {
	status: "queued" | "processing" | "done" | "error" | "cancelled";
	progress: number;
	error?: string;
	output?: string;
}

export interface FastBridge {
	fast_info: () => Promise<{ encoder: string }>;
	fast_pick_videos: () => Promise<FastVideo[]>;
	fast_pick_folder: () => Promise<string | null>;
	fast_begin_batch: (parallel: number) => Promise<void>;
	fast_create_job: () => Promise<string>;
	fast_upload: (
		jobId: string,
		name: string,
		data: string,
		append: boolean,
	) => Promise<void>;
	fast_start: (jobId: string, plan: FastPlan) => Promise<void>;
	fast_status: (jobIds: string[]) => Promise<Record<string, FastJobStatus>>;
	fast_cancel: (jobIds: string[]) => Promise<void>;
	/** Lưu media dùng chung cho cả loạt (video phủ...), trả về đường dẫn trên máy. */
	fast_stage: (
		key: string,
		name: string,
		data: string,
		append: boolean,
	) => Promise<string>;
}

/** Dữ liệu của mẫu: timeline, media và cài đặt khung hình (lấy từ project đang mở hoặc mẫu đã lưu). */
export interface TemplateContext {
	tracks: SceneTracks;
	settings: ExportSettings;
	mediaAssets: MediaAsset[];
	/** Lớp chữ dùng làm tiêu đề (thay cả nội dung bằng tiêu đề từng video). */
	titleElementIds?: string[];
}

/** Đường dẫn trên máy của một media (để ffmpeg đọc video phủ). */
export type MediaPathResolver = (asset: MediaAsset) => Promise<string>;

const BRIDGE_METHODS = [
	"fast_info",
	"fast_pick_videos",
	"fast_pick_folder",
	"fast_begin_batch",
	"fast_create_job",
	"fast_upload",
	"fast_start",
	"fast_status",
	"fast_cancel",
	"fast_stage",
] as const satisfies ReadonlyArray<keyof FastBridge>;

export function getFastBridge(): FastBridge | null {
	const api = (
		window as Window & { pywebview?: { api?: Record<string, unknown> } }
	).pywebview?.api;
	if (!api) return null;
	if (BRIDGE_METHODS.some((name) => typeof api[name] !== "function")) {
		return null;
	}
	return api as unknown as FastBridge;
}

export interface FastPlate {
	file: string;
	duration: number;
}

export interface FastVideoPlacement {
	x: number;
	y: number;
	w: number;
	h: number;
	rotate: number;
	flipX: boolean;
	flipY: boolean;
	opacity: number;
}

/** Sóng âm do ffmpeg vẽ (showwaves) từ bản trộn âm thanh, đặt vào vùng sóng của nhãn dán. */
export interface FastWaveLayer {
	kind: "wave";
	start: number;
	duration: number;
	/** Tâm, kích thước vùng sóng (pixel khung hình). */
	x: number;
	y: number;
	w: number;
	h: number;
	rotate: number;
	flipX: boolean;
	flipY: boolean;
	opacity: number;
	/** Màu dạng 0xRRGGBB. */
	color: string;
	cols: number;
	/** Số mẫu (8000 Hz) mỗi cột. */
	n: number;
	gain: number;
	/** Số hàng của ảnh showwaves nguồn. */
	rows: number;
	/** Bảng tra (PGM 16 bit) cho remap: điểm ảnh vùng sóng -> điểm ảnh showwaves. */
	xmap: string;
	ymap: string;
	/** Ảnh lớp màu (PNG) cắt theo hình sóng. */
	fill: string;
}

export type FastLayer =
	| { kind: "plates"; plates: FastPlate[] }
	| FastWaveLayer
	| ({
			kind: "video";
			path: string;
			start: number;
			duration: number;
			trimStart: number;
	  } & FastVideoPlacement);

/** Kế hoạch ghép gửi cho app desktop. Thời gian tính bằng giây, toạ độ bằng pixel khung hình. */
export interface FastPlan {
	title: string;
	folder: string;
	source: string;
	width: number;
	height: number;
	fps: [number, number];
	duration: number;
	quality: ExportOptions["quality"];
	video: {
		start: number;
		duration: number;
		/** Giây bắt đầu đọc trong video nguồn. */
		trimStart: number;
		x: number;
		y: number;
		w: number;
		h: number;
		rotate: number;
		flipX: boolean;
		flipY: boolean;
		opacity: number;
	};
	background:
		| { kind: "none" }
		| { kind: "image"; file: string }
		| { kind: "blur"; sigmaX: number; sigmaY: number };
	/** Ảnh của track chính (đoạn trước/sau video mẫu), nối tiếp nhau từ giây 0. */
	plates: FastPlate[];
	/** Các lớp phía trên, từ dưới lên: nhóm ảnh phủ hoặc video phủ. */
	layers: FastLayer[];
	audio: { videoVolume: number | null; extra: string | null } | null;
}

function isHidden(element: TimelineElement): boolean {
	return "hidden" in element && !!element.hidden;
}

function isAudioWave(
	element: TimelineElement,
): element is Extract<TimelineElement, { type: "graphic" }> {
	return element.type === "graphic" && element.definitionId === AUDIO_WAVE_ID;
}

/** Màu CSS bất kỳ -> 0xRRGGBB + độ đục. */
function parseColor(color: string): { hex: string; alpha: number } {
	const ctx = new OffscreenCanvas(1, 1).getContext("2d");
	if (!ctx) return { hex: "0xffffff", alpha: 1 };
	ctx.fillStyle = "#ffffff";
	ctx.fillStyle = color;
	const value = String(ctx.fillStyle);
	if (value.startsWith("#")) return { hex: `0x${value.slice(1, 7)}`, alpha: 1 };
	const m = value.match(/rgba?\(([^)]+)\)/);
	if (!m) return { hex: "0xffffff", alpha: 1 };
	const [r, g, b, a] = m[1].split(",").map((part) => Number(part.trim()));
	const hex = [r, g, b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
	return { hex: `0x${hex}`, alpha: Number.isFinite(a) ? a : 1 };
}

/** Lớp sóng âm cho ffmpeg: vùng sóng nằm giữa nhãn dán, cùng góc xoay. */
function placeWave({
	element,
	width,
	height,
	durationTicks,
}: {
	element: Extract<TimelineElement, { type: "graphic" }>;
	width: number;
	height: number;
	durationTicks: number;
}): Omit<FastWaveLayer, "xmap" | "ymap" | "fill"> & { style: ReturnType<typeof readAudioWaveParams>["style"]; taper: boolean } | null {
	const start = toSeconds(element.startTime);
	const end = Math.min(toSeconds(element.startTime + element.duration), toSeconds(durationTicks));
	if (end <= start) return null;
	const p = readAudioWaveParams(element.params as Record<string, unknown>);
	const transform = buildTransformFromParams({ params: element.params });
	const size = DEFAULT_GRAPHIC_SOURCE_SIZE;
	const containScale = Math.min(width / size, height / size);
	const boxW = size * containScale * transform.scaleX;
	const boxH = size * containScale * transform.scaleY;
	const color = parseColor(p.color);
	return {
		kind: "wave",
		start,
		duration: end - start,
		x: width / 2 + transform.position.x,
		y: height / 2 + transform.position.y,
		// Cạnh chẵn, giống cách app làm tròn
		w: Math.max(2, Math.round((Math.abs(boxW) * p.waveWidth) / 2) * 2),
		h: Math.max(2, Math.round((Math.abs(boxH) * p.waveHeight) / 2) * 2),
		rotate: transform.rotate,
		flipX: boxW < 0,
		flipY: boxH < 0,
		opacity: readOpacityFromParams({ params: element.params }) * color.alpha,
		color: color.hex,
		cols: p.cols,
		n: waveSamplesPerColumn({ cols: p.cols }),
		gain: p.gain,
		rows: WAVE_SOURCE_ROWS,
		style: p.style,
		taper: p.taper,
	};
}

function hasKeyframes(element: TimelineElement): boolean {
	return getElementKeyframes({ animations: element.animations }).length > 0;
}

function overlaps({
	element,
	video,
}: {
	element: TimelineElement;
	video: VideoElement;
}): boolean {
	return (
		element.startTime < video.startTime + video.duration &&
		element.startTime + element.duration > video.startTime
	);
}

/** Trả về lý do không xuất nhanh được, hoặc null nếu được. */
export function getFastIncompatibility({
	tracks,
}: {
	tracks: SceneTracks;
}): string | null {
	const video = findTemplateVideo({ tracks });
	if (!video) return "Project chưa có video mẫu trên track chính.";
	if (tracks.main.hidden || video.hidden) return "Video mẫu đang bị ẩn.";
	if (hasKeyframes(video)) return "Video mẫu có keyframe (chuyển động).";
	if ((video.effects ?? []).some((effect) => effect.enabled)) {
		return "Video mẫu có hiệu ứng.";
	}
	if ((video.masks ?? []).length > 0) return "Video mẫu có mask.";
	if (readBlendModeFromParams({ params: video.params }) !== "normal") {
		return "Video mẫu dùng chế độ hoà trộn khác Normal.";
	}
	if ((video.retime?.rate ?? 1) !== 1) return "Video mẫu bị đổi tốc độ.";
	if (hasAnimatedVolume({ element: video })) {
		return "Âm lượng video mẫu có keyframe.";
	}

	for (const element of tracks.main.elements) {
		if (element.id !== video.id && element.type === "video") {
			return `Track chính có thêm video “${element.name}”.`;
		}
		if (element.id !== video.id && hasKeyframes(element)) {
			return `Lớp “${element.name}” có keyframe (chuyển động).`;
		}
	}

	for (const track of tracks.overlay) {
		if (track.hidden) continue;
		for (const element of track.elements) {
			if (isHidden(element)) continue;
			if (element.type === "video") {
				// Video phủ: ffmpeg ghép được nếu đứng yên, không hiệu ứng/mask, tốc độ gốc
				if (hasKeyframes(element)) {
					return `Video phủ “${element.name}” có keyframe (chuyển động).`;
				}
				if ((element.effects ?? []).some((effect) => effect.enabled)) {
					return `Video phủ “${element.name}” có hiệu ứng.`;
				}
				if ((element.masks ?? []).length > 0) {
					return `Video phủ “${element.name}” có mask.`;
				}
				if ((element.retime?.rate ?? 1) !== 1) {
					return `Video phủ “${element.name}” bị đổi tốc độ.`;
				}
				if (readBlendModeFromParams({ params: element.params }) !== "normal") {
					return `Video phủ “${element.name}” dùng chế độ hoà trộn khác Normal.`;
				}
				continue;
			}
			if (hasKeyframes(element)) {
				return `Lớp “${element.name}” có keyframe (chuyển động).`;
			}
			if (isAudioWave(element)) {
				if ((element.effects ?? []).some((effect) => effect.enabled)) {
					return `Sóng âm “${element.name}” có hiệu ứng.`;
				}
				if ((element.masks ?? []).length > 0) return `Sóng âm “${element.name}” có mask.`;
				if (readBlendModeFromParams({ params: element.params }) !== "normal") {
					return `Sóng âm “${element.name}” dùng chế độ hoà trộn khác Normal.`;
				}
			}
			if (!overlaps({ element, video })) continue;
			if (element.type === "effect") {
				return `Có lớp hiệu ứng “${element.name}” phủ lên video.`;
			}
			if (readBlendModeFromParams({ params: element.params }) !== "normal") {
				return `Lớp “${element.name}” dùng chế độ hoà trộn khác Normal.`;
			}
		}
	}
	return null;
}

const TRANSPARENT = { type: "color", color: "transparent" } as const;

function emptyMain(tracks: SceneTracks): SceneTracks["main"] {
	return { ...tracks.main, elements: [] };
}

async function canvasToPng(canvas: OffscreenCanvas): Promise<Blob> {
	return canvas.convertToBlob({ type: "image/png" });
}

/**
 * Vẽ ảnh trong suốt: dựng hai lần trên nền đen và nền trắng rồi suy ra độ trong suốt,
 * nên đúng cả khi canvas của bộ dựng hình không giữ kênh alpha.
 * Trả về null nếu ảnh trong suốt hoàn toàn.
 */
async function renderTransparent({
	renderer,
	scene,
	time,
}: {
	renderer: CanvasRenderer;
	scene: RootNode;
	time: number;
}): Promise<Blob | null> {
	const { width, height } = renderer;
	const capture = async (clear: [number, number, number, number]) => {
		const canvas = new OffscreenCanvas(width, height);
		await renderer.renderToCanvas({
			node: scene,
			time,
			targetCanvas: canvas,
			clearColor: clear,
		});
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error("Không tạo được canvas 2D");
		return { canvas, ctx, data: ctx.getImageData(0, 0, width, height).data };
	};
	const black = await capture([0, 0, 0, 1]);
	const white = await capture([1, 1, 1, 1]);

	const out = black.ctx.createImageData(width, height);
	let visible = false;
	for (let i = 0; i < out.data.length; i += 4) {
		const diff =
			(white.data[i] -
				black.data[i] +
				white.data[i + 1] -
				black.data[i + 1] +
				white.data[i + 2] -
				black.data[i + 2]) /
			3;
		const alpha = Math.min(255, Math.max(0, 255 - diff));
		if (alpha < 1) continue;
		visible = true;
		const scale = 255 / alpha;
		out.data[i] = Math.min(255, black.data[i] * scale);
		out.data[i + 1] = Math.min(255, black.data[i + 1] * scale);
		out.data[i + 2] = Math.min(255, black.data[i + 2] * scale);
		out.data[i + 3] = alpha;
	}
	if (!visible) return null;
	black.ctx.putImageData(out, 0, 0);
	return canvasToPng(black.canvas);
}

async function renderOpaque({
	renderer,
	scene,
	time,
}: {
	renderer: CanvasRenderer;
	scene: RootNode;
	time: number;
}): Promise<Blob> {
	const canvas = new OffscreenCanvas(renderer.width, renderer.height);
	await renderer.renderToCanvas({ node: scene, time, targetCanvas: canvas });
	return canvasToPng(canvas);
}

function encodeWav({ buffer }: { buffer: AudioBuffer }): Blob {
	const channels = buffer.numberOfChannels;
	const frames = buffer.length;
	const bytes = new ArrayBuffer(44 + frames * channels * 2);
	const view = new DataView(bytes);
	const writeText = (offset: number, text: string) => {
		for (let i = 0; i < text.length; i++) {
			view.setUint8(offset + i, text.charCodeAt(i));
		}
	};
	writeText(0, "RIFF");
	view.setUint32(4, 36 + frames * channels * 2, true);
	writeText(8, "WAVE");
	writeText(12, "fmt ");
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, channels, true);
	view.setUint32(24, buffer.sampleRate, true);
	view.setUint32(28, buffer.sampleRate * channels * 2, true);
	view.setUint16(32, channels * 2, true);
	view.setUint16(34, 16, true);
	writeText(36, "data");
	view.setUint32(40, frames * channels * 2, true);

	const data = Array.from({ length: channels }, (_, c) =>
		buffer.getChannelData(c),
	);
	let offset = 44;
	for (let i = 0; i < frames; i++) {
		for (let c = 0; c < channels; c++) {
			const sample = Math.max(-1, Math.min(1, data[c][i]));
			view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
			offset += 2;
		}
	}
	return new Blob([bytes], { type: "audio/wav" });
}

const UPLOAD_CHUNK_BYTES = 2 * 1024 * 1024;

function toBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return btoa(binary);
}

async function upload({
	bridge,
	jobId,
	name,
	blob,
}: {
	bridge: FastBridge;
	jobId: string;
	name: string;
	blob: Blob;
}): Promise<void> {
	const bytes = new Uint8Array(await blob.arrayBuffer());
	let offset = 0;
	do {
		const chunk = bytes.subarray(offset, offset + UPLOAD_CHUNK_BYTES);
		await bridge.fast_upload(jobId, name, toBase64(chunk), offset > 0);
		offset += UPLOAD_CHUNK_BYTES;
	} while (offset < bytes.length);
}

function toSeconds(ticks: number): number {
	return ticks / TICKS_PER_SECOND;
}

/** Vị trí/kích thước (pixel khung hình) của một clip video, giống cách OpenCut đặt video vào khung. */
function placeVideo({
	element,
	mediaWidth,
	mediaHeight,
	width,
	height,
}: {
	element: VideoElement;
	mediaWidth: number;
	mediaHeight: number;
	width: number;
	height: number;
}): FastVideoPlacement {
	const transform = buildTransformFromParams({ params: element.params });
	const containScale = Math.min(width / mediaWidth, height / mediaHeight);
	const scaledWidth = mediaWidth * containScale * transform.scaleX;
	const scaledHeight = mediaHeight * containScale * transform.scaleY;
	return {
		x: width / 2 + transform.position.x,
		y: height / 2 + transform.position.y,
		w: Math.abs(scaledWidth),
		h: Math.abs(scaledHeight),
		rotate: transform.rotate,
		flipX: scaledWidth < 0,
		flipY: scaledHeight < 0,
		opacity: readOpacityFromParams({ params: element.params }),
	};
}

/** Các mốc thời gian (tick) chia timeline thành đoạn mà trong mỗi đoạn các lớp đứng yên. */
function cutPoints({
	elements,
	extra,
	duration,
}: {
	elements: TimelineElement[];
	extra: number[];
	duration: number;
}): number[] {
	const cuts = new Set<number>([0, duration, ...extra]);
	for (const element of elements) {
		cuts.add(element.startTime);
		cuts.add(element.startTime + element.duration);
	}
	return [...cuts].filter((t) => t >= 0 && t <= duration).sort((a, b) => a - b);
}

/** Thêm một đoạn vào chuỗi ảnh; các đoạn trống liền nhau gộp làm một. */
function pushPlate({
	plates,
	file,
	ticks,
}: {
	plates: FastPlate[];
	file: string;
	ticks: number;
}) {
	const last = plates.at(-1);
	const duration = toSeconds(ticks);
	if (last && last.file === file && file === "empty") last.duration += duration;
	else plates.push({ file, duration });
}

type LayerSpec =
	| { kind: "plates"; tracks: SceneTracks["overlay"] }
	| { kind: "video"; element: VideoElement }
	| { kind: "wave"; element: Extract<TimelineElement, { type: "graphic" }> };

/**
 * Chia các track phủ (từ dưới lên) thành lớp: track không có video gộp thành một nhóm ảnh,
 * video phủ thành lớp riêng để ffmpeg ghép, giữ đúng thứ tự trên/dưới.
 */
function splitLayers({ overlay }: { overlay: SceneTracks["overlay"] }): LayerSpec[] {
	const layers: LayerSpec[] = [];
	let group: SceneTracks["overlay"] = [];
	const flush = () => {
		// Trong SceneTracks, overlay[0] là track trên cùng: đảo lại cho đúng thứ tự khi dựng
		if (group.length) layers.push({ kind: "plates", tracks: [...group].reverse() });
		group = [];
	};
	for (const track of [...overlay].reverse()) {
		if (track.hidden) continue;
		const videos = track.elements.filter(
			(element): element is VideoElement =>
				element.type === "video" && !isHidden(element),
		);
		if (videos.length === 0) {
			group.push(track);
			// Sóng âm: khung nền nằm trong nhóm ảnh (vẽ không có sóng), sóng do ffmpeg vẽ ngay phía trên
			const waves = track.elements.filter(
				(element): element is Extract<TimelineElement, { type: "graphic" }> =>
					isAudioWave(element) && !isHidden(element),
			);
			if (waves.length) {
				flush();
				for (const element of waves) layers.push({ kind: "wave", element });
			}
			continue;
		}
		flush();
		for (const element of videos) layers.push({ kind: "video", element });
		const rest = track.elements.filter((element) => element.type !== "video");
		if (rest.length) {
			layers.push({
				kind: "plates",
				tracks: [{ ...track, elements: rest } as typeof track],
			});
		}
	}
	flush();
	return layers;
}

/** Dựng ảnh phủ, âm thanh phụ và kế hoạch ghép cho một video, rồi tải lên app. */
async function prepareJob(args: Parameters<typeof prepareJobInner>[0]): Promise<FastPlan> {
	// Nhãn dán sóng âm: chỉ vẽ khung nền vào ảnh phủ, phần sóng do ffmpeg vẽ
	setWaveSuppressed(true);
	try {
		return await prepareJobInner(args);
	} finally {
		setWaveSuppressed(false);
	}
}

async function prepareJobInner({
	bridge,
	jobId,
	context,
	video,
	title,
	options,
	folder,
	resolveMediaPath,
	isCancelled,
}: {
	bridge: FastBridge;
	jobId: string;
	context: TemplateContext;
	video: FastVideo;
	title: string;
	options: ExportOptions;
	folder: string;
	resolveMediaPath: MediaPathResolver;
	isCancelled: () => boolean;
}): Promise<FastPlan> {
	const { tracks, settings, mediaAssets: baseAssets } = context;
	const templateVideo = findTemplateVideo({ tracks });
	if (!templateVideo) throw new Error("Project chưa có video mẫu");
	const checkCancelled = () => {
		if (isCancelled()) throw new DOMException("cancelled", "AbortError");
	};

	// Media giả cho video mới: không có url nên bộ dựng hình bỏ qua video này,
	// chỉ vẽ những lớp còn lại.
	const asset: MediaAsset = {
		id: generateUUID(),
		name: video.name,
		type: "video",
		file: new File([], video.name),
		duration: video.duration,
		width: video.width,
		height: video.height,
		hasAudio: video.hasAudio,
		ephemeral: true,
	};
	// Nạp font trước để đo chữ đúng khi tự xuống dòng tiêu đề dài
	await loadFonts({ families: getElementFontFamilies({ tracks }) });
	const variant = buildBatchVariant({
		tracks,
		templateVideo,
		asset,
		title,
		trimStartSeconds: video.trimStart,
		titleElementIds: context.titleElementIds,
		canvasSize: settings.canvasSize,
	});
	const mainVideo = variant.main.elements.find(
		(element): element is VideoElement => element.id === templateVideo.id,
	);
	if (!mainVideo) throw new Error("Không tìm thấy video mẫu");

	const durationTicks = calculateTotalDuration({ tracks: variant });
	const { width, height } = settings.canvasSize;
	const fps = options.fps ?? settings.fps;
	const mediaAssets = [...baseAssets, asset];
	// Video phủ do ffmpeg ghép: bỏ url để bộ dựng hình không vẽ chúng vào ảnh phủ
	const renderAssets = mediaAssets.map((media) =>
		media.type === "video" ? { ...media, url: undefined } : media,
	);

	await loadFonts({ families: getElementFontFamilies({ tracks: variant }) });

	const renderer = new CanvasRenderer({ width, height, fps });
	const files = new Map<string, Blob>();
	let usesEmpty = false;

	// Nền phía sau video
	let background: FastPlan["background"] = { kind: "none" };
	if (settings.background.type === "blur") {
		const intensity =
			settings.background.blurIntensity ?? DEFAULT_BACKGROUND_BLUR_INTENSITY;
		background = {
			kind: "blur",
			sigmaX: intensityToSigma({ intensity, resolution: width, reference: 1920 }),
			sigmaY: intensityToSigma({
				intensity,
				resolution: height,
				reference: 1080,
			}),
		};
	} else if (settings.background.color !== "transparent") {
		const bgScene = buildScene({
			canvasSize: settings.canvasSize,
			tracks: { main: emptyMain(variant), overlay: [], audio: [] },
			mediaAssets: renderAssets,
			duration: durationTicks,
			background: settings.background,
		});
		files.set("bg.png", await renderOpaque({ renderer, scene: bgScene, time: 0 }));
		background = { kind: "image", file: "bg.png" };
	}

	// Track chính: trong khoảng video mẫu để trống (ffmpeg đặt video vào),
	// ngoài khoảng đó (intro/outro trên track chính) vẽ nguyên khung cùng nền.
	const videoStart = mainVideo.startTime;
	const videoEnd = mainVideo.startTime + mainVideo.duration;
	const mainScene = buildScene({
		canvasSize: settings.canvasSize,
		tracks: { main: variant.main, overlay: [], audio: [] },
		mediaAssets: renderAssets,
		duration: durationTicks,
		background: settings.background,
	});
	const basePlates: FastPlate[] = [];
	const mainCuts = cutPoints({
		elements: variant.main.hidden ? [] : variant.main.elements.filter((e) => !isHidden(e)),
		extra: [videoStart, videoEnd],
		duration: durationTicks,
	});
	for (let i = 0; i + 1 < mainCuts.length; i++) {
		checkCancelled();
		const [start, end] = [mainCuts[i], mainCuts[i + 1]];
		if (end <= start) continue;
		if (start >= videoStart && end <= videoEnd) {
			pushPlate({ plates: basePlates, file: "empty", ticks: end - start });
			continue;
		}
		const name = `m${i}.png`;
		files.set(
			name,
			await renderOpaque({ renderer, scene: mainScene, time: Math.floor((start + end) / 2) }),
		);
		pushPlate({ plates: basePlates, file: name, ticks: end - start });
	}
	const hasBase = basePlates.some((plate) => plate.file !== "empty");
	if (hasBase && basePlates.some((plate) => plate.file === "empty")) usesEmpty = true;

	// Các lớp phía trên: nhóm ảnh phủ do OpenCut vẽ, video phủ do ffmpeg ghép
	const layers: FastLayer[] = [];
	const specs = splitLayers({ overlay: variant.overlay });
	for (const [k, spec] of specs.entries()) {
		checkCancelled();
		if (spec.kind === "wave") {
			const placed = placeWave({ element: spec.element, width, height, durationTicks });
			if (!placed) continue;
			const { style, taper, ...wave } = placed;
			const remap = buildRemapFiles(
				buildWaveMap({ style, width: wave.w, height: wave.h, cols: wave.cols, taper }),
			);
			files.set(`wave${k}_x.pgm`, remap.x);
			files.set(`wave${k}_y.pgm`, remap.y);
			const look = readAudioWaveParams(spec.element.params as Record<string, unknown>);
			const fillCanvas = new OffscreenCanvas(wave.w, wave.h);
			const fillCtx = fillCanvas.getContext("2d");
			if (!fillCtx) throw new Error("Không tạo được canvas 2D");
			paintWaveFill({
				ctx: fillCtx,
				width: wave.w,
				height: wave.h,
				mode: look.colorMode,
				color: look.color,
				color2: look.color2,
				style,
			});
			files.set(`wave${k}_fill.png`, await canvasToPng(fillCanvas));
			layers.push({
				...wave,
				xmap: `wave${k}_x.pgm`,
				ymap: `wave${k}_y.pgm`,
				fill: `wave${k}_fill.png`,
			});
			continue;
		}
		if (spec.kind === "video") {
			const element = spec.element;
			const media = baseAssets.find((m) => m.id === element.mediaId);
			if (!media) throw new Error(`Thiếu media của video phủ “${element.name}”`);
			if (!media.width || !media.height) {
				throw new Error(`Không đọc được kích thước video phủ “${element.name}”`);
			}
			const start = toSeconds(element.startTime);
			const end = Math.min(toSeconds(element.startTime + element.duration), toSeconds(durationTicks));
			if (end <= start) continue;
			layers.push({
				kind: "video",
				path: await resolveMediaPath(media),
				start,
				duration: end - start,
				trimStart: toSeconds(element.trimStart),
				...placeVideo({
					element,
					mediaWidth: media.width,
					mediaHeight: media.height,
					width,
					height,
				}),
			});
			continue;
		}
		const scene = buildScene({
			canvasSize: settings.canvasSize,
			tracks: { main: emptyMain(variant), overlay: spec.tracks, audio: [] },
			mediaAssets: renderAssets,
			duration: durationTicks,
			background: TRANSPARENT,
		});
		const cuts = cutPoints({
			elements: spec.tracks.flatMap((track): TimelineElement[] => track.elements).filter((e) => !isHidden(e)),
			extra: [],
			duration: durationTicks,
		});
		const plates: FastPlate[] = [];
		for (let i = 0; i + 1 < cuts.length; i++) {
			checkCancelled();
			const [start, end] = [cuts[i], cuts[i + 1]];
			if (end <= start) continue;
			const plate = await renderTransparent({
				renderer,
				scene,
				time: Math.floor((start + end) / 2),
			});
			const name = `l${k}_${i}.png`;
			if (plate) files.set(name, plate);
			pushPlate({ plates, file: plate ? name : "empty", ticks: end - start });
		}
		if (!plates.some((plate) => plate.file !== "empty")) continue;
		if (plates.some((plate) => plate.file === "empty")) usesEmpty = true;
		layers.push({ kind: "plates", plates });
	}

	// Âm thanh: tiếng của video mới do ffmpeg lấy thẳng từ file,
	// các âm thanh khác (nhạc nền, tiếng video phủ...) được OpenCut trộn sẵn thành WAV.
	let audio: FastPlan["audio"] = null;
	if (options.includeAudio) {
		const videoVolume =
			video.hasAudio &&
			!variant.main.muted &&
			isSourceAudioEnabled({ element: mainVideo })
				? resolveEffectiveAudioGain({ element: mainVideo, localTime: 0 })
				: null;
		const extraBuffer = await createTimelineAudioBuffer({
			tracks: {
				...variant,
				main: {
					...variant.main,
					elements: variant.main.elements.filter(
						(element) => element.id !== mainVideo.id,
					),
				},
			},
			mediaAssets: baseAssets,
			duration: durationTicks,
		});
		if (extraBuffer) files.set("extra.wav", encodeWav({ buffer: extraBuffer }));
		if (videoVolume !== null || extraBuffer) {
			audio = { videoVolume, extra: extraBuffer ? "extra.wav" : null };
		}
	}

	if (usesEmpty) {
		const empty = new OffscreenCanvas(width, height);
		empty.getContext("2d"); // canvas chưa có context thì không xuất ảnh được
		files.set("empty.png", await canvasToPng(empty));
	}
	for (const [name, blob] of files) {
		checkCancelled();
		await upload({ bridge, jobId, name, blob });
	}

	const withEmpty = (plates: FastPlate[]) =>
		plates.map((plate) => ({
			...plate,
			file: plate.file === "empty" ? "empty.png" : plate.file,
		}));

	return {
		title,
		folder,
		source: video.path,
		width,
		height,
		fps: [fps.numerator, fps.denominator],
		duration: toSeconds(durationTicks),
		quality: options.quality,
		video: {
			start: toSeconds(videoStart),
			duration: toSeconds(mainVideo.duration),
			trimStart: toSeconds(mainVideo.trimStart),
			...placeVideo({
				element: mainVideo,
				mediaWidth: video.width,
				mediaHeight: video.height,
				width,
				height,
			}),
		},
		background,
		plates: hasBase ? withEmpty(basePlates) : [],
		layers: layers.map((layer) =>
			layer.kind === "plates" ? { ...layer, plates: withEmpty(layer.plates) } : layer,
		),
		audio,
	};
}

/**
 * Cách lấy đường dẫn media khi xuất từ OpenCut: tải file của project lên app một lần cho cả loạt.
 */
export function stagingResolver({ bridge }: { bridge: FastBridge }): MediaPathResolver {
	const key = generateUUID().replace(/-/g, "").slice(0, 16);
	const cache = new Map<string, Promise<string>>();
	return (asset) => {
		let pending = cache.get(asset.id);
		if (!pending) {
			pending = (async () => {
				const ext = (asset.file.name.match(/\.[A-Za-z0-9]{1,5}$/)?.[0] ?? ".mp4").toLowerCase();
				const name = `${asset.id.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40)}${ext}`;
				const bytes = new Uint8Array(await asset.file.arrayBuffer());
				let path = "";
				let offset = 0;
				do {
					const chunk = bytes.subarray(offset, offset + UPLOAD_CHUNK_BYTES);
					path = await bridge.fast_stage(key, name, toBase64(chunk), offset > 0);
					offset += UPLOAD_CHUNK_BYTES;
				} while (offset < bytes.length);
				return path;
			})();
			cache.set(asset.id, pending);
		}
		return pending;
	};
}

const POLL_MS = 400;

/**
 * Áp mẫu `context` cho các video bằng ffmpeg của app desktop.
 * OpenCut chuẩn bị lần lượt từng video (nhanh), app desktop xuất `parallel` video cùng lúc.
 */
export async function runFastBatchExport({
	context,
	bridge,
	items,
	folder,
	options,
	parallel,
	resolveMediaPath,
	onUpdate,
	isCancelled,
}: {
	context: TemplateContext;
	bridge: FastBridge;
	items: BatchItem[];
	folder: string;
	options: ExportOptions;
	parallel: number;
	resolveMediaPath: MediaPathResolver;
	onUpdate: ({ id, patch }: { id: string; patch: Partial<BatchItem> }) => void;
	isCancelled: (id?: string) => boolean;
}): Promise<void> {
	await bridge.fast_begin_batch(parallel);
	const running = new Map<string, string>(); // jobId -> item id
	let preparing = true;

	const poll = async () => {
		while (preparing || running.size > 0) {
			await new Promise((resolve) => setTimeout(resolve, POLL_MS));
			const toCancel = [...running].filter(([, id]) => isCancelled(id)).map(([jobId]) => jobId);
			if (toCancel.length) await bridge.fast_cancel(toCancel);
			if (running.size === 0) continue;
			const statuses = await bridge.fast_status([...running.keys()]);
			for (const [jobId, state] of Object.entries(statuses)) {
				const id = running.get(jobId);
				if (!id) continue;
				const outputName = state.output?.split(/[\\/]/).pop();
				if (state.status === "queued" || state.status === "processing") {
					onUpdate({
						id,
						patch: { status: "exporting", progress: state.progress, outputName },
					});
					continue;
				}
				running.delete(jobId);
				onUpdate({
					id,
					patch: {
						status: state.status,
						progress: state.status === "done" ? 1 : state.progress,
						error: state.error,
						outputName,
					},
				});
			}
		}
	};
	const polling = poll();

	try {
		for (const item of items) {
			if (isCancelled(item.id)) {
				onUpdate({ id: item.id, patch: { status: "cancelled" } });
				continue;
			}
			if (!item.video) continue;
			onUpdate({ id: item.id, patch: { status: "preparing", progress: 0 } });
			try {
				const jobId = await bridge.fast_create_job();
				const plan = await prepareJob({
					bridge,
					jobId,
					context,
					video: item.video,
					title: item.title.trim() || titleFromFileName({ name: item.name }),
					options,
					folder,
					resolveMediaPath,
					isCancelled: () => isCancelled(item.id),
				});
				await bridge.fast_start(jobId, plan);
				running.set(jobId, item.id);
				onUpdate({ id: item.id, patch: { status: "exporting", progress: 0 } });
			} catch (error) {
				const cancelled =
					error instanceof DOMException && error.name === "AbortError";
				onUpdate({
					id: item.id,
					patch: {
						status: cancelled ? "cancelled" : "error",
						error: cancelled
							? undefined
							: error instanceof Error
								? error.message
								: String(error),
					},
				});
			}
		}
	} finally {
		preparing = false;
		await polling;
	}
}
