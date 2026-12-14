/** Tool registry: ToolId → Tool. */
import type { ToolId } from '@studio/stores/doc';
import type { Tool } from './types';
import { selectTool } from './select';
import { nodeTool } from './node';
import { penTool, freehandTool } from './pen';
import { makeShapeTool } from './shapes';
import { textTool, textPathTool } from './text';
import { cropTool, scissorsTool, panTool, zoomTool } from './misc';

export const TOOLS: Record<ToolId, Tool> = {
  select: selectTool,
  node: nodeTool,
  pen: penTool,
  freehand: freehandTool,
  rect: makeShapeTool('rect'),
  ellipse: makeShapeTool('ellipse'),
  circle: makeShapeTool('circle'),
  triangle: makeShapeTool('triangle'),
  polygon: makeShapeTool('polygon'),
  star: makeShapeTool('star'),
  text: textTool,
  textPath: textPathTool,
  crop: cropTool,
  scissors: scissorsTool,
  pan: panTool,
  zoom: zoomTool,
};

export { panTool };
export type { Tool, PointerCtx } from './types';
