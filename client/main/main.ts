'use strict';

import host, { WindowOpenFailEvent } from './host';

import * as auth from './auth/auth';

import Coms from './coms';
let coms = new Coms();

import Selection from './selection';
import ViewController from './viewcontroller';
import TableView from './tableview';
import VariablesView from './variablesview';
import { ResultsView } from './results';
import './splitpanel';
import type { SplitPanel } from './splitpanel';
import { BackstageModel, BackstageView as Backstage} from './backstage';
import { RibbonModel, RibbonView as Ribbon, TabTypes } from './ribbon';
import Notifications from './notifications';
import OptionsPanel from './optionspanel';
import './variableeditor';
import type { VariableEditor } from './variableeditor';
import ActionHub from './actionhub';
import I18ns from '../common/i18n';

import Instance from './instance';
import Notify from './notification';
import { UserFacingError } from './errors';
import interactionManager, { keyTips, shortcuts } from '../common/interactionmanager';
import { AuxShell, createAuxViews } from './auxiliary';
import SplitButton from './auxiliary/splitbutton';

import './utils/headeralert';
import type { HeaderAlert } from './utils/headeralert';

import lobby, { hasLobby } from './extras/lobby';
import { InstanceOpenStream } from './instance';
import { IInstanceOpenOptions } from './instance';
import { IInstanceOpenResult } from './instance';
import { IShowDialogOptions } from './host';

import './infobox';
import type { InfoBox } from './infobox';

import keyboardJS  from 'keyboardjs';
import HighContrast from '../common/highcontrast';
import type { IModuleLibrary } from './modulelibrary';
import ModulesAuxView from './auxiliary/entries/modules/view';
import AnalysesAuxView from './auxiliary/entries/analyses/view';
import { relocate } from './relocate';

declare global {
    interface Window {
        interactionManager: typeof interactionManager;
    }
}

window._ = I18ns.get('app')._;
window.n_ = I18ns.get('app')._n;
window.interactionManager = interactionManager;

function ready(fn: () => void) {
    if (document.readyState !== 'loading')
        fn();
    else
        document.addEventListener('DOMContentLoaded', fn);
}

