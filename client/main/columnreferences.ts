'use strict';

/*
 * Column references, in analyses' options, as the server has them (see
 * server/jamovi/server/references.py). A reference is a number, the id of a
 * column, or a string, a name that didn't resolve to a column (from a file
 * whose column is missing, say). An id resolves to the column with it, if
 * there is one and it isn't virtual; otherwise it dangles, and is named from
 * the data set's record of retired columns. A string, and a dangling id,
 * bind by name: to the column with their name, if one appears. The weights
 * analysis' reference is the one that doesn't.
 *
 * Compare references strictly: a column named '1' is '1', and id 1 is 1.
 *
 * A Level option refers to a level by its column's id and its import value,
 * with its label from when the option was set, to go by if it's gone. It's a
 * string if its label matched no level, or null for the default level.
 */

import type { ColumnType } from './dataset';

export type ColumnReference = number | string;

/**
 * A level, as options hold it. The server compares options as they're
 * written, so its names always go in this order
 */
export type LevelReference = {
    /** the id of the column it's a level of */
    column: number,
    /** its import value, which neither a relabel nor a reorder changes */
    value: string,
    /** its label, when the option was set */
    label: string,
};

export interface ReferencedColumn {
    id: number;
    name: string;
    columnType: ColumnType;
    /** none, if it's continuous, say */
    levels?: { label: string, importValue: string }[] | null;
}

/** The data set, as references see it (DataSetViewModel) */
export interface ReferencedColumns {
    getColumnById(id: number): ReferencedColumn | undefined;
    /** the column with this name, unless it's virtual */
    getColumnByName(name: string): { id: number, name: string } | undefined;
    /** the name of a column gone in this session */
    getRetiredColumnName(id: number): string | undefined;
}

function isLive(columns: ReferencedColumns, id: number): boolean {
    const column = columns.getColumnById(id);
    // 'none' is ColumnType.NONE, a virtual column (the enum is imported as a
    // type only, so this module doesn't bring in the data set model)
    return column !== undefined && (column.columnType as string) !== 'none';
}

/**
 * The id of the column a reference refers to, or null: the column with its
 * id, if it's live. With bind, a string, or a dangling id, refers to the
 * column with its name (a dangling id's from the record).
 */
export function resolve(columns: ReferencedColumns, reference: ColumnReference, bind = true): number | null {
    if (typeof reference === 'number') {
        if (isLive(columns, reference))
            return reference;
        if ( ! bind)
            return null;
        const name = columns.getRetiredColumnName(reference);
        return name === undefined ? null : (columns.getColumnByName(name)?.id ?? null);
    }
    if ( ! bind)
        return null;
    return columns.getColumnByName(reference)?.id ?? null;
}

/**
 * The name a reference binds by: a string's, or a dangling id's from the
 * record. null for a live id, which goes by its id.
 */
export function goesBy(columns: ReferencedColumns, reference: ColumnReference): string | null {
    if (typeof reference === 'number') {
        if (isLive(columns, reference))
            return null;
        return columns.getRetiredColumnName(reference) ?? null;
    }
    return reference;
}

/**
 * A reference as a name, for the options panel: a live column's name, a
 * dangling id's from the record, or a string as it is. null for an id
 * that's neither (which shouldn't happen).
 */
export function nameOf(columns: ReferencedColumns, reference: ColumnReference): string | null {
    if (typeof reference === 'number') {
        if (isLive(columns, reference))
            return columns.getColumnById(reference)?.name ?? null;
        return columns.getRetiredColumnName(reference) ?? null;
    }
    return reference;
}

/** whether value, where a level goes, refers to one (and isn't a label that
 * matched none, or null) */
export function isLevel(value: unknown): value is LevelReference {
    if (value === null || typeof value !== 'object')
        return false;
    const { column, value: importValue, label } = value as Partial<LevelReference>;
    return Number.isInteger(column) && typeof importValue === 'string' && typeof label === 'string';
}

/** the levels of the column with this id, if it's live */
function levelsOf(columns: ReferencedColumns, id: number) {
    return (isLive(columns, id) && columns.getColumnById(id)?.levels) || [ ];
}

/** whether a level is there (and its column is) */
export function isLiveLevel(columns: ReferencedColumns, level: LevelReference): boolean {
    return levelsOf(columns, level.column).some((live) => live.importValue === level.value);
}

/**
 * A level's label, for the options panel: its current one, or if it's gone,
 * the one held. A string is a label.
 */
export function labelOf(columns: ReferencedColumns, level: LevelReference | string): string {
    if (typeof level === 'string')
        return level;
    const live = levelsOf(columns, level.column).find((live) => live.importValue === level.value);
    return live?.label ?? level.label;
}

/** The level with this label, of the column with this id, or null: the
 * first, if there are two */
export function findLevel(columns: ReferencedColumns, id: number, label: string): LevelReference | null {
    const live = levelsOf(columns, id).find((live) => live.label === label);
    return live ? { column: id, value: live.importValue, label: live.label } : null;
}

/** a change to one of these makes a difference to the analyses using the column */
const COLUMN_CHANGES = [
    'deleted', 'nameChanged', 'transformChanged', 'parentIdChanged', 'activeChanged',
    'columnTypeChanged', 'measureTypeChanged', 'dataTypeChanged', 'levelsChanged',
    'formulaChanged', 'dataChanged', 'missingValuesChanged', 'descriptionChanged',
];

/**
 * whether an analysis is affected by the changes of a columnsChanged event
 * (see Instance._columnsChanged()). columns is the data set after them
 */
export function affectedBy(analysis: { getUsingColumns(): ColumnReference[], bindsByName: boolean }, changes: any[], columns: ReferencedColumns): boolean {
    const references = analysis.getUsingColumns();
    const bind = analysis.bindsByName;

    const ids = new Set<number>();
    const names = new Set<string>();
    for (const reference of references) {
        if (typeof reference === 'number')
            ids.add(reference);
        const id = resolve(columns, reference, bind);
        if (id !== null)
            ids.add(id);
        if (bind) {
            const name = goesBy(columns, reference);
            if (name !== null)
                names.add(name);
        }
    }

    for (const change of changes) {
        if (ids.has(change.id) && COLUMN_CHANGES.some((property) => change[property]))
            return true;
        // the names it took or gave up (a virtual column has none)
        const taken = [ ];
        if (change.deleted)
            taken.push(change.name);
        else if (change.nameChanged)
            taken.push(change.oldName, change.name);
        else if (change.created)
            taken.push(change.name);
        if (taken.some((name) => name && names.has(name)))
            return true;
    }
    return false;
}
