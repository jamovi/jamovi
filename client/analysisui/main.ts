/* jshint strict: true */

'use strict';

import $ from 'jquery'; // for backwards compatibility

import _Framesg from 'framesg';
let Framesg = _Framesg;
if ('default' in Framesg) // this import is handled differently between browserify and vite
    Framesg = Framesg.default;

import Options from './options';
import OptionsView, { IOptionsViewModel } from './optionsview';
import ui from './layoutdef';
import Format from './format';
import { FormatDef, NumberFormat } from './formatdef';
import DefaultControls from './defaultcontrols';
import LayoutUpdateCheck from './layoutupdatecheck';
import View, { utils } from './actions';
import LayoutActionManager, { CodeBinding } from './layoutactionmanager';
import AddonBox from './addonbox';
import AddonHost from './addonhost';
import { applyMagicEvents as ApplyMagicEvents, applyMagicEventsForCtrl as ApplyMagicEventsForCtrl } from './applymagicevents';
import interactionManager from '../common/interactionmanager';
import { h, rich }  from '../common/htmlelementcreator';

import I18ns, { I18n, I18nData } from "../common/i18n";
import HighContrast from '../common/highcontrast';
import { MissingAddon, addonPrefix } from '../common/addons';

declare global {
    function s_(key: string, formats?: { [key: string]: (string|number); } | (string|number)[] | string, options?: { prefix: string; postfix: string; }): string;
    interface Window {
        jamovi: UIApi;
        s_: (key: string, formats?: { [key: string]: (string|number); } | (string|number)[] | string, options?: { prefix: string; postfix: string; }) => string;
    }
}

window.s_ = I18ns.get('app')._;

// the api a module's ui code uses, as the module 'jamovi' (the compiler
// makes this from globalThis.jamovi, see jamovi-compiler/uiapi.js)
type UIApi = {
    ui: typeof ui,
    View: typeof View,
    DefaultControls: typeof DefaultControls,
    FormatDef: typeof FormatDef,
    Format: typeof Format,
    utils: typeof utils,
};

window.jamovi = { ui, View, DefaultControls, FormatDef, Format, utils };

// a module's ui, as the compiler builds it: an es module whose default
// export is the analysis' view and options
type UIDef = {
    view: any,
    options: any[],
    createView?: new () => View,
    bindings?: CodeBinding[],
};

async function importUI(uijs: string): Promise<UIDef> {
    const url = URL.createObjectURL(new Blob([ uijs ], { type: 'text/javascript' }));
    try {
        const module = await import(/* @vite-ignore */ url);
        return module.default;
    }
    finally {
        URL.revokeObjectURL(url);
    }
}

function ready(fn: () => void) {
    if (document.readyState !== 'loading')
        fn();
    else
        document.addEventListener('DOMContentLoaded', fn);
}

const frameCommsApi = {
    setOptionsDefinition: loadAnalysis,

    // the addons whose modules aren't installed have changed (one was
    // discarded)
    setMissingAddons: (missingAddons: MissingAddon[]) => {
        if (analysis !== null && ! analysis.inError)
            addMissingAddons(analysis, missingAddons ?? [ ]);
    },

    dataChanged: data => {
        if (analysis !== null && analysis.inError === false) {
            if (data.dataType === 'columns') {
                requestData('columns', null, true).then(columnInfo => {
                    dataResources = { columns: columnInfo.columns };
                    analysis.dataChanged(data);
                });
            }
            else
                analysis.dataChanged(data);
        }
    },

    initialiseOptions: setOptionsValues,

    setTitle: setTitle,

    updateOptions: updateOptions,

    updateSettings: settings => {
        if (analysis !== null && analysis.inError === false) {
            for (let settingName in settings) {
                let value = settings[settingName];
                if (settingName === 'decSymbol') {
                    FormatDef.number.setDecSymbol(value);
                }
            }
        }
    }
};

let parentFrame = new Framesg(window.parent, window.name, frameCommsApi);

let requestData = function(requestType: 'columns' | 'column', requestData, getRemote?: boolean) {
    let data = { requestType: requestType, requestData: requestData };
    if (getRemote)
        return parentFrame.send("requestData", data);
    else if (requestType === "columns") {
        return new Promise((resolve, reject) => {
            resolve(dataResources);
        });
    }
    else if (requestType === "column") {
        if (requestLocalColumnData(data) === false)
            return parentFrame.send("requestData", data);
        else
            return new Promise((resolve, reject) => { resolve(data); });
    }
    else
        return parentFrame.send("requestData", data);
};

let requestAction = function(requestType: 'createColumn' | 'selectFiles', requestData) {
    let data = { requestType: requestType, requestData: requestData };
    return parentFrame.send("requestAction", data);
};

