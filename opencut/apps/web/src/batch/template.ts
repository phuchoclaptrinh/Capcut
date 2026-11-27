import type { MediaAsset } from "@/media/types";
import type { TProjectSettings } from "@/project/types";
import type { SceneTracks, VideoElement } from "@/timeline";
import { getElementFontFamilies } from "@/timeline/element-utils";
import type { TemplateContext } from "./fast";

/**
 * Mẫu OpenCut lưu trong app desktop (app/oc_templates/<id>/template.json).
 * Media (logo, ảnh, video phủ, nhạc...) nằm cạnh đó trong thư mục media/.
 */
export interface SavedTemplate {
	id: string;
	name: string;
	output_dir: string;
	project_id: string;
	project_name: string;
	settings: Pick<TProjectSettings, "fps" | "canvasSize" | "background">;
	tracks: SceneTracks;
	/** Thông tin media, `file` là tên file trong thư mục media/ của mẫu. */
	mediaAssets: SavedMediaAsset[];
	fontFamilies: string[];
	template_video_id: string;
	template_video_name: string;
	fast_incompatibility: string | null;
	/** Lớp chữ dùng làm tiêu đề (app chọn/tự nhận khi mẫu không có chữ {title}). */
	title_element_ids?: string[];
}

export type SavedMediaAsset = Omit<MediaAsset, "file" | "url" | "thumbnailUrl"> & {
	file: string;
	fileName: string;
	mimeType: string;
};

export interface TemplateSummary {
	id: string;
	name: string;
	output_dir: string;
	project_id: string;
	fast: boolean;
	fast_reason: string | null;
}

export interface TemplateBridge {
	tpl_begin: (projectId: string) => Promise<{ token: string; template: TemplateSummary | null }>;
	tpl_upload: (token: string, name: string, data: string, append: boolean) => Promise<void>;
	tpl_commit: (token: string, template: Omit<SavedTemplate, "id">) => Promise<TemplateSummary>;
	tpl_cancel: (token: string) => Promise<void>;
	tpl_pick_folder: (initial: string) => Promise<string | null>;
	tpl_default_folder: (name: string) => Promise<string>;
	tpl_list_for_project: (projectId: string) => Promise<TemplateSummary | null>;
}

const BRIDGE_METHODS = [
	"tpl_begin",
	"tpl_upload",
	"tpl_commit",
	"tpl_cancel",
	"tpl_pick_folder",
	"tpl_default_folder",
	"tpl_list_for_project",
] as const satisfies ReadonlyArray<keyof TemplateBridge>;

export function getTemplateBridge(): TemplateBridge | null {
	if (typeof window === "undefined") return null;
	const api = (window as Window & { pywebview?: { api?: Record<string, unknown> } })
		.pywebview?.api;
	if (!api || BRIDGE_METHODS.some((name) => typeof api[name] !== "function")) return null;
	return api as unknown as TemplateBridge;
}

const UPLOAD_CHUNK_BYTES = 2 * 1024 * 1024;

export function toBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return btoa(binary);
}

/** Media mà timeline thực sự dùng (trừ video mẫu, vì sẽ được thay bằng từng video). */
function usedMediaIds({
	tracks,
	templateVideo,
}: {
	tracks: SceneTracks;
	templateVideo: VideoElement;
}): Set<string> {
	const ids = new Set<string>();
	for (const track of [tracks.main, ...tracks.overlay, ...tracks.audio]) {
		for (const element of track.elements) {
			if (element.id === templateVideo.id) continue;
			if ("mediaId" in element && typeof element.mediaId === "string") {
				ids.add(element.mediaId);
			}
		}
	}
	return ids;
}

function safeFileName({ asset }: { asset: MediaAsset }): string {
	const ext = (asset.file.name.match(/\.[A-Za-z0-9]{1,5}$/)?.[0] ?? "").toLowerCase();
	return `${asset.id.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 60) || "media"}${ext}`;
}

