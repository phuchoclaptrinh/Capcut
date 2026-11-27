import type { MediaAsset } from "@/media/types";
import type { SceneTracks } from "@/timeline";

/**
 * Âm thanh cho nhãn dán "Sóng âm": bản trộn âm thanh của cả timeline, một kênh, 8000 Hz.
 *
 * Cách vẽ giống bộ lọc `showwaves` (mode=cline, draw=full) của ffmpeg để bản xuất nhanh trông như bản xem trước:
 * mỗi khung hiển thị một đoạn ngắn `cols × n` mẫu; mỗi cột là một vạch dọc đối xứng, cao bằng biên độ lớn nhất
 * của `n` mẫu trong cột (sau khi nhân độ nhạy, tối đa bằng chiều cao vùng sóng).
 */
export const WAVE_SAMPLE_RATE = 8000;
/** Số khung sóng mỗi giây (gần đúng) dùng để chọn số mẫu mỗi cột; không phụ thuộc fps của project. */
const WAVE_FRAME_RATE = 30;

let currentKey: string | null = null;
let samples: Float32Array | null = null;
let generation = 0;
let pending: Promise<void> = Promise.resolve();
let timer: ReturnType<typeof setTimeout> | null = null;
/** Lần dựng đang chờ (đếm ngược) bị thay bằng lần mới thì vẫn báo xong cho ai đang đợi. */
let releasePending: (() => void) | null = null;
let suppressed = false;

/** Số mẫu mỗi cột cho `cols` cột (giống tham số `n` của showwaves). */
export function waveSamplesPerColumn({ cols }: { cols: number }): number {
	return Math.max(1, Math.round(WAVE_SAMPLE_RATE / (WAVE_FRAME_RATE * cols)));
}

/** Chỉ số khung sóng tại thời điểm `time` (giây). */
export function waveFrameIndex({ time, cols }: { time: number; cols: number }): number {
	const window = waveSamplesPerColumn({ cols }) * cols;
	return Math.max(0, Math.floor((time * WAVE_SAMPLE_RATE) / window));
}

/** Biên độ (0–1) của từng cột tại thời điểm `time`; null nếu chưa có âm thanh. */
export function waveColumns({
	time,
	cols,
	gain,
}: {
	time: number;
	cols: number;
	gain: number;
}): Float32Array | null {
	const data = samples;
	if (!data) return null;
	const n = waveSamplesPerColumn({ cols });
	const start = waveFrameIndex({ time, cols }) * n * cols;
	const out = new Float32Array(cols);
	for (let c = 0; c < cols; c++) {
		let peak = 0;
		const from = start + c * n;
		const to = Math.min(data.length, from + n);
		for (let i = from; i < to; i++) {
			const v = Math.abs(data[i]);
			if (v > peak) peak = v;
		}
		out[c] = Math.min(1, peak * gain);
	}
	return out;
}

/** Mã thay đổi khi âm thanh hoặc chế độ vẽ đổi (để làm mới ảnh đã lưu tạm). */
export function waveStateToken(): string {
	return `${generation}:${suppressed ? 1 : 0}:${samples ? 1 : 0}`;
}

/** Xuất nhanh: chỉ vẽ khung nền, phần sóng do ffmpeg vẽ. */
export function setWaveSuppressed(value: boolean) {
	suppressed = value;
}

export function isWaveSuppressed(): boolean {
	return suppressed;
}

export function tracksHaveAudioWave({ tracks }: { tracks: SceneTracks }): boolean {
	return [tracks.main, ...tracks.overlay].some((track) =>
		track.elements.some(
			(element) => element.type === "graphic" && element.definitionId === AUDIO_WAVE_ID,
		),
	);
}

export const AUDIO_WAVE_ID = "audio-wave";

