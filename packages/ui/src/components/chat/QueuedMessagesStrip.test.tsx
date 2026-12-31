import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { ThemeSystemContext, type ThemeContextValue } from '@/contexts/theme-system-context';
import { I18nProvider } from '@/lib/i18n';
import { getDefaultTheme } from '@/lib/theme/themes';
import { getMessageQueueKey, useMessageQueueStore, type MessageQueueTarget, type QueuedMessage } from '@/stores/messageQueueStore';
import { useUIStore } from '@/stores/useUIStore';
import { QueuedMessagesStrip } from './QueuedMessagesStrip';

const target: MessageQueueTarget = { runtimeKey: 'local', directory: '/repo', sessionId: 'ses_root' };

const queued = (id: string, content: string): QueuedMessage => ({ id, content, text: content, createdAt: 1 });

const theme = getDefaultTheme(false);
// Agent badges take their color from the theme.
const themeContext: ThemeContextValue = {
  currentTheme: theme, availableThemes: [theme], customThemeIds: [], setTheme: () => {}, customThemesLoading: false,
  reloadCustomThemes: async () => {}, importTheme: async () => theme, deleteImportedTheme: async () => {},
  themeMode: 'light', setThemeMode: () => {},
  lightThemeId: theme.metadata.id, darkThemeId: theme.metadata.id, setLightThemePreference: () => {}, setDarkThemePreference: () => {},
};

const setQueue = (...messages: QueuedMessage[]) => act(async () => {
  useMessageQueueStore.setState({ queuedMessages: messages.length ? { [getMessageQueueKey(target)]: messages } : {} });
});

