"use client";

import { useEffect, useState } from "react";
import { BookmarkPlus, FolderOpen } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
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
import { useEditor } from "@/editor/use-editor";
import { getFastIncompatibility } from "@/batch/fast";
import { toPortableTracks } from "@/batch/protocol";
import { findTemplateVideo, TITLE_PLACEHOLDER } from "@/batch/variant";
import {
	getTemplateBridge,
	saveTemplate,
	type TemplateSummary,
} from "@/batch/template";

/**
 * Lưu project đang mở thành mẫu trong app desktop. Sau đó áp mẫu cho nhiều video
 * ngay trong app (tab Xuất hàng loạt), không cần mở OpenCut.
 */
export function SaveTemplateButton() {
	const [isOpen, setIsOpen] = useState(false);
	const hasProject = useEditor((e) => !!e.project.getActiveOrNull());
	const [bridgeReady, setBridgeReady] = useState(false);

	// window.pywebview.api được gắn sau khi trang tải xong
	useEffect(() => {
		const check = () => setBridgeReady(!!getTemplateBridge());
		check();
		window.addEventListener("pywebviewready", check);
		const timer = setInterval(check, 1000);
		return () => {
			window.removeEventListener("pywebviewready", check);
			clearInterval(timer);
		};
	}, []);

	if (!bridgeReady) return null;
	return (
		<>
			<Button
				size="sm"
				className="h-8 gap-1.5"
				disabled={!hasProject}
				onClick={() => setIsOpen(true)}
				title="Lưu project này làm mẫu rồi áp cho nhiều video ngay trong app"
			>
				<BookmarkPlus className="size-3.5" />
				Lưu làm mẫu
			</Button>
			{hasProject && isOpen && (
				<SaveTemplateDialog onOpenChange={setIsOpen} />
			)}
		</>
	);
}

