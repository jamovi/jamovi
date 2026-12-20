from typing import TypeAlias
from uuid import uuid4

import pytest

from jamovi.server.dataset import Column
from jamovi.server.dataset import DataSet
from jamovi.server.dataset import ColumnType
from jamovi.server.dataset import MeasureType
from jamovi.server.dataset import DataType


ColumnProperty: TypeAlias = bool | str | int | ColumnType | MeasureType


def test_column_data_types(empty_dataset):
    """test if column data types change accordingly"""
    dataset = empty_dataset

    fred = dataset.append_column("fred")
    fred.change(data_type=DataType.INTEGER, measure_type=MeasureType.CONTINUOUS)

    jim = dataset.append_column("jim")
    jim.change(data_type=DataType.TEXT, measure_type=MeasureType.NOMINAL)

    will = dataset.append_column("will")
    will.change(data_type=DataType.INTEGER, measure_type=MeasureType.NOMINAL)

    assert fred.data_type is DataType.INTEGER
    assert jim.data_type is DataType.TEXT
    assert will.data_type is DataType.INTEGER


@pytest.mark.parametrize(
    ("property_name", "value"),
    [
        ("auto_measure", True),
        ("auto_measure", False),
        ("column_type", ColumnType.DATA),
        ("column_type", ColumnType.COMPUTED),
        ("description", "the fish was delish äüïöëÿ"),
        ("formula", "6 + 2 - 3"),
        ("formula_message", "your formula is bad"),
        ("id", 7),
        ("import_name", "bruce äüïöëÿ"),
        ("measure_type", MeasureType.CONTINUOUS),
        ("name", "fred äüïöëÿ"),
    ],
)
def test_columns_persist_properties(
    empty_column: Column,
    property_name: str,
    value: ColumnProperty,
):
    """Column properties are persisted."""
    # GIVEN a column
    column = empty_column

    # WHEN i change its property values
    setattr(column, property_name, value)

    # THEN the property values are persisted
    assert getattr(column, property_name) == value


@pytest.mark.parametrize(
    ("index",),
    [
        (0,),
        (1,),
        (2,),
        (3,),
    ],
)
def test_column_insertion(
    simple_dataset: DataSet,
    index: int,
):
    """Test column insertions"""
    # GIVEN a simple dataset with 3 columns, a name, and an index
    new_name = str(uuid4())

    # WHEN inserting new columns
    column_names = list(map(lambda x: x.name, simple_dataset))
    simple_dataset.insert_column(index, new_name)

    # THEN the column names after are what they should be
    column_names_after = list(map(lambda x: x.name, simple_dataset))
    column_names.insert(index, new_name)
    assert column_names == column_names_after


@pytest.mark.parametrize(
    ("index",),
    [
        (0,),
        (1,),
        (2,),
    ],
)
def test_column_deletion(
    simple_dataset: DataSet,
    index: int,
):
    """Test column deletions"""
    # GIVEN a simple dataset with 3 columns and an index

    # WHEN deleting a column
    column_names = list(map(lambda x: x.name, simple_dataset))
    simple_dataset.delete_columns(index, index)

    # THEN the column names after are what they should be
    column_names_after = list(map(lambda x: x.name, simple_dataset))
    del column_names[index]
    assert column_names == column_names_after


NA = -2147483648


@pytest.mark.parametrize(
    "order",
    [
        (1, 3, 5, 7, 9),  # ascending
        (9, 7, 5, 3, 1),  # descending
        (5, 9, 1, 7, 3),  # neither
        (5,),
        (),
    ],
)
def test_integer_level_lookup(empty_column: Column, order: tuple[int, ...]):
    """Levels are found by value, whichever order they're in"""
    # GIVEN an integer column with levels in a particular order
    column = empty_column
    column.change(data_type=DataType.INTEGER, measure_type=MeasureType.NOMINAL)
    for value in order:
        column.append_level(value, f"label {value}")
    assert [level[0] for level in column.levels] == list(order)

    # THEN each level can be found
    for value in order:
        assert column.has_level(value)
        assert column.get_label(value) == f"label {value}"

    # AND values below, between, and above the levels aren't
    for value in {-1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10} - set(order):
        assert not column.has_level(value)
        with pytest.raises(RuntimeError, match=f"level {value} not found"):
            column.get_label(value)

    # AND a missing value has an empty label, rather than being an error
    assert not column.has_level(NA)
    assert column.get_label(NA) == ""


