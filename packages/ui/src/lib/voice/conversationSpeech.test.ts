import { expect, test } from 'bun:test';
import type { LatestReplyRecord } from '@/lib/messages/latestReply';
import { leadConversation, leadPublications } from '@/lib/leadConversation';
import { projectMessages } from '@/lib/opencode/projection';
import { ConversationSpeech, spokenText, visibleSpeech } from './conversationSpeech';

const sessionID = 'voice';
const time = { created: 1 };
const user: LatestReplyRecord = { info: { id: 'prompt', role: 'user', sessionID, time }, parts: [] };
const wake: LatestReplyRecord = {
    info: { id: 'wake', role: 'synthetic', sessionID, time, text: 'internal', metadata: { source: 'subagent' } }, parts: [],
};
function answer(id: string, finish?: 'stop' | 'tool-calls'): LatestReplyRecord {
    return {
        info: { id, role: 'assistant', sessionID, time: finish ? { created: 1, completed: 2 } : time,
            providerID: 'provider', modelID: 'model', agent: 'build', finish },
        parts: [{ type: 'text', id: `${id}:text:0`, sessionID, messageID: id, text: id }],
    };
}

test('starts at the live edge, reads sealed text once before a tool finishes and skips reasoning and logs', () => {
    const reader = new ConversationSpeech();
    const initial = [user, answer('old', 'stop')];
    expect(reader.observe(initial, false).updates).toEqual([]);
    const live = answer('progress');
    expect(reader.observe([...initial, live], false).updates).toEqual([]);
    const sealed = [
        { type: 'text' as const, id: 'progress:text:0', sessionID, messageID: 'progress', text: 'progress', time: { start: 1, end: 1 } },
        { type: 'reasoning' as const, id: 'thought', sessionID, messageID: 'progress', text: 'private', time: { start: 1 } },
        { type: 'tool' as const, id: 'tool', sessionID, messageID: 'progress', callID: 'call', tool: 'bash',
            state: { status: 'completed' as const, input: {}, output: 'log', time: { start: 1, end: 2 } } },
    ];
    expect(reader.stream(live, sealed).map(item => item.text)).toEqual(['progress']);
    const history = [...initial, answer('progress', 'tool-calls'), answer('next', 'tool-calls'), answer('final', 'stop')];
    expect(reader.observe(history, false).updates.map(item => item.text)).toEqual(['next', 'final']);
    expect(reader.observe(history, false).updates).toEqual([]);
});

test('lead Chat reads direct updates and published answers, Activity includes background steps without replay', () => {
    const reader = new ConversationSpeech();
    const history = [user];
    const chat = (published = {}) => reader.observe(leadConversation(history, published).messages, true, undefined, published).updates.map(item => item.text);
    expect(chat()).toEqual([]);
    history.push(answer('direct', 'tool-calls'), answer('summary', 'stop'), wake, answer('internal', 'tool-calls'));
    expect(chat()).toEqual(['direct', 'summary']);
    history.push(answer('report', 'stop'));
    expect(chat()).toEqual([]);
    expect(chat({ report: true })).toEqual(['report']);
    expect(reader.observe(history, false).updates).toEqual([]);
    history.push(answer('working', 'tool-calls'));
    expect(reader.observe(history, false).updates.map(item => item.text)).toEqual(['working']);
    expect(chat({ report: true })).toEqual([]);
    expect(reader.observe(history, false).updates).toEqual([]);
});

const callId = 'devin_4b40422d-e173-4f06-98fd-5e6f6aa4a026';
const publication = (id = callId) => leadPublications({ openchamber: { leadPublished: { mixed: { kind: 'devin', callId: id } } } });
const watchReply = () => {
    const ack = { schemaVersion: 1, action: 'lead.publish', ok: true };
    const result = { ...ack, data: { pending: true, instruction: 'Write the final answer now, without further tools.' } };
    return projectMessages([
        { type: 'idle', id: 'before', time: { created: 3 }, outcome: 'succeeded' },
        { type: 'synthetic', id: 'batch', time: { created: 4 }, text: 'Two reports',
            metadata: { source: 'openchamber-watch', kind: 'batch', batchId: 'batch', watchId: 'lead-default', count: 2 } },
        { type: 'assistant', id: 'mixed', time: { created: 5, completed: 9 }, agent: 'build',
            model: { providerID: 'devin', id: `local-${'a'.repeat(64)}`, variant: 'default' }, finish: 'stop', rawFinish: 'openchamber-devin:end_turn',
            content: [
                { type: 'text', text: 'Private notes.' },
                { type: 'tool', name: 'openchamber', id: callId, executed: false, time: { created: 6, ran: 7, completed: 8 },
                    state: { status: 'completed', input: { action: ack.action, parameters: {} },
                        metadata: { openchamber: { ...ack, description: 'Send the final answer to Chat' }, truncated: false },
                        content: [{ type: 'text', text: JSON.stringify(result) }] } },
                { type: 'reasoning', text: 'Private reasoning.' }, { type: 'text', text: 'Both checks passed.' },
            ] },
        { type: 'idle', id: 'after', time: { created: 10 }, outcome: 'succeeded' },
    ], sessionID).map(({ message: info, parts }) => ({ info, parts }));
};

