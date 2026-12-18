//
// Copyright (C) 2016 Jonathon Love
//

'use strict';

import { load as yamlLoad } from 'js-yaml';

import host from './host';
import Version from './utils/version';
import I18ns, { I18nData, isI18nData } from '../common/i18n';

import { EventMap } from '../common/eventmap';
import { addonsKey } from '../common/addons';

import type { IModulesProvider } from './instance';

class ModuleError extends Error {}
class ModuleNotFoundError extends ModuleError {}
class ModuleCorruptError extends ModuleError {}
class ModuleIncompatibleError extends ModuleError {}
class AnalysisNotFoundError extends ModuleError {}

interface IModulesModel {
    modules: IModuleMeta[],
    progress: any[],
    message: string,
    status: string,
    error: any
}

interface IAnalysisPosition {
    title: string
    menuGroup :string,
    menuSubgroup: string,
    menuTitle: string,
    menuSubtitle: string,
    category: 'plots' | 'analyses'
}

interface IAnalysisMeta extends IAnalysisPosition {
    name : string,
    ns: string,
    category: 'plots' | 'analyses',
    // the analyses which are addons to this one
    addons: { ns: string, name: string }[]
}


type AnalysisCategory = 'analyses' | 'plots';

interface AnalysisDef {
    name : string,
    ns: string,
    position: { [k in AnalysisCategory]? : IAnalysisPosition };
}

type Op =
  | 'install'
  | 'update'
  | 'incompatible'
  | 'unavailable'
  | 'old'
  | 'installed'
  | 'show'
  | 'hide'
  | 'remove';

export interface IModuleMeta {
    name: string,
    title: string,
    version: number,
    buildTime: string,
    authors: string[],
    description: string,
    category: 'plots' | 'analyses',
    analyses: IAnalysisMeta[],
    path: string,
    url: string,
    isSystem: boolean,
    new: boolean,
    minAppVersion: number,
    visible: boolean,
    incompatible: boolean,
    menuIcons: string[],
    getTranslator: Promise<(value: string) => string>,
    ops: Op[]
}

export class ModulesBase extends EventMap<IModulesModel> {

    _parent: ModulesBase;
    _instance: IModulesProvider;
    _initialised = false;

    constructor(args: {instance: any, parent?: ModulesBase}) {
        super({
            modules : [ ],
            progress : [ 0, 1 ],
            message: '',
            status : 'none',
            error: null,
        });

        this._instance = args.instance;
        this._parent = args.parent;
    }

    [Symbol.iterator](): Iterator<IModuleMeta> {
        let index = 0;
        const modules = this.attributes.modules;
        return {
            next() : IteratorResult<IModuleMeta> {
                if (index < modules.length) 
                    return { value: modules[index++], done: false };
                else
                    return { value: undefined, done: true };
            }
        };
    }

    async install(path: string) {
        this.set('progress', [ 0, 1 ]);
        this.set('status', 'installing');
        let install = this._instance.installModule(path);
        try {
            for await (const progress of install)
                this.set('progress', progress);
            return await install;
        }
        finally {
            this.set('status', 'done');
        }
    }

    uninstall(name: string) {
        return this._instance.uninstallModule(name);
    }

    retrieve() {

    }

    setModuleVisibility(name: string, value: boolean) {
        let modules = this.get('modules');
        for (let module of modules) {
            if (module.name === name && module.visible !== value) {
                this._setModVisibility(module, value);
                break;
            }
        }
    }

    toggleModuleVisibility(name: string) {
        let modules = this.get('modules');
        for (let module of modules) {
            if (module.name === name) {
                this._setModVisibility(module, ! module.visible);
                break;
            }
        }
    }

    _setModVisibility(module: IModuleMeta, value: boolean) {
        return this._instance.setModuleVisibility(module.name, value).then(() => {
            module.visible = value;
            module.ops = this._determineOps(module);
            this.trigger('moduleVisibilityChanged', module);
        });
    }

