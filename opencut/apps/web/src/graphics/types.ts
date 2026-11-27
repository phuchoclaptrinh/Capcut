import type { ParamDefinition, ParamValues } from "@/params";

export const DEFAULT_GRAPHIC_SOURCE_SIZE = 512;

export interface GraphicRenderContext {
	ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
	params: ParamValues;
	width: number;
	height: number;
	/** Thời điểm trên timeline (giây) khi dựng hình; không có khi vẽ ảnh xem trước. */
	time?: number;
}

export interface GraphicDefinition {
	id: string;
	name: string;
	keywords: string[];
	params: ParamDefinition[];
	render(context: GraphicRenderContext): void;
	/** Hình thay đổi theo thời gian (vd. sóng âm): mã để biết khi nào cần vẽ lại. */
	cacheToken?(context: { params: ParamValues; time?: number }): string;
}

export interface GraphicInstance {
	definitionId: string;
	params: ParamValues;
}
