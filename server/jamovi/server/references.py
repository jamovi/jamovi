"""Column references, in analyses' options.

A reference is an int, the id of a column in the analysis' data set, or a
string, a name that didn't resolve to a column (from a file whose column is
missing, say). An id resolves to the column with it, if there is one and it
isn't virtual; otherwise it dangles, and is named from the data set's record
of retired columns (DataSetModel.retired_columns). A string, and a dangling
id, bind by name: to the column with their name, if one appears. The weights
analysis' reference is the one that doesn't (see Analysis.binds_by_name).

The engine, the options panel and files take names (see name()), and names
coming in become ids (see reference()).
"""

from typing import Any
from typing import Iterable
from typing import NamedTuple

from jamovi.core import ColumnType


Reference = int | str


def is_reference(value: Any) -> bool:
    """Whether value, where a reference goes, is one: an id or a name"""
    return isinstance(value, str) or (isinstance(value, int) and not isinstance(value, bool))


class Level(NamedTuple):
    """A level of a column"""
    label: str
    value: str  # its import value, which a relabel doesn't change
    filtered: bool  # it has no rows left, and the column trims its levels
    missing: bool  # it's treated as missing


class Columns:
    """The columns of a data set, as references see them: the live ones (not
    virtual) by id and by name, and the record of retired ones. A snapshot:
    it doesn't follow changes to the data set. (A column's levels are read
    when they're first asked for, as most analyses have no use for them.)"""

    def __init__(self, columns: Iterable, retired: dict[int, str]):
        self._names: dict[int, str] = { }
        self._ids: dict[str, int] = { }
        self._columns: dict[int, Any] = { }
        self._levels: dict[int, list[Level]] = { }
        for column in columns:
            if column.column_type is ColumnType.NONE:
                continue
            self._names[column.id] = column.name
            self._ids[column.name] = column.id
            self._columns[column.id] = column
        self._retired = retired

    @staticmethod
    def of(dataset) -> 'Columns':
        """The columns of dataset, a DataSetModel"""
        return Columns(dataset, dataset.retired_columns)

    @property
    def names(self) -> dict[int, str]:
        """The live columns' names, by id"""
        return dict(self._names)

    def resolve(self, reference: Reference, *, bind: bool = True) -> int | None:
        """The id of the column reference refers to, or None: the column
        with its id, if it's live. With bind, a string, or a dangling id,
        refers to the column with its name (a dangling id's from the record)"""
        if isinstance(reference, int):
            if reference in self._names:
                return reference
            if not bind:
                return None
            name = self._retired.get(reference)
            return None if name is None else self._ids.get(name)
        if not bind:
            return None
        return self._ids.get(reference)

    def goes_by(self, reference: Reference) -> str | None:
        """The name reference binds by: a string's, or a dangling id's from
        the record. None for a live id, which goes by its id"""
        if isinstance(reference, int):
            if reference in self._names:
                return None
            return self._retired.get(reference)
        return reference

    def name(self, reference: Reference) -> str | None:
        """reference as a name, for the engine, the options panel or a file:
        a live column's name, a dangling id's from the record, or a string
        as it is. None for an id that's neither (which shouldn't happen)"""
        if isinstance(reference, int):
            name = self._names.get(reference)
            return self._retired.get(reference) if name is None else name
        return reference

    def reference(self, name: str) -> Reference:
        """name, coming in, as a reference: the id of the column with it, or
        the name, if no column has it"""
        return self._ids.get(name, name)

    def levels(self, column_id: int) -> list[Level]:
        """The levels of the live column with this id, in order. One without
        levels (a continuous one, say), or that isn't live, has none"""
        if column_id not in self._levels:
            column = self._columns.get(column_id)
            self._levels[column_id] = [ ] if column is None else [
                Level(label, import_value, filtered, missing)
                for _, label, import_value, _, filtered, missing in column.levels ]
        return self._levels[column_id]

    def default_level(self, column_id: int, index: int, requires_missings: bool) -> str | None:
        """The label of the default level of an option with none set: the
        one at index, among the levels the analysis is given (see readDF(),
        in the engine), or the last, if there are too few. None if it's
        given none. The options panel's LevelSelector shows the same one"""
        given = [ level for level in self.levels(column_id)
                  if not level.filtered and (requires_missings or not level.missing) ]
        if not given:
            return None
        return given[min(index, len(given) - 1)].label