    compareModuleMetas(m1: IModuleMeta, m2: IModuleMeta) {
        let ff =  m1.name === m2.name &&
                m1.title === m2.title &&
                m1.version === m2.version &&
                m1.buildTime === m2.buildTime &&
                m1.description === m2.description &&
                m1.category === m2.category &&
                m1.visible === m2.visible && 
                m1.minAppVersion === m2.minAppVersion &&
                m1.path === m2.path &&
                m1.isSystem === m2.isSystem &&
                m1.new === m2.new &&
                m1.incompatible === m2.incompatible &&
                m1.analyses.length === m2.analyses.length &&
                m1.menuIcons.join('\n') === m2.menuIcons.join('\n') &&
                m1.authors.length === m2.authors.length;

        if (ff) {

            for (let i = 0; i < m1.analyses.length; i++) {
                const a1 = m1.analyses[i];
                const a2 = m2.analyses[i];

                ff =  ff && a1.name === a2.name &&
                            a1.category === a2.category &&
                            a1.menuGroup === a2.menuGroup &&
                            a1.menuSubgroup === a2.menuSubgroup &&
                            a1.menuSubtitle === a2.menuSubtitle &&
                            a1.menuTitle === a2.menuTitle &&
                            a1.title === a2.title &&
                            addonsKey(a1.addons ?? [ ]) === addonsKey(a2.addons ?? [ ]);
            }
        }

        if (ff) {
            for (let a1 of m1.authors)
                ff =  ff && m2.authors.includes(a1);
        }

        return ff;
    }

    _setup(message, modulesPB) {
        let current = this.attributes.modules;

        let installedModules: IModuleMeta[] = [];
        let updatedModules: IModuleMeta[] = [];
        let changedModules: IModuleMeta[] = [];

        let modules: IModuleMeta[] = [ ];

        for (let modulePB of modulesPB) {

            let currentModule = current.find((value, index, obj) => {
                if (value.name === modulePB.name)
                    return true;

                return false;
            });

            let module: IModuleMeta = {
                name:  modulePB.name,
                title: modulePB.title,
                version: modulePB.version,
                buildTime: modulePB.buildTime,
                authors: modulePB.authors,
                description: modulePB.description,
                category: modulePB.category ? modulePB.category : 'analysis',
                analyses: modulePB.analyses,
                path: modulePB.path,
                url: '',
                isSystem: modulePB.isSystem,
                new: modulePB.new,
                minAppVersion: modulePB.minAppVersion,
                visible: modulePB.visible,
                incompatible: modulePB.incompatible,
                menuIcons: modulePB.menuIcons ?? [ ],
                getTranslator: Promise.resolve((value: string) => { return value; }),
                ops: []
            };

            module.ops = this._determineOps(module);

            let alreadyExists = false;
            if ( ! currentModule)
                installedModules.push(module)
            else {
                if (currentModule.version !== module.version)
                    updatedModules.push(module);
                else if (this.compareModuleMetas(currentModule, module) === false)
                    changedModules.push(module);
                else
                    alreadyExists = true;

                current = current.filter((value) => {
                    if (value.name === modulePB.name)
                        return false;

                    return true;
                });
            }

            if (alreadyExists === false && this.create) 
                this.create(module);

            modules.push(module);
        }

        if (this instanceof Modules) {
            for (let module of modules) {
                let avMods = this._available.attributes.modules;
                for (let avMod of avMods) {
                    if (avMod.name === module.name) {
                        module.url = avMod.path;
                        module.ops = this._determineOps(module, avMod);
                        break;
                    }
                }
            }
        }

        this.set('message', message);
        this.set('modules', modules);

        if (this._initialised) {
            for (let installed of installedModules) {
                this.trigger('moduleInstalled', installed);
            }
            for (let uninstalled of current) {
                this.trigger('moduleUninstalled', uninstalled);
            }
            for (let updated of updatedModules) {
                this.trigger('moduleUpdated', updated);
            }
            for (let changed of changedModules) {
                this.trigger('moduleChanged', changed);
            }
        }
        if (updatedModules.length > 0 || current.length > 0 || installedModules.length > 0 || changedModules.length > 0)
            this.trigger('modulesChanged');
        this._initialised = true;
    }

