'use strict';

import Menu from '../../common/menu';
import { h, rich } from '../../common/htmlelementcreator';
import interactionManager, { keyTips } from '../../common/interactionmanager';
import RibbonMenu, { markContainsNew, whatsNew } from './ribbonmenu';

// When a tab's menus are wider than the ribbon, the ones at its end are left
// out, and a More button in their place lists them, each with its menu as a
// child menu. Nothing changes while they fit.
export class RibbonOverflow {
    readonly button: HTMLElement;
    private menu: Menu;
    private overflowed: RibbonMenu[] = [ ];
    private child: RibbonMenu | null = null;
    private scheduled = false;
    private mutations: MutationObserver;
    private resizes: ResizeObserver;
    // the space the ribbon is in, watched as it resizes
    private body: HTMLElement | null = null;

    constructor(private ribbon: HTMLElement, private separator: HTMLElement, keyTipPath: string) {
        const labelId = interactionManager.nextAriaId('label');
        this.button = h('div', {
                class: 'jmv-ribbon-button jmv-analyses-button jmv-ribbon-more ribbon-overflowed',
                tabindex: '0',
                role: 'menuitem',
                'aria-labelledby': labelId,
                'data-name': 'more',
            },
            h('div', { class: 'jmv-ribbon-button-icon', role: 'none' }, h('span', { class: 'mif-more-horiz' })),
            h('div', { class: 'jmv-ribbon-button-label', id: labelId }, _('More')),
            h('div', { class: 'jmv-ribbon-menu-arrow', style: 'margin: 7px 0 0 0;' }));

        this.menu = new Menu(this.button, 1, { className: 'analysis-menu jmv-ribbon-more-menu', exitKeys: [ 'Alt+ArrowUp' ] });
        this.menu.connect();
        // however it closes, the child menu open from it closes with it
        this.menu.addEventListener('menu-hidden', event => {
            if (event.target === this.menu) {
                this.child?.hideMenu();
                this.child = null;
            }
        });

        // as the ribbon's other menus do: open on press, and from the keyboard
        this.button.addEventListener('mousedown', event => {
            if (this.menu.contains(event.target as Node))
                return;
            this.toggle(event.detail > 0);
            event.preventDefault();
        });
        this.button.addEventListener('keydown', event => {
            if ((event.altKey && event.code === 'ArrowDown') || event.code === 'Enter' || event.code === 'Space') {
                this.toggle(false);
                event.preventDefault();
            }
        });
        // (the KeyTip of a module left out doesn't work, as it isn't shown)
        keyTips.register(this.button, { key: 'M', path: keyTipPath, action: () => this.toggle(false) });

        // the window resizing, the tab's menus being made again, or a
        // module's menu being hidden or shown. the ribbon's own width stops
        // following the window once it's as narrow as its menus, so the
        // space it's in is watched too (see fit())
        this.resizes = new ResizeObserver(() => this.schedule());
        this.resizes.observe(ribbon);
        // (only what changes what fits: menus opening change classes too)
        this.mutations = new MutationObserver(records => {
            const hiding = (classes: string | null) => (classes ?? '').split(/\s+/).includes('menu-item-hiding');
            if (records.some(r => r.type === 'childList' || hiding(r.oldValue) !== hiding((r.target as Element).getAttribute('class'))))
                this.schedule();
        });
        this.mutations.observe(ribbon, { childList: true, subtree: true, attributes: true, attributeFilter: [ 'class' ], attributeOldValue: true });
        // a menu hidden or shown (a module hidden or shown) changes width
        // over a transition: what fits is known once it's finished
        ribbon.addEventListener('transitionend', event => {
            if (event.propertyName === 'width' || event.propertyName === 'min-width')
                this.schedule();
        });
    }

    private schedule() {
        if (this.scheduled)
            return;
        this.scheduled = true;
        requestAnimationFrame(() => {
            this.scheduled = false;
            this.fit();
        });
    }

    private fit() {
        const body = this.ribbon.parentElement;
        if (body !== this.body) {
            if (this.body !== null)
                this.resizes.unobserve(this.body);
            if (body !== null)
                this.resizes.observe(body);
            this.body = body;
        }
        if (body === null || body.clientWidth === 0)  // the tab isn't showing
            return;

        if (this.button.parentElement !== this.ribbon)
            this.separator.before(this.button);

        const menus = [ ...this.ribbon.children ].filter((el): el is RibbonMenu =>
            el instanceof RibbonMenu && ! el.classList.contains('menu-item-hiding'));

        // everything back, to measure
        for (const menu of menus)
            menu.classList.remove('ribbon-overflowed');
        this.button.classList.add('ribbon-overflowed');
        const before = this.overflowed;
        this.overflowed = [ ];

        if (body.scrollWidth > body.clientWidth) {
            this.button.classList.remove('ribbon-overflowed');
            for (let i = menus.length - 1; i > 0 && body.scrollWidth > body.clientWidth; i--) {
                menus[i].classList.add('ribbon-overflowed');
                this.overflowed.unshift(menus[i]);
            }
        }

        const changed = before.length !== this.overflowed.length || before.some((menu, i) => menu !== this.overflowed[i]);
        if (changed && this.menu.isVisible())
            this.close();
        // a menu with room in the ribbon again opens from it again
        for (const menu of before) {
            if ( ! this.overflowed.includes(menu))
                menu.restoreMenu();
        }
        // a menu open from the ribbon closes as its button leaves it
        for (const menu of this.overflowed) {
            if ( ! before.includes(menu) && menu.menu.isVisible())
                menu.hideMenu();
        }

        this.markNew();

        // what fitting changed isn't a change to fit to
        this.mutations.takeRecords();
    }