let requestLocalColumnData = function(data) {
    var columns = dataResources.columns.concat(analysis.viewTemplate.customVariables);
    let found = false;
    let foundAll = true;
    for (let i = 0; i < columns.length; i++) {
        if ((data.requestData.columnId !== undefined && columns[i].id === data.requestData.columnId) ||
            (data.requestData.columnName !== undefined && columns[i].name === data.requestData.columnName)) {
            found = true;
            for (let p = 0; p < data.requestData.properties.length; p++) {
                let propertyName = data.requestData.properties[p];
                let value = columns[i][propertyName];
                if (value !== undefined)
                    data[propertyName] = columns[i][propertyName];
                else
                    foundAll = false;
            }
            break;
        }
    }

    data.columnFound = found;

    return found && foundAll;
};

let dataResources = { columns: [] };

document.oncontextmenu = function () { return false; };


// an addon to the analysis, whose options are shown in a collapse box of
// their own at the end of the analysis' options
export type AddonDef = {
    ns: string,
    name: string,
    title: string,
    moduleTitle: string,
    uijs: string,
    i18n: I18nData,
};


// an addon's events see each of its parent's options, read only, as
// ui.parent_<option>, and can handle parent_<option>_changed
const PARENT_PREFIX = 'parent_';

// a source of null is a parent option which doesn't exist (the parent may
// have changed under the addon). its value is undefined, and it never changes
class ParentOptionResource {
    _source: any;
    events?: any[];

    constructor(source: any) {
        this._source = source;
    }

    value(key?: any) {
        if (this._source === null)
            return undefined;
        return this._source.value(key);
    }

    getTrigger(property: string) {
        if (this._source === null)
            return `${ property }_changed`;
        return this._source.getTrigger(property);
    }

    on(eventName: string, listener: (...args: any[]) => void) {
        if (this._source !== null)
            this._source.on(eventName, listener);
        return this;
    }

    off(eventName: string, listener: (...args: any[]) => void) {
        if (this._source !== null)
            this._source.off(eventName, listener);
        return this;
    }
}

// the parent options an addon's handlers are named for, parent_<option>_<event>
const PARENT_HANDLER = new RegExp(`^${ PARENT_PREFIX }(.+)_(changed|changing)$`);

// each addon's options are shown in a collapse box, titled with the addon's
// title, at the end of its parent's options, holding a host that the addon's
// view is rendered into
const addonBox = (addon: Analysis) => ({
    type: AddonBox,
    typeName: 'AddonBox',
    label: addon.addonDef!.title,
    addon: addon.addonDef!.ns,
    addonTitle: addon.addonDef!.moduleTitle,
    collapsed: true,
    stretchFactor: 1,
    controls: [{
        type: AddonHost,
        typeName: 'AddonHost',
        stretchFactor: 1,
        onCreated: (host: AddonHost) => { addon.host = host; },
    }],
});

// an addon may only use the variables its parent uses, so its variable
// suppliers must be populated (from its parent's options) by its events
const checkAddonLayout = function(ctrl: any, errors: string[]) {
    if (ctrl.typeName === 'VariableSupplier' && ctrl.populate !== 'manual')
        errors.push(`The 'VariableSupplier' control of an addon requires the property > populate: 'manual'. Option: ${ ctrl.name === undefined ? ctrl.typeName : ctrl.name }`);
    if (Array.isArray(ctrl.controls)) {
        for (let child of ctrl.controls)
            checkAddonLayout(child, errors);
    }
};

class Analysis {
    View: OptionsView;
    model: IOptionsViewModel;
    i18nData: I18nData;
    id: number;
    viewTemplate: View;
    inError: boolean;
    errors: string[];
    moduleI18n: I18n;
    // addons/<ns>/<name>/ for an addon, '' otherwise
    prefix = '';
    addonDef?: AddonDef;
    // for an addon, its place in its parent's options, see addonBox(). an
    // addon with no controls (only results) has none
    host?: AddonHost;
    hasControls = false;
    addons: Analysis[] = [];
    // whether the analysis is given the levels treated as missing, which its
    // first option says. its addons are given the same data
    requiresMissings = false;
    // for an addon, what its event handlers (or its rendering) threw first,
    // see handlerFailed()
    failure: unknown = null;
    // for an addon, its entry in the 'addons' list, see addAddonsTag()
    $addonsItem?: HTMLElement;

