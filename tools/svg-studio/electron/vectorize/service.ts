/// <reference types="electron-vite/node" />
/**
 * service.ts — main-process side of the vectoriser: runs trace requests in ONE worker
 * thread (serial; the renderer coalesces live-preview requests), restarts it after a
 * crash, and falls back to tracing in-process if a worker cannot be started.
 */
import { Worker } from 'node:worker_threads';
import workerPath from './worker?modulePath';
import type { TraceResult } from '../../shared/ipc';
import type { VectorizeInput } from './trace';

let worker: Worker | null = null;
let seq = 0;
const pending = new Map<number, { resolve: (r: TraceResult) => void; reject: (e: Error) => void; onStatus?: (s: string) => void }>();

function failAll(err: Error): void {
  for (const p of pending.values()) p.reject(err);
  pending.clear();
}

function getWorker(): Worker {
  if (worker) return worker;
  const w = new Worker(workerPath);
  w.on('message', (m: { id: number; status?: string; ok?: boolean; result?: TraceResult; error?: string }) => {
    const p = pending.get(m.id);
    if (!p) return;
    if (m.status !== undefined) { p.onStatus?.(m.status); return; }
    pending.delete(m.id);
    if (m.ok && m.result) p.resolve(m.result); else p.reject(new Error(m.error || 'Tracing failed.'));
  });
  w.on('error', (e) => { failAll(new Error(`Trace worker crashed: ${e.message}`)); worker = null; });
  w.on('exit', (code) => { if (code !== 0) failAll(new Error(`Trace worker exited (${code}).`)); worker = null; });
  worker = w;
  return w;
}

export async function traceImage(input: VectorizeInput, onStatus?: (s: string) => void): Promise<TraceResult> {
  let w: Worker;
  try { w = getWorker(); } catch {
    // No worker (unusual) → in-process.
    const { vectorize } = await import('./trace');
    const { sanitizeSvg } = await import('../sanitize');
    const r = await vectorize(input, onStatus);
    r.svg = sanitizeSvg(r.svg); r.bytes = Buffer.byteLength(r.svg);
    return r;
  }
  const id = ++seq;
  return new Promise<TraceResult>((resolve, reject) => {
    pending.set(id, { resolve, reject, onStatus });
    w.postMessage({ id, input });
  });
}

export function stopTraceWorker(): void { worker?.terminate(); worker = null; }
