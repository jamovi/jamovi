#
# Copyright (C) 2016-2018 Jonathon Love
#

from libcpp cimport bool
from libcpp.string cimport string
from libcpp.vector cimport vector
from libcpp.list cimport list as cpplist
from libcpp.pair cimport pair
from libc.limits cimport INT_MIN

from cython.operator cimport dereference as deref, postincrement as inc

from jamovi.server.utils import is_int32

import math
import os
import os.path
import sys

from enum import Enum

ctypedef char* charptr

cdef extern from "column.h":
    cdef cppclass CLevelData "LevelData":
        CLevelData()
        CLevelData(int value, const char *label, bool pinned)
        CLevelData(const char *value, const char *label, bool pinned)
        int ivalue() const
        const char *svalue() const
        const char *label() const
        bool pinned() const
        bool treatAsMissing() const
        bool filtered() const
    ctypedef union Value:
        char *s
        double d
        int i
    ctypedef enum CMeasureType  "MeasureType::Type":
        CMeasureTypeNone        "MeasureType::NONE"
        CMeasureTypeNominal     "MeasureType::NOMINAL"
        CMeasureTypeOrdinal     "MeasureType::ORDINAL"
        CMeasureTypeContinuous  "MeasureType::CONTINUOUS"
        CMeasureTypeID          "MeasureType::ID"
    ctypedef enum CDataType  "DataType::Type":
        CDataTypeNone     "DataType::NONE"
        CDataTypeInteger  "DataType::INTEGER"
        CDataTypeDecimal  "DataType::DECIMAL"
        CDataTypeText     "DataType::TEXT"
    ctypedef struct CMissingValue "MissingValue":
        int type
        int optr
        Value value

cdef extern from "datasetw.h":
    cdef cppclass CDataSet "DataSetW":
        @staticmethod
        CDataSet *create(CMemoryMap *mm) except +
        @staticmethod
        CDataSet *retrieve(CMemoryMap *mm) except +
        int rowCount() except +
        int rowCountExFiltered() except +
        int columnCount() except +
        bool isRowFiltered(int index) except +
        CColumn appendColumn(const char *name, const char *importName) except +
        CColumn insertColumn(int index, const char *name, const char *importName) except +
        void setRowCount(size_t count) except +
        void insertRows(int start, int end) except +
        void deleteRows(int start, int end) except +
        void deleteColumns(int start, int end) except +
        void refreshFilterState() except +
        bool refreshViewOrder(const vector[int] &columnIds, const vector[bool] &descending, bool exFiltered, const string &search, const vector[int] &searchColumnIds, bool searchWhole, const vector[int] &termIds, const vector[string] &termTexts, const vector[bool] &termWhole, const vector[bool] &termPick, const vector[vector[string]] &termImportValues, const vector[bool] &termMissing) except +
        vector[int] countLevels(int columnId, bool exFiltered, const string &search, const vector[int] &searchColumnIds, bool searchWhole, const vector[int] &termIds, const vector[string] &termTexts, const vector[bool] &termWhole, const vector[bool] &termPick, const vector[vector[string]] &termImportValues, const vector[bool] &termMissing) except +
        bool updateViewOrder(bool exFiltered, const string &search, const vector[int] &searchColumnIds, bool searchWhole, const vector[int] &termIds, const vector[string] &termTexts, const vector[bool] &termWhole, const vector[bool] &termPick, const vector[vector[string]] &termImportValues, const vector[bool] &termMissing) except +
        bool isViewOrderSorted(const vector[int] &columnIds, const vector[bool] &descending) except +
        int viewRowCount() except +
        int getDataIndex(int viewRow) except +
        int getViewIndex(int dataRow) except +
        CColumn operator[](int index) except +
        CColumn operator[](const char *name) except +
        CColumn getColumnById(int id) except +
        bool hasWeights() except +
        int weights() except +
        void setWeights(int id) except +
        void setEdited(bool edited) except +
        bool isEdited() except +
        void setBlank(bool blank) except +
        bool isBlank() except +

def _level_terms(terms):
    # a term is (column id, text, whole cell), or with (import values, missing)
    # after it for a level list: the ticked levels', and whether blanks match
    pick = [ len(term) > 3 and term[3] is not None for term in terms ]
    import_values = [ [ value.encode('utf-8') for value in term[3] ] if p else [ ] for term, p in zip(terms, pick) ]
    missing = [ (True if p and term[4] else False) for term, p in zip(terms, pick) ]  # bool() here is C++'s
    return pick, import_values, missing