    _determineOps(module: IModuleMeta) : Op[] {
        return [ ];
    }

    create?(module: IModuleMeta): void;
}

// a module's ui links its sourcemap (ui/<name>.js.map) by a relative url,
// which doesn't resolve from the blob: url the ui is imported from (see
// importUI() in analysisui/main.ts), so it's made absolute. the ui is named
// by its url too, rather than the blob's, in devtools
function linkSourceMap(uijs: string, ns: string, name: string): string {
    let match = /\n\/\/# sourceMappingURL=[^\s]+\s*$/.exec(uijs);
    if (match === null)
        return uijs;
    let url = new URL(`../analyses/${ ns }/${ name.toLowerCase() }`, window.location.href).href;
    return uijs.substring(0, match.index) + `\n//# sourceURL=${ url }\n//# sourceMappingURL=${ url }/js.map\n`;
}

class Module {

    _ns: string;
    _version: string;
    _moduleDefn: AnalysisDef[];
    _analysisDefns = { };
    _i18nDefns: {[code: string]: Promise<I18nData> } = { };
    _status: string = 'none';
    loaded = false;
    _languages: string[] = [];
    _i18nReady: Promise<void>;
    _ready: Promise<void>;
    currentI18nCode: string;
    currentI18nDef: I18nData;
    incompatible: boolean;

    constructor(ns: string, version: string, incompatible: boolean) {
        this._ns = ns;
        this._version = version;
        this.incompatible = incompatible;
        this._i18nReady = this._loadI18n();
        
    }

    load() {
        this._ready = this._load(false);
    }

    reload() {
        this._ready = this._load(true);
    }

    async _load(refresh) {
        if (this.incompatible) {
            this._status = 'incompatible';
            return;
        }

        this.loaded = true;
        let version = await host.version;
        let url = `../modules/${ this._ns }`;
        if (this._version)
            url = `${ url }?v=${ this._version }`;

        let options: RequestInit = { };
        if (refresh)
            options.cache = 'reload';

        let response = await fetch(url, options);
        if (response.ok) {
            let content = await response.text();
            try {
                let moduleDefn = yamlLoad(content);
                if (moduleDefn.languages)
                    this._languages = moduleDefn.languages;

                this._moduleDefn = { };
                for (let analysisMeta of moduleDefn.analyses) {
                    let current = this._moduleDefn[analysisMeta.name]
                    if ( ! current) {
                        current = { name: analysisMeta.name, ns: analysisMeta.ns, position: { } };
                        this._moduleDefn[analysisMeta.name] = current;
                    }

                    analysisMeta.category = analysisMeta.category ? analysisMeta.category : 'analyses';

                    current.position[analysisMeta.category] = {
                        title: analysisMeta.title,
                        menuGroup :analysisMeta.menuGroup,
                        menuSubgroup: analysisMeta.menuSubgroup,
                        menuTitle: analysisMeta.menuTitle,
                        menuSubtitle: analysisMeta.menuSubtitle,
                        category: analysisMeta.category
                    };

                    for (let prop in analysisMeta) {
                        if (prop === 'name' || 
                            prop === 'ns' || 
                            prop === 'title' || 
                            prop === 'menuGroup' || 
                            prop === 'menuSubgroup' || 
                            prop === 'menuTitle' || 
                            prop === 'menuSubtitle' || 
                            prop === 'category' ) {
                                continue;
                        }
                        current[prop] = analysisMeta[prop];
                    }
                }

                for (let name in this._moduleDefn) {
                    let defn = this._moduleDefn[name];
                    if (typeof defn.uijs === 'string')
                        defn.uijs = linkSourceMap(defn.uijs, this._ns, name);
                }

                this._status = 'ok';
            }
            catch (e) {
                this._status = 'corrupt';
            }
        }
        else {
            this._status = 'missing';
        }
    }

    async _loadI18n() {
        this.currentI18nDef = await this.getI18nDefn();
    }

