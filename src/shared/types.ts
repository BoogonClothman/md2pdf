// Shared types between main / preload / renderer processes.

export interface PdfOptions {
  pageSize: 'A4' | 'Letter' | 'Legal';
  orientation: 'portrait' | 'landscape';
  /** Margin in millimeters (0 - 50; minimum 10 when pageNumbers is true). */
  marginMm: number;
  /** Show page numbers in footer. */
  pageNumbers: boolean;
  /** Generate PDF bookmarks from headings. */
  bookmarks: boolean;
  /** Document render theme id (see shared/themes.ts THEMES whitelist). */
  theme: string;
}

/** Payload main sends to the hidden export page (rendered before printToPDF). */
export interface ExportPayload {
  markdown: string;
  title: string;
  baseDir?: string;
  /** Theme id applied as data-theme before rendering (preview = PDF). */
  theme: string;
}

export interface ExportRequest {
  /** Raw markdown source; the export page renders it with the full pipeline. */
  markdown: string;
  options: PdfOptions;
  suggestedName: string;
  /** Path of the source .md file — used to resolve relative image paths. */
  baseDir?: string;
}

export interface ExportResult {
  canceled: boolean;
  path?: string;
  error?: string;
}

export interface OpenFileResult {
  path: string;
  content: string;
}

export interface SaveResult {
  canceled: boolean;
  path?: string;
  error?: string;
}

export type UnsavedChoice = 'save' | 'discard' | 'cancel';

/** API exposed on `window.api` by the preload script. */
export interface Md2PdfApi {
  platform: string;
  fileOpen(): Promise<OpenFileResult | null>;
  fileOpenPath(p: string): Promise<OpenFileResult>;
  fileSave(path: string | null, content: string, suggestedName?: string): Promise<SaveResult>;
  confirmUnsaved(targetDescription?: string): Promise<UnsavedChoice>;
  pdfExport(req: ExportRequest): Promise<ExportResult>;
  setDirty(dirty: boolean, fileName?: string): void;
  forceClose(): void;
  /** Open an http(s)/mailto URL in the system browser (scheme-validated in main). */
  openExternal(url: string): void;
  getPathForFile(file: File): string;
  onMenu(cb: (action: string) => void): void;
  /** Export page only: */
  onExportPayload(cb: (payload: ExportPayload) => void): void;
  signalExportReady(): void;
  signalExportDone(): void;
}

declare global {
  interface Window {
    api: Md2PdfApi;
  }
}
