import { describe, expect, it, vi } from 'vitest';

import { GlobalKeyboardCommandController } from '../globalkeyboard';
import { ShortcutRegistry } from '../shortcuts';

function createController(allowsKeyPaths: boolean) {
    const modes = {
        getMode: vi.fn(() => 'default'),
        set: vi.fn(),
        getDefaultFocusControl: vi.fn(() => null),
    };
    const keyTips = {
        clearCurrentPath: vi.fn(),
        appendKey: vi.fn(),
    };
    const controller = new GlobalKeyboardCommandController({
        classifier: { activeElementIsEditableTextbox: () => false } as any,
        shortcuts: { eventToKeyObj: () => ({}), hasBaseKeyPath: () => false } as any,
        lifecycle: { activeModalAllowsKeyPaths: () => allowsKeyPaths } as any,
        modes: modes as any,
        keyTips: keyTips as any,
        windowBridge: { isMainWindow: true, broadcast: vi.fn() } as any,
        processKeyInActiveModal: () => false,
    });

    return { controller, modes, keyTips };
}

function altKeyEvent(): KeyboardEvent {
    return {
        key: 'Alt',
        code: 'AltLeft',
        keyCode: 18,
        altKey: true,
        ctrlKey: false,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
    } as unknown as KeyboardEvent;
}

