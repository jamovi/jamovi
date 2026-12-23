'use strict';

import interactionManager, { keyTips, type IKeyTipTokenOptions } from '../../common/interactionmanager';
import Menu from '../../common/menu';
import { h, rich }  from '../../common/htmlelementcreator';
import { RibbonItem } from './ribbontab';
import AnalyseTab from './analysetab';

// the (short) names of the modules adding to an analysis
const addonModules = (item: any): string[] => [ ...new Set<string>((item.addons ?? [ ]).map((addon: any) => addon.ns)) ];

// a new analysis is new for the session its module (or addon) was installed
// in; the ribbon is rebuilt whenever modules change, so what has been seen
// (in an opened menu) and used is remembered here, for the session, so it
// isn't marked again. Each new thing has a key: the analysis, and each module
// newly adding to it.
const seenNew = new Set<string>();
const usedNew = new Set<string>();
const newKeys = (item: any): string[] => [ `${ item.ns }::${ item.name }`, ...addonModules(item).map(module => `${ item.ns }::${ item.name }+${ module }`) ];

// forgets what's been seen and used of modules no longer installed, so if
// one is installed again, what it adds is marked new again
export function forgetUninstalled(installed: Set<string>) {
    for (const keys of [ seenNew, usedNew ]) {
        for (const key of [ ...keys ]) {
            const [ analysis, addon ] = key.split('+');
            const ns = analysis.split('::')[0];
            if ( ! installed.has(ns) || (addon !== undefined && ! installed.has(addon)))
                keys.delete(key);
        }
    }
}

// the analyses of a menu (inside its groups)
const leaves = (items: any[]): any[] => items.flatMap(item => item.type === 'group' ? leaves(item.items) : [ item ]);

// marks a ribbon button (or a More menu item) as having something new
// (contains-new), with a dot. null clears it.
export function markContainsNew(el: HTMLElement, description: string | null, into: HTMLElement = el) {
    el.classList.toggle('contains-new', description !== null);
    describeNew(el, description, into);
}

// a new thing's dot (in into), with what's new as its tooltip, and as what
// screen readers are told
function describeNew(el: HTMLElement, description: string | null, into: HTMLElement = el) {
    let dot = into.querySelector<HTMLElement>(':scope > .jmv-new-dot');
    if (description !== null) {
        if (dot === null) {
            dot = h('span', { class: 'jmv-new-dot', 'aria-hidden': 'true' });
            into.append(dot);
        }
        dot.title = description;
        el.setAttribute('aria-description', description);
    }
    else {
        dot?.remove();
        el.removeAttribute('aria-description');
    }
}

// what a menu's new analyses have that's new: only addons, or analyses
// themselves (null if nothing's new)
export function whatsNew(descriptions: (string | null)[]): string | null {
    const news = descriptions.filter(d => d !== null);
    if (news.length === 0)
        return null;
    return news.every(d => d === _('New addons')) ? _('New addons') : _('New analyses');
}

class RibbonMenu extends HTMLElement implements RibbonItem {
    focusId: string;
    title: string;
    name: string;
    containsNew: boolean;
    dock: 'right' | 'left';
    keyTipKey: string;
    labelId: string;
    items: any;
    menu: Menu;
    parent: AnalyseTab;
    hidden: boolean = false;
    iconUrl: string | undefined;
    // while the ribbon has no room for it: the More button it's opened from
    // (see RibbonOverflow)
    overflowAnchor: HTMLElement | null = null;

