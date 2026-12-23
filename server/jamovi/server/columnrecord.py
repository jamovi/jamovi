
import copy
import math
import sys
from array import array
from itertools import chain
from itertools import islice

from jamovi.core import ColumnType
from jamovi.core import DataType
from jamovi.core import MeasureType


MISSING = -2147483648


class ColumnRecord:

    """A column as it was before a change, for the change's undo to put back

    Undoing a change can't be done by making the opposite one. Writing a cell
    can add and remove levels, and change the column's type, and converting a
    column's values to another type and back can lose something. So this has
    what a change can alter besides the cells it writes, which are in the
    undo's blocks of cells. Where the type changed it has every cell."""

    def __init__(self, column):
        self._column_type = column.column_type
        self._data_type = column.data_type
        self._measure_type = column.measure_type
        self._missing_values = column.missing_values
        self._dps = column.dps
        # (value, label, import value, pinned) of each
        self._levels = self._levels_of(column)
        # every cell, raw. a text one is the position of its level in _levels,
        # unless it's an ID, which has no levels
        self._cells = None
        # what compact() has in place of _levels
        self._levels_flat = None
        self._levels_changed = None

    def add_cells(self, column):
        """add every cell, for a change of type, before it's made"""
        if self._cells is not None:
            return

        rows = range(column.row_count)
        if column.data_type is DataType.DECIMAL:
            self._cells = array('d', map(column.raw, rows))
        elif column.data_type is DataType.TEXT and column.measure_type is MeasureType.ID:
            self._cells = [ column.get_value(row_no) for row_no in rows ]
        elif column.data_type is DataType.TEXT:
            # the change can have written cells already, whose levels aren't in
            # _levels, but those are among the cells restore() is given
            positions = self._positions()
            recode = { i: positions.get(import_value or label, MISSING)
                for i, (_, label, import_value, _) in enumerate(self._levels_of(column)) }
            recode[MISSING] = MISSING
            self._cells = array('i', (recode[column.raw(row_no)] for row_no in rows))
        else:
            self._cells = array('i', map(column.raw, rows))

    def matches(self, column):
        """whether the column is as it was, besides the cells written"""
        return (self._cells is None
            and column.column_type is self._column_type
            and column.data_type is self._data_type
            and column.measure_type is self._measure_type
            and column.missing_values == self._missing_values
            and column.dps == self._dps
            and self._levels_of(column) == self._levels)

    def compact(self, column):
        """once the change is made, take less space: a column can have as many
        levels as cells, so where few of them changed, keep just those. column
        is None if the change deleted it"""
        if column is not None:
            levels = self._levels_of(column)
            before = set(self._levels)
            after = set(levels)
            removed = [ (i, level) for i, level in enumerate(self._levels) if level not in after ]
            added = [ level for level in levels if level not in before ]
            if (len(removed) + len(added) < len(self._levels)
                    and self._changed_back(levels, removed, added) == self._levels):
                self._levels_changed = (removed, added)
        if self._levels_changed is None:
            self._levels_flat = list(chain.from_iterable(self._levels))
        self._levels = None

    def expand(self, column):
        """before the change is undone, and so before the undo alters the
        column at all, the record as it was before compact()"""
        record = copy.copy(self)
        if self._levels_changed is not None:
            record._levels = self._changed_back(self._levels_of(column), *self._levels_changed)
        else:
            record._levels = list(zip(*[ iter(self._levels_flat) ] * 4))
        return record

    @property
    def size(self):
        """the space used once compact, in bytes"""
        size = 0
        if self._levels_changed is not None:
            removed, added = self._levels_changed
            for level in chain((level for _, level in removed), added):
                size += sys.getsizeof(level) + sum(map(sys.getsizeof, level))
        else:
            size += sys.getsizeof(self._levels_flat)
            # a level's label and import value are usually the same string
            size += sum(map(sys.getsizeof, { id(x): x for x in self._levels_flat }.values()))
        if self._cells is not None:
            size += sys.getsizeof(self._cells)
            if isinstance(self._cells, list):
                size += sum(map(sys.getsizeof, self._cells))
        return size

    def restore(self, column, written):
        """put the column back as it was. written has the cells the change
        wrote, as they were, by row: text by import value, and None if missing.
        the others are as they were already, or if the type changed, are in the
        record"""

        column.column_type = self._column_type
        if self._column_type is ColumnType.NONE:
            written = dict.fromkeys(range(column.row_count))  # it was empty

        if column.data_type is not self._data_type or column.measure_type is not self._measure_type:
            column.change(data_type=self._data_type, measure_type=self._measure_type)
            if column.measure_type is not self._measure_type:
                column.set_measure_type(self._measure_type)  # to none
            # what these match depends on the type
            column.set_missing_values(self._missing_values)
        elif column.missing_values != self._missing_values:
            column.set_missing_values(self._missing_values)

        cells = dict(enumerate(self._cells or ()))
        cells.update(self._raw(written))
        # rows the change added are gone already
        cells = { row_no: value for row_no, value in cells.items() if row_no < column.row_count }

        # only what differs is written, as the column's previous type is kept
        # until a cell is written (see ColumnW::changeDMType())
        if column.has_levels:
            same_levels = self._levels_of(column) == self._levels
            differing = [ (row_no, value) for row_no, value in cells.items()
                if not same_levels or value != column.raw(row_no) ]
            if differing or not same_levels:
                column.restore_levels(self._levels, differing)
        else:
            for row_no, value in cells.items():
                current = column.get_value(row_no)
                if value != current and not (value != value and current != current):
                    column.set_value(row_no, value)

        if column.data_type is DataType.DECIMAL and column.dps != self._dps:
            column.dps = self._dps

    def _raw(self, written):
        """cells as restore() is given them, as they are in _cells"""
        positions = None
        missing = MISSING
        if self._data_type is DataType.DECIMAL:
            missing = math.nan
        elif self._data_type is DataType.TEXT and self._measure_type is MeasureType.ID:
            missing = ''
        elif self._data_type is DataType.TEXT:
            positions = self._positions()

        return { row_no: missing if value is None else positions[value] if positions else value
            for row_no, value in written.items() }

    def _positions(self):
        """the positions of the text levels, by import value"""
        return { import_value or label: i
            for i, (_, label, import_value, _) in enumerate(self._levels) }

    @staticmethod
    def _levels_of(column):
        # the value of a text level is only its position, so is left out
        is_text = column.data_type is DataType.TEXT
        return [ (None if is_text else value, label, label if import_value == label else import_value, pinned)
            for value, label, import_value, pinned, *_ in column.levels ]

    @staticmethod
    def _changed_back(levels, removed, added):
        """levels, without those added, and with those removed back where they
        were"""
        added = set(added)
        others = ( level for level in levels if level not in added )
        restored = [ ]
        for i, level in removed:
            restored.extend(islice(others, i - len(restored)))
            restored.append(level)
        restored.extend(others)
        return restored
