// Pure document-session state, EOL rules and save/replacement sequencing.
// No DOM or Electron imports: unit-tested directly in Node and used by app.ts.

import type { UnsavedChoice, SaveResult } from './types';

export type LineEnding = '\n' | '\r\n';

export interface StoredSession {
  content: string;
  saved: string;
  path: string | null;
  eol: LineEnding;
}

export interface DocumentCandidate {
  path: string | null;
  content: string;
  eol: LineEnding;
  label: string;
}

export interface SaveOutcome {
  ok: boolean;
  applied: boolean;
  canceled?: boolean;
  error?: string;
  path?: string;
}

export interface ReplacementAdapters<C> {
  prepare: () => Promise<C | null>;
  isDirty: () => boolean;
  confirmUnsaved: (candidate: C) => Promise<UnsavedChoice>;
  saveCurrent: () => Promise<boolean>;
  isCurrent: () => boolean;
  apply: (candidate: C) => void;
  onError?: (error: unknown) => void;
}

export const SESSION_JSON_BUDGET_CHARS = 4 * 1024 * 1024;

export function normalizeLf(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

export function detectEol(raw: string): LineEnding {
  let crlf = 0;
  let lf = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw.charCodeAt(i) === 10) {
      if (i > 0 && raw.charCodeAt(i - 1) === 13) crlf += 1;
      else lf += 1;
    }
  }
  return crlf > lf ? '\r\n' : '\n';
}

export function serializeEol(lfText: string, eol: LineEnding): string {
  const lf = normalizeLf(lfText);
  return eol === '\r\n' ? lf.replace(/\n/g, '\r\n') : lf;
}

export function isDocumentDirty(editorValue: string, savedContent: string): boolean {
  if (editorValue === savedContent) return false;
  return normalizeLf(editorValue) !== savedContent;
}

export function isWithinSessionBudget(serialized: string): boolean {
  return serialized.length <= SESSION_JSON_BUDGET_CHARS;
}

function basenameOf(p: string): string {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return i >= 0 ? p.slice(i + 1) : p;
}

export function fileCandidate(path: string, rawContent: string): DocumentCandidate {
  return {
    path,
    content: normalizeLf(rawContent),
    eol: detectEol(rawContent),
    label: basenameOf(path),
  };
}

export function sampleCandidate(sampleText: string): DocumentCandidate {
  return {
    path: null,
    content: normalizeLf(sampleText),
    eol: '\n',
    label: 'sample document',
  };
}

export function parseStoredSession(raw: unknown): StoredSession | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.content !== 'string') return null;
  const rawSaved = typeof r.saved === 'string' ? r.saved : r.content;
  const eol: LineEnding = r.eol === '\r\n' || r.eol === '\n' ? r.eol : detectEol(r.content);
  return {
    content: normalizeLf(r.content),
    saved: normalizeLf(rawSaved),
    path: typeof r.path === 'string' && r.path.length > 0 ? r.path : null,
    eol,
  };
}

export async function replaceDocumentGuarded<C>(adapters: ReplacementAdapters<C>): Promise<boolean> {
  try {
    const candidate = await adapters.prepare();
    if (candidate === null || !adapters.isCurrent()) return false;

    if (adapters.isDirty()) {
      const choice = await adapters.confirmUnsaved(candidate);
      if (!adapters.isCurrent() || choice === 'cancel') return false;
      if (choice === 'save') {
        const saved = await adapters.saveCurrent();
        if (!saved || !adapters.isCurrent() || adapters.isDirty()) return false;
      } else if (choice !== 'discard') {
        return false;
      }
    }

    if (!adapters.isCurrent()) return false;
    adapters.apply(candidate);
    return true;
  } catch (err) {
    adapters.onError?.(err);
    return false;
  }
}

export class DocumentSessionModel {
  private currentPath: string | null;
  private baseline: string;
  private lineEnding: LineEnding;
  private epoch = 0;
  private saveSeq = 0;
  private lastCommittedSaveSeq = 0;
  private saveTail: Promise<unknown> = Promise.resolve();

  constructor(initial: StoredSession) {
    this.currentPath = initial.path;
    this.baseline = normalizeLf(initial.saved);
    this.lineEnding = initial.eol;
  }

  get path(): string | null {
    return this.currentPath;
  }

  get savedContent(): string {
    return this.baseline;
  }

  get eol(): LineEnding {
    return this.lineEnding;
  }

  isDirty(editorValue: string): boolean {
    return isDocumentDirty(editorValue, this.baseline);
  }

  beginOperation(): number {
    this.epoch += 1;
    return this.epoch;
  }

  isCurrent(token: number): boolean {
    return token === this.epoch;
  }

  commitCandidate(candidate: DocumentCandidate): void {
    this.epoch += 1;
    this.currentPath = candidate.path;
    this.baseline = normalizeLf(candidate.content);
    this.lineEnding = candidate.eol;
  }

  sessionRecord(currentEditorValue: string): StoredSession {
    return {
      content: normalizeLf(currentEditorValue),
      saved: this.baseline,
      path: this.currentPath,
      eol: this.lineEnding,
    };
  }

  discardedSessionRecord(): StoredSession {
    return {
      content: this.baseline,
      saved: this.baseline,
      path: this.currentPath,
      eol: this.lineEnding,
    };
  }

  enqueueSave(args: {
    content: string;
    targetPath: string | null;
    suggestedName: string;
    write: (targetPath: string | null, serializedContent: string, suggestedName: string) => Promise<SaveResult>;
  }): Promise<SaveOutcome> {
    const seq = (this.saveSeq += 1);
    const token = this.epoch;
    const snapshot = normalizeLf(args.content);
    const eol = this.lineEnding;

    const run = async (): Promise<SaveOutcome> => {
      let res: SaveResult;
      try {
        res = await args.write(args.targetPath, serializeEol(snapshot, eol), args.suggestedName);
      } catch (err) {
        return { ok: false, applied: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (res.canceled) return { ok: false, applied: false, canceled: true };
      if (res.error) return { ok: false, applied: false, error: res.error };

      const applied = token === this.epoch && seq >= this.lastCommittedSaveSeq;
      if (applied) {
        this.lastCommittedSaveSeq = seq;
        this.currentPath = res.path ?? this.currentPath;
        this.baseline = snapshot;
      }
      return { ok: true, applied, path: res.path };
    };

    const next = this.saveTail.then(run, run);
    this.saveTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}
