
from jamovi.core import ColumnType
from jamovi.core import DataType
from jamovi.core import MeasureType
import math
import sys

from . import jamovi_pb2 as jcoms
from .columnrecord import ColumnRecord
from .utils import runs


class ModTracker:

    MAX_SPACE_AVAILABLE = 52428800
    MAX_HISTORY_LENGTH = 1000

    def __init__(self, _data):
        self._data = _data
        self._history = []
        self._pos = -1
        self._blank_event = jcoms.DataSetRR()
        self._blank_event.op = jcoms.GetSet.Value('SET')
        self._active = False
        self._suspend_cell_tracking = False
        self._event_data = None
        self._event = None
        self._event_outputs = [ ]
        self._logged_space_used = 0

    def clear(self):
        self._history = []
        self._pos = -1
        self._blank_event = jcoms.DataSetRR()
        self._blank_event.op = jcoms.GetSet.Value('SET')
        self._active = False
        self._suspend_cell_tracking = False
        self._event_data = None
        self._event = None
        self._event_outputs = [ ]
        self._logged_space_used = 0

    @property
    def count(self):
        return len(self._history)

    @property
    def position(self):
        return self._pos

    @property
    def can_undo(self):
        return self._pos > -1

    @property
    def can_redo(self):
        return self._pos < len(self._history) - 1

    @property
    def history(self):
        return self._history

    @history.setter
    def history(self, history):
        self._history = history

    def begin_event(self, event):
        self._active = True
        self._event = event
        self._event_outputs = self._output_indices()
        self._logged_space_used = 0

        self._create_undo_event_data(event)

    def get_size_of(self, obj):
        return sys.getsizeof(obj)

    def end_event(self):
        self._log_added_columns()
        self._compact_column_records()

        if self._pos < len(self._history) - 1:
            self._history = self._history[0:(self._pos + 1)]

        if len(self._history) == 0:
            event_data = { 'redo': self._event }
            self._history.append(event_data)
            event_data['space_used'] = sys.getsizeof(self._event)
            self._pos = 0
        else:
            event_data = self._history[len(self._history) - 1]
            event_data['redo'] = self._event

        event_data['redo_outputs'] = self._event_outputs
        self._event_data['undo_outputs'] = self._output_indices()

        self._history.append(self._event_data)
        self._pos = self._pos + 1

        last_size = 0
        if self._pos > 0:
            prev_event_data = self._history[self._pos - 1]
            prev_event_data['space_used'] += self._logged_space_used
            last_size = prev_event_data['space_used']

        event_data = self._history[self._pos]

        event_data['space_used'] = last_size + event_data['space_used']

        make_space = event_data['space_used'] - ModTracker.MAX_SPACE_AVAILABLE
        if make_space > 0:
            start = -1
            offset = 0
            for i in range(len(self._history)):
                data = self._history[i]
                if offset > 0:
                    data['space_used'] -= offset
                elif data['space_used'] >= make_space:
                    start = i
                    offset = data['space_used']

            if start == 0:
                self._history = []
            else:
                self._history = self._history[start + 1:(len(self._history))]

            if len(self._history) > ModTracker.MAX_HISTORY_LENGTH:
                self._history = self._history[-ModTracker.MAX_HISTORY_LENGTH:]

            self._pos = len(self._history) - 1

        self._active = False
        self._event_data = None
        self._event = None

    def begin_undo(self):
        self._active = False

        if self._pos <= 0:
            return self._blank_event

        self._suspend_cell_tracking = True

        state = self._history[self._pos]
        inv_event = state['undo']
        state['undo_outputs'] = self._update_insertions(inv_event, state['undo_outputs'])

        return inv_event

    @property
    def cells_in_added_rows(self):
        """the cells written by the change begin_undo() is undoing, in the
        rows the change added: (column_ids, row_start, row_count), in data
        set rows. its undo removes these rows rather than restoring the
        cells, so they aren't in it"""
        if self._pos <= 0:
            return [ ]
        return self._history[self._pos]['cells_in_added_rows']

    @property
    def columns_altered(self):
        """what the change begin_undo() is undoing altered of its columns
        besides the cells it wrote, as ColumnRecords by id. to be read before
        the undo makes any changes"""
        if self._pos <= 0:
            return { }
        records = self._history[self._pos]['column_records']
        columns = { column.id: column for column in self._data }
        return { column_id: record.expand(columns.get(column_id))
            for column_id, record in records.items() }

    def end_undo(self, response):

        self._suspend_cell_tracking = False

        if self._pos > 0:
            state_data = self._history[self._pos]

            row_changes = state_data['row_changes']
            self._data.row_tracker.state_id = row_changes['state_id']
            removed_ranges = []
            for removed_range in row_changes['removed_ranges']:
                removed_ranges.append({'index': removed_range['index'], 'count': removed_range['count']})
            self._data.row_tracker.removed_row_ranges = removed_ranges
            added_ranges = []
            for added_range in row_changes['added_ranges']:
                added_ranges.append({'start': added_range['start'], 'end': added_range['end']})
            self._data.row_tracker.added_row_ranges = added_ranges

            changes = state_data['changes']
            for id in changes:
                try:
                    column = self._data.get_column_by_id(id)
                except KeyError:
                    # output columns are added and removed by analyses, outside
                    # of the undo history, so may no longer exist
                    continue
                if column.cell_tracker.state_id != changes[id]['state_id']:
                    column.cell_tracker.state_id = changes[id]['state_id']
                    ranges = []
                    for range in changes[id]['ranges']:
                        ranges.append({'start': range['start'], 'end': range['end']})
                    column.cell_tracker.edited_cell_ranges = ranges

                    column_schema = None
                    for column_pb in response.schema.columns:
                        if column_pb.id == id:
                            column_schema = column_pb
                            break
                    if column_schema is None:
                        column_schema = response.schema.columns.add()
                        self._populate_column_schema(column, column_schema)
                        self._populate_levels(column, column_schema)
                    else:
                        del column_schema.editedCellRanges[:]

                    for range in column.cell_tracker.edited_cell_ranges:
                        cell_range_pb = column_schema.editedCellRanges.add()
                        cell_range_pb.start = range['start']
                        cell_range_pb.end = range['end']

            response.schema.deletedRowCount = self._data.row_tracker.total_removed_row_count
            response.schema.addedRowCount = self._data.row_tracker.total_added_row_count
            response.schema.editedCellCount = self._data.total_edited_cell_count

            self._pos = self._pos - 1

    def get_redo(self):
        if self._pos == (len(self._history) - 1):
            return self._blank_event

        state = self._history[self._pos]
        event = state['redo']
        state['redo_outputs'] = self._update_insertions(event, state['redo_outputs'])
        self._pos = self._pos + 1
        return event

    # analyses add and remove output columns outside of the undo history, so
    # when a change is undone or redone, the columns can be at other indices
    # than they were at when it was made. so the history refers to columns by
    # id, and keeps where the output columns were for the columns it inserts,
    # which have only an index

    def get_history_id(self, column):
        """what the history refers to a column by: its id or, as an empty
        (virtual) column is only a place after the data, -1 for the first of
        these, -2 for the second, and so on (see DataBlock.columnIds). an undo
        has no cells to write to these, but it reports the ones it emptied, as
        the client selects what it reports"""
        if column.is_virtual:
            return self._data.column_count - column.index - 1
        return column.id

    def _output_indices(self):
        return [ column.index for column in self._data if column.is_analysis_output ]

    def _update_insertions(self, event, output_indices):
        """update the indices of the columns an undo or a redo inserts, from
        when the output columns were at output_indices, to go between the same
        columns now. returns where the output columns are now"""
        others = [ column.index for column in self._data if not column.is_analysis_output ]
        for column_pb in event.schema.columns:
            if column_pb.action == jcoms.DataSetSchema.ColumnSchema.Action.Value('INSERT'):
                n_before = column_pb.index - sum(index < column_pb.index for index in output_indices)
                first = others[n_before - 1] + 1 if n_before > 0 else 0
                last = others[n_before]
                # where there are output columns between the two, either side
                # of them will do, so it's left on the side it was
                column_pb.index = min(max(column_pb.index, first), last)
        return self._output_indices()

    def _log_added_columns(self):
        """log the columns the change added: the ones it inserted, and the
        virtual ones it made real (typing into one does, and makes those before
        it real too). its undo removes them all, and its redo inserts them all,
        with the ids and the names they have"""
        insertions = { column_pb.id: column_pb for column_pb in self._event.schema.columns
            if column_pb.action == jcoms.DataSetSchema.ColumnSchema.Action.Value('INSERT') }
        ids_before = self._event_data['changes']
        added = [ column for column in self._data if not column.is_virtual and column.id not in ids_before ]
        # where the virtual columns began, before it added any
        index = self._data.column_count - len(added)

        for column in added:
            if column.id in insertions:
                insertions[column.id].name = column.name
                continue  # and see log_column_insertion()

            for event in (self._event_data['undo'], self._event):
                if event.incSchema is not True:
                    event.schema.filtersVisible = self._data._filters_visible
                    event.incSchema = True

            remove_pb = self._event_data['undo'].schema.columns.add()
            remove_pb.id = column.id
            remove_pb.action = jcoms.DataSetSchema.ColumnSchema.Action.Value('REMOVE')

            insert_pb = self._event.schema.columns.add()
            self._populate_column_schema(column, insert_pb)
            # the redo types into it anew, which can depend on its type
            insert_pb.dataType = DataType.NONE.value
            insert_pb.measureType = MeasureType.NONE.value
            insert_pb.missingValues[:] = [ ]
            insert_pb.index = index
            insert_pb.action = jcoms.DataSetSchema.ColumnSchema.Action.Value('INSERT')

    def _create_undo_event_data(self, event):
        data = { }
        inv_event = jcoms.DataSetRR()
        inv_event.op = jcoms.GetSet.Value('SET')

        prev_state = None
        if len(self._history) > 1:
            prev_state = self._history[len(self._history) - 1]

        data['undo'] = inv_event
        data['space_used'] = 0
        data['cells_in_added_rows'] = [ ]
        data['column_records'] = { }
        changes = { }
        for column in self._data:
            if column.is_virtual:
                break
            state_id = column.cell_tracker.state_id
            ranges = []
            changed = True
            if prev_state is not None and 'changes' in prev_state:
                if column.id in prev_state['changes']:
                    prev_column_state = prev_state['changes'][column.id]
                    if prev_column_state['state_id'] == state_id:
                        ranges = prev_column_state['ranges']
                        changed = False

            if changed:
                for range in column.cell_tracker.edited_cell_ranges:
                    ranges.append({'start': range['start'], 'end': range['end']})

            changes[column.id] = {'state_id': state_id, 'ranges': ranges, 'changed': changed }

        data['changes'] = changes

        row_changed = True
        removed_ranges = []
        added_ranges = []
        if prev_state is not None and 'row_changes' in prev_state:
            if prev_state['row_changes']['state_id'] == self._data.row_tracker.state_id:
                row_changed = False
                removed_ranges = prev_state['row_changes']['removed_ranges']
                added_ranges = prev_state['row_changes']['added_ranges']

        if row_changed:
            for removed_range in self._data.row_tracker.removed_row_ranges:
                removed_ranges.append({'index': removed_range['index'], 'count': removed_range['count']})
            for added_range in self._data.row_tracker.added_row_ranges:
                added_ranges.append({'start': added_range['start'], 'end': added_range['end']})

        data['row_changes'] = { 'state_id': self._data.row_tracker.state_id, 'removed_ranges': removed_ranges, 'added_ranges': added_ranges, 'changed': row_changed }

        self._event_data = data

    def log_space_used(self, size):
        if self._active:
            self._logged_space_used += size

    def log_type_change(self, column):
        """log a change of data or measure type about to be made to a column,
        whose cells it converts"""
        if self._active:
            self._record_column(column)
            record = self._event_data['column_records'].get(column.id)
            if record is not None:
                record.add_cells(column)

    def _record_column(self, column):
        """record what the column is like, if this is the first the change
        has altered of it"""
        records = self._event_data['column_records']
        if (not column.is_virtual
                and column.column_type in { ColumnType.DATA, ColumnType.NONE }
                and column.id not in records):
            records[column.id] = ColumnRecord(column)

    def _compact_column_records(self):
        event_data = self._event_data
        columns = { column.id: column for column in self._data }
        # the undo removes added rows, and with them any levels only they have
        in_added_rows = { column_id for column_ids, _, _ in event_data['cells_in_added_rows']
            for column_id in column_ids }

        records = { }
        for column_id, record in event_data['column_records'].items():
            column = columns.get(column_id)
            if (column is not None
                    and column_id not in in_added_rows
                    and record.matches(column)):
                continue
            record.compact(column)
            records[column_id] = record
            event_data['space_used'] += record.size
        event_data['column_records'] = records

    def log_filters_visible_change(self, oldValue):
        if self._active:
            new_event = self._event_data['undo']
            new_event.incSchema = True
            new_event.schema.filtersVisible = oldValue

    def log_sort_change(self, old_keys):
        if self._active:
            new_event = self._event_data['undo']

            if new_event.incSchema is not True:
                new_event.schema.filtersVisible = self._data._filters_visible

            new_event.incSchema = True
            new_event.schema.sort.SetInParent()
            del new_event.schema.sort.keys[:]
            for column_id, descending in old_keys:
                key_pb = new_event.schema.sort.keys.add()
                key_pb.columnId = column_id
                key_pb.descending = descending

    def log_column_modification(self, column, modify_pb=None):
        """log a column about to be modified: by modify_pb, or if None, by
        what's done to another column, which it's a transform of say"""
        if self._active and self._is_to_log(column):
            new_event = self._event_data['undo']

            if new_event.incSchema is not True:
                new_event.schema.filtersVisible = self._data._filters_visible

            new_event.incSchema = True
            inv_column_pb = new_event.schema.columns.add()
            self._populate_column_schema(column, inv_column_pb)
            inv_column_pb.action = jcoms.DataSetSchema.ColumnSchema.Action.Value('MODIFY')
            self._record_column(column)

        if modify_pb is None:
            return

        if self._suspend_cell_tracking is False and column.column_type is ColumnType.NONE:
            if ColumnType(modify_pb.columnType) == ColumnType.DATA:
                column.cell_tracker.set_cells_as_edited(0, self._data.row_count - 1)

    def _is_to_log(self, column):
        """whether how the column is now is how it was before the change. it
        isn't if it's logged already, or if the change added the column, which
        has a log of its own (see _log_added_columns())"""
        return (column.id in self._event_data['changes']
            and not any(column_pb.id == column.id for column_pb in self._event_data['undo'].schema.columns))

    def log_transform_deletion(self, transform):
        if self._active:
            new_event = self._event_data['undo']

            transform_schema = new_event.schema.transforms.add()
            self._populate_transform_schema(transform, transform_schema)

            for column in self._data:
                if column.transform == transform.id:
                    column_pb = new_event.schema.columns.add()
                    self._populate_column_schema(column, column_pb)

    def log_column_deletion(self, column):
        if self._active:
            event_data = self._event_data
            new_event = event_data['undo']

            prev_inserts = 0
            for column_pb in new_event.schema.columns:
                if column_pb.action == jcoms.DataSetSchema.ColumnSchema.Action.Value('INSERT'):
                    if column_pb.index < column.index:
                        prev_inserts += 1
                    else:
                        column_pb.index -= 1

            inv_column_pb = new_event.schema.columns.add()
            self._populate_column_schema(column, inv_column_pb)
            inv_column_pb.index -= prev_inserts
            inv_column_pb.action = jcoms.DataSetSchema.ColumnSchema.Action.Value('INSERT')

            if column.is_virtual is False and column.column_type not in { ColumnType.COMPUTED, ColumnType.RECODED, ColumnType.FILTER }:
                new_event.incData = True
                data_block = new_event.data.add()
                data_block.rowStart = 0
                data_block.rowCount = column.row_count
                event_data['space_used'] += self._populate_data(data_block, [ column ])
                self._record_column(column)

    def log_column_insertion(self, column, insert_pb):
        if self._active:
            new_event = self._event_data['undo']

            insert_pb.id = column.id

            if new_event.incSchema is not True:
                new_event.schema.filtersVisible = self._data._filters_visible

            new_event.incSchema = True
            inv_column_pb = new_event.schema.columns.add()
            inv_column_pb.id = column.id
            inv_column_pb.action = jcoms.DataSetSchema.ColumnSchema.Action.Value('REMOVE')

        if self._suspend_cell_tracking is False and ColumnType(insert_pb.columnType) == ColumnType.DATA:
            column.cell_tracker.set_cells_as_edited(0, self._data.row_count - 1)

    def log_data_write(self, columns, row_indices):
        """log the cells about to be written; row_indices are data set rows"""
        if self._active:
            event_data = self._event_data
            new_event = event_data['undo']

            new_event.incData = True
            r_count = self._data.row_count
            if len(columns) == 0:
                return

            # rows past the end are added by this write, so its undo
            # removes them rather than writing to them
            column_ids = [ self.get_history_id(column) for column in columns ]
            added = runs(index for index in row_indices if index >= r_count)
            for row_start, row_count in added:
                event_data['cells_in_added_rows'].append((column_ids, row_start, row_count))

            row_indices = [ index for index in row_indices if index < r_count ]
            if len(row_indices) > 0:
                data_block = new_event.data.add()
                data_block.rowIndices[:] = row_indices
                data_block.rowCount = len(row_indices)
                event_data['space_used'] += self._populate_data(data_block, columns)

            for column in columns:
                self._record_column(column)

    def log_rows_appended(self, start, end):
        if self._active:
            new_event = self._event_data['undo']

            new_block = new_event.rows.add()
            new_block.rowStart = start
            new_block.rowCount = end - start + 1
            new_block.action = jcoms.DataSetRR.RowData.RowDataAction.Value('REMOVE')

        if self._suspend_cell_tracking is False:
            for column in self._data:
                if column.column_type == ColumnType.DATA:
                    column.cell_tracker.insert_rows(start, end)

            self._data.row_tracker.log_rows_added(start, end - start + 1)

    def log_row_insertion(self, block):
        if self._active and block.action == jcoms.DataSetRR.RowData.RowDataAction.Value('INSERT'):
            new_event = self._event_data['undo']

            new_block = new_event.rows.add()
            new_block.rowStart = block.rowStart
            new_block.rowCount = block.rowCount
            new_block.action = jcoms.DataSetRR.RowData.RowDataAction.Value('REMOVE')

        if self._suspend_cell_tracking is False:
            for column in self._data:
                if column.column_type == ColumnType.DATA:
                    column.cell_tracker.insert_rows(block.rowStart, block.rowStart + block.rowCount - 1)

            self._data.row_tracker.log_rows_added(block.rowStart, block.rowCount)

    def log_row_deletion(self, block):
        if self._active and block.action == jcoms.DataSetRR.RowData.RowDataAction.Value('REMOVE'):
            event_data = self._event_data
            new_event = event_data['undo']

            prev_inserts = 0
            for block_pb in new_event.rows:
                if block_pb.action == jcoms.DataSetRR.RowData.RowDataAction.Value('INSERT'):
                    if block_pb.rowStart < block.rowStart:
                        prev_inserts += block_pb.rowCount
                    else:
                        block_pb.rowStart -= block.rowCount

            new_block = new_event.rows.add()
            new_block.rowStart = block.rowStart - prev_inserts
            new_block.rowCount = block.rowCount
            new_block.action = jcoms.DataSetRR.RowData.RowDataAction.Value('INSERT')

            has_data = False
            for column in self._data:
                if column.column_type == ColumnType.DATA:
                    has_data = True
                    break

            if has_data:
                new_event.incData = True
                data_block = new_event.data.add()
                data_block.rowStart = block.rowStart
                data_block.rowCount = block.rowCount
                columns = [ column for column in self._data.columns_ex_hidden if not column.is_virtual ]
                event_data['space_used'] += self._populate_data(data_block, columns)
                for column in columns:
                    self._record_column(column)

        # update cell changed tracker
        if self._suspend_cell_tracking is False:
            row_end = block.rowStart + block.rowCount - 1
            self._data.row_tracker.log_rows_removed(block.rowStart, row_end)

            for column in self._data:
                column.cell_tracker.remove_rows(block.rowStart, row_end)

    def set_cells_as_edited(self, column, row_start, row_end):
        if self._suspend_cell_tracking is False:
            column.cell_tracker.set_cells_as_edited(row_start, row_end)

    def _populate_data(self, block_pb, columns):
        # undo blocks address data set rows, so they replay correctly
        # whatever the view order at the time, and columns by id, so they do
        # whatever output columns there are. they have the cells of text
        # columns by import value, as more than one level can have a label
        if len(block_pb.rowIndices) == 0:
            block_pb.rowIndices[:] = range(block_pb.rowStart, block_pb.rowStart + block_pb.rowCount)
        block_pb.columnIds[:] = [ self.get_history_id(column) for column in columns ]
        block_pb.columnCount = len(columns)
        row_indices = block_pb.rowIndices
        is_clear = True
        size = 0
        end_redo = False
        for column in columns:
            if end_redo:
                break

            if column.data_type == DataType.DECIMAL:
                for r in row_indices:
                    cell = block_pb.values.add()
                    if r >= column.row_count:
                        cell.o = jcoms.SpecialValues.Value('MISSING')
                        size += sys.getsizeof(cell.o)
                    else:
                        value = column[r]
                        if math.isnan(value):
                            cell.o = jcoms.SpecialValues.Value('MISSING')
                            size += sys.getsizeof(cell.o)
                        else:
                            cell.d = value
                            size += sys.getsizeof(cell.d)
                            is_clear = False
                    if is_clear is False and size > ModTracker.MAX_SPACE_AVAILABLE:
                        end_redo = True
                        break
            elif column.data_type == DataType.TEXT:
                for r in row_indices:
                    cell = block_pb.values.add()
                    if r >= column.row_count:
                        cell.o = jcoms.SpecialValues.Value('MISSING')
                        size += sys.getsizeof(cell.o)
                    else:
                        if column.has_levels:
                            value = column.get_import_value(column.raw(r))
                        else:
                            value = column[r]
                        if value == '':
                            cell.o = jcoms.SpecialValues.Value('MISSING')
                            size += sys.getsizeof(cell.o)
                        else:
                            cell.s = value
                            size += sys.getsizeof(cell.s)
                            is_clear = False
                    if is_clear is False and size > ModTracker.MAX_SPACE_AVAILABLE:
                        end_redo = True
                        break
            else:
                for r in row_indices:
                    cell = block_pb.values.add()
                    if r >= column.row_count:
                        cell.o = jcoms.SpecialValues.Value('MISSING')
                        size += sys.getsizeof(cell.o)
                    else:
                        value = column[r]
                        if value == -2147483648:
                            cell.o = jcoms.SpecialValues.Value('MISSING')
                            size += sys.getsizeof(cell.o)
                        else:
                            cell.i = value
                            is_clear = False
                            size += sys.getsizeof(cell.i)
                    if is_clear is False and size > ModTracker.MAX_SPACE_AVAILABLE:
                        end_redo = True
                        break
        if is_clear:
            block_pb.clear = True
            size = 0
            del block_pb.values[:]
        elif end_redo:
            self._active = False

        return size

    def _populate_column_schema(self, column, column_schema):
        column_schema.name = column.name
        column_schema.importName = column.import_name
        column_schema.id = column.id
        column_schema.index = column.index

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

        if column.cell_tracker.is_edited:
            for range in column.cell_tracker.edited_cell_ranges:
                cell_range_pb = column_schema.editedCellRanges.add()
                cell_range_pb.start = range['start']
                cell_range_pb.end = range['end']

    def _populate_levels(self, column, column_schema):
        """for the client. the history has a column's levels in its record"""
        column_schema.hasLevels = True

        if column.has_levels:
            for level in column.levels:
                level_pb = column_schema.levels.add()
                level_pb.value = level[0]
                level_pb.label = level[1]
                level_pb.importValue = level[2]
                if len(level) >= 4:
                    level_pb.pinned = level[3]

    def _populate_transform_schema(self, transform, transform_schema):
        transform_schema.name = transform.name
        transform_schema.id = transform.id
        transform_schema.formula[:] = transform.formula
        transform_schema.formulaMessage[:] = transform.formula_message
        transform_schema.description = transform.description
        transform_schema.suffix = transform.suffix
        transform_schema.measureType = transform.measure_type.value
        transform_schema.colourIndex = transform.colour_index