    // so that this is bound
    translate = (key: string): string => {
        if (key.trim() === '')
            return key;

        if ( ! this.currentI18nDef)
            return key;

        let value: string[] = this.currentI18nDef.locale_data.messages[key.trim()];
        if (value === null || value === undefined || value[0] === '')
            return key;
        else
            return value[0];
    }

    async getDefn(name: string) {
        if (this.loaded === false)
            this.load();
        await this._ready;
        if (this._status === 'incompatible') {
            throw new ModuleIncompatibleError();
        }
        else if (this._status == 'corrupt') {
            throw new ModuleCorruptError();
        }
        else if (this._status == 'missing') {
            throw new ModuleNotFoundError();
        }
        else if (this._status == 'ok') {
            let defn = this._moduleDefn[name];
            if (defn === undefined)
                throw new AnalysisNotFoundError();
            return defn;
        }
        else if (this._status == 'legacy') {
            let defnProm = this._analysisDefns[name];
            if (defnProm === undefined) {
                defnProm = this._analysisDefns[name] = (async() => {
                    let url = `../analyses/${ this._ns }/${ name.toLowerCase() }/a.yaml`;
                    let response = await fetch(url);
                    if (response.ok) {
                        try {
                            let defn = await response.text();
                            defn = yamlLoad(defn);
                            return defn;
                        }
                        catch (e) {
                            throw new ModuleCorruptError();
                        }
                    }
                    else {
                        throw new ModuleNotFoundError();
                    }
                })();
            }
            let defn = await defnProm;
            return defn;
        }
        else {
            throw new Error('shouldn\'t get here');
        }
    }

    async getI18nCodes() {
        if (this.loaded === false)
            this.load();
        await this._ready;
        return this._languages;
    }

    async getCurrentI18nCode() {
        let code = this.currentI18nCode;
        if ( ! code) {
            let codes = await this.getI18nCodes();
            const appI18n = I18ns.get('app');
            code = appI18n.findBestMatchingLanguage(appI18n.language, codes);
            if ( ! code)
                code = 'en';
            this.currentI18nCode = code;
        }
        return code;
    }

    async getI18nDefn() {

            let code = await this.getCurrentI18nCode();
            if (code === 'en')
                return null;

            let defn = this._i18nDefns[code];
            if (defn === undefined){
                defn = this._i18nDefns[code] = (async() => {
                    let url = `../modules/${ this._ns }/i18n/${ code }`;
                    let response = await fetch(url);
                    if (response.ok) {
                        try {
                            let defn = await response.json() as I18nData;
                            // modules built with compilers from 2026-03-23 omit the code
                            // (which determines rtl), so fall back to the one requested
                            if ( ! defn.code)
                                defn.code = code;
                            return defn;
                        }
                        catch (e) {
                            return null;
                            //throw new ModuleCorruptError();
                        }
                    }
                    else {
                        return null;
                    }
                })();
            }
            return defn;
        }
}

export class Available extends ModulesBase {

    version: number;

    constructor(args: {instance: any, parent: any}) {
        super(args);

        //ModulesBase.prototype.initialize.apply(this, arguments);
        this._parent.on('change:modules', () => this._updateOps());
    }

    override retrieve() {
        this.set('error', null);
        this.set('status', 'loading');

        host.version.then((version) => {
            this.version = Version.parse(version);
        }).then(() => {
            return this._instance.retrieveAvailableModules();
        }).then(storeResponse => {
            this._setup(storeResponse.message, storeResponse.modules);
            this.set('status', 'done');
        }, error => {
            this.set('error', error);
            this.set('status', 'error');
            this._setup('', [ ]);
        });
    }

    _updateOps() {
        let modules = this.attributes.modules;
        for (let module of modules)
            module.ops = this._determineOps(module);
        this.attributes.modules = [ ];
        this.set('modules', modules);
    }