class ColumnIterator:
    def __init__(self, dataset):
        self._i = 0
        self._dataset = dataset
    def __next__(self):
        if self._i >= self._dataset.column_count:
            raise StopIteration
        c = self._dataset[self._i]
        self._i += 1
        return c

cdef class DataSet:

    cdef CDataSet *_this

    @staticmethod
    def create(MemoryMap memoryMap):
        ds = DataSet()
        ds._this = CDataSet.create(memoryMap._this)
        return ds

    @staticmethod
    def retrieve(MemoryMap memoryMap):
        ds = DataSet()
        ds._this = CDataSet.retrieve(memoryMap._this)
        return ds

    def attach(self, read_only=False):
        pass

    def detach(self):
        pass

    def set_values(self, columns, row_offset, values):
        if (isinstance(columns, int) or
                isinstance(columns, str)):
            columns = [columns]

        for index, index_or_name in enumerate(columns):
            column_values = values[index]
            self[index_or_name].set_values(row_offset, column_values)

    def get_values(self, columns, row_offset, n_rows):
        if (isinstance(columns, int) or
                isinstance(columns, str)):
            columns = [columns]

        values = [None] * len(columns)
        for index, index_or_name in enumerate(columns):
            values[index] = self[index_or_name].get_values(row_offset, n_rows)

        return values

    def __getitem__(self, index_or_name):
        cdef int index
        cdef string name

        c = Column()

        if isinstance(index_or_name, int):
            index = index_or_name
            c._this = deref(self._this)[index]
        elif isinstance(index_or_name, str):
            name = index_or_name.encode('utf-8')
            c._this = deref(self._this)[name.c_str()]
        else:
            raise ValueError

        return c

    def __iter__(self):
        return ColumnIterator(self)

    def append_column(self, name, import_name=''):
        c = Column()
        c._this = self._this.appendColumn(name.encode('utf-8'), import_name.encode('utf-8'))
        return c

    def insert_column(self, index, name, import_name=''):
        c = Column()
        c._this = self._this.insertColumn(index, name.encode('utf-8'), import_name.encode('utf-8'))
        return c

    def set_row_count(self, count):
        self._this.setRowCount(count)

    def insert_rows(self, row_start, row_end):
        self._this.insertRows(row_start, row_end)

    def delete_rows(self, row_start, row_end):
        self._this.deleteRows(row_start, row_end)

    def delete_columns(self, col_start, col_end):
        self._this.deleteColumns(col_start, col_end)

    def is_row_filtered(self, index):
        return self._this.isRowFiltered(index)

    @property
    def row_count(self):
        return self._this.rowCount()

    @property
    def row_count_ex_filtered(self):
        return self._this.rowCountExFiltered()

    @property
    def column_count(self):
        return self._this.columnCount()

    @property
    def weights(self) -> int:
        return self._this.weights()

    def set_weights(self, id: int):
        self._this.setWeights(id)

    def refresh_filter_state(self):
        self._this.refreshFilterState()

    def refresh_view_order(self, sort_keys, ex_filtered, search=None, terms=()):
        cdef vector[int] column_ids = [ column_id for column_id, _ in sort_keys ]
        cdef vector[bool] descending = [ desc for _, desc in sort_keys ]
        text, search_ids, whole = search or ('', [ ], False)
        term_ids = [ term[0] for term in terms ]
        term_texts = [ term[1].encode('utf-8') for term in terms ]
        term_whole = [ term[2] for term in terms ]
        term_pick, term_import_values, term_missing = _level_terms(terms)
        return self._this.refreshViewOrder(column_ids, descending, ex_filtered, text.encode('utf-8'), search_ids, whole, term_ids, term_texts, term_whole, term_pick, term_import_values, term_missing)

    def update_view_order(self, ex_filtered, search=None, terms=()):
        text, search_ids, whole = search or ('', [ ], False)
        term_ids = [ term[0] for term in terms ]
        term_texts = [ term[1].encode('utf-8') for term in terms ]
        term_whole = [ term[2] for term in terms ]
        term_pick, term_import_values, term_missing = _level_terms(terms)
        return self._this.updateViewOrder(ex_filtered, text.encode('utf-8'), search_ids, whole, term_ids, term_texts, term_whole, term_pick, term_import_values, term_missing)

    def count_levels(self, column_id, ex_filtered, search=None, terms=()):
        text, search_ids, whole = search or ('', [ ], False)
        term_ids = [ term[0] for term in terms ]
        term_texts = [ term[1].encode('utf-8') for term in terms ]
        term_whole = [ term[2] for term in terms ]
        term_pick, term_import_values, term_missing = _level_terms(terms)
        return list(self._this.countLevels(column_id, ex_filtered, text.encode('utf-8'), search_ids, whole, term_ids, term_texts, term_whole, term_pick, term_import_values, term_missing))

    def is_view_order_sorted(self, sort_keys):
        cdef vector[int] column_ids = [ column_id for column_id, _ in sort_keys ]
        cdef vector[bool] descending = [ desc for _, desc in sort_keys ]
        return self._this.isViewOrderSorted(column_ids, descending)

    @property
    def view_row_count(self):
        return self._this.viewRowCount()

    def get_data_indices(self, view_start, view_count):
        cdef int view_end = min(view_start + view_count, self._this.viewRowCount())
        cdef int i
        indices = [ ]
        for i in range(view_start, view_end):
            indices.append(self._this.getDataIndex(i))
        return indices

    def get_view_indices(self, data_indices):
        cdef int n_rows = self._this.rowCount()
        cdef int view_row
        view_rows = [ ]
        for index in data_indices:
            if index < n_rows:
                view_row = self._this.getViewIndex(index)
                if view_row != INT_MIN:
                    view_rows.append(view_row)
        return view_rows

