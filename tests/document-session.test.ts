import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DocumentSessionModel,
  SESSION_JSON_BUDGET_CHARS,
  detectEol,
  fileCandidate,
  isDocumentDirty,
  isWithinSessionBudget,
  normalizeLf,
  parseStoredSession,
  replaceDocumentGuarded,
  sampleCandidate,
  serializeEol,
  type DocumentCandidate,
  type LineEnding,
  type StoredSession,
} from '../src/shared/document-session';
import type { UnsavedChoice, SaveResult } from '../src/shared/types';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeStored(overrides: Partial<StoredSession> = {}): StoredSession {
  return { content: 'hello\nworld', saved: 'hello\nworld', path: null, eol: '\n', ...overrides };
}

test('EOL detection and serialization preserve CRLF and default LF on ties', () => {
  assert.equal(detectEol('a\r\nb\r\nc\n'), '\r\n');
  assert.equal(detectEol('a\r\nb\nc\n'), '\n');
  assert.equal(detectEol('single line'), '\n');
  assert.equal(normalizeLf('a\r\nb\rc\nd'), 'a\nb\nc\nd');
  assert.equal(serializeEol(normalizeLf('a\r\nb\nc'), '\r\n'), 'a\r\nb\r\nc');
  assert.equal(serializeEol('a\nb', '\n'), 'a\nb');
});

test('parseStoredSession migrates legacy sessions and normalizes CRLF', () => {
  const legacy = parseStoredSession({
    content: 'draft\r\nline',
    saved: 'base\r\nline',
    path: 'C:\\docs\\a.md',
  });
  assert.deepEqual(legacy, {
    content: 'draft\nline',
    saved: 'base\nline',
    path: 'C:\\docs\\a.md',
    eol: '\r\n',
  });
  assert.equal(isDocumentDirty(legacy!.content, legacy!.saved), true);

  const clean = parseStoredSession({ content: 'a\r\nb', saved: 'a\r\nb', path: '' });
  assert.deepEqual(clean, { content: 'a\nb', saved: 'a\nb', path: null, eol: '\r\n' });
  assert.equal(isDocumentDirty(clean!.content, clean!.saved), false);

  assert.equal(parseStoredSession(null), null);
  assert.equal(parseStoredSession([]), null);
  assert.equal(parseStoredSession({ saved: 123 }), null);
});

test('candidates carry normalized LF, explicit EOL and clear path semantics', () => {
  assert.deepEqual(fileCandidate('C:\\dir\\notes.md', 'x\r\ny'), {
    path: 'C:\\dir\\notes.md',
    content: 'x\ny',
    eol: '\r\n',
    label: 'notes.md',
  });
  assert.equal(fileCandidate('/home/u/a.md', 'z').label, 'a.md');
  assert.deepEqual(sampleCandidate('s1\ns2'), {
    path: null,
    content: 's1\ns2',
    eol: '\n',
    label: 'sample document',
  });
});

test('session budget checks the serialized payload, not one field', () => {
  assert.equal(isWithinSessionBudget('x'.repeat(SESSION_JSON_BUDGET_CHARS)), true);
  assert.equal(isWithinSessionBudget('x'.repeat(SESSION_JSON_BUDGET_CHARS + 1)), false);
});

test('discarded session snapshot stores the saved baseline, not abandoned edits', () => {
  const model = new DocumentSessionModel(
    makeStored({ content: 'abandoned draft', saved: 'saved baseline', path: 'a.md', eol: '\r\n' }),
  );
  assert.equal(model.isDirty('abandoned draft'), true);
  const discarded = model.discardedSessionRecord();
  assert.deepEqual(discarded, {
    content: 'saved baseline',
    saved: 'saved baseline',
    path: 'a.md',
    eol: '\r\n',
  });
  assert.equal(model.isDirty(discarded.content), false);

  const persisted = JSON.stringify(model.sessionRecord('live edit'));
  const roundTrip = parseStoredSession(JSON.parse(persisted))!;
  assert.equal(roundTrip.content, 'live edit');
  assert.equal(roundTrip.eol, '\r\n');
});

