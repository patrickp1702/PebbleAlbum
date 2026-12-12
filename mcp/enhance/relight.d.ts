/** Types for relight.mjs ("Match lighting" on a restored face layer). */
export function relightPatch(o: {
  patchPath: string;
  maskPath: string | null;
  targetPath: string;
  region: { x: number; y: number; width: number; height: number };
  strength?: number;
}): Promise<{ buffer: Buffer; shift: { L: number; a: number; b: number } }>;
