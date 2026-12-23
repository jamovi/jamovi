#
# Copyright (C) 2016 Jonathon Love
#

from jamovi.core import ColumnType
from jamovi.core import DataType
from jamovi.core import MeasureType

from . import jamovi_pb2 as jcoms

from .utils import CSVParser
from .utils import HTMLParser
from .columnrecord import ColumnRecord
from .modtracker import ModTracker
from .references import Columns

import re
import math
import logging
from itertools import islice

from .utils import is_int32
from .utils import runs
from .utils import describe_datasetrr
from .i18n import _
from .compute import Messages


EURO_REGEX = re.compile(r'^\d+,\d+$')


log = logging.getLogger(__name__)


class ForbiddenOp(PermissionError):
    def __init__(self, operation, message):
        super().__init__(message)
        self.operation = operation


class DataSetController:
    """Handles DataSetRR requests against a single DataSetModel.

    One controller exists per data set in a project. It owns the data set's
    ModTracker (undo/redo). It does not send anything to the client itself;
    handle() returns the response, and the Instance sends it.
    """

    def __init__(self, instance, data):
        self._instance = instance
        self._data = data
        self._mod_tracker = ModTracker(data)
        self._perms = instance._perms
        self._settings = instance._settings

    @property
    def dataset(self):
        return self._data

    @property
    def mod_tracker(self):
        return self._mod_tracker

    def _clone_cell_selections(self, from_msg, to_msg):
        del to_msg.data[:]

        to_msg.incData = from_msg.incData
        if from_msg.incData:
            for block in from_msg.data:
                n_block = to_msg.data.add()
                n_block.rowStart = block.rowStart
                n_block.columnStart = block.columnStart
                n_block.rowCount = block.rowCount
                n_block.columnCount = block.columnCount

    async def handle(self, request):
        """Perform a DataSetRR request and return the response.

        Raises ForbiddenOp (or other exceptions) on failure; the caller is
        responsible for reporting these to the client.
        """

        response = jcoms.DataSetRR()

        if request.op == jcoms.GetSet.Value('SET'):
            async with self._data.attach():
                response.op = request.op
                self._clone_cell_selections(request, response)
                if request.noUndo is False:
                    self._mod_tracker.begin_event(request)
                self._on_dataset_set(request, response)
                if request.noUndo is False:
                    self._mod_tracker.end_event()
        elif request.op == jcoms.GetSet.Value('GET'):
            async with self._data.attach(read_only=True):
                response.op = request.op
                self._clone_cell_selections(request, response)
                self._on_dataset_get(request, response)
        elif request.op == jcoms.GetSet.Value('UNDO'):
            async with self._data.attach():
                log.debug('Undo')
                undo_request = self._mod_tracker.begin_undo()
                # the rows its change added are the rows it removes
                removed_cells = self._mod_tracker.cells_in_added_rows
                response.op = undo_request.op
                self._clone_cell_selections(undo_request, response)
                self._on_dataset_set(undo_request, response, replay=True,
                                     cells_in_removed_rows=removed_cells,
                                     restoring=self._mod_tracker.columns_altered)
                self._mod_tracker.end_undo(response)
                log.debug('Undo complete')
        elif request.op == jcoms.GetSet.Value('REDO'):
            async with self._data.attach():
                log.debug('Redo')
                redo_request = self._mod_tracker.get_redo()
                response.op = redo_request.op
                self._clone_cell_selections(redo_request, response)
                self._on_dataset_set(redo_request, response, replay=True)
                log.debug('Redo complete')
        else:
            raise ValueError()

        response.changesCount = self._mod_tracker.count
        response.changesPosition = self._mod_tracker.position

        return response

    def _on_dataset_set_checks(self, request):

        n_columns = self._data.column_count
        n_rows = self._data.row_count

        for column_pb in request.schema.columns:
            if column_pb.action == jcoms.DataSetSchema.ColumnSchema.Action.Value('INSERT'):
                n_columns += 1
            elif column_pb.action == jcoms.DataSetSchema.ColumnSchema.Action.Value('REMOVE'):
                if column_pb.id != 0:
                    column = self._data.get_column_by_id(column_pb.id)
                else:
                    column = self._data[column_pb.index]
                if column.is_analysis_output:
                    raise ForbiddenOp(
                        _('Could not delete columns'),
                        _('Output variables can only be removed through the analysis that produces them'))

        for row_pb in request.rows:
            if row_pb.action == jcoms.DataSetRR.RowData.RowDataAction.Value('INSERT'):
                n_rows += row_pb.rowCount

        # also check when the user enters values outside the data set
        for block_pb in request.data:
            n_columns = max(n_columns, block_pb.columnStart + block_pb.columnCount)
            n_rows = max(n_rows, block_pb.rowStart + block_pb.rowCount)

        if n_columns > self._perms.dataset.maxColumns:
            raise ForbiddenOp(
                _('Could not insert columns'),
                _('This session is limited to {} columns').format(
                    self._perms.dataset.maxColumns))

        if n_rows > self._perms.dataset.maxRows:
            raise ForbiddenOp(
                _('Could not insert rows'),
                _('This session is limited to {} rows').format(
                    self._perms.dataset.maxRows))

    def _on_dataset_set(self, request, response, replay=False, cells_in_removed_rows=(), restoring=None):
        # replay: an undo or redo. rows in these are data set rows, so
        # row operations are permitted regardless of the view order
        # cells_in_removed_rows: an undo's cells in the rows it removes, as
        # (column_ids, row_start, row_count). they're cleared with their rows,
        # so they're changed cells too
        # restoring: an undo's columns to put back as they were, as
        # ColumnRecords by id. None if it isn't an undo

        # we have to perform checks before we start making changes, as
        # we don't want to abort part way through, leaving things in an
        # indeterminate state
        self._on_dataset_set_checks(request)

        changes = {
            'columns': set(),
            'data_changed': set(),
            'transforms': set(),
            'deleted_columns': set(),
            'deleted_transforms': set(),
            'filters_changed': False,
            'rows_added_removed': False,
            'cell_blocks': [ ],
            'resort': False,
        }

        n_rows_before = self._data.row_count
        # the live columns' names, by id, to find the names taken or given up
        # (see Instance.update_analyses())
        names_before = Columns.of(self._data).names

        desc = describe_datasetrr(request)
        log.debug('DataSet change: %s', desc)
        log.debug('Request: %s', request.SerializeToString())

        # the client addresses cells by the rows it displays. these are
        # resolved to data set rows now, before anything in this request
        # (a sort, a search, a column deleted) can reorder them
        cells = None
        if request.incData:
            cells = self._parse_cells(request)
            self._resolve_view_rows(request, cells)

        try:
            self._on_dataset_del_cols(request, response, changes)
            self._on_dataset_del_rows(request, response, changes, replay)
            self._on_dataset_ins_cols(request, response, changes)
            self._on_dataset_ins_rows(request, response, changes, replay)
            self._on_dataset_mod_cols(request, response, changes, replay, restoring)
            self._on_dataset_sort(request, response, changes)
            self._on_dataset_search(request, changes)
            if restoring is not None:
                self._restore_columns(changes, restoring, cells[0] if cells else [ ])
            elif cells is not None:
                self._apply_cells(request, response, changes, cells, replay)
        finally:
            log.debug('DataSet changes complete')

        if changes['filters_changed']:
            response.filtersChanged = True
            self._data.refresh_filter_state()

        # changing the sort or the filters re-sorts the rows. changes to the
        # data leave rows where they are, as moving them mid-edit would lose
        # the user's place; the client offers a re-sort instead
        sort_ids = { column_id for column_id, _ in self._data.sort_keys }
        data_edited = bool(changes['cell_blocks']) or changes['rows_added_removed']
        if changes['resort'] or (changes['filters_changed'] and not data_edited):
            self._data.invalidate_view_order()
        elif (self._data.row_count != n_rows_before
                or any(column.id in sort_ids for column in changes['columns'])):
            self._data.invalidate_view_order(rebuild=False)

        if self._data.refresh_view_order():
            response.viewOrderChanged = True

        cell_blocks = self._with_cells(changes['cell_blocks'], cells_in_removed_rows)
        if cell_blocks:
            self._populate_changed_cells(request, response, cell_blocks)

        self.populate_schema_info(request, response)
        # constuct response column schemas
        if len(changes['columns']) > 0 or len(changes['transforms']) > 0 or len(changes['deleted_columns']) > 0 or len(changes['deleted_transforms']) > 0:
            changes['columns'] = changes['columns'].difference(changes['deleted_columns'])
            changes['transforms'] = changes['transforms'].difference(changes['deleted_transforms'])
            changes['columns'] = sorted(changes['columns'], key=lambda x: x.index)
            for column in changes['deleted_columns']:
                column_pb = response.schema.columns.add()
                column_pb.id = column.id
                column_pb.action = jcoms.DataSetSchema.ColumnSchema.Action.Value('REMOVE')
            for transform in changes['deleted_transforms']:
                transform_pb = response.schema.transforms.add()
                transform_pb.id = transform.id
                transform_pb.action = jcoms.DataSetSchema.TransformSchema.Action.Value('REMOVE')
            for column in changes['columns']:
                column_schema = response.schema.columns.add()
                data_changed = column in changes['data_changed']
                self.populate_column_schema(column, column_schema, data_changed)
            for transform in changes['transforms']:
                transform_schema = response.schema.transforms.add()
                self._populate_transform_schema(transform, transform_schema)

        # the ids of the columns changed, and the names taken or given up: a
        # column renamed, deleted or made changes the names
        names_after = Columns.of(self._data).names
        changed = set()
        changed |= set(map(lambda x: x.id, changes['columns']))
        changed |= set(map(lambda x: x.id, changes['deleted_columns']))
        changed |= set(map(lambda x: x.id, changes['data_changed']))
        names = set()
        for column_id in names_before.keys() | names_after.keys():
            before = names_before.get(column_id)
            after = names_after.get(column_id)
            if before != after:
                changed.add(column_id)
                names.update({ before, after })
        names.discard(None)

        # the weights changed: their column's data, or the column itself
        # deleted, or back (see Weights)
        weights_changed = self._data.weights != 0 and self._data.weights in changed

        self._instance.update_analyses(
            self._data,
            changed=changed,
            names=names,
            rows_added_removed=changes['rows_added_removed'],
            filters_changed=changes['filters_changed'],
            weights_changed=weights_changed)

    def _on_dataset_sort(self, request, response, changes):
        sort_keys = self._data.sort_keys
        if request.incSchema and request.schema.HasField('sort'):
            sort_keys = [ (key.columnId, key.descending) for key in request.schema.sort.keys ]
            changes['resort'] = True

        def is_sortable(column_id):
            try:
                return not self._data.get_column_by_id(column_id).is_virtual
            except KeyError:
                return False

        # drop columns that don't exist (or no longer exist)
        sort_keys = [ (column_id, descending) for column_id, descending in sort_keys if is_sortable(column_id) ]

        if sort_keys != self._data.sort_keys:
            self._mod_tracker.log_sort_change(self._data.sort_keys)
            self._data.sort_keys = sort_keys
            changes['resort'] = True

    def _on_dataset_search(self, request, changes):
        ids = { column.id for column in self._data }
        if not (request.incSchema and request.schema.HasField('search')):
            # a search in a deleted column ends, rather than widening to
            # every column unnoticed
            search = self._data.search
            if search is not None and any(column_id not in ids for column_id in search[1]):
                self._data.search = None
                changes['resort'] = True
            return
        search_pb = request.schema.search
        column_ids = [ column_id for column_id in search_pb.columnIds if column_id in ids ]
        self._data.search = (search_pb.text, column_ids, search_pb.whole)
        self._data.search_terms = [ (term.columnId, term.text, term.whole, list(term.labels) if term.levels else None, term.missing)
            for term in search_pb.terms if term.columnId in ids ]
        changes['resort'] = True

    def _on_dataset_get(self, request, response):
        if request.HasField('schema') and request.schema.HasField('search') and request.schema.search.countLevels:
            column_id = request.schema.search.countColumnId
            if any(column.id == column_id for column in self._data):
                *counts, missing = self._data.count_levels(column_id)
                response.schema.search.countLevels = True
                response.schema.search.countColumnId = column_id
                response.schema.search.levelCounts[:] = counts
                response.schema.search.missingCount = missing
        if request.incSchema:
            self._populate_schema(request, response)
        if request.incData:
            self._populate_cells(request, response)

    def _on_dataset_ins_rows(self, request, response, changes, replay=False):

        insertions = []
        for row_data in request.rows:
            if row_data.action == jcoms.DataSetRR.RowData.RowDataAction.Value('INSERT'):
                insertions.append(row_data)

        if insertions and not replay:
            # rows appended while searching would be blank, so wouldn't
            # match the search, and wouldn't be shown
            if self._data.is_searching:
                raise ForbiddenOp(
                    _('Could not insert rows'),
                    _('You cannot add rows while the data is searched'))
            # rows can be appended while sorted
            if self._data.is_sorted and any(row_data.rowStart < self._data.row_count for row_data in insertions):
                raise ForbiddenOp(
                    _('Could not insert rows'),
                    _('You cannot insert rows while the data is sorted'))
            if self._data.ex_filtered and self._data.has_filters:
                raise ForbiddenOp(
                    _('Could not insert rows'),
                    _('You cannot insert rows while filtered rows are hidden'))

        insert_offsets = [0] * len(insertions)
        for i, row_data in enumerate(insertions):
            self._data.insert_rows(row_data.rowStart + insert_offsets[i], row_data.rowCount)
            for j in range(len(insertions)):
                if j != i and (insertions[j].rowStart + insert_offsets[j]) >= (row_data.rowStart + insert_offsets[i]):
                    insert_offsets[j] += row_data.rowCount

        for i, row_data in enumerate(insertions):
            row_data_pb = response.rows.add()
            row_data_pb.rowStart = row_data.rowStart + insert_offsets[i]
            row_data_pb.rowCount = row_data.rowCount
            row_data_pb.action = row_data.action
            self._mod_tracker.log_row_insertion(row_data_pb)

        if len(insertions) > 0:
            changes['rows_added_removed'] = True
            # this is done so that the cell changes are sent back
            for column in self._data:
                changes['columns'].add(column)
                changes['data_changed'].add(column)

    def _on_dataset_ins_cols(self, request, response, changes):

        filter_inserted = False
        filters_changed = False
        to_calc = set()

        request_schema_columns = []
        for column_pb in request.schema.columns:
            if column_pb.action == jcoms.DataSetSchema.ColumnSchema.Action.Value('INSERT'):
                request_schema_columns.append(column_pb)

        insert_offsets = [0] * len(request_schema_columns)
        for i in range(0, len(request_schema_columns)):
            column_pb = request_schema_columns[i]

            has_name = column_pb.name != ''
            self._data.insert_column(column_pb.index + insert_offsets[i], None, None, column_pb.id)

            column = self._data[column_pb.index + insert_offsets[i]]
            self._mod_tracker.log_column_insertion(column, column_pb)

            for j in range(0, len(request_schema_columns)):
                if j != i and (request_schema_columns[j].index + insert_offsets[j]) >= (column_pb.index + insert_offsets[i]):
                    insert_offsets[j] += 1

            column.column_type = ColumnType(column_pb.columnType)

            if column_pb.width > 0:
                column.width = column_pb.width
            elif column.column_type is ColumnType.FILTER:
                column.width = 78

            column.change(
                data_type=DataType(column_pb.dataType),
                measure_type=MeasureType(column_pb.measureType))

            column.formula = column_pb.formula
            column.auto_measure = column_pb.autoMeasure
            column.hidden = column_pb.hidden
            column.active = column_pb.active
            column.filter_no = column_pb.filterNo
            column.trim_levels = column_pb.trimLevels
            column.transform = column_pb.transform
            column.parent_id = column_pb.parentId
            column.set_missing_values(list(column_pb.missingValues))
            column.description = column_pb.description
            column.import_name = column_pb.importName

            name = column_pb.name
            if has_name is False and column.column_type == ColumnType.RECODED:
                name = 'T' + str(self._data.get_column_count_by_type(ColumnType.RECODED))
                self._data.set_column_name(column, name)
                name = self._calc_column_name(column, '', '')

            if name != '':
                self._data.set_column_name(column, name)

            if column.column_type is ColumnType.FILTER:
                filter_inserted = True
                to_calc.add(column)
                if column.has_formula:
                    filters_changed = True  # it's back, by an undo say

            if column.column_type is ColumnType.COMPUTED or column.column_type is ColumnType.RECODED:
                to_calc.add(column)

        if filter_inserted:
            self._data.update_filter_names()

        # see if we can clear errors in other transforms
        # as a result of the new column(s)
        for trans in self._data.transforms:
            if trans.in_error:  # broken
                trans.parse_formula()
                if not trans.in_error:  # fixed
                    to_calc.update(trans.dependents)
                    changes['transforms'].add(trans)

        # see if we can clear errors in other columns
        for column in self._data:
            message = column.formula_message
            if message != '':
                column.set_needs_parse()
                column.parse_formula()
                if column.formula_message != message:
                    fixed = { column, *column.dependents }
                    to_calc.update(fixed)
                    filters_changed = filters_changed or any(x.is_filter for x in fixed)

        if filters_changed:
            # the filters after it build on it, and other columns can use only
            # the rows that aren't filtered
            changes['filters_changed'] = True
            to_calc.update(column for column in self._data if not column.is_virtual)

        # left to right, so filters are calculated before what's filtered
        to_calc = sorted(to_calc, key=lambda x: x.index)

        for column in to_calc:
            column.set_needs_parse()
        for column in to_calc:
            column.parse_formula()
        for column in to_calc:
            column.set_needs_recalc()
        for column in to_calc:
            column.recalc()

        changes['columns'].update(to_calc)
        changes['data_changed'].update(to_calc)

        if filter_inserted:
            # we could do this, but a newly inserted filter is all 'true'
            # self._data.refresh_filter_state()
            # so i don't think we need to
            pass

        # has to be after the filter names are renamed
        for i in range(0, len(request_schema_columns)):
            col_pb = request_schema_columns[i]
            column = self._data[col_pb.index + insert_offsets[i]]
            changes['columns'].add(column)

        if filter_inserted:
            for column in self._data:  # the filters info needs sending back because the names may have changed.
                if column.column_type is ColumnType.FILTER:
                    changes['columns'].add(column)

    def _on_dataset_del_rows(self, request, response, changes, replay=False):
        rows_removed = False
        sorted_data = sorted(request.rows, key=lambda row_data: row_data.rowStart + row_data.rowCount - 1, reverse=True)

        for row_data in sorted_data:

            if row_data.action != jcoms.DataSetRR.RowData.RowDataAction.Value('REMOVE'):
                continue

            if not replay:
                if self._data.is_sorted or self._data.is_searching:
                    raise ForbiddenOp(
                        _('Could not delete rows'),
                        _('You cannot delete rows while the data is sorted or searched'))

                if self._data.ex_filtered and self._data.has_filters:
                    raise ForbiddenOp(
                        _('Could not delete rows'),
                        _('You cannot delete rows while filtered rows are hidden'))

            # the client can ask for rows past the last one
            row_start = row_data.rowStart
            row_end = min(row_start + row_data.rowCount, self._data.row_count) - 1
            if row_start > row_end:
                continue

            row_data_pb = response.rows.add()
            row_data_pb.rowStart = row_start
            row_data_pb.rowCount = row_end - row_start + 1
            row_data_pb.action = jcoms.DataSetRR.RowData.RowDataAction.Value('REMOVE')

            self._mod_tracker.log_row_deletion(row_data_pb)
            self._data.delete_rows(row_start, row_end)
            rows_removed = True

        if rows_removed:
            changes['rows_added_removed'] = True
            for column in self._data:  # the column info needs sending back because the cell edit ranges have changed
                changes['columns'].add(column)
                changes['data_changed'].add(column)

    def _on_dataset_del_cols(self, request, response, changes):

        to_delete = [ ]
        for column_pb in request.schema.columns:
            if column_pb.action == jcoms.DataSetSchema.ColumnSchema.Action.Value('REMOVE'):
                if column_pb.id == 0:
                    column = self._data[column_pb.index]
                    # recorded on the request, so a redo deletes the same column
                    column_pb.id = column.id
                else:
                    column = self._data.get_column_by_id(column_pb.id)
                to_delete.append(column)

        to_delete = sorted(to_delete, key=lambda x: x.index)
        deleted_column_ids = [ column.id for column in to_delete ]
        to_reparse = set()
        tf_reparse = set()
        renamed = set()

        # logged before any are taken apart, as they can refer to each other
        for column in to_delete:
            self._mod_tracker.log_column_deletion(column)

        for column in to_delete:

            dependents = column.dependents
            to_reparse.update(dependents)

            column.prep_for_deletion()

            for child in self._data:
                if child.parent_id == column.id:
                    parent_name = ''
                    if child.parent_id > 0:
                        parent = self._data.get_column_by_id(child.parent_id)
                        parent_name = parent.name
                    transform_name = ''
                    if child.transform > 0:
                        transform = self._data.get_transform_by_id(child.transform)
                        transform_name = transform.get_suffix()
                    self._mod_tracker.log_column_modification(child)
                    child.parent_id = 0
                    to_reparse.add(child)
                    new_column_name = self._calc_column_name(child, parent_name, transform_name)
                    self._apply_column_name(child, new_column_name, renamed, to_reparse)

            for transform in self._data.transforms:
                if column in transform.dependencies:
                    tf_reparse.add(transform)
                    to_reparse.update(transform.dependents)

        to_reparse -= set(to_delete)
        renamed -= set(to_delete)

        self._data.delete_columns_by_id(deleted_column_ids)

        for transform in tf_reparse:
            transform.parse_formula()

        for column in to_reparse:
            column.set_needs_parse()
        for column in to_reparse:
            column.parse_formula()

        filters_changed = any(column.is_filter for column in (*to_delete, *to_reparse))

        if filters_changed:
            to_recalc = [ column for column in self._data if not column.is_virtual ]
        else:
            to_recalc = to_reparse
        # left to right, so filters are calculated before what's filtered
        to_recalc = sorted(to_recalc, key=lambda x: x.index)

        for column in to_recalc:
            column.set_needs_recalc()
        for column in to_recalc:
            column.recalc()

        for column in to_delete:
            changes['deleted_columns'].add(column)
            self._data.is_edited = True

        if filters_changed:
            changes['filters_changed'] = True

        changes['columns'].update(to_recalc, renamed)
        changes['data_changed'].update(to_recalc)

        for transform in tf_reparse:
            changes['transforms'].add(transform)

    def _calc_column_name(self, column, old_parent_name, old_transform_name):

        pass_test = False

        is_none = old_parent_name == '' and old_transform_name == ''

        current_column_name = column.name
        match = re.match(r'(^.+)(?=( \(\d+\))$)|(^.+)', current_column_name)
        if match:
            current_column_name = match.group(0)

        if is_none:
            match = re.match(r'^T(\d+$)', current_column_name)
            if match:
                pass_test = True
        else:
            test_name = ''
            if '...' not in old_transform_name:
                joiner = ''
                if old_transform_name.startswith('_') is False and old_transform_name.startswith('-') is False:
                    joiner = ' - '
                if old_transform_name == '':
                    test_name = old_parent_name
                elif old_parent_name == '':
                    test_name = '?' + joiner + old_transform_name
                else:
                    test_name = old_parent_name + joiner + old_transform_name
            else:
                insert = old_parent_name
                if insert == '':
                    insert = '?'
                test_name = old_transform_name.replace('...', insert, 1)
            pass_test = current_column_name == test_name.strip()

        if pass_test:
            transform_name = ''
            if column.transform > 0:
                transform = self._data.get_transform_by_id(column.transform)
                transform_name = transform.get_suffix()

            parent_name = ''
            if column.parent_id > 0:
                parent = self._data.get_column_by_id(column.parent_id)
                parent_name = parent.name

            new_name = ''
            if column.transform == 0 and column.parent_id == 0:
                new_name = 'T' + str(self._data.get_column_count_by_type(ColumnType.RECODED))
            elif '...' not in transform_name:
                joiner = ''
                if transform_name.startswith('_') is False and transform_name.startswith('-') is False:
                    joiner = ' - '
                if column.transform == 0:
                    new_name = parent_name
                elif column.parent_id == 0:
                    new_name = '?' + joiner + transform_name
                else:
                    new_name = parent_name + joiner + transform_name
            else:
                insert = parent_name
                if insert == '':
                    insert = '?'
                new_name = transform_name.replace('...', insert, 1)
            return new_name.strip()

        return column.name

    def _apply_column_name(self, column, new_column_name, cols_changed, reparse, rename_children=True):
        if new_column_name != column.name:
            is_circular = self._data.has_circular_parenthood(column)

            self._mod_tracker.log_column_modification(column)
            old_name = column.name
            self._data.set_column_name(column, new_column_name)

            if cols_changed is not None:
                cols_changed.add(column)
            reparse.update(column.dependents)

            if rename_children and not is_circular:
                for check_column in self._data:
                    if check_column.parent_id == column.id:
                        transform_name = ''
                        if check_column.transform > 0:
                            transform = self._data.get_transform_by_id(check_column.transform)
                            transform_name = transform.get_suffix()
                        next_column_name = self._calc_column_name(check_column, old_name, transform_name)
                        self._apply_column_name(check_column, next_column_name, cols_changed, reparse)

    def _on_dataset_mod_cols(self, request, response, changes, replay=False, restoring=None):

        # an undo or redo can be of a change to an output column, which its
        # analysis has removed since. there's nothing to change then
        gone = set()
        if replay:
            gone = { column_pb.id for column_pb in request.schema.columns } - { column.id for column in self._data }

        if self._data.ex_filtered and self._data.has_filters and not replay:
            # some operations are forbidden when filtered rows are hidden/excluded
            for trans_pb in request.schema.transforms:
                if (trans_pb.action == jcoms.DataSetSchema.TransformSchema.Action.Value('UPDATE')
                        or trans_pb.action == jcoms.DataSetSchema.TransformSchema.Action.Value('REMOVE')):
                    transform = self._data.get_transform_by_id(trans_pb.id)
                    if any(dep.is_filter for dep in transform.dependents):
                        raise ForbiddenOp(
                            _('Could not modify transform'),
                            _('You cannot modify transforms that affect filters when filtered rows are hidden'))

            for column_pb in request.schema.columns:
                if column_pb.action == jcoms.DataSetSchema.ColumnSchema.Action.Value('MODIFY') and column_pb.id not in gone:
                    if column_pb.id != 0:
                        column = self._data.get_column_by_id(column_pb.id)
                        if not column.is_filter and any(dep.is_filter for dep in column.dependents):
                            raise ForbiddenOp(
                                _('Could not modify columns'),
                                _('You cannot modify columns that affect filters when filtered rows are hidden'))

        # columns that need to be reparsed, and/or recalced
        reparse = set()
        recalc = set()

        # the changes to be sent back to the client in the response
        cols_changed = set()
        trans_changed = set()

        for trans_pb in request.schema.transforms:

            trans_id = trans_pb.id
            trans_name = trans_pb.name
            trans_colour_index = trans_pb.colourIndex

            if trans_pb.action == jcoms.DataSetSchema.TransformSchema.Action.Value('CREATE'):
                transform = self._data.append_transform(trans_name, trans_id, trans_colour_index)

                transform.formula = list(trans_pb.formula)
                transform.description = trans_pb.description
                transform.suffix = trans_pb.suffix
                transform.measure_type = MeasureType(trans_pb.measureType)
                transform.parse_formula()

                trans_changed.add(transform)

            elif trans_pb.action == jcoms.DataSetSchema.TransformSchema.Action.Value('UPDATE'):
                transform = self._data.get_transform_by_id(trans_id)
                old_transform_name = transform.get_suffix()
                transform_name_changed = self._data.set_transform_name(transform, trans_name)
                self._data.set_transform_colour_index(transform, trans_colour_index)

                transform_name_changed = transform_name_changed or transform.suffix != trans_pb.suffix
                transform.suffix = trans_pb.suffix

                new_formula = list(trans_pb.formula)
                new_m_type = MeasureType(trans_pb.measureType)
                if transform.formula != new_formula or transform.measure_type != new_m_type:
                    transform.formula = new_formula
                    transform.measure_type = new_m_type
                    transform.parse_formula()
                    for column in self._data:
                        if column.transform == trans_id:
                            reparse.add(column)
                elif transform_name_changed:
                    for column in self._data:
                        if column.transform == trans_id:
                            parent_name = ''
                            if column.parent_id > 0:
                                parent = self._data.get_column_by_id(column.parent_id)
                                parent_name = parent.name
                            new_column_name = self._calc_column_name(column, parent_name, old_transform_name)
                            self._apply_column_name(column, new_column_name, cols_changed, reparse)

                transform.description = trans_pb.description
                transform.colour_index = trans_pb.colourIndex
                trans_changed.add(transform)
            else:
                pass  # deletion handled further down

        request_schema_columns = []

        if request.incSchema and request.schema.filtersVisible != self._data.filters_visible:
            self._mod_tracker.log_filters_visible_change(self._data.filters_visible)
            self._data.filters_visible = request.schema.filtersVisible
            for column in self._data:
                if column.is_filter is False:
                    break
                column.hidden = self._data.filters_visible is False
                cols_changed.add(column)

        for column_pb in request.schema.columns:
            if column_pb.action == jcoms.DataSetSchema.ColumnSchema.Action.Value('MODIFY') and column_pb.id not in gone:
                if ColumnType(column_pb.columnType) == ColumnType.NONE and restoring is None:
                    continue  # a virtual column, to stay one

                column = None
                if column_pb.id != 0:
                    column = self._data.get_column_by_id(column_pb.id)
                else:
                    column = self[column_pb.index]

                self._mod_tracker.log_column_modification(column, column_pb)
                request_schema_columns.append(column_pb)

        if len(request_schema_columns) > 0:

            min_index = self._data.total_column_count
            for column_schema in request_schema_columns:
                column = None
                if column_schema.id == 0:
                    column = self._data[column_schema.index]
                else:
                    column = self._data.get_column_by_id(column_schema.id)

                if column.index < min_index:
                    min_index = column.index

            n_cols_before = self._data.total_column_count

            # 'realise' any virtual columns to the left of the edit
            for i in range(self._data.column_count, min_index):
                column = self._data[i]
                column.realise()
                self._mod_tracker.set_cells_as_edited(column, 0, self._data.row_count - 1)
                cols_changed.add(column)

            for column_pb in request_schema_columns:
                column = None
                if column_pb.id == 0:
                    column = self._data[column_pb.index]
                else:
                    column = self._data.get_column_by_id(column_pb.id)
                old_name = column.name
                old_type = column.column_type
                old_d_type = column.data_type
                old_m_type = column.measure_type
                old_formula = column.formula
                old_active = column.active
                old_type = column.column_type
                old_filter_no = column.filter_no
                old_levels = column.levels
                old_trim = column.trim_levels
                old_transform = column.transform
                old_parent_id = column.parent_id
                old_missing_values = column.missing_values

                levels = None
                if column_pb.hasLevels:
                    levels = [ ]
                    for level in column_pb.levels:
                        levels.append((
                            level.value,
                            level.label,
                            level.importValue,
                            level.pinned))

                if column.column_type is ColumnType.NONE:
                    column.column_type = ColumnType(column_pb.columnType)

                if restoring is not None and column.id in restoring:
                    pass  # see _restore_columns()
                elif column.column_type is ColumnType.DATA:
                    self._change_type(
                        column,
                        data_type=DataType(column_pb.dataType),
                        measure_type=MeasureType(column_pb.measureType),
                        levels=levels)

                column.set_missing_values(list(column_pb.missingValues))
                if ColumnType(column_pb.columnType) is ColumnType.NONE:
                    column.prep_for_emptying()
                column.column_type = ColumnType(column_pb.columnType)

                column.formula = column_pb.formula
                column.auto_measure = column_pb.autoMeasure
                column.hidden = column_pb.hidden
                column.active = column_pb.active
                column.filter_no = column_pb.filterNo
                column.trim_levels = column_pb.trimLevels
                column.description = column_pb.description
                column.transform = column_pb.transform
                column.parent_id = column_pb.parentId
                column.width = column_pb.width

                if old_type == ColumnType.NONE and column.column_type == ColumnType.RECODED:
                    new_column_name = 'T' + str(self._data.get_column_count_by_type(ColumnType.RECODED))
                    self._apply_column_name(column, new_column_name, cols_changed, reparse)
                elif column_pb.name != '':
                    new_column_name = column_pb.name
                    if restoring is None and (column_pb.transform != old_transform or column_pb.parentId != old_parent_id):
                        transform_name = ''
                        if old_transform > 0:
                            transform = self._data.get_transform_by_id(old_transform)
                            transform_name = transform.get_suffix()
                        parent_name = ''
                        if old_parent_id > 0:
                            parent = self._data.get_column_by_id(old_parent_id)
                            parent_name = parent.name

                        new_column_name = self._calc_column_name(column, parent_name, transform_name)
                    # an undo has the names of all the columns renamed
                    self._apply_column_name(column, new_column_name, cols_changed, reparse,
                                            rename_children=restoring is None)

                cols_changed.add(column)

                # if these things haven't changed, no need
                # to trigger recalcs
                if (column.name == old_name
                        and column.column_type == old_type
                        and column.data_type == old_d_type
                        and column.measure_type == old_m_type
                        and column.formula == old_formula
                        and column.filter_no == old_filter_no
                        and column.levels == old_levels
                        and column.active == old_active
                        and column.trim_levels == old_trim
                        and column.transform == old_transform
                        and column.parent_id == old_parent_id
                        and column.missing_values == old_missing_values):
                    continue

                recalc.add(column)

                if column.formula != old_formula:
                    reparse.add(column)
                elif column.transform != old_transform:
                    reparse.add(column)
                elif column.parent_id != old_parent_id:
                    reparse.add(column)
                elif column.active != old_active:
                    # this is only relevant for filters
                    reparse.add(column)
                    for filter in self._data:
                        if not filter.is_filter:
                            break
                        # reparse subsequent filters
                        if filter.filter_no > column.filter_no:
                            reparse.add(filter)
                elif old_name != column.name:          # if a name has changed, then
                    reparse.update(column.dependents)  # dep columns need to be reparsed
                elif old_d_type != column.data_type:
                    reparse.update(column.dependents)
                elif old_m_type != column.measure_type:
                    reparse.update(column.dependents)

            for i in range(n_cols_before, self._data.total_column_count):  # cols added
                column = self._data[i]
                cols_changed.add(column)

        # handle transform deletions
        trans_deleted = [ self._data.get_transform_by_id(trans_pb.id) for trans_pb in request.schema.transforms
            if trans_pb.action == jcoms.DataSetSchema.TransformSchema.Action.Value('REMOVE') ]

        # logged before any columns are renamed, as that can rename others
        for transform in trans_deleted:
            self._mod_tracker.log_transform_deletion(transform)

        for transform in trans_deleted:
            for column in self._data:
                if column.transform == transform.id:
                    column.transform = 0
                    reparse.add(column)
                    parent_name = ''
                    if column.parent_id > 0:
                        parent = self._data.get_column_by_id(column.parent_id)
                        parent_name = parent.name
                    new_column_name = self._calc_column_name(column, parent_name, transform.get_suffix())
                    self._apply_column_name(column, new_column_name, cols_changed, reparse)
            # not before, as renaming a column renames the transforms of it,
            # which can use the same transform
            self._data.remove_transform(transform.id)
            changes['deleted_transforms'].add(transform)

        # dependent columns need to be reparsed too
        dependents = set()
        for column in reparse:
            dependents.update(column.dependents)
        reparse.update(dependents)

        # see if we can clear errors in other transforms
        # maybe something has changed as a result of a column
        # being renamed
        for trans in self._data.transforms:
            if trans in trans_changed:  # skip ones already processed
                continue
            if trans.in_error:  # broken
                trans.parse_formula()
                if not trans.in_error:  # fixed
                    reparse.update(trans.dependents)
                    trans_changed.add(trans)

        # see if we can clear errors in other columns
        for column in self._data:
            if column.formula_message != '' and column.column_type is not ColumnType.OUTPUT:
                reparse.add(column)

        for column in reparse:
            column.set_needs_parse()
        for column in reparse:
            column.parse_formula()

        recalc.update(reparse)

        dependents = set()
        for column in recalc:
            dependents.update(column.dependents)
        recalc.update(dependents)

        filter_changed = False
        for column in recalc:
            # if a filter has changed, recalc everything
            if column.is_filter:
                filter_changed = True
                recalc = self._data
                break

        for column in recalc:
            column.set_needs_recalc()
        for column in recalc:
            column.recalc()

        cols_changed.update(recalc)

        if len(cols_changed) > 0 or len(trans_changed) > 0:
            self._data.is_edited = True

        if filter_changed:
            changes['filters_changed'] = True

        for column in cols_changed:
            changes['columns'].add(column)
        for transform in trans_changed:
            changes['transforms'].add(transform)
        for column in recalc:
            changes['data_changed'].add(column)

    def _recheck_errors(self, trans_changed):
        """parse the formulas in error again, as a change to the columns can put
        them right, or have them wrong in another way. adds the transforms this
        changes to trans_changed, and returns the columns to recalculate"""
        recalc = set()

        for transform in self._data.transforms:
            if transform.in_error:
                messages = transform.formula_message
                transform.parse_formula()
                if transform.formula_message != messages:
                    trans_changed.add(transform)
                    recalc.update(transform.dependents)

        for column in recalc:
            column.set_needs_parse()
        for column in recalc:
            column.parse_formula()

        in_error = [ (column, column.formula_message, column.dependents)
            for column in self._data if column.formula_message != '' ]

        for column, _, _ in in_error:
            column.set_needs_parse()  # and its dependents
        for column, _, dependents in in_error:
            column.parse_formula()
            for dependent in dependents:
                dependent.parse_formula()

        for column, message, dependents in in_error:
            if column.formula_message != message:
                # one that is in error now isn't a dependent any more
                recalc.update({ column }, dependents, column.dependents)

        return recalc

    def update_from_outputs(self, analysis_id, outputs, deleted, using, response):
        """an analysis has written to these output columns, or stopped producing
        them. recalculate what's calculated from them, find the output columns
        that are circular, and add these to the response. using is the columns
        each analysis uses, by id. returns the columns recalculated, and the ids
        of the analyses not to run again because of the output, as it would
        change in turn, and it'd never stop"""

        outputs_by_id = { column.id: column for column in (*outputs, *deleted) }
        trans_changed = set()
        recalc = set()

        for column in outputs_by_id.values():
            column.set_needs_recalc()  # invalidate dependent nodes
            recalc.update(column.dependents)

        for column in self._data:
            if column.parent_id in outputs_by_id:
                recalc.update({ column }, column.dependents)

        for transform in self._data.transforms:
            if not transform.dependencies.isdisjoint(deleted):
                transform.parse_formula()
                trans_changed.add(transform)
                recalc.update(transform.dependents)

        for column in recalc:
            column.set_needs_parse()
        for column in recalc:
            column.parse_formula()

        recalc.update(self._recheck_errors(trans_changed))

        to_report = set(recalc)

        for column in recalc:
            column.set_needs_recalc()

        # what an analysis uses isn't recalculated from its own output, as that
        # would change the output, and so what's used, and so on. nor are the
        # weights and the filters, from any, as every analysis uses those. these
        # are left as they are, and the output is in error
        feeds, feeds_all = self._trace_outputs(using)
        calculated = set().union(*(column.dependents for column in outputs))
        for column in list(recalc):
            if feeds_all(column) or (column in calculated and analysis_id in feeds(column)):
                column.skip_recalc()
                recalc.discard(column)

        recalc = sorted(recalc, key=lambda x: x.index)

        for column in recalc:
            column.recalc()

        circular = set()
        columns_pb = { column_pb.id: column_pb for column_pb in response.schema.columns }

        for column in self._data:
            if column.column_type is not ColumnType.OUTPUT:
                continue
            fed = feeds(column)
            if analysis_id in fed:
                circular.add(column.output_analysis_id)
            message = Messages.create_from(RecursionError()) if column.output_analysis_id in fed else ''
            if column.formula_message != message:
                column.formula_message = message
                if column.id in columns_pb:
                    columns_pb[column.id].formulaMessage = message
                else:
                    to_report.add(column)

        for column in to_report:
            self.populate_column_schema(column, response.schema.columns.add(), column in recalc)
        for transform in trans_changed:
            self._populate_transform_schema(transform, response.schema.transforms.add())

        return recalc, circular

    def _trace_outputs(self, using):
        """returns two functions. the first gives the ids of the analyses that a
        column feeds: those that use it, or what's calculated from it, or the
        output of the analyses that do, and so on. the second, whether it feeds
        every analysis, by way of the weights or the filters. using is the
        columns each analysis uses, by id"""

        def feeds_all(column):
            return any(col.id == self._data.weights or (col.is_filter and col.active)
                for col in (column, *column.dependents))

        def used_by(column):
            if feeds_all(column):
                return set(using)
            columns = { column, *column.dependents }
            return { id for id, used in using.items() if not used.isdisjoint(columns) }

        output_used_by = { }
        for column in self._data:
            if column.column_type is ColumnType.OUTPUT:
                output_used_by.setdefault(column.output_analysis_id, set()).update(used_by(column))

        def feeds(column):
            fed = used_by(column)
            to_follow = list(fed)
            while to_follow:
                more = output_used_by.get(to_follow.pop(), set()) - fed
                fed.update(more)
                to_follow.extend(more)
            return fed

        return feeds, feeds_all

    def _parse_cells(self, request):
        main_settings = self._settings.group('main')
        if request.incData:
            block_count = len(request.data)
            blocks = [None] * block_count
            bottom_most_row_index = -1
            right_most_column_index = -1
            size = 0

            for i in range(block_count):
                block_pb = request.data[i]
                block = { 'row_start': block_pb.rowStart, 'column_start': block_pb.columnStart }
                block['row_indices'] = list(block_pb.rowIndices) if len(block_pb.rowIndices) > 0 else None
                block['column_ids'] = list(block_pb.columnIds)
                blocks[i] = block
                row_count = 0
                col_count = 0
                if block_pb.incCBData:
                    cells = None
                    if block_pb.cbHtml != '':
                        dec_symbol = main_settings.get('decSymbol', '.')
                        parser = HTMLParser(dec_symbol=dec_symbol)
                        parser.feed(block_pb.cbHtml)
                        parser.close()
                        cells = parser.result()
                        size += self._mod_tracker.get_size_of(block_pb.cbHtml)
                    else:
                        dec_symbol = main_settings.get('decSymbol', '.')
                        parser = CSVParser(dec_symbol=dec_symbol)
                        parser.feed(block_pb.cbText)
                        parser.close()
                        cells = parser.result()
                        size += self._mod_tracker.get_size_of(block_pb.cbText)

                    row_count = 0
                    if (len(cells) > 0):
                        row_count = len(cells[0])
                    col_count = len(cells)

                    if block_pb.rowCount % row_count  == 0 and block_pb.columnCount % col_count == 0:
                        row_count = block_pb.rowCount
                        col_count = block_pb.columnCount
                        new_cells = []
                        for cc in range(col_count):
                            new_rows = []
                            new_cells.append(new_rows)
                            for rr in range(row_count):
                                col_val = cells[cc % len(cells)]
                                new_rows.append(col_val[rr % len(col_val)])
                        cells = new_cells

                    block['row_count'] = row_count
                    block['column_count'] = col_count
                    block['values'] = cells
                    block['clear'] = False
                else:
                    row_count = block_pb.rowCount
                    col_count = block_pb.columnCount
                    cells = [None] * col_count
                    block['row_count'] = row_count
                    block['column_count'] = col_count
                    block['clear'] = block_pb.clear
                    block['values'] = cells
                    is_actually_clear = True
                    for c in range(col_count):
                        cells[c] = [None] * row_count
                        if block_pb.clear is False:
                            for r in range(row_count):
                                cell_pb = block_pb.values[(c * row_count) + r]
                                if cell_pb.HasField('o'):
                                    cells[c][r] = None
                                elif cell_pb.HasField('d'):
                                    cells[c][r] = cell_pb.d
                                    is_actually_clear = False
                                elif cell_pb.HasField('i'):
                                    cells[c][r] = cell_pb.i
                                    is_actually_clear = False
                                elif cell_pb.HasField('s'):
                                    cells[c][r] = cell_pb.s
                                    is_actually_clear = False
                            size += self._mod_tracker.get_size_of(cells[c][r])
                    if is_actually_clear != block['clear']:
                        block['clear'] = is_actually_clear

                if block['row_indices'] is not None:
                    row_count = min(row_count, len(block['row_indices']))
                    block['row_count'] = row_count
                    block['row_indices'] = block['row_indices'][:row_count]

                if block_pb.clear is False:
                    if right_most_column_index < block_pb.columnStart + col_count - 1:
                        right_most_column_index = block_pb.columnStart + col_count - 1
                    if block['row_indices'] is not None:
                        bottom_row = max(block['row_indices'], default=-1)
                    else:
                        bottom_row = block_pb.rowStart + row_count - 1
                    if bottom_most_row_index < bottom_row:
                        bottom_most_row_index = bottom_row
                else:
                    size = 0
                    bottom_most_row_index = -1
                    right_most_column_index = -1

            self._mod_tracker.log_space_used(size)

            return blocks, bottom_most_row_index, right_most_column_index
        else:
            return [ ], -1, -1

    def _get_column(self, index, base=0, is_display_index=False):
        data = { 'column': None, index: -1 }
        if is_display_index is True:
            count = 0
            i = 0
            while True:
                next_index = base + count + i
                if next_index >= self._data.total_column_count:
                    break
                column = self._data[next_index]
                if column.hidden is False:
                    data['column'] = column
                    data['index'] = count
                    if count == index:
                        break
                    count += 1
                else:
                    i += 1
        else:
            next_index = base + index
            if next_index < self._data.total_column_count:
                data['column'] = self._data[next_index]
                data['index'] = next_index

        return data

    def _resolve_view_rows(self, request, cells):
        data, bottom_most_row_index, _ = cells

        expected_n_rows = self._data.row_count
        if bottom_most_row_index >= self._data.row_count:
            expected_n_rows = bottom_most_row_index + 1

        for i, block in enumerate(data):
            block['in_view_rows'] = block['row_indices'] is None
            if block['in_view_rows']:
                # recorded on the request, so a redo addresses the same data
                # set rows regardless of the view order at the time
                row_start = block['row_start']
                row_count = max(0, min(block['row_count'], expected_n_rows - row_start))
                block['row_indices'] = self._data.get_data_indices(row_start, row_count)
                request.data[i].rowIndices[:] = block['row_indices']

    def _columns_of_block(self, block):
        """the columns of a block of cells, left to right. these are the ones
        displayed from its column_start, or, if it has column_ids (see
        DataBlock), the ones with those, with None for any now gone"""
        if block['column_ids']:
            columns = { self._mod_tracker.get_history_id(column): column for column in self._data }
            return [ columns.get(column_id) for column_id in block['column_ids'] ]
        start = block['column_start']
        return list(islice(self._data.columns_ex_hidden, start, start + block['column_count']))

    def _check_cells(self, data, replay=False):
        """raise if any of the cells can't be assigned to their column. this is
        before anything is changed, so that a refused edit changes nothing"""

        for block in data:
            col_count = block['column_count']

            if len(block['row_indices']) == 0 or col_count == 0:
                continue

            columns = self._columns_of_block(block)
            # any past the last are made for the cells
            data_col_count = col_count - len(columns)

            for column, values in zip(columns, block['values']):

                if column is None:
                    continue

                if column.column_type not in { ColumnType.DATA, ColumnType.NONE }:
                    if col_count == 1:
                        if column.column_type == ColumnType.COMPUTED:
                            raise TypeError(_("Cannot assign to computed column '{}'").format(column.name))
                        elif column.column_type == ColumnType.RECODED:
                            raise TypeError(_("Cannot assign to recoded column '{}'").format(column.name))
                        elif column.column_type == ColumnType.FILTER:
                            raise TypeError(_("Cannot assign to filter column '{}'").format(column.name))
                    continue  # not assigned to

                data_col_count += 1

                if column.auto_measure:
                    continue  # skip checks

                if column.data_type == DataType.DECIMAL:

                    # automagically convert euro floats
                    euro_floats: bool = True

                    for value in values:
                        if value is None or value == '':
                            continue
                        elif isinstance(value, float):
                            euro_floats = False
                            break
                        elif isinstance(value, str):
                            if not EURO_REGEX.match(value):
                                euro_floats = False
                                break

                    for i, value in enumerate(values):
                        if value is None or value == '':
                            pass
                        elif isinstance(value, int) or isinstance(value, float):
                            pass
                        elif euro_floats:
                            # convert euro floats
                            values[i] = float(value.replace(',', '.'))
                        else:
                            raise TypeError(_("Cannot assign non-numeric value to column '{}'").format(column.name))

                elif column.data_type == DataType.INTEGER:
                    for value in values:
                        if value is None or value == '':
                            pass
                        elif isinstance(value, int):
                            if not is_int32(value):
                                raise TypeError(_("Value is too large for column '{}' of type integer").format(column.name))
                        elif isinstance(value, str) and column.has_levels:
                            pass  # the label of a level, or of a new one
                        else:
                            raise TypeError(_("Cannot assign non-integer value to column '{}'").format(column.name))

            if data_col_count == 0 and not replay:
                raise TypeError(_("Cannot assign to these columns."))

    def _apply_cells(self, request, response, changes, cells, replay=False):

        data, bottom_most_row_index, right_most_column_index = cells

        if len(data) == 0:
            return

        if self._data.ex_filtered and self._data.has_filters and not replay:
            # Some operations are forbidden when filtered rows are hidden/excluded
            for block in data:
                for column in self._columns_of_block(block):
                    if column is not None and any(dep.is_filter for dep in column.dependents):
                        raise ForbiddenOp(
                            _('Could not modify columns'),
                            _('You cannot modify columns that affect filters when filtered rows are hidden'))

        self._check_cells(data, replay)

        data_list = []

        if not replay:
            for block in data:
                self._mod_tracker.log_data_write(self._columns_of_block(block), block['row_indices'])

        # view rows aren't data set rows when searching (fewer rows displayed),
        # so how far the data set extends follows the rows resolved to
        if bottom_most_row_index != -1:
            bottom_most_row_index = max(max(block['row_indices'], default=-1) for block in data)

        cols_changed = set()  # schema changes to send
        reparse = set()
        recalc = set()  # computed columns that need to update from these changes

        n_cols_before = self._data.total_column_count
        n_rows_before = self._data.row_count

        # an undo or a redo has already removed, or inserted, the columns the
        # change made real
        if right_most_column_index != -1 and not replay:
            right_most_column_data = self._get_column(right_most_column_index, 0, True)
            right_most_index = right_most_column_data['column'].index + (right_most_column_index - right_most_column_data['index'])  # right_most_column_index is a display index and _get_column will return the last column that
            for i in range(self._data.column_count, right_most_index + 1):
                column = self._data[i]
                if column.is_virtual:
                    column.realise()
                    cols_changed.add(column)
                    self._mod_tracker.set_cells_as_edited(column, 0, self._data.row_count - 1)

        if not replay:
            # recorded on the request, so a redo writes to the same columns,
            # wherever they are at the time
            for i, block in enumerate(data):
                block['column_ids'] = [ self._mod_tracker.get_history_id(column) for column in self._columns_of_block(block) ]
                request.data[i].columnIds[:] = block['column_ids']

        for block in data:
            row_indices = block['row_indices']
            col_count = block['column_count']

            if len(row_indices) == 0 or col_count == 0:
                continue

            for i, column in enumerate(self._columns_of_block(block)):

                if column is None:
                    continue

                if column.is_virtual is False and column.column_type not in { ColumnType.COMPUTED, ColumnType.RECODED, ColumnType.FILTER, ColumnType.OUTPUT }:
                    data_list.append({ 'column': column, 'row_indices': row_indices, 'values': block['values'][i] })

        if bottom_most_row_index >= self._data.row_count:
            self._mod_tracker.log_rows_appended(self._data.row_count, bottom_most_row_index)
            self._data.set_row_count(bottom_most_row_index + 1)

        filter_changed = False

        for data_item in data_list:
            column = data_item['column']
            indices_map = data_item['row_indices']
            row_count = len(indices_map)
            values = data_item['values']

            column.column_type = ColumnType.DATA
            column.set_needs_recalc()  # invalidate dependent nodes

            was_virtual = column.is_virtual
            column_changes = column.changes

            if column.auto_measure:  # change data type if necessary

                dt = column.data_type
                mt = column.measure_type

                for j in range(row_count):
                    value = values[j]
                    if value is None or value == '':
                        pass
                    elif isinstance(value, int):
                        if dt is not DataType.TEXT and not is_int32(value):
                            dt = DataType.DECIMAL
                            mt = MeasureType.CONTINUOUS
                    elif isinstance(value, float):
                        if dt is not DataType.TEXT:
                            dt = DataType.DECIMAL
                            mt = MeasureType.CONTINUOUS
                    elif isinstance(value, str):
                        dt = DataType.TEXT
                        if mt is MeasureType.CONTINUOUS:
                            mt = MeasureType.NOMINAL

                if dt != column.data_type:
                    self._change_type(column, dt, mt)

            if column.data_type == DataType.DECIMAL:
                nan = float('nan')
                for j in range(row_count):
                    value = values[j]
                    row_no = indices_map[j]

                    if value is None or value == '':
                        column.set_value(row_no, nan)
                    elif isinstance(value, float):
                        column.set_value(row_no, value)
                    elif isinstance(value, int):
                        column.set_value(row_no, float(value))
                    else:
                        raise TypeError(_("Cannot assign non-numeric value to column '{}'"), column.name)

            elif column.data_type == DataType.TEXT:
                for j in range(row_count):
                    value = values[j]
                    row_no = indices_map[j]

                    if value is None or value == '':
                        column.clear_at(row_no)
                        continue

                    if isinstance(value, float):
                        if math.isnan(value):
                            value = ''
                        else:
                            value = str(value)
                    else:
                        value = str(value)

                    if column.measure_type == MeasureType.ID:
                        column.set_value(row_no, value)
                    else:
                        column.clear_at(row_no)  # necessary to clear first with TEXT
                        if value == '':
                            index = -2147483648
                        elif not column.has_level(value):
                            index = column.level_count
                            column.insert_level(index, value)
                        else:
                            index = column.get_value_for_label(value)
                        column.set_value(row_no, index)

            else:  # elif column.data_type == DataType.INTEGER:
                for j in range(row_count):
                    value = values[j]
                    row_no = indices_map[j]

                    if value is None or value == '':
                        column.clear_at(row_no)
                    elif isinstance(value, int):
                        if column.measure_type != MeasureType.ID:
                            if not column.has_level(value) and value != -2147483648:
                                column.insert_level(value, str(value))
                        column.set_value(row_no, value)
                    elif isinstance(value, str):
                        if column.measure_type == MeasureType.ID:
                            raise RuntimeError('Should not get here')
                        elif column.measure_type == MeasureType.CONTINUOUS:
                            raise RuntimeError('Should not get here')
                        elif column.has_level(value):
                            index = column.get_value_for_label(value)
                        else:
                            column.clear_at(row_no)
                            index = 0
                            for level in column.levels:
                                index = max(index, level[0])
                            index += 1
                            column.insert_level(index, value, str(index))
                        column.set_value(row_no, index)
                    else:
                        raise RuntimeError('Should not get here')

            for run_start, run_count in runs(indices_map):
                self._mod_tracker.set_cells_as_edited(column, run_start, run_start + run_count - 1)

            cols_changed.add(column)

            if column.auto_measure:
                self._auto_adjust(column)
            elif column.data_type == DataType.DECIMAL:
                column.determine_dps()

            if column_changes != column.changes or was_virtual:
                # if a schema change
                cols_changed.add(column)
                # reparse dependents, as it may impact their data/measure type
                reparse.update(column.dependents)

            dependents = column.dependents
            recalc.update(dependents)
            cols_changed.update(dependents)

            for dep in dependents:
                if dep.is_filter:
                    filter_changed = True

        if filter_changed:
            dependents = self._dependents_of_filters()
            recalc.update(dependents)
            cols_changed.update(dependents)

        self._data.is_edited = True

        for i in range(n_cols_before, self._data.total_column_count):  # cols added
            column = self._data[i]
            cols_changed.add(column)

        n_rows_changed = (n_rows_before != self._data.row_count)

        if n_rows_changed:
            recalc = self._data  # if more rows recalc all
            cols_changed = self._data  # send *all* column schemas
        else:
            # sort ascending (the client doesn't like them out of order)
            cols_changed = sorted(cols_changed, key=lambda x: x.index)

        for column in reparse:
            column.set_needs_parse()
        for column in reparse:
            column.parse_formula()

        # left to right, so filters are calculated before what's filtered
        recalc = sorted(recalc, key=lambda x: x.index)

        for column in recalc:
            column.set_needs_recalc()
        for column in recalc:
            column.recalc()

        if filter_changed or n_rows_changed:
            changes['filters_changed'] = True

        for column in cols_changed:
            changes['columns'].add(column)
            changes['data_changed'].add(column)

        changes['cell_blocks'] = data

    def _restore_columns(self, changes, records, blocks):
        """an undo's counterpart to _apply_cells(): put back the cells a change
        wrote, and what else it changed of its columns (see ColumnRecord)"""

        columns = [ column for column in self._data if column.id in records ]
        cells = { column: { } for column in columns }  # by row, by column

        for block in blocks:
            for column, values in zip(self._columns_of_block(block), block['values']):
                if (column is None or column.is_virtual
                        or column.column_type not in { ColumnType.DATA, ColumnType.NONE }):
                    continue
                cells.setdefault(column, { }).update(zip(block['row_indices'], values))

        dependents = set()
        for column, written in cells.items():
            record = records.get(column.id)
            if record is None:
                # the cells are all that the change altered
                record = ColumnRecord(column)
            record.restore(column, written)
            dependents.update(column.dependents)

        # a column's type may impact those of its dependents
        for column in dependents:
            column.set_needs_parse()
        for column in dependents:
            column.parse_formula()

        recalc = dependents
        if any(column.is_filter for column in dependents):
            changes['filters_changed'] = True
            recalc = dependents | self._dependents_of_filters()
        # left to right, so filters are calculated before what's filtered
        recalc = sorted(recalc, key=lambda x: x.index)

        for column in recalc:
            column.set_needs_recalc()
        for column in recalc:
            column.recalc()

        if len(cells) > 0:
            self._data.is_edited = True

        changes['columns'].update(cells, recalc)
        changes['data_changed'].update(cells, recalc)

        changes['cell_blocks'] = blocks

    def _dependents_of_filters(self):
        """the columns calculated from only the rows that aren't filtered (with
        VMEAN() say), and from those. the filters aren't among what these's
        formulas refer to, so they aren't among the filters' dependents"""
        dependents = set()
        for column in self._data:
            if column.uses_column_formula:
                dependents.add(column)
                dependents.update(column.dependents)
        return dependents

    @staticmethod
    def _with_cells(blocks, cells):
        """blocks of cells written, with more changed cells, as runs of rows
        (column_ids, row_start, row_count). a run goes in the block of the
        same columns, if there's one, to be reported with it"""
        blocks = list(blocks)
        for column_ids, row_start, row_count in cells:
            row_indices = list(range(row_start, row_start + row_count))
            for i, block in enumerate(blocks):
                if block['column_ids'] == column_ids:
                    row_indices = block['row_indices'] + row_indices
                    blocks[i] = { **block, 'row_indices': row_indices, 'in_view_rows': False }
                    break
            else:
                blocks.append({
                    'column_ids': column_ids,
                    'row_indices': row_indices,
                    'in_view_rows': False,
                    'clear': True,
                })
        return blocks

    def _populate_changed_cells(self, request, response, data):
        # the response describes the changed cells in view rows, and in the
        # columns as they're displayed
        del response.data[:]
        response.incData = True
        displayed_at = { column: i for i, column in enumerate(self._data.columns_ex_hidden) }
        for block in data:
            column_runs = list(runs(displayed_at[column] for column in self._columns_of_block(block) if column in displayed_at))
            # the rows written are where the client put them, unless this
            # request also reordered the view
            if block['in_view_rows'] and not response.viewOrderChanged:
                view_runs = [ (block['row_start'], block['row_count']) ]
            else:
                view_rows = sorted(set(self._data.get_view_indices(block['row_indices'])))
                view_runs = runs(view_rows)
            for row_start, row_count in view_runs:
                for column_start, column_count in column_runs:
                    n_block = response.data.add()
                    n_block.rowStart = row_start
                    n_block.columnStart = column_start
                    n_block.rowCount = row_count
                    n_block.columnCount = column_count
                    n_block.clear = block['clear']

        self._populate_cells(request, response)

    def _change_type(self, column, data_type, measure_type, levels=None):
        if (data_type, measure_type) != (column.data_type, column.measure_type):
            # integers are the same whatever the measure type
            if data_type is not DataType.INTEGER or column.data_type is not DataType.INTEGER:
                self._mod_tracker.log_type_change(column)
        missing_values = column.missing_values
        column.change(data_type=data_type, measure_type=measure_type, levels=levels)
        # these don't come through a change of type, and what they match
        # depends on the type
        column.set_missing_values(missing_values)

    def _auto_adjust(self, column):

        if column.data_type == DataType.TEXT:

            d_type = DataType.INTEGER
            m_type = MeasureType.NOMINAL

            try:
                for level in column.levels:
                    value = float(level[1])
                    if d_type is DataType.INTEGER:
                        if not math.isclose(value % 1, 0.0):
                            d_type = DataType.DECIMAL
                            m_type = MeasureType.CONTINUOUS
                        if not is_int32(value):
                            d_type = DataType.DECIMAL
                            m_type = MeasureType.CONTINUOUS

                self._change_type(column, d_type, m_type)

            except ValueError:
                # don't change
                pass

        elif column.data_type == DataType.DECIMAL:
            for value in column:
                if math.isnan(value):
                    continue
                if not math.isclose(value % 1, 0.0):
                    # don't change
                    break
                if not is_int32(value):
                    # don't change
                    break
            else:
                self._change_type(column, DataType.INTEGER, MeasureType.NOMINAL)
                return

            column.determine_dps()

    def _populate_cells(self, request, response):

        for block_pb in response.data:
            col_start = block_pb.columnStart
            row_start = block_pb.rowStart
            row_count = block_pb.rowCount
            col_count = block_pb.columnCount

            row_data = response.rows.add()
            row_data.rowStart = row_start
            row_data.rowCount = row_count
            row_data.action = jcoms.DataSetRR.RowData.RowDataAction.Value('MODIFY')

            indices_map = self._data.get_data_indices(row_start, row_count)

            if self._data.is_view_remapped:
                row_data.rowNums[:] = indices_map

            if not self._data.ex_filtered:
                filtered = map(lambda row_no: self._data.is_row_filtered(row_no), indices_map)
                filtered = map(lambda filtered: 1 if filtered else 0, filtered)
                row_data.filterData = bytes(filtered)

            base_index = 0
            search_index = col_start
            for cc in range(col_count):
                column_data = self._get_column(search_index, base_index, True)
                column = column_data['column']

                if column is None:
                    break

                base_index = column.index + 1
                search_index = 0

                if column.data_type == DataType.DECIMAL:
                    for j in range(row_count):
                        cell = block_pb.values.add()
                        row_no = indices_map[j]
                        if row_no >= self._data.row_count:
                            cell.o = jcoms.SpecialValues.Value('MISSING')
                        else:
                            v = column.get_value(row_no, True)
                            if math.isnan(v.value):
                                cell.o = jcoms.SpecialValues.Value('MISSING')
                            else:
                                cell.d = v.value
                            if v.missing:
                                cell.missing = True
                elif column.data_type == DataType.TEXT:
                    for j in range(row_count):
                        cell = block_pb.values.add()
                        row_no = indices_map[j]
                        if row_no >= self._data.row_count:
                            cell.o = jcoms.SpecialValues.Value('MISSING')
                        else:
                            v = column.get_value(row_no, True)
                            if v.value == '':
                                cell.o = jcoms.SpecialValues.Value('MISSING')
                            else:
                                cell.s = v.value
                            if v.missing:
                                cell.missing = True
                else:
                    for j in range(row_count):
                        cell = block_pb.values.add()
                        row_no = indices_map[j]
                        if row_no >= self._data.row_count:
                            cell.o = jcoms.SpecialValues.Value('MISSING')
                        else:
                            v = column.get_value(row_no, True)
                            if v.value == -2147483648:
                                cell.o = jcoms.SpecialValues.Value('MISSING')
                            else:
                                cell.i = v.value
                            if v.missing:
                                cell.missing = True

    def _populate_schema(self, request, response):
        response.incSchema = True
        self.populate_schema(response.schema)

    def populate_schema(self, schema):
        """Fill a DataSetSchema with the full column and transform schema."""
        self._populate_schema_counts(schema)
        for column in self._data:
            column_schema = schema.columns.add()
            self.populate_column_schema(column, column_schema, False)
        for transform in self._data.transforms:
            transform_schema = schema.transforms.add()
            self._populate_transform_schema(transform, transform_schema)
        # all of them, for a client connecting, and nothing left to send
        # with the next change
        self._data.take_newly_retired()
        self._populate_retired_columns(schema, self._data.retired_columns)

    def populate_schema_info(self, request, response):
        response.incSchema = True
        self._populate_schema_counts(response.schema)
        self._populate_retired_columns(response.schema, self._data.take_newly_retired())

    def _populate_retired_columns(self, schema, retired: dict[int, str]):
        """the names of columns gone, so a client can name references to
        them (see DataSetModel.retired_columns)"""
        for id, name in retired.items():
            column_pb = schema.retiredColumns.add()
            column_pb.id = id
            column_pb.name = name

    def _populate_schema_counts(self, schema):
        schema.rowCount = self._data.row_count
        schema.vRowCount = self._data.virtual_row_count
        schema.columnCount = self._data.column_count
        schema.vColumnCount = self._data.visible_column_count
        schema.tColumnCount = self._data.total_column_count
        schema.deletedRowCount = self._data.row_tracker.total_removed_row_count
        schema.addedRowCount = self._data.row_tracker.total_added_row_count
        schema.editedCellCount = self._data.total_edited_cell_count
        schema.rowCountExFiltered = self._data.row_count_ex_filtered
        schema.filtersVisible = self._data.filters_visible
        schema.sort.SetInParent()
        schema.sort.stale = self._data.view_order_stale
        for column_id, descending in self._data.sort_keys:
            key_pb = schema.sort.keys.add()
            key_pb.columnId = column_id
            key_pb.descending = descending
        schema.search.SetInParent()
        if self._data.search is not None:
            text, column_ids, whole = self._data.search
            schema.search.text = text
            schema.search.columnIds[:] = column_ids
            schema.search.whole = whole
        for column_id, text, whole, labels, missing in self._data.search_terms:
            term_pb = schema.search.terms.add()
            term_pb.columnId = column_id
            term_pb.text = text
            term_pb.whole = whole
            if labels is not None:
                term_pb.levels = True
                term_pb.labels[:] = labels
                term_pb.missing = missing
        if self._data.is_searching:
            schema.search.matches = self._data.view_row_count

        if self._data.row_tracker.is_edited:
            for range in self._data.row_tracker.removed_row_ranges:
                row_range_pb = schema.removedRowRanges.add()
                row_range_pb.index = range['index']
                row_range_pb.count = range['count']

    def _populate_transform_schema(self, transform, transform_schema):
        transform_schema.name = transform.name
        transform_schema.id = transform.id
        transform_schema.formula[:] = transform.formula
        transform_schema.formulaMessage[:] = transform.formula_message
        transform_schema.description = transform.description
        transform_schema.suffix = transform.suffix
        transform_schema.measureType = transform.measure_type.value
        transform_schema.colourIndex = transform.colour_index

    def populate_column_schema(self, column, column_schema, data_changed):
        column_schema.name = column.name
        column_schema.importName = column.import_name
        column_schema.id = column.id
        column_schema.index = column.index
        column_schema.dataChanged = data_changed

        column_schema.columnType = column.column_type.value
        column_schema.dataType = column.data_type.value
        column_schema.measureType = column.measure_type.value
        column_schema.autoMeasure = column.auto_measure
        column_schema.missingValues[:] = column.missing_values
        column_schema.width = column.width

        column_schema.dps = column.dps
        column_schema.formula = column.formula
        column_schema.formulaMessage = column.formula_message
        column_schema.description = column.description
        column_schema.hidden = column.hidden
        column_schema.active = column.active
        column_schema.filterNo = column.filter_no
        column_schema.trimLevels = column.trim_levels
        column_schema.transform = column.transform
        column_schema.parentId = column.parent_id
        column_schema.outputAnalysisId = column.output_analysis_id

        column_schema.hasLevels = True

        if column.has_levels:
            for level in column.levels:
                level_pb = column_schema.levels.add()
                level_pb.value = level[0]
                level_pb.label = level[1]
                level_pb.importValue = level[2]
                level_pb.pinned = level[3]
                level_pb.filtered = level[4]
                level_pb.treatAsMissing = level[5]

        if column.cell_tracker.is_edited:
            for range in column.cell_tracker.edited_cell_ranges:
                cell_range_pb = column_schema.editedCellRanges.add()
                cell_range_pb.start = range['start']
                cell_range_pb.end = range['end']

