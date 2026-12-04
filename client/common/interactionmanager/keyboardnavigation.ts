import type { FocusElementClassifier } from './classifier';
import type { FocusDirection } from './focusnavigator';
import type { FocusInputTracker } from './input';
import type { FocusLoopLifecycle } from './lifecycle';
import type { FocusNavigator } from './focusnavigator';
import type { FocusModeController } from './modecontroller';
import type { KeyTipController } from './keytipcontroller';
import type { FocusLoop } from './focustype';
import type { FocusLoopRegistry } from './loopregistry';

type FocusLoopKeyboardNavigationDeps = {
    input: FocusInputTracker;
    modes: FocusModeController;
    lifecycle: FocusLoopLifecycle;
    registry: FocusLoopRegistry;
    navigator: FocusNavigator;
    classifier: FocusElementClassifier;
    keyTips: KeyTipController;
    getDirection: () => 'rtl' | 'ltr';
};

export class FocusLoopKeyboardNavigation {
    private readonly input: FocusInputTracker;
    private readonly modes: FocusModeController;
    private readonly lifecycle: FocusLoopLifecycle;
    private readonly registry: FocusLoopRegistry;
    private readonly navigator: FocusNavigator;
    private readonly classifier: FocusElementClassifier;
    private readonly keyTips: KeyTipController;
    private readonly getDirection: () => 'rtl' | 'ltr';
    readonly keyPressHandler: (event: KeyboardEvent) => Promise<void>;
    readonly exitKeyHandler: (event: KeyboardEvent) => void;
    // keydowns that left a loop, on their way down
    private exited = new WeakSet<KeyboardEvent>();
    // Escapes left to a control with an open popup, to leave the loop on
    // their way back up if the control doesn't take them
    private deferred = new WeakSet<KeyboardEvent>();

    constructor(deps: FocusLoopKeyboardNavigationDeps) {
        this.input = deps.input;
        this.modes = deps.modes;
        this.lifecycle = deps.lifecycle;
        this.registry = deps.registry;
        this.navigator = deps.navigator;
        this.classifier = deps.classifier;
        this.keyTips = deps.keyTips;
        this.getDirection = deps.getDirection;
        this.keyPressHandler = this.handleKeyPress.bind(this);
        this.exitKeyHandler = this.handleExitKeyDown.bind(this);
    }

    /**
     * A loop's exit keys, on capture: ahead of the controls inside it, which
     * can't then stop them, and in every focus mode, so a loop reached with
     * the mouse can be left from the keyboard too. A key the focused control
     * keeps for itself (Left and Right in a text box) is left to it. Escape on
     * a text box, or on a control whose popup is open (aria-expanded), goes to
     * the control first, which may use it (calling preventDefault()) to clear
     * what's typed or close the popup; if it doesn't, the loop is left as the
     * key comes back up (handleKeyPress), as a menu item with its submenu open
     * doesn't. The key carries on to the controls and the page after, as it
     * did when exit keys were handled on its way back up.
     */
    private handleExitKeyDown(event: KeyboardEvent): void {
        // In KeyTips mode the loop is asked too: one can decline (cancel its
        // deactivate) while the KeyTip path is inside it, as the backstage
        // does, and Escape then steps back along the path (handleKeyPress).
        const target = this.resolveTarget(event);
        const loopElement = this.findLoopElement(event, target);
        if (!loopElement)
            return;

        const loop = this.registry.findLoop(loopElement);
        if (!loop || loop.state !== 'active')
            return;

        const reservedKeys = this.classifier.elementFocusDetails(target).requires;
        if (reservedKeys && reservedKeys[event.code])
            return;

        if (!this.isExitKey(event, loop))
            return;

        if (event.code === 'Escape' && this.takesEscapeFirst(target)) {
            this.deferred.add(event);
            return;
        }

        this.leaveLoop(event, loopElement, loop);
    }

