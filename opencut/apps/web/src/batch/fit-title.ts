import type { TextElement } from "@/timeline";
import {
	getTextMeasurementContext,
	measureTextElement,
} from "@/text/measure-element";

/** Chừa lề hai bên khung hình (tỉ lệ bề ngang). */
const SIDE_MARGIN = 0.05;
const MAX_LINES = 3;
/** Không co chữ nhỏ hơn tỉ lệ này so với cỡ chữ của mẫu. */
const MIN_FONT_RATIO = 0.3;
const DEFAULT_FONT_SIZE = 15;

function num(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Chữ không có dấu cách giữa các từ (Nhật, Trung, Thái...) thì được ngắt theo từng ký tự. */
const BREAK_ANYWHERE = /[　-鿿가-힯豈-﫿＀-￯฀-๿]/;

function tokenize(text: string): string[] {
	const tokens: string[] = [];
	for (const word of text.split(/(\s+)/)) {
		if (!word) continue;
		if (BREAK_ANYWHERE.test(word)) tokens.push(...Array.from(word));
		else tokens.push(word);
	}
	return tokens;
}

/** Ngắt dòng tham lam theo bề rộng tối đa; từ quá dài thì cắt theo ký tự. */
function wrap({
	text,
	maxWidth,
	measure,
}: {
	text: string;
	maxWidth: number;
	measure: (line: string) => number;
}): string[] {
	const lines: string[] = [];
	for (const paragraph of text.split("\n")) {
		let line = "";
		for (const token of tokenize(paragraph)) {
			const candidate = line + token;
			if (!line.trim() || measure(candidate.trimEnd()) <= maxWidth) {
				line = candidate;
				if (measure(line.trimEnd()) > maxWidth && !/\s/.test(token)) {
					// Một từ dài hơn cả dòng: cắt theo ký tự
					let part = "";
					for (const ch of Array.from(line)) {
						if (part && measure(part + ch) > maxWidth) {
							lines.push(part.trimEnd());
							part = "";
						}
						part += ch;
					}
					line = part;
				}
				continue;
			}
			lines.push(line.trimEnd());
			line = /\s/.test(token) ? "" : token;
		}
		lines.push(line.trimEnd());
	}
	return lines.filter((l, i, all) => l || all.length === 1);
}

/**
 * Cho tiêu đề vừa khung hình: giữ nguyên nếu đã vừa; dài quá thì xuống dòng (tối đa 3 dòng),
 * vẫn không vừa thì co nhỏ cỡ chữ. Bề rộng cho phép tính theo vị trí lớp chữ (căn giữa tại vị trí đó).
 * Cần gọi sau khi đã nạp font của lớp chữ để đo đúng.
 */
export function fitTitleElement({
	element,
	canvasSize,
}: {
	element: TextElement;
	canvasSize: { width: number; height: number };
}): TextElement {
	const params = element.params as Record<string, unknown>;
	const content = typeof params.content === "string" ? params.content : "";
	if (!content.trim()) return element;
	const scaleX = Math.abs(num(params["transform.scaleX"], 1)) || 1;
	const posX = num(params["transform.positionX"], 0);
	const align = params.textAlign;
	const half = canvasSize.width / 2;
	const room =
		align === "left" || align === "right"
			? canvasSize.width * (1 - 2 * SIDE_MARGIN)
			: 2 * Math.max(half * 0.25, half - Math.abs(posX) - canvasSize.width * SIDE_MARGIN);
	const maxWidth = room / scaleX;
	const ctx = getTextMeasurementContext();
	const baseSize = num(params.fontSize, DEFAULT_FONT_SIZE);
	const originalLines = Math.max(1, content.split("\n").length);
	const maxLines = Math.max(MAX_LINES, originalLines);

	const withContent = (text: string, fontSize: number): TextElement => ({
		...element,
		params: { ...element.params, content: text, fontSize },
	});
	const widthOf = (el: TextElement) =>
		measureTextElement({ element: el, canvasHeight: canvasSize.height, localTime: 0, ctx })
			.block.maxWidth;

	if (widthOf(element) <= maxWidth) return element;

	for (let size = baseSize; size >= baseSize * MIN_FONT_RATIO; size *= 0.92) {
		const probe = withContent("", size);
		const measure = (line: string) => widthOf({ ...probe, params: { ...probe.params, content: line } });
		const lines = wrap({ text: content, maxWidth, measure });
		if (lines.length <= maxLines || size * 0.92 < baseSize * MIN_FONT_RATIO) {
			return withContent(lines.join("\n"), Math.round(size * 100) / 100);
		}
	}
	return element;
}
