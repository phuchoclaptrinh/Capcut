"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ClipboardList, FolderOpen, Layers, Plus, X, Zap } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Textarea } from "@/components/ui/textarea";
import { useEditor } from "@/editor/use-editor";
import {
	EXPORT_FORMAT_VALUES,
	EXPORT_QUALITY_VALUES,
	isExportFormat,
	isExportQuality,
	type ExportFormat,
	type ExportQuality,
} from "@/export";
import { DEFAULT_EXPORT_OPTIONS } from "@/export/defaults";
import {
	getFastBridge,
	getFastIncompatibility,
	runFastBatchExport,
	stagingResolver,
} from "@/batch/fast";
import { MAX_CONCURRENCY, runBatchExport, type BatchItem } from "@/batch/run";
import {
	findTemplateVideo,
	TITLE_PLACEHOLDER,
	titleFromFileName,
} from "@/batch/variant";
import { generateUUID } from "@/utils/id";
import { cn } from "@/utils/ui";

const QUALITY_LABELS: Record<ExportQuality, string> = {
	low: "Thấp",
	medium: "Vừa",
	high: "Cao",
	very_high: "Rất cao",
};

const CONCURRENCY_VALUES = Array.from(
	{ length: MAX_CONCURRENCY },
	(_, i) => i + 1,
);
const DEFAULT_CONCURRENCY = 2;
/** ffmpeg mã hoá bằng GPU nhanh nhất khi chạy khoảng 3 video cùng lúc. */
const DEFAULT_FAST_CONCURRENCY = 3;

const STATUS_LABELS: Record<BatchItem["status"], string> = {
	queued: "Đang chờ",
	preparing: "Đang đọc video",
	exporting: "Đang xuất",
	done: "Xong",
	error: "Lỗi",
	cancelled: "Đã huỷ",
};

const VIDEO_PICKER_TYPES = [
	{
		description: "Video",
		accept: { "video/*": [".mp4", ".mov", ".webm", ".mkv", ".m4v"] },
	},
];

export function BatchExportButton() {
	const [isOpen, setIsOpen] = useState(false);
	const hasProject = useEditor((e) => !!e.project.getActiveOrNull());

	return (
		<>
			<Button
				variant="outline"
				size="sm"
				className="h-8 gap-1.5"
				disabled={!hasProject}
				onClick={() => setIsOpen(true)}
				title="Dùng project này làm mẫu để xuất nhiều video cùng lúc"
			>
				<Layers className="size-3.5" />
				Xuất hàng loạt
			</Button>
			{hasProject && (
				<BatchExportDialog isOpen={isOpen} onOpenChange={setIsOpen} />
			)}
		</>
	);
}