cdef extern from "columnw.h":
    cdef cppclass CColumn "ColumnW":
        const char *name() except +
        void setName(const char *name) except +
        const char *importName() except +
        void setImportName(const char *name) except +
        const char *description() except +
        void setDescription(const char *description) except +
        int id() except +
        void setId(int id) except +
        void setColumnType(CColumnType columnType) except +
        CColumnType columnType() except +
        void setDataType(CDataType dataType) except +
        CDataType dataType() except +
        void setMeasureType(CMeasureType measureType) except +
        CMeasureType measureType() except +
        void setAutoMeasure(bool auto) except +
        bool autoMeasure() except +
        void append[T](const T &value) except +
        T raw[T](int index) except +
        const char *raws(int index) except +
        void setIValue(int index, int value, bool init) except +
        void setDValue(int index, double value, bool init) except +
        void setSValue(int index, const char *value, bool init) except +
        const char *getLabel(int value) except +
        const char *getLabel(const char* value) except +
        const char *getImportValue(int value) except +
        int valueForLabel(const char *label) except +
        void appendLevel(int value, const char *label, const char *importValue, bool pinned) except +
        void appendLevel(int value, const char *label) except +
        void insertLevel(int value, const char *label, const char *importValue, bool pinned) except +
        void insertLevel(int value, const char *label) except +
        int levelCount() except +
        bool hasLevel(const char *label) except +
        bool hasLevel(int value) except +
        bool hasLevels() except +
        void clearLevels() except +
        void updateLevelCounts() except +
        void trimUnusedLevels() except +
        const vector[CLevelData] levels() except +
        void setLevels(vector[CLevelData] levels) except +
        void restoreLevels(const vector[CLevelData] &levels, const vector[int] &rowIndices, const vector[int] &rowValues) except +
        void setMissingValues(vector[CMissingValue] missingValues) except +
        const vector[CMissingValue] missingValues() except +
        void setDPs(int dps) except +
        int dps() except +
        int rowCount() except +
        int rowCountExFiltered() except +
        int changes() except +
        const char *formula() except +
        void setFormula(const char *value) except +
        const char *formulaMessage() except +
        void setFormulaMessage(const char *value) except +
        void setActive(bool active) except +
        bool active() except +
        void setTrimLevels(bool trim) except +
        bool trimLevels() except +
        void changeDMType(CDataType dataType, CMeasureType measureType) except +
        bool shouldTreatAsMissing(int index) except +

    ctypedef enum CColumnType "ColumnType::Type":
        CColumnTypeNone       "ColumnType::NONE"
        CColumnTypeData       "ColumnType::DATA"
        CColumnTypeComputed   "ColumnType::COMPUTED"
        CColumnTypeRecoded    "ColumnType::RECODED"
        CColumnTypeFilter     "ColumnType::FILTER"
        CColumnTypeOutput     "ColumnType::OUTPUT"