    /** a control that may have a use for Escape before its loop does */
    private takesEscapeFirst(target: HTMLElement): boolean {
        if (target.getAttribute('aria-expanded') === 'true')  // closing its popup
            return true;
        if (target.isContentEditable || target.tagName === 'TEXTAREA')  // clearing or reverting what's typed
            return true;
        if (target.tagName === 'INPUT') {
            const type = target.getAttribute('type');
            return type === null || type === '' || type === 'text' || type === 'search';
        }
        return false;
    }

    private leaveLoop(event: KeyboardEvent, loopElement: HTMLElement, loop: FocusLoop): void {
        this.lifecycle.deactivate(loopElement, { source: 'programmatic' });
        if (loop.state === 'active')  // a deactivate handler declined it
            return;

        this.exited.add(event);
        event.preventDefault();
    }

    private resolveTarget(event: KeyboardEvent): HTMLElement {
        let target = event.target as HTMLElement;
        if (target.shadowRoot && target.shadowRoot.activeElement)
            target = target.shadowRoot.activeElement as HTMLElement;
        return target;
    }

    private findLoopElement(event: KeyboardEvent, target: HTMLElement): HTMLElement | null {
        let loopElement = target.closest('.menu-level') as HTMLElement;
        if (loopElement === null && event.target instanceof HTMLElement && event.target.shadowRoot)
            loopElement = event.target as HTMLElement;
        return loopElement;
    }

    /** a loop's controls, across its root and its parts */
    private loopFocusables(loopElement: HTMLElement, level: string, onlyTabbable = false): HTMLElement[] {
        const loop = this.registry.findLoop(loopElement);
        return this.navigator.loopFocusableElements(loop ? loop.elements : [loopElement], level, onlyTabbable);
    }

    private async handleKeyPress(event: KeyboardEvent): Promise<void> {
        this.input.markKeyboardInput();

        if (this.deferred.has(event)) {
            this.deferred.delete(event);
            if (!event.defaultPrevented) {
                // the control with the open popup didn't take the Escape
                const loopElement = this.findLoopElement(event, this.resolveTarget(event));
                const loop = loopElement ? this.registry.findLoop(loopElement) : undefined;
                if (loopElement && loop && loop.state === 'active')
                    this.leaveLoop(event, loopElement, loop);
            }
        }

        if (this.modes.getMode() === 'default')
            return;

        const target = this.resolveTarget(event);
        const details = this.classifier.elementFocusDetails(target);
        const reservedKeys = details.requires;
        let loopElement = this.findLoopElement(event, target);
        if (!loopElement)
            return;

        if (loopElement.classList.contains('focus-listener') && loopElement.parentElement) {
            const upperListener = loopElement.parentElement.closest('.focus-listener');
            if (upperListener) {
                loopElement.removeEventListener('keydown', this.keyPressHandler);
                loopElement.classList.remove('focus-listener');
                return;
            }
        }

        const loop = this.registry.findLoop(loopElement);
        if (!loop)
            return;

        // exit keys are handled on capture (handleExitKeyDown)
        const handledExitKey = this.exited.has(event);
        let keyToEnter = false;

        if (target === loopElement) {
            keyToEnter = loop.keyToEnter;
            if (keyToEnter) {
                loopElement = target.parentElement ? target.parentElement.closest('.menu-level') as HTMLElement : null;
                if (!loopElement)
                    loopElement = target;
            }
        }

        if (reservedKeys && reservedKeys[event.code])
            return;
        if (event.altKey)
            return;

        if (this.modes.getMode() === 'hover')
            this.modes.set('keyboard', { noTransfer: true, silent: false });

        const level = loopElement.getAttribute('fl-level');
        switch (event.code) {
            case 'ArrowUp':
            case 'ArrowDown':
            case 'ArrowLeft':
            case 'ArrowRight':
                this.handleArrowKey(event, target, loopElement, level);
                break;
            case 'Escape':
                if (this.modes.getMode() === 'keyTips') {
                    const keyTipPath = this.keyTips.getCurrentPath();
                    if (keyTipPath.length > 0)
                        this.keyTips.update({ keyTipPath: keyTipPath.slice(0, -1) });
                    else
                        this.modes.set('accessible', { noTransfer: true, silent: false });
                }
                if (!handledExitKey && this.modes.getMode() !== 'keyTips') {
                    setTimeout(() => {
                        this.modes.set('default');
                    }, 0);
                }
                break;
            case 'Tab':
                this.handleTabKey(event, loopElement, target, level);
                break;
            case 'Enter':
                if (keyToEnter) {
                    this.lifecycle.activate(target);
                    event.preventDefault();
                }
                break;
            default:
                if (event.keyCode === 18)
                    return;
                if (this.modes.getMode() === 'keyTips' && event.key.length === 1) {
                    if (await this.keyTips.update({ append: event.key.toUpperCase(), keyEvent: event })) {
                        event.preventDefault();
                        event.stopPropagation();
                    }
                }
                break;
        }
    }

