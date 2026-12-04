import { describe, expect, it, vi } from 'vitest';

import { FocusLoopKeyboardNavigation } from '../keyboardnavigation';
import { createLoopRegistry, FakeElement, setActiveElement } from './helpers';

type Requires = { [key: string]: boolean } | null;

function createNavigation(mode = 'default', requires: Requires = null, keyTipPath = '') {
    const keyTipUpdate = vi.fn();
    const registry = createLoopRegistry();
    const deactivate = vi.fn((element: HTMLElement) => {
        const loop = registry.findLoop(element)!;
        loop.state = 'registered';
        return true;
    });
    const navigator = {
        keyboardfocusableElements: vi.fn((element: FakeElement) => element.children),
        loopFocusableElements: vi.fn((elements: FakeElement[]) => elements.flatMap(element => element.children)),
        findNextElement: vi.fn(),
    };
    const navigation = new FocusLoopKeyboardNavigation({
        input: { markKeyboardInput: vi.fn() } as any,
        modes: { getMode: () => mode, set: vi.fn() } as any,
        lifecycle: { deactivate, activate: vi.fn() } as any,
        registry,
        navigator: navigator as any,
        classifier: { elementFocusDetails: () => ({ requires }) } as any,
        keyTips: { getCurrentPath: () => keyTipPath, update: keyTipUpdate } as any,
        getDirection: () => 'ltr',
    });
    return { registry, navigation, deactivate, keyTipUpdate };
}

function keyEvent(target: FakeElement, code: string, mods: { alt?: boolean, shift?: boolean } = {}): KeyboardEvent {
    return {
        target,
        code,
        key: code,
        keyCode: 0,
        altKey: !!mods.alt,
        ctrlKey: false,
        shiftKey: !!mods.shift,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
    } as unknown as KeyboardEvent;
}