@pytest.mark.parametrize(
    "order",
    [
        (1, 2, 3, 4),  # ascending
        (3, 1, 4, 2),  # not ascending
    ],
)
def test_setting_values_uses_existing_levels(
    empty_dataset: DataSet,
    order: tuple[int, ...],
):
    """Setting values makes use of the levels, whichever order they're in"""
    # GIVEN an integer column with pinned levels in a particular order
    column = empty_dataset.append_column("fred")
    column.change(data_type=DataType.INTEGER, measure_type=MeasureType.NOMINAL)
    empty_dataset.set_row_count(6)
    for value in order:
        column.append_level(value, f"label {value}", pinned=True)

    # WHEN values are set
    values = [4, 1, 3, 1, NA, 4]
    column.set_values(0, values, initing=True)
    empty_dataset.refresh_filter_state()

    # THEN no levels are added, moved or relabelled
    assert [level[:2] for level in column.levels] \
        == [(value, f"label {value}") for value in order]
    assert column.get_values(0, 6) == values

    # AND the counts belong to the right levels: only 2 is unused
    column.trim_levels = True
    assert [level[0] for level in column.levels if level[4]] == [2]


def test_setting_value_with_no_level_adds_level(empty_dataset: DataSet):
    """Values without a level are given one"""
    # GIVEN a column with levels which aren't in order
    column = empty_dataset.append_column("fred")
    column.change(data_type=DataType.INTEGER, measure_type=MeasureType.NOMINAL)
    empty_dataset.set_row_count(2)
    for value in (5, 9, 1):
        column.append_level(value, str(value), pinned=True)

    # WHEN a value with no level is set (twice)
    column.set_values(0, [7, 7], initing=True)

    # THEN one level is added for it
    assert [level[0] for level in column.levels] == [5, 9, 1, 7]
    assert column.get_label(7) == "7"


@pytest.mark.parametrize("order", [(1, 2, 3), (3, 1, 2)])
def test_import_value_lookup(empty_dataset: DataSet, order: tuple[int, ...]):
    """Import values are found by value, whichever order the levels are in"""
    # GIVEN a text column whose levels have import values
    column = empty_dataset.append_column("fred")
    column.change(data_type=DataType.TEXT, measure_type=MeasureType.NOMINAL)
    empty_dataset.set_row_count(3)
    for value in order:
        column.append_level(value, f"label {value}", f"import {value}", pinned=True)
    column.set_values(0, [1, 2, 3], initing=True)

    # WHEN a missing value refers to an import value
    column.set_missing_values(["== 'import 3'"])

    # THEN only the row with that import value is missing
    assert [column.should_treat_as_missing(i) for i in range(3)] \
        == [False, False, True]


@pytest.mark.parametrize(
    ("missing", "value"),
    [
        (5, 3),  # inserted next to a missing level
        (3, 3),  # the inserted level is the missing one
        (1, 0),  # inserted at either end
        (0, 0),
        (9, 10),
        (10, 10),
    ],
)
@pytest.mark.parametrize("descending", [False, True])
def test_insert_level_treat_as_missing(
    empty_column: Column,
    descending: bool,
    missing: int,
    value: int,
):
    """Inserting a level leaves each level with the right treat-as-missing"""
    # GIVEN an integer column with ordered levels, and a missing value
    column = empty_column
    column.change(data_type=DataType.INTEGER, measure_type=MeasureType.NOMINAL)
    column.set_missing_values([f"== {missing}"])
    for existing in sorted((1, 5, 9), reverse=descending):
        column.append_level(existing, f"label {existing}")

    # WHEN a level is inserted
    column.insert_level(value, f"label {value}", pinned=True)

    # THEN it goes in order, and only the missing level is treated as missing
    expected = sorted((1, 5, 9, value), reverse=descending)
    assert [(level[0], level[1], level[5]) for level in column.levels] \
        == [(v, f"label {v}", v == missing) for v in expected]

    # AND only the inserted level is pinned
    assert [level[0] for level in column.levels if level[3]] == [value]