    // an addon is passed its addon, an analysis its addons (already
    // constructed, as each needs a place in its layout)
    constructor(optionsViewInfo: UIDef, i18nDef: I18nData, jamoviVersion, id: number, addon?: AddonDef, addons: Analysis[] = [ ]) {

        this.id = id;

        this.i18nData = i18nDef;
        if (addon) {
            this.addonDef = addon;
            this.prefix = addonPrefix(addon.ns, addon.name);
            this.moduleI18n = I18ns.get(`module: ${id} ${this.prefix}`);
            if (i18nDef)
                this.moduleI18n.initialise(i18nDef?.code || 'en', i18nDef);
        }
        else {
            this.moduleI18n = I18ns.get(`module: ${id}`);
        }

        this.translate = this.translate.bind(this);
        window._ = this.translate.bind(this);
        window.n_ = this.translateN.bind(this);

        let options = optionsViewInfo.options;
        let layoutDef = optionsViewInfo.view.layout;

        this.hasControls = (layoutDef.controls ?? [ ]).length > 0;

        this.requiresMissings = options[0]?.type === 'Data' && options[0].requiresMissings === true;

        this.addons = addons;
        for (let addon of addons) {
            addon.requiresMissings = this.requiresMissings;
            if (addon.hasControls)
                layoutDef.controls.push(addonBox(addon));
        }

        if (optionsViewInfo.createView)
            this.viewTemplate = new optionsViewInfo.createView();
        else {
            // backwards compatible for v2.0 and v3.0
            this.viewTemplate = new View();
            optionsViewInfo.view.call(this.viewTemplate);
        }

        LayoutUpdateCheck(layoutDef);

        if (this.viewTemplate.handlers)
            ApplyMagicEvents(layoutDef, this.viewTemplate);

        if (addon)
            checkAddonLayout(layoutDef, this.viewTemplate.errors);

        this.getTitle = layoutDef.getTitle.bind(layoutDef);

        if (this.viewTemplate.errors.length > 0) {
            this.errors = this.viewTemplate.errors;
            this.inError = true;
            console.log(this.viewTemplate.errors);
        }
        else {
            this.inError = false;
            this.viewTemplate.setRequestedDataSource(this);

            this.viewTemplate.on("customVariablesChanged", (event) => {
                setTimeout(() => {
                    this.dataChanged(event);
                }, 0);
            });

            let actionManager = new LayoutActionManager(this.viewTemplate, optionsViewInfo.bindings);
            let optionsManager = new Options(options, this.translate);
            actionManager.onExecutingStateChanged = function(state) {
                if (state)
                    optionsManager.beginEdit();
                else
                    optionsManager.endEdit();
            };
            actionManager.onActionError = (error) => this.handlerFailed(error);

            this.model = { options: optionsManager, ui: layoutDef, actionManager: actionManager, currentStage: 0 };

            this.View = new OptionsView(this.model);
            this.View.$el = $(this.View.el);  // to maintain backwards compatibility with older modules.

            this.View.setRequestedDataSource(this);
            this.View.setI18nSource(this);
        }
    }

    requestData(requestId, data) {
        return requestData(requestId, data);
    }

    requestAction(requestType, data) {
        return requestAction(requestType, data);
    }

    dataChanged(data) {
        this.View.dataChanged(data);
        if (this.viewTemplate.onDataChanged)
            this.viewTemplate.onDataChanged(data);
        // an addon which fails here doesn't stop its parent, or the others
        for (let addon of this.addons) {
            try {
                addon.dataChanged(data);
            }
            catch (e) {
                addon.handlerFailed(e);
            }
        }
    }

    renderIn(parent: Analysis) {
        // renders this addon into its place in its parent's options. the
        // parent must be rendered, so its options all have resources (see
        // attachParent()), and this addon's host exists. an addon with no
        // controls has no place, but is still rendered (so it's loaded). an
        // addon which fails to render doesn't take its parent with it
        try {
            this.attachParent(parent);
            this.View.el.classList.add('addon-options-content');
            if (this.host)
                this.host.el!.append(this.View.el);
            this.View.render();
        }
        catch (e) {
            this.handlerFailed(e);
        }
        if (this.failure !== null)
            this.showFailure();
    }

    handlerFailed(error: unknown) {
        // an addon which fails says so, at the top of its box (and in its
        // box's header, so it's seen with the box closed). its options are
        // left as they are, and may still be used. an analysis' own handler
        // failing is only logged, as before
        console.error(error);
        if ( ! this.addonDef || this.failure !== null)
            return;
        this.failure = error ?? 'unknown error';
        this.showFailure();
    }

    failureDetail(): string {
        const error = this.failure;
        return error instanceof Error ? error.message : String(error);
    }

