/// <reference types="vite/client" />
import type { StudioApi } from '@shared-studio/ipc';

declare module '*.vue' {
  import type { DefineComponent } from 'vue';
  const component: DefineComponent<object, object, unknown>;
  export default component;
}

declare global {
  interface Window { studio: StudioApi }
}
export {};