describe('GlobalKeyboardCommandController', () => {

    it('consumes Alt and opens key tips when the active modal allows key paths', () => {
        const { controller, modes } = createController(true);
        const down = altKeyEvent();
        const up = altKeyEvent();

        controller['handleBrowserKeyDown'](down);
        controller['handleBrowserKeyUp'](up);

        expect(up.preventDefault).toHaveBeenCalled();
        expect(modes.set).toHaveBeenCalledWith('keyTips');
    });

    it('still consumes Alt when the active modal declines key paths', () => {
        const { controller, modes } = createController(false);
        const down = altKeyEvent();
        const up = altKeyEvent();

        controller['handleBrowserKeyDown'](down);
        controller['handleBrowserKeyUp'](up);

        // Consumed, so the browser does not put focus on its own menu bar.
        expect(up.preventDefault).toHaveBeenCalled();
        expect(up.stopPropagation).toHaveBeenCalled();
        // But no key tips, which is what declining key paths asks for.
        expect(modes.set).not.toHaveBeenCalled();
    });

    it('consumes Alt in desktop mode when the active modal declines key paths', () => {
        const { controller, keyTips } = createController(false);
        const down = altKeyEvent();

        controller['handleDesktopKeyDown'](down);

        expect(down.preventDefault).toHaveBeenCalled();
        expect(keyTips.clearCurrentPath).not.toHaveBeenCalled();
    });

    it('does not treat a modified Alt combination as a key tip press', () => {
        const { controller, modes } = createController(true);
        const down = { ...altKeyEvent(), key: 'S', code: 'KeyS' } as unknown as KeyboardEvent;
        const up = altKeyEvent();

        controller['handleBrowserKeyDown'](down);
        controller['handleBrowserKeyUp'](up);

        expect(up.preventDefault).not.toHaveBeenCalled();
        expect(modes.set).not.toHaveBeenCalled();
    });

    describe('shortcuts while a text box has focus', () => {

        function createWithShortcuts(typing: boolean, isMac = false) {
            const shortcuts = new ShortcutRegistry({ windowBridge: { isMainWindow: false, broadcast: vi.fn() } as any });
            const controller = new GlobalKeyboardCommandController({
                classifier: { activeElementIsEditableTextbox: () => typing } as any,
                shortcuts,
                lifecycle: { activeModalAllowsKeyPaths: () => true } as any,
                modes: { getMode: vi.fn(() => 'default'), set: vi.fn(), getDefaultFocusControl: vi.fn(() => null) } as any,
                keyTips: { clearCurrentPath: vi.fn(), appendKey: vi.fn() } as any,
                windowBridge: { isMainWindow: true, broadcast: vi.fn() } as any,
                processKeyInActiveModal: (keyObj, isTyping) => shortcuts.processKey(keyObj, -1, isTyping),
                isMac,
            });
            return { controller, shortcuts };
        }

        function keyEvent(code: string, mods: { ctrl?: boolean, meta?: boolean, alt?: boolean, shift?: boolean } = {}): KeyboardEvent {
            return {
                key: code, code,
                keyCode: 0,
                ctrlKey: !!mods.ctrl, metaKey: !!mods.meta, altKey: !!mods.alt, shiftKey: !!mods.shift,
                preventDefault: vi.fn(),
                stopPropagation: vi.fn(),
            } as unknown as KeyboardEvent;
        }

        it('runs a Ctrl combination on the way down, and only once', () => {
            const { controller, shortcuts } = createWithShortcuts(true);
            const save = vi.fn();
            shortcuts.register('Ctrl+KeyS', save, 'Save');
            const event = keyEvent('KeyS', { ctrl: true });

            controller['handleEarlyShortcutKeyDown'](event);
            controller['handleBrowserKeyDown'](event);

            expect(save).toHaveBeenCalledTimes(1);
            expect(event.preventDefault).toHaveBeenCalled();
        });

        it('runs Alt combinations and function keys from a text box', () => {
            const { controller, shortcuts } = createWithShortcuts(true);
            const spreadsheet = vi.fn();
            const restart = vi.fn();
            shortcuts.register('Alt+KeyS', spreadsheet, 'Spreadsheet');
            shortcuts.register('F9', restart, 'Restart', false);

            controller['handleEarlyShortcutKeyDown'](keyEvent('KeyS', { alt: true }));
            controller['handleEarlyShortcutKeyDown'](keyEvent('F9'));

            expect(spreadsheet).toHaveBeenCalled();
            expect(restart).toHaveBeenCalled();
        });

        it('leaves Option combinations to the text box on a Mac, where they type characters', () => {
            const { controller, shortcuts } = createWithShortcuts(true, true);
            const spreadsheet = vi.fn();
            const variables = vi.fn();
            shortcuts.register('Alt+KeyS', spreadsheet, 'Spreadsheet');
            shortcuts.register('Alt+KeyE', variables, 'Variable setup');

            for (const event of [ keyEvent('KeyS', { alt: true }), keyEvent('KeyE', { alt: true }), keyEvent('KeyE', { alt: true, shift: true }) ]) {
                controller['handleEarlyShortcutKeyDown'](event);
                controller['handleBrowserKeyDown'](event);
                expect(event.preventDefault).not.toHaveBeenCalled();
            }

            expect(spreadsheet).not.toHaveBeenCalled();
            expect(variables).not.toHaveBeenCalled();
        });

        it('still runs Cmd combinations and function keys from a text box on a Mac', () => {
            const { controller, shortcuts } = createWithShortcuts(true, true);
            const save = vi.fn();
            const restart = vi.fn();
            shortcuts.register('Ctrl+KeyS', save, 'Save');
            shortcuts.register('F9', restart, 'Restart', false);

            controller['handleEarlyShortcutKeyDown'](keyEvent('KeyS', { meta: true }));
            controller['handleEarlyShortcutKeyDown'](keyEvent('F9'));

            expect(save).toHaveBeenCalledTimes(1);
            expect(restart).toHaveBeenCalledTimes(1);
        });

        it('still runs Option combinations outside a text box on a Mac', () => {
            const { controller, shortcuts } = createWithShortcuts(false, true);
            const spreadsheet = vi.fn();
            shortcuts.register('Alt+KeyS', spreadsheet, 'Spreadsheet');
            const event = keyEvent('KeyS', { alt: true });

            controller['handleEarlyShortcutKeyDown'](event);
            controller['handleBrowserKeyDown'](event);

            expect(spreadsheet).toHaveBeenCalledTimes(1);
        });

        it('leaves plain keys and text editing combinations to the text box', () => {
            const { controller, shortcuts } = createWithShortcuts(true);
            const escape = vi.fn();
            const undo = vi.fn();
            const back = vi.fn();
            shortcuts.register('Escape', escape, 'Escape');
            shortcuts.register('Ctrl+KeyZ', undo, 'Undo');
            shortcuts.register('Alt+ArrowLeft', back, 'Back');

            for (const event of [ keyEvent('Escape'), keyEvent('KeyZ', { ctrl: true }), keyEvent('ArrowLeft', { alt: true }) ]) {
                controller['handleEarlyShortcutKeyDown'](event);
                controller['handleBrowserKeyDown'](event);
                expect(event.preventDefault).not.toHaveBeenCalled();
            }

            expect(escape).not.toHaveBeenCalled();
            expect(undo).not.toHaveBeenCalled();
            expect(back).not.toHaveBeenCalled();
        });

        it('leaves a shortcut registered not to work while typing to the text box', () => {
            const { controller, shortcuts } = createWithShortcuts(true);
            const handle = vi.fn();
            shortcuts.register('Ctrl+KeyK', handle, 'Not while typing', true, -1, false);

            controller['handleEarlyShortcutKeyDown'](keyEvent('KeyK', { ctrl: true }));

            expect(handle).not.toHaveBeenCalled();
        });

        it('still runs shortcuts outside a text box as before', () => {
            const { controller, shortcuts } = createWithShortcuts(false);
            const escape = vi.fn();
            const back = vi.fn();
            shortcuts.register('Escape', escape, 'Escape');
            shortcuts.register('Alt+ArrowLeft', back, 'Back');

            for (const event of [ keyEvent('Escape'), keyEvent('ArrowLeft', { alt: true }) ]) {
                controller['handleEarlyShortcutKeyDown'](event);
                controller['handleBrowserKeyDown'](event);
            }

            expect(escape).toHaveBeenCalledTimes(1);
            expect(back).toHaveBeenCalledTimes(1);
        });

        it('does not open key tips when Alt is released after a handled Alt shortcut', () => {
            const { controller, shortcuts } = createWithShortcuts(true);
            shortcuts.register('Alt+KeyS', vi.fn(), 'Spreadsheet');
            const modes = controller['modes'] as any;

            controller['handleBrowserKeyDown']({ ...keyEvent('AltLeft', { alt: true }), key: 'Alt' } as unknown as KeyboardEvent);
            const chord = keyEvent('KeyS', { alt: true });
            controller['handleEarlyShortcutKeyDown'](chord);
            const up = { ...keyEvent('AltLeft'), key: 'Alt' } as unknown as KeyboardEvent;
            controller['handleBrowserKeyUp'](up);

            expect(modes.set).not.toHaveBeenCalledWith('keyTips');
        });
    });

    describe('shortcut context', () => {

        function registry() {
            return new ShortcutRegistry({ windowBridge: { isMainWindow: true, broadcast: vi.fn() } as any });
        }

        it('tells a shortcut which frame its key was passed on from', () => {
            const shortcuts = registry();
            const handle = vi.fn();
            shortcuts.register('Escape', handle, 'Escape');
            const frame = {} as MessageEventSource;

            shortcuts.processKey(shortcuts.keyPathToKeyObj('Escape'), -1, false, { fromWindow: frame });

            expect(handle).toHaveBeenCalledWith({ fromWindow: frame });
        });

        it('says none for a key pressed in this window', () => {
            const shortcuts = registry();
            const handle = vi.fn();
            shortcuts.register('Escape', handle, 'Escape');

            shortcuts.processKey(shortcuts.keyPathToKeyObj('Escape'), -1);

            expect(handle).toHaveBeenCalledWith({ fromWindow: null });
        });
    });
});
