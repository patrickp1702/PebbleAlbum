/** Typed access to the preload bridge (window.studio). */
import type { StudioApi } from '@shared-studio/ipc';

export const studio: StudioApi = window.studio;