interface FakeDoc {
  text: string;
  saved: string;
  path: string | null;
  eol: LineEnding;
}

function fakeGuardRig(initial: FakeDoc) {
  const state = { ...initial };
  const calls: string[] = [];
  const candidate: DocumentCandidate = {
    path: 'next.md',
    content: 'next content',
    eol: '\n',
    label: 'next.md',
  };
  let confirmChoice: UnsavedChoice = 'cancel';
  let saveOk = true;
  let prepareResult: DocumentCandidate | null = candidate;
  let prepareError: unknown;
  let current = true;
  const errors: unknown[] = [];

  const run = () =>
    replaceDocumentGuarded<DocumentCandidate>({
      prepare: async () => {
        calls.push('prepare');
        if (prepareError) throw prepareError;
        return prepareResult;
      },
      isDirty: () => state.text !== state.saved,
      confirmUnsaved: async () => {
        calls.push('confirm');
        return confirmChoice;
      },
      saveCurrent: async () => {
        calls.push('save');
        if (!saveOk) return false;
        state.saved = state.text;
        return true;
      },
      isCurrent: () => current,
      apply: (c) => {
        calls.push('apply');
        state.text = c.content;
        state.saved = c.content;
        state.path = c.path;
        state.eol = c.eol;
      },
      onError: (err) => errors.push(err),
    });

  return {
    state,
    calls,
    errors,
    candidate,
    run,
    setChoice: (c: UnsavedChoice) => (confirmChoice = c),
    setSaveOk: (v: boolean) => (saveOk = v),
    setPrepareResult: (v: DocumentCandidate | null) => (prepareResult = v),
    setPrepareError: (e: unknown) => (prepareError = e),
    setCurrent: (v: boolean) => (current = v),
  };
}

test('guard: clean document replaces without prompting or saving', async () => {
  const r = fakeGuardRig({ text: 'same', saved: 'same', path: 'old.md', eol: '\n' });
  assert.equal(await r.run(), true);
  assert.deepEqual(r.calls, ['prepare', 'apply']);
  assert.equal(r.state.path, 'next.md');
});

test('guard: dirty + discard applies without saving old buffer', async () => {
  const r = fakeGuardRig({ text: 'dirty', saved: 'clean', path: 'old.md', eol: '\r\n' });
  r.setChoice('discard');
  assert.equal(await r.run(), true);
  assert.deepEqual(r.calls, ['prepare', 'confirm', 'apply']);
  assert.equal(r.state.path, 'next.md');
  assert.equal(r.state.eol, '\n');
});

test('guard: dirty + save saves old document before applying candidate', async () => {
  const r = fakeGuardRig({ text: 'dirty-old', saved: 'clean', path: 'old.md', eol: '\n' });
  r.setChoice('save');
  assert.equal(await r.run(), true);
  assert.deepEqual(r.calls, ['prepare', 'confirm', 'save', 'apply']);
  assert.equal(r.state.path, 'next.md');
});

test('guard: cancel, failed save and edit-during-save all leave old document intact', async () => {
  const cancel = fakeGuardRig({ text: 'dirty', saved: 'clean', path: 'old.md', eol: '\n' });
  cancel.setChoice('cancel');
  assert.equal(await cancel.run(), false);
  assert.deepEqual(cancel.calls, ['prepare', 'confirm']);
  assert.equal(cancel.state.text, 'dirty');
  assert.equal(cancel.state.path, 'old.md');

  const failedSave = fakeGuardRig({ text: 'dirty', saved: 'clean', path: 'old.md', eol: '\n' });
  failedSave.setChoice('save');
  failedSave.setSaveOk(false);
  assert.equal(await failedSave.run(), false);
  assert.equal(failedSave.calls.includes('apply'), false);
  assert.equal(failedSave.state.text, 'dirty');

  const editedDuringSave = fakeGuardRig({ text: 'dirty', saved: 'clean', path: 'old.md', eol: '\n' });
  editedDuringSave.setChoice('save');
  const applied = await replaceDocumentGuarded<DocumentCandidate>({
    prepare: async () => editedDuringSave.candidate,
    isDirty: () => true,
    confirmUnsaved: async () => 'save',
    saveCurrent: async () => {
      // A write succeeded for an older snapshot, but new keystrokes arrived meanwhile.
      return true;
    },
    isCurrent: () => true,
    apply: () => assert.fail('apply must not run while old buffer is still dirty'),
  });
  assert.equal(applied, false);
});

