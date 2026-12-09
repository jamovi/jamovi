import type { FocusElementClassifier } from './classifier';
import type { FocusLoopLifecycle } from './lifecycle';
import type { ShortcutRegistry } from './shortcuts';
import type { FocusModeController } from './modecontroller';
import type { KeyPressType } from './shortcuts';
import type { KeyTipController } from './keytipcontroller';
import type { WindowBridge } from './windowbridge';

type GlobalKeyboardCommandDeps = {
    classifier: FocusElementClassifier;
    shortcuts: ShortcutRegistry;
    lifecycle: FocusLoopLifecycle;
    modes: FocusModeController;
    keyTips: KeyTipController;
    windowBridge: WindowBridge;
    processKeyInActiveModal(keyObj: KeyPressType, typing?: boolean): boolean;
    // whether this is a Mac, where Option (Alt) types characters. found
    // from the browser when not given
    isMac?: boolean;
};

const runningOnMac = (): boolean =>
    typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform ?? '');

// the combinations a text box uses for editing, which stay with it
const TEXT_EDITING_KEYS = new Set([
    'Ctrl+keya', 'Ctrl+keyc', 'Ctrl+keyv', 'Ctrl+keyx', 'Ctrl+keyz', 'Ctrl+keyy', 'Ctrl+Shift+keyz',
    'Ctrl+Shift+keyv',
    'Ctrl+arrowleft', 'Ctrl+arrowright', 'Ctrl+arrowup', 'Ctrl+arrowdown',
    'Ctrl+Shift+arrowleft', 'Ctrl+Shift+arrowright', 'Ctrl+Shift+arrowup', 'Ctrl+Shift+arrowdown',
    'Ctrl+home', 'Ctrl+end', 'Ctrl+Shift+home', 'Ctrl+Shift+end',
    'Ctrl+backspace', 'Ctrl+delete',
    // on a Mac, Option (Alt) with these moves or deletes by word
    'Alt+arrowleft', 'Alt+arrowright', 'Alt+arrowup', 'Alt+arrowdown',
    'Alt+Shift+arrowleft', 'Alt+Shift+arrowright', 'Alt+Shift+arrowup', 'Alt+Shift+arrowdown',
    'Alt+backspace', 'Alt+delete',
]);

const MODIFIER_CODES = new Set([
    'shiftleft', 'shiftright', 'controlleft', 'controlright',
    'altleft', 'altright', 'metaleft', 'metaright',
]);

export class GlobalKeyboardCommandController {
    private readonly classifier: FocusElementClassifier;
    private readonly shortcuts: ShortcutRegistry;
    private readonly lifecycle: FocusLoopLifecycle;
    private readonly modes: FocusModeController;
    private readonly keyTips: KeyTipController;
    private readonly windowBridge: WindowBridge;
    private readonly processKeyInActiveModal: (keyObj: KeyPressType, typing?: boolean) => boolean;
    private readonly isMac: boolean;
    private browserAltPressStarted = false;
    // keydowns a shortcut has already handled on the way down
    private handledEarly = new WeakSet<KeyboardEvent>();
    private desktopAltKeyTipState = {
        ctrlDown: false,
        altDown: false,
        altTimer: null as ReturnType<typeof setTimeout> | null,
        turnedOn: false,
    };

    constructor(deps: GlobalKeyboardCommandDeps) {
        this.classifier = deps.classifier;
        this.shortcuts = deps.shortcuts;
        this.lifecycle = deps.lifecycle;
        this.modes = deps.modes;
        this.keyTips = deps.keyTips;
        this.windowBridge = deps.windowBridge;
        this.processKeyInActiveModal = deps.processKeyInActiveModal;
        this.isMac = deps.isMac ?? runningOnMac();
    }

    installGlobalListeners(desktopMode: boolean): void {
        // on the way down, so a focused control can neither type the key
        // nor stop it from reaching here
        window.addEventListener('keydown', event => this.handleEarlyShortcutKeyDown(event), true);
        if (desktopMode) {
            window.addEventListener('keydown', event => this.handleDesktopKeyDown(event));
            window.addEventListener('keyup', event => this.handleDesktopKeyUp(event));
        }
        else {
            window.addEventListener('keydown', event => this.handleBrowserKeyDown(event));
            window.addEventListener('keyup', event => this.handleBrowserKeyUp(event));
        }
    }

    /**
     * Whether a key combination works as a shortcut while a text box has
     * focus: one with Ctrl or Alt, or a function key, except those the text
     * box uses for editing. Plain keys (Escape, Enter, the arrows, letters)
     * are the text box's. On a Mac, so is Alt (Option) without Ctrl or Cmd,
     * which types characters (Option+E starts an é, Option+S is ß).
     */
    worksWhileTyping(keyObj: KeyPressType): boolean {
        const key = keyObj.key;
        if (!key || MODIFIER_CODES.has(key))
            return false;
        if (/^f([1-9]|1[0-2])$/.test(key))
            return true;
        if (!keyObj.ctrlKey && !keyObj.altKey)
            return false;
        if (this.isMac && keyObj.altKey && !keyObj.ctrlKey)
            return false;
        return !TEXT_EDITING_KEYS.has(this.shortcuts.keyObjToKeyPath(keyObj));
    }

