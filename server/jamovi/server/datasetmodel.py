
from __future__ import annotations

import asyncio
import typing
from contextlib import asynccontextmanager

from jamovi.core import DataSet
from jamovi.core import ColumnType
from jamovi.core import DataType
from jamovi.core import MeasureType

from jamovi.server.dataset import Store
from jamovi.server.dataset import ColumnRef
from jamovi.server.dataset import CellValueArea

from .transform import Transform
from .rowtracker import RowTracker
from .column import Column
from .utils import NullLog
from .permissions import Permissions

from .i18n import _

if typing.TYPE_CHECKING:
    from .project import Project


class _RWLock:

    def __init__(self):
        self._readers = 0
        self._write_locked = False
        self._condition = asyncio.Condition()

    async def acquire_read(self):
        async with self._condition:
            await self._condition.wait_for(lambda: not self._write_locked)
            self._readers += 1

    async def release_read(self):
        async with self._condition:
            self._readers -= 1
            if self._readers == 0:
                self._condition.notify_all()

    async def acquire_write(self):
        async with self._condition:
            await self._condition.wait_for(
                lambda: not self._write_locked and self._readers == 0)
            self._write_locked = True

    async def release_write(self):
        async with self._condition:
            self._write_locked = False
            self._condition.notify_all()


