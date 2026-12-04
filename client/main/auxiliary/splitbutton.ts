import { h, htmlTrusted } from '../../common/htmlelementcreator';

// the toolbar's split screen button: shows the data and results side by
// side, or hides one of them. Its icon and label say what a click does.

export type SplitAction = 'split' | 'hide-data' | 'hide-results';

const frame = `
    <rect x="1" y="2" width="22" height="19.5" stroke-width="1.2" />
    <path d="M1 3.5h22" stroke-width="2" />`;

const icons: Record<SplitAction, string> = {
    'split': `
        <svg viewBox="0 0 24 24" fill="none">${ frame }
            <path d="M12 3.5v18.6" stroke-width="1.2" stroke-dasharray="3.6 3.6" />
        </svg>`,
    'hide-data': `
        <svg viewBox="0 0 24 24" fill="none">${ frame }
            <path d="M15.25 3.5v18.6" stroke-width="1.2" stroke-dasharray="3.6 3.6" />
            <path d="M10.25 8.75L5.5 12.6l4.6 4.3" stroke-width="2.4" stroke-linecap="round" />
        </svg>`,
    'hide-results': `
        <svg viewBox="0 0 24 24" fill="none">${ frame }
            <path d="M8.75 3.5v18.6" stroke-width="1.2" stroke-dasharray="3.6 3.6" />
            <path d="M13.75 8.75l4.75 3.85-4.6 4.3" stroke-width="2.4" stroke-linecap="round" />
        </svg>`,
};

export default class SplitButton {
    element: HTMLButtonElement;
    icon: HTMLElement;
    action: SplitAction | null = null;

    constructor(onClick: () => void) {
        this.icon = h('div', { class: 'aux-toolbar-icon', 'aria-hidden': 'true' });
        this.element = h('button', { class: 'aux-toolbar-split' }, this.icon);
        this.element.addEventListener('click', onClick);
    }

    // mode is the split panel's; tab the ribbon's selected tab, which says
    // which side a click hides
    update(mode: string, tab: string) {
        let action: SplitAction;
        if (mode !== 'mixed')
            action = 'split';
        else if (tab === 'data' || tab === 'variables')
            action = 'hide-results';
        else
            action = 'hide-data';

        if (action === this.action)
            return;
        this.action = action;

        const label = {
            'split': _('Show data and results'),
            'hide-data': _('Hide data'),
            'hide-results': _('Hide results'),
        }[action];
        this.element.setAttribute('aria-label', label);
        this.element.title = label;
        this.icon.replaceChildren(htmlTrusted(icons[action]));
    }
}