    showFailure() {
        // in the 'addons' list under the title (see addAddonsTag()), and in
        // this addon's box. (before rendering, there's neither; renderIn()
        // and addAddonsTag() show it)
        markAddonFailed(this);

        const $host = this.host?.el;
        const $box = $host?.closest<HTMLElement>('.jmv-addon-collapse-view');
        if ( ! $host || ! $box || $box.classList.contains('jmv-addon-failed'))
            return;

        const module = this.addonDef!.moduleTitle || this.addonDef!.ns;
        const detail = this.failureDetail();
        const title = s_('This addon has stopped working');

        $box.classList.add('jmv-addon-failed');
        const $header = $box.querySelector<HTMLElement>('.silky-options-collapse-button');
        if ($header) {
            $header.title = `${ $header.title }\n${ title }`;
            $header.querySelector('.jmv-addon-module')?.before(
                h('span', { class: 'jmv-addon-failed-icon', role: 'img', 'aria-label': title }));
        }

        // inside the host, above the addon's options (beside the host, it's
        // laid out as a column of the box's grid)
        $host.prepend(h('div', { class: 'jmv-addon-failed-notice', role: 'alert' },
            h('div', { class: 'jmv-addon-failed-title' }, title),
            h('div', { class: 'jmv-addon-failed-msg' },
                s_('Its options may not respond as they should. An update to the {module} module may fix this.', { module })),
            h('div', { class: 'jmv-addon-failed-detail' }, detail)));
    }

    attachParent(parent: Analysis) {
        // makes the parent's options available to this addon's events, see
        // ParentOptionResource. this addon mustn't be rendered yet, so these
        // resources are connected to its events
        // a parent option an addon's handler is named for, but which the
        // parent doesn't have, gets a resource too, with no value, so the
        // addon's events can test for it rather than fail
        const actionManager = this.model.actionManager;
        const parentManager = parent.model.actionManager;
        const names = new Set<string>(parent.model.options._list.map((option) => option.name));
        for (let handler in this.viewTemplate.handlers ?? { }) {
            const match = PARENT_HANDLER.exec(handler);
            if (match)
                names.add(match[1]);
        }
        for (let optionName of names) {
            let source = null;
            if (parentManager.exists(optionName))
                source = parentManager.getObject(optionName);
            else if (parent.model.options.getOption(optionName))
                continue;  // an option of the parent's with no control
            const name = PARENT_PREFIX + optionName;
            const ctrlDef: any = { name: name, typeName: '_hiddenOption' };
            ApplyMagicEventsForCtrl(ctrlDef, this.viewTemplate);
            const resource = new ParentOptionResource(source);
            resource.events = ctrlDef.events;
            actionManager.addResource(name, resource as any);
        }
    }

    withAddons(): Analysis[] {
        return [ this, ...this.addons ];
    }

    isLoaded() {
        for (let analysis of this.withAddons()) {
            if (analysis.View.isLoaded() === false)
                return false;
        }
        return true;
    }

    // the analysis or addon an option belongs to, and its name there
    optionTarget(name: string): [ Analysis, string ] | null {
        if (name.startsWith('addons/')) {
            for (let addon of this.addons) {
                if (name.startsWith(addon.prefix))
                    return [ addon, name.substring(addon.prefix.length) ];
            }
            return null;
        }
        return [ this, name ];
    }

    runInEditScope(fn: () => void) {
        for (let analysis of this.withAddons())
            analysis.model.options.beginEdit();
        try {
            fn();
        }
        finally {
            for (let analysis of this.withAddons())
                analysis.model.options.endEdit();
        }
    }

    getTitle?(): string;

    translate(key: string, formats?: string | (string | number)[] | { [key: string]: string | number }, options?: { prefix: string, postfix: string }): string {
        if (key === null || key === undefined || key.trim() === '')
            return key;

        return this.moduleI18n._(key, formats, options);
    }

    translateN(key: string, plural: string, count: number, formats?: { [key: string]: (string|number), n?: (string|number) }): string {
        if (key === null || key === undefined || key.trim() === '')
            return key;

        return this.moduleI18n._n(key, plural, count, formats);
    }
};

let analysis: Analysis = null;

const highContrast = new HighContrast(document.body, document.body, () => {
    return document.body.querySelectorAll('.silky-variable-type-img, .jmv-toolbar-button-icon, .search > .image');
}, null, false);

ready(() => {

    if (navigator.platform === 'Win32')
        document.body.classList.add('windows');
    else if (navigator.platform === 'MacIntel')
        document.body.classList.add('mac');
    else if (navigator.platform.startsWith('Linux'))
        document.body.classList.add('linux');
    else
        document.body.classList.add('other');

    if (navigator.userAgent.toLowerCase().indexOf(' electron/') > -1)
        document.body.classList.add('electron');

    document.addEventListener('mousedown', mouseDown);
    document.addEventListener('mouseup', mouseUp);
    document.addEventListener('mousemove', mouseMove);

    parentFrame.send('frameDocumentReady', null);
});


