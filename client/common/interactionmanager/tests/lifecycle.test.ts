import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createLifecycleContext, createLoop, FakeElement, FakeSelectElement, LifecycleTestContext, setActiveElement } from './helpers';

describe('FocusLoopLifecycle', () => {
    let ctx: LifecycleTestContext;

    beforeEach(() => {
        ctx = createLifecycleContext();
    });

    it('activates a registered loop from focusin', () => {
        const { element, loop } = createLoop(ctx, 'loop');
        const child = element.append(new FakeElement('child'));
        const activated = vi.fn();
        loop.on('activate', activated);

        ctx.lifecycle.handleFocusIn(child as unknown as HTMLElement, []);

        expect(loop.state).toBe('active');
        expect(activated).toHaveBeenCalledOnce();
    });

    it('deactivates a non-modal loop when focus moves outside it', () => {
        vi.useFakeTimers();
        try {
            const { element, loop } = createLoop(ctx, 'loop');
            const child = element.append(new FakeElement('child'));
            const outside = ctx.body.append(new FakeElement('outside'));
            const deactivated = vi.fn();
            loop.on('deactivate', deactivated);

            ctx.lifecycle.handleFocusIn(child as unknown as HTMLElement, []);
            vi.advanceTimersByTime(201);
            ctx.lifecycle.handleFocusIn(outside as unknown as HTMLElement, []);

            expect(loop.state).toBe('registered');
            expect(deactivated).toHaveBeenCalledOnce();
        }
        finally {
            vi.useRealTimers();
        }
    });

    it('does not activate a keyToEnter child loop from passive root focus', () => {
        const parent = createLoop(ctx, 'parent');
        const child = createLoop(ctx, 'child', { keyToEnter: true }, parent.element);
        const parentControl = parent.element.append(new FakeElement('parent-control'));

        ctx.lifecycle.handleFocusIn(parentControl as unknown as HTMLElement, []);
        ctx.lifecycle.handleFocusIn(child.element as unknown as HTMLElement, []);

        expect(parent.loop.state).toBe('active');
        expect(child.loop.state).toBe('registered');
    });

    it('activates a keyToEnter modal and moves to initial focus on explicit activation', () => {
        const { element, loop } = createLoop(ctx, 'modal', { keyToEnter: true, modal: true });
        const first = element.append(new FakeElement('first'));
        ctx.navigator.keyboardfocusableElements.mockReturnValue([first]);
        setActiveElement(element);

        ctx.lifecycle.activate(element as unknown as HTMLElement);

        expect(document.activeElement).toBe(first);
        expect(loop.state).toBe('active');
        expect(ctx.lifecycle.activeModal).toBe(loop);
    });

    it('keeps an active keyToEnter modal active when its root receives focus', () => {
        const { element, loop } = createLoop(ctx, 'modal', { keyToEnter: true, modal: true });
        const child = element.append(new FakeElement('child'));

        ctx.lifecycle.activate(element as unknown as HTMLElement, { withMouse: true });
        setActiveElement(child);
        ctx.lifecycle.handleFocusIn(child as unknown as HTMLElement, []);

        setActiveElement(element);
        ctx.lifecycle.handleFocusIn(element as unknown as HTMLElement, []);

        expect(loop.state).toBe('active');
        expect(document.activeElement).toBe(child);
        expect(ctx.lifecycle.activeModal).toBe(loop);
    });

    it('traps passive focus outside an active modal', () => {
        const { element, loop } = createLoop(ctx, 'modal', { modal: true });
        const outside = ctx.body.append(new FakeElement('outside'));

        ctx.lifecycle.activate(element as unknown as HTMLElement, { withMouse: true });
        setActiveElement(outside);
        ctx.lifecycle.handleFocusIn(outside as unknown as HTMLElement, []);

        expect(loop.state).toBe('active');
        expect(ctx.navigator.findFocusableElement.mock.calls[0][0]).toBe(element);
        expect(document.activeElement).toBe(element);
    });

    it('keeps the current focused child when explicitly activating its loop', () => {
        const { element, loop } = createLoop(ctx, 'loop');
        const first = element.append(new FakeElement('first'));
        const focused = element.append(new FakeElement('focused'));
        ctx.navigator.keyboardfocusableElements.mockReturnValue([first]);
        setActiveElement(focused);

        ctx.lifecycle.activate(element as unknown as HTMLElement);

        expect(loop.state).toBe('active');
        expect(document.activeElement).toBe(focused);
    });

    it('restores focus to the previous child when an active loop root receives focus', () => {
        const { element, loop } = createLoop(ctx, 'loop');
        const child = element.append(new FakeElement('child'));

        ctx.lifecycle.handleFocusIn(child as unknown as HTMLElement, []);

        setActiveElement(element);
        ctx.lifecycle.handleFocusIn(element as unknown as HTMLElement, [], child as unknown as HTMLElement);

        expect(loop.state).toBe('active');
        expect(document.activeElement).toBe(child);
    });

    it('allows pending modal activation through an existing modal trap', () => {
        const modalA = createLoop(ctx, 'modal-a', { modal: true });
        const modalB = createLoop(ctx, 'modal-b', { modal: true });

        ctx.lifecycle.activate(modalA.element as unknown as HTMLElement, { withMouse: true });
        ctx.lifecycle.activate(modalB.element as unknown as HTMLElement, { withMouse: true });

        expect(modalA.loop.state).toBe('active');
        expect(modalB.loop.state).toBe('active');
        expect(ctx.lifecycle.activeModal).toBe(modalB.loop);
    });

    it('restores focus into a newly active loop when focus moves outside during stabilization', () => {
        const { element, loop } = createLoop(ctx, 'loop');
        const child = element.append(new FakeElement('child'));
        const outside = ctx.body.append(new FakeElement('outside'));
        const deactivated = vi.fn();
        loop.on('deactivate', deactivated);

        ctx.lifecycle.handleFocusIn(child as unknown as HTMLElement, []);
        setActiveElement(outside);
        ctx.lifecycle.handleFocusIn(outside as unknown as HTMLElement, []);

        expect(loop.state).toBe('active');
        expect(document.activeElement).toBe(child);
        expect(deactivated).not.toHaveBeenCalled();
    });

    it('restores focus into a newly active loop when focus moves to null during stabilization', () => {
        vi.useFakeTimers();
        try {
            const { element, loop } = createLoop(ctx, 'loop');
            const child = element.append(new FakeElement('child'));
            const deactivated = vi.fn();
            loop.on('deactivate', deactivated);

            ctx.lifecycle.handleFocusIn(child as unknown as HTMLElement, []);
            setActiveElement(ctx.body);
            ctx.lifecycle.handleFocusOut({ target: child, relatedTarget: null } as unknown as FocusEvent);

            expect(document.activeElement).toBe(ctx.body);

            vi.advanceTimersByTime(0);

            expect(loop.state).toBe('active');
            expect(document.activeElement).toBe(child);
            expect(deactivated).not.toHaveBeenCalled();
            expect(ctx.modes.scheduleDefaultModeReset).not.toHaveBeenCalled();
        }
        finally {
            vi.useRealTimers();
        }
    });

    it('restores the default focus control when it blurs to nothing', () => {
        vi.useFakeTimers();
        try {
            const focusCell = ctx.body.append(new FakeElement('focusCell'));
            ctx.modes.shouldRestoreDefaultFocusControl.mockImplementation((target, relatedTarget) => target === focusCell && relatedTarget === null);
            ctx.modes.restoreDefaultFocusControl.mockImplementation(() => focusCell.focus());

            ctx.lifecycle.handleFocusIn(focusCell as unknown as HTMLElement, []);
            setActiveElement(ctx.body);
            ctx.lifecycle.handleFocusOut({ target: focusCell, relatedTarget: null } as unknown as FocusEvent);
            vi.advanceTimersByTime(0);

            expect(ctx.modes.restoreDefaultFocusControl).toHaveBeenCalledOnce();
            expect(document.activeElement).toBe(focusCell);
            expect(ctx.modes.scheduleDefaultModeReset).not.toHaveBeenCalled();
        }
        finally {
            vi.useRealTimers();
        }
    });

    it('does not restore focus during native select focus transitions', () => {
        vi.useFakeTimers();
        try {
            const { element, loop } = createLoop(ctx, 'loop');
            const select = element.append(new FakeSelectElement('select'));
            const deactivated = vi.fn();
            loop.on('deactivate', deactivated);

            ctx.lifecycle.handleFocusIn(select as unknown as HTMLElement, []);
            setActiveElement(ctx.body);
            ctx.lifecycle.handleFocusOut({ target: select, relatedTarget: null } as unknown as FocusEvent);
            vi.advanceTimersByTime(0);

            expect(loop.state).toBe('active');
            expect(document.activeElement).toBe(ctx.body);
            expect(deactivated).not.toHaveBeenCalled();
            expect(ctx.modes.scheduleDefaultModeReset).not.toHaveBeenCalled();
            expect(ctx.navigator.findFocusableElement).not.toHaveBeenCalled();
        }
        finally {
            vi.useRealTimers();
        }
    });

    it('restores default focus once a later pointerdown proves a native select transition really closed', () => {
        vi.useFakeTimers();
        try {
            const { element, loop } = createLoop(ctx, 'loop');
            const select = element.append(new FakeSelectElement('select'));
            const outside = ctx.body.append(new FakeElement('outside'));
            const deactivated = vi.fn();
            loop.on('deactivate', deactivated);

            ctx.lifecycle.handleFocusIn(select as unknown as HTMLElement, []);
            vi.advanceTimersByTime(201);
            setActiveElement(ctx.body);
            ctx.lifecycle.handleFocusOut({ target: select, relatedTarget: null } as unknown as FocusEvent);
            vi.advanceTimersByTime(0);

            // Still nothing focused yet: a real popup could still be open,
            // so nothing should have been restored.
            expect(ctx.modes.scheduleDefaultModeReset).not.toHaveBeenCalled();

            // A click landing on the page (not inside a native popup, which
            // would never reach this listener) proves the popup is gone.
            ctx.lifecycle.reconcilePointerDown(outside as unknown as Element);
            vi.runAllTimers();

            expect(ctx.modes.scheduleDefaultModeReset).toHaveBeenCalledOnce();
        }
        finally {
            vi.useRealTimers();
        }
    });

    it('restores default focus when the same click both dismisses the popup and reaches the page', () => {
        // pointerdown fires before the mousedown that blurs the select, so
        // reconcilePointerDown() runs before deferUnknownFocusOut() has even
        // scheduled its own resolver - the flag isn't set yet when this is
        // called, only shortly after. This is the actual click-away sequence
        // from a live click, unlike the tests above which use an
        // already-settled flag from a prior, separate interaction.
        vi.useFakeTimers();
        try {
            const { element, loop } = createLoop(ctx, 'loop');
            const select = element.append(new FakeSelectElement('select'));
            const outside = ctx.body.append(new FakeElement('outside'));
            loop.on('deactivate', vi.fn());

            ctx.lifecycle.handleFocusIn(select as unknown as HTMLElement, []);
            vi.advanceTimersByTime(201);

            // pointerdown, still while the select has focus.
            ctx.lifecycle.reconcilePointerDown(outside as unknown as Element);

            // mousedown's default action blurs the select immediately after.
            setActiveElement(ctx.body);
            ctx.lifecycle.handleFocusOut({ target: select, relatedTarget: null } as unknown as FocusEvent);

            vi.runAllTimers();

            expect(ctx.modes.scheduleDefaultModeReset).toHaveBeenCalledOnce();
        }
        finally {
            vi.useRealTimers();
        }
    });

    it('does not restore default focus on a later pointerdown if something already took focus', () => {
        vi.useFakeTimers();
        try {
            const { element, loop } = createLoop(ctx, 'loop');
            const select = element.append(new FakeSelectElement('select'));
            const outside = ctx.body.append(new FakeElement('outside'));
            loop.on('deactivate', vi.fn());

            ctx.lifecycle.handleFocusIn(select as unknown as HTMLElement, []);
            vi.advanceTimersByTime(201);
            setActiveElement(ctx.body);
            ctx.lifecycle.handleFocusOut({ target: select, relatedTarget: null } as unknown as FocusEvent);
            vi.advanceTimersByTime(0);

            ctx.lifecycle.reconcilePointerDown(outside as unknown as Element);
            setActiveElement(outside);
            vi.runAllTimers();

            expect(ctx.modes.scheduleDefaultModeReset).not.toHaveBeenCalled();
        }
        finally {
            vi.useRealTimers();
        }
    });

    it('cancels deferred null focusout handling when focusin arrives', () => {
        vi.useFakeTimers();
        try {
            const { element, loop } = createLoop(ctx, 'loop');
            const child = element.append(new FakeElement('child'));
            const outside = ctx.body.append(new FakeElement('outside'));
            const deactivated = vi.fn();
            loop.on('deactivate', deactivated);

            ctx.lifecycle.handleFocusIn(child as unknown as HTMLElement, []);
            vi.advanceTimersByTime(201);
            setActiveElement(outside);
            ctx.lifecycle.handleFocusOut({ target: child, relatedTarget: null } as unknown as FocusEvent);
            ctx.lifecycle.handleFocusIn(outside as unknown as HTMLElement, []);
            vi.advanceTimersByTime(0);

            expect(loop.state).toBe('registered');
            expect(deactivated).toHaveBeenCalledOnce();
            expect(ctx.modes.scheduleDefaultModeReset).not.toHaveBeenCalled();
        }
        finally {
            vi.useRealTimers();
        }
    });

    it('uses activeElement when no focusin follows a null focusout', () => {
        vi.useFakeTimers();
        try {
            const { element, loop } = createLoop(ctx, 'loop');
            const child = element.append(new FakeElement('child'));
            const outside = ctx.body.append(new FakeElement('outside'));
            const deactivated = vi.fn();
            loop.on('deactivate', deactivated);

            ctx.lifecycle.handleFocusIn(child as unknown as HTMLElement, []);
            vi.advanceTimersByTime(201);
            setActiveElement(outside);
            ctx.lifecycle.handleFocusOut({ target: child, relatedTarget: null } as unknown as FocusEvent);
            vi.advanceTimersByTime(0);

            expect(loop.state).toBe('registered');
            expect(deactivated).toHaveBeenCalledOnce();
            expect(ctx.modes.scheduleDefaultModeReset).not.toHaveBeenCalled();
        }
        finally {
            vi.useRealTimers();
        }
    });

    it('deactivates normally when focus moves outside after stabilization expires', () => {
        vi.useFakeTimers();
        try {
            const { element, loop } = createLoop(ctx, 'loop');
            const child = element.append(new FakeElement('child'));
            const outside = ctx.body.append(new FakeElement('outside'));
            const deactivated = vi.fn();
            loop.on('deactivate', deactivated);

            ctx.lifecycle.handleFocusIn(child as unknown as HTMLElement, []);
            vi.advanceTimersByTime(201);
            setActiveElement(outside);
            ctx.lifecycle.handleFocusIn(outside as unknown as HTMLElement, []);

            expect(loop.state).toBe('registered');
            expect(deactivated).toHaveBeenCalledOnce();
        }
        finally {
            vi.useRealTimers();
        }
    });

    it('restores a suspended modal when the active modal deactivates', () => {
        const modalA = createLoop(ctx, 'modal-a', { modal: true });
        const modalB = createLoop(ctx, 'modal-b', { modal: true });

        ctx.lifecycle.activate(modalA.element as unknown as HTMLElement, { withMouse: true });
        ctx.lifecycle.activate(modalB.element as unknown as HTMLElement, { withMouse: true });
        ctx.lifecycle.deactivate(modalB.element as unknown as HTMLElement, { source: 'programmatic' });

        expect(modalB.loop.state).toBe('registered');
        expect(modalA.loop.state).toBe('active');
        expect(ctx.lifecycle.activeModal).toBe(modalA.loop);
        expect(document.activeElement).toBe(modalA.element);
    });

    it('keeps a loop active when deactivate is cancelled', () => {
        const { element, loop } = createLoop(ctx, 'loop');
        loop.on('deactivate', event => {
            event.cancel = true;
        });

        ctx.lifecycle.activate(element as unknown as HTMLElement, { withMouse: true });
        const result = ctx.lifecycle.deactivate(element as unknown as HTMLElement, { source: 'programmatic' });

        expect(result).toBe(false);
        expect(loop.state).toBe('active');
    });

    it('passes focus to an exit selector on programmatic deactivation', () => {
        const exit = ctx.body.append(new FakeElement('exit'));
        exit.setAttribute('tabindex', '0');
        const { element, loop } = createLoop(ctx, 'loop', { exitSelector: exit as unknown as HTMLElement });

        ctx.lifecycle.activate(element as unknown as HTMLElement, { withMouse: true });
        const result = ctx.lifecycle.deactivate(element as unknown as HTMLElement, { source: 'programmatic' });

        expect(result).toBe(true);
        expect(loop.state).toBe('registered');
        expect(document.activeElement).toBe(exit);
    });

    it('does not pass focus to an exit selector on focus-transfer deactivation', () => {
        const exit = ctx.body.append(new FakeElement('exit'));
        exit.setAttribute('tabindex', '0');
        const { element } = createLoop(ctx, 'loop', { exitSelector: exit as unknown as HTMLElement });

        ctx.lifecycle.activate(element as unknown as HTMLElement, { withMouse: true });
        const result = ctx.lifecycle.deactivate(element as unknown as HTMLElement, { source: 'focus-transfer' });

        expect(result).toBe(false);
        expect(document.activeElement).toBe(element);
    });

    it('runs deactivate handlers on deactivation', () => {
        const { element, loop } = createLoop(ctx, 'loop');
        const close = vi.fn();
        loop.on('deactivate', close);

        ctx.lifecycle.activate(element as unknown as HTMLElement, { withMouse: true });
        const result = ctx.lifecycle.deactivate(element as unknown as HTMLElement, { source: 'programmatic' });

        expect(close).toHaveBeenCalledOnce();
        expect(result).toBe(false);
        expect(loop.state).toBe('registered');
    });

    it('refreshes active loop activation options on reactivation', () => {
        const exit = ctx.body.append(new FakeElement('exit'));
        exit.setAttribute('tabindex', '0');
        const { element } = createLoop(ctx, 'loop');
        const activated = vi.fn();
        ctx.registry.findLoop(element)!.on('activate', activated);

        ctx.lifecycle.activate(element as unknown as HTMLElement, { withMouse: true });
        ctx.lifecycle.activate(element as unknown as HTMLElement, {
            withMouse: true,
            exitSelector: exit as unknown as HTMLElement,
            closeFocusMode: 'keyboard',
        });
        ctx.lifecycle.deactivate(element as unknown as HTMLElement, { source: 'programmatic' });

        expect(activated).toHaveBeenCalledTimes(2);
        expect(document.activeElement).toBe(exit);
        expect(ctx.modes.set).toHaveBeenCalledWith('keyboard');
    });

    it('does not pass focus to an exit selector on mouse deactivation', () => {
        const exit = ctx.body.append(new FakeElement('exit'));
        exit.setAttribute('tabindex', '0');
        const { element } = createLoop(ctx, 'loop', { exitSelector: exit as unknown as HTMLElement });

        ctx.lifecycle.activate(element as unknown as HTMLElement, { withMouse: true });
        const result = ctx.lifecycle.deactivate(element as unknown as HTMLElement, { source: 'mouse' });

        expect(result).toBe(false);
        expect(document.activeElement).toBe(element);
    });

    it('restores a modal initial focus mode when deactivating without focus passing', () => {
        ctx.modes.getMode.mockReturnValue('keyboard');
        const { element } = createLoop(ctx, 'modal', { modal: true });

        ctx.lifecycle.activate(element as unknown as HTMLElement, { withMouse: true });
        ctx.lifecycle.deactivate(element as unknown as HTMLElement, { source: 'programmatic' });

        expect(ctx.modes.set).toHaveBeenCalledWith('keyboard');
    });

    it('keeps the active modal while focus ownership moves to a contained child loop', () => {
        const modal = createLoop(ctx, 'modal', { modal: true });
        const child = createLoop(ctx, 'child', {}, modal.element);
        const childControl = child.element.append(new FakeElement('child-control'));

        ctx.lifecycle.activate(modal.element as unknown as HTMLElement, { withMouse: true });
        ctx.lifecycle.handleFocusIn(childControl as unknown as HTMLElement, []);

        expect(modal.loop.state).toBe('active');
        expect(child.loop.state).toBe('active');
        expect(ctx.lifecycle.activeModal).toBe(modal.loop);
    });

    it('keeps a contained child loop active when the active modal root receives focus', () => {
        const modal = createLoop(ctx, 'modal', { modal: true });
        const child = createLoop(ctx, 'child', {}, modal.element);
        const childControl = child.element.append(new FakeElement('child-control'));
        const childDeactivated = vi.fn();
        child.loop.on('deactivate', childDeactivated);
        ctx.navigator.findFocusableElement.mockImplementation(() => childControl.focus());

        ctx.lifecycle.activate(modal.element as unknown as HTMLElement, { withMouse: true });
        ctx.lifecycle.handleFocusIn(childControl as unknown as HTMLElement, []);

        setActiveElement(modal.element);
        ctx.lifecycle.handleFocusIn(modal.element as unknown as HTMLElement, []);

        expect(child.loop.state).toBe('active');
        expect(childDeactivated).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(childControl);
        expect(ctx.lifecycle.activeModal).toBe(modal.loop);
    });

    it('keeps a non-modal parent active while focus ownership moves to a contained child loop', () => {
        const parent = createLoop(ctx, 'parent');
        const child = createLoop(ctx, 'child', {}, parent.element);
        const parentControl = parent.element.append(new FakeElement('parent-control'));
        const childControl = child.element.append(new FakeElement('child-control'));

        ctx.lifecycle.handleFocusIn(parentControl as unknown as HTMLElement, []);
        ctx.lifecycle.handleFocusIn(childControl as unknown as HTMLElement, []);

        expect(parent.loop.state).toBe('active');
        expect(child.loop.state).toBe('active');
    });

    it('deactivates a contained child loop when focus returns to its non-modal parent', () => {
        vi.useFakeTimers();
        try {
            const parent = createLoop(ctx, 'parent');
            const child = createLoop(ctx, 'child', {}, parent.element);
            const parentControl = parent.element.append(new FakeElement('parent-control'));
            const childControl = child.element.append(new FakeElement('child-control'));
            const childDeactivated = vi.fn();
            child.loop.on('deactivate', childDeactivated);

            ctx.lifecycle.handleFocusIn(parentControl as unknown as HTMLElement, []);
            ctx.lifecycle.handleFocusIn(childControl as unknown as HTMLElement, []);
            vi.advanceTimersByTime(201);
            ctx.lifecycle.handleFocusIn(parentControl as unknown as HTMLElement, []);

            expect(parent.loop.state).toBe('active');
            expect(child.loop.state).toBe('registered');
            expect(childDeactivated).toHaveBeenCalledOnce();
        }
        finally {
            vi.useRealTimers();
        }
    });

    it('clears focused loop state when an active loop is removed', () => {
        const { element, loop } = createLoop(ctx, 'loop');

        ctx.lifecycle.activate(element as unknown as HTMLElement, { withMouse: true });
        ctx.lifecycle.remove(element as unknown as HTMLElement);

        expect(loop.state).toBe('removed');
        expect(ctx.registry.findLoop(element)).toBeUndefined();
        expect(() => ctx.lifecycle.deactivate(element as unknown as HTMLElement, { source: 'programmatic' })).not.toThrow();
        expect(ctx.lifecycle.deactivate(element as unknown as HTMLElement, { source: 'programmatic' })).toBe(false);
    });

    it('clears active modal state when an active modal is removed', () => {
        const { element, loop } = createLoop(ctx, 'modal', { modal: true });
        const outside = ctx.body.append(new FakeElement('outside'));

        ctx.lifecycle.activate(element as unknown as HTMLElement, { withMouse: true });
        ctx.lifecycle.remove(element as unknown as HTMLElement);
        ctx.lifecycle.handleFocusIn(outside as unknown as HTMLElement, []);

        expect(loop.state).toBe('removed');
        expect(ctx.lifecycle.activeModal).toBeNull();
        expect(ctx.navigator.findFocusableElement).not.toHaveBeenCalled();
    });

    it('clears a disconnected suspended modal when restoring after active modal deactivates', () => {
        const modalA = createLoop(ctx, 'modal-a', { modal: true });
        const modalB = createLoop(ctx, 'modal-b', { modal: true });

        ctx.lifecycle.activate(modalA.element as unknown as HTMLElement, { withMouse: true });
        ctx.lifecycle.activate(modalB.element as unknown as HTMLElement, { withMouse: true });
        modalA.element.isConnected = false;
        ctx.lifecycle.deactivate(modalB.element as unknown as HTMLElement, { source: 'programmatic' });

        expect(modalA.loop.state).toBe('registered');
        expect(ctx.lifecycle.activeModal).toBeNull();
        expect(document.activeElement).toBe(modalB.element);
    });

    it('releases an active loop whose element leaves the document', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            const { element, loop } = createLoop(ctx, 'loop');
            const child = element.append(new FakeElement('child'));
            const outside = ctx.body.append(new FakeElement('outside'));

            ctx.lifecycle.handleFocusIn(child as unknown as HTMLElement, []);
            element.isConnected = false;
            setActiveElement(outside);
            ctx.lifecycle.handleFocusIn(outside as unknown as HTMLElement, []);

            expect(loop.state).toBe('registered');
            expect(document.activeElement).toBe(outside);
            expect(warn).toHaveBeenCalled();
        }
        finally {
            warn.mockRestore();
        }
    });

    it('stops trapping focus when an active modal element leaves the document', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            const { element, loop } = createLoop(ctx, 'modal', { modal: true });
            const outside = ctx.body.append(new FakeElement('outside'));

            ctx.lifecycle.activate(element as unknown as HTMLElement, { withMouse: true });
            element.isConnected = false;
            setActiveElement(outside);
            ctx.lifecycle.handleFocusIn(outside as unknown as HTMLElement, []);

            expect(loop.state).toBe('registered');
            expect(ctx.lifecycle.activeModal).toBeNull();
            expect(ctx.navigator.findFocusableElement).not.toHaveBeenCalled();
            expect(document.activeElement).toBe(outside);
            expect(ctx.modes.setDefault).toHaveBeenLastCalledWith('default', {});
        }
        finally {
            warn.mockRestore();
        }
    });

    it('promotes a suspended modal when the active modal element leaves the document', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            const modalA = createLoop(ctx, 'modal-a', { modal: true });
            const modalB = createLoop(ctx, 'modal-b', { modal: true });
            const outside = ctx.body.append(new FakeElement('outside'));

            ctx.lifecycle.activate(modalA.element as unknown as HTMLElement, { withMouse: true });
            ctx.lifecycle.activate(modalB.element as unknown as HTMLElement, { withMouse: true });
            modalB.element.isConnected = false;
            setActiveElement(outside);
            ctx.lifecycle.handleFocusIn(outside as unknown as HTMLElement, []);

            expect(modalB.loop.state).toBe('registered');
            expect(ctx.lifecycle.activeModal).toBe(modalA.loop);
            expect(ctx.navigator.findFocusableElement.mock.calls[0][0]).toBe(modalA.element);
        }
        finally {
            warn.mockRestore();
        }
    });

    it('restores the default focus mode when an active modal is removed', () => {
        const { element, loop } = createLoop(ctx, 'modal', { modal: true });

        ctx.lifecycle.activate(element as unknown as HTMLElement, { withMouse: true });
        expect(ctx.modes.setDefault).toHaveBeenLastCalledWith('hover', {});

        ctx.lifecycle.remove(element as unknown as HTMLElement);

        expect(loop.state).toBe('removed');
        expect(ctx.lifecycle.activeModal).toBeNull();
        expect(ctx.modes.setDefault).toHaveBeenLastCalledWith('default', {});
    });

    it('does not allow mouse deactivation to be cancelled', () => {
        const { element, loop } = createLoop(ctx, 'loop');
        loop.on('deactivate', event => {
            event.cancel = true;
        });

        ctx.lifecycle.activate(element as unknown as HTMLElement, { withMouse: true });
        const result = ctx.lifecycle.deactivate(element as unknown as HTMLElement, { source: 'mouse' });

        expect(result).toBe(false);
        expect(loop.state).toBe('registered');
    });

    it('traps passive focus into another modal without pending activation', () => {
        const modalA = createLoop(ctx, 'modal-a', { modal: true });
        const modalB = createLoop(ctx, 'modal-b', { modal: true });

        ctx.lifecycle.activate(modalA.element as unknown as HTMLElement, { withMouse: true });
        setActiveElement(modalB.element);
        ctx.lifecycle.handleFocusIn(modalB.element as unknown as HTMLElement, []);

        expect(modalA.loop.state).toBe('active');
        expect(modalB.loop.state).toBe('registered');
        expect(ctx.lifecycle.activeModal).toBe(modalA.loop);
        expect(document.activeElement).toBe(modalA.element);
    });

    it('deactivates every suspended modal it unwinds past', () => {
        const modalA = createLoop(ctx, 'modal-a', { modal: true });
        const modalB = createLoop(ctx, 'modal-b', { modal: true });
        const modalC = createLoop(ctx, 'modal-c', { modal: true });
        const modalD = createLoop(ctx, 'modal-d', { modal: true });
        const plain = createLoop(ctx, 'plain');
        const deactivated: string[] = [];

        for (const modal of [modalA, modalB, modalC, modalD]) {
            modal.loop.on('deactivate', () => deactivated.push(modal.element.name));
            ctx.lifecycle.activate(modal.element as unknown as HTMLElement, { withMouse: true });
        }

        ctx.lifecycle.activate(plain.element as unknown as HTMLElement, { withMouse: true });

        expect(modalA.loop.state).toBe('registered');
        expect(modalB.loop.state).toBe('registered');
        expect(modalC.loop.state).toBe('registered');
        expect(modalD.loop.state).toBe('registered');
        expect(deactivated.sort()).toEqual(['modal-a', 'modal-b', 'modal-c', 'modal-d']);
        expect(plain.loop.state).toBe('active');
        expect(ctx.lifecycle.activeModal).toBeNull();
    });

    it('keeps the active modal when a suspended modal deactivates', () => {
        const modalA = createLoop(ctx, 'modal-a', { modal: true });
        const modalB = createLoop(ctx, 'modal-b', { modal: true });

        ctx.lifecycle.activate(modalA.element as unknown as HTMLElement, { withMouse: true });
        ctx.lifecycle.activate(modalB.element as unknown as HTMLElement, { withMouse: true });
        ctx.lifecycle.deactivate(modalA.element as unknown as HTMLElement, { source: 'programmatic' });

        expect(modalA.loop.state).toBe('registered');
        expect(modalB.loop.state).toBe('active');
        expect(ctx.lifecycle.activeModal).toBe(modalB.loop);
    });

    it('does not strand a loop activated by a deactivate handler', () => {
        vi.useFakeTimers();
        try {
            const first = createLoop(ctx, 'first');
            const second = createLoop(ctx, 'second');
            const third = createLoop(ctx, 'third');

            ctx.lifecycle.activate(first.element as unknown as HTMLElement, { withMouse: true });
            first.loop.on('deactivate', () => {
                ctx.lifecycle.activate(third.element as unknown as HTMLElement, { withMouse: true });
            });
            vi.advanceTimersByTime(201);

            setActiveElement(second.element);
            ctx.lifecycle.handleFocusIn(second.element as unknown as HTMLElement, []);

            expect(first.loop.state).toBe('registered');
            expect(second.loop.state).toBe('active');
            expect(third.loop.state).toBe('registered');
        }
        finally {
            vi.useRealTimers();
        }
    });

    it('keeps an outer activation visible while a nested activation completes', () => {
        const parent = createLoop(ctx, 'parent');
        const child = createLoop(ctx, 'child', { level: 2 }, parent.element);
        const other = createLoop(ctx, 'other');
        let activatingInsideParent: boolean | null = null;

        child.loop.on('activate', () => {
            ctx.lifecycle.activate(other.element as unknown as HTMLElement, { withMouse: true });
            activatingInsideParent = ctx.lifecycle.hasActivatingLoopInside(parent.element as unknown as HTMLElement);
        });

        ctx.lifecycle.activate(child.element as unknown as HTMLElement, { withMouse: true });

        expect(activatingInsideParent).toBe(true);
    });

    it('does not leave a pending activation behind when activated during deactivation', () => {
        vi.useFakeTimers();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            const modalA = createLoop(ctx, 'modal-a', { modal: true });
            const modalB = createLoop(ctx, 'modal-b', { modal: true });

            ctx.lifecycle.activate(modalB.element as unknown as HTMLElement, { withMouse: true });
            modalB.loop.on('deactivate', () => {
                ctx.lifecycle.activate(modalB.element as unknown as HTMLElement, { withMouse: true });
            });
            ctx.lifecycle.deactivate(modalB.element as unknown as HTMLElement, { source: 'programmatic' });
            expect(modalB.loop.state).toBe('registered');

            ctx.lifecycle.activate(modalA.element as unknown as HTMLElement, { withMouse: true });
            vi.advanceTimersByTime(201);

            setActiveElement(modalB.element);
            ctx.lifecycle.handleFocusIn(modalB.element as unknown as HTMLElement, []);

            expect(modalB.loop.state).toBe('registered');
            expect(ctx.lifecycle.activeModal).toBe(modalA.loop);
            expect(document.activeElement).toBe(modalA.element);
        }
        finally {
            warn.mockRestore();
            vi.useRealTimers();
        }
    });

    it('makes an inertWhenInactive loop inert whenever it is not active', () => {
        const { element, loop } = createLoop(ctx, 'modal', { modal: true, inertWhenInactive: true });

        ctx.registry.blockInactiveFocus(loop);
        expect(element.hasAttribute('inert')).toBe(true);

        ctx.lifecycle.activate(element as unknown as HTMLElement, { withMouse: true });
        expect(loop.state).toBe('active');
        expect(element.hasAttribute('inert')).toBe(false);

        ctx.lifecycle.deactivate(element as unknown as HTMLElement, { source: 'programmatic' });
        expect(loop.state).toBe('registered');
        expect(element.hasAttribute('inert')).toBe(true);
    });

    it('stays focusable when activated before it can take focus, and activates when focus arrives', () => {
        const { element, loop } = createLoop(ctx, 'modal', { modal: true, inertWhenInactive: true });
        element.setAttribute('tabindex', '-1');
        ctx.registry.blockInactiveFocus(loop);
        ctx.navigator.keyboardfocusableElements.mockReturnValue([]);

        // Shown, but the browser has not rendered it as visible yet, so
        // nothing in it can take focus.
        element.visibility = 'hidden';
        ctx.lifecycle.activate(element as unknown as HTMLElement);

        expect(loop.state).toBe('registered');
        expect(element.hasAttribute('inert')).toBe(false);

        // Now visible, and its contents focus themselves.
        element.visibility = 'visible';
        const search = element.append(new FakeElement('search'));
        setActiveElement(search);
        ctx.lifecycle.handleFocusIn(search as unknown as HTMLElement, []);

        expect(loop.state).toBe('active');
        expect(element.hasAttribute('inert')).toBe(false);
        expect(ctx.lifecycle.activeModal).toBe(loop);
    });

    it('blocks focus again once an inertWhenInactive loop is deactivated', () => {
        const { element, loop } = createLoop(ctx, 'modal', { modal: true, inertWhenInactive: true });
        element.setAttribute('tabindex', '-1');

        ctx.lifecycle.activate(element as unknown as HTMLElement, { withMouse: true });
        expect(loop.state).toBe('active');
        expect(element.hasAttribute('inert')).toBe(false);

        ctx.lifecycle.deactivate(element as unknown as HTMLElement, { source: 'programmatic' });

        expect(loop.state).toBe('registered');
        expect(element.hasAttribute('inert')).toBe(true);
    });

    it('releases an active modal that has been hidden with css', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        vi.useFakeTimers();
        try {
            const modal = createLoop(ctx, 'modal', { modal: true });
            const outside = ctx.body.append(new FakeElement('outside'));

            ctx.lifecycle.activate(modal.element as unknown as HTMLElement, { withMouse: true });
            vi.advanceTimersByTime(201);
            expect(ctx.lifecycle.activeModalAllowsKeyPaths()).toBe(false);

            modal.element.visibility = 'hidden';
            setActiveElement(outside);
            ctx.lifecycle.handleFocusIn(outside as unknown as HTMLElement, []);

            expect(ctx.lifecycle.activeModal).toBeNull();
            expect(modal.loop.state).toBe('registered');
            expect(document.activeElement).toBe(outside);
            expect(ctx.lifecycle.activeModalAllowsKeyPaths()).toBe(true);
        }
        finally {
            vi.useRealTimers();
            warn.mockRestore();
        }
    });

    it('keeps trapping focus for a visible modal that has no focusable content yet', () => {
        vi.useFakeTimers();
        try {
            const modal = createLoop(ctx, 'modal', { modal: true });
            const outside = ctx.body.append(new FakeElement('outside'));

            ctx.lifecycle.activate(modal.element as unknown as HTMLElement, { withMouse: true });
            vi.advanceTimersByTime(201);

            setActiveElement(outside);
            ctx.lifecycle.handleFocusIn(outside as unknown as HTMLElement, []);

            expect(ctx.lifecycle.activeModal).toBe(modal.loop);
            expect(ctx.navigator.findFocusableElement).toHaveBeenCalled();
        }
        finally {
            vi.useRealTimers();
        }
    });

    it('reports active modal key-path availability', () => {
        const blockingModal = createLoop(ctx, 'blocking-modal', { modal: true });
        const allowingModal = createLoop(ctx, 'allowing-modal', { modal: true, allowKeyPaths: true });

        expect(ctx.lifecycle.activeModalAllowsKeyPaths()).toBe(true);

        ctx.lifecycle.activate(blockingModal.element as unknown as HTMLElement, { withMouse: true });
        expect(ctx.lifecycle.activeModalAllowsKeyPaths()).toBe(false);

        ctx.lifecycle.activate(allowingModal.element as unknown as HTMLElement, { withMouse: true });
        expect(ctx.lifecycle.activeModalAllowsKeyPaths()).toBe(true);
    });

    describe('loop parts', () => {

        function createLoopWithPart(options = {}) {
            const part = ctx.body.append(new FakeElement('part'));
            part.classList.add('menu-level');
            const { element, loop } = createLoop(ctx, 'loop', { ...options, parts: [ part as unknown as HTMLElement ] });
            return { element, loop, part };
        }

        it('activates the loop from focus in a part', () => {
            const { loop, part } = createLoopWithPart();
            const control = part.append(new FakeElement('control'));

            ctx.lifecycle.handleFocusIn(control as unknown as HTMLElement, []);

            expect(loop.state).toBe('active');
        });

        it('stays active as focus moves between the root and a part', () => {
            vi.useFakeTimers();
            try {
                const { element, loop, part } = createLoopWithPart();
                const inRoot = element.append(new FakeElement('in-root'));
                const inPart = part.append(new FakeElement('in-part'));
                const deactivated = vi.fn();
                loop.on('deactivate', deactivated);

                ctx.lifecycle.handleFocusIn(inRoot as unknown as HTMLElement, []);
                vi.advanceTimersByTime(201);
                ctx.lifecycle.handleFocusIn(inPart as unknown as HTMLElement, []);

                expect(loop.state).toBe('active');
                expect(deactivated).not.toHaveBeenCalled();
            }
            finally {
                vi.useRealTimers();
            }
        });

        it('deactivates when focus leaves both the root and its parts', () => {
            vi.useFakeTimers();
            try {
                const { loop, part } = createLoopWithPart();
                const inPart = part.append(new FakeElement('in-part'));
                const outside = ctx.body.append(new FakeElement('outside'));

                ctx.lifecycle.handleFocusIn(inPart as unknown as HTMLElement, []);
                vi.advanceTimersByTime(201);
                ctx.lifecycle.handleFocusIn(outside as unknown as HTMLElement, []);

                expect(loop.state).toBe('registered');
            }
            finally {
                vi.useRealTimers();
            }
        });
    });

    it('puts focus back on the default control when closing to the default mode', () => {
        const { element, loop } = createLoop(ctx, 'loop', { closeFocusMode: 'default' });
        const child = element.append(new FakeElement('child'));
        ctx.lifecycle.handleFocusIn(child as unknown as HTMLElement, []);
        setActiveElement(child);

        ctx.lifecycle.deactivate(element as unknown as HTMLElement, { source: 'programmatic' });

        expect(loop.state).toBe('registered');
        expect(ctx.modes.restoreDefaultFocusControl).toHaveBeenCalled();
    });

    describe('closeOnPointerOutside', () => {

        function activeLoop(options = {}) {
            const { element, loop } = createLoop(ctx, 'panel', { closeOnPointerOutside: true, ...options });
            const child = element.append(new FakeElement('child'));
            ctx.lifecycle.handleFocusIn(child as unknown as HTMLElement, []);
            setActiveElement(child);
            return { element, loop, child };
        }

        it('deactivates the loop, as the mouse, on a pointerdown outside it', () => {
            const { loop } = activeLoop();
            const deactivated = vi.fn();
            loop.on('deactivate', deactivated);
            const outside = ctx.body.append(new FakeElement('outside'));

            ctx.lifecycle.reconcilePointerOutside(outside as unknown as Node);

            expect(loop.state).toBe('registered');
            expect(deactivated).toHaveBeenCalledWith(expect.objectContaining({ reason: 'mouse' }));
        });

        it('leaves it active for a pointerdown inside it', () => {
            const { loop, child } = activeLoop();

            ctx.lifecycle.reconcilePointerOutside(child as unknown as Node);

            expect(loop.state).toBe('active');
        });

        // a toolbar, and a panel opened from one of its buttons (its exit target)
        function panelFromToolbar() {
            const toolbar = createLoop(ctx, 'toolbar', { closeOnPointerOutside: true });
            const button = toolbar.element.append(new FakeElement('button'));
            const panel = activeLoop({ exitSelector: button as unknown as HTMLElement });
            return { toolbar, button, panel };
        }

        it('is nested in the loop its exit target is in', () => {
            const { toolbar, panel } = panelFromToolbar();

            expect(ctx.lifecycle.parentOf(panel.loop)).toBe(toolbar.loop);
        });

        it('leaves clicks in the loops it is nested in to their controls', () => {
            const { button, panel } = panelFromToolbar();

            ctx.lifecycle.reconcilePointerOutside(button as unknown as Node);

            expect(panel.loop.state).toBe('active');
        });

        it('stays open underneath while focus is elsewhere in its group', () => {
            vi.useFakeTimers();
            try {
                const { toolbar, button, panel } = panelFromToolbar();
                // a menu opened from the panel
                const menu = createLoop(ctx, 'menu', { exitSelector: panel.child as unknown as HTMLElement });
                const item = menu.element.append(new FakeElement('item'));
                vi.advanceTimersByTime(201);

                ctx.lifecycle.handleFocusIn(button as unknown as HTMLElement, []);
                expect(toolbar.loop.state).toBe('active');
                expect(panel.loop.state).toBe('active');
                vi.advanceTimersByTime(201);

                ctx.lifecycle.handleFocusIn(item as unknown as HTMLElement, []);
                expect(menu.loop.state).toBe('active');
                expect(toolbar.loop.state).toBe('active');
                expect(panel.loop.state).toBe('active');

                // a click in the menu is inside the panel's group
                ctx.lifecycle.reconcilePointerOutside(item as unknown as Node);
                expect(panel.loop.state).toBe('active');
            }
            finally {
                vi.useRealTimers();
            }
        });

        it('closes the whole group on a click outside it', () => {
            const { toolbar, button, panel } = panelFromToolbar();
            ctx.lifecycle.handleFocusIn(button as unknown as HTMLElement, []);
            const closed = vi.fn();
            panel.loop.on('deactivate', closed);

            ctx.lifecycle.reconcilePointerOutside(ctx.body.append(new FakeElement('outside')) as unknown as Node);

            expect(panel.loop.state).toBe('registered');
            expect(toolbar.loop.state).toBe('registered');
            expect(closed).toHaveBeenCalledWith(expect.objectContaining({ reason: 'mouse' }));
        });

        it('closes when focus moves outside its group, even while open underneath', () => {
            vi.useFakeTimers();
            try {
                const { panel } = panelFromToolbar();
                const menu = createLoop(ctx, 'menu', { exitSelector: panel.child as unknown as HTMLElement });
                const item = menu.element.append(new FakeElement('item'));
                vi.advanceTimersByTime(201);
                ctx.lifecycle.handleFocusIn(item as unknown as HTMLElement, []);
                vi.advanceTimersByTime(201);
                const closed = vi.fn();
                panel.loop.on('deactivate', closed);

                // the menu closed and focus went elsewhere
                ctx.lifecycle.handleFocusIn(ctx.body.append(new FakeElement('grid')) as unknown as HTMLElement, []);

                expect(panel.loop.state).toBe('registered');
                expect(closed).toHaveBeenCalledWith(expect.objectContaining({ reason: 'focus-transfer' }));
            }
            finally {
                vi.useRealTimers();
            }
        });

        it('returns focus to the loop it is nested in, when a click closing it leaves focus nowhere', () => {
            vi.useFakeTimers();
            try {
                const { panel } = panelFromToolbar();
                const menu = createLoop(ctx, 'menu', { exitSelector: panel.child as unknown as HTMLElement });
                const item = menu.element.append(new FakeElement('item'));
                vi.advanceTimersByTime(201);
                ctx.lifecycle.handleFocusIn(item as unknown as HTMLElement, []);
                setActiveElement(item);

                // an item chosen with the mouse: the menu hides itself
                ctx.lifecycle.deactivate(menu.element as unknown as HTMLElement, { source: 'mouse' });
                vi.advanceTimersByTime(0);

                expect(document.activeElement).toBe(panel.child);
                expect(ctx.modes.restoreDefaultFocusControl).not.toHaveBeenCalled();
                expect(panel.loop.state).toBe('active');
            }
            finally {
                vi.useRealTimers();
            }
        });

        it('puts focus back into an open loop when its focused control is removed', () => {
            vi.useFakeTimers();
            try {
                const { element, loop, child } = activeLoop();
                vi.advanceTimersByTime(201);

                // the view re-rendered: the focused control is gone
                child.isConnected = false;
                setActiveElement(ctx.body);
                ctx.lifecycle.handleFocusOut({ target: child, relatedTarget: null } as unknown as FocusEvent);
                vi.advanceTimersByTime(0);

                expect(loop.state).toBe('active');
                expect(ctx.navigator.findFocusableElement).toHaveBeenCalledWith(element);
            }
            finally {
                vi.useRealTimers();
            }
        });

        it('leaves loops without the option alone', () => {
            const { element, loop } = createLoop(ctx, 'loop');
            const child = element.append(new FakeElement('child'));
            ctx.lifecycle.handleFocusIn(child as unknown as HTMLElement, []);

            ctx.lifecycle.reconcilePointerOutside(ctx.body.append(new FakeElement('outside')) as unknown as Node);

            expect(loop.state).toBe('active');
        });

        it('puts focus on the default control when the click left it in the closed loop', () => {
            vi.useFakeTimers();
            try {
                const { loop } = activeLoop();

                // a click on something that can't take focus
                ctx.lifecycle.reconcilePointerOutside(ctx.body.append(new FakeElement('background')) as unknown as Node);
                vi.advanceTimersByTime(0);

                expect(loop.state).toBe('registered');
                expect(ctx.modes.restoreDefaultFocusControl).toHaveBeenCalled();
            }
            finally {
                vi.useRealTimers();
            }
        });

        it('leaves focus where the click put it', () => {
            vi.useFakeTimers();
            try {
                activeLoop();
                const input = ctx.body.append(new FakeElement('input'));

                ctx.lifecycle.reconcilePointerOutside(input as unknown as Node);
                setActiveElement(input);  // the click focused it
                vi.advanceTimersByTime(0);

                expect(ctx.modes.restoreDefaultFocusControl).not.toHaveBeenCalled();
            }
            finally {
                vi.useRealTimers();
            }
        });
    });
});