test('late inline publication reads only the projected answer once, even after the next human reply', async () => {
    const reader = new ConversationSpeech();
    const history = [user, answer('direct', 'stop'), ...watchReply()];
    const chat = (ids?: ReturnType<typeof publication>) => reader.observe(leadConversation(history, ids).messages, true, undefined, ids).updates;
    expect(chat()).toEqual([]);
    history.push({ ...user, info: { ...user.info, id: 'follow-up' } }, answer('ordinary', 'stop'));
    expect(chat().map(item => item.text)).toEqual(['ordinary']);
    expect(chat(publication('devin_dead'))).toEqual([]);
    const updates = chat(publication());
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ message: 'mixed', key: 'mixed', final: true });
    expect(await spokenText(updates[0])).toBe('Both checks passed.');
    expect(chat(publication())).toEqual([]);
    const ids = publication();
    const restored = leadConversation(watchReply(), ids).messages;
    expect(reader.observe(restored, true, undefined, ids).updates).toEqual([]);
    const reopened = new ConversationSpeech();
    const reload = () => {
        const markers = publication();
        const visible = leadConversation([...watchReply(), user, answer('after-reload', 'stop')], markers).messages;
        return reopened.observe(visible, true, undefined, markers).updates;
    };
    expect(reload()).toEqual([]);
    expect(reload()).toEqual([]);
});

test('a projected inline final never reads raw streaming parts over the Chat selection', () => {
    const reader = new ConversationSpeech();
    const history = watchReply();
    reader.observe(leadConversation(history).messages, true);
    const ids = publication();
    const messages = leadConversation(history, ids).messages;
    const updates = reader.observe(messages, true, undefined, ids).updates;
    expect(updates.map(({ text, final }) => ({ text, final }))).toEqual([{ text: 'Both checks passed.', final: true }]);
    expect(reader.stream(messages[messages.length - 1], history[2].parts)).toEqual([]);
});

test('a stale inline marker keeps a card preview separate from the eventual answer', async () => {
    const reader = new ConversationSpeech();
    const history = watchReply();
    const card = '```openui-lang\nroot = Stack([a])\na = Card("Continue?",[Button("Go")])\n```';
    const prelude = history[2].parts[0];
    if (prelude.type !== 'text') throw new Error('Expected working notes');
    prelude.text += `\n${card}`;
    const chat = (ids?: ReturnType<typeof publication>) => reader.observe(
        leadConversation(history, ids, () => card).messages, true, undefined, ids,
    ).updates;
    reader.observe(leadConversation(history.slice(0, 2)).messages, true);
    const preview = chat(publication('devin_dead'));
    expect(preview).toHaveLength(1);
    expect(preview[0].final).toBe(false);
    expect(await spokenText(preview[0])).toBe('Continue?\nGo');
    expect(chat()).toEqual([]);
    const updates = chat(publication());
    expect(updates).toHaveLength(1);
    expect(updates[0].final).toBe(true);
    expect(await spokenText(updates[0])).toBe('Both checks passed.');
    expect(chat(publication())).toEqual([]);
});

test('speaks questions and visible choices without the UI program or field identifiers', async () => {
    const program = 'root = Stack([a])\na = Choice("internal",["Yes","No"],"Continue?")';
    const item = { message: 'msg', key: 'page', text: 'Approval', program };
    expect(await spokenText(item)).toBe('Continue?\nYes\nNo');
    expect(await spokenText({ ...item, program: undefined, text: '```openui-lang\n' + program + '\n```' })).toBe('Continue?\nYes\nNo');
    expect(await spokenText({ ...item, program: undefined, text: 'Ready.\n~~~log\nhidden\n~~~\n\n    secret()\n' })).toBe('Ready.');
});

test('Chat drops queued Activity narration even when the same message keeps a decision card', () => {
    const reader = new ConversationSpeech();
    const history = [user, answer('done', 'stop'), wake];
    reader.observe(history, false);
    const card = '```openui-lang\nroot = Stack([a])\na = Card("Continue?",[Button("Go")])\n```';
    history.push(answer(`private notes\n${card}`, 'stop'));
    const [internal] = reader.observe(history, false).updates;
    const chat = leadConversation(history, {}, () => card).messages;
    expect(chat.at(-1)?.info.id).toBe(internal.message);
    expect(visibleSpeech(chat)(internal)).toBe(false);
    expect(visibleSpeech(history)(internal)).toBe(true);
});

test('publishing an older background result reads only the newly visible prose', async () => {
    const reader = new ConversationSpeech();
    const history = [user, answer('done', 'stop'), wake];
    reader.observe(leadConversation(history).messages, true);
    const card = '```openui-lang\nroot = Stack([a])\na = Card("Continue?",[Button("Go")])\n```';
    const result = answer('result', 'stop');
    result.parts = [{ id: 'result:text:0', messageID: 'result', sessionID, type: 'text', text: `Published.\n${card}` }];
    history.push(result);
    const preview = reader.observe(leadConversation(history, {}, () => card).messages, true);
    expect(await spokenText(preview.updates[0])).toBe('Continue?\nGo');
    history.push({ ...user, info: { ...user.info, id: 'new' } });
    reader.observe(leadConversation(history, {}, () => card).messages, true);
    const published = { result: true };
    const update = reader.observe(leadConversation(history, published).messages, true, undefined, published);
    expect(await spokenText(update.updates[0])).toBe('Published.');
});