function loadAnalysis(def, i18nDef: I18nData, appI18nDef: I18nData, jamoviVersion, id, focusMode, addonDefs?: AddonDef[], missingAddons?: MissingAddon[]) {

    const header = document.querySelector<HTMLElement>('.silky-options-header');
    if (appI18nDef) {
        const appI18n = I18ns.get('app');
        appI18n.initialise(appI18nDef.locale_data.messages[''].lang, appI18nDef);

        const moduleI18n = I18ns.get(`module: ${id}`);
        if (i18nDef)
            moduleI18n.initialise(i18nDef?.code || 'en', i18nDef);

        //const moduleCode = i18nDef?.code || 'en';
        document.body.dir = moduleI18n.isRTL() ? 'rtl' : 'ltr';

        header.dir = appI18n.isRTL() ? 'rtl' : 'ltr';
    }

    window.jamoviVersion = jamoviVersion;

    let $hide = document.querySelector('.silky-sp-back-button');
    if (header.dir === 'rtl') {
        $hide.querySelector('span').classList.remove('mif-arrow-right');
        $hide.querySelector('span').classList.add('mif-arrow-left');
    }

    $hide.setAttribute('title', s_('Hide options'));
    $hide.addEventListener('click', () => {
        closeOptions();
    });

    let optionsBlock = document.getElementById('options-block');
    let loop = interactionManager.registerLoop(optionsBlock);
    interactionManager.on('focus', (event) => {
        loop.activate();
    });
    interactionManager.on('blur', (event) => {
        loop.deactivate({ source: 'programmatic' });
    });
    optionsBlock.addEventListener('focus', (event) => {
        loop.activate();
    });
    interactionManager.setMode(focusMode);
    
    loop.activate();

    let $optionsBlock = document.querySelector('.jmv-options-block');
    let $title = document.querySelector('.silky-options-title');
    if (def.error) {
        $title.replaceChildren(def.error);

        $optionsBlock.querySelectorAll('.placeholder-options')?.forEach(el => el.remove());
        let $moduleDetails = h('div', { class: 'module-error-details' },
            h('div', { class: 'top' },
                h('div', { class: 'image' }),
                h('h2', {}, `Module: ${def.data.moduleName} ${def.data.version}`)),
            h('div', { class: 'msg' }, rich(s_('This module is either <em>missing or incompatible</em> with this version of jamovi.'))),
            h('div', { class: 'msg' }, rich(s_('Please <em>install or update</em> this module from the jamovi library.'))),
            h('div', { class: 'list' },
                h('button', { class: 'find-module' }, s_('Find module in jamovi library'))));

        const $findButton = $moduleDetails.querySelector('.find-module');
        $findButton.addEventListener('click', (event) => {
            parentFrame.send('action', { type: 'findModule' });
        });
        $optionsBlock.append($moduleDetails);
    }
    else {
        return requestData('columns', null, true).then(async data => {

            dataResources = { columns: data.columns };

            // the addons come first, so the analysis' translations are
            // left as the global ones
            let addons = [ ];
            for (let addonDef of addonDefs ?? [ ]) {
                let addon = await loadAddon(addonDef, jamoviVersion, id);
                if (addon !== null)
                    addons.push(addon);
            }

            const uiDef = await importUI(def);
            analysis = new Analysis(uiDef, i18nDef, jamoviVersion, id, undefined, addons);

            let title = analysis.getTitle();
            $title.replaceChildren(title);

            if (analysis.errors) {
                let $list = h('div', { class: 'list' });
                for (let error of analysis.errors)
                    $list.append(h('div', { class: 'error' }, h('div', { class: 'error-icon' }), h('span', {}, error)));

                let $errorList = h('div', { class: 'jmv-options-error-list' },
                    h('div', { class: 'title' }, 'Option panel errors'),
                    $list);
                $optionsBlock.querySelectorAll('.placeholder-options')?.forEach(el => el.remove());
                $optionsBlock.append($errorList);
            }
            else {
                $optionsBlock.append(analysis.View.el);
                analysis.View.render();

                for (let addon of analysis.addons)
                    addon.renderIn(analysis);
                addAddonsTag(analysis);
                addMissingAddons(analysis, missingAddons ?? [ ]);

                $optionsBlock.querySelectorAll('.placeholder-options')?.forEach(el => el.remove());

                for (let target of analysis.withAddons())
                    target.model.options.on('options.valuesForServer', e => onValuesForServerChanges(e, target.prefix));
            }
        });
    }
}