class CellIterator:
    def __init__(self, column):
        self._i = 0
        self._column = column
    def __next__(self):
        if self._i >= self._column.row_count:
            raise StopIteration
        c = self._column[self._i]
        self._i += 1
        return c


cdef class Column:
    cdef CColumn _this

    @property
    def id(self):
        return self._this.id()

    @id.setter
    def id(self, id):
        self._this.setId(id)

    @property
    def name(self):
        return self._this.name().decode('utf-8')

    @name.setter
    def name(self, name):
        if not isinstance(name, str):
            raise TypeError('name must be instance of str')
        self._this.setName(name.encode('utf-8'))

    @property
    def import_name(self):
        return self._this.importName().decode('utf-8')

    @import_name.setter
    def import_name(self, name):
        if not isinstance(name, str):
            raise TypeError('name must be instance of str')
        self._this.setImportName(name.encode('utf-8'))

    @property
    def description(self):
        return self._this.description().decode('utf-8')

    @description.setter
    def description(self, desc):
        if not isinstance(desc, str):
            raise TypeError('desc must be instance of str')
        self._this.setDescription(desc.encode('utf-8'))

    @property
    def column_type(self):
        return ColumnType(self._this.columnType())

    @column_type.setter
    def column_type(self, column_type):
        if not isinstance(column_type, ColumnType):
            raise TypeError('column_type must be an instance of ColumnType')
        if column_type is not self.column_type:
            self._this.setColumnType(column_type.value)


    @property
    def data_type(self):
        return DataType(self._this.dataType())

    @property
    def measure_type(self):
        return MeasureType(self._this.measureType())

    @measure_type.setter
    def measure_type(self, measure_type):
        self._this.setMeasureType(measure_type.value)

    @property
    def auto_measure(self):
        return self._this.autoMeasure()

    @auto_measure.setter
    def auto_measure(self, auto):
        self._this.setAutoMeasure(auto)

    @property
    def formula(self):
        fmla = self._this.formula()
        if fmla is NULL:
            return ''
        return fmla.decode('utf-8')

    @formula.setter
    def formula(self, value):
        self._this.setFormula(value.encode('utf-8'))

    @property
    def formula_message(self):
        fmla_msg = self._this.formulaMessage()
        if fmla_msg is NULL:
            return ''
        return fmla_msg.decode('utf-8')

    @formula_message.setter
    def formula_message(self, value):
        self._this.setFormulaMessage(value.encode('utf-8'))

    @property
    def dps(self):
        if self._this.dataType() != CDataTypeDecimal:
            return 0
        return self._this.dps()

    @dps.setter
    def dps(self, dps):
        self._this.setDPs(dps)

    @property
    def trim_levels(self):
        return self._this.trimLevels()

    @trim_levels.setter
    def trim_levels(self, trim):
        self._this.setTrimLevels(trim)

    def determine_dps(self):
        if self.data_type == DataType.DECIMAL:
            ceiling_dps = 3
            max_dps = 0
            for value in self:
                max_dps = max(max_dps, Column.how_many_dps(value, ceiling_dps))
                if max_dps == ceiling_dps:
                    break
            self.dps = max_dps

    @property
    def active(self):
        return self._this.active()

    @active.setter
    def active(self, active):
        self._this.setActive(active)


    @staticmethod
    def how_many_dps(value, max_dp=3):
        if math.isfinite(value) is False:
            return 0
        if math.isclose(value, 0):
            return 0

        max_dp_required = 0
        value %= 1
        as_string = '{v:.{dp}f}'.format(v=value, dp=max_dp)
        as_string = as_string[2:]

        for dp in range(max_dp, 0, -1):
            index = dp - 1
            if as_string[index] != '0':
                max_dp_required = dp
                break

        return max_dp_required

    def append(self, value):
        cdef charptr null_value = NULL
        cdef CDataType data_type = self._this.dataType()
        if data_type == CDataTypeDecimal:
            self._this.append[double](value)
        elif data_type == CDataTypeText and self._this.measureType() == CMeasureTypeID:
            self._this.append[charptr](null_value)
            self._this.setSValue(self.row_count - 1, value.encode('utf-8'), False)
        else:
            self._this.append[int](value)

    def append_level(self, raw, label, import_value=None, pinned=False):
        if import_value is None:
            import_value = label
        self._this.appendLevel(raw, label.encode('utf-8'), import_value.encode('utf-8'), pinned)

    def insert_level(self, raw, label, import_value=None, pinned=False):
        if import_value is None:
            import_value = label
        self._this.insertLevel(raw, label.encode('utf-8'), import_value.encode('utf-8'), pinned)

    def get_label(self, value):
        cdef int v
        if value == -2147483648:
            return ''
        v = value
        return self._this.getLabel(v).decode('utf-8')

    def get_import_value(self, value):
        return self._this.getImportValue(value).decode('utf-8')

    def get_value_for_label(self, label):
        return self._this.valueForLabel(label.encode('utf-8'))

    def clear_levels(self):
        self._this.clearLevels()

    def trim_unused_levels(self):
        self._this.trimUnusedLevels()

    @property
    def has_levels(self):
        return self._this.hasLevels()

    @property
    def level_count(self):
        return self._this.levelCount()

    def has_level(self, index_or_name):
        cdef int i
        cdef string s
        if type(index_or_name) is int:
            i = index_or_name
            return self._this.hasLevel(i)
        else:
            s = index_or_name.encode('utf-8')
            return self._this.hasLevel(s.c_str())

    @property
    def levels(self):
        arr = [ ]
        if self.has_levels:
            levels = self._this.levels()
            if self._this.dataType() == CDataTypeText:
                count = 0
                for level in levels:
                    arr.append((
                        count,
                        level.label().decode('utf-8'),
                        level.svalue().decode('utf-8'),
                        level.pinned(),
                        level.filtered(),
                        level.treatAsMissing()))
                    count += 1
            else:
                for level in levels:
                    arr.append((
                        level.ivalue(),
                        level.label().decode('utf-8'),
                        level.svalue().decode('utf-8'),
                        level.pinned(),
                        level.filtered(),
                        level.treatAsMissing()))
        return arr

    @property
    def missing_values(self):
        arr = [ ]
        missing_values = self._this.missingValues()
        for missing_value in missing_values:
            if missing_value.type == 0:
                arr.append( self.string_missing_value({ 'optr': missing_value.optr, 'value': missing_value.value.s.decode('utf-8'), 'type': missing_value.type }))
            elif missing_value.type == 1:
                arr.append( self.string_missing_value({ 'optr': missing_value.optr, 'value': missing_value.value.d, 'type': missing_value.type }))
            else:
                arr.append( self.string_missing_value({ 'optr': missing_value.optr, 'value': missing_value.value.i, 'type': missing_value.type }))
        return arr

    @property
    def row_count(self):
        return self._this.rowCount()

    @property
    def row_count_ex_filtered(self):
        return self._this.rowCountExFiltered()

    @property
    def changes(self):
        return self._this.changes()

    def clear_at(self, index):
        cdef CDataType data_type = self._this.dataType()
        if data_type == CDataTypeDecimal:
            self._this.setDValue(index, float('nan'), False)
        elif data_type == CDataTypeText and self._this.measureType() == CMeasureTypeID:
            self._this.setSValue(index, '', False)
        else:
            self._this.setIValue(index, -2147483648, False)

    def clear(self):
        for index in range(self.row_count):
            self.clear_at(index)
        self.clear_levels()

    def __setitem__(self, index, value):
        import warnings
        warnings.simplefilter('always', DeprecationWarning)  # turn off filter
        warnings.warn('Column.__setitem__() is deprecated',
                      category=DeprecationWarning,
                      stacklevel=2)
        warnings.simplefilter('default', DeprecationWarning)  # reset filter

        if index >= self._this.rowCount():
            raise IndexError()

        if self._this.dataType() == CDataTypeDecimal:
            self._this.setDValue(index, value, False)
        else:
            self._this.setIValue(index, value, False)

    def set_value(self, index, value, initing=False):
        cdef CDataType data_type
        cdef int level_i
        cdef bytes level_v

        if index >= self._this.rowCount():
            raise IndexError()

        # the C++ data/measure types are used here (rather than the
        # properties), as constructing the python enums is slow

        data_type = self._this.dataType()

        if data_type == CDataTypeDecimal:
            self._this.setDValue(index, value, False)
        elif data_type == CDataTypeText and isinstance(value, str):
            if self._this.measureType() == CMeasureTypeID:
                self._this.setSValue(index, value.encode('utf-8'), initing)
            else:
                if value == '':
                    level_i = -2147483648
                else:
                    level_v = value.encode('utf-8')
                    if self._this.hasLevel(<const char*>level_v):
                        level_i = self._this.valueForLabel(level_v)
                    else:
                        level_i = self._this.levelCount()
                        self._this.appendLevel(level_i, level_v, level_v, False)
                self._this.setIValue(index, level_i, initing)
        else:
            self._this.setIValue(index, value, initing)

    def set_values(self, index, values, initing=False):
        for i, value in enumerate(values):
            self.set_value(index + i, value, initing=initing)

    def get_values(self, index, n):
        values = [None] * n
        for i in range(n):
            values[i] = self.get_value(index + i)
        return values

    def get_value(self, index):
        cdef int raw
        cdef CDataType data_type

        if index >= self._this.rowCount():
            raise IndexError()

        # see set_value() re the use of the C++ types
        data_type = self._this.dataType()

        if data_type == CDataTypeDecimal:
            return self._this.raw[double](index)
        elif data_type == CDataTypeText:
            if self._this.measureType() == CMeasureTypeID:
                return self._this.raws(index).decode()
            else:
                raw = self._this.raw[int](index)
                return self._this.getLabel(raw).decode()
        else:
            return self._this.raw[int](index)

    def __getitem__(self, index):
        return self.get_value(index)

    def __iter__(self):
        return CellIterator(self)

    def raw(self, index):
        if self._this.dataType() == CDataTypeDecimal:
            return self._this.raw[double](index)
        else:
            return self._this.raw[int](index)

    def set_data_type(self, data_type):
        self._this.setDataType(data_type.value)

    def set_measure_type(self, measure_type):
        self._this.setMeasureType(measure_type.value)

    def set_levels(self, levels):
        cdef vector[CLevelData] new_levels
        cdef const char* label
        cdef const char* svalue
        cdef int ivalue
        cdef bool pinned

        if self.data_type == DataType.TEXT:
            for level in levels:
                utf8_bytes = level[2].encode('utf-8')
                svalue = utf8_bytes
                utf8_bytes = level[1].encode('utf-8')
                label = utf8_bytes
                pinned = level[3]
                new_levels.push_back(CLevelData(svalue, label, pinned))
        else:
            for level in levels:
                ivalue = level[0]
                utf8_bytes = level[1].encode('utf-8')
                label = utf8_bytes
                pinned = level[3]
                new_levels.push_back(CLevelData(ivalue, label, pinned))

        self._this.setLevels(new_levels)

    def restore_levels(self, levels, cells=()):
        """for undo: put back the levels there were, used or not, and the cells
        which had other values, as (index, value) pairs. the other cells keep
        the level they have"""
        cdef vector[CLevelData] old_levels
        cdef vector[int] indices
        cdef vector[int] values

        is_text = self.data_type == DataType.TEXT
        for value, label, import_value, pinned in levels:
            label = label.encode('utf-8')
            if is_text:
                import_value = import_value.encode('utf-8')
                old_levels.push_back(CLevelData(<const char*>import_value, <const char*>label, <bool>pinned))
            else:
                old_levels.push_back(CLevelData(<int>value, <const char*>label, <bool>pinned))

        for index, value in cells:
            indices.push_back(index)
            values.push_back(value)

        self._this.restoreLevels(old_levels, indices, values)

    def _parse_missing_value(self, missing_value):
        optr = 0
        new_value = missing_value.strip()
        if new_value.startswith('=='):
            optr = 0
            new_value = new_value[2:].strip()
        elif new_value.startswith('!='):
            optr = 1
            new_value = new_value[2:].strip()
        elif new_value.startswith('<='):
            optr = 2
            new_value = new_value[2:].strip()
        elif new_value.startswith('>='):
            optr = 3
            new_value = new_value[2:].strip()
        elif new_value.startswith('<'):
            optr = 4
            new_value = new_value[1:].strip()
        elif new_value.startswith('>'):
            optr = 5
            new_value = new_value[1:].strip()

        type = 0
        if new_value.startswith('"') or new_value.startswith("'"):
            type = 0
            new_value = new_value[1:-1]
        else:
            type = 1
            new_value = float(new_value)
            if self.data_type == DataType.INTEGER and new_value.is_integer() and is_int32(new_value):
                type = 2
                new_value = int(new_value)

        return {'optr': optr, 'value': new_value, 'type': type }

    def string_missing_value(self, missing_value):
        new_value = ''
        if missing_value['optr'] == 0:
            new_value = '== '
        elif missing_value['optr'] == 1:
            new_value = '!= '
        elif missing_value['optr'] == 2:
            new_value = '<= '
        elif missing_value['optr'] == 3:
            new_value = '>= '
        elif missing_value['optr'] == 4:
            new_value = '< '
        elif missing_value['optr'] == 5:
            new_value = '> '

        if missing_value['type'] == 0:
            new_value = "{}'{}'".format(new_value, missing_value['value'])
        elif missing_value['type'] == 1 and missing_value['value'].is_integer():
            # decimal columns store whole values as doubles too, but they
            # should read back as written (i.e. == 5 rather than == 5.0)
            new_value = "{}{}".format(new_value, int(missing_value['value']))
        else:
            new_value = "{}{}".format(new_value, missing_value['value'])

        return new_value

    def set_missing_values(self, missing_values):
        cdef vector[CMissingValue] new_missing_values
        cdef CMissingValue m_value

        # we have to keep all the missing values bytes in play
        # i.e. we can't let them get replaced on the stack
        # so we keep them in a list, rather than just assigning to a
        # temp variable ... kinda surprising this is necessary
        utf8_bytes = [None] * len(missing_values)

        for index, missing_value in enumerate(missing_values):
            pmv = self._parse_missing_value(missing_value)
            if pmv['type'] == 0:
                utf8_bytes[index] = pmv['value'].encode('utf-8')
                m_value.value.s = utf8_bytes[index]
            elif pmv['type'] == 1:
                m_value.value.d = pmv['value']
            elif pmv['type'] == 2:
                m_value.value.i = pmv['value']

            m_value.type = pmv['type']
            m_value.optr = pmv['optr']
            new_missing_values.push_back(m_value)

        self._this.setMissingValues(new_missing_values)

    def change(self,
        data_type=None,
        measure_type=None,
        levels=None):

        if data_type is None:
            data_type = DataType.NONE
        elif not isinstance(data_type, DataType):
            raise TypeError('data_type must be an instance of DataType')

        if measure_type is None:
            measure_type = MeasureType.NONE
        elif not isinstance(measure_type, MeasureType):
            raise TypeError('measure_type must be an instance of MeasureType')

        if data_type == self.data_type:  # unchanged
            data_type = DataType.NONE

        if measure_type == self.measure_type:  # unchanged
            measure_type = MeasureType.NONE

        if ((data_type != self.data_type and data_type != DataType.NONE) or
            (measure_type != self.measure_type and measure_type != MeasureType.NONE)):
            self._this.changeDMType(data_type.value, measure_type.value)
            self.determine_dps()
        elif levels is not None:
            self.set_levels(levels)

    def should_treat_as_missing(self, index):
        return self._this.shouldTreatAsMissing(index)