export async function saveTemplate({
	bridge,
	projectId,
	projectName,
	name,
	outputDir,
	settings,
	tracks,
	mediaAssets,
	templateVideo,
	fastIncompatibility,
	onProgress,
}: {
	bridge: TemplateBridge;
	projectId: string;
	projectName: string;
	name: string;
	outputDir: string;
	settings: TProjectSettings;
	tracks: SceneTracks;
	mediaAssets: MediaAsset[];
	templateVideo: VideoElement;
	fastIncompatibility: string | null;
	onProgress: ({ progress, step }: { progress: number; step: string }) => void;
}): Promise<TemplateSummary> {
	const ids = usedMediaIds({ tracks, templateVideo });
	const assets = mediaAssets.filter((asset) => ids.has(asset.id));
	const missing = [...ids].filter((id) => !mediaAssets.some((asset) => asset.id === id));
	if (missing.length) throw new Error("Project thiếu file media, hãy mở lại project rồi thử lại");

	const { token } = await bridge.tpl_begin(projectId);
	try {
		const total = assets.reduce((n, asset) => n + asset.file.size, 0) || 1;
		let done = 0;
		const saved: SavedMediaAsset[] = [];
		for (const asset of assets) {
			onProgress({ progress: done / total, step: `Đang lưu ${asset.name}…` });
			const fileName = safeFileName({ asset });
			const bytes = new Uint8Array(await asset.file.arrayBuffer());
			let offset = 0;
			do {
				const chunk = bytes.subarray(offset, offset + UPLOAD_CHUNK_BYTES);
				await bridge.tpl_upload(token, fileName, toBase64(chunk), offset > 0);
				offset += UPLOAD_CHUNK_BYTES;
				onProgress({
					progress: (done + Math.min(offset, bytes.length)) / total,
					step: `Đang lưu ${asset.name}…`,
				});
			} while (offset < bytes.length);
			done += bytes.length;
			const { file, url: _url, thumbnailUrl: _thumb, ...meta } = asset;
			saved.push({ ...meta, file: fileName, fileName: file.name, mimeType: file.type });
		}
		onProgress({ progress: 1, step: "Đang hoàn tất…" });
		return await bridge.tpl_commit(token, {
			name,
			output_dir: outputDir,
			project_id: projectId,
			project_name: projectName,
			settings: {
				fps: settings.fps,
				canvasSize: settings.canvasSize,
				background: settings.background,
			},
			tracks,
			mediaAssets: saved,
			fontFamilies: getElementFontFamilies({ tracks }),
			template_video_id: templateVideo.id,
			template_video_name: templateVideo.name,
			fast_incompatibility: fastIncompatibility,
		});
	} catch (error) {
		await bridge.tpl_cancel(token).catch(() => {});
		throw error;
	}
}

/** Nạp lại mẫu đã lưu: tải file media qua server của app thành File để OpenCut dùng như bình thường. */
export async function loadTemplateContext({
	template,
	mediaUrls,
}: {
	template: SavedTemplate;
	mediaUrls: Record<string, string>;
}): Promise<TemplateContext> {
	const mediaAssets: MediaAsset[] = await Promise.all(
		template.mediaAssets.map(async (saved) => {
			const url = mediaUrls[saved.id];
			if (!url) throw new Error(`Thiếu file media ${saved.name}`);
			const response = await fetch(url);
			if (!response.ok) throw new Error(`Không tải được media ${saved.name}`);
			const blob = await response.blob();
			const file = new File([blob], saved.fileName || saved.file, {
				type: saved.mimeType || blob.type,
			});
			const { file: _name, fileName: _fileName, mimeType: _mime, ...meta } = saved;
			return { ...meta, file, url: URL.createObjectURL(file) } as MediaAsset;
		}),
	);
	return {
		tracks: template.tracks,
		settings: template.settings,
		mediaAssets,
		titleElementIds: template.title_element_ids,
	};
}