async function loadAddon(addonDef: AddonDef, jamoviVersion: string, id: number): Promise<Analysis | null> {
    // an addon which can't be loaded is left out, rather than taking its
    // parent with it
    let addon: Analysis;
    try {
        const uiDef = await importUI(addonDef.uijs);
        addon = new Analysis(uiDef, addonDef.i18n, jamoviVersion, id, addonDef);
    }
    catch (e) {
        console.log(`Could not load addon ${ addonDef.ns }::${ addonDef.name }`, e);
        return null;
    }

    if (addon.inError) {
        console.log(`Could not load addon ${ addonDef.ns }::${ addonDef.name }`, addon.errors);
        return null;
    }

    return addon;
}

// an addon in the analysis whose module isn't installed (the file was made
// where it is) has a notice at the top of the options. one with options keeps
// them (its results drop out when the analysis runs again) until the user
// discards it, when the notice goes (see setMissingAddons). one without is
// known only from its results, saved with the file: there's nothing to
// discard, and its notice goes when the analysis runs again without it.
// called again with the addons still missing, the notices of those which
// aren't slide and fade away
function addMissingAddons(analysis: Analysis, missingAddons: MissingAddon[]) {
    const key = (addon: MissingAddon) => `${ addon.ns }::${ addon.name }:${ addon.settings ? 'settings' : 'results' }`;
    const keys = new Set(missingAddons.map(key));

    let $notices = analysis.View.el.querySelector<HTMLElement>(':scope > .jmv-addons-missing');
    if ($notices) {
        const shown = Array.from($notices.querySelectorAll<HTMLElement>(':scope > .jmv-addon-missing'));
        const going = shown.filter(($notice) => ! keys.has($notice.dataset.addon ?? ''));
        if (going.length === shown.length) {
            // (all of them: the block goes, margin and all)
            if (missingAddons.length === 0) {
                collapseAway($notices);
                return;
            }
            $notices.remove();
            $notices = null;
        }
        else {
            for (let $notice of going)
                collapseAway($notice);
        }
    }

    if (missingAddons.length === 0)
        return;

    const isNew = $notices === null;
    if ($notices === null)
        $notices = h('div', { class: 'jmv-addons-missing' });
    const present = new Set(Array.from($notices.querySelectorAll<HTMLElement>(':scope > .jmv-addon-missing'))
        .map(($notice) => $notice.dataset.addon));

    for (let addon of missingAddons) {
        if (present.has(key(addon)))
            continue;
        const $find = h('button', { class: 'jmv-addon-missing-find' }, s_('Find module in jamovi library'));
        $find.addEventListener('click', () => {
            parentFrame.send('action', { type: 'findModule', data: { ns: addon.ns } });
        });
        const $actions = h('div', { class: 'jmv-addon-missing-actions' }, $find);
        let msg: string;
        if (addon.settings) {
            // or discard it: its settings, and its results with them
            const $remove = h('button', { class: 'jmv-addon-missing-remove' }, s_('Discard'));
            $remove.addEventListener('click', () => {
                parentFrame.send('action', { type: 'removeAddon', data: { ns: addon.ns, name: addon.name } });
            });
            $actions.append($remove);
            msg = s_("{name}, from the {module} module, isn't installed. Its settings are kept in this analysis, but its results won't be shown once the analysis runs again. Install the module to use it, or discard it.", { name: addon.name, module: addon.ns });
        }
        else {
            msg = s_("{name}, from the {module} module, isn't installed. Its results shown here are from when the file was saved, and will go when the analysis runs again. Install the module to keep them.", { name: addon.name, module: addon.ns });
        }
        $notices.append(h('div', { class: 'jmv-addon-missing', role: 'note', 'data-addon': key(addon) },
            h('div', { class: 'jmv-addon-missing-icon', 'aria-hidden': 'true' }),
            h('div', { class: 'jmv-addon-missing-body' },
                h('div', { class: 'jmv-addon-missing-title' }, s_('Addon missing')),
                h('div', { class: 'jmv-addon-missing-msg' }, msg),
                $actions)));
    }
    if (isNew)
        analysis.View.el.prepend($notices);
}

// removes an element by fading it out as its height (and its margins,
// padding and border) collapse, so what's below slides up into its place.
// with reduced motion asked for, it's removed straight away
function collapseAway($el: HTMLElement) {
    if ($el.dataset.collapsing === 'true')
        return;
    $el.dataset.collapsing = 'true';

    // (its buttons can't be used while it goes)
    $el.querySelectorAll('button').forEach(($button) => $button.disabled = true);

    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches || typeof $el.animate !== 'function') {
        $el.remove();
        return;
    }

    const style = getComputedStyle($el);
    $el.style.overflow = 'hidden';
    const animation = $el.animate([
        {
            height: `${ $el.offsetHeight }px`,
            opacity: 1,
            marginTop: style.marginTop,
            marginBottom: style.marginBottom,
            paddingTop: style.paddingTop,
            paddingBottom: style.paddingBottom,
            borderTopWidth: style.borderTopWidth,
            borderBottomWidth: style.borderBottomWidth,
        },
        {
            height: '0px',
            opacity: 0,
            marginTop: '0px',
            marginBottom: '0px',
            paddingTop: '0px',
            paddingBottom: '0px',
            borderTopWidth: '0px',
            borderBottomWidth: '0px',
        },
    ], { duration: 250, easing: 'ease-in-out' });
    animation.onfinish = () => $el.remove();
    animation.oncancel = () => $el.remove();
}