cdef extern from "dirs.h":
    cdef cppclass CDirs "Dirs":
        @staticmethod
        string homeDir() except +
        @staticmethod
        string documentsDir() except +
        @staticmethod
        string downloadsDir() except +
        @staticmethod
        string appDataDir() except +
        @staticmethod
        string tempDir() except +
        @staticmethod
        string exeDir() except +
        @staticmethod
        string rHomeDir() except +
        @staticmethod
        string libraryDir() except +
        @staticmethod
        string desktopDir() except +

cdef class Dirs:
    @staticmethod
    def app_data_dir():
        # return decode(CDirs.appDataDir())
        # CDirs.appDataDir() seems to have stopped working under macOS
        # hence, us handling it here.

        if sys.platform == 'darwin':
            path = os.path.expanduser('~/Library/Application Support/jamovi')
            os.makedirs(path, exist_ok=True)
            return path
        else:
            return decode(CDirs.appDataDir())

    @staticmethod
    def temp_dir():
        return decode(CDirs.tempDir())
    @staticmethod
    def exe_dir():
        return decode(CDirs.exeDir())
    @staticmethod
    def documents_dir():
        return decode(CDirs.documentsDir())
    @staticmethod
    def downloads_dir():
        return decode(CDirs.downloadsDir())
    @staticmethod
    def home_dir():
        return decode(CDirs.homeDir())
    @staticmethod
    def desktop_dir():
        return decode(CDirs.desktopDir())

