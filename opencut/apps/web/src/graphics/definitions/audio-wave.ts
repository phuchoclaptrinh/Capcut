import type { ParamDefinition } from "@/params";
import type { GraphicDefinition } from "../types";
import {
	AUDIO_WAVE_ID,
	isWaveSuppressed,
	waveColumns,
	waveFrameIndex,
	waveStateToken,
} from "../wave-audio";
import {
	WAVE_COLOR_MODES,
	WAVE_STYLES,
	getWaveMap,
	paintWaveFill,
	readWaveColorMode,
	readWaveStyle,
	taperAt,
} from "../wave-styles";

export { taperAt };

/** Nhãn dán sóng âm: khung nền bo góc + dải sóng chuyển động theo âm thanh của timeline. */
export const AUDIO_WAVE_PARAMS: ParamDefinition[] = [
	{
		key: "style",
		label: "Kiểu sóng",
		type: "select",
		default: "mirror",
		options: WAVE_STYLES.map((style) => ({ value: style.value, label: style.label })),
	},
	{
		key: "colorMode",
		label: "Tô màu",
		type: "select",
		default: "solid",
		options: WAVE_COLOR_MODES.map((mode) => ({ value: mode.value, label: mode.label })),
	},
	{ key: "color", label: "Màu sóng", type: "color", default: "#ffffff" },
	{ key: "color2", label: "Màu 2 (khi chuyển màu)", type: "color", default: "#7b5cff" },
	{
		key: "sensitivity",
		label: "Độ nhạy",
		type: "number",
		default: 2,
		min: 0.5,
		max: 12,
		step: 0.1,
		shortLabel: "×",
	},
	{
		key: "bars",
		label: "Số vạch",
		type: "number",
		default: 64,
		min: 16,
		max: 200,
		step: 1,
		shortLabel: "N",
	},
	{
		key: "waveWidth",
		label: "Bề ngang sóng (%)",
		type: "number",
		default: 76,
		min: 10,
		max: 100,
		step: 1,
		shortLabel: "W",
	},
	{
		key: "waveHeight",
		label: "Chiều cao sóng (%)",
		type: "number",
		default: 60,
		min: 10,
		max: 100,
		step: 1,
		shortLabel: "H",
	},
	{ key: "taper", label: "Thu nhỏ hai đầu", type: "boolean", default: true },
	{ key: "showBox", label: "Khung nền", type: "boolean", default: false },
	{
		key: "boxColor",
		label: "Màu khung",
		type: "color",
		default: "#3a3a3a",
		dependencies: [{ param: "showBox", equals: true }],
	},
	{
		key: "boxOpacity",
		label: "Độ đục khung (%)",
		type: "number",
		default: 85,
		min: 0,
		max: 100,
		step: 1,
		shortLabel: "O",
		dependencies: [{ param: "showBox", equals: true }],
	},
	{
		key: "cornerRadius",
		label: "Bo góc",
		type: "number",
		default: 18,
		min: 0,
		max: 50,
		step: 1,
		shortLabel: "R",
		dependencies: [{ param: "showBox", equals: true }],
	},
];

const num = (value: unknown, fallback: number) => {
	const n = Number(value);
	return Number.isFinite(n) ? n : fallback;
};

export function readAudioWaveParams(params: Record<string, unknown>) {
	return {
		color: String(params.color ?? "#ffffff"),
		color2: String(params.color2 ?? "#7b5cff"),
		colorMode: readWaveColorMode(params.colorMode),
		gain: Math.max(0, num(params.sensitivity, 2)),
		cols: Math.max(4, Math.min(400, Math.round(num(params.bars, 64)))),
		waveWidth: Math.max(1, Math.min(100, num(params.waveWidth, 76))) / 100,
		waveHeight: Math.max(1, Math.min(100, num(params.waveHeight, 60))) / 100,
		taper: params.taper !== false,
		style: readWaveStyle(params.style),
		showBox: params.showBox === true,
		boxColor: String(params.boxColor ?? "#3a3a3a"),
		boxOpacity: Math.max(0, Math.min(100, num(params.boxOpacity, 85))) / 100,
		cornerRadius: Math.max(0, Math.min(50, num(params.cornerRadius, 18))),
	};
}

/** Sóng mẫu cho ảnh xem trước trong thư viện (chưa có âm thanh). */
function demoColumns(cols: number): Float32Array {
	const out = new Float32Array(cols);
	for (let c = 0; c < cols; c++) {
		const u = c / cols;
		const env = Math.exp(-((u - 0.3) ** 2) / 0.02) + 0.45 * Math.exp(-((u - 0.7) ** 2) / 0.03);
		out[c] = Math.min(1, env * (0.35 + 0.65 * Math.abs(Math.sin(c * 2.3) * Math.cos(c * 0.9))));
	}
	return out;
}

export const audioWaveGraphicDefinition: GraphicDefinition = {
	id: AUDIO_WAVE_ID,
	name: "Sóng âm",
	keywords: ["audio", "wave", "waveform", "sound", "music", "sóng âm", "âm thanh", "visualizer"],
	params: AUDIO_WAVE_PARAMS,
	cacheToken({ params, time }) {
		if (time === undefined) return "preview";
		const p = readAudioWaveParams(params);
		return `${waveStateToken()}:${waveFrameIndex({ time, cols: p.cols })}`;
	},
	render({ ctx, params, width, height, time }) {
		const p = readAudioWaveParams(params);
		ctx.clearRect(0, 0, width, height);

		if (p.showBox && p.boxOpacity > 0) {
			const radius = (Math.min(width, height) / 2) * (p.cornerRadius / 50);
			const path = new Path2D();
			path.roundRect(0, 0, width, height, radius);
			ctx.save();
			ctx.globalAlpha = p.boxOpacity;
			ctx.fillStyle = p.boxColor;
			ctx.fill(path);
			ctx.restore();
		}

		if (isWaveSuppressed() && time !== undefined) return;
		const columns =
			time === undefined ? demoColumns(p.cols) : waveColumns({ time, cols: p.cols, gain: p.gain });
		if (!columns) return;

		const map = getWaveMap({
			style: p.style,
			width: width * p.waveWidth,
			height: height * p.waveHeight,
			cols: p.cols,
			taper: p.taper,
		});
		// Khuôn hình sóng (điểm sáng = đục) rồi tô lớp màu cắt theo khuôn
		const mask = new OffscreenCanvas(map.width, map.height);
		const mctx = mask.getContext("2d");
		const surface = new OffscreenCanvas(map.width, map.height);
		const sctx = surface.getContext("2d");
		if (!mctx || !sctx) return;
		const image = mctx.createImageData(map.width, map.height);
		const data = image.data;
		for (let i = 0; i < map.col.length; i++) {
			const c = map.col[i];
			if (c < 0) continue;
			const amp = columns[c];
			if (amp <= 0 || amp < map.need[i]) continue;
			data[i * 4 + 3] = 255;
		}
		mctx.putImageData(image, 0, 0);
		paintWaveFill({
			ctx: sctx,
			width: map.width,
			height: map.height,
			mode: p.colorMode,
			color: p.color,
			color2: p.color2,
			style: p.style,
		});
		sctx.globalCompositeOperation = "destination-in";
		sctx.drawImage(mask, 0, 0);
		ctx.drawImage(
			surface,
			Math.round((width - map.width) / 2),
			Math.round((height - map.height) / 2),
		);
	},
};