// an analysis with addons has an 'addons' tag under its title, which lists
// them; choosing one opens its box, and scrolls to it
let $addonsTag: HTMLElement | null = null;

function addAddonsTag(analysis: Analysis) {
    if (analysis.addons.length === 0)
        return;

    let $tag = h('button', { class: 'jmv-options-addons-tag', 'aria-haspopup': 'menu', 'aria-expanded': 'false' },
        h('span', { class: 'jmv-options-addons-tag-tick', 'aria-hidden': 'true' }),
        s_('Addons'),
        h('span', { class: 'jmv-options-addons-tag-arrow', 'aria-hidden': 'true' }));
    let $list = h('div', { class: 'jmv-options-addons-list', role: 'menu', hidden: 'true' });

    const close = () => {
        $list.hidden = true;
        $tag.setAttribute('aria-expanded', 'false');
        document.removeEventListener('pointerdown', closeOutside, true);
    };
    const closeOutside = (event: PointerEvent) => {
        if ( ! $tag.contains(event.target as Node) && ! $list.contains(event.target as Node))
            close();
    };

    for (let addon of analysis.addons) {
        let $item = h('button', { class: 'jmv-options-addons-item', role: 'menuitem' },
            h('span', { class: 'jmv-options-addons-item-title' }, addon.addonDef!.title),
            h('span', { class: 'jmv-options-addons-item-module' }, addon.addonDef!.ns));
        $list.append($item);
        addon.$addonsItem = $item;
        // an addon with no options (only results) has no box to go to
        if ( ! addon.host) {
            $item.setAttribute('aria-disabled', 'true');
            $item.title = s_('This addon has no options');
            continue;
        }
        $item.addEventListener('click', () => {
            close();
            let $box = addon.host?.el?.closest('.jmv-addon-collapse-view');
            let $boxHeader = $box?.querySelector<HTMLElement>('.silky-options-collapse-button');
            if ( ! $box || ! $boxHeader)
                return;
            if ($boxHeader.getAttribute('aria-expanded') === 'false')
                $boxHeader.click();
            $box.scrollIntoView({ behavior: 'smooth', block: 'start' });
            $boxHeader.focus({ preventScroll: true });
        });
    }

    $tag.addEventListener('click', () => {
        if ( ! $list.hidden) {
            close();
            return;
        }
        $list.hidden = false;
        $tag.setAttribute('aria-expanded', 'true');
        document.addEventListener('pointerdown', closeOutside, true);
        $list.querySelector<HTMLElement>('button')?.focus();
    });
    $list.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
            event.stopPropagation();
            close();
            $tag.focus();
        }
    });

    $addonsTag = h('div', { class: 'jmv-options-addons' }, $tag, $list);
    placeAddonsTag();

    // the addons which failed before the list was made
    for (let addon of analysis.addons) {
        if (addon.failure !== null)
            markAddonFailed(addon);
    }
}

// marks an addon which has failed (see Analysis.handlerFailed()) in the
// 'addons' list: its entry has a warning icon, and says why on hover, and the
// 'addons' tag has one too, so it's seen with the list closed. this is the
// only place an addon with no options (so no box) shows it
function markAddonFailed(addon: Analysis) {
    const $item = addon.$addonsItem;
    if ( ! $item || $item.classList.contains('failed'))
        return;

    const title = s_('This addon has stopped working');
    $item.classList.add('failed');
    $item.querySelector('.jmv-options-addons-item-title')?.after(
        h('span', { class: 'jmv-addon-failed-icon', role: 'img', 'aria-label': title }));
    // (an addon with no options already says so)
    $item.title = [ $item.title, title, addon.failureDetail() ].filter((line) => line).join('\n');

    const $tag = $addonsTag?.querySelector<HTMLElement>('.jmv-options-addons-tag');
    if ($tag && ! $tag.classList.contains('has-failed')) {
        $tag.classList.add('has-failed');
        $tag.title = s_('An addon has stopped working');
        $tag.querySelector('.jmv-options-addons-tag-arrow')?.before(
            h('span', { class: 'jmv-addon-failed-icon', 'aria-hidden': 'true' }));
    }
}

