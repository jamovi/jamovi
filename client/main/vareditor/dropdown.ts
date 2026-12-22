'use strict';

import interactionManager, { type FocusLoop } from '../../common/interactionmanager';
import type { IFocusLoopDeactivateEvent } from '../../common/interactionmanager/focustype';

export interface DropdownContent extends HTMLElement {
    isScrollTarget: (target: EventTarget | null) => boolean;
}

interface ShowOptions {
    data: {
        dropdown: Dropdown;
        check: boolean;
    };
}

class Dropdown extends HTMLElement {
    private _inTools: boolean = false;
    private _shown: boolean = false;
    private _waiting: boolean = false;
    private _resolve: (() => void) | null = null;
    private _promise: Promise<void> | null = null;
    private $formula: HTMLElement | null = null;
    private $content: DropdownContent | null = null;
    private $contents: HTMLDivElement;
    private _boundHide: (() => void) | null = null;
    private loop: FocusLoop;

    constructor() {
        super();

        this.classList.add('jmv-dropdown-widget', 'dropdown-hidden', 'dropdown-remove');
        this.tabIndex = -1;

        this.$contents = document.createElement('div');
        this.$contents.className = 'jmv-dropdown-contents';
        this.append(this.$contents);

        this.loop = interactionManager.registerLoop(this, {
            level: 1,
            hoverFocus: false,
            exitKeys: ['Escape']
        });
        this.loop.on('deactivate', (event: IFocusLoopDeactivateEvent) => {
            // focus moving into the formula it edits closes the loop, but
            // the editor stays open, so several edits can be made with it
            if (event.reason === 'focus-transfer' && this._inFormula(document.activeElement))
                return;
            this.hide({ data: { dropdown: this, check: false } });
        });

        window.addEventListener('resize', () => this._findPosition());
        window.addEventListener('scroll', this._onScroll, true);
        document.addEventListener('mousedown', this._onDocumentMouseDown);
        this.addEventListener('focusout', this._onFocusOut);
        this.addEventListener('focusin', this._onFocusIn);
        this.addEventListener('keydown', this._onKeyDown);
    }