    constructor(title:string, name:string, keyTipKey:string, items: any[], right: boolean, containsNew: boolean, iconUrl?: string) {
        super();
        this.classList.add('jmv-ribbon-button');
        this.classList.add('jmv-analyses-button');
        this.setAttribute('tabindex', '0');
        //this.focusId = interactionManager.getNextFocusId();
        //this.setAttribute('data-focus-id', this.focusId);
        this.setAttribute('role', 'menuitem');

        this.title = title;
        this.name = name;
        this.items = items;
        this.containsNew = containsNew;
        this.dock = right ? 'right' : 'left';
        this.keyTipKey = keyTipKey;
        this.iconUrl = iconUrl;

        this.labelId = interactionManager.nextAriaId('label');
        this.setAttribute('aria-labelledby', this.labelId);

        if (keyTipKey) {
            let keySplit = keyTipKey.split('-');
            let keyTipOptions: IKeyTipTokenOptions = { key: keySplit[0].toUpperCase(), action: event => this._clicked(event, false) };
            keyTips.register(this, keyTipOptions);
        }

        this.setAttribute('data-name', this.name.toLowerCase());

        // a new analysis used already isn't new any more, and a menu opened
        // already has nothing new, unless something's arrived since
        for (const item of leaves(this.items)) {
            if (item.new && newKeys(item).every(key => usedNew.has(key)))
                item.new = false;
        }
        this.containsNew = containsNew && this.unseenNew().length > 0;
        if (this.containsNew)
            markContainsNew(this, this.newDescription());
        if (right)
            this.classList.add('right');

        this.addEventListener('mousedown', event => {
            if (this.menu)
                this._clicked(event, event.detail > 0);
        });
        this.addEventListener('mouseup', event => {
            if ( ! this.menu)
                this._clicked(event, event.detail > 0);
        });
        this.addEventListener('keydown', (event) => {
            if ((event.altKey && event.code == 'ArrowDown') || event.code === 'Enter' || event.code === 'Space')
                this._clicked(event, false);
        });

        this._refresh();
    }

    setParent(parent: AnalyseTab, parentKeyTipPath) {
        this.parent = parent;

        if (this.keyTipKey)
            keyTips.register(this, { path: parentKeyTipPath });
    }

    setEnabled(enabled:boolean) {
        this.setAttribute('aria-disabled', (! enabled).toString());
    }

    _notifySelected(name: string, ns: string, title: string) {
        this.parent._analysisSelected({ name, ns, title });
        this.hideMenu();
    }

    hideMenu(fromMouse: boolean=false) {
        this.menu.hide(fromMouse);
    }

    showMenu(fromMouse=false) {
        this.positionMenu(fromMouse);
    }

    hideModule(name:string, item?) {
        if (item === undefined)
            item = this;

        let changed = false;
        if (item.moduleName === name)
            changed = true;

        if (item.items && item.items.length > 0) {
            let allHidden = true;
            for (let child of item.items) {
                this.hideModule(name, child);
                if ( ! child.hidden)
                    allHidden = false;
            }
            if (allHidden)
                changed = true;
        }

        if (changed) {
            item.hidden = true;
            let el: HTMLElement;
            if (item instanceof HTMLElement)
                el = item;
            else
                el = item.el;
            if (el)
                el.classList.add('menu-item-hiding');
        }
    }

    showModule(name:string, item?) {
        if (item === undefined)
            item = this;

        let changed = false;
        if (item.moduleName === name)
            changed = true;

        if (item.items) {
            let allHidden = true;
            for (let child of item.items) {
                this.showModule(name, child);
                if ( ! child.hidden)
                    allHidden = false;
            }
            if (allHidden === false)
                changed = true;
        }

        if (changed) {
            item.hidden = false;
            if (item.hidden === false) {
                let el: HTMLElement;
                if (item instanceof HTMLElement)
                    el = item;
                else
                    el = item.el;
                if (el)
                    el.classList.remove('menu-item-hiding');
            }
        }
    }

    _toggleMenu(fromMouse=false) {
        if (this.menu.isVisible())
            this.hideMenu(fromMouse);
        else
            this.showMenu(fromMouse);
    }

    _clicked(event, fromMouse=false) {
        if (this.menu.contains(event.target))
            return;

        this._toggleMenu(fromMouse);
        event.preventDefault();
    }