function BatchExportDialog({
	isOpen,
	onOpenChange,
}: {
	isOpen: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const editor = useEditor();
	const templateVideo = useEditor((e) =>
		findTemplateVideo({ tracks: e.scenes.getActiveScene().tracks }),
	);
	const activeProject = useEditor((e) => e.project.getActive());
	const fastIncompatibility = useEditor((e) =>
		getFastIncompatibility({ tracks: e.scenes.getActiveScene().tracks }),
	);
	const fastBridge = useMemo(() => (isOpen ? getFastBridge() : null), [isOpen]);
	const canUseFast = !!fastBridge && !fastIncompatibility;
	const [preferFast, setPreferFast] = useState(true);
	const useFast = canUseFast && preferFast;
	const [encoder, setEncoder] = useState<string | null>(null);
	const [items, setItems] = useState<BatchItem[]>([]);
	const [directory, setDirectory] = useState<FileSystemDirectoryHandle | null>(
		null,
	);
	const [folder, setFolder] = useState<string | null>(null);
	const [format, setFormat] = useState<ExportFormat>(
		DEFAULT_EXPORT_OPTIONS.format,
	);
	const [quality, setQuality] = useState<ExportQuality>(
		DEFAULT_EXPORT_OPTIONS.quality,
	);
	const [includeAudio, setIncludeAudio] = useState<boolean>(
		DEFAULT_EXPORT_OPTIONS.includeAudio ?? true,
	);
	const [concurrency, setConcurrency] = useState(DEFAULT_CONCURRENCY);
	const [isRunning, setIsRunning] = useState(false);
	const cancelRef = useRef(false);
	const fileInputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		if (!fastBridge) return;
		fastBridge
			.fast_info()
			.then((info) => setEncoder(info.encoder))
			.catch(() => setEncoder(null));
	}, [fastBridge]);

	// Hai chế độ chọn video/thư mục theo hai cách khác nhau nên đổi chế độ thì chọn lại
	useEffect(() => {
		setItems([]);
		setDirectory(null);
		setFolder(null);
		setConcurrency(useFast ? DEFAULT_FAST_CONCURRENCY : DEFAULT_CONCURRENCY);
	}, [useFast]);

	const [titleList, setTitleList] = useState<string | null>(null);

	const appendItems = (
		next: Omit<BatchItem, "id" | "status" | "progress" | "title">[],
	) =>
		setItems((prev) => [
			...prev.filter((item) => item.status === "queued"),
			...next.map((item) => ({
				...item,
				title: titleFromFileName({ name: item.name }),
				id: generateUUID(),
				status: "queued" as const,
				progress: 0,
			})),
		]);

	const addFiles = (files: File[]) =>
		appendItems(
			files
				.filter(
					(file) =>
						file.type.startsWith("video/") ||
						/\.(mp4|mov|webm|mkv|m4v)$/i.test(file.name),
				)
				.map((file) => ({ name: file.name, file })),
		);

	const pickVideos = async () => {
		if (useFast && fastBridge) {
			try {
				const videos = await fastBridge.fast_pick_videos();
				appendItems(videos.map((video) => ({ name: video.name, video })));
			} catch (error) {
				toast.error("Không đọc được video", {
					description: error instanceof Error ? error.message : String(error),
				});
			}
			return;
		}
		if (!window.showOpenFilePicker) {
			fileInputRef.current?.click();
			return;
		}
		try {
			const handles = await window.showOpenFilePicker({
				multiple: true,
				types: VIDEO_PICKER_TYPES,
			});
			addFiles(await Promise.all(handles.map((handle) => handle.getFile())));
		} catch {
			// người dùng đóng hộp thoại
		}
	};

	const pickDirectory = async () => {
		if (useFast && fastBridge) {
			const picked = await fastBridge.fast_pick_folder();
			if (picked) setFolder(picked);
			return;
		}
		if (!window.showDirectoryPicker) {
			toast.error("Trình duyệt này không hỗ trợ chọn thư mục để lưu");
			return;
		}
		try {
			setDirectory(await window.showDirectoryPicker({ mode: "readwrite" }));
		} catch {
			// người dùng đóng hộp thoại
		}
	};

	const update = ({ id, patch }: { id: string; patch: Partial<BatchItem> }) =>
		setItems((prev) =>
			prev.map((item) => (item.id === id ? { ...item, ...patch } : item)),
		);

	const setTitle = ({ id, title }: { id: string; title: string }) =>
		update({ id, patch: { title } });

	/** Dán danh sách tiêu đề: dòng thứ n cho video chờ xuất thứ n, dòng trống giữ nguyên. */
	const applyTitleList = () => {
		const lines = (titleList ?? "").split(/\r?\n/);
		let n = 0;
		setItems((prev) =>
			prev.map((item) => {
				if (item.status !== "queued") return item;
				const line = lines[n++]?.trim();
				return line ? { ...item, title: line } : item;
			}),
		);
		setTitleList(null);
	};

	const openTitleList = () =>
		setTitleList(
			items
				.filter((item) => item.status === "queued")
				.map((item) => item.title)
				.join("\n"),
		);

	const destinationName = useFast
		? folder
		: (directory?.name ?? null);

	const start = async () => {
		if (!destinationName || !activeProject) return;
		const queued = items.filter((item) => item.status === "queued");
		const options = {
			format: useFast ? ("mp4" as const) : format,
			quality,
			fps: activeProject.settings.fps,
			includeAudio,
		};
		cancelRef.current = false;
		setIsRunning(true);
		try {
			if (useFast && fastBridge && folder) {
				await runFastBatchExport({
					context: {
						tracks: editor.scenes.getActiveScene().tracks,
						settings: activeProject.settings,
						mediaAssets: editor.media.getAssets(),
					},
					resolveMediaPath: stagingResolver({ bridge: fastBridge }),
					bridge: fastBridge,
					items: queued,
					folder,
					options,
					parallel: concurrency,
					onUpdate: update,
					isCancelled: () => cancelRef.current,
				});
			} else if (directory) {
				await runBatchExport({
					editor,
					items: queued,
					directory,
					options,
					concurrency,
					onUpdate: update,
					isCancelled: () => cancelRef.current,
				});
			}
			if (!cancelRef.current)
				toast.success(`Đã xuất xong vào thư mục “${destinationName}”`);
		} catch (error) {
			toast.error("Xuất hàng loạt thất bại", {
				description: error instanceof Error ? error.message : String(error),
			});
		} finally {
			setIsRunning(false);
		}
	};

	const queuedCount = items.filter((item) => item.status === "queued").length;

	return (
		<Dialog
			open={isOpen}
			onOpenChange={(open) => !isRunning && onOpenChange(open)}
		>
			<DialogContent className="max-w-xl">
				<DialogHeader>
					<DialogTitle>Xuất hàng loạt</DialogTitle>
				</DialogHeader>

				<DialogBody className="gap-4">
					{templateVideo ? (
						<p className="text-muted-foreground text-sm">
							Project này là <b>mẫu</b>. Video <b>{templateVideo.name}</b> trên
							track chính sẽ được thay bằng từng video bạn chọn; chữ, logo, hiệu
							ứng kéo dài tới hết video sẽ tự co giãn theo. Chữ có{" "}
							<code>{TITLE_PLACEHOLDER}</code> sẽ thành tiêu đề của từng video
							(sửa được bên dưới), tiêu đề cũng là tên file xuất ra.
						</p>
					) : (
						<p className="text-destructive text-sm">
							Project chưa có video nào trên track chính. Hãy thêm một video mẫu
							(video này sẽ được thay bằng từng video bạn chọn).
						</p>
					)}

					{fastBridge && templateVideo && (
						<div className="flex flex-col gap-1 rounded-md border p-3">
							<div className="flex items-center gap-2">
								<Checkbox
									id="batch-fast"
									checked={useFast}
									onCheckedChange={(checked) => setPreferFast(!!checked)}
									disabled={isRunning || !canUseFast}
								/>
								<Label htmlFor="batch-fast" className="flex items-center gap-1">
									<Zap className="size-3.5" /> Xuất nhanh bằng ffmpeg
									{encoder && (
										<span className="text-muted-foreground font-normal">
											({encoder})
										</span>
									)}
								</Label>
							</div>
							<p className="text-muted-foreground text-xs">
								{canUseFast
									? "Nhanh hơn khoảng 2 lần. Chữ, logo, ảnh do OpenCut vẽ; video được ghép và mã hoá bằng GPU. Chỉ xuất MP4."
									: `Không dùng được cho project này: ${fastIncompatibility} Sẽ xuất bằng OpenCut.`}
							</p>
						</div>
					)}

					<div className="flex flex-col gap-2">
						<div className="flex items-center justify-between">
							<Label>Video cần xuất ({items.length})</Label>
							<div className="flex gap-2">
								<Button
									variant="outline"
									size="sm"
									onClick={pickVideos}
									disabled={isRunning}
								>
									<Plus className="size-3.5" /> Chọn video…
								</Button>
								{!isRunning && queuedCount > 0 && (
									<Button
										variant="outline"
										size="sm"
										onClick={openTitleList}
										title="Dán nhiều tiêu đề, mỗi dòng một video"
									>
										<ClipboardList className="size-3.5" /> Dán tiêu đề
									</Button>
								)}
								{!isRunning && items.length > 0 && (
									<Button
										variant="ghost"
										size="sm"
										onClick={() => setItems([])}
									>
										Xoá hết
									</Button>
								)}
							</div>
							<input
								ref={fileInputRef}
								type="file"
								accept="video/*"
								multiple
								hidden
								onChange={(e) => {
									addFiles(Array.from(e.target.files ?? []));
									e.target.value = "";
								}}
							/>
						</div>
						{titleList !== null && (
							<div className="flex flex-col gap-2 rounded-md border p-2">
								<p className="text-muted-foreground text-xs">
									Mỗi dòng là tiêu đề của một video, theo đúng thứ tự trong danh
									sách ({queuedCount} video). Dòng trống thì giữ tiêu đề cũ.
								</p>
								<Textarea
									value={titleList}
									onChange={(e) => setTitleList(e.target.value)}
									rows={Math.min(8, Math.max(3, queuedCount))}
									className="resize-y font-mono text-xs"
									autoFocus
								/>
								<div className="flex justify-end gap-2">
									<Button
										variant="ghost"
										size="sm"
										onClick={() => setTitleList(null)}
									>
										Huỷ
									</Button>
									<Button size="sm" onClick={applyTitleList}>
										Áp dụng
									</Button>
								</div>
							</div>
						)}
						<div className="flex max-h-80 flex-col gap-1 overflow-y-auto rounded-md border p-1">
							{items.length === 0 && (
								<p className="text-muted-foreground p-3 text-center text-sm">
									Chưa chọn video nào. Có thể chọn nhiều file cùng lúc (giữ
									Ctrl/Shift).
								</p>
							)}
							{items.map((item) => (
								<div
									key={item.id}
									className="flex flex-col gap-1 rounded px-2 py-1.5 hover:bg-accent/50"
								>
									<div className="flex items-center gap-2 text-sm">
										<span
											className="min-w-0 flex-1 truncate"
											title={item.video?.path ?? item.name}
										>
											{item.name}
										</span>
										<span
											className={cn(
												"shrink-0 text-xs",
												item.status === "error"
													? "text-destructive"
													: "text-muted-foreground",
												item.status === "done" && "text-constructive",
											)}
										>
											{STATUS_LABELS[item.status]}
											{item.status === "exporting" &&
												` ${Math.round(item.progress * 100)}%`}
										</span>
										{item.status === "queued" && !isRunning && (
											<button
												type="button"
												className="text-muted-foreground hover:text-foreground"
												onClick={() =>
													setItems((prev) =>
														prev.filter((i) => i.id !== item.id),
													)
												}
												aria-label="Bỏ video này"
											>
												<X className="size-3.5" />
											</button>
										)}
									</div>
									{item.status === "queued" && !isRunning ? (
										<Input
											value={item.title}
											onChange={(e) =>
												setTitle({ id: item.id, title: e.target.value })
											}
											placeholder={titleFromFileName({ name: item.name })}
											className="h-7 text-xs"
											aria-label={`Tiêu đề cho ${item.name}`}
										/>
									) : (
										<p
											className="text-muted-foreground truncate text-xs"
											title={item.title}
										>
											Tiêu đề: {item.title || titleFromFileName({ name: item.name })}
										</p>
									)}
									{(item.status === "exporting" ||
										item.status === "preparing") && (
										<Progress value={item.progress * 100} className="h-1" />
									)}
									{item.error && (
										<p className="text-destructive text-xs">{item.error}</p>
									)}
									{item.status === "done" && item.outputName && (
										<p className="text-muted-foreground text-xs">
											→ {item.outputName}
										</p>
									)}
								</div>
							))}
						</div>
					</div>

					<div className="flex items-center gap-2">
						<Label className="shrink-0">Lưu vào</Label>
						<span
							className="text-muted-foreground min-w-0 flex-1 truncate text-sm"
							title={destinationName ?? undefined}
						>
							{destinationName ?? "Chưa chọn thư mục"}
						</span>
						<Button
							variant="outline"
							size="sm"
							onClick={pickDirectory}
							disabled={isRunning}
						>
							<FolderOpen className="size-3.5" /> Chọn thư mục…
						</Button>
					</div>

					<div className="flex flex-wrap gap-x-6 gap-y-3">
						<div className={cn("flex flex-col gap-2", useFast && "hidden")}>
							<Label>Định dạng</Label>
							<RadioGroup
								value={format}
								onValueChange={(v) => isExportFormat(v) && setFormat(v)}
								className="flex gap-3"
								disabled={isRunning}
							>
								{EXPORT_FORMAT_VALUES.map((value) => (
									<div key={value} className="flex items-center gap-1.5">
										<RadioGroupItem value={value} id={`batch-${value}`} />
										<Label htmlFor={`batch-${value}`}>
											{value.toUpperCase()}
										</Label>
									</div>
								))}
							</RadioGroup>
						</div>
						<div className="flex flex-col gap-2">
							<Label>Chất lượng</Label>
							<RadioGroup
								value={quality}
								onValueChange={(v) => isExportQuality(v) && setQuality(v)}
								className="flex gap-3"
								disabled={isRunning}
							>
								{EXPORT_QUALITY_VALUES.map((value) => (
									<div key={value} className="flex items-center gap-1.5">
										<RadioGroupItem value={value} id={`batch-q-${value}`} />
										<Label htmlFor={`batch-q-${value}`}>
											{QUALITY_LABELS[value]}
										</Label>
									</div>
								))}
							</RadioGroup>
						</div>
						<div className="flex items-center gap-2 self-end">
							<Checkbox
								id="batch-audio"
								checked={includeAudio}
								onCheckedChange={(checked) => setIncludeAudio(!!checked)}
								disabled={isRunning}
							/>
							<Label htmlFor="batch-audio">Kèm âm thanh</Label>
						</div>
						<div className="flex flex-col gap-2">
							<Label>Xuất cùng lúc</Label>
							<RadioGroup
								value={String(concurrency)}
								onValueChange={(v) => setConcurrency(Number(v))}
								className="flex gap-3"
								disabled={isRunning}
							>
								{CONCURRENCY_VALUES.map((value) => (
									<div key={value} className="flex items-center gap-1.5">
										<RadioGroupItem
											value={String(value)}
											id={`batch-c-${value}`}
										/>
										<Label htmlFor={`batch-c-${value}`}>{value} video</Label>
									</div>
								))}
							</RadioGroup>
						</div>
					</div>
				</DialogBody>

				<DialogFooter>
					{isRunning ? (
						<Button
							variant="outline"
							onClick={() => (cancelRef.current = true)}
						>
							Huỷ
						</Button>
					) : (
						<Button variant="outline" onClick={() => onOpenChange(false)}>
							Đóng
						</Button>
					)}
					<Button
						onClick={start}
						disabled={
							isRunning ||
							!templateVideo ||
							!destinationName ||
							queuedCount === 0
						}
					>
						{isRunning ? "Đang xuất…" : `Xuất ${queuedCount} video`}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