    // Escape in the editor's lists closes it (its loop's exit key, taken on
    // capture): that's all the key does, as it is with focus in the formula
    // (_onFormulaKeyDown). Going on up, it would reach what the formula is in,
    // which can take it as reverting the edits (a transform's formulas)
    private _onKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'Escape' && !this._shown)
            event.stopPropagation();
    };

    // focus coming back into the editor from its formula (a click on one of
    // its lists): its loop closed as focus went to the formula, so it's
    // opened again with the formula to go back to, as it was when shown.
    // without it, Escape would close the editor and leave focus nowhere
    private _onFocusIn = () => {
        if (this._shown && this.$formula !== null && this.loop.state === 'registered')
            this.loop.activate({ withMouse: interactionManager.lastInputWasMouse(), exitSelector: this._exitTarget() ?? undefined });
    };

    // where focus goes back to as the editor closes: the formula, or where
    // it's shown for a grid of them (a transform's), which can't take focus,
    // the one of them last in focus, or else the first
    private _exitTarget(): HTMLElement | null {
        const $formula = this.$formula;
        if ($formula === null)
            return null;
        if ($formula.isContentEditable || $formula.matches('input, textarea, [tabindex]'))
            return $formula;
        if (this._formulaFocus !== null && $formula.contains(this._formulaFocus))
            return this._formulaFocus;
        return $formula.querySelector<HTMLElement>('[contenteditable="true"], input, textarea') ?? $formula;
    }

    private _formulaFocus: HTMLElement | null = null;

    private _onFormulaFocusIn = (event: FocusEvent) => {
        this._formulaFocus = event.target as HTMLElement;
    };

    private _onScroll = (event: Event) => {
        if (this._shown && !this._waiting && this.$content?.isScrollTarget(event.target) === false) {
            this.hide({ data: { dropdown: this, check: false } });
        }
    };

    private _onDocumentMouseDown = (event: MouseEvent) => {
        const inTool = this._elementContainsPoint(this, event);
        const inFormula = this.$formula ? this._elementContainsPoint(this.$formula, event) : false;

        this._inTools = inTool;

        if (!inTool && !inFormula) {
            this.hide({ data: { dropdown: this, check: false } });
        }
    };

    private _onFocusOut = (event: FocusEvent) => {
        if (!this.contains(event.relatedTarget as Node) && !this._inFormula(event.relatedTarget)) {
            this.hide({ data: { dropdown: this, check: false } });
        }
    };

    // with focus in the formula, the loop isn't active to take Escape
    private _onFormulaKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'Escape' && this._shown) {
            this.hide({ data: { dropdown: this, check: false } });
            event.stopPropagation();
        }
    };

    // the formula, or in a transform, the grid of formulas the editor's for
    private _inFormula(node: EventTarget | null): boolean {
        return !!this.$formula && node instanceof Node && this.$formula.contains(node);
    }

    private _elementContainsPoint(element: HTMLElement, event: MouseEvent): boolean {
        const rect = element.getBoundingClientRect();
        return event.clientX >= rect.left && event.clientX <= rect.right &&
               event.clientY >= rect.top && event.clientY <= rect.bottom;
    }

    private _findPosition() {
        if (!this.$formula || !this._shown) return;

        this.classList.remove('dropdown-remove');

        setTimeout(() => {
            this.classList.remove('dropdown-hidden');
            this.addEventListener('transitionend', () => {
                this._waiting = false;
            }, { once: true });
        }, 0);

        const rect = this.$formula.getBoundingClientRect();
        const isBodyHosted = this.parentElement === document.body;
        const top = rect.top + rect.height + 1 + (isBodyHosted ? window.scrollY : 0);
        const left = rect.left + (isBodyHosted ? window.scrollX : 0);

        this.style.position = isBodyHosted ? 'absolute' : 'fixed';
        this.style.top = `${top}px`;
        this.style.left = `${left}px`;
        this.style.minWidth = `${this.$formula.offsetWidth}px`;
    }

    public show($formula: HTMLElement, content: DropdownContent, wait: boolean = false, host: HTMLElement = document.body): Promise<void> {
        const formulaEl = $formula;

        if (this.parentElement !== host) {
            host.append(this);
        }

        if (content !== this.$content) {
            if (this.$content) {
                this.$content.remove();
                this.$content.removeEventListener('hide-dropdown', this._boundHide!);
            }

            if (this._resolve) {
                this._resolve();
                this._resolve = null;
            }

            this.$content = content;
            this._boundHide = () => this.hide({ data: { dropdown: this, check: false } });
            this.$content.addEventListener('hide-dropdown', this._boundHide);
            this.$contents.append(this.$content);
        }

        if (!this._resolve) {
            this._promise = new Promise<void>((resolve) => {
                this._resolve = resolve;
            });
        }

        setTimeout(() => {
            // The dropdown may already have been closed again by the time this
            // fires (e.g. a quick open-then-pick) - activating a closed loop
            // would trap focus in a hidden container.
            if (this._shown && this.$formula === formulaEl)
                this.loop.activate({ withMouse: false, exitSelector: this._exitTarget() ?? undefined });
        }, 200);

        if (this._shown && formulaEl === this.$formula) {
            return this._promise!;
        }

        this._shown = true;
        this._waiting = wait;

        if (this.$formula) {
            this.$formula.setAttribute('aria-expanded', 'false');
            this.$formula.removeEventListener('focusout', this._onFocusOut);
            this.$formula.removeEventListener('keydown', this._onFormulaKeyDown);
            this.$formula.removeEventListener('focusin', this._onFormulaFocusIn);
        }

        this.$formula = formulaEl;
        this._formulaFocus = formulaEl?.contains(document.activeElement) ? document.activeElement as HTMLElement : null;

        if (this.$formula) {
            this.$formula.setAttribute('aria-expanded', 'true');
            this.$formula.addEventListener('focusout', this._onFocusOut);
            this.$formula.addEventListener('keydown', this._onFormulaKeyDown);
            this.$formula.addEventListener('focusin', this._onFormulaFocusIn);
        }

        if (!wait) {
            this._findPosition();
        }

        return this._promise!;
    }

    public hide(event: ShowOptions) {
        const { dropdown: self, check } = event.data;

        if ((!check || !self._inTools) && self._shown) {
            self.classList.add('dropdown-hidden', 'dropdown-remove');
            self.$content?.removeEventListener('hide-dropdown', this._boundHide!);
            self.$formula?.dispatchEvent(new CustomEvent('editor:closing'));
            self.$formula?.setAttribute('aria-expanded', 'false');
            self.$formula?.removeEventListener('keydown', self._onFormulaKeyDown);
            self.$formula?.removeEventListener('focusin', self._onFormulaFocusIn);
            self._formulaFocus = null;

            self.$formula = null;
            self._shown = false;
            self._waiting = false;

            if (this._resolve) {
                this._resolve();
                this._resolve = null;
            }

            // hide() can be triggered without the loop deactivating itself first
            // (selecting an item, clicking outside, scrolling away) as well as
            // after it (Escape, focus moving outside). Deactivating here only
            // when still active keeps the interactionManager's bookkeeping in
            // sync in the first case, and is a no-op (guarded by loop state) in
            // the second, avoiding recursion through the 'deactivate' listener
            // below. 'programmatic' also lets focus pass back to the exit
            // selector (the control that opened the dropdown).
            if (self.loop.state === 'active')
                self.loop.deactivate({ source: 'programmatic' });
        }

        self._inTools = false;
    }

    get formula() {
        return this.$formula;
    }

    get inTools() {
        return this._inTools;
    }

    get isVisible() {
        return this._shown;
    }

    get content() {
        return this.$content;
    }

    public enter() {
        this.loop.activate({ withMouse: false, exitSelector: this._exitTarget() ?? undefined });
    }

    public hasFocus(relatedTarget: Element | null = document.activeElement): boolean {
        return !!relatedTarget && (this.contains(relatedTarget) || this === relatedTarget);
    }
}

customElements.define('jmv-dropdown', Dropdown);

const dropdownInstance = new Dropdown();

document.body.append(dropdownInstance);

export default {
    init: () => {},
    show: (formula: HTMLElement, content: DropdownContent, wait = false, host?: HTMLElement) => dropdownInstance.show(formula, content, wait, host),
    hide: () => dropdownInstance.hide({ data: { dropdown: dropdownInstance, check: false } }),
    updatePosition: () => dropdownInstance['_findPosition'](),
    focusedOn: () => dropdownInstance.formula,
    clicked: () => dropdownInstance.inTools,
    isVisible: () => dropdownInstance.isVisible,
    content: () => dropdownInstance.content,
    enter: () => dropdownInstance.enter(),
    hasFocus: (relatedTarget?: Element | null) => dropdownInstance.hasFocus(relatedTarget ?? null)
};