describe('QueuedMessagesStrip', () => {
  let windowInstance: Window;
  let host: HTMLDivElement;
  let root: Root;
  let sent: string[];

  const renderStrip = (composerAgentName: string) => act(async () => {
    root.render(
      <I18nProvider><ThemeSystemContext.Provider value={themeContext}>
        <QueuedMessagesStrip target={target} composerAgentName={composerAgentName} onEditMessage={() => {}} onSendMessage={(id) => { sent.push(id); }} />
      </ThemeSystemContext.Provider></I18nProvider>,
    );
  });

  beforeEach(async () => {
    windowInstance = new Window({ url: 'http://localhost' });
    Object.assign(globalThis, {
      window: windowInstance,
      document: windowInstance.document,
      // The UI store persists the expanded preference.
      localStorage: windowInstance.localStorage,
      HTMLElement: windowInstance.HTMLElement,
      Element: windowInstance.Element,
      Node: windowInstance.Node,
      requestAnimationFrame: windowInstance.requestAnimationFrame.bind(windowInstance),
      cancelAnimationFrame: windowInstance.cancelAnimationFrame.bind(windowInstance),
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    sent = [];
    useMessageQueueStore.setState({ queuedMessages: {} });
    useUIStore.setState({ messageQueueExpanded: false });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await renderStrip('build');
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    await windowInstance.happyDOM.close();
    useMessageQueueStore.setState({ queuedMessages: {} });
  });

  const buttons = () => [...host.querySelectorAll('button')];
  const button = (label: string) => buttons().find((item) => item.textContent === label || item.getAttribute('aria-label') === label);

  test('a recovered draft can be edited or removed but never sent or dragged', async () => {
    try {
      await act(async () => useMessageQueueStore.setState({ quarantinedLegacyMessages: {
        [getMessageQueueKey(target)]: [{ ...queued('recovery:lost', 'Saved draft'), recoveryOnly: true }],
      } }));
      expect(host.textContent).toContain('Saved draft');
      expect(button('edit')).toBeDefined();
      expect(button('Remove from queue')).toBeDefined();
      expect(button('send')).toBeUndefined();
      await setQueue(queued('active', 'Normal row'));
      await act(async () => useUIStore.setState({ messageQueueExpanded: true }));
      expect(buttons().filter(item => item.getAttribute('aria-label') === 'Drag to reorder')).toHaveLength(1);
      expect(buttons().filter(item => item.textContent === 'send')).toHaveLength(1);
      await act(async () => button('send')?.click());
      expect(sent).toEqual(['active']);
    } finally { await act(async () => useMessageQueueStore.setState({ quarantinedLegacyMessages: {} })); }
  });

  test('claimed rows keep their verified label and lock only their own controls', async () => {
    const claimed = { ...queued('claimed', 'Original'), devin: { phase: 'claimed', label: 'Gemini Neon · XHigh',
      holdReason: 'outcome-unknown', canSend: false, canRemove: false, canEdit: false, canReorder: false } } satisfies QueuedMessage;
    const held: QueuedMessage = { ...queued('held', 'Later'), devin: { phase: 'queued', label: 'Gemini Neon · High',
      holdReason: 'stopped', canSend: true, canRemove: true, canEdit: true, canReorder: true } };
    await setQueue(claimed, held);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-expanded]')?.click());
    expect(host.textContent).toContain('Gemini Neon · XHigh');
    expect(host.textContent).toContain('Delivery unconfirmed');
    expect(host.textContent).toContain('Stopped. Choose Send');
    for (const label of ['edit', 'send', 'Remove from queue', 'Drag to reorder']) {
      const actions = buttons().filter(item => item.textContent === label || item.getAttribute('aria-label') === label);
      expect(actions.map(item => item.disabled)).toEqual([true, false]);
      if (label === 'send') await act(async () => { actions.forEach(item => item.click()); });
    }
    expect(sent).toEqual(['held']);
    await setQueue({ ...held, devin: { ...claimed.devin, phase: 'pending', canRemove: true, holdReason: 'checking-admission' } });
    expect(host.textContent).toContain('Checking delivery');
    expect(button('send')?.disabled).toBe(true);
    expect(button('edit')?.disabled).toBe(true);
    expect(button('Remove from queue')?.disabled).toBe(false);
  });

  test('a refused row stays actionable next to an identical uncertain operation', async () => {
    const refused: QueuedMessage = { ...queued('original', 'repeat'), clientKey: 'first', devin: { phase: 'queued', label: 'Neon · High',
      holdReason: 'admission-refused', canEdit: true, canRemove: true, canSend: true, canReorder: true } };
    const unknown: QueuedMessage = { ...queued('second', 'repeat'), clientKey: 'second', devin: { phase: 'unknown', label: 'Neon · High',
      holdReason: 'outcome-unknown', canEdit: false, canRemove: true, canSend: false, canReorder: false } };
    const { removeFromQueue } = useMessageQueueStore.getState();
    const removed: string[] = [];
    try {
      await act(async () => useMessageQueueStore.setState({ removeFromQueue: (_, id) => { removed.push(id); } }));
      await setQueue(refused, unknown);
      await act(async () => host.querySelector<HTMLButtonElement>('[aria-expanded]')?.click());
      expect(host.textContent).toContain('Not sent. Check permissions');
      expect(host.textContent).toContain('Delivery unconfirmed');
      expect(buttons().filter(item => item.textContent === 'edit').map(item => item.disabled)).toEqual([false, true]);
      await act(async () => {
        buttons().filter(item => item.textContent === 'send').forEach(item => item.click());
        buttons().filter(item => item.getAttribute('aria-label') === 'Remove from queue')[1].click();
      });
      expect(sent).toEqual(['original']);
      expect(removed).toEqual(['second']);
    } finally { await act(async () => useMessageQueueStore.setState({ removeFromQueue })); }
  });

  test('renders nothing while the queue is empty', () => {
    expect(host.innerHTML).toBe('');
  });

  test('one message is its own row with its actions and no header', async () => {
    await setQueue(queued('q1', 'Also pull main'));
    expect(host.textContent).toContain('Also pull main');
    expect(host.querySelector('[aria-expanded]')).toBeNull();
    expect(button('Drag to reorder')).toBeUndefined();
    await act(async () => button('send')?.click());
    expect(sent).toEqual(['q1']);
    expect(button('Remove from queue')).toBeDefined();
  });

  test('several messages collapse into a count that expands into a reorderable list', async () => {
    await setQueue(queued('q1', 'First'), queued('q2', 'Second'));
    expect(host.textContent).toContain('Queued messages 2');
    expect(host.textContent).not.toContain('First');

    const header = host.querySelector<HTMLButtonElement>('[aria-expanded]');
    expect(header?.getAttribute('aria-expanded')).toBe('false');
    await act(async () => header?.click());
    expect(header?.getAttribute('aria-expanded')).toBe('true');
    expect(useUIStore.getState().messageQueueExpanded).toBe(true);
    expect(host.textContent).toContain('First');
    expect(host.textContent).toContain('Second');
    expect(buttons().filter((item) => item.getAttribute('aria-label') === 'Drag to reorder')).toHaveLength(2);
  });

  test('a row names its captured agent only while the composer is on another one', async () => {
    const asAgent = (message: QueuedMessage, agent: string): QueuedMessage => ({ ...message, sendConfig: { providerID: 'p', modelID: 'm', agent } });
    await act(async () => useUIStore.setState({ messageQueueExpanded: true }));
    await setQueue(asAgent(queued('q1', 'First'), 'build'), asAgent(queued('q2', 'Second'), 'plan'), queued('q3', 'Third'));
    const rowText = (content: string) => [...host.querySelectorAll('.oc-composer-row')]
      .find((row) => row.textContent?.includes(content))?.textContent ?? '';

    expect(rowText('First')).not.toContain('Build');
    expect(rowText('Second')).toContain('Plan');
    expect(rowText('Third')).toBe('Thirdeditsend');

    await renderStrip('plan');
    expect(rowText('First')).toContain('Build');
    expect(rowText('Second')).not.toContain('Plan');
    expect(rowText('Third')).toBe('Thirdeditsend');
  });

  test('queued audio with the note to its saved copy counts as one attachment and keeps the note for delivery', async () => {
    const attachment = (id: string, mimeType: string) => ({
      id, file: new File(['x'], 'beeps.wav', { type: mimeType }), dataUrl: `data:${mimeType};base64,eA==`,
      mimeType, filename: 'beeps.wav', size: 1, source: 'local' as const,
    });
    const message = { ...queued('q1', 'Listen'), attachments: [attachment('a1', 'audio/wav'), attachment('a1-saved-copy', 'text/plain')] };
    await setQueue(message);
    expect(host.textContent).toContain('+1 file(s)');
    expect(host.textContent).not.toContain('+2');
    expect(useMessageQueueStore.getState().queuedMessages[getMessageQueueKey(target)]?.[0]?.attachments?.map((file) => file.id))
      .toEqual(['a1', 'a1-saved-copy']);
  });
});