describe('FocusLoopKeyboardNavigation', () => {

    describe('exit keys', () => {

        it('leave the loop in the default focus mode', () => {
            const { registry, navigation, deactivate } = createNavigation('default');
            const element = new FakeElement('loop');
            const control = element.append(new FakeElement('control'));
            const loop = registry.register(element as unknown as HTMLElement, { exitKeys: [ 'Escape' ] });
            loop.state = 'active';
            const event = keyEvent(control, 'Escape');

            navigation.exitKeyHandler(event);

            expect(deactivate).toHaveBeenCalledWith(element, { source: 'programmatic' });
            expect(event.preventDefault).toHaveBeenCalled();
            // it carries on to the controls and the page, as before
            expect(event.stopPropagation).not.toHaveBeenCalled();
        });

        it('leave Escape to a control whose popup is open', async () => {
            const { registry, navigation, deactivate } = createNavigation('keyboard');
            const element = new FakeElement('editor');
            const opener = element.append(new FakeElement('opener'));
            opener.setAttribute('aria-expanded', 'true');
            const loop = registry.register(element as unknown as HTMLElement, { exitKeys: [ 'Escape' ] });
            loop.state = 'active';

            const event = keyEvent(opener, 'Escape');
            (event as any).defaultPrevented = true;  // the control closed its popup

            navigation.exitKeyHandler(event);
            await navigation.keyPressHandler(event);

            expect(deactivate).not.toHaveBeenCalled();
        });

        it('leave the loop after all when the control with the open popup leaves Escape alone', async () => {
            // as a menu item whose submenu is open
            const { registry, navigation, deactivate } = createNavigation('keyboard');
            const menu = new FakeElement('menu');
            const item = menu.append(new FakeElement('item'));
            item.setAttribute('aria-expanded', 'true');
            const loop = registry.register(menu as unknown as HTMLElement, { exitKeys: [ 'Escape' ] });
            loop.state = 'active';
            const event = keyEvent(item, 'Escape');

            navigation.exitKeyHandler(event);
            expect(deactivate).not.toHaveBeenCalled();

            await navigation.keyPressHandler(event);
            expect(deactivate).toHaveBeenCalledWith(menu, { source: 'programmatic' });
        });

        it('leave Escape to a text box first, which may clear what is typed with it', async () => {
            const { registry, navigation, deactivate } = createNavigation('keyboard');
            const panel = new FakeElement('panel');
            const search = panel.append(new FakeElement('search'));
            (search as any).tagName = 'INPUT';
            search.setAttribute('type', 'search');
            const loop = registry.register(panel as unknown as HTMLElement, { exitKeys: [ 'Escape' ] });
            loop.state = 'active';

            const clearing = keyEvent(search, 'Escape');
            navigation.exitKeyHandler(clearing);
            (clearing as any).defaultPrevented = true;  // the box cleared its text
            await navigation.keyPressHandler(clearing);
            expect(deactivate).not.toHaveBeenCalled();

            const leaving = keyEvent(search, 'Escape');  // the box is empty now
            navigation.exitKeyHandler(leaving);
            expect(deactivate).not.toHaveBeenCalled();
            await navigation.keyPressHandler(leaving);
            expect(deactivate).toHaveBeenCalledWith(panel, { source: 'programmatic' });
        });

        it('leave the loop from one of its parts', () => {
            const { registry, navigation, deactivate } = createNavigation('keyboard');
            const element = new FakeElement('loop');
            const part = new FakeElement('part');
            const control = part.append(new FakeElement('control'));
            const loop = registry.register(element as unknown as HTMLElement, { exitKeys: [ 'Escape' ], parts: [ part as unknown as HTMLElement ] });
            loop.state = 'active';

            navigation.exitKeyHandler(keyEvent(control, 'Escape'));

            expect(deactivate).toHaveBeenCalled();
            expect(loop.state).toBe('registered');
        });

        it('are left to a control that keeps the key for itself', () => {
            const { registry, navigation, deactivate } = createNavigation('keyboard', { ArrowLeft: true, ArrowRight: true, Escape: false });
            const element = new FakeElement('menu');
            const textbox = element.append(new FakeElement('textbox'));
            const loop = registry.register(element as unknown as HTMLElement, { exitKeys: [ 'InlineArrowLeft' ] });
            loop.state = 'active';
            const event = keyEvent(textbox, 'ArrowLeft');

            navigation.exitKeyHandler(event);

            expect(deactivate).not.toHaveBeenCalled();
            expect(event.preventDefault).not.toHaveBeenCalled();
        });

        it('do nothing for a loop that is not active', () => {
            const { registry, navigation, deactivate } = createNavigation('keyboard');
            const element = new FakeElement('loop');
            const control = element.append(new FakeElement('control'));
            registry.register(element as unknown as HTMLElement, { exitKeys: [ 'Escape' ] });

            navigation.exitKeyHandler(keyEvent(control, 'Escape'));

            expect(deactivate).not.toHaveBeenCalled();
        });

        it('leave the loop in KeyTips mode, as the backstage at the top of its path', () => {
            const { registry, navigation, deactivate } = createNavigation('keyTips');
            const element = new FakeElement('loop');
            const control = element.append(new FakeElement('control'));
            const loop = registry.register(element as unknown as HTMLElement, { exitKeys: [ 'Escape' ] });
            loop.state = 'active';

            navigation.exitKeyHandler(keyEvent(control, 'Escape'));

            expect(deactivate).toHaveBeenCalledWith(element, { source: 'programmatic' });
            expect(loop.state).toBe('registered');
        });

        it('step back along the KeyTip path when the loop declines to leave', async () => {
            const { registry, navigation, deactivate, keyTipUpdate } = createNavigation('keyTips', null, 'FO');
            deactivate.mockImplementation(() => false);  // the backstage, with the path inside it
            const element = new FakeElement('loop');
            element.classList.add('menu-level');
            const control = element.append(new FakeElement('control'));
            const loop = registry.register(element as unknown as HTMLElement, { exitKeys: [ 'Escape' ] });
            loop.state = 'active';
            const event = keyEvent(control, 'Escape');

            navigation.exitKeyHandler(event);
            await navigation.keyPressHandler(event);

            expect(loop.state).toBe('active');
            expect(keyTipUpdate).toHaveBeenCalledWith({ keyTipPath: 'F' });
        });

        it('give a KeyTip key to the KeyTips to cancel before its action runs', async () => {
            const { registry, navigation, keyTipUpdate } = createNavigation('keyTips');
            const element = new FakeElement('loop');
            element.classList.add('menu-level');
            const control = element.append(new FakeElement('control'));
            registry.register(element as unknown as HTMLElement).state = 'active';
            const event = { ...keyEvent(control, 'KeyX'), key: 'x' } as unknown as KeyboardEvent;

            await navigation.keyPressHandler(event);

            expect(keyTipUpdate).toHaveBeenCalledWith({ append: 'X', keyEvent: event });
        });

        it('leave only the innermost loop, as a submenu', () => {
            const { registry, navigation, deactivate } = createNavigation('keyboard');
            const menu = new FakeElement('menu');
            const submenu = menu.append(new FakeElement('submenu'));
            const item = submenu.append(new FakeElement('item'));
            const outer = registry.register(menu as unknown as HTMLElement, { exitKeys: [ 'Escape' ] });
            const inner = registry.register(submenu as unknown as HTMLElement, { exitKeys: [ 'InlineArrowLeft' ] });
            outer.state = 'active';
            inner.state = 'active';

            navigation.exitKeyHandler(keyEvent(item, 'ArrowLeft'));

            expect(deactivate).toHaveBeenCalledWith(submenu, { source: 'programmatic' });
            expect(outer.state).toBe('active');
        });
    });

    it('tabs from a loop\'s root into its parts, and back round', async () => {
        const { registry, navigation } = createNavigation('keyboard');
        const element = new FakeElement('loop');
        element.setAttribute('fl-level', '1');
        const part = new FakeElement('part');
        const first = element.append(new FakeElement('first'));
        const last = part.append(new FakeElement('last'));
        registry.register(element as unknown as HTMLElement, { level: 1, parts: [ part as unknown as HTMLElement ] });
        (element as any).removeEventListener = vi.fn();
        setActiveElement(first);

        await navigation.keyPressHandler(keyEvent(first, 'Tab'));
        expect(document.activeElement).toBe(last);

        await navigation.keyPressHandler(keyEvent(last, 'Tab'));
        expect(document.activeElement).toBe(first);
    });
});
