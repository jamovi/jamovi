'use strict';

import { ColumnReference, LevelReference, ReferencedColumns, findLevel, isLevel, isLiveLevel, labelOf, nameOf, resolve } from './columnreferences';

/**
 * A reference to a column, in an option's value: its id, or a name that
 * didn't resolve to a column (see columnreferences.ts)
 */
export type Reference = ColumnReference;

/** Applied to each reference in a value by convertReferences() */
export type ConvertReference = (reference: Reference) => Reference | null;

/** The names the options panel was given, with the references they were given for */
export type GivenNames = Map<string, Reference>;

/** The labels the options panel was given, by column: each with the import
 * value of the level it was given for */
export type GivenLevels = Map<number, Map<string, string>>;

/** Notes that the options panel has been given a column's levels */
export function giveLevels(given: GivenLevels, column: number, levels: { label: string, importValue: string }[] | null | undefined) {
    if ( ! given.has(column))
        given.set(column, new Map());
    // (where two have a label, it's the first's)
    for (const level of [ ...levels ?? [ ] ].reverse())
        given.get(column)!.set(level.label, level.importValue);
}

/** An option's definition: from an analysis' .a.yaml */
type Template = { [property: string]: any };

type Values = { [name: string]: unknown };

function isValues(value: unknown): value is Values {
    return value !== null && typeof value === 'object' && ! Array.isArray(value);
}

function isReference(value: unknown): value is Reference {
    // (globalThis, as this module has a Number of its own)
    return typeof value === 'string' || globalThis.Number.isInteger(value);
}

function convertReference(value: unknown, convert: ConvertReference): unknown {
    // anything else where a reference goes (from a malformed file, say) is
    // left as it is
    if (isReference(value))
        return convert(value);
    return value;
}

function convertItems(value: unknown, convertItem: (item: unknown) => unknown): unknown {
    if ( ! Array.isArray(value))
        return value;
    return value.map(convertItem);
}

function convertPair(pair: unknown, convert: ConvertReference): unknown {
    if ( ! isValues(pair))
        return pair;
    const converted = { ...pair };
    for (const key of [ 'i1', 'i2' ]) {
        if (key in pair)
            converted[key] = convertReference(pair[key], convert);
    }
    return converted;
}

function convertGroup(template: Template, value: unknown, convert: ConvertReference): unknown {
    if ( ! isValues(value))
        return value;
    const converted = { ...value };
    for (const element of template.elements) {
        if (element.name in value)
            converted[element.name] = convertReferences(element, value[element.name], convert);
    }
    return converted;
}

/**
 * A new value: value, a value of an option of the given template, with
 * convert() applied to each column reference in it. Anything in value that
 * isn't a reference is kept, and value is left as it is. The server's
 * Option.convert_references() is the same, for the same types, and can take
 * references out as well (nothing here needs to).
 */
export function convertReferences(template: Template, value: unknown, convert: ConvertReference): unknown {
    switch (template.type) {
        case 'Variable':
            return convertReference(value, convert);
        case 'Variables':
        case 'Term':
            return convertItems(value, (item) => convertReference(item, convert));
        case 'Terms':
            return convertItems(value, (term) => convertItems(term, (item) => convertReference(item, convert)));
        case 'Pair':
            return convertPair(value, convert);
        case 'Pairs':
            return convertItems(value, (pair) => convertPair(pair, convert));
        case 'Group':
            return convertGroup(template, value, convert);
        case 'Array':
            return convertItems(value, (item) => convertReferences(template.template, item, convert));
        default:
            return value;
    }
}

/**
 * Applied to each Level's value by convertLevels(), whether or not one is
 * set, with the reference in the Variable it's a level of (null, if that's
 * not set, or can't be told)
 */
export type ConvertLevel = (level: unknown, variable: Reference | null) => unknown;