test('guard: candidate dialog cancel/read failure cause zero state changes', async () => {
  const cancelledPicker = fakeGuardRig({ text: 'dirty', saved: 'clean', path: 'old.md', eol: '\n' });
  cancelledPicker.setPrepareResult(null);
  assert.equal(await cancelledPicker.run(), false);
  assert.deepEqual(cancelledPicker.calls, ['prepare']);
  assert.equal(cancelledPicker.state.text, 'dirty');

  const readFailure = fakeGuardRig({ text: 'dirty', saved: 'clean', path: 'old.md', eol: '\n' });
  readFailure.setPrepareError(new Error('EACCES'));
  assert.equal(await readFailure.run(), false);
  assert.deepEqual(readFailure.calls, ['prepare']);
  assert.equal(readFailure.errors.length, 1);
  assert.equal(readFailure.state.text, 'dirty');
});

test('guard: stale operation tokens never overwrite a newer operation', async () => {
  for (const phase of ['prepare', 'confirm', 'save'] as const) {
    const candidate: DocumentCandidate = { path: 'next.md', content: 'new', eol: '\n', label: 'next.md' };
    let epoch = 1;
    let appliedCount = 0;
    const firstPrepare = deferred<DocumentCandidate | null>();
    const confirmGate = deferred<void>();
    const saveGate = deferred<void>();

    const p = replaceDocumentGuarded<DocumentCandidate>({
      prepare: async () => {
        if (phase === 'prepare') {
          const c = await firstPrepare.promise;
          epoch = 2;
          return c;
        }
        return candidate;
      },
      isDirty: () => true,
      confirmUnsaved: async () => {
        if (phase === 'confirm') {
          await confirmGate.promise;
          epoch = 2;
        }
        return 'discard';
      },
      saveCurrent: async () => {
        await saveGate.promise;
        epoch = 2;
        return true;
      },
      isCurrent: () => epoch === 1,
      apply: () => {
        appliedCount += 1;
      },
    });
    void p;

    if (phase === 'confirm') {
      epoch = 2;
      confirmGate.resolve();
    } else if (phase === 'save') {
      epoch = 2;
      saveGate.resolve();
    } else {
      firstPrepare.resolve(candidate);
    }

    assert.equal(await p, false, `must abort stale phase ${phase}`);
    assert.equal(appliedCount, 0, `stale ${phase} must not apply`);
  }
});

test('two overlapping opens: slower older response cannot overwrite newer document', async () => {
  const slow = deferred<DocumentCandidate | null>();
  const fastCandidate: DocumentCandidate = { path: 'fast.md', content: 'fast', eol: '\n', label: 'fast.md' };
  const model = new DocumentSessionModel(makeStored());
  let editorValue = 'initial';
  let epoch = 0;

  const runOpen = async (prepare: () => Promise<DocumentCandidate | null>) => {
    const token = (epoch += 1);
    return replaceDocumentGuarded<DocumentCandidate>({
      prepare,
      isDirty: () => model.isDirty(editorValue),
      confirmUnsaved: async () => 'discard',
      saveCurrent: async () => true,
      isCurrent: () => epoch === token,
      apply: (c) => {
        model.commitCandidate(c);
        editorValue = c.content;
      },
    });
  };

  const older = runOpen(() => slow.promise);
  const newer = runOpen(async () => fastCandidate);
  assert.equal(await newer, true);
  assert.equal(editorValue, 'fast');

  slow.resolve({ path: 'slow.md', content: 'slow', eol: '\n', label: 'slow.md' });
  assert.equal(await older, false);
  assert.equal(editorValue, 'fast');
  assert.equal(model.path, 'fast.md');
});