    override _determineOps(module: IModuleMeta): Op[] {
        if (module.path === '')
            return [ 'unavailable' ];
        if (module.minAppVersion > this.version)
            return [ 'old' ];
        for (let installed of this._parent) {
            if (module.name === installed.name) {
                if (installed.incompatible) {
                    if (module.version >= installed.version)
                        return [ 'update', 'incompatible' ];
                    else
                        return [ 'install', 'incompatible' ];
                }
                else if (module.version > installed.version)
                    return [ 'update' ];
                else
                    return [ 'installed' ];
            }
        }
        return [ 'install' ];
    }
}

export class Modules extends ModulesBase {
    _available: Available;
    _moduleDefns: { [name: string]: Module } = { };
    _preloadedJMV = false;
    _updatingUrl = false;
    
    constructor(args: {instance: any, parent?: any}) {
        super(args);

        this._available = new Available({ instance: args.instance, parent: this });
        this._available.on('change:status', () => 
        {
            if (this._available.get('status') === 'done') {
                if (this._updatingUrl) {
                    this._updatingUrl = false
                    return;
                }

                this._updatingUrl = true;

                let modules = this.attributes.modules;
                for (let module of modules) {
                    let avMods = this._available.attributes.modules;
                    for (let avMod of avMods) {
                        if (avMod.name === module.name) {
                            module.url = avMod.path;
                            module.ops = this._determineOps(module, avMod);
                            break;
                        }
                    }
                    
                }
                this.attributes.modules = [ ];
                this.set('modules', modules);
            }
        });

        this._instance.settings().on('change:modules', async (modules) => {
            this._setup('', modules.changed.modules);

            // preload jmv
            if ( ! this._preloadedJMV) {
                this.getDefn('jmv', 'descriptives');
                this._preloadedJMV = true;
            }
        });
    }

    override create(info: IModuleMeta) {
        this._moduleDefns[info.name] = new Module(info.name, Version.stringify(info.version), info.incompatible);
        info.getTranslator = this.getTranslator(info.name);
    }

    available() {
        return this._available;
    }

    purgeCache(ns) {
        let module = this._moduleDefns[ns];
        if (module)
            module.reload();
    }

    _createModule(ns) {
        let version = '';
        let incompatible = false;
        for (let mod of this.attributes.modules) {
            if (mod.name === ns) {
                version = Version.stringify(mod.version);
                incompatible = mod.incompatible;
                break;
            }
        }

        let module = new Module(ns, version, incompatible);
        this._moduleDefns[ns] = module;

        return module;
    }

    async getDefn(ns: string, name: string) {
        let module = this._moduleDefns[ns];
        if ( ! module)
            module = this._createModule(ns);

        return await module.getDefn(name);
    }

    async getTranslator(ns: string) {
        let module = this._moduleDefns[ns];
        if ( ! module)
            module = this._createModule(ns);

        await module._i18nReady;
        return module.translate;
    }

    async getI18nCodes(ns: string) {
        let module = this._moduleDefns[ns];
        if ( ! module)
            module = this._createModule(ns);

        return await module.getI18nCodes();
    }

    async getCurrentI18nCode(ns: string) {
        let module = this._moduleDefns[ns];
        if ( ! module)
            module = this._createModule(ns);

        return await module.getCurrentI18nCode();
    }

    async getI18nDefn(ns: string) {
        let module = this._moduleDefns[ns];
        if ( ! module)
            module = this._createModule(ns);

        return await module.getI18nDefn();
    }

    override _determineOps(module: IModuleMeta, availableMod?: IModuleMeta): Op[] {

        let showHide: Op[] = [ 'show' ];
        if (module.incompatible)
            showHide = [ ];
        else if (module.visible)
            showHide = [ 'hide' ];

        let remove: Op[] = [ 'remove' ];
        if (module.isSystem)
            remove = [ ];

        let incompatible: Op[] = [ ];
        if (module.incompatible) {
            if (module.url !== '')
                incompatible.push('update');
            incompatible.push('incompatible');
        }
        else if (availableMod && availableMod.version > module.version && module.url !== '')
            incompatible.push('update');

        return [].concat(showHide, remove, incompatible);
    }
}
