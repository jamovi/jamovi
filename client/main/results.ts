'use strict';

import ActionHub from './actionhub';

import host from './host';
import ResultsPanel from './resultspanel';
import { keyTips } from '../common/interactionmanager';
import jamoviIcon from '../common/icon';
import Instance from './instance';

export class ResultsView extends HTMLElement {

    icon: jamoviIcon;
    richView: ResultsPanel;
    model: Instance;
    selectedView: ResultsPanel;
    welcome: HTMLElement;
    iframeUrl: string;

    constructor() {
        super();
    }

    intialise(iframeUrl: string, model : Instance) {
        this.model = model;
        this.iframeUrl = iframeUrl;

        this.classList.add('ResultsView');
        host.version.then(version => {
            this.icon = new jamoviIcon(version);
            this.appendChild(this.icon.el);
        });


        this.classList.add('jmv-results');
        this.setAttribute('tabindex', '-1');
        keyTips.register(this, {
                key: 'R',
                maintainAccessibility: true,
                action: (event) => {
                    this.hideWelcome();
                    this.selectedView.setFocus();
                },
                position: { x: '15px', y: '15px' }
            }
        );

        this.richView = new ResultsPanel(this.model, iframeUrl, 'rich' );
        this.append(this.richView);


        this.selectedView = this.richView;

        this.model.set('resultsSupplier', this);

        ActionHub.get('textUndo').on('request', (source) => this.selectedView.annotationAction({ type: 'undo', name: '', value: '' }));
        ActionHub.get('textRedo').on('request', (source) => this.selectedView.annotationAction({ type: 'redo', name: '', value: '' }));
        ActionHub.get('textCopy').on('request', (source) => this.selectedView.annotationAction({ type: 'copy', name: '', value: '' }));
        ActionHub.get('textPaste').on('request', async (source) => {
            // the results iframe can't read the clipboard itself (execCommand
            // 'paste' is refused by browsers, and by electron as of 33), so
            // it's read here and handed in with the action
            const content = host.pasteFromClipboard();
            if (content === null)
                return;
            // the browser may ask before it gives up the clipboard, so the
            // annotation is kept from finishing its blur in the meantime (as
            // for the colour pickers)
            this.selectedView.annotationAction({ type: 'authentication', name: 'textPaste', value: '' });
            let value = null;
            try {
                value = await content;
            }
            catch (e) {
                // clipboard access not allowed
                console.log(e);
            }
            // sent even without content, so that the annotation gets its focus back
            this.selectedView.annotationAction({ type: 'paste', name: '', value });
        });
        ActionHub.get('textCut').on('request', (source) => this.selectedView.annotationAction({ type: 'cut', name: '', value: '' }));

        ActionHub.get('textBold').on('request', (source) => this.selectedView.annotationAction({ type: 'format', name: 'bold', value: ! source.value }));
        ActionHub.get('textItalic').on('request', (source) => this.selectedView.annotationAction({ type: 'format', name: 'italic', value: ! source.value }));
        ActionHub.get('textUnderline').on('request', (source) => this.selectedView.annotationAction({ type: 'format', name: 'underline', value: ! source.value }));
        ActionHub.get('textStrike').on('request', (source) => this.selectedView.annotationAction({ type: 'format', name: 'strike', value: ! source.value }));
        ActionHub.get('textSubScript').on('request', (source) => this.selectedView.annotationAction({ type: 'format', name: 'script', value: source.value ? '' : 'sub' }));
        ActionHub.get('textSuperScript').on('request', (source) => this.selectedView.annotationAction({ type: 'format', name: 'script', value: source.value ? '' : 'super' }));
        ActionHub.get('textColor').on('request', (source) => {
            if (source.name === 'textColor')
                this.selectedView.annotationAction({ type: 'authentication', name: 'textColor', value: '' });
            else
                this.selectedView.annotationAction({ type: 'format', name: 'color', value: source.name === 'tcReset' ? '' : source.title });
        });
        // opening a colour picker holds the annotation's blur (authentication,
        // above); closing it lets go, which finishes the blur unless the
        // annotation has its focus back (a colour was chosen)
        ActionHub.get('textColor').on('menuHidden', () => this.selectedView.annotationAction({ type: 'release', name: 'textColor', value: '' }));
        ActionHub.get('textBackColor').on('menuHidden', () => this.selectedView.annotationAction({ type: 'release', name: 'textBackColor', value: '' }));
        ActionHub.get('textBackColor').on('request', (source) => {
            if (source.name === 'textBackColor')
                this.selectedView.annotationAction({ type: 'authentication', name: 'textBackColor', value: '' });
            else
                this.selectedView.annotationAction({ type: 'format', name: 'background', value: source.name === 'bcReset' ? '' : source.title });
        });
        ActionHub.get('textH2').on('request', (source) => this.selectedView.annotationAction({ type: 'format', name: 'header', value: source.value ? '' : 2 }));
        ActionHub.get('textFormula').on('request', () => this.selectedView.annotationAction({ type: 'format', name: 'formula', value: '' }));
        ActionHub.get('textIndentLeft').on('request', () => this.selectedView.annotationAction({ type: 'format', name: 'indent', value: "-1" }));
        ActionHub.get('textIndentRight').on('request', () => this.selectedView.annotationAction({ type: 'format', name: 'indent', value: "+1" }));
        ActionHub.get('textCodeBlock').on('request', (source) => this.selectedView.annotationAction({ type: 'format', name: 'code-block', value: ! source.value }));
        ActionHub.get('textAlignLeft').on('request', () => this.selectedView.annotationAction({ type: 'format', name: 'align', value: '' }));
        ActionHub.get('textAlignCenter').on('request', () => this.selectedView.annotationAction({ type: 'format', name: 'align', value: 'center' }));
        ActionHub.get('textAlignRight').on('request', () => this.selectedView.annotationAction({ type: 'format', name: 'align', value: 'right' }));
        ActionHub.get('textAlignJustify').on('request', () => this.selectedView.annotationAction({ type: 'format', name: 'align', value: 'justify' }));
        ActionHub.get('textListOrdered').on('request', (source) => this.selectedView.annotationAction({ type: 'format', name: 'list', value: source.value ? '' : 'ordered' }));
        ActionHub.get('textListBullet').on('request', (source) => this.selectedView.annotationAction({ type: 'format', name: 'list', value: source.value ? '' : 'bullet' }));
        ActionHub.get('textClear').on('request', () => this.selectedView.annotationAction({ type: 'clean', name: 'script', value: '' }));
        ActionHub.get('textLink').on('request', () => this.selectedView.annotationAction({ type: 'format', name: 'link', value: '' }));

    }

