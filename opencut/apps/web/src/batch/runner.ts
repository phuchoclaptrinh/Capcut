import type { StreamTargetChunk } from "mediabunny";
import type { ExportOptions } from "@/export";
import { getExportFileExtension } from "@/export";
import { loadFonts } from "@/fonts/google-fonts";
import type { MediaAsset } from "@/media/types";
import { exportTimeline } from "@/services/renderer/timeline-export";
import { videoCache } from "@/services/video-cache/service";
import { getElementFontFamilies } from "@/timeline/element-utils";
import {
	getFastBridge,
	getFastIncompatibility,
	runFastBatchExport,
	type FastVideo,
	type TemplateContext,
} from "./fast";
import { readAsset, type BatchItem } from "./run";
import { loadTemplateContext, toBase64, type SavedTemplate } from "./template";
import {
	buildBatchVariant,
	fileNameFromTitle,
	findTemplateVideo,
	titleFromFileName,
} from "./variant";

/**
 * Áp mẫu cho một lượt video, chạy trong cửa sổ OpenCut ẩn do app desktop mở (trang /batch-runner).
 * Mẫu xuất nhanh được thì dùng ffmpeg; mẫu có chuyển động/hiệu ứng thì OpenCut tự dựng từng khung.
 */

interface RunnerItem extends FastVideo {
	id: string;
	title: string;
	/** Địa chỉ tải video nguồn qua server của app (cho đường xuất bằng OpenCut). */
	url: string;
}

export interface RunnerInfo {
	run_id: string;
	template: SavedTemplate;
	media_urls: Record<string, string>;
	media_paths: Record<string, string>;
	items: RunnerItem[];
	output_dir: string;
	quality: ExportOptions["quality"];
}

export interface RunnerBridge {
	runner_get: () => Promise<RunnerInfo>;
	runner_update: (jobId: string, patch: Partial<BatchItem> & { output?: string }) => Promise<void>;
	runner_cancelled: () => Promise<string[]>;
	runner_open_output: (
		jobId: string,
		title: string,
		ext: string,
	) => Promise<{ handle: string; name: string; path: string }>;
	runner_write: (handle: string, data: string, position: number) => Promise<void>;
	runner_close: (handle: string, ok: boolean) => Promise<void>;
	runner_finished: () => Promise<void>;
}

export function getRunnerBridge(): RunnerBridge | null {
	const api = (window as Window & { pywebview?: { api?: Record<string, unknown> } })
		.pywebview?.api;
	if (!api || typeof api.runner_get !== "function") return null;
	return api as unknown as RunnerBridge;
}

/** Song song khi xuất nhanh: ffmpeg mã hoá bằng GPU nhanh nhất khoảng 3 video cùng lúc. */
const FAST_PARALLEL = 3;
const FLUSH_BYTES = 4 * 1024 * 1024;

/**
 * Luồng ghi gửi dữ liệu video sang app (app ghi vào file thật).
 * Gộp các đoạn ghi liền nhau để giảm số lần gọi qua cầu nối.
 */
function bridgeStream({
	bridge,
	handle,
}: {
	bridge: RunnerBridge;
	handle: string;
}): WritableStream<StreamTargetChunk> {
	let buffer: Uint8Array[] = [];
	let bufferStart = 0;
	let bufferSize = 0;
	const flush = async () => {
		if (!bufferSize) return;
		const merged = new Uint8Array(bufferSize);
		let offset = 0;
		for (const part of buffer) {
			merged.set(part, offset);
			offset += part.length;
		}
		const position = bufferStart;
		buffer = [];
		bufferSize = 0;
		for (let i = 0; i < merged.length; i += FLUSH_BYTES) {
			await bridge.runner_write(handle, toBase64(merged.subarray(i, i + FLUSH_BYTES)), position + i);
		}
	};
	return new WritableStream<StreamTargetChunk>({
		async write(chunk) {
			if (bufferSize && chunk.position !== bufferStart + bufferSize) await flush();
			if (!bufferSize) bufferStart = chunk.position;
			buffer.push(chunk.data.slice());
			bufferSize += chunk.data.length;
			if (bufferSize >= FLUSH_BYTES) await flush();
		},
		close: flush,
	});
}

async function fetchSource({ item }: { item: RunnerItem }): Promise<File> {
	const response = await fetch(item.url);
	if (!response.ok) throw new Error(`Không đọc được video ${item.name}`);
	const blob = await response.blob();
	return new File([blob], item.name, { type: blob.type || "video/mp4" });
}