    private isExitKey(event: KeyboardEvent, loop: FocusLoop): boolean {
        const exitKeys = loop.exitKeys ?? [];
        let keyCode = event.code;
        let checkInline: string = null;

        if (keyCode === 'ArrowRight' || keyCode === 'ArrowLeft') {
            if (this.getDirection() === 'rtl')
                checkInline = keyCode === 'ArrowRight' ? 'InlineArrowLeft' : 'InlineArrowRight';
            else
                checkInline = `Inline${keyCode}`;
        }

        if (event.altKey && event.code !== 'Alt') {
            keyCode = `Alt+${keyCode}`;
            if (checkInline)
                checkInline = `Alt+${checkInline}`;
        }
        if (event.ctrlKey && event.code !== 'Ctrl') {
            keyCode = `Ctrl+${keyCode}`;
            if (checkInline)
                checkInline = `Ctrl+${checkInline}`;
        }

        return exitKeys.includes(keyCode) || (checkInline !== null && exitKeys.includes(checkInline));
    }

    private handleArrowKey(event: KeyboardEvent, target: HTMLElement, parent: HTMLElement, level: string): void {
        if (this.modes.getMode() === 'keyTips')
            this.modes.set('accessible', { noTransfer: true, silent: false });

        const direction = this.arrowCodeToDirection(event.code);
        if (target === parent) {
            this.lifecycle.activate(parent, { withMouse: false, direction });
            return;
        }

        const loopSelector = direction === 'up' || direction === 'down' ? '[vloop="true"]' : '[hloop="true"]';
        const loopContainer = target.closest(loopSelector) as HTMLElement | null;
        const list = loopContainer
            ? this.navigator.keyboardfocusableElements(loopContainer, level)
            : this.loopFocusables(parent, level);
        if (this.navigator.findNextElement(target, list, direction)) {
            event.preventDefault();
            event.stopPropagation();
        }
    }

    private arrowCodeToDirection(code: string): FocusDirection {
        switch (code) {
            case 'ArrowUp':
                return 'up';
            case 'ArrowDown':
                return 'down';
            case 'ArrowLeft':
                return 'left';
            default:
                return 'right';
        }
    }

    private handleTabKey(event: KeyboardEvent, parent: HTMLElement, target: HTMLElement, level: string): void {
        if (this.modes.getMode() === 'keyTips')
            this.modes.set('accessible', { noTransfer: true, silent: false });

        const list = this.loopFocusables(parent, level, true);
        const index = list.indexOf(target);
        let newFocus: HTMLElement = null;

        if (event.shiftKey) {
            newFocus = list[index - 1];
            if (!newFocus)
                newFocus = list[list.length - 1];
        }
        else {
            newFocus = list[index + 1];
            if (!newFocus)
                newFocus = list[0];
        }

        if (newFocus)
            newFocus.focus();
        else
            parent.focus();

        event.preventDefault();
        event.stopPropagation();
    }
}
