"""References to columns, and to levels, in analyses' options.

A reference is an int, the id of a column in the analysis' data set, or a
string, a name that didn't resolve to a column (from a file whose column is
missing, say). An id resolves to the column with it, if there is one and it
isn't virtual; otherwise it dangles, and is named from the data set's record
of retired columns (DataSetModel.retired_columns). A string, and a dangling
id, bind by name: to the column with their name, if one appears. The weights
analysis' reference is the one that doesn't (see Analysis.binds_by_name).

The engine, the options panel and files take names (see name()), and names
coming in become ids (see reference()).

A Level option refers to a level by its column's id and its import value,
which neither a relabel nor a reorder changes, nor a change of data type. It
has the level's label too, from when the option was set, to go by if the
level is gone (or its column is). A label that matched no level is a string,
and None is the option's default level (see Analysis.to_engine()). The
engine, the options panel and files take labels (see level_label()), and
labels coming in become levels (see LevelReader).
"""

from typing import Any
from typing import Iterable
from typing import NamedTuple
from typing import TypedDict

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


class LevelReference(TypedDict):
    """A level, as options hold it. Options are compared as they're written,
    so its names always go in this order (as they do in the client's
    columnreferences.ts)"""
    column: int  # the id of the column it's a level of
    value: str  # its import value
    label: str  # its label, when the option was set


def is_level(value: Any) -> bool:
    """Whether value, where a level goes, refers to one (and isn't a label
    that matched none, or None)"""
    return (isinstance(value, dict)
        and is_reference(value.get('column')) and not isinstance(value['column'], str)
        and isinstance(value.get('value'), str)
        and isinstance(value.get('label'), str))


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

    def level_label(self, level: LevelReference | str | None) -> str | None:
        """What's given out for a level, to the engine, the options panel or
        a file: its current label, or if it's gone, the one held. A label, or
        None, is given as it is"""
        if not is_level(level):
            return level
        for found in self.levels(level['column']):
            if found.value == level['value']:
                return found.label
        return level['label']

    def has_level(self, level: LevelReference) -> bool:
        """Whether a level is there (and its column is)"""
        return any(found.value == level['value'] for found in self.levels(level['column']))

    def find_level(self, column_id: int, label: str, *, by_value: bool = False) -> LevelReference | None:
        """The level with this label, coming in, of the live column with this
        id, or None: the first, if there are two. With by_value, if none has
        the label, it's the one that was imported or entered as it (which was
        its label, until it was first relabelled)"""
        levels = self.levels(column_id)
        found = next((level for level in levels if level.label == label), None)
        if found is None and by_value:
            found = next((level for level in levels if level.value == label), None)
        if found is None:
            return None
        return LevelReference(column=column_id, value=found.value, label=found.label)


class LevelReader:
    """Reads labels coming in (from a file, or back from the engine) as the
    levels of their variables' columns. The label is held as it came in. One
    that matches no level stays a label"""

    def __init__(self, columns: Columns, *, by_value: bool = False):
        # by_value: see Columns.find_level()
        self._columns = columns
        self._by_value = by_value
        self._given: dict[tuple[int | str | None, str], LevelReference | str | None] = { }

    def _key(self, variable: Reference | None) -> int | str | None:
        # the column a variable refers to, or its name while it's missing
        if not is_reference(variable):
            return None
        column_id = self._columns.resolve(variable)
        return self._columns.name(variable) if column_id is None else column_id

    def gave(self, level: LevelReference | str | None, variable: Reference | None, label: str | None):
        """Notes that label was given out for level, of variable, which it's
        then read back as: though it's been relabelled since, or is gone, or
        was None, for which the engine is given the default level's label"""
        if label is None:
            return
        key = (self._key(variable), label)
        # (where two had the label, a level comes before a label that matched
        # none, and None last)
        if key not in self._given or (level is not None and not is_level(self._given[key])):
            self._given[key] = level

    def read(self, level: Any, variable: Reference | None) -> LevelReference | str | None:
        """What's held for level, of variable, as it came in"""
        if not isinstance(level, str):
            return level
        column = self._key(variable)
        given = self._given.get((column, level), level)
        if given is None or (is_level(given) and self._columns.has_level(given)):
            return given
        if isinstance(column, int):
            found = self._columns.find_level(column, level, by_value=self._by_value)
            if found is not None:
                return LevelReference(column=found['column'], value=found['value'], label=level)
        return given