(async function() {
const i18n = I18ns.get('app');

try {
    let baseUrl = '../i18n/';

    let response = await fetch(baseUrl);
    if ( ! response.ok)
        throw new Error('Unable to fetch i18n manifest');

    let languages = await response.json();
    
    i18n.setAvailableLanguages(languages.available);
    let current = languages.current;
    if ( ! current) {
        let options: {
            excludeDev?: boolean;
        } = {};
        if (host.isElectron)
            // prevent the use of in-dev languages as 'system default' in electron
            options.excludeDev = true;
        current = i18n.findBestMatchingLanguage(i18n.systemLanguage(), languages.available, options);
    }
    else // this is a bit of a hack to ensure that the current language is valid, and falls back to english if not, also corrects any important region/script issues (e.g. zh-cn vs zh-Hans-CN)
        current = i18n.findBestMatchingLanguage(current, languages.available);

    if ( ! current)
        current = 'en';

    //current = 'he';

    if (current !== 'en') {
        response = await fetch(`${ baseUrl }${ current }.json`);
        if ( ! response.ok)
            throw new Error(`Unable to fetch json for language '${ current }'`);

        try {
            let def = await response.json();
            i18n.initialise(current, def);
            document.documentElement.setAttribute('lang', current);
            document.body.dir = i18n.isRTL() ? 'rtl' : 'ltr';
            host.setLanguage(current);
        }
        catch (e) {
            throw new Error(`Unable to load json for language '${ current }'`);
        }
    }
    else {
        document.documentElement.setAttribute('lang', 'en');
        document.body.dir = 'ltr';
        host.setLanguage('en');
    }
}
catch (e) {
    console.log(e);
}

shortcuts.setDirection(i18n.isRTL() ? 'rtl' : 'ltr');


keyboardJS.Keyboard.prototype.pause = function(key) {
    if (this._pausedCounts === undefined)
        this._pausedCounts = { };

    this._pausedCounts[key] = true;

    let count = false;
    for (let name in this._pausedCounts) {
        count = this._pausedCounts[name];
        if (count)
            break;
    }

    if (count === true && this._paused === false) {
        if (this._paused) { return; }
        if (this._locale) { this.releaseAllKeys(); }
        this._paused = true;
    }
};

keyboardJS.Keyboard.prototype.resume = function(key) {
    if (this._pausedCounts === undefined)
        this._pausedCounts = { };

    this._pausedCounts[key] = false;

    let count = false;
    for (let name in this._pausedCounts) {
        count = this._pausedCounts[name];
        if (count)
            break;
    }

    if (count === false && this._paused === true) {
        this._paused = false;
        if (keyboardJS.onUnpaused) {
            keyboardJS.onUnpaused();
        }
    }
};

const instance = new Instance(coms);

let dataSetModel = instance.dataSetModel();
let analyses = instance.analyses();

let backstageModel = new BackstageModel(instance);
let ribbonModel = new RibbonModel(instance.modules(), instance.settings());

// this is passing over a context boundary, so can't pass complex objects
host.setDialogProvider({ showDialog: (op:string, options: IShowDialogOptions) => backstageModel.showDialog(op, options) });

let infoBox = document.createElement('jmv-infobox') as InfoBox;
    infoBox.style.display = 'none';
    infoBox.setAttribute('id', 'infobox');

coms.on('failure', (event) => {
    if (host.isElectron) {
        infoBox.setup({
            title: _('Connection lost'),
            message: _('An unexpected error has occured, and jamovi must now close.'),
            status: 'terminated',
        });
    }
    else {
        infoBox.setup({
            title: _('Connection lost'),
            message: _('Your connection has been lost. Please refresh the page to continue.'),
            status: 'disconnected',
        });
    }
    infoBox.style.display = null;
});

coms.on('broadcast', (message) => {

    if (message.instanceId === '' &&
        message.payloadType === '' &&
        message.status === coms.Messages.Status.ERROR) {

        let error = message.error;
        infoBox.setup({
            title: 'Server message',
            message: `${ error.message }\n\n${ error.cause }\n\nSee www.jamovi.org/troubleshooting.html for more information.`,
            status: 'terminated',
        });
        infoBox.style.display = null;
    }
});

if (window.navigator.platform === 'MacIntel') {
    host.constructMenu([
        {
            label: 'jamovi',
            submenu: [
                { role: 'about', label: _('About {}', 'jamovi') },
                { type: 'separator' },
                { role: 'quit', label: _('Quit {}', 'jamovi') },
            ]
        },
        {
            label: _('File'),
            submenu: [
                { role: 'close', label: _('Close Window') },
            ]
        },
        {
            label: _('Edit'),
            submenu: [
                { role: 'cut', label: _('Cut') },
                { role: 'copy', label: _('Copy') },
                { role: 'paste', label: _('Paste') },
                { role: 'selectAll', label: _('Select All') },
            ]
        },
    ]);
}

// prevent back navigation. the app's url is pushed again whenever back is
// pressed -- the app's, not whatever back went to, which is the url the
// page was loaded at, before a data set was opened
let appUrl = document.URL;
history.pushState(null, '', appUrl);
window.addEventListener('popstate', function () {
    history.pushState(null, '', appUrl);
});

const highContrast = new HighContrast(document.body, document.body, () => {
    return document.body.querySelectorAll(`
        .silky-bs-flist-item-omv-icon, 
        .silky-bs-flist-item-csv-icon,
        .silky-bs-fslist-entry-icon,
        .jmv-ribbon-button-icon, 
        .jmv-column-header-icon,
        .measure-type-icon,
        .silky-bs-flist-item-folder-browse-icon,
        .silky-bs-fslist-browser-check-button
        `);
}, () => {
    return document.body.querySelectorAll(`
        .silky-bs-logo,
        .silky-bs-back-button > div
        `);
}, true);

ready(async() => {
    let auxShell: AuxShell | null = null;

    if (navigator.platform === 'Win32')
        document.body.classList.add('windows');
    else if (navigator.platform == 'MacIntel')
        document.body.classList.add('mac');
    else
        document.body.classList.add('other');

    if (host.isElectron)
        document.body.classList.add('electron');


    shortcuts.register('F10', () => host.toggleDevTools(), 'Toggle Developer Tools', false);
    shortcuts.register('F9',  () => instance.restartEngines(), 'Restart jamovi engines', false);
    shortcuts.register('Ctrl+Shift+KeyS', () => ActionHub.get('saveAs').do(), _('Project Save As'));
    shortcuts.register('Ctrl+KeyS', () => ActionHub.get('save').do(), _('Save project'));
    shortcuts.register('Ctrl+KeyO', () => ActionHub.get('open').do(), _('Open data file'));
    shortcuts.register('Escape', ({ fromWindow }) => {
        // with the spreadsheet hidden, Escape closes the options: from the
        // spreadsheet when nothing else is using it (the default mode), or
        // from the options themselves, whatever the mode, as an Escape
        // passed on from their frame is one nothing in them used
        const fromOptions = fromWindow !== null && fromWindow === optionspanel.frameWindow();
        if (splitPanel.isPanelCollapsed(splitPanel.getDataSection()) && (interactionManager.getMode() === 'default' || fromOptions))
            optionspanel.hideOptions();
    }, _('Hide analysis options'));
    shortcuts.register('Alt+KeyS', () => { // navigate to spreadsheet
        optionspanel.hideOptions();
        ribbonModel.set('selectedTab', 'data');
        interactionManager.setMode('default');
    }, _('Focus on spreadsheet'));
    shortcuts.register('Alt+KeyD', () => { // navigate to variables view
        optionspanel.hideOptions();
        ribbonModel.set('selectedTab', 'variables');
        interactionManager.setMode('default');
    }, _('Focus on variable list'));
    shortcuts.register('Alt+KeyF', () => { // navigate to file menu
        interactionManager.setMode('keyboard');
        optionspanel.hideOptions();
        ribbon.openFileMenu(false);
    }, _('Open the main menu'));
    shortcuts.register('F3', () => { // toggle variable setup
        viewController._toggleVariableEditor();
    }, _('Toggle variable setup'));
    shortcuts.register('Alt+KeyE', () => { // navigate to variable setup
        interactionManager.setMode('keyboard');
        optionspanel.hideOptions();
        viewController.showVariableEditor();
        editor.setFocus();
    }, _('Focus on the variable setup'));
    shortcuts.register('Alt+KeyM', () => { // navigate to Application menu
        interactionManager.setMode('keyboard');
        auxShell?.showView('settings');
    }, _('Open the settings'));
    shortcuts.register('Alt+KeyL', () => { // navigate to Modules library
        interactionManager.setMode('keyboard');
        auxShell?.showView('modules');
    }, _('Open the jamovi module library'));
    shortcuts.register('Alt+ArrowLeft', () => { // navigate to Options panel
        let iframe = document.querySelector(`.results-loop-highlighted-item > iframe`);
        if (iframe) {
            let id = parseInt(iframe.getAttribute('data-id'));
            let analysis = instance.analyses().get(id);
            if (analysis) {
                interactionManager.setMode('keyboard');
                resultsView.hideWelcome();
                instance.set('selectedAnalysis', analysis);
                if (analysis.hasUserOptions())
                    optionspanel.setFocus();
                else
                    resultsView.selectedView.setFocus();
            }
        }
    }, _('Returns to the previously selected analysis and opens the options panel, with focus set in the options panel.'));
    shortcuts.register('Alt+ArrowRight', () => { // navigate to results panel
        resultsView.hideWelcome();
        interactionManager.setMode('keyboard');
        resultsView.selectedView.setFocus();
    }, _('Returns to the previously selected analysis and shifts focus to the results output.'));
    shortcuts.register('Alt+ArrowDown', () => { // navigate to analysis content
        let iframe = document.querySelector<HTMLIFrameElement>(`.results-loop-highlighted-item > iframe`);
        if (iframe) {
            resultsView.hideWelcome();
            interactionManager.setMode('keyboard');
            iframe.focus();
            setTimeout(() => { // needed for firefox cross iframe focus
                iframe.contentWindow.focus();
            }, 100);
        }
    }, _('Returns to the previously selected analysis and shifts focus into the results output.'));
    shortcuts.register('Alt+ArrowUp', () => { // navigate to results panel
            resultsView.hideWelcome();
            interactionManager.setMode('keyboard');
            resultsView.selectedView.setFocus();
    }, _('Returns to the previously selected analysis and shifts focus to the results output.'));


    if (host.isElectron)
        shortcuts.register('Ctrl+F4', () => host.closeWindow(), _('Close jamovi window'));

    interactionManager.on('focus', (event) => {
        setTimeout(() => {
            if (document.activeElement === null || document.activeElement === document.body || document.activeElement === document.documentElement) { // has no focus
                if (interactionManager.isAccessibilityActive())
                    ribbonModel.getSelectedTab().el.focus();
                else 
                    interactionManager.setMode('default');
            }
        }, 0);
    });

    interactionManager.on('modeChanged', () => {
        if (interactionManager.isAccessibilityActive()) {
            keyboardJS.pause('accessibility');
            if (interactionManager.getMode() === 'keyTips') {
                if (backstageModel.get('activated')) {
                    keyTips.update({ keyTipPath: 'F' });
                    setTimeout(() => {
                        backstage.loop.activate({ withMouse: true });
                    }, 100);
                }
                else
                    ribbonModel.getSelectedTab().el.focus();
            }
        }
        else if (interactionManager.getMode() === 'default') {

            if (backstageModel.get('activated')) {
                setTimeout(() => {
                    backstage.loop.activate();
                }, 100);

            }
            else {
                keyboardJS.resume('accessibility');
                let element = document.querySelector<HTMLElement>('temp-focus-cell');
                if (element)
                    element.focus();
            }
        }
        else if (interactionManager.getMode() === 'keyboard' || interactionManager.getMode() === 'hover')
            keyboardJS.pause('accessibility');

    });


    if (host.isElectron && navigator.platform === 'Win32') {

        document.querySelector('#close-button').addEventListener('click', event => host.closeWindow());
        document.querySelector('#min-button').addEventListener('click', event => host.minimizeWindow());
        document.querySelector('#max-button').addEventListener('click', event => host.maximizeWindow());
    }

    document.oncontextmenu = function() { return false; };

    // note: in linux, as of electron 1.7.9, the drop event is never fired,
    // so we handle the navigate event in the electron app
    document.ondragover = (event) => {
        event.dataTransfer.dropEffect = 'copy';
        event.preventDefault();
    };
    document.ondrop = (event: DragEvent) => {
        for (let file of event.dataTransfer.files) {
            // in Electron, host.getPathForFile() resolves the real path;
            // in a browser there's no path, so we upload the file instead
            const path = host.getPathForFile(file);
            if (path)
                backstageModel.requestOpen({ path, title: file.name });
            else
                backstageModel.requestOpen({ file });
        }
        event.preventDefault();
    };

    let ribbon = new Ribbon(ribbonModel);
    document.querySelector<HTMLElement>('.silky-ribbon').append(ribbon);
    //const backstageElement = document.querySelector('#backstage');
    let backstage = new Backstage(backstageModel);
    backstage.setAttribute('id', 'backstage');
    backstage.setAttribute('role', "menu");
    backstage.setAttribute('aria-label', "File");
    backstage.setAttribute('aria-orientation', "vertical");
    document.body.prepend(backstage);

    ribbon.model.on('analysisSelected', async function(analysis) {
        const translate = await instance.modules().getTranslator(analysis.ns);
        const defn = {
            name: analysis.name,
            ns: analysis.ns,
            title: translate(analysis.title),
            index: analysis.index,
            onlyOne: analysis.onlyOne,
        };
        instance.createAnalysis(defn);
    });

    let mainTableMode = 'spreadsheet';

    let setMainTableMode = function(mode) {
        document.body.setAttribute('data-table-mode', mode);
        mainTableMode = mode;
        viewController.focusView(mode);
    };

    ribbon.addEventListener('tabSelected', function(event: CustomEvent<{tabName: keyof TabTypes, withMouse: boolean}>) {
        let {tabName, withMouse} = event.detail
        if (tabName === 'file')
            backstage.activate({ withMouse });
        else if (tabName === 'data') {
            setMainTableMode('spreadsheet');
            if (splitPanel.mode === 'results')
                splitPanel.setMode('data', true);
            optionspanel.hideOptions();
        }
        else if (tabName === 'variables') {
            setMainTableMode('variables');
            if (splitPanel.mode === 'results')
                splitPanel.setMode('data', true);
            optionspanel.hideOptions();
        }
        else if (tabName === 'analyses') {
            dataSetModel.set('editingVar', null);
            if (splitPanel.mode === 'data')
                splitPanel.setMode('results', true);
        }
        else if (tabName === 'plots') {
            dataSetModel.set('editingVar', null);
            if (splitPanel.mode === 'data')
                splitPanel.setMode('results', true);
        }
        else if (tabName === 'annotation') {
            resultsView.hideWelcome();
            if (splitPanel.mode === 'data')
                splitPanel.setMode('results', true);
        }
        if (instance.get('editState') && tabName !== 'annotation')
            _annotationReturnTab = null;

        instance.set('editState', tabName === 'annotation');
    });

    let splitPanel = document.querySelector('#main-view') as SplitPanel;

    splitPanel.addEventListener('mode-changed', () => {
        document.body.setAttribute('data-splitpanel-mode', splitPanel.mode);
        switch (splitPanel.mode) {
            case 'results':
                //TODO: Needs to accomodate plots
                let tab = ribbonModel.get('selectedTab');
                if (tab !== 'annotation')
                    ribbonModel.set('selectedTab', 'analyses');
                break;
            case 'data':
                if (mainTableMode === 'spreadsheet')
                    ribbonModel.set('selectedTab', 'data');
                else
                    ribbonModel.set('selectedTab', 'variables');
                break;
        }
    });

    // the aux toolbar's split screen button: shows both the data and the
    // results, or hides the side whose tab isn't selected
    const toggleScreenState = () => {
        if (forcedFullScreen)
            return;

        // choosing the layout replaces one waiting for the options to close
        deferredSplitMode = null;

        let tab = ribbonModel.get('selectedTab');
        if (splitPanel.mode === 'mixed') {
            switch (tab) {
                case 'variables':
                case 'data':
                    splitPanel.setMode('data');
                    break;
                case 'plots':
                case 'analyses':
                case 'annotation':
                    splitPanel.setMode('results');
                    break;

            }
        }
        else
            splitPanel.setMode('mixed');
    };

    splitPanel.addPanel('main-table', { adjustable: true, fixed: false, anchor: 'left', role: 'data', placement: 'left' });
    splitPanel.addPanel('main-options', { adjustable: false, fixed: true, anchor: 'right', visible: false, role: 'options', placement: 'center' });
    
    let resultsPanel = splitPanel.addPanel('results', { adjustable: true, fixed: true, anchor: 'right', role: 'results', placement: 'right' });
    let resultsView = new ResultsView();
    resultsView.setAttribute('role', 'region');
    resultsView.setAttribute('aria-label', 'Analyses Results');
    resultsView.setAttribute('aria-live', 'polite');
    resultsPanel.append(resultsView);

    let $mainTable = document.querySelector('#main-table');
    $mainTable.setAttribute('role', 'region');
    $mainTable.setAttribute('aria-label', 'Spreadsheet');

    instance.on('change:selectedAnalysis', function(event) {
        if ('selectedAnalysis' in event.changed) {
            let analysis = event.changed.selectedAnalysis;
            if (analysis !== null && typeof(analysis) !== 'string') {
                dataSetModel.set('editingVar', null);
                if (analysis.hasUserOptions()) {
                    //TODO: Needs to accomodate plots
                    _annotationReturnTab = 'analyses';
                    splitPanel.setVisibility('main-options', true);
                    optionspanel.setAnalysis(analysis);
                    if (ribbonModel.get('selectedTab') === 'data' || ribbonModel.get('selectedTab') === 'variables')
                        ribbonModel.set('selectedTab', 'analyses');

                    optionspanel.setFocus();
                }
                else
                    optionspanel.hideOptions(false);
            }
            else
                optionspanel.hideOptions();
        }
    });

    instance.on('change:arbitraryCodePresent', (event) => {
        if ( ! instance.attributes.arbitraryCodePresent)
            return;
        let notif = ribbon.notify({
            text:  _(`One or more analyses in this data set have been disabled
                    because they allow the execution of arbitrary code. You
                    should only enable them if you trust this data set's
                    source.`),
            options: [
                { name: 'more-info', text: _('More info ...'), dismiss: false },
                { name: 'dismiss',   text: _("Don't enable") },
                { name: 'enable-code', text: _('Enable') } ]
        });

        notif.on('click', (event) => {
            if (event.name === 'enable-code')
                instance.trustArbitraryCode();
            else if (event.name === 'more-info')
                host.openUrl('https://www.jamovi.org/about-arbitrary-code.html');
        });
    });

    // browsers block window.open() when it isn't in response to a user
    // gesture (i.e. an analysis 'action' opening a data set in a new tab,
    // or safari generally), so we fall back to a header with a button
    let headerAlert = document.createElement('jmv-headeralert') as HeaderAlert;
    document.body.prepend(headerAlert);
    host.on('window-open-failed', (event: WindowOpenFailEvent) => {
        headerAlert.notify(event);
    });

    instance.on('moduleInstalled', (event) => {
        optionspanel.reloadAnalyses(event.name);
    });


    instance.on('moduleUninstalled', (event) => {
        optionspanel.reloadAnalyses(event.name);
    });

    instance.on('resultsAction', (event: CustomEvent) => {
        const data = event.detail;
        const failed = (message: string) => {
            const notif = {
                title: data.action === 'export' ? _('Unable to export') : _('Unable to open'),
                message,
                type: 'error',
                duration: 3000,
            };
            notifications.notify(new Notify(notif));
        };

        if (data.result.status === 'error') {
            failed(data.result.message);
        }
        else if (data.action === 'open') {
            const options = Object.assign({}, data.result, { temp: true });
            backstageModel.requestOpen(options);
        }
        else if (data.action === 'openExternal') {
            // the file is in the session temp, served (once) by the
            // instance's temp/ route, c.f. dl/ for browser saves
            const name = data.result.path.split('/').pop();
            const filename = data.result.filename || name;
            const url = `temp/${ encodeURIComponent(name) }?filename=${ encodeURIComponent(filename) }`;
            host.openFile(url, filename).catch((e) => failed(e.message || String(e)));
        }
        else if (data.action === 'export') {
            // as above, except in electron the user picks where it goes.
            // in a browser it's a download, and the browser reports that
            const name = data.result.path.split('/').pop();
            const filename = data.result.filename || name;
            const url = `temp/${ encodeURIComponent(name) }?filename=${ encodeURIComponent(filename) }`;
            host.exportFile(url, filename).then((result) => {
                if (result.path) {
                    // as for a data set or results export
                    const saved = result.path.split(/[\\/]/).pop() || result.path;
                    notifications.notify(new Notify({
                        title: _('Exported'),
                        message: _(`Exported to '{filename}'`, { filename: saved }),
                        type: 'info',
                        duration: 3000,
                    }));
                }
            }).catch((e) => failed(e.message || String(e)));
        }
    });

    let currentSplitMode = null;
    let forcedFullScreen = false;
    // the layout to restore once the options close, and the one it replaces
    let deferredSplitMode = null;
    let deferredFromMode = null;
    window.onresize = function(event) {
        splitPanel.onWindowResize();

        if (window.innerWidth < 850 && currentSplitMode === null) {
            forcedFullScreen = true;
            // a mode still waiting to be restored is the one to come back to
            currentSplitMode = deferredSplitMode ?? splitPanel.mode;
            deferredSplitMode = null;
            if (splitPanel.mode === 'mixed') {
                let tab = ribbonModel.get('selectedTab');
                switch (tab) {
                    case 'variables':
                    case 'data':
                        splitPanel.setMode('data');
                        break;
                    case 'plots':
                    case 'analyses':
                    case 'annotation':
                        splitPanel.setMode('results');
                        break;
                }
            }
        }
        else if (window.innerWidth > 880) {
             if (currentSplitMode !== null && splitPanel.mode !== currentSplitMode) {
                // with the options open, the side it'd bring back is behind
                // them, and it would take the width the results are growing
                // into: so it waits until they close
                if (splitPanel._optionsVisible) {
                    deferredSplitMode = currentSplitMode;
                    deferredFromMode = splitPanel.mode;
                }
                else
                    splitPanel.setMode(currentSplitMode);
            }

            currentSplitMode = null;
            forcedFullScreen = false;
        }
    };

    // the options are closing: the layout waiting for them comes back, unless
    // the layout's been changed in the meantime. from results mode, it comes
    // back as they close (this runs before their transition), the data taking
    // the space they leave, so the results don't change width
    splitPanel.addEventListener('options-visibility-changed', () => {
        if (deferredSplitMode === null || splitPanel._optionsVisible)
            return;
        const mode = deferredSplitMode;
        deferredSplitMode = null;
        if (splitPanel.mode !== deferredFromMode || splitPanel.mode === mode)
            return;
        if (mode === 'mixed' && deferredFromMode === 'results')
            splitPanel.restoreMixedAsOptionsClose();
        else
            splitPanel.setMode(mode);
    });

    let $fileName = document.querySelector('.header-file-name');
    instance.on('change:title', function(event) {
        if ('title' in event.changed) {
            let title = event.changed.title;
            $fileName.textContent = title;
            document.title = title;
        }
    });

    //let section = splitPanel.getSection('main-options');

    splitPanel.render();

    let selection = new Selection(dataSetModel);
    let viewController = new ViewController(dataSetModel, selection, instance.settings());

    auxShell = new AuxShell(splitPanel, createAuxViews(instance, selection), { reorderable: false });
    auxShell.mount();
    auxShell.initialise();

    // the module library is the aux panel's modules view
    const modulesView = auxShell.views.find(view => view.id === 'modules');
    const library: IModuleLibrary = {
        show: (filter, searchTerm = '') => {
            if (modulesView instanceof ModulesAuxView)
                modulesView.showFiltered(filter, searchTerm);
            auxShell?.showView('modules');
        },
    };

    // Alt, M opens the settings, as it did the application menu they replaced
    const settingsButton = auxShell.toolbar.buttons.get('settings');
    if (settingsButton !== undefined) {
        keyTips.register(settingsButton, {
            key: 'M',
            position: { x: '50%', y: '0%' },
            action: () => auxShell?.showView('settings'),
        });
    }

    // the split screen button sits above the settings, its icon following
    // the split panel's mode and the selected tab
    const splitButton = new SplitButton(toggleScreenState);
    auxShell.toolbar.addAction(splitButton.element);
    const updateSplitButton = () => splitButton.update(splitPanel.mode, ribbonModel.get('selectedTab') ?? '');
    updateSplitButton();
    splitPanel.addEventListener('mode-changed', updateSplitButton);
    ribbonModel.on('change:selectedTab', updateSplitButton);
    keyTips.register(splitButton.element, {
        key: 'S',
        position: { x: '50%', y: '0%' },
        action: toggleScreenState,
        label: _('Toggle screen state'),
    });

    // the analyses panel's + goes to the library's modules to install
    const analysesView = auxShell.views.find(view => view.id === 'analyses');
    if (analysesView instanceof AnalysesAuxView)
        analysesView.onAddModules = () => library.show('not-installed');

    let mainTable = new TableView(dataSetModel, viewController, instance.settings());
    mainTable.id = 'spreadsheet';
    $mainTable.append(mainTable);

    viewController.focusView('spreadsheet');

    let variablesTable = new VariablesView(viewController, dataSetModel);
    variablesTable.id = 'variablelist';
    $mainTable.append(variablesTable);

    shortcuts.register('Ctrl+Shift+KeyF', () => { // navigate to the search of the view showing
        optionspanel.hideOptions();
        if (mainTableMode === 'variables')
            variablesTable.focusSearch();
        else
            mainTable.focusSearch();
    }, _('Search the data or the variables'));

    backstageModel.on('change:activated', function(event) {
        if ('activated' in event.changed) {
            mainTable.setActive( ! event.changed.activated);
            if (! event.changed.activated) {
                if (interactionManager.isAccessibilityActive())
                    ribbonModel.getSelectedTab().el.focus();
            }
        }
    });

    splitPanel.addEventListener('form-changed', () => {
        mainTable.dispatchEvent(new CustomEvent('resized'));
    });

 

    resultsView.intialise(host.resultsViewUrl, instance);

    resultsView.addEventListener('hideOptions', () => {
        optionspanel.hideOptions();
    });

    let _annotationReturnTab = null;
    resultsView.addEventListener('annotationFocus', (event) => {
        if (_annotationReturnTab === undefined)
            _annotationReturnTab = null;

        if (_annotationReturnTab === null) {
            let tab = ribbonModel.get('selectedTab');
            if (tab !== 'annotation')
                _annotationReturnTab = tab;
        }
        ribbonModel.set('selectedTab', 'annotation');
    });

    resultsView.addEventListener('annotationLostFocus', (event) => {
        setTimeout(() => {
            if (_annotationReturnTab !== null) {
                ribbonModel.set('selectedTab', _annotationReturnTab);
                _annotationReturnTab = null;
            }
        }, 10);
    });

    resultsView.addEventListener('analysisLostFocus', (event) => {
        window.focus();
    });

    resultsView.addEventListener('activeFormatChanged', (event: CustomEvent) => {
        let data = event.detail;
        let annotationsTab = ribbonModel.getTab('annotation');
        annotationsTab.clearValues();

        let alignmentSet = false;

        let formats = data.formats;

        if (data.type === 'heading') {
            ActionHub.get('textBold').set('enabled', false);
            ActionHub.get('textUnderline').set('enabled', false);
            ActionHub.get('textItalic').set('enabled', false);
            ActionHub.get('textStrike').set('enabled', false);
            ActionHub.get('textSubScript').set('enabled', false);
            ActionHub.get('textSuperScript').set('enabled', false);
            ActionHub.get('textCodeBlock').set('enabled', false);
            ActionHub.get('textH2').set('enabled', false);
            ActionHub.get('textListOrdered').set('enabled', false);
            ActionHub.get('textListBullet').set('enabled', false);
            ActionHub.get('textAlignCenter').set('enabled', false);
            ActionHub.get('textAlignJustify').set('enabled', false);
            ActionHub.get('textAlignRight').set('enabled', false);
            ActionHub.get('textAlignLeft').set('enabled', false);
            ActionHub.get('textLink').set('enabled', false);
            ActionHub.get('textFormula').set('enabled', false);
            ActionHub.get('textIndentLeft').set('enabled', false);
            ActionHub.get('textIndentRight').set('enabled', false);
            ActionHub.get('textColor').set('enabled', false);
            ActionHub.get('textBackColor').set('enabled', false);

            return;
        }
        else {
            ActionHub.get('textBold').set('enabled', true);
            ActionHub.get('textUnderline').set('enabled', true);
            ActionHub.get('textItalic').set('enabled', true);
            ActionHub.get('textStrike').set('enabled', true);
            ActionHub.get('textSubScript').set('enabled', true);
            ActionHub.get('textSuperScript').set('enabled', true);
            ActionHub.get('textCodeBlock').set('enabled', true);
            ActionHub.get('textH2').set('enabled', true);
            ActionHub.get('textListOrdered').set('enabled', true);
            ActionHub.get('textListBullet').set('enabled', true);
            ActionHub.get('textAlignCenter').set('enabled', true);
            ActionHub.get('textAlignJustify').set('enabled', true);
            ActionHub.get('textAlignRight').set('enabled', true);
            ActionHub.get('textAlignLeft').set('enabled', true);
            ActionHub.get('textLink').set('enabled', true);
            ActionHub.get('textFormula').set('enabled', true);
            ActionHub.get('textIndentLeft').set('enabled', true);
            ActionHub.get('textIndentRight').set('enabled', true);
            ActionHub.get('textColor').set('enabled', true);
            ActionHub.get('textBackColor').set('enabled', true);
        }

        let button = null;
        for (let name in formats) {
            switch (name) {
                case 'bold':
                    button = annotationsTab.getItem('textBold');
                    button.setValue(formats[name]);
                    break;
                case 'underline':
                    button = annotationsTab.getItem('textUnderline');
                    button.setValue(formats[name]);
                    break;
                case 'italic':
                    button = annotationsTab.getItem('textItalic');
                    button.setValue(formats[name]);
                    break;
                case 'strike':
                    button = annotationsTab.getItem('textStrike');
                    button.setValue(formats[name]);
                    break;
                case 'script':
                    if (formats[name] === 'sub') {
                        button = annotationsTab.getItem('textSubScript');
                        button.setValue(true);
                    }
                    else if (formats[name] === 'super') {
                        button = annotationsTab.getItem('textSuperScript');
                        button.setValue(true);
                    }
                    break;
                case 'code-block':
                    button = annotationsTab.getItem('textCodeBlock');
                    button.setValue(formats[name]);
                    break;
                case 'header':
                    if (formats[name] === 2) {
                        button = annotationsTab.getItem('textH2');
                        button.setValue(true);
                    }
                    break;
                case 'list':
                    if (formats[name] === 'ordered') {
                        button = annotationsTab.getItem('textListOrdered');
                        button.setValue(true);
                    }
                    else if (formats[name] === 'bullet') {
                        button = annotationsTab.getItem('textListBullet');
                        button.setValue(true);
                    }
                    break;
                case 'align':
                    alignmentSet = true;
                    if (formats[name] === 'center') {
                        button = annotationsTab.getItem('textAlignCenter');
                        button.setValue(true);
                    }
                    else if (formats[name] === 'right') {
                        button = annotationsTab.getItem('textAlignRight');
                        button.setValue(true);
                    }
                    else if (formats[name] === 'justify') {
                        button = annotationsTab.getItem('textAlignJustify');
                        button.setValue(true);
                    }
                    break;
            }

        }

        if (alignmentSet === false) {
            button = annotationsTab.getItem('textAlignLeft');
            button.setValue(true);
        }
    });

    let optionspanel = new OptionsPanel(document.querySelector('#main-options'), instance, host.analysisUIUrl, library);
    optionspanel.setDataSetModel(dataSetModel);
    optionspanel.el.addEventListener('splitpanel-hide', () =>  window.focus() );

    let editor = document.querySelector('#variable-editor') as VariableEditor; //new VariableEditor({ el : '#variable-editor', model : dataSetModel, controller: viewController });
    editor.init(dataSetModel, viewController);

    let notifications = new Notifications(document.querySelector('#notifications'));
    instance.on( 'notification', note => notifications.notify(note));
    viewController.on('notification', note => notifications.notify(note));
    mainTable.addEventListener('notification', (event: CustomEvent) => notifications.notify(event.detail));
    ribbon.addEventListener('notification', (event: CustomEvent) => notifications.notify(event.detail));
    editor.addEventListener('notification', (event: CustomEvent) => notifications.notify(event.detail));
    backstageModel.on('notification', note => notifications.notify(note));

    dataSetModel.on('change:edited', event => {
        host.setEdited(dataSetModel.attributes.edited);
    });

    dataSetModel.on('change:editingVar', event => {
        if (dataSetModel.get('editingVar') === null) {
            setTimeout(() => {
                splitPanel.onTransitioning();
            }, 200);
        }
        else
            optionspanel.hideOptions();
    });

    host.on('close', async (event) => {

        if (dataSetModel.attributes.edited) {
            const response = await host.showMessageBox({
                type: 'question',
                buttons: [ _('Save'), _('Cancel'), _("Don't Save") ],
                defaultId: 0,
                cancelId: 1,
                message: _("Save changes to '{title}'?", {title: instance.attributes.title}),
            });
            if (response === 1) {  // Cancel
                return false;
            }
            else if (response === 0) {  // Save
                try {
                    await backstageModel.externalRequestSave();
                }
                catch (e) {
                    return false;
                }
            }
        }
    });

    auth.init();

    document.body.appendChild(infoBox);

    let progNotif = new Notify({
        title: _('Opening'),
        duration: 0
    });

    try {

        await coms.ready;

        let instanceId;
        const iidMatch = /\/([a-z0-9-]+)\/$/.exec(window.location.pathname);
        if (iidMatch)
            instanceId = iidMatch[1];

        const notify = (progress) => {
            if (progress.p !== undefined) {
                progNotif.set({
                    title: progress.title,
                    progress: [ progress.p, progress.n ],
                });
                notifications.notify(progNotif);
            }

            if (progress['message-src'])
                infoBox.setup(progress);
        };

        let options: IInstanceOpenOptions = { };
        let result: IInstanceOpenResult;
        let location: string | undefined;
        let params: { [name: string]: any } | undefined;

        const match = window.location.hash.match(/^#([^?]+)(.*)$/);
        if (match) {
            location = match[1];
            params = {}
            for (const [name, value] of new URLSearchParams(match[2]))
                params[name] = decodeURIComponent(value)

            if (location === 'embed') {
                const embedOptions = { channelId: parseInt(params.channelId) };
                options = Object.assign(options, await auth.embed(embedOptions));
            }
            else if (location === 'open') {
                options = params;
            }
        }

        while (true) {

            const embeddedAndReady = (location === 'embed' && options.authToken);

            if ( ! instanceId && hasLobby && ! embeddedAndReady) {
                const response = await lobby.show(location, params);
                if (response.action === 'open')
                    options = response.data;

                await auth.waitForSignIn();
                options.authToken = await auth.getAuthToken();
                // notify any background shared workers that the account has changed
                new BroadcastChannel('account-events').postMessage({ type: 'reset' });
            }

            try {
                const stream: InstanceOpenStream = instance.open(options);
                for await (let progress of stream)
                    notify(progress);
                result = await stream;

                if (result.status === 'OK')
                    break;

                if (result.status === 'reload' || result.status === 'redirect') {
                    // the server asks for the page to be loaded again
                    relocate(result);
                    await new Promise((resolve, reject) => { /* never */ });
                }

                if (result.status === 'full') {
                    location = 'full';
                    params = {};
                    continue;
                }
            }
            catch (e) {
                if (instanceId && hasLobby && e instanceof UserFacingError && e.status === 'terminated') {
                    instanceId = undefined;
                    continue;
                }
                if (hasLobby && location === 'open') {
                    throw new UserFacingError(_('This data set could not be opened'), { cause: e.cause, status: 'disconnected' });
                }
                else if (host.isElectron && options.path) {
                    // if opening fails, open a blank data set
                    result = await instance.open({ path: '' });
                    let notif;
                    if (e instanceof UserFacingError)
                        notif = { title: e.message, message: e.cause, type: 'error', duration: 3000 };
                    else
                        notif = { title: _('Unable to open'), message: e.message, type: 'error', duration: 3000 };
                    notifications.notify(new Notify(notif));
                    break;
                }
                else {
                    throw e;
                }
            }
        }

        infoBox.hide();

        if (result.status === 'OK' && result.instanceId) {
            instanceId = result.instanceId;
            appUrl = `${host.baseUrl}${instanceId}/`;
            history.replaceState({}, '', appUrl);
        }

        await instance.connect(instanceId);
        auth.beginSync();

        progNotif.dismiss();
    }
    catch (e) {

        progNotif.dismiss();

        if (e instanceof UserFacingError) {
            infoBox.setup({
                title: e.message,
                message: e.cause,
                status: e.status,
            });
        }
        else {
            console.log(e);

            infoBox.setup({
                title: _('Connection failed'),
                message: _('Unable to connect to the server'),
                status: 'disconnected',
            });
        }

        infoBox.style.display = null;
        await new Promise((resolve, reject) => { /* never */ });
    }

    // if it's just the results heading ...
    let welcomeShown = false;
    if (instance.analyses().count() === 1) {
        for (let analysis of instance.analyses()) {
            // ... and it's not edited
            if (analysis.getHeading() || analysis.options.getAnnotation('topText'))
                break;
            // ... then show the welcome screen
            resultsView.showWelcome();
        }
    }
    if ( ! welcomeShown)
        resultsView.hidePlaceHolder();

});

})();
