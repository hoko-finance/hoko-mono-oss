import { describe, expect, test } from 'bun:test';
import type {
  TradePlaybookDoc,
  TradePlaybookUpdateRequest,
  TradePlaybookView,
} from '@hoko/schemas';
import type { PutPlaybookResult } from '@/lib/trade-playbooks';
import { PlaybookSaver, type PlaybookSaveStatus } from './playbook-saver';

/**
 * The playbook autosave queue (#2083): debounce, one PUT at a time on the
 * version the last reply returned, never last-write-wins on 409, never
 * retried by itself.
 */

const ID = '00000000-0000-4000-8000-000000000001';
const DELAY = 20;

function doc(text: string): TradePlaybookDoc {
  return {
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  };
}

function view(text: string, updatedAt: number): TradePlaybookView {
  return { id: ID, title: 'T', body: doc(text), createdAt: 1, updatedAt };
}

const textOf = (d: TradePlaybookDoc | undefined) =>
  d?.content[0]?.type === 'paragraph'
    ? d.content[0].content?.[0]?.text
    : undefined;

/** A server double: each PUT waits until the test answers it */
function harness(base = 100) {
  const calls: {
    req: TradePlaybookUpdateRequest;
    reply: (r: PutPlaybookResult) => Promise<void>;
  }[] = [];
  const saved: TradePlaybookView[] = [];
  const states: PlaybookSaveStatus['kind'][] = [];
  const saver = new PlaybookSaver(ID, base, {
    put: (_id, req) =>
      new Promise((resolve) => {
        calls.push({
          req,
          reply: async (r) => {
            resolve(r);
            await tick();
          },
        });
      }),
    onSaved: (p) => saved.push(p),
    tooLong: (d) => (textOf(d)?.length ?? 0) > 10,
    delayMs: DELAY,
  });
  saver.subscribe((s) => states.push(s.kind));
  return { saver, calls, saved, states };
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('PlaybookSaver', () => {
  test('waits for the typing pause, then sends only the newest text', async () => {
    const { saver, calls } = harness();
    saver.edit(doc('a'));
    saver.edit(doc('ab'));
    await wait(DELAY / 2);
    saver.edit(doc('abc'));
    await wait(DELAY / 2);
    expect(calls).toHaveLength(0);
    await wait(DELAY);
    expect(calls).toHaveLength(1);
    expect(textOf(calls[0]?.req.body)).toBe('abc');
    expect(calls[0]?.req.baseUpdatedAt).toBe(100);
  });

  test('flush sends now; the next PUT is based on the version the reply returned', async () => {
    const { saver, calls, saved, states } = harness();
    saver.edit(doc('a'));
    saver.flush();
    expect(calls).toHaveLength(1);
    expect(saver.state.kind).toBe('saving');
    await calls[0]?.reply({ kind: 'ok', playbook: view('a', 200) });
    expect(saved.map((p) => p.updatedAt)).toEqual([200]);
    expect(saver.state.kind).toBe('saved');
    saver.edit(doc('ab'));
    saver.flush();
    expect(calls[1]?.req.baseUpdatedAt).toBe(200);
    expect(states).toContain('pending');
  });

  test('one request at a time: edits made meanwhile go right after the reply', async () => {
    const { saver, calls } = harness();
    saver.edit(doc('a'));
    saver.flush();
    saver.edit(doc('ab'));
    saver.flush();
    expect(calls).toHaveLength(1);
    await calls[0]?.reply({ kind: 'ok', playbook: view('a', 200) });
    expect(calls).toHaveLength(2);
    expect(textOf(calls[1]?.req.body)).toBe('ab');
    expect(calls[1]?.req.baseUpdatedAt).toBe(200);
  });

  test('409: nothing more goes out until the user picks; "keep mine" writes on the winner’s version', async () => {
    const { saver, calls } = harness();
    saver.edit(doc('mine'));
    saver.flush();
    await calls[0]?.reply({ kind: 'conflict', playbook: view('theirs', 300) });
    expect(saver.state.kind).toBe('conflict');
    saver.edit(doc('mine2'));
    saver.flush();
    await wait(DELAY * 2);
    expect(calls).toHaveLength(1);
    saver.overwrite();
    expect(calls).toHaveLength(2);
    expect(textOf(calls[1]?.req.body)).toBe('mine2');
    expect(calls[1]?.req.baseUpdatedAt).toBe(300);
  });

  test('409: "load latest" drops what’s unsaved and continues from theirs', async () => {
    const { saver, calls, saved } = harness();
    saver.edit(doc('mine'));
    saver.flush();
    await calls[0]?.reply({ kind: 'conflict', playbook: view('theirs', 300) });
    const latest = saver.takeLatest();
    expect(textOf(latest?.body)).toBe('theirs');
    expect(saved.at(-1)?.updatedAt).toBe(300);
    expect(saver.dirty).toBe(false);
    expect(saver.state.kind).toBe('idle');
    saver.edit(doc('next'));
    saver.flush();
    expect(calls[1]?.req.baseUpdatedAt).toBe(300);
  });

  test('a failed save stays failed (no automatic resend); retry sends it again', async () => {
    const { saver, calls } = harness();
    saver.edit(doc('a'));
    saver.flush();
    await calls[0]?.reply({ kind: 'error' });
    expect(saver.state.kind).toBe('error');
    await wait(DELAY * 3);
    expect(calls).toHaveLength(1);
    saver.flush();
    expect(calls).toHaveLength(2);
    expect(textOf(calls[1]?.req.body)).toBe('a');
  });

  test('over the cap: not sent, and sent once it’s short again', async () => {
    const { saver, calls } = harness();
    saver.edit(doc('this is far too long'));
    expect(saver.state.kind).toBe('too-long');
    saver.flush();
    await wait(DELAY * 2);
    expect(calls).toHaveLength(0);
    saver.edit(doc('short'));
    await wait(DELAY * 2);
    expect(calls).toHaveLength(1);
  });

  test('a rename goes out at once, with any waiting text', () => {
    const { saver, calls } = harness();
    saver.edit(doc('a'));
    saver.rename('New name');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.req).toMatchObject({
      title: 'New name',
      baseUpdatedAt: 100,
    });
    expect(textOf(calls[0]?.req.body)).toBe('a');
  });

  test('adopt: a newer server version replaces the base only when nothing is unsaved', async () => {
    const { saver, calls } = harness();
    expect(saver.adopt(view('x', 50))).toBe(false);
    expect(saver.adopt(view('x', 150))).toBe(true);
    expect(saver.baseUpdatedAt).toBe(150);
    saver.edit(doc('mine'));
    expect(saver.adopt(view('y', 250))).toBe(false);
    saver.flush();
    expect(calls[0]?.req.baseUpdatedAt).toBe(150);
  });

  test('detach (switching / closing) sends what’s waiting; a failure then is reported', async () => {
    const { saver, calls } = harness();
    let lost = 0;
    saver.edit(doc('a'));
    saver.detach(() => lost++);
    expect(calls).toHaveLength(1);
    await calls[0]?.reply({ kind: 'conflict', playbook: view('b', 300) });
    expect(lost).toBe(1);
  });

  test('discard (deleting it): nothing is sent, and a late reply changes nothing', async () => {
    const { saver, calls, saved } = harness();
    saver.edit(doc('a'));
    saver.flush();
    saver.edit(doc('ab'));
    saver.discard();
    await calls[0]?.reply({ kind: 'ok', playbook: view('a', 200) });
    await wait(DELAY * 2);
    expect(calls).toHaveLength(1);
    expect(saved).toHaveLength(0);
  });
});