function placeAddonsTag() {
    // under the title, after the analysis' name when the title's been edited
    if ($addonsTag === null)
        return;
    let $title = document.querySelector('.silky-options-title')!;
    let $subTitle = $title.querySelector('.sub-title');
    if ($subTitle)
        $subTitle.append($addonsTag);
    else
        $title.append($addonsTag);
}

function setTitle(title) {
    if (analysis.inError)
        return;

    let $title = document.querySelector('.silky-options-title');
    $title.replaceChildren();

    let original = analysis.getTitle();
    if (title === null || title.trim() === '')
        title = original;


    $title.append(title);
    if (title !== original)
        $title.append(h('div', { class: 'sub-title' }, original));
    placeAddonsTag();
}

function updateOptions(values) {
    if (! analysis || analysis.inError)
        return;
    
    if (analysis.isLoaded() === false) {
        setTimeout(() => {
            updateOptions(values);
        }, 0);
        return;
    }

    analysis.runInEditScope(() => {
        let params = Options.getDefaultEventParams("changed");
        params.externalEvent = true;
        for (let key in values) {
            let value = values[key];
            if (key === 'results//heading') {
                setTitle(value);
                continue;
            }
            let target = analysis.optionTarget(key);
            if (target !== null) {
                let [ owner, name ] = target;
                owner.model.options.setOptionValue(name, value, params);
            }
        }
    });
}

function setOptionsValues(data, editType) {
    editType = editType || 'absolute';

    if (analysis.inError)
        return;
    
    if (analysis.isLoaded() === false) {
        setTimeout(() => {
            setOptionsValues(data, editType);
        }, 0);
        return;
    }

    analysis.id = data.id;
    let titleSet = false;
    analysis.runInEditScope(() => {
        // the values are only set if every view (the analysis' and its
        // addons') begins, and each which began is ended, the analysis first,
        // so its addons are updated from its values
        const targets = analysis.withAddons();
        const began = targets.map((target) => target.View.beginDataInitialization(data.id));
        if (began.every((b) => b)) {
            let params = Options.getDefaultEventParams("changed");
            params.silent = true;
            for (let key in data.options) {
                let value = data.options[key];
                if (key === 'results//heading') {
                    setTitle(value);
                    titleSet = true;
                    continue;
                }
                let target = analysis.optionTarget(key);
                if (target !== null) {
                    let [ owner, name ] = target;
                    owner.model.options.setOptionValue(name, value, params);
                }
            }
            if (editType === 'absolute') {
                for (let owner of analysis.withAddons()) {
                    for (let op of owner.model.options._list) {
                        if (data.options === null || (owner.prefix + op.name in data.options) === false)
                            owner.model.options.setOptionValue(op.name, null, params);
                    }
                }
            }
            if (titleSet === false)
                setTitle('');
        }
        targets.forEach((target, i) => {
            if (began[i])
                target.View.endDataInitialization(data.id);
        });
    });

    parentFrame.send("optionsViewReady", true);
}

function onValuesForServerChanges(e, prefix: string) {

    let compiledList = { values: { }, properties: { } };

    for (let name in e.map) {
        let value = e.map[name];
        let key = prefix + name;
        if (value.events.length > 0) {
            compiledList.values[key] = value.option.getValue();
            let props = value.option.getOverriddenProperties();
            if (props !== null) {
                let properties = [ ];
                for (let name in props) {
                    let pData = props[name];
                    properties.push( { name: pData.key[pData.key.length - 1], key: pData.key.slice(0, pData.key.length - 1), value: pData.value } );
                }
                compiledList.properties[key] = properties;
            }
        }
        else if (value.properties.length > 0) {
            let properties = [ ];
            for (let pData of value.properties)
                properties.push( { name: pData.keys[pData.keys.length - 1], key: pData.keys.slice(0, pData.keys.length - 1), value: pData.value[0] } );
            compiledList.properties[key] = properties;
        }
    }

    parentFrame.send("onOptionsChanged", compiledList);
}


function mouseUp(event) {
    var data = {
        eventName: "mouseup",
        which: event.which,
        pageX: event.pageX,
        pageY: event.pageY,
        detail: event.detail
    };

    parentFrame.send("onFrameMouseEvent", data);
}

function mouseMove(event) {
    var data = {
        eventName: "mousemove",
        which: event.which,
        pageX: event.pageX,
        pageY: event.pageY,
        detail: event.detail
    };

    parentFrame.send("onFrameMouseEvent", data);
}

function mouseDown(event) {
    var data = {
        eventName: "mousedown",
        which: event.which,
        pageX: event.pageX,
        pageY: event.pageY,
        detail: event.detail
    };

    parentFrame.send("onFrameMouseEvent", data);
}

function closeOptions() {
    interactionManager.setMode('default');
    parentFrame.send("hideOptions", null);
}