    showWelcome() {

        const iframe = document.createElement('iframe');
        iframe.classList.add('jmv-welcome-iframe');
        iframe.sandbox = 'allow-scripts';
        // hidden to begin with, only show if successful
        iframe.style.display = 'none';

        this.welcome = document.createElement('div');
        this.welcome.classList.add('jmv-welcome-panel');
        this.welcome.setAttribute('role', 'none');

        this.welcome.appendChild(iframe);
        this.appendChild(this.welcome);

        host.version.then((version) => {
            iframe.src = `https://www.jamovi.org/welcome/?v=${ version }&p=${ host.os }&plan=${ localStorage.getItem("plan") }`;
        });

        const messageHandler = (event) => {
            // wait for a ready message from the iframe's content
            // only a successful load of the page will lead to this
            // anything else, i.e. a 500 will not be made visible
            if (event.source === iframe.contentWindow
                    && event.data.status === 'ready') {
                iframe.style.display = null;
                window.removeEventListener('message', messageHandler);
            }
        };
        window.addEventListener('message', messageHandler);

        this.hidePlaceHolder();

        this.model.analyses().once('analysisCreated', (event) => {
            this.hideWelcome();
        });
    }

    hideWelcome() {
        if (this.welcome)
            this.welcome.classList.add('jmv-welcome-panel-hidden');

        this.hidePlaceHolder();
    }

    hidePlaceHolder() {
        if (this.icon)
            this.icon.el.classList.add('hidden');
    }

    getAsHTML(options, part?) {
        return this.richView.getAsHTML(options, part);
    }

    getAsHtml2(options, part?: string) {
        return this.richView.getAsHtml2(options, part);
    }

    getAsLatex() {
        return this.richView.getAsLatex();
    }

    getAsDocx(part?: string) {
        return this.richView.getAsDocx(part);
    }

    getAsOdt(part?: string) {
        return this.richView.getAsOdt(part);
    }

    getSvgs() {
        return this.richView.getSvgs();
    }

    revealAnalysis(id: number, highlight: boolean = true) {
        this.richView.revealAnalysis(id, highlight);
    }
}

customElements.define('jmv-results', ResultsView);