    // a module's button with something new has a dot until its menu is shown
    // (contains-new, as RibbonMenu does): left out of the ribbon, the More
    // button has one for it, and so does its item in the More menu
    private markNew() {
        const news = this.overflowed.filter(menu => menu.classList.contains('contains-new'));
        const description = whatsNew(news.map(menu => menu.newDescription()));
        if (description !== this.button.getAttribute('aria-description'))
            markContainsNew(this.button, description);
    }

    // closes the More menu, and the child menu open from it
    public close() {
        this.child?.hideMenu();
        this.child = null;
        this.menu.hide();
    }

    private toggle(withMouse: boolean) {
        if (this.menu.isVisible())
            this.menu.hide();
        else
            this.show(withMouse);
    }

    private show(withMouse: boolean) {
        const items = this.overflowed.map(menu => {
            // its icon as the ribbon shows it: jamovi's, or the module's own
            const icon = h('div', { class: 'jmv-ribbon-more-icon', 'aria-hidden': 'true' });
            const shown = menu.querySelector('.jmv-ribbon-button-icon');
            if (shown !== null)
                icon.style.backgroundImage = getComputedStyle(shown).backgroundImage;

            const isNew = menu.classList.contains('contains-new');
            const item = h('button', { class: 'jmv-ribbon-menu-item jmv-ribbon-more-item', role: 'menuitem', tabindex: '0', 'data-name': menu.name.toLowerCase() },
                icon,
                h('div', { class: 'description' }, h('div', { }, rich(menu.title))),
                h('div', { class: 'jmv-context-menu-arrow', 'aria-hidden': 'true' }));

            // opened as the other submenus are (ContextMenuButton): by
            // hovering, on press (leaving focus where it is, so a menu open
            // already stays open), or with Enter, Space or the arrow key
            // pointing to the side it opens on
            interactionManager.createHoverItem(item, () => this.openChild(menu, item, true));
            item.addEventListener('mousedown', event => {
                this.openChild(menu, item, event.detail > 0);
                event.preventDefault();
            });
            item.addEventListener('keydown', event => {
                if (event.code === 'Enter' || event.code === 'Space' || event.code === this.arrowTowards(menu, item)) {
                    this.openChild(menu, item, false);
                    event.preventDefault();
                    event.stopPropagation();
                }
                else if (event.code === 'ArrowLeft' || event.code === 'ArrowRight') {
                    // the other way, there's nothing to go to
                    event.preventDefault();
                    event.stopPropagation();
                }
            });
            if (isNew) {
                const description = item.querySelector<HTMLElement>('.description')!;
                markContainsNew(item, menu.newDescription(), description);
                menu.menu.addEventListener('menu-shown', () => {
                    markContainsNew(item, null, description);
                    this.markNew();
                }, { once: true });
            }
            return item;
        });
        this.menu.replaceChildren(...items);

        const rect = this.button.getBoundingClientRect();
        let x = rect.left + window.scrollX;
        if (getComputedStyle(this.button).direction === 'rtl')
            x += rect.width;
        this.menu.show(x, rect.top + window.scrollY + this.button.offsetHeight, { withMouse });

        // each arrow points to where its menu will open (with the More
        // button at the window's edge, often the side text runs from), and
        // is on that side of its item
        items.forEach((item, i) => {
            const arrow = item.querySelector<HTMLElement>('.jmv-context-menu-arrow');
            if (arrow === null)
                return;
            const right = this.arrowTowards(this.overflowed[i], item) === 'ArrowRight';
            const rtl = getComputedStyle(item).direction === 'rtl';
            const first = right === rtl;  // on the side text runs from
            arrow.classList.toggle('points-left', ! right);
            arrow.classList.toggle('first', first);
            if (first)
                item.prepend(arrow);
            else
                item.append(arrow);
        });
    }

    // the arrow key pointing to the side a module's menu opens on
    private arrowTowards(menu: RibbonMenu, item: HTMLElement): 'ArrowLeft' | 'ArrowRight' {
        const rtl = getComputedStyle(item).direction === 'rtl';
        return (menu.menu.sideBeside(item) === 'end') !== rtl ? 'ArrowRight' : 'ArrowLeft';
    }

    // a module's menu, beside its item in the More menu
    private openChild(menu: RibbonMenu, item: HTMLElement, withMouse: boolean) {
        if (this.child !== null && this.child !== menu)
            this.child.hideMenu();
        this.child = menu;
        menu.showMenuFrom(item, this.menu, withMouse);
    }
}

export default RibbonOverflow;
