import { KeyTipToken } from './keytiptoken';

export interface IKeyTipUpdateOptions {
    keyTipPath?: string;
    silent?: boolean;
    retries?: number;
    keyCount?: number;
    lastActionableKeyTip?: KeyTipToken;
    append?: string;
    /**
     * the key that made the path: cancelled as soon as it's known to be a
     * KeyTip's, before any action runs, as one that moves focus into a text
     * box would otherwise have the key typed into it
     */
    keyEvent?: KeyboardEvent;
}

export interface IKeyTipActionEvent {
    target: HTMLElement;
    currentTarget: HTMLElement;
    _defaultPrevented: boolean;
    preventDefault: () => boolean;
}

export interface IKeyTipTokenOptions {
    key: string;
    action?: (event?: IKeyTipActionEvent) => void;
    path?: string;
    label?: string;
    blocking?: boolean;
    position?: { x: string, y: string, internal?: boolean };
    maintainAccessibility?: boolean;
}

export { KeyTipToken };
