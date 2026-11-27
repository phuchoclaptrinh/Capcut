"use client";

import { useEffect, useState } from "react";
import { EditorCore } from "@/core";
import { initializeGpuRenderer } from "@/services/renderer/gpu-renderer";
import { getRunnerBridge, runTemplateExport } from "@/batch/runner";

/**
 * Cửa sổ OpenCut ẩn do app desktop mở để áp một mẫu cho nhiều video (xem batch/runner.ts).
 * Tự đóng khi xong (app đóng cửa sổ khi nhận runner_finished).
 */
export default function BatchRunnerPage() {
	const [status, setStatus] = useState("Đang khởi động…");

	useEffect(() => {
		let started = false;
		const start = async () => {
			const bridge = getRunnerBridge();
			if (!bridge || started) return;
			started = true;
			try {
				// EditorCore đăng ký các hiệu ứng/mask mà bộ dựng hình cần
				EditorCore.getInstance();
				await initializeGpuRenderer().catch(() => {});
				await runTemplateExport({ bridge, onStatus: setStatus });
				setStatus("Xong");
			} catch (error) {
				setStatus(`Lỗi: ${error instanceof Error ? error.message : String(error)}`);
				console.error(error);
			} finally {
				await bridge.runner_finished().catch(() => {});
			}
		};
		// window.pywebview.api có thể được gắn sau khi trang tải xong
		window.addEventListener("pywebviewready", start);
		const timer = setInterval(start, 300);
		void start();
		return () => {
			window.removeEventListener("pywebviewready", start);
			clearInterval(timer);
		};
	}, []);

	return (
		<div className="text-muted-foreground flex h-screen items-center justify-center p-4 text-center text-sm">
			OpenCut — {status}
		</div>
	);
}