cdef extern from "memorymapw.h":
    cdef cppclass CMemoryMap "MemoryMapW":
        @staticmethod
        CMemoryMap *create(string path, unsigned long long size) except +
        void close() except +

cdef class MemoryMap:
    cdef CMemoryMap *_this

    @staticmethod
    def create(path, size=4*1024*1024):
        mm = MemoryMap()
        mm._this = CMemoryMap.create(path.encode('utf-8'), size=size)
        return mm

    def __init__(self):
        pass

    def close(self):
        self._this.close()


def decode(string str):
    return str.c_str().decode('utf-8')


class DataType(Enum):
    INTEGER = CDataTypeInteger
    DECIMAL = CDataTypeDecimal
    TEXT    = CDataTypeText
    NONE    = CDataTypeNone

    @staticmethod
    def stringify(data_type):
        if data_type == DataType.INTEGER:
            return 'Integer'
        elif data_type == DataType.DECIMAL:
            return 'Decimal'
        elif data_type == DataType.TEXT:
            return 'Text'
        else:
            return 'Integer'

    @staticmethod
    def parse(data_type):
        if data_type == 'Integer':
            return DataType.INTEGER
        elif data_type == 'Decimal':
            return DataType.DECIMAL
        elif data_type == 'Text':
            return DataType.TEXT
        else:
            return DataType.INTEGER


