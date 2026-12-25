'use strict';

import GetRequestDataSupport, { RequestDataSupport } from './requestdatasupport';
import { FormatDef, StringFormat } from './formatdef';
import interactionManager from '../common/interactionmanager';
import { h, rich }  from '../common/htmlelementcreator';
import type LayoutGrid from './layoutgrid';
import { VerticalAlignment } from './layoutcell';
import OptionControl, { GridOptionControlProperties } from './optioncontrol';

export type LevelSelectorProperties = GridOptionControlProperties<string | null> & {
    allowNone: boolean;
    variable: string;
    format: StringFormat;
}

/** a level, as the variable's column has it (the custom variables' levels
 * have only a label) */
type Level = {
    label: string;
    filtered?: boolean;
    treatAsMissing?: boolean;
}

/**
 * A box to choose a level of a variable in.
 *
 * It shows the level chosen, though it may be gone, or with none chosen, the
 * default level. It only sets its option when the user picks a level: a
 * change to the data, or a panel being shown, changes no options.
 */
export class LevelSelector extends OptionControl<LevelSelectorProperties> {

    label: HTMLElement = null;
    input: HTMLSelectElement;
    dataSupport: RequestDataSupport;
    levels: Level[] = [];
    // what each item in the box stands for: a level's label, or null for none
    _items: (string | null)[] = [];
    _updateCount = 0;
    enabled = true;
    none = '- None -';

    constructor(params: LevelSelectorProperties, parent) {
        super(params, parent);

        this.dataSupport = GetRequestDataSupport(this);

        this.setRootElement(h('div', { style: 'white-space: nowrap;', class: 'silky-list-item silky-format-string' }));
    }

    protected override registerProperties(properties) {
        super.registerProperties(properties);

        this.registerSimpleProperty('format', FormatDef.string);
        this.registerOptionProperty('variable');
        this.registerOptionProperty('allowNone');
    }

    override onPropertyChanged(name) {
        super.onPropertyChanged(name);

        if (name === 'variable') {
            this.update();
        }
        else if (name === 'enable') {
            this.enabled = this.getPropertyValue(name);
            this.input.disabled = this.enabled === false;
            if (this.label !== null) {
                if (this.enabled)
                    this.label.classList.remove('disabled-text');
                else
                    this.label.classList.add('disabled-text');
            }
        }
    }

    onDataChanged(data: { dataType: string }) {
        // the levels the analysis is given depend on the filters and the
        // missing values too, which dataInfo doesn't tell of
        if (data.dataType === 'columns')
            this.update();
    }

    override onRenderToGrid(grid: LayoutGrid, row, column, owner) {

        let label = this.getPropertyValue('label');
        if (label === null)
            label = '';
        label = this.translate(label);

        let columnUsed = 0;
        let cell = null;
        let id = interactionManager.nextAriaId('ctrl');
        if (label !== '') {
            this.label = h('label', { for: id, class: `silky-option-combo-label silky-control-margin-${this.getPropertyValue('margin')}`, style: 'display: inline; white-space: nowrap;' }, rich(label));
            cell = grid.addCell(column, row, this.label);
            cell.setAlignment('left', 'center');
            columnUsed += 1;
        }

        this.input = h('select', { id: id, class: `silky-option-input silky-option-combo-input jmv-level-selector silky-control-margin-${this.getPropertyValue('margin')}` });

        this.update();
        this.input.addEventListener('change', (event) => {
            const label = this._items[this.input.selectedIndex];
            if (label !== undefined)
                this.setValue(label);
        });

        let spans = { rows: 1, columns: 1 };
        let vAlign: VerticalAlignment = 'top';
        if (columnUsed === 0 && this.hasProperty('cell')) {
            spans = { rows: 1, columns: 2 };
            vAlign = 'center';
        }

        cell = grid.addCell(column + columnUsed, row, this.input, { spans, vAlign });
        cell.setAlignment('left', 'center');

        columnUsed += 1;

        return { height: 1, width: columnUsed };
    }

    /** reads the variable's levels again, and shows them */
    update() {
        this._updateCount += 1;
        const requestId = this._updateCount;
        const variable = this.getPropertyValue('variable');
        let promise = this.dataSupport.requestData('column', { columnName: variable, properties: [ 'measureType', 'levels' ] });
        promise.then(rData => {

            if (this.isDisposed || ! this.input || requestId !== this._updateCount)
                return;

            let enabled = this.enabled && rData.measureType !== 'continuous';

            if (this.label !== null) {
                if (enabled)
                    this.label.classList.remove('disabled-text');
                else
                    this.label.classList.add('disabled-text');
            }
            this.input.disabled = enabled === false;

            this.levels = rData.levels ?? [];
            this._showLevels();
        });
    }

    override onOptionValueChanged(key, data) {
        super.onOptionValueChanged(key, data);
        if (this.input)
            this._showLevels();
    }

    _showLevels() {
        const allowNone = this.getPropertyValue('allowNone') === true;
        const chosen = this.getSourceValue() ?? null;

        this._items = this.levels.map((level) => level.label);
        if (allowNone)
            this._items.unshift(null);
        const items = this._items.map((label) => h('option', {}, label ?? this.none));

        const shown = (chosen === null && ! allowNone) ? this._defaultLevel() : chosen;
        let index = this._items.indexOf(shown);

        // a level that's gone is still the one chosen. it's shown, but can't
        // be picked again once another is. (with no variable, there's nothing
        // for it to be missing from)
        const gone = index === -1 && chosen !== null && this.getPropertyValue('variable') !== null;
        if (gone) {
            index = items.length;
            items.push(h('option', { disabled: '' }, chosen));
        }

        this.input.classList.toggle('level-gone', gone);
        this.input.replaceChildren(...items);
        this.input.selectedIndex = index;
    }

    /**
     * The label of the level that having none chosen means: the one at the
     * option's defaultLevelIndex among those the analysis is given, or the
     * last of them, if there are too few. The server works out the same one
     * for the engine (see Columns.default_level(), in references.py).
     */
    _defaultLevel(): string | null {
        const requiresMissings = this.dataSupport.requiresMissings();
        const given = this.levels.filter((level) => ! level.filtered && (requiresMissings || ! level.treatAsMissing));
        if (given.length === 0)
            return null;
        // from the .a.yaml, which the server has too, and not from the
        // control's own definition, which it doesn't
        const properties: any = this.getOption().getProperties(this.getFullKey(), null);
        return given[Math.min(properties.defaultLevelIndex ?? 0, given.length - 1)].label;
    }
}

export default LevelSelector;
