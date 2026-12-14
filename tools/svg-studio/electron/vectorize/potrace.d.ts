/** Minimal types for the parts of the `potrace` npm package (CJS, untyped) SVG Studio uses. */
declare module 'potrace/lib/Potrace.js' {
  interface PotraceParams {
    turnPolicy?: string; turdSize?: number; alphaMax?: number; optCurve?: boolean; optTolerance?: number;
    threshold?: number; blackOnWhite?: boolean; color?: string; background?: string;
  }
  class Potrace {
    constructor(params?: PotraceParams);
    _luminanceData: unknown;
    _imageLoaded: boolean;
    _processed: boolean;
    getPathTag(fillColor?: string, scale?: { x: number; y: number }): string;
  }
  export default Potrace;
}
declare module 'potrace/lib/types/Bitmap.js' {
  class Bitmap {
    constructor(w: number, h: number);
    width: number; height: number; size: number; data: Uint8Array;
  }
  export default Bitmap;
}