    // what's new about a new analysis: itself, or only its addons
    static newItemDescription(item: any): string {
        const modules = addonModules(item).join(', ');
        if (modules === '')
            return _('New analysis');
        if (item.newModule === false)
            return _('New addons from {modules}', { modules });
        return _('New analysis, with addons from {modules}', { modules });
    }

    // what's new in its menu, for its tooltip: its new analyses, or only
    // addons to them (null if nothing is)
    newDescription(): string | null {
        return whatsNew(this.unseenNew().map(item => addonModules(item).length > 0 && item.newModule === false ? _('New addons') : _('New analyses')));
    }

    // its new analyses not yet seen in its menu
    unseenNew(): any[] {
        return leaves(this.items).filter(item => item.new && newKeys(item).some(key => ! seenNew.has(key)));
    }

    _itemClicked(event) {
        let source = event.currentTarget;
        this._notifySelected(
            source.dataset.name,
            source.dataset.ns,
            source.dataset.rtitle);
        if (source.classList.contains('new')) {
            source.classList.remove('new');
            describeNew(source, null);
            for (const key of (source.dataset.newKeys ?? '').split('|'))
                usedNew.add(key);
        }
        event.stopPropagation();
    }

    _createMenuItem(item, level:number) {
        let classes = 'jmv-ribbon-menu-item';
        if (item.new)
            classes += ' new';
        if (item.hidden)
            classes += ' menu-item-hiding';

        let labelId1 = interactionManager.nextAriaId('label');
        let labelId2 = '';
        if (item.subtitle && item.subtitle !== item.title)
            labelId2 = interactionManager.nextAriaId('label');

        let description = h('div', { class: 'description' },
            h('div', { id: labelId1 }, rich(item.title)));
        if (item.subtitle)
            description.append(h('div', { id: labelId2, class: 'jmv-ribbon-menu-item-sub' }, rich(item.subtitle)));

        item.el = h('button', {
            role: 'menuitem',
            'aria-labelledby': `${labelId1} ${labelId2}`,
            'data-name': item.name,
            'data-ns': item.ns,
            'data-title': item.title,
            'data-rtitle': item.resultsTitle,
            class: classes,
            tabindex: '0'
        }, description);

        // the modules newly adding to the analysis, after its title (while
        // it's marked as new)
        let modules = addonModules(item);
        if (modules.length > 0)
            item.el.append(h('span', { class: 'jmv-ribbon-menu-item-addons', 'aria-hidden': 'true' },
                `+ ${ modules.join(', ') }`));

        if (item.new) {
            describeNew(item.el, RibbonMenu.newItemDescription(item));
            item.el.dataset.newKeys = newKeys(item).join('|');
        }

        interactionManager.createHoverItem(item.el);

        return item.el;
    }

    _createMenuGroup(group, level:number) {
        let labelId = interactionManager.nextAriaId('label');
        let groupElement = h('div', { class: 'jmv-ribbon-menu-group',  role: 'group', 'aria-labelledby': labelId },
                                h('label', { class: 'jmv-ribbon-menu-heading', id: labelId }, rich(group.title))
                            );

        let itemsElement = h('div', { class: 'jmv-group-items', role: 'presentation' });

        let allHidden = true;
        for (let i = 0; i < group.items.length; i++) {
            itemsElement.append(this._createMenuItem(group.items[i], level));
            if ( ! group.items[i].hidden)
                allHidden = false;
        }

        if (allHidden) {
            group.hidden = true;
            groupElement.classList.add('menu-item-hiding');
        }
        groupElement.append(itemsElement);

        group.el = groupElement;
        return groupElement;
    }