test('save snapshot keeps newer edits dirty when editor changes during write', async () => {
  const writeGate = deferred<void>();
  let editorValue = 'snapshot-1';
  const written: string[] = [];
  const model = new DocumentSessionModel(makeStored());

  const saving = model.enqueueSave({
    content: editorValue,
    targetPath: 'a.md',
    suggestedName: 'a.md',
    write: async (_p, content) => {
      await writeGate.promise;
      written.push(content);
      return { canceled: false, path: 'a.md' };
    },
  });
  editorValue = 'snapshot-1-plus-new-keys';
  writeGate.resolve();
  const outcome = await saving;

  assert.equal(outcome.ok, true);
  assert.equal(outcome.applied, true);
  assert.deepEqual(written, ['snapshot-1']);
  assert.equal(model.savedContent, 'snapshot-1');
  assert.equal(model.isDirty(editorValue), true);
});

test('queued saves execute in call order even when earlier writes are slower', async () => {
  const firstGate = deferred<void>();
  const order: string[] = [];
  const model = new DocumentSessionModel(makeStored());

  const makeWrite = (label: string, gate?: Promise<void>) => async () => {
    if (gate) await gate;
    order.push(label);
    return { canceled: false, path: 'a.md' };
  };

  const s1 = model.enqueueSave({
    content: 'one',
    targetPath: 'a.md',
    suggestedName: 'a.md',
    write: makeWrite('first', firstGate.promise),
  });
  const s2 = model.enqueueSave({
    content: 'two',
    targetPath: 'a.md',
    suggestedName: 'a.md',
    write: makeWrite('second'),
  });

  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(order, [], 'second write must wait for first write');
  firstGate.resolve();
  await Promise.all([s1, s2]);
  assert.deepEqual(order, ['first', 'second']);
  assert.equal(model.savedContent, 'two');
});

test('a failed queued save does not poison the next save in the chain', async () => {
  const model = new DocumentSessionModel(makeStored());
  const first = model.enqueueSave({
    content: 'bad',
    targetPath: 'a.md',
    suggestedName: 'a.md',
    write: async () => {
      throw new Error('disk full');
    },
  });
  const second = model.enqueueSave({
    content: 'good',
    targetPath: 'a.md',
    suggestedName: 'a.md',
    write: async (): Promise<SaveResult> => ({ canceled: false, path: 'a.md' }),
  });
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(r1.ok, false);
  assert.match(r1.error ?? '', /disk full/);
  assert.equal(r2.ok, true);
  assert.equal(model.savedContent, 'good');
});

test('save finishing after a document switch cannot overwrite new document baseline', async () => {
  const gate = deferred<void>();
  const model = new DocumentSessionModel(makeStored({ path: 'old.md' }));
  const pendingSave = model.enqueueSave({
    content: 'old edit',
    targetPath: 'old.md',
    suggestedName: 'old.md',
    write: async () => {
      await gate.promise;
      return { canceled: false, path: 'old.md' };
    },
  });
  model.commitCandidate({ path: 'new.md', content: 'new disk content', eol: '\r\n', label: 'new.md' });
  gate.resolve();
  const outcome = await pendingSave;
  assert.equal(outcome.ok, true);
  assert.equal(outcome.applied, false);
  assert.equal(model.path, 'new.md');
  assert.equal(model.savedContent, 'new disk content');
  assert.equal(model.eol, '\r\n');
});