function SaveTemplateDialog({
	onOpenChange,
}: {
	onOpenChange: (open: boolean) => void;
}) {
	const editor = useEditor();
	const project = useEditor((e) => e.project.getActive());
	const tracks = useEditor((e) => e.scenes.getActiveScene().tracks);
	const templateVideo = findTemplateVideo({ tracks });
	const fastReason = getFastIncompatibility({ tracks });
	const bridge = getTemplateBridge();

	const [existing, setExisting] = useState<TemplateSummary | null>(null);
	const [name, setName] = useState(project.metadata.name);
	const [folder, setFolder] = useState("");
	const [folderTouched, setFolderTouched] = useState(false);
	const [saving, setSaving] = useState(false);
	const [progress, setProgress] = useState(0);
	const [step, setStep] = useState("");
	const hasTitle = [...tracks.overlay, tracks.main].some((track) =>
		track.elements.some(
			(element) =>
				element.type === "text" &&
				typeof element.params.content === "string" &&
				element.params.content.includes(TITLE_PLACEHOLDER),
		),
	);

	// Project đã từng lưu làm mẫu: lấy lại tên và thư mục cũ
	useEffect(() => {
		if (!bridge) return;
		bridge
			.tpl_list_for_project(project.metadata.id)
			.then((t) => {
				if (!t) return;
				setExisting(t);
				setName(t.name);
				setFolder(t.output_dir);
				setFolderTouched(true);
			})
			.catch(() => {});
	}, [bridge, project.metadata.id]);

	// Thư mục xuất mặc định đi theo tên mẫu, tới khi người dùng tự chọn
	useEffect(() => {
		if (!bridge || folderTouched) return;
		const timer = setTimeout(() => {
			bridge
				.tpl_default_folder(name)
				.then(setFolder)
				.catch(() => {});
		}, 250);
		return () => clearTimeout(timer);
	}, [bridge, name, folderTouched]);

	const pickFolder = async () => {
		if (!bridge) return;
		const picked = await bridge.tpl_pick_folder(folder);
		if (picked) {
			setFolder(picked);
			setFolderTouched(true);
		}
	};

	const save = async () => {
		if (!bridge || !templateVideo) return;
		setSaving(true);
		setProgress(0);
		try {
			const summary = await saveTemplate({
				bridge,
				projectId: project.metadata.id,
				projectName: project.metadata.name,
				name: name.trim() || project.metadata.name,
				outputDir: folder,
				settings: project.settings,
				tracks: toPortableTracks({ tracks }),
				mediaAssets: editor.media.getAssets(),
				templateVideo,
				fastIncompatibility: fastReason,
				onProgress: ({ progress, step }) => {
					setProgress(progress);
					setStep(step);
				},
			});
			toast.success(`Đã lưu mẫu “${summary.name}”`, {
				description:
					"Vào app YT Downloader → tab Xuất hàng loạt để áp mẫu cho nhiều video.",
			});
			onOpenChange(false);
		} catch (error) {
			toast.error("Không lưu được mẫu", {
				description: error instanceof Error ? error.message : String(error),
			});
		} finally {
			setSaving(false);
		}
	};

	return (
		<Dialog open onOpenChange={(open) => !saving && onOpenChange(open)}>
			<DialogContent className="max-w-lg">
				<DialogHeader>
					<DialogTitle>{existing ? "Cập nhật mẫu" : "Lưu làm mẫu"}</DialogTitle>
				</DialogHeader>
				<DialogBody className="gap-4">
					{templateVideo ? (
						<p className="text-muted-foreground text-sm">
							Video <b>{templateVideo.name}</b> trên track chính là <b>video mẫu</b>: khi áp
							mẫu, nó được thay bằng từng video bạn chọn. Chữ, logo, ảnh, video phủ… giữ
							nguyên; lớp kéo dài tới hết video tự co giãn theo.{" "}
							{hasTitle ? (
								<>
									Chữ có <code>{TITLE_PLACEHOLDER}</code> sẽ thành tiêu đề từng video.
								</>
							) : (
								<>
									Mẹo: thêm chữ có <code>{TITLE_PLACEHOLDER}</code> để tự điền tiêu đề từng
									video.
								</>
							)}
						</p>
					) : (
						<p className="text-destructive text-sm">
							Project chưa có video nào trên track chính. Hãy thêm một video bất kỳ làm video
							mẫu (nó sẽ được thay bằng từng video khi áp mẫu).
						</p>
					)}

					<div className="flex flex-col gap-2">
						<Label htmlFor="tpl-name">Tên mẫu</Label>
						<Input
							id="tpl-name"
							value={name}
							onChange={(e) => setName(e.target.value)}
							disabled={saving}
							placeholder="Ví dụ: Reiko Takahashi"
						/>
					</div>

					<div className="flex flex-col gap-2">
						<Label>Thư mục xuất</Label>
						<div className="flex items-center gap-2">
							<span
								className="text-muted-foreground min-w-0 flex-1 truncate text-sm"
								title={folder}
							>
								{folder || "…"}
							</span>
							<Button
								variant="outline"
								size="sm"
								onClick={pickFolder}
								disabled={saving}
							>
								<FolderOpen className="size-3.5" /> Chọn…
							</Button>
						</div>
						<p className="text-muted-foreground text-xs">
							Video áp mẫu này sẽ vào đây. Nên trỏ tab Đăng Facebook của page tương ứng vào
							cùng thư mục.
						</p>
					</div>

					<p className="text-muted-foreground rounded-md border p-3 text-xs">
						{fastReason
							? `Mẫu này sẽ xuất bằng OpenCut (chậm hơn) vì: ${fastReason}`
							: "Mẫu này xuất nhanh: OpenCut vẽ chữ/logo/ảnh, ffmpeg ghép video và video phủ bằng GPU."}
					</p>

					{saving && (
						<div className="flex flex-col gap-1">
							<Progress value={progress * 100} className="h-1.5" />
							<span className="text-muted-foreground text-xs">{step}</span>
						</div>
					)}
				</DialogBody>
				<DialogFooter>
					<Button
						variant="outline"
						onClick={() => onOpenChange(false)}
						disabled={saving}
					>
						Huỷ
					</Button>
					<Button onClick={save} disabled={saving || !templateVideo || !folder}>
						{saving ? "Đang lưu…" : existing ? "Cập nhật mẫu" : "Lưu mẫu"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
