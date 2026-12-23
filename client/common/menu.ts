'use strict';

import interactionManager, { IFocusLoopActivateOptions, type FocusLoop } from './interactionmanager';

export class Menu extends HTMLElement {
    owner: HTMLElement;
    menuId: string;
    level: number;
    _visible: boolean = false;
    connected: boolean;
    public loop: FocusLoop;

    constructor(owner: HTMLElement=null, level: number=null, options: {id?: string | undefined, className?: string | undefined, exitKeys?: string[] | undefined }=null) {
        super();

        this.connected = false;

        let menuId = null;
        if (options && options.id) 
            menuId = options.id;
        else
            menuId = interactionManager.nextAriaId('menu');
        this.menuId = menuId;

        this.owner = owner;
        this.level = (level == null || level == undefined) ? 0 : level;

        if (this.owner) {
            this.owner.setAttribute('aria-haspopup', 'true');
            this.owner.setAttribute('aria-expanded', 'false');
            this.owner.setAttribute('aria-controls', menuId);
            this.owner.setAttribute('aria-owns', menuId);
            this.owner.classList.add('menu-owner');
        }

        this.setAttribute('class', 'jmv-menu jmv-ribbon-group-body-vertical jmv-menu-hidden');
        this.setAttribute('id', menuId);
        this.setAttribute('role', 'menu');
        this.setAttribute('tabindex', '-1');

        if (this.owner) {
            let labelId = this.owner.getAttribute('id');
            if (labelId)
                this.setAttribute('aria-labelledby', labelId);
        }
        
        if (options && options.className)
            this.classList.add(...options.className.split(' '));

        this.addEventListener('focusout', (event: FocusEvent) => {
            if (event.relatedTarget === null || (event.relatedTarget instanceof Node) && ! this.contains(event.relatedTarget))
                this.hide();
        });
        this.addEventListener('mouseleave', (event) => {
            if (this._visible && this.querySelector('[aria-expanded="true"]') === null)
                this.focus();

            if (this.owner)
                this.owner.classList.remove('mouse-over');
        });

        this.addEventListener('mouseenter', (event) => {
            if (this.owner)
                this.owner.classList.add('mouse-over');
        });

        let opts = { level: level, hoverFocus: true, exitKeys: ['Escape'], exitSelector: null };

        if (options && options.exitKeys)
            opts.exitKeys = opts.exitKeys.concat(options.exitKeys);
        
        if (this.owner)
            opts.exitSelector = new WeakRef(this.owner);

        this.loop = interactionManager.registerLoop(this, opts);
        this.loop.on('deactivate', (event) => {
            if (event.canCancel && interactionManager.hasActivatingLoopInside(this.loop.element))
                event.cancel = true;
            else
                this.hide(this);
        });
    }

    connect(menu?: Menu) {
        let parent = null;
        if (! menu)
            parent = document.body;
        else
            parent = menu;

        parent.append(this);
        this.connected = true;
    }

    setOwner(owner: HTMLElement) {
        this.owner = owner;

        if (this.owner) {
            this.owner.setAttribute('aria-haspopup', 'true');
            this.owner.setAttribute('aria-expanded', 'false');
            this.owner.setAttribute('aria-controls', this.menuId);
            this.owner.setAttribute('aria-owns', this.menuId);
            this.owner.classList.add('menu-owner');

            let labelId = this.owner.getAttribute('id');
            if (labelId)
                this.setAttribute('aria-labelledby', labelId);  

            this.loop.exitSelector = new WeakRef(this.owner);
        }
    }

    show(x: number, y: number, options?: IFocusLoopActivateOptions) {

        if (typeof options !== 'object')
            throw 'problem';

        if (this._visible)
            return;

        this._visible = true;

        if (this.owner) {
            this.owner.setAttribute('aria-expanded', 'true');
            this.owner.classList.add('active');
        }

        this.classList.remove('jmv-menu-hidden');

        const el = this;

        // clear any constraint from a previous show, so the natural height is measured
        el.style.maxHeight = '';
        el.style.overflowY = '';

        const rect = el.getBoundingClientRect();
        const computedStyle = window.getComputedStyle(el);

        const marginTop = parseFloat(computedStyle.marginTop);
        const marginBottom = parseFloat(computedStyle.marginBottom);
        const marginLeft = parseFloat(computedStyle.marginLeft);
        const marginRight = parseFloat(computedStyle.marginRight);

        const height = rect.height + marginTop + marginBottom;
        const width = rect.width + marginLeft + marginRight;

        if (computedStyle.direction === 'rtl')
            x -= width;

        if (y + height > window.innerHeight)
            y -= (y + height) - window.innerHeight;

        // a menu taller than the window would otherwise have its top pushed
        // off-screen, so pin it to the top and let it scroll instead
        if (y < 0) {
            y = 0;
            el.style.maxHeight = `${ window.innerHeight - marginTop - marginBottom }px`;
            el.style.overflowY = 'auto';
        }

        if (x < 0)
            x = 0;

        if (x + width > window.innerWidth)
            x -= (x + width) - window.innerWidth;

        // Apply the adjusted position
        el.style.position = 'fixed';//, depending on your case
        el.style.top = `${y}px`;
        el.style.left = `${x}px`;

        this.loop.activate(options);

        let event = new CustomEvent('menu-shown');
        this.dispatchEvent(event);
    }

    /**
     * Which side of the menu holding the item it would open on as a submenu
     * (showBeside): 'end', the side the text runs towards, or 'start', the
     * other, when there isn't room at the end.
     */
    sideBeside(item: HTMLElement): 'end' | 'start' {
        const rtl = getComputedStyle(item).direction === 'rtl';
        const around = (item.closest('.jmv-menu') ?? item).getBoundingClientRect();
        const room = rtl ? around.left : window.innerWidth - around.right;
        return this.naturalWidth() <= room ? 'end' : 'start';
    }

    /**
     * Shows it as a submenu: beside the menu holding the item it's opened
     * from, level with the item, on the side sideBeside() gives.
     */
    showBeside(item: HTMLElement, options: IFocusLoopActivateOptions) {
        const rtl = getComputedStyle(item).direction === 'rtl';
        const around = (item.closest('.jmv-menu') ?? item).getBoundingClientRect();
        const side = this.sideBeside(item);
        const width = this.naturalWidth();

        this.show(0, item.getBoundingClientRect().top, options);

        const towardsRight = (side === 'end') !== rtl;
        const left = towardsRight ? around.right : around.left - width;
        this.style.left = `${ Math.max(0, Math.min(window.innerWidth - width, left)) }px`;
    }

    // its width, margins and all, with room to be as wide as it likes
    // (against the window's edge, its text would wrap)
    private naturalWidth(): number {
        const left = this.style.left;
        this.style.left = '0px';
        const style = getComputedStyle(this);
        const width = this.offsetWidth + parseFloat(style.marginLeft) + parseFloat(style.marginRight);
        this.style.left = left;
        return width;
    }

    isVisible() {
        return this._visible;
    }

    hide(event=null) {
        if (this._visible === false)
            return;

        this._visible = false;

        this.classList.add('jmv-menu-hidden');

        if (this.owner) {
            this.owner.setAttribute('aria-expanded', 'false');
            this.owner.classList.remove('active');
        }

        this.loop.deactivate({ source: 'mouse' });

        //this.emit('menu-hidden', event);
        let newEvent = new CustomEvent('menu-hidden', { detail: event, bubbles: true });
        this.dispatchEvent(newEvent);
    }
}

customElements.define('jmv-menu', Menu);

export default Menu;