/**
 * A new value: value, a value of an option of the given template, with
 * convert() applied to the value of each Level in it. A Level names its
 * variable's option, as '(dep)', whose reference is variableOf('(dep)'), or
 * else its variable is beside, the one in the same Group. value is left as
 * it is. The server's Option.convert_levels() is the same.
 */
export function convertLevels(template: Template, value: unknown, convert: ConvertLevel,
        variableOf: (binding: string) => Reference | null, beside: Reference | null = null): unknown {
    switch (template.type) {
        case 'Level':
            return convert(value, typeof template.variable === 'string' ? variableOf(template.variable) : beside);
        case 'Array':
            return convertItems(value, (item) => convertLevels(template.template, item, convert, variableOf));
        case 'Group': {
            if ( ! isValues(value))
                return value;
            const variables = template.elements.filter((element: Template) => element.type === 'Variable');
            const only = variables.length === 1 ? value[variables[0].name] : null;
            const converted = { ...value };
            for (const element of template.elements) {
                if (element.name in value)
                    converted[element.name] = convertLevels(element, value[element.name], convert, variableOf, isReference(only) ? only : null);
            }
            return converted;
        }
        default:
            return value;
    }
}

/** The column references in value, a value of an option of the given template */
export function getReferences(template: Template, value: unknown): Reference[] {
    const references: Reference[] = [ ];
    convertReferences(template, value, (reference) => {
        references.push(reference);
        return reference;
    });
    return references;
}

class Option<T=any> {
    _value: T;
    _template: { [property: string]: any};
    _templateOverride: { [property: string]: any};
    _isLeaf: boolean;
    _initialized: boolean;
    children: Option[];

    constructor(template, value: T, isLeaf: boolean) {
        this._template = template;
        this._templateOverride = { };
        this._isLeaf = isLeaf;
        this._initialized = false;

        if (this._isLeaf)
            this.setValue(value);
    }

    setProperty(property: string, value: any) {
        if (value === this._template[property])
            delete this._templateOverride[property];
        else
            this._templateOverride[property] = value;
    }

    getProperty(property: string) {
        let value = this._templateOverride[property];
        if (value === undefined)
            value = this._template[property];

        return value;
    }

    getValue(): T {
        if (this._isLeaf)
            return this._value;
        else if (this._onGetValue)
            return this._onGetValue();
    }

    _onGetValue?(): T;

    arraysEqual(a, b) {
        if (a === b) return true;
        if (a == null || b == null) return false;
        if (a.length !== b.length) return false;

        for (let i = 0; i < a.length; ++i) {
            if (this.areEqual(a[i], b[i]) === false)
                return false;
        }
        return true;
    }

    objectsEqual(a, b) {
        if (a === b) return true;
        if (a == null || b == null) return false;

        const obj1Keys = Object.keys(a).sort();
        const obj2Keys = Object.keys(b).sort();
        if (obj1Keys.length !== obj2Keys.length)
            return false;

        return obj1Keys.every((key, index) => {
            const objValue1 = a[key];
            const objValue2 = b[obj2Keys[index]];
            return this.areEqual(objValue1, objValue2);
        });
    }

    areEqual(a, b) {
        if (Array.isArray(a) && a !== null) {
            if (this.arraysEqual(b, a) === false)
                return false;
        }
        if (typeof a === 'object' && a !== null) {
            if (this.objectsEqual(b, a) === false)
                return false;
        }
        else if (b !== a)
            return false;

        return true;
    }

    setValue(value: T) {
        let changed = false;
        if (this._isLeaf) {
            if (this.areEqual(value, this._value) === false) {
                changed = true;
                this._value = value;
            }
        }
        else {
            if (this._initialized === false) {
                this.children = [];
                if (value === null)
                    return true;

                if (this._createChildren)
                    this._createChildren(value);
                changed = true;
            }
            else if (value === null) {
                if (this.children.length > 0) {
                    this.children = [];
                    changed = true;
                }
            }
            else {
                if (this._updateChildren)
                    changed = this._updateChildren(value) || changed;
            }
        }

        if (value !== null)
            this._initialized = true;
        
        return changed;
    }