class DataSetModel:
    """A single data set (one table) within a project.

    Wraps a core DataSet with column/transform bookkeeping, filters, weights
    and row/cell edit tracking. Document-level state (title, path, analyses)
    lives on the owning Project.
    """

    N_VIRTUAL_COLS = 5
    N_VIRTUAL_ROWS = 50

    _project: Project | None
    _dataset: DataSet | None
    _store: Store | None
    _id: int
    _name: str
    _retired_columns: dict[int, str]
    _output_column_ids: dict[tuple[int, str, str], int]
    _filters_visible: bool
    _is_edited: bool = False
    _perms: Permissions
    _columns: list
    _transforms: list
    _next_id: int
    _transform_next_id: int
    _log: object
    _row_tracker: RowTracker
    _sort_keys: list[tuple[int, bool]]
    _search: tuple[str, list[int], bool] | None
    _view_order_valid: bool
    _view_order_rebuild: bool
    _view_order_stale: bool
    _view_remapped: bool

    def __init__(self, project: Project | None = None):
        self._project = project
        self._dataset = None
        self._store = None
        self._id = 0
        self._name = ''
        # a column's id is never another column's in a session, so that
        # whatever holds one can't come to mean another column. a column that
        # comes back (by an undo, say) comes back with its own
        self._retired_columns = { }  # see retired_columns
        self._newly_retired = [ ]  # see take_newly_retired()
        self._output_column_ids = { }  # see keep_output_column_id()
        self._filters_visible = True
        self._sort_keys = [ ]
        self._search = None  # only for this session; not saved, nor undoable
        self._search_terms: list[tuple] = [ ]  # likewise: (column id, text, whole cell, ticked levels' import values or None, missing ticked), all must match
        self._view_order_valid = False
        self._view_order_rebuild = True
        self._view_order_stale = False
        self._view_remapped = False  # whether the view order was remapped when last refreshed

        self._perms = Permissions.retrieve()
        # we check permissions in here so the file importers
        # don't have to check them

        self._columns = [ ]
        self._transforms = [ ]
        self._next_id = 1  # an id of zero is unasigned... zero is reserved for 'no column'
        self._transform_next_id = 1  # an id of zero is unasigned... zero is reserved for 'no transform'

        self._log = NullLog()
        self._row_tracker = RowTracker()
        self._rwlock = _RWLock()

    @asynccontextmanager
    async def attach(self, read_only: bool = False):
        if read_only:
            await self._rwlock.acquire_read()
            try:
                yield
            finally:
                await self._rwlock.release_read()
        else:
            await self._rwlock.acquire_write()
            try:
                yield
                # rebuilding the view order writes to the data set, so it's
                # done here, before readers are let in, rather than by the
                # first read to find it out of date
                if self._dataset is not None:
                    self.refresh_view_order()
            finally:
                await self._rwlock.release_write()

    @property
    def id(self) -> int:
        return self._id

    @id.setter
    def id(self, id: int):
        self._id = id

    @property
    def retired_columns(self) -> dict[int, str]:
        """The columns which have gone in this session: their names when they
        went, by id. A column which comes back (by an undo, say) is taken
        out."""
        return dict(self._retired_columns)

    def keep_output_column_id(self, column: Column):
        """Keep the id of an output column its analysis has stopped producing,
        to give it back if the analysis produces it again (see
        find_output_column_id()), so whatever holds it means that column
        still."""
        key = (column.output_analysis_id, column.output_option_name, column.output_name)
        self._output_column_ids[key] = column.id

    def find_output_column_id(self, analysis_id: int, option_name: str, output_name: str) -> int:
        """The id an output column had when its analysis stopped producing it,
        or 0 (see keep_output_column_id())"""
        id = self._output_column_ids.get((analysis_id, option_name, output_name), 0)
        if any(column.id == id for column in self):
            return 0
        return id

    def take_newly_retired(self) -> dict[int, str]:
        """The columns retired since this was last called which are still
        retired, with their names, by id (see retired_columns): for clients,
        with the change that retired them"""
        newly = { id: self._retired_columns[id] for id in self._newly_retired if id in self._retired_columns }
        self._newly_retired.clear()
        return newly

    @property
    def name(self) -> str:
        return self._name

    @name.setter
    def name(self, name: str):
        self._name = name

    @property
    def project(self) -> Project | None:
        return self._project

    @property
    def store(self) -> Store | None:
        return self._store

    @store.setter
    def store(self, store: Store | None):
        self._store = store

    def close(self):
        self._dataset = None
        if self._store is not None:
            self._store.close()
            self._store = None

    @property
    def filters_visible(self):
        return self._filters_visible

    @filters_visible.setter
    def filters_visible(self, visible):
        self._filters_visible = visible
        self.invalidate_view_order()

    @property
    def row_tracker(self):
        return self._row_tracker

    @property
    def total_edited_cell_count(self):
        count = 0
        for column in self._columns:
            if column.is_virtual:
                break
            count += column.cell_tracker.total_edited_count
        return count

    @property
    def ex_filtered(self):
        return not self._filters_visible

    @property
    def has_filters(self):
        return self.column_count > 0 and self[0].is_filter

    @property
    def sort_keys(self) -> list[tuple[int, bool]]:
        """the (column id, descending) pairs the view is sorted by"""
        return list(self._sort_keys)

    @sort_keys.setter
    def sort_keys(self, keys: list[tuple[int, bool]]):
        self._sort_keys = [ (int(column_id), bool(descending)) for column_id, descending in keys ]
        self.invalidate_view_order()

    @property
    def is_sorted(self):
        return len(self._sort_keys) > 0

    @property
    def search(self) -> tuple[str, list[int], bool] | None:
        """the (text, column ids, whole cell) the rows displayed match"""
        return self._search

    @search.setter
    def search(self, search: tuple[str, list[int], bool] | None):
        if search is not None and search[0] == '':
            search = None
        self._search = search
        self.invalidate_view_order()

    @property
    def is_searching(self):
        return self._search is not None or len(self._search_terms) > 0

    @property
    def search_terms(self) -> list[tuple]:
        return list(self._search_terms)

    @search_terms.setter
    def search_terms(self, terms: list[tuple]):
        # a text term needs text; a level list counts even with nothing ticked
        self._search_terms = [ (int(term[0]), term[1], bool(term[2]), None if len(term) < 4 or term[3] is None else list(term[3]), len(term) > 4 and bool(term[4]))
            for term in terms if term[1] != '' or (len(term) > 3 and term[3] is not None) ]
        self.invalidate_view_order()

    @property
    def is_view_remapped(self):
        """whether view rows differ from data set rows"""
        return self.is_sorted or self.is_searching or (self.ex_filtered and self.has_filters)

    @property
    def view_order_stale(self) -> bool:
        """whether edits have left the rows out of sort order"""
        self._ensure_view_order()
        return self._view_order_stale

    def invalidate_view_order(self, rebuild=True):
        """mark the view order as needing updating; rebuild re-sorts the
        rows, otherwise the rows displayed remain where they are"""
        self._view_order_valid = False
        self._view_order_rebuild = self._view_order_rebuild or rebuild

    def count_levels(self, column_id: int) -> list[int]:
        """each level's number of rows matching every search except the
        column's own, in level order, then the rows with no value"""
        terms = [ term for term in self._search_terms if term[0] != column_id ]
        ex_filtered = self.ex_filtered and self.has_filters
        return self._dataset.count_levels(column_id, ex_filtered, self._search, terms)

    def refresh_view_order(self) -> bool:
        """update the view order if invalidated; returns whether it changed"""
        if self._view_order_valid:
            return False

        # output columns are deleted without going through the controller
        ids = { column.id for column in self }
        if any(column_id not in ids for column_id, _ in self._sort_keys):
            self._sort_keys = [ key for key in self._sort_keys if key[0] in ids ]
            self._view_order_rebuild = True
        if self._search is not None and any(column_id not in ids for column_id in self._search[1]):
            self._search = None
            self._view_order_rebuild = True
        if any(term[0] not in ids for term in self._search_terms):
            self._search_terms = [ term for term in self._search_terms if term[0] in ids ]
            self._view_order_rebuild = True

        ex_filtered = self.ex_filtered and self.has_filters
        if self._view_order_rebuild or not (self.is_sorted or self.is_searching):
            changed = self._dataset.refresh_view_order(self._sort_keys, ex_filtered, self._search, self._search_terms)
            self._view_order_stale = False
        else:
            changed = self._dataset.update_view_order(ex_filtered, self._search, self._search_terms)
            self._view_order_stale = self.is_sorted and not self._dataset.is_view_order_sorted(self._sort_keys)

        self._view_order_valid = True
        self._view_order_rebuild = False
        # rows added or removed change the view order, but this only
        # matters to the client when view rows differ from data set rows
        was_remapped = self._view_remapped
        self._view_remapped = self.is_view_remapped
        return changed and (was_remapped or self._view_remapped)

    def _ensure_view_order(self):
        if not self._view_order_valid:
            self.refresh_view_order()

    @property
    def view_row_count(self) -> int:
        """the number of data set rows displayed"""
        self._ensure_view_order()
        return self._dataset.view_row_count

    def get_data_indices(self, view_start, view_count):
        """the data set rows displayed at a range of view rows

        view rows beyond those displayed correspond to the (as yet
        non-existent) rows beyond the end of the data set
        """
        self._ensure_view_order()
        n_view = self._dataset.view_row_count
        view_end = view_start + view_count
        indices = self._dataset.get_data_indices(view_start, view_count)
        indices.extend(range(self.row_count + max(view_start, n_view) - n_view, self.row_count + view_end - n_view))
        return indices

    def get_view_indices(self, data_indices):
        """the view rows displaying data set rows (omitting those not displayed)

        the (as yet non-existent) rows beyond the end of the data set
        correspond to the view rows beyond those displayed, and follow
        """
        self._ensure_view_order()
        n_rows = self.row_count
        n_view = self._dataset.view_row_count
        data_indices = list(data_indices)
        view_rows = list(self._dataset.get_view_indices([ index for index in data_indices if index < n_rows ]))
        view_rows.extend(n_view + index - n_rows for index in data_indices if index >= n_rows)
        return view_rows

    def set_values(self, columns: ColumnRef, row_offset: int, values: CellValueArea):
        self._dataset.set_values(columns, row_offset, values)

    def get_values(self, columns: ColumnRef, row_offset: int, n_rows: int) -> CellValueArea:
        assert self._dataset is not None
        return self._dataset.get_values(columns, row_offset, n_rows)

    def __getitem__(self, index_or_name):
        if isinstance(index_or_name, int):
            index = index_or_name
            return self._columns[index]
        elif isinstance(index_or_name, str):
            name = index_or_name
            for column in self:
                if column.name == name:
                    return column
            raise KeyError(name)
        else:
            raise ValueError

    def __iter__(self):
        return self._columns.__iter__()

    @property
    def columns_ex_hidden(self):
        for column in self:
            if not column.hidden:
                yield column

    def set_log(self, log):
        self._log = log

    def get_column_by_id(self, id):
        for column in self:
            if column.id == id:
                return column
        raise KeyError('No such column: ' + str(id))

    def get_column_by_name(self, name):
        for column in self:
            if column.name == name:
                return column
        raise KeyError('No such column: ' + name)

    def get_transform_by_id(self, id):
        for transform in self.transforms:
            if transform.id == id:
                return transform
        raise KeyError('No such transform: ' + str(id))

    def is_parent_of(self, parent, column, deep):
        if column.parent_id == parent.id:
            return True
        elif deep and column.parent_id > 0:
            return self.is_parent_of(parent, self.get_column_by_id(column.parent_id), True)
        else:
            return False

    def has_circular_parenthood(self, column):
        return self.is_parent_of(column, column, True)

    def remove_transform(self, id):
        i = 0
        transform = None
        while i < len(self._transforms):
            transform = self._transforms[i]
            if transform.id == id:
                del self._transforms[i]
                break
            else:
                i += 1
        return transform

    def append_transform(self, name, id=0, colour_index=0):
        use_id = self._transform_next_id
        if id != 0:
            if id < self._transform_next_id:
                for existing_transform in self.transforms:
                    if existing_transform.id == id:
                        raise KeyError('Transform id already exists: ' + str(id))
            elif id > self._transform_next_id:
                self._transform_next_id = id
            use_id = id

        new_transform = Transform(self)
        new_transform.id = use_id
        self.set_transform_name(new_transform, name)
        self.set_transform_colour_index(new_transform, colour_index)

        if use_id == self._transform_next_id:
            self._transform_next_id += 1
        self._transforms.append(new_transform)

        return new_transform

    def set_column_name(self, column, name):
        if name == '':
            filter_count = self.filter_column_count
            nIndex = column.index
            if column.index >= filter_count:
                nIndex = column.index - filter_count
            name = self._gen_column_name(nIndex)

        checked_name = name
        i = 2
        while self.check_for_column_name(checked_name, column):
            checked_name = name + ' (' + str(i) + ')'
            i += 1
        changed = column.name != checked_name
        column.name = checked_name

        return changed

    def set_transform_name(self, transform, name):
        if name == '':
            name = _('Transform {}').format(str(len(self._transforms) + 1))
        checked_name = name
        i = 2
        while self.check_for_transform_name(checked_name, transform):
            checked_name = name + ' (' + str(i) + ')'
            i += 1
        changed = transform.name != checked_name
        transform.name = checked_name

        return changed

    def set_transform_colour_index(self, transform, colour_index):
        if colour_index < 0 or self.check_for_transform_colour_index(colour_index, transform):
            colour_index = 0

        while self.check_for_transform_colour_index(colour_index, transform):
            colour_index += 1

        transform.colour_index = colour_index

    def check_for_transform_colour_index(self, colour_index, exclude_transform):
        for existing_transform in self.transforms:
            if colour_index == existing_transform.colour_index and existing_transform is not exclude_transform:
                return True

        return False

    def check_for_transform_name(self, name, exclude_transform):
        for existing_transform in self.transforms:
            if name == existing_transform.name and existing_transform is not exclude_transform:
                return True

        return False

    def check_for_column_name(self, name, exclude_column):
        for existing_column in self:
            if name == existing_column.name and existing_column is not exclude_column:
                return True

        return False

    def append_column(self, name, import_name=None, id=0):
        if import_name is None:
            import_name = name
        self._check_perms(column_count=self.column_count + 1)
        use_id = self._next_id
        if id != 0:
            if id < self._next_id:
                for existing_column in self:
                    if existing_column.id == id:
                        raise KeyError('Column id already exists: ' + str(id))
            elif id > self._next_id:
                self._next_id = id
            use_id = id

        column = self._dataset.append_column(name, import_name)
        column.id = use_id
        self._retired_columns.pop(use_id, None)

        if use_id == self._next_id:
            self._next_id += 1

        new_column = Column(self, column)
        new_column.index = self.total_column_count
        self._columns.append(new_column)
        return new_column

    def _check_perms(self, *args, row_count=None, column_count=None):
        if len(args) > 0:
            raise ValueError
        if row_count is not None and row_count > self._perms.dataset.maxRows:
            raise PermissionError(_('This session is limited to {} rows').format(
                self._perms.dataset.maxRows))
        if column_count is not None and column_count > self._perms.dataset.maxColumns:
            raise PermissionError(_('This session is limited to {} columns').format(
                self._perms.dataset.maxColumns))

    def set_row_count(self, count):
        self._check_perms(row_count=count)
        self._dataset.set_row_count(count)
        self.invalidate_view_order(rebuild=False)

    def delete_rows(self, start, end):
        # rows beyond those removed have new data set rows
        self.invalidate_view_order(rebuild=end < self.row_count - 1)
        self._dataset.delete_rows(start, end)
        self._recalc_all()

    def insert_rows(self, start, count):
        self._check_perms(row_count=self.row_count + count)
        self.invalidate_view_order(rebuild=start < self.row_count)
        self._dataset.insert_rows(start, start + count - 1)
        self._recalc_all()

    def insert_column(self, index, name=None, import_name=None, id=0):
        self._check_perms(column_count=self.column_count + 1)
        use_id = self._next_id
        if id != 0:
            if id < self._next_id:
                for existing_column in self:
                    if existing_column.id == id:
                        raise KeyError('Column id already exists: ' + str(id))
            elif id > self._next_id:
                self._next_id = id
            use_id = id

        filter_count = self.filter_column_count

        if name is None:
            nIndex = index
            if index >= filter_count:
                nIndex = index - filter_count
            name = self._gen_column_name(nIndex)

        if import_name is None:
            import_name = ''

        ins = self._dataset.insert_column(index, name, import_name)
        ins.auto_measure = True
        ins.id = use_id
        self._retired_columns.pop(use_id, None)  # back, by an undo say
        if use_id == self._next_id:
            self._next_id += 1

        child = self._dataset[index]
        column = Column(self, child)
        column.column_type = ColumnType.NONE
        self._columns.insert(index, column)

        index = 0
        for col in self:
            col.index = index
            index += 1

        return column

    def find_next_filter_id(self):
        id = -1
        for column in self._columns:
            if column.column_type is not ColumnType.FILTER:
                break
            if id < column.filter_no:
                id = column.filter_no

        return id + 1

    def update_filter_names(self):
        filter_index = 0
        subfilter_index = 1
        filters = []
        for column in self._columns:
            if column.column_type is not ColumnType.FILTER:
                break
            if column.filter_no in filters:
                column.name = 'F{} ({})'.format(filter_index, subfilter_index + 1)
                subfilter_index += 1
            else:
                column.name = _('Filter {}').format(filter_index + 1)
                if column.filter_no == -1:
                    column.filter_no = self.find_next_filter_id()
                filters.append(column.filter_no)
                filter_index += 1
                subfilter_index = 1

    def refresh_filter_state(self):
        self._dataset.refresh_filter_state()
        self.invalidate_view_order(rebuild=False)

    def delete_columns(self, start, end):
        for column in self._columns[start:end + 1]:
            self._retired_columns[column.id] = column.name
            self._newly_retired.append(column.id)
        self._dataset.delete_columns(start, end)
        del self._columns[start:end + 1]

        for i in range(start, len(self._columns)):
            self._columns[i].index = i

        self.update_filter_names()

    def delete_columns_by_id(self, ids):
        if len(ids) > 0:
            sorted_ids = sorted(ids, key=lambda id: self.get_column_by_id(id).index)

            start = -1
            end = -1
            for id in sorted_ids:
                column = self.get_column_by_id(id)
                if start == -1:
                    start = column.index
                    end = start
                elif column.index == end + 1:
                    end += 1
                else:
                    self.delete_columns(start, end)
                    start = column.index
                    end = start

            if start != -1:
                self.delete_columns(start, end)

            self.update_filter_names()

    async def import_from(self, sources, add_name_column=True):

        self.set_row_count(0)

        name_column = None
        n_filters = self.filter_column_count
        if n_filters < self.column_count:
            first_column = self[n_filters]
            if first_column.column_type is ColumnType.DATA:
                if first_column.import_name == 'source' or first_column.import_name.startswith('source ('):
                    name_column = first_column

        if name_column is None and add_name_column:
            name_column = self.insert_column(n_filters, 'source', 'source')
            name_column.column_type = ColumnType.DATA

        if name_column is not None:
            name_column.change(
                data_type=DataType.TEXT,
                measure_type=MeasureType.NOMINAL)

        try:
            async for (name, source) in sources:

                source_columns = [ ]
                dest_columns = [ ]

                for source_column in source:
                    source_name = source_column.import_name
                    if source_name == '':
                        source_name = source_column.name

                    if source_column.column_type != ColumnType.DATA:
                        continue

                    is_new_column = False

                    for dest_column in self._columns:
                        dest_name = dest_column.import_name
                        if dest_name == '':
                            dest_name = dest_column.name
                        if dest_name == source_name:
                            break
                    else:
                        dest_column = self.insert_column(
                            self.column_count,
                            source_column.name,
                            source_name)
                        is_new_column = True
                        dest_column.column_type = ColumnType.DATA

                    if dest_column.column_type != ColumnType.DATA:
                        continue

                    # at this point, source_column and dest_column are matched from
                    # the old and new data set

                    def make_a_like_b(a, b):

                        a.change(
                            data_type=b.data_type,
                            measure_type=b.measure_type)

                        if a.has_levels:
                            if a.data_type is DataType.TEXT:
                                for level in b.levels:
                                    value = level[1]
                                    if not a.has_level(value):
                                        a.append_level(a.level_count, level[1], level[2])
                            else:
                                for level in b.levels:
                                    value = level[0]
                                    if not a.has_level(value):
                                        a.append_level(value, level[1], str(value))
                        elif a.data_type is DataType.DECIMAL:
                            a.dps = b.dps

                    # the two columns are made the same to make copying from
                    # source to dest easy
                    if is_new_column:
                        make_a_like_b(a=dest_column, b=source_column)
                    else:
                        make_a_like_b(a=source_column, b=dest_column)

                    # assemble into parallel lists for later use
                    source_columns.append(source_column)
                    dest_columns.append(dest_column)

                offset = self.row_count

                # now copy the cell data across
                self.set_row_count(offset + source.row_count)

                for i in range(0, len(source_columns)):
                    source_column = source_columns[i]
                    dest_column = dest_columns[i]
                    for row_no in range(source.row_count):
                        dest_column.set_value(offset + row_no, source_column[row_no])

                if name_column is not None:
                    for row_no in range(source.row_count):
                        name_column.set_value(offset + row_no, name)

        finally:
            # now we can reparse everything
            for transform in self._transforms:
                transform.parse_formula()

            for column in self:
                if column.column_type is not ColumnType.DATA:
                    column.parse_formula()

            # now recalculate everything
            self._recalc_all()

            for column in self:
                if column.column_type == ColumnType.DATA:
                    column.cell_tracker.clear()
                    if column.trim_levels:
                        column.trim_unused_levels()
                column.determine_dps()

            self._row_tracker.clear()

            # requires save
            self.is_edited = True

    def is_row_filtered(self, index):
        if index < self._dataset.row_count:
            return self._dataset.is_row_filtered(index)
        else:
            return False

    @property
    def has_edited_cells(self):
        for column in self._columns:
            if column.is_edited:
                return True
        return False

    @property
    def transforms(self):
        return self._transforms

    @property
    def has_dataset(self):
        return self._dataset is not None

    @property
    def dataset(self) -> DataSet:
        return self._dataset

    @dataset.setter
    def dataset(self, dataset: DataSet):
        self._dataset = dataset
        self.invalidate_view_order()

    def setup(self):

        self._next_id = 1

        index = 0
        for child in self._dataset:
            if index < len(self._columns):
                column = self._columns[index]
            else:
                column = Column(self, child)
                self._columns.append(column)
            column.index = index

            index += 1

            if column.id >= self._next_id:
                self._next_id = column.id + 1

        for transform in self._transforms:
            transform.parse_formula()

        for column in self:
            if column.column_type is not ColumnType.DATA:
                column.parse_formula()

        self.refresh_filter_state()
        self._add_virtual_columns()
        self.invalidate_view_order()
        self.refresh_view_order()

    def _add_virtual_columns(self):
        n_virtual = self.total_column_count - self.column_count
        for i in range(n_virtual, DataSetModel.N_VIRTUAL_COLS):
            index = self.total_column_count
            column = Column(self)
            column.id = self._next_id
            self._next_id += 1
            column.index = index
            self._columns.append(column)

    def index_from_visible_index(self, d_index):
        count = -1
        i = 0
        for column in self._columns:
            i += 1
            if column.hidden is False:
                count += 1
            if count == d_index:
                return column.index
        return -1

    @property
    def virtual_row_count(self):
        # blank rows for entering data beneath the data set rows, except
        # when filtered rows are hidden
        if self.ex_filtered:
            return self.view_row_count
        else:
            return self.view_row_count + DataSetModel.N_VIRTUAL_ROWS

    @property
    def virtual_column_count(self):
        return self.total_column_count - self.column_count

    @property
    def visible_column_count(self):
        count = 0
        for column in self._columns:
            if column.hidden is False:
                count += 1
        return count

    @property
    def filter_column_count(self):
        count = 0
        for column in self._columns:
            if column.column_type == ColumnType.FILTER:
                count += 1
            else:
                break
        return count

    @property
    def total_column_count(self):
        return len(self._columns)

    @property
    def row_count(self):
        return self._dataset.row_count

    @property
    def row_count_ex_filtered(self):
        return self._dataset.row_count_ex_filtered

    @property
    def column_count(self):
        return self._dataset.column_count

    @property
    def is_edited(self) -> bool:
        return self._is_edited

    @is_edited.setter
    def is_edited(self, edited: bool):
        self._is_edited = edited

    @property
    def has_weights(self):
        return self.weights_name is not None

    @property
    def weights(self):
        return self._dataset.weights

    def set_weights(self, id: int):
        self._dataset.set_weights(id)

    @property
    def weights_name(self):
        # the weights column's name, or None if there are no weights. with the
        # weights column deleted, the data is unweighted until it's back (by
        # an undo, say), with its id
        weights_id = self.weights
        if weights_id == 0:
            return None
        try:
            column = self.get_column_by_id(weights_id)
        except KeyError:
            return None
        return column.name

    def set_weights_by_name(self, name):
        if name is None:
            self._dataset.set_weights(0)
        else:
            column = self.get_column_by_name(name)
            self._dataset.set_weights(column.id)

    def get_column_count_by_type(self, columnType):
        count = 0
        for column in self._columns:
            if column.column_type == columnType:
                count += 1
        return count

    def _gen_column_name(self, index):
        name = ''
        while True:
            i = index % 26
            name = chr(i + 65) + name
            index -= i
            index = int(index / 26)
            index -= 1
            if index < 0:
                break

        i = 2
        try_name = name
        while True:
            for column in self._dataset:
                if column.name == try_name:
                    break  # not unique
            else:
                name = try_name
                break  # unique
            try_name = name + ' (' + str(i) + ')'
            i += 1
        return name

    def _realise_column(self, column):
        self._check_perms(column_count=self.column_count + 1)
        index = column.index
        filter_count = self.filter_column_count
        for i in range(self.column_count, index + 1):
            name = self._gen_column_name(i - filter_count)
            child = self._dataset.append_column(name)
            wrapper = self[i]
            child.id = wrapper.id
            wrapper._child = child
            wrapper.auto_measure = True
        self._add_virtual_columns()

    def _recalc_all(self):
        for column in self:
            column.set_needs_recalc()
        for column in self:
            column.recalc()
        self.refresh_filter_state()

    def _print_column_info(self):
        for column in self:
            if column.has_deps:
                depts = list(map(lambda x: x.name, column.dependents))
                depcs = list(map(lambda x: x.name, column.dependencies))

                self._log.debug('Column: {}'.format(column.name))
                self._log.debug('  Needs recalc: {}'.format(column.needs_recalc))
                self._log.debug('  With dependencies:')
                self._log.debug('    {}'.format(depcs))
                self._log.debug('  With dependents:')
                self._log.debug('    {}'.format(depts))
