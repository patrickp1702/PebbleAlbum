/**
 * worker.ts — the trace worker (worker_threads). Tracing a 1–2 k px image takes a few
 * hundred ms of pure JS; running it here keeps the main process (window events, menus,
 * IPC) responsive during the live preview. Holds the raster caches between requests.
 *
 * Protocol: in { id, input: VectorizeInput } → out { id, status } * | { id, ok: true, result } | { id, ok: false, error }
 */
import { parentPort } from 'node:worker_threads';
import { vectorize, type VectorizeInput } from './trace';
import { sanitizeSvg } from '../sanitize';

parentPort?.on('message', async (m: { id: number; input: VectorizeInput }) => {
  try {
    const result = await vectorize(m.input, (status) => parentPort?.postMessage({ id: m.id, status }));
    result.svg = sanitizeSvg(result.svg);
    result.bytes = Buffer.byteLength(result.svg);
    parentPort?.postMessage({ id: m.id, ok: true, result });
  } catch (e) {
    parentPort?.postMessage({ id: m.id, ok: false, error: String((e as Error)?.message || e) });
  }
});