    _createChildren?(value:T): void;
    _updateChildren?(value:T): boolean;
    getChild?(key: number | string): Option;

    getAssignedColumns() {
        return [...new Set(getReferences(this._template, this.getValue()))];
    }
}

class Integer extends Option<number> {
    constructor(template, value: number) {
        super(template, value, true);
    }
}

class Number extends Option<number> {
    constructor(template, value: number) {
        super(template, value, true);
    }
}

/** a level, a label that matched none, or null for the default level */
class Level extends Option<LevelReference | string | null> {
    constructor(template, value: LevelReference | string | null) {
        super(template, value, true);
    }
}

class Variable extends Option<Reference> {
    constructor(template, value: Reference) {
        super(template, value, true);
    }
}

class Variables extends Option<Reference[]> {
    constructor(template, value: Reference[]) {
        super(template, value, true);
    }
}

/**
 * An Output's value: whether its columns are wanted, and two lists the
 * server and jmvcore keep (vars is held as [ ], and the output columns are
 * the data set's; synced is the engine's). It refers to no column.
 */
export type OutputValue = { value: boolean, vars: string[], synced: string[] };

class Output extends Option<OutputValue> {
    constructor(template, value: OutputValue) {
        super(template, value, true);
    }
}

class Terms extends Option<Reference[][]> {
    constructor(template, value: Reference[][]) {
        super(template, value, true);
    }
}

class Term extends Option<Reference[]> {
    constructor(template, value: Reference[]) {
        super(template, value, true);
    }
}

class Pairs extends Option<{i1: Reference, i2: Reference}[]> {
    constructor(template, value: {i1: Reference, i2: Reference}[]) {
        super(template, value, true);
    }

}

class Group extends Option<{ [name:string]: any }> {
    
    _indexedChildren: { [key:string]:Option };

    constructor(template, value: { [name:string]: any }) {
        super(template, value, false);

        this.setValue(value);
    }

    override _onGetValue() {
        if (this._initialized === false)
            return null;

        var r = { };
        for (let i = 0; i < this._template.elements.length; i++) {
            let element = this._template.elements[i];
            if (this.children.length > i)
                r[element.name] = this.children[i].getValue();
        }
        return r;
    }

    override _createChildren(value: { [name:string]: any }) {
        this._indexedChildren = { };
        for (let i = 0; i < this._template.elements.length; i++) {
            let element = this._template.elements[i];
            let child = OptionTypes.create(element, value[element.name]);
            this.children.push(child);
            this._indexedChildren[element.name] = child;
        }
    }

    override _updateChildren(value: { [name:string]: any }) {
        let changed = false;
        this.children = [];
        let newIndexedChildren = {};
        for (let i = 0; i < this._template.elements.length; i++) {
            let element = this._template.elements[i];
            let child = this._indexedChildren[element.name];
            if (child) {
                changed = child.setValue(value[element.name]) || changed;
                delete this._indexedChildren[element.name];
            }
            else {
                child = OptionTypes.create(element, value[element.name]);
                changed = true;
            }

            this.children.push(child);
            newIndexedChildren[element.name] = child;
        }
        this._indexedChildren = newIndexedChildren;
        return changed;
    }

    override getChild(name: string) {
        return this._indexedChildren[name];
    }
}

class Pair extends Group {
    constructor(template, value: { [name:string]: any }) {
        super({ type: 'Group', elements: [{ type: 'Variable', name: 'i1' }, { type: 'Variable', name: 'i2' }] }, value);
    }
}

class ArrayOption extends Option<any[]> {
    constructor(template, value: any[]) {
        super(template, value, false);

        this.setValue(value);
    }