    _refresh() {

        let html = '';

        let iconElement = h('div', { class: 'jmv-ribbon-button-icon' });
        if (this.iconUrl)
            iconElement.style.setProperty('--module-icon', `url("${ this.iconUrl }")`);
        let labelElement = h('div', { class: 'jmv-ribbon-button-label', id: this.labelId}, rich(this.title || ''));

        if ( ! this.menu) {
            this.menu = new Menu(this, 1, { className: 'analysis-menu', exitKeys: [ 'Alt+ArrowUp' ] });
            this.menu.addEventListener('menu-shown', (event) => {
                for (const item of this.unseenNew())
                    newKeys(item).forEach(key => seenNew.add(key));
                markContainsNew(this, null);
            });
        }

        let menuElement = this.menu;

        menuElement.innerHTML = '';
        let allHidden = true;
        for (let i = 0; i < this.items.length; i++) {
            let item = this.items[i];
            if (item.type === 'group')
                menuElement.append(this._createMenuGroup(item, 1));
            else
                menuElement.append(this._createMenuItem(item, 1));
            if ( ! item.hidden)
                allHidden = false;

            if (item.getMenus) {
                let subMenus = item.getMenus();
                for (let subMenu of subMenus){
                    if (!subMenu.connected)
                        subMenu.connect(this.menu);
                }
            }
        }

        // its contents are replaced, but a new marker's dot is kept
        const dot = this.querySelector(':scope > .jmv-new-dot');
        while (this.firstChild)
            this.removeChild(this.firstChild);
        this.append(iconElement);
        this.append(labelElement);
        this.append(h('div', { class: 'jmv-ribbon-menu-arrow', style: 'margin: 7px 0 0 0;' }));
        if (dot !== null)
            this.append(dot);

        if (allHidden) {
            this.classList.add('menu-item-hiding');
            this.hidden = true;
        }

        menuElement.querySelectorAll('.jmv-ribbon-menu-item').forEach(item => {
            item.addEventListener('click', (event: MouseEvent) => this._itemClicked(event));
        });
    }

    getMenus() {
        if (this.menu)
            return [ this.menu ];
        return [];
    }

    // its menu as a child of another (the More button's, while the ribbon
    // has no room for it), beside the item there that it's opened from.
    // it's placed in that menu, which only stays open while focus is in it
    showMenuFrom(item: HTMLElement, parent: Menu, fromMouse=false) {
        if (this.menu.isVisible() && this.menu.owner === item)
            return;
        this.menu.hide();
        if (this.menu.parentElement !== parent)
            this.menu.connect(parent);
        this.menu.setOwner(item);
        // as a submenu, the arrow back towards its parent leaves it too
        const back = this.menu.sideBeside(item) === 'end' ? 'InlineArrowLeft' : 'InlineArrowRight';
        this.menu.loop.exitKeys = [ ...RibbonMenu.exitKeys, back ];
        this.menu.showBeside(item, { withMouse: fromMouse });
    }

    // back in the ribbon, from being a child of another menu
    restoreMenu() {
        if (this.menu.owner === this)
            return;
        this.menu.hide();
        this.menu.connect();
        this.menu.setOwner(this);
        this.menu.loop.exitKeys = [ ...RibbonMenu.exitKeys ];
    }

    // its menu's, as Menu sets them
    private static exitKeys = [ 'Escape', 'Alt+ArrowUp' ];

    positionMenu(fromMouse=false) {
        this.restoreMenu();

        // left out of the ribbon, it opens from the More button, and focus
        // goes back there as it closes
        const anchor = this.overflowAnchor ?? this;
        this.menu.loop.exitSelector = new WeakRef(anchor);

        let rect = anchor.getBoundingClientRect();
        let x = rect.left + window.scrollX;
        let y = rect.top + window.scrollY + anchor.offsetHeight;
        if (getComputedStyle(anchor).direction === 'rtl')
            x += rect.width;

        this.menu.show(x, y, { withMouse: fromMouse });
    }
}

customElements.define('jmv-ribbon-modulemenu', RibbonMenu);

export default RibbonMenu;