    private handleEarlyShortcutKeyDown(event: KeyboardEvent): void {
        const keyObj = this.shortcuts.eventToKeyObj(event);
        if (!this.worksWhileTyping(keyObj))
            return;
        const typing = this.classifier.activeElementIsEditableTextbox(this.modes.getDefaultFocusControl());
        if (this.runShortcut(event, keyObj, typing)) {
            // handled, so the browser's own use of the key is cancelled, and
            // the usual handling below leaves it be
            this.handledEarly.add(event);
            this.browserAltPressStarted = false;
        }
    }

    private runShortcut(event: KeyboardEvent, keyObj: KeyPressType, typing: boolean): boolean {
        if (this.processKeyInActiveModal(keyObj, typing) === false) {
            if (!this.windowBridge.isMainWindow && this.shortcuts.hasBaseKeyPath(keyObj)) {
                event.preventDefault();
                this.windowBridge.broadcast('processKeyObj', [keyObj], false);
                return true;
            }
            return false;
        }
        event.preventDefault();
        return true;
    }

    private handleSharedShortcutKeyDown(event: KeyboardEvent): boolean {
        if (this.handledEarly.has(event))
            return true;
        if (this.classifier.activeElementIsEditableTextbox(this.modes.getDefaultFocusControl()))
            return false;
        return this.runShortcut(event, this.shortcuts.eventToKeyObj(event), false);
    }

    private handleDesktopKeyDown(event: KeyboardEvent): void {
        this.handleSharedShortcutKeyDown(event);

        if (event.altKey && event.key === 'F4')
            return;

        if (event.ctrlKey) {
            this.desktopAltKeyTipState.ctrlDown = true;
            return;
        }

        if (event.altKey) {
            // As in the browser handler, Alt is consumed even when the active
            // modal declines key paths. Only the KeyTip handling below is
            // conditional on that.
            if (this.lifecycle.activeModalAllowsKeyPaths() && this.modes.getMode() !== 'keyTips') {
                this.desktopAltKeyTipState.altDown = true;
                if (!this.desktopAltKeyTipState.altTimer) {
                    this.keyTips.clearCurrentPath();
                    this.desktopAltKeyTipState.altTimer = setTimeout(() => {
                        if (!this.desktopAltKeyTipState.ctrlDown) {
                            this.modes.set('keyTips');
                            this.desktopAltKeyTipState.turnedOn = true;
                        }
                        this.desktopAltKeyTipState.altTimer = null;
                    }, 1000);
                }

                if (event.keyCode !== 18)
                    this.keyTips.appendKey(event.key.toUpperCase());
            }

            event.preventDefault();
            event.stopPropagation();
        }
    }

    private handleDesktopKeyUp(event: KeyboardEvent): void {
        if (event.ctrlKey)
            this.desktopAltKeyTipState.ctrlDown = true;

        if (event.keyCode !== 18)
            return;

        this.desktopAltKeyTipState.altDown = false;
        if (this.desktopAltKeyTipState.altTimer) {
            clearTimeout(this.desktopAltKeyTipState.altTimer);
            this.desktopAltKeyTipState.altTimer = null;
        }

        if (!this.desktopAltKeyTipState.ctrlDown) {
            if (!this.desktopAltKeyTipState.turnedOn) {
                if (this.modes.getMode() === 'keyTips') {
                    this.keyTips.clearCurrentPath();
                    this.modes.set('default');
                }
                else {
                    this.modes.set('keyTips');
                }
            }
            this.desktopAltKeyTipState.turnedOn = false;
            event.preventDefault();
            event.stopPropagation();
        }

        this.desktopAltKeyTipState.ctrlDown = false;
    }

    private handleBrowserKeyDown(event: KeyboardEvent): void {
        this.handleSharedShortcutKeyDown(event);

        if (event.altKey && event.key !== 'Alt')
            this.browserAltPressStarted = false;
        else if (event.key === 'Alt')
            this.browserAltPressStarted = true;
    }

    private handleBrowserKeyUp(event: KeyboardEvent): void {
        if (!this.browserAltPressStarted)
            return;

        this.browserAltPressStarted = false;
        if (event.key !== 'Alt')
            return;

        // Alt is always consumed, whether or not it opens KeyTips. Letting it
        // through hands focus to the browser's own menu bar, which is never
        // wanted here, and is not something a loop state should be able to
        // cause.
        event.preventDefault();
        event.stopPropagation();

        if (!this.lifecycle.activeModalAllowsKeyPaths())
            return;

        if (!event.ctrlKey) {
            if (this.modes.getMode() === 'keyTips') {
                this.keyTips.clearCurrentPath();
                this.modes.set('default');
            }
            else {
                this.keyTips.clearCurrentPath();
                this.modes.set('keyTips');
            }
        }
    }
}