    override _onGetValue() {
        if (this._initialized === false)
            return null;

        var r = [];
        for (let i = 0; i < this.children.length; i++)
            r.push(this.children[i].getValue());
        return r;
    }

    override _createChildren(value: any[]) {
        for (let i = 0; i < value.length; i++)
            this.children.push(OptionTypes.create(this._template.template, value[i]));
    }

    override _updateChildren(value: any[]) {
        let changed = false;
        for (let i = 0; i < value.length; i++) {
            if (i < this.children.length)
                changed = this.children[i].setValue(value[i]) || changed;
            else {
                this.children.push(OptionTypes.create(this._template.template, value[i]));
                changed = true;
            }
        }

        if (value.length < this.children.length) {
            this.children.splice(value.length - this.children.length);
            changed = true;
        }

        return changed;
    }

    override getChild(index: number) {
        return this.children[index];
    }
}

const OptionTypes = {

    create: function(template, value): Option {
        var constructor = OptionTypes[template.type];
        var initialValue = value;
        if (initialValue === undefined) {
            if (OptionTypes.defaultValues[template.type] !== undefined)
                initialValue = OptionTypes.defaultValues[template.type];
            else
                initialValue = null;
        }

        if ( ! constructor)
            return new OptionTypes.Option(template, initialValue, true);

        return new constructor(template, initialValue);
    },

    Option: Option,
    Integer: Integer,
    number: Number,
    Level: Level,
    Output: Output,
    Variable: Variable,
    Variables: Variables,
    Terms: Terms,
    Term: Term,
    Pairs: Pairs,
    Group: Group,
    Pair: Pair,
    Array: ArrayOption,

    defaultValues: {
        Integer: 0,
        number: 0
    }
};

type ValueChangedHandle = (option: Option, value: any, initializeOnly: boolean) => { value: any, cancel: boolean };

export class Options {
    
    _options: {[key: string]: Option};
    _changingHandles: ValueChangedHandle[];

    constructor(def=[]) {
        this._options = {};

        this._changingHandles = [ ];

        this.addDefinitions(def);
    }

    // used for the options of an analysis' addons, once they're known
    addDefinitions(def: any[]) {
        for (var i = 0; i < def.length; i++) {
            var template = def[i];
            let defaultValue = template.default;
            var option = OptionTypes.create(template, defaultValue);
            this._options[template.name] = option;
        }
    }

    addValueChangingHandler(handle: ValueChangedHandle) {
        this._changingHandles.push(handle);
    }

    getAssignedColumns() {
        let r = [];
        for (let name in this._options) {
            let option = this._options[name];
            r = r.concat(option.getAssignedColumns());
        }
        r = [...new Set(r)];
        return r;
    }

    getOption(name) {
        return this._options[name];
    }

    isAction(name: string): boolean {
        return this._options[name]?._template.type === 'Action';
    }

    /**
     * values, with each reference as a name, and each level as its label, for
     * the options panel, whose module UI scripts read and write those. Each
     * name given for a live column is added to given, with its id, and each
     * label given for a live level to givenLevels (see fromPanel()). Without
     * bindsByName (the weights), a reference that doesn't resolve is no
     * variable.
     */
    toPanel(values: Values, columns: ReferencedColumns, given: GivenNames, bindsByName = true, givenLevels: GivenLevels = new Map()): Values {
        const converted: Values = { };
        for (const name in values) {
            const option = this._options[name];
            if (option === undefined) {
                converted[name] = values[name];
                continue;
            }
            const labelled = convertLevels(option._template, values[name], (level) => {
                if ( ! isLevel(level))
                    return level;
                const label = labelOf(columns, level);
                if (isLiveLevel(columns, level)) {
                    if ( ! givenLevels.has(level.column))
                        givenLevels.set(level.column, new Map());
                    givenLevels.get(level.column)!.set(label, level.value);
                }
                return label;
            }, () => null);
            converted[name] = convertReferences(option._template, labelled, (reference) => {
                const live = resolve(columns, reference, false);
                if (live === null && ! bindsByName)
                    return null;
                const columnName = nameOf(columns, reference);
                if (live !== null && columnName !== null)
                    given.set(columnName, live);
                return columnName;
            });
        }
        return converted;
    }