/** Mẫu có chuyển động/hiệu ứng: OpenCut dựng từng khung hình, lần lượt từng video. */
async function runSlowExport({
	bridge,
	context,
	items,
	options,
	onUpdate,
	isCancelled,
}: {
	bridge: RunnerBridge;
	context: TemplateContext;
	items: RunnerItem[];
	options: ExportOptions;
	onUpdate: ({ id, patch }: { id: string; patch: Partial<BatchItem> & { output?: string } }) => void;
	isCancelled: (id: string) => boolean;
}) {
	const templateVideo = findTemplateVideo({ tracks: context.tracks });
	if (!templateVideo) throw new Error("Mẫu không có video mẫu trên track chính");
	const extension = getExportFileExtension({ format: options.format });

	for (const item of items) {
		if (isCancelled(item.id)) {
			onUpdate({ id: item.id, patch: { status: "cancelled" } });
			continue;
		}
		let asset: MediaAsset | null = null;
		let handle: string | null = null;
		try {
			onUpdate({ id: item.id, patch: { status: "preparing", progress: 0 } });
			asset = await readAsset({ file: await fetchSource({ item }) });
			const title = item.title.trim() || titleFromFileName({ name: item.name });
			await loadFonts({ families: getElementFontFamilies({ tracks: context.tracks }) });
			const variant = buildBatchVariant({
				tracks: context.tracks,
				templateVideo,
				asset,
				title,
				trimStartSeconds: item.trimStart,
				titleElementIds: context.titleElementIds,
				canvasSize: context.settings.canvasSize,
			});
			await loadFonts({ families: getElementFontFamilies({ tracks: variant }) });
			const output = await bridge.runner_open_output(
				item.id,
				fileNameFromTitle({ title }),
				extension,
			);
			handle = output.handle;
			onUpdate({ id: item.id, patch: { status: "exporting", progress: 0, output: output.path } });
			const result = await exportTimeline({
				tracks: variant,
				mediaAssets: [...context.mediaAssets, asset],
				settings: context.settings,
				options,
				stream: bridgeStream({ bridge, handle }),
				onProgress: ({ progress }) => onUpdate({ id: item.id, patch: { progress } }),
				onCancel: () => isCancelled(item.id),
			});
			await bridge.runner_close(handle, result.success);
			handle = null;
			if (result.cancelled) {
				onUpdate({ id: item.id, patch: { status: "cancelled" } });
			} else if (!result.success) {
				throw new Error(result.error ?? "Xuất thất bại");
			} else {
				onUpdate({ id: item.id, patch: { status: "done", progress: 1 } });
			}
		} catch (error) {
			if (handle) await bridge.runner_close(handle, false).catch(() => {});
			onUpdate({
				id: item.id,
				patch: {
					status: "error",
					error: error instanceof Error ? error.message : String(error),
				},
			});
		} finally {
			if (asset) {
				videoCache.clearVideo({ mediaId: asset.id });
				if (asset.url) URL.revokeObjectURL(asset.url);
			}
		}
	}
}

/** Chạy cả lượt: nạp mẫu, chọn cách xuất, báo tiến độ về app. */
export async function runTemplateExport({
	bridge,
	onStatus,
}: {
	bridge: RunnerBridge;
	onStatus: (text: string) => void;
}): Promise<void> {
	const cancelled = new Set<string>();
	let polling = true;
	const pollCancel = (async () => {
		while (polling) {
			try {
				for (const id of await bridge.runner_cancelled()) cancelled.add(id);
			} catch {
				// cửa sổ sắp đóng
			}
			await new Promise((resolve) => setTimeout(resolve, 700));
		}
	})();

	// Tiến độ: gửi ngay khi đổi trạng thái, còn % thì tối đa 4 lần/giây mỗi video
	const lastSent = new Map<string, number>();
	const onUpdate = ({ id, patch }: { id: string; patch: Partial<BatchItem> & { output?: string } }) => {
		const now = performance.now();
		const onlyProgress = Object.keys(patch).every((key) => key === "progress");
		if (onlyProgress && now - (lastSent.get(id) ?? 0) < 250) return;
		lastSent.set(id, now);
		bridge.runner_update(id, patch).catch(() => {});
	};

	try {
		onStatus("Đang nạp mẫu…");
		const info = await bridge.runner_get();
		const context = await loadTemplateContext({
			template: info.template,
			mediaUrls: info.media_urls,
		});
		const options: ExportOptions = {
			format: "mp4",
			quality: info.quality,
			fps: context.settings.fps,
			includeAudio: true,
		};
		const fastBridge = getFastBridge();
		const fastReason = getFastIncompatibility({ tracks: context.tracks });
		const isCancelled = (id?: string) => (id ? cancelled.has(id) : false);

		if (!fastReason && fastBridge) {
			onStatus(`Đang áp mẫu “${info.template.name}” (xuất nhanh)…`);
			const items: BatchItem[] = info.items.map((item) => ({
				id: item.id,
				name: item.name,
				title: item.title,
				video: {
					path: item.path,
					name: item.name,
					duration: item.duration,
					width: item.width,
					height: item.height,
					hasAudio: item.hasAudio,
					trimStart: item.trimStart,
				},
				status: "queued",
				progress: 0,
			}));
			await runFastBatchExport({
				context,
				bridge: fastBridge,
				items,
				folder: info.output_dir,
				options,
				parallel: FAST_PARALLEL,
				resolveMediaPath: async (asset) => {
					const path = info.media_paths[asset.id];
					if (!path) throw new Error(`Thiếu file media ${asset.name}`);
					return path;
				},
				onUpdate,
				isCancelled,
			});
		} else {
			onStatus(`Đang áp mẫu “${info.template.name}” bằng OpenCut…`);
			await runSlowExport({
				bridge,
				context,
				items: info.items,
				options,
				onUpdate,
				isCancelled: (id) => cancelled.has(id),
			});
		}
		for (const asset of context.mediaAssets) {
			videoCache.clearVideo({ mediaId: asset.id });
			if (asset.url) URL.revokeObjectURL(asset.url);
		}
	} finally {
		polling = false;
		await pollCancel;
	}
}
