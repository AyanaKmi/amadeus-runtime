/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_CONSOLE_DATA_SOURCE?: 'demo' | 'runtime';
  readonly VITE_RUNTIME_API_BASE?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