    /**
     * values from the options panel, with each name as a reference, and each
     * label as a level. A name is matched against the names the panel was
     * given, for ids still live (so a column renamed since keeps its id), then
     * against the columns (so a reference bound by name becomes the column's
     * id), then against the names of the dangling ids in the option's value
     * (so a dangling id stays itself). A name matching none of these stays a
     * name.
     *
     * Names given for columns the options no longer refer to are dropped from
     * given first. The panel has taken the column out since, so if it sends
     * the name again, it's for whichever column has it now.
     *
     * Labels are matched next, in the same way, among the levels of their
     * variables' columns (see _readLevel()).
     *
     * When the panel changes a Variable to another column, but not the level
     * that goes with it, the level is changed as well (see _moveLevels()).
     */
    fromPanel(values: Values, columns: ReferencedColumns, given: GivenNames, givenLevels: GivenLevels = new Map()): Values {
        const held = new Set(this.getAssignedColumns());
        for (const [ name, id ] of given) {
            if ( ! held.has(id))
                given.delete(name);
        }

        const converted: Values = { };
        for (const name in values) {
            const option = this._options[name];
            if (option === undefined) {
                converted[name] = values[name];
                continue;
            }

            const dangling = new Map<string, number>();
            for (const reference of getReferences(option._template, option.getValue())) {
                if (typeof reference === 'number' && resolve(columns, reference, false) === null) {
                    const retired = columns.getRetiredColumnName(reference);
                    if (retired !== undefined)
                        dangling.set(retired, reference);
                }
            }

            converted[name] = convertReferences(option._template, values[name], (reference) => {
                if (typeof reference !== 'string')
                    return reference;
                const id = given.get(reference);
                if (typeof id === 'number' && resolve(columns, id, false) !== null)
                    return id;
                const column = columns.getColumnByName(reference);
                if (column !== undefined)
                    return column.id;
                return dangling.get(reference) ?? reference;
            });
        }

        for (const name in converted) {
            const option = this._options[name];
            if (option === undefined)
                continue;

            const levels: LevelReference[] = [ ];
            convertLevels(option._template, option.getValue(), (level) => {
                if (isLevel(level))
                    levels.push(level);
                return level;
            }, () => null);

            // the variable a level names, as it's being set, or as it is
            const variableOf = (binding: string) => {
                const variable = this._variableNamed(binding, name);
                if (variable === null)
                    return null;
                const reference = variable in converted ? converted[variable] : this._options[variable].getValue();
                return isReference(reference) ? reference : null;
            };
            converted[name] = convertLevels(option._template, converted[name],
                (label, variable) => typeof label === 'string' ? this._readLevel(label, variable, levels, columns, givenLevels) : label,
                variableOf);
        }

        this._moveLevels(converted, columns);
        return converted;
    }

    /**
     * What's held for a label from the options panel, of the column variable
     * refers to: the level the panel was given it for, if that's still there
     * (so one relabelled since is still the same level), or the level with it,
     * or the one it's the label of in held, the levels in the option's value,
     * though that's gone. A label matching none of these stays a label.
     *
     * A level that's in held already is the one from there, with the label
     * it's held with, so it doesn't look like a change.
     */
    _readLevel(label: string, variable: Reference | null, held: LevelReference[], columns: ReferencedColumns, given: GivenLevels): LevelReference | string {
        const id = variable === null ? null : resolve(columns, variable);
        if (id !== null) {
            const value = given.get(id)?.get(label);
            let level = value === undefined ? null : { column: id, value, label };
            if (level === null || ! isLiveLevel(columns, level))
                level = findLevel(columns, id, label);
            if (level !== null)
                return held.find((one) => one.column === level.column && one.value === level.value) ?? { ...level, label: labelOf(columns, level) };
        }
        const column = id ?? variable;
        return held.find((one) => (column === null || one.column === column) && labelOf(columns, one) === label) ?? label;
    }