/** Khoá nhận diện phần âm thanh của timeline (bỏ qua vị trí, kích thước... không ảnh hưởng tiếng). */
export function waveAudioKey({
	tracks,
	mediaAssets,
	duration,
}: {
	tracks: SceneTracks;
	mediaAssets: MediaAsset[];
	duration: number;
}): string {
	const parts: unknown[] = [duration];
	for (const track of [tracks.main, ...tracks.overlay, ...tracks.audio]) {
		const t = track as { id: string; muted?: boolean; hidden?: boolean };
		parts.push([t.id, !!t.muted, !!t.hidden]);
		for (const element of track.elements) {
			if (element.type !== "video" && element.type !== "audio") continue;
			const e = element as unknown as Record<string, unknown>;
			const params = (e.params ?? {}) as Record<string, unknown>;
			const audioParams = Object.keys(params)
				.filter((key) => /volume|gain|mute|audio|pitch/i.test(key))
				.sort()
				.map((key) => [key, params[key]]);
			parts.push([
				e.id,
				e.mediaId ?? e.sourceUrl ?? null,
				e.startTime,
				e.duration,
				e.trimStart,
				e.trimEnd,
				e.muted ?? null,
				e.hidden ?? null,
				e.retime ?? null,
				e.isSourceAudioEnabled ?? null,
				audioParams,
				JSON.stringify(e.animations ?? null).length,
			]);
		}
	}
	parts.push(mediaAssets.map((asset) => asset.id).sort());
	return JSON.stringify(parts);
}

function toMono({ buffer }: { buffer: AudioBuffer }): Float32Array {
	const ratio = buffer.sampleRate / WAVE_SAMPLE_RATE;
	const length = Math.floor(buffer.length / ratio);
	const out = new Float32Array(length);
	const channels = Array.from({ length: buffer.numberOfChannels }, (_, c) =>
		buffer.getChannelData(c),
	);
	if (ratio <= 1.0001) {
		for (let i = 0; i < length; i++) {
			let sum = 0;
			for (const data of channels) sum += data[i];
			out[i] = sum / channels.length;
		}
		return out;
	}
	// Hạ tần số lấy mẫu: lấy mẫu cách quãng (giữ nguyên độ lớn đỉnh sóng như bộ đổi tần số của ffmpeg;
	// lấy trung bình sẽ làm đỉnh thấp đi và sóng nhỏ hơn bản xuất nhanh)
	for (let i = 0; i < length; i++) {
		const j = Math.min(buffer.length - 1, Math.floor(i * ratio));
		let sum = 0;
		for (const data of channels) sum += data[j];
		out[i] = sum / channels.length;
	}
	return out;
}

/** Dùng bản trộn âm thanh đã có sẵn (vd. lúc xuất video) thay vì dựng lại. */
export function provideWaveAudio({ key, buffer }: { key: string; buffer: AudioBuffer | null }) {
	if (timer) clearTimeout(timer);
	timer = null;
	releasePending?.();
	releasePending = null;
	generation++;
	currentKey = key;
	samples = buffer ? toMono({ buffer }) : new Float32Array(0);
	pending = Promise.resolve();
}

/** Dựng (nếu cần) âm thanh cho sóng của timeline này. Gọi nhiều lần với cùng timeline thì không làm lại. */
export function ensureWaveAudio({
	tracks,
	mediaAssets,
	duration,
	debounceMs = 0,
}: {
	tracks: SceneTracks;
	mediaAssets: MediaAsset[];
	duration: number;
	debounceMs?: number;
}): Promise<void> {
	const key = waveAudioKey({ tracks, mediaAssets, duration });
	if (key === currentKey) return pending;
	currentKey = key;
	const gen = ++generation;
	if (timer) clearTimeout(timer);
	timer = null;
	releasePending?.();
	pending = new Promise<void>((resolve) => {
		releasePending = resolve;
		const run = async () => {
			timer = null;
			try {
				const { createTimelineAudioBuffer } = await import("@/media/audio");
				const buffer = await createTimelineAudioBuffer({
					tracks,
					mediaAssets,
					duration,
					sampleRate: WAVE_SAMPLE_RATE,
				});
				if (gen === generation) {
					samples = buffer ? toMono({ buffer }) : new Float32Array(0);
					generation++;
				}
			} catch (error) {
				console.warn("Không dựng được âm thanh cho sóng âm", error);
				if (gen === generation) {
					samples = new Float32Array(0);
					generation++;
				}
			}
			resolve();
		};
		if (debounceMs > 0) timer = setTimeout(() => void run(), debounceMs);
		else void run();
	});
	return pending;
}

export function waitWaveAudio(): Promise<void> {
	return pending;
}
