
'use strict';

import { h } from '../../common/htmlelementcreator';

const DRAG_THRESHOLD = 5;
const WHEEL_LINE_SIZE = 40;
const EDGE_TOLERANCE = 1;

type Press = {
    pointerId: number,
    x: number,
    scrollLeft: number,
    target: EventTarget | null,
    deferred: boolean,
    dragging: boolean
};

/**
 * Makes the horizontal overflow of the ribbon body discoverable and usable
 * with a mouse. The ribbon body already scrolls horizontally (with hidden
 * scrollbars), this adds:
 *  - scrolling with a normal (vertical) mouse wheel
 *  - scrolling by dragging the ribbon
 *  - buttons at the edges which indicate that there are more items
 */
export class RibbonScroller {

    private body: HTMLElement;
    private startButton: HTMLButtonElement;
    private endButton: HTMLButtonElement;
    private press: Press | null = null;
    private replaying = false;
    private updateQueued = false;
    private resizeObserver: ResizeObserver;

    constructor(body: HTMLElement) {
        this.body = body;

        this.startButton = this.createButton('start');
        this.endButton = this.createButton('end');
        this.body.before(this.startButton, this.endButton);

        this.body.addEventListener('scroll', () => this.queueUpdate(), { passive: true });
        this.body.addEventListener('wheel', event => this.onWheel(event), { passive: false });
        this.body.addEventListener('pointerdown', event => this.onPointerDown(event));
        this.body.addEventListener('mousedown', event => this.onMouseDown(event), true);
        this.body.addEventListener('pointermove', event => this.onPointerMove(event));
        this.body.addEventListener('lostpointercapture', event => this.endPress(event.pointerId));
        document.addEventListener('pointerup', event => this.onPointerUp(event), true);
        document.addEventListener('pointercancel', event => this.endPress(event.pointerId), true);

        this.resizeObserver = new ResizeObserver(() => this.queueUpdate());
        this.resizeObserver.observe(this.body);

        // the contents of the body are swapped out when the tab changes, and
        // change when modules are installed, removed, shown or hidden
        let mutationObserver = new MutationObserver(() => {
            this.resizeObserver.disconnect();
            this.resizeObserver.observe(this.body);
            for (let child of this.body.children)
                this.resizeObserver.observe(child);
            this.queueUpdate();
        });
        mutationObserver.observe(this.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });

        this.queueUpdate();
    }

    private createButton(side: 'start' | 'end') {
        // these are a mouse affordance only, with the keyboard the focused
        // item is scrolled into view, so they are kept out of the tab order
        let button = h('button', { class: 'jmv-ribbon-scroll-button', 'data-side': side, tabindex: '-1', 'aria-hidden': 'true', type: 'button', hidden: '' },
            h('span', { class: 'jmv-ribbon-scroll-button-icon' })) as HTMLButtonElement;
        button.addEventListener('click', () => {
            this.hideMenus();
            let distance = Math.max(this.body.clientWidth * 0.8, 100);
            this.scrollByInline(side === 'end' ? distance : -distance, true);
        });
        return button;
    }

    private isRTL() {
        return getComputedStyle(this.body).direction === 'rtl';
    }

    private maxScroll() {
        return this.body.scrollWidth - this.body.clientWidth;
    }

    private hasOverflow() {
        return this.maxScroll() > EDGE_TOLERANCE;
    }

    /** scrolls towards the inline end for positive values (to the left in rtl) */
    private scrollByInline(distance: number, smooth = false) {
        let left = this.isRTL() ? -distance : distance;
        this.body.scrollBy({ left, behavior: smooth ? 'smooth' : 'instant' });
    }

    private queueUpdate() {
        if (this.updateQueued)
            return;
        this.updateQueued = true;
        requestAnimationFrame(() => {
            this.updateQueued = false;
            this.update();
        });
    }

    private update() {
        let max = this.maxScroll();
        let position = Math.abs(this.body.scrollLeft);
        let overflow = max > EDGE_TOLERANCE;

        // items which stick to the end of the ribbon (i.e. the modules
        // button) cover the items underneath them, so the end button and the
        // scroll snapping of focused items need to keep clear of them
        let stickyWidth = 0;
        if (overflow) {
            for (let content of this.body.children) {
                for (let item of content.children) {
                    if (item instanceof HTMLElement && getComputedStyle(item).position === 'sticky')
                        stickyWidth += item.offsetWidth;
                }
            }
        }

        this.body.style.scrollPaddingInlineEnd = stickyWidth > 0 ? `${ stickyWidth }px` : '';
        this.body.classList.toggle('jmv-ribbon-body-overflowing', overflow);

        this.startButton.hidden = ! (overflow && position > EDGE_TOLERANCE);
        this.endButton.hidden = ! (overflow && position < max - EDGE_TOLERANCE);

        for (let button of [this.startButton, this.endButton]) {
            button.style.top = `${ this.body.offsetTop }px`;
            button.style.height = `${ this.body.offsetHeight }px`;
        }
        let bodyStyle = getComputedStyle(this.body);
        let paddingEnd = parseFloat(bodyStyle.paddingInlineEnd) || 0;
        this.endButton.style.insetInlineEnd = `${ stickyWidth > 0 ? stickyWidth + paddingEnd : 0 }px`;
    }

    /** an open menu is positioned independently of the ribbon, so it would be
     *  left behind when the ribbon scrolls */
    private hideMenus() {
        let owners = this.body.querySelectorAll<HTMLElement & { hideMenu?: (fromMouse?: boolean) => void }>('.menu-owner.active');
        for (let owner of owners) {
            if (owner.hideMenu)
                owner.hideMenu(true);
        }
    }

    private onWheel(event: WheelEvent) {
        if (event.ctrlKey || ! this.hasOverflow())
            return;

        if (Math.abs(event.deltaX) >= Math.abs(event.deltaY)) {
            // horizontal wheels, touch pads and shift + wheel already scroll
            if (event.deltaX !== 0)
                this.hideMenus();
            return;
        }

        let delta = event.deltaY;
        if (event.deltaMode === WheelEvent.DOM_DELTA_LINE)
            delta *= WHEEL_LINE_SIZE;
        else if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE)
            delta *= this.body.clientWidth;

        this.hideMenus();
        this.scrollByInline(delta);
        event.preventDefault();
    }

    private onPointerDown(event: PointerEvent) {
        // touch already pans the ribbon natively
        if (event.pointerType === 'touch' || event.button !== 0 || ! event.isPrimary || ! this.hasOverflow())
            return;

        this.press = {
            pointerId: event.pointerId,
            x: event.clientX,
            scrollLeft: this.body.scrollLeft,
            target: event.target,
            deferred: false,
            dragging: false
        };
    }

    private onMouseDown(event: MouseEvent) {
        // the ribbon buttons open their menus on mousedown, so while the
        // ribbon can be dragged, the mousedown is held back until it's known
        // whether this is a click or a drag
        if (this.replaying || this.press === null || event.button !== 0)
            return;
        this.press.deferred = true;
        event.stopPropagation();
    }

    private onPointerMove(event: PointerEvent) {
        let press = this.press;
        if (press === null || press.pointerId !== event.pointerId)
            return;

        let dx = event.clientX - press.x;
        if ( ! press.dragging) {
            if (Math.abs(dx) < DRAG_THRESHOLD)
                return;
            press.dragging = true;
            this.hideMenus();
            this.body.setPointerCapture(event.pointerId);
            this.body.classList.add('jmv-ribbon-body-dragging');
        }

        this.body.scrollLeft = press.scrollLeft - dx;
        event.preventDefault();
    }

    private onPointerUp(event: PointerEvent) {
        let press = this.press;
        if (press === null || press.pointerId !== event.pointerId)
            return;

        if (press.dragging) {
            // prevent the items under the pointer from being actioned
            let swallow = (e: Event) => { e.stopPropagation(); e.preventDefault(); };
            window.addEventListener('mouseup', swallow, { capture: true, once: true });
            window.addEventListener('click', swallow, { capture: true, once: true });
            setTimeout(() => {
                window.removeEventListener('mouseup', swallow, true);
                window.removeEventListener('click', swallow, true);
            }, 0);
        }
        else if (press.deferred && press.target) {
            // it was a click, so pass on the mousedown that was held back
            this.replaying = true;
            try {
                press.target.dispatchEvent(new MouseEvent('mousedown', {
                    bubbles: true,
                    cancelable: true,
                    composed: true,
                    view: window,
                    detail: 1,
                    button: 0,
                    buttons: 1,
                    clientX: event.clientX,
                    clientY: event.clientY,
                    screenX: event.screenX,
                    screenY: event.screenY,
                    ctrlKey: event.ctrlKey,
                    shiftKey: event.shiftKey,
                    altKey: event.altKey,
                    metaKey: event.metaKey
                }));
            }
            finally {
                this.replaying = false;
            }
        }

        this.endPress(event.pointerId);
    }

    private endPress(pointerId: number) {
        if (this.press === null || this.press.pointerId !== pointerId)
            return;
        if (this.press.dragging && this.body.hasPointerCapture(pointerId))
            this.body.releasePointerCapture(pointerId);
        this.body.classList.remove('jmv-ribbon-body-dragging');
        this.press = null;
    }
}

export default RibbonScroller;