    /**
     * Adds to values, changes to the options, a change to each Level whose
     * variable they change to another column: to the level of that one with
     * the same label, or if it has none, to null, its default level. A Level
     * that's in values too is left as it is there. So is one whose variable is
     * unset, as the next one chosen may have the level.
     */
    _moveLevels(values: Values, columns: ReferencedColumns) {
        for (const name in this._options) {
            const option = this._options[name];
            if (option._template.type !== 'Level' || name in values)
                continue;
            const level = option.getValue();
            if ( ! isLevel(level) && typeof level !== 'string')
                continue;
            const variable = this._variableNamed(option._template.variable, name);
            if (variable === null)
                continue;
            const reference = values[variable];
            if ( ! isReference(reference))
                continue;
            const id = resolve(columns, reference);
            const held = this._options[variable].getValue();
            if (reference === held || (id !== null && isReference(held) && id === resolve(columns, held)))
                continue;
            // (it was unset, and is now what it was)
            if (isLevel(level) && level.column === id)
                continue;
            values[name] = id === null ? null : findLevel(columns, id, labelOf(columns, level));
        }
    }

    /** the name of the Variable option that a Level in the option called name
     * names as its variable, as '(dep)', or null. An addon's names one of the
     * addon's */
    _variableNamed(binding: unknown, name: string): string | null {
        if (typeof binding !== 'string')
            return null;
        const prefix = name.startsWith('addons/') ? name.substring(0, name.lastIndexOf('/') + 1) : '';
        const variable = prefix + binding.replace(/^[( ]+|[) ]+$/g, '');
        return this._options[variable]?._template.type === 'Variable' ? variable : null;
    }

    setProperty(name, property, key, value) {
        let option = this._options[name];

        for (let i = 0; i < key.length; i++) {
            if ( ! option.getChild)
                return false;

            option = option.getChild(key[i]);
            if ( ! option)
                return false;
        }

        option.setProperty(property, value);

        return true;
    }

    getHeading(): string | null {
        let option = this.getOption('results//heading');
        if (option)
            return option.getValue();
        return null;
    }

    getAnnotation(address): string | null {
        let option = this.getOption('results//' + address);
        if (option)
            return option.getValue();
        return null;
    }

    setValues(values: {[name: string]: any}, initializeOnly?: boolean) {
        let changed = false;
        for (let name in values) {
            let value = values[name];
            if (value === undefined) {
                console.log("option '" + name + "' not set!");
                continue;
            }
            else if (name.startsWith('results/')) {  // results options
                if (name in this._options) {
                    // results options / params are notified as cleared by
                    // having values of null
                    if (value === null) {
                        delete this._options[name];
                        changed = true;
                    }
                    else
                        changed = this._options[name].setValue(value) || changed;
                }
                else {
                    if (value !== null) {
                        this._options[name] = new OptionTypes.Option({}, value, true);
                        changed = true;
                    }
                }
            }
            else if (name in this._options) {
                let option = this._options[name];
                let apply = true;
                for (let handle of this._changingHandles) {
                    let result = handle(option, value, initializeOnly);
                    if (result.cancel) {
                        apply = ! result.cancel;
                        break;
                    }

                    value = result.value;
                }
                if (apply) {
                    changed = this._options[name].setValue(value) || changed;
                }
            }
        }

        return changed;
    }

    getValues() {
        var values: { [name: string]: any } = { };
        for (let name in this._options) {
            let value = this._options[name].getValue();
            if (value !== undefined)
                values[name] = value;
        }

        return values;
    }
}

export default Options;