class MeasureType(Enum):
    NONE         = CMeasureTypeNone
    NOMINAL      = CMeasureTypeNominal
    ORDINAL      = CMeasureTypeOrdinal
    CONTINUOUS   = CMeasureTypeContinuous
    ID           = CMeasureTypeID

    @staticmethod
    def stringify(measure_type):
        if measure_type == MeasureType.CONTINUOUS:
            return 'Continuous'
        elif measure_type == MeasureType.ORDINAL:
            return 'Ordinal'
        elif measure_type == MeasureType.NOMINAL:
            return 'Nominal'
        elif measure_type == MeasureType.ID:
            return 'ID'
        else:
            return 'None'

    @staticmethod
    def parse(measure_type):
        if measure_type == 'Continuous':
            return MeasureType.CONTINUOUS
        elif measure_type == 'Ordinal':
            return MeasureType.ORDINAL
        elif measure_type == 'Nominal':
            return MeasureType.NOMINAL
        elif measure_type == 'ID':
            return MeasureType.ID
        elif measure_type == 'None':
            return MeasureType.NONE
        else:
            return MeasureType.CONTINUOUS

class ColumnType(Enum):
    NONE     = CColumnTypeNone
    DATA     = CColumnTypeData
    COMPUTED = CColumnTypeComputed
    RECODED  = CColumnTypeRecoded
    FILTER  = CColumnTypeFilter
    OUTPUT  = CColumnTypeOutput

    @staticmethod
    def stringify(value):
        if value == ColumnType.DATA:
            return 'Data'
        elif value == ColumnType.COMPUTED:
            return 'Computed'
        elif value == ColumnType.RECODED:
            return 'Recoded'
        elif value == ColumnType.FILTER:
            return 'Filter'
        elif value == ColumnType.OUTPUT:
            return 'Output'
        elif value == ColumnType.NONE:
            return 'None'
        else:
            return 'Data'

    @staticmethod
    def parse(value):
        if value == 'Data':
            return ColumnType.DATA
        elif value == 'Computed':
            return ColumnType.COMPUTED
        elif value == 'Recoded':
            return ColumnType.RECODED
        elif value == 'Filter':
            return ColumnType.FILTER
        elif value == 'Output':
            return ColumnType.OUTPUT
        elif value == 'None':
            return ColumnType.NONE
        else:
            return ColumnType.DATA

cdef extern from "platforminfo.h":
    cdef cppclass CPlatformInfo "PlatformInfo":
        @staticmethod
        cpplist[string] platform()

class PlatformInfo:
    @staticmethod
    def platform():
        platforms = CPlatformInfo.platform()
        ps = [ ]
        for plat in platforms:
            ps.append(decode(plat))
        return ps
