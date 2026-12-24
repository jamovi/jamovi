//
// Copyright (C) 2016 Jonathon Love
//

#include "datasetw.h"

#include <cstring>
#include <climits>
#include <stdexcept>
#include <cmath>
#include <algorithm>

using namespace std;

DataSetW *DataSetW::create(MemoryMapW *mm)
{
    DataSetW *ds = new DataSetW(mm);
    DataSetStruct *rel = mm->allocateBase<DataSetStruct>();
    ds->_rel = rel;

    ColumnStruct **columns = mm->allocateBase<ColumnStruct *>(65536);
    DataSetStruct *dss = mm->resolve(rel);

    dss->columns = columns;
    dss->capacity = 65536;  // "ought to be enough for anybody"
    dss->columnCount = 0;
    dss->rowCount = 0;
    dss->nextColumnId = 1;  // an id of zero is reserved for 'no column'
    dss->scratch = NULL;
    dss->rowCountExFiltered = 0;
    dss->viewOrder = NULL;
    dss->viewLookup = NULL;
    dss->viewRowCount = 0;
    dss->weights = 0;

    // add the view order columns (allocating may move the memory map)
    ColumnStruct *viewOrder = createIndexColumn(ds, mm);
    ColumnStruct *viewLookup = createIndexColumn(ds, mm);
    dss = mm->resolve<DataSetStruct>(ds->_rel);
    dss->viewOrder = viewOrder;
    dss->viewLookup = viewLookup;

    return ds;
}

ColumnStruct *DataSetW::createIndexColumn(DataSetW *ds, MemoryMapW *mm)
{
    ColumnStruct *col = mm->allocateBase<ColumnStruct>();
    ColumnStruct *resolved = mm->resolve(col);
    initColumn(mm, resolved);
    ColumnW column = ColumnW(ds, mm, col);
    column.setDataType(DataType::INTEGER);
    column.setMeasureType(MeasureType::ID);
    return col;
}

DataSetW *DataSetW::retrieve(MemoryMapW *mm)
{
    DataSetW *ds = new DataSetW(mm);

    ds->_rel = mm->root<DataSetStruct>();

    return ds;
}

DataSetW::DataSetW(MemoryMapW *mm)
    : DataSet(mm)
{
    _mm = mm;
    _edited = false;
    _blank = false;
}

void DataSetW::setEdited(bool edited)
{
    _edited = edited;
}

bool DataSetW::isEdited() const
{
    return _edited;
}

void DataSetW::setBlank(bool blank)
{
    _blank = blank;
}

bool DataSetW::isBlank() const
{
    return _blank;
}

ColumnW DataSetW::operator[](const char *name)
{
    for (int i = 0; i < columnCount(); i++)
    {
        ColumnW column = (*this)[i];
        if (strcmp(column.name(), name) == 0)
            return column;
    }

    throw runtime_error("no such column");
}

ColumnW DataSetW::operator[](int index)
{
    DataSetStruct *dss = _mm->resolve<DataSetStruct>(_rel);

    if (index < 0 || index >= dss->columnCount)
        throw runtime_error("index out of bounds");

    ColumnStruct **columns = _mm->resolve<ColumnStruct*>(dss->columns);
    ColumnStruct *rel = columns[index];

    return ColumnW(this, _mm, rel);
}

ColumnW DataSetW::getColumnById(int id)
{
    for (int i = 0; i < columnCount(); i++)
    {
        ColumnW column = (*this)[i];
        if (column.id() == id)
            return column;
    }

    throw runtime_error("no such column");
}

ColumnW DataSetW::insertColumn(int index, const char *name, const char *importName)
{
    if (index < 0 || index > columnCount())
        throw runtime_error("index out of bounds");

    appendColumn(name, importName);

    int nCols = columnCount();
    ColumnStruct **columns = _mm->resolve(struc()->columns);
    ColumnStruct *toMove = columns[nCols - 1];
    int nMove = nCols - index - 1;
    size_t szMove = nMove * sizeof(ColumnStruct*);

    memmove(&columns[index+1], &columns[index], szMove);
    columns[index] = toMove;

    ColumnW wrapper = ColumnW(this, _mm, toMove);
    wrapper.setRowCount<int>(rowCount());

    return wrapper;
}

ColumnW DataSetW::appendColumn(const char *name, const char *importName)
{
    DataSetStruct *dss = struc();
    int columnId = dss->nextColumnId;
    dss->nextColumnId += 1;

    int columnCount = struc()->columnCount;

    if (columnCount >= struc()->capacity)
        throw runtime_error("Too many columns");

    int n = strlen(name);
    char *chars = _mm->allocate<char>(n + 1);  // +1 for null terminator
    memcpy(chars, name, n + 1);
    chars = _mm->base<char>(chars);

    int n2 = strlen(importName);
    char *chars2 = _mm->allocate<char>(n2 + 1);  // +1 for null terminator
    memcpy(chars2, importName, n2 + 1);
    chars2 = _mm->base<char>(chars2);

    ColumnStruct **columns;
    ColumnStruct *column;

    column = _mm->allocateBase<ColumnStruct>();
    dss = struc();
    columns = _mm->resolve(dss->columns);
    columns[columnCount] = column;

    column = strucC(columnCount);

    initColumn(_mm, column);

    column->name = chars;
    column->importName = chars2;
    column->id = columnId;

    struc()->columnCount++;

    ColumnW wrapper = ColumnW(this, _mm, _mm->base<ColumnStruct>(column));
    wrapper.setRowCount<int>(rowCount());

    return wrapper;
}

void DataSetW::initColumn(MemoryMapW *mm, ColumnStruct *&columnp)
{
    ColumnStruct *column = columnp;

    column->name = NULL;
    column->importName = NULL;
    column->description = NULL;
    column->id = -1;

    column->columnType = ColumnType::DATA;
    column->dataType = DataType::INTEGER;
    column->measureType = MeasureType::NOMINAL;
    column->autoMeasure = false;
    column->dps = 0;
    column->active = true;
    column->trimLevels = true;
    column->changes = 0;

    column->formula = NULL;
    column->formulaCapacity = 0;
    column->formulaMessage = NULL;
    column->formulaMessageCapacity = 0;

    column->rowCount = 0;
    column->blocksUsed = 0;
    column->blockCapacity = 1024;
    column->levelsUsed = 0;
    column->levelsCapacity = 0;
    column->missingValues = NULL;
    column->missingValuesUsed = 0;
    column->missingValuesCapacity = 0;

    ColumnStruct *rel = mm->base(column);
    Block** blocks = mm->allocateBase<Block*>(column->blockCapacity);

    column = mm->resolve(rel);
    column->blocks = blocks;

    columnp = column;
}

void DataSetW::setRowCount(size_t count)
{
    DataSetStruct *dss = _mm->resolve<DataSetStruct>(_rel);
    ColumnStruct **columns = _mm->resolve<ColumnStruct*>(dss->columns);

    for (int i = 0; i < dss->columnCount; i++)
    {
        ColumnStruct *c = columns[i];
        ColumnW column(this, _mm, c);

        if (column.dataType() == DataType::DECIMAL)
            column.setRowCount<double>(count);
        else if (column.dataType() == DataType::TEXT && column.measureType() == MeasureType::ID)
            column.setRowCount<char*>(count);
        else
            column.setRowCount<int>(count);

        dss     = _mm->resolve(_rel);
        columns = _mm->resolve(dss->columns);
    }

    dss = _mm->resolve(_rel);
    dss->rowCount = count;
}

void DataSetW::appendRows(int n)
{
    DataSetStruct *dss = _mm->resolve<DataSetStruct>(_rel);
    ColumnStruct **columns = _mm->resolve<ColumnStruct*>(dss->columns);

    for (int i = 0; i < dss->columnCount; i++)
    {
        ColumnStruct *c = columns[i];
        ColumnW column(this, _mm, c);

        if (column.dataType() == DataType::DECIMAL)
        {
            for (int j = 0; j < n; j++)
                column.append<double>(NAN);
        }
        else if (column.dataType() == DataType::TEXT &&
                 column.measureType() == MeasureType::ID)
        {
            for (int j = 0; j < n; j++)
                column.append<char*>(NULL);
        }
        else
        {
            for (int j = 0; j < n; j++)
                column.append<int>(INT_MIN);
        }

        dss     = _mm->resolve(_rel);
        columns = _mm->resolve(dss->columns);
    }

    dss->rowCount += n;
}

void DataSetW::insertRows(int insStart, int insEnd)
{
    int insCount = insEnd - insStart + 1;
    int finalCount = rowCount() + insCount;

    for (int i = 0; i < columnCount(); i++)
        (*this)[i].insertRows(insStart, insEnd);

    setRowCount(finalCount);
}

void DataSetW::deleteRows(int delStart, int delEnd)
{
    DataSetStruct *dss = _mm->resolve<DataSetStruct>(_rel);
    ColumnStruct **columns = _mm->resolve<ColumnStruct*>(dss->columns);

    int delCount = delEnd - delStart + 1;
    int startCount = dss->rowCount;
    int finalCount = dss->rowCount - delCount;

    // delete from right to left, so filter rows are deleted last
    for (int i = dss->columnCount - 1; i >= 0; i--)
    {
        ColumnStruct *c = columns[i];
        ColumnW column(this, _mm, c);

        if (column.dataType() == DataType::DECIMAL)
        {
            for (int j = delStart; j < finalCount; j++)
            {
                int from = j + delCount;
                int to = j;
                double value = column.raw<double>(from);
                column.setDValue(to, value);
            }

            column.setRowCount<double>(finalCount);
        }
        else if (column.dataType() == DataType::TEXT &&
                 column.measureType() == MeasureType::ID)
        {
            for (int j = delStart; j < finalCount; j++)
            {
                int from = j + delCount;
                int to = j;
                column.cellAt<char*>(to) = column.cellAt<char*>(from);
            }

            column.setRowCount<char*>(finalCount);
        }
        else
        {
            for (int j = delStart; j < finalCount; j++)
            {
                int from = j + delCount;
                int to = j;
                column.setIValue(to, INT_MIN);
                int value = column.raw<int>(from);
                column.setIValue(to, value);
            }

            for (int j = finalCount; j < startCount; j++)
                column.setIValue(j, INT_MIN);

            column.setRowCount<int>(finalCount);
        }

        // the memory map may have moved
        dss     = _mm->resolve(_rel);
        columns = _mm->resolve(dss->columns);
    }

    dss->rowCount = finalCount;
}

void DataSetW::deleteColumns(int delStart, int delEnd)
{
    // at the moment this just leaks memory, but we
    // should store the deleted columns for re-use

    DataSetStruct *dss = _mm->resolve<DataSetStruct>(_rel);

    if (delStart > delEnd)
        return;

    if (delStart < 0 || delEnd >= dss->columnCount)
        throw runtime_error("index out of bounds");

    int delCount = delEnd - delStart + 1;
    int startCount = dss->columnCount;
    int finalCount = dss->columnCount - delCount;
    int nToMove = startCount - delStart - delCount;

    ColumnStruct **columns = _mm->resolve(struc()->columns);
    memmove(&columns[delStart], &columns[delEnd+1], nToMove * sizeof(ColumnStruct*));

    dss->columnCount -= delCount;
}

ColumnW DataSetW::viewOrder()
{
    DataSetStruct *dss = _mm->resolve<DataSetStruct>(_rel);
    return ColumnW(this, _mm, dss->viewOrder);
}

ColumnW DataSetW::viewLookup()
{
    DataSetStruct *dss = _mm->resolve<DataSetStruct>(_rel);
    return ColumnW(this, _mm, dss->viewLookup);
}

void DataSetW::refreshFilterState()
{
    int nRows = 0;

    for (int rowNo = 0; rowNo < rowCount(); rowNo++)
    {
        if ( ! isRowFiltered(rowNo))
            nRows++;
    }

    DataSetStruct *dss = _mm->resolve<DataSetStruct>(_rel);
    ColumnStruct **columns = _mm->resolve(struc()->columns);

    dss->rowCountExFiltered = nRows;

    for (int i = 0; i < dss->columnCount; i++)
    {
        ColumnStruct *c = columns[i];
        ColumnW column(this, _mm, c);
        if (column.columnType() != ColumnType::FILTER)
            column.updateLevelCounts();
    }
}

vector<vector<double> > DataSetW::sortKeys(const vector<int> &columnIds, const vector<bool> &descending)
{
    vector<vector<double> > keys;
    for (size_t i = 0; i < columnIds.size(); i++)
        keys.push_back(getColumnById(columnIds[i]).sortKeys(descending[i]));
    return keys;
}

static bool sortsBefore(const vector<vector<double> > &keys, int a, int b)
{
    for (const vector<double> &key : keys)
    {
        if (key[a] < key[b])
            return true;
        if (key[a] > key[b])
            return false;
    }
    return false;
}

vector<char> DataSetW::searchRows(const string &search, const vector<int> &columnIds, bool whole)
{
    // the rows matching the search in any of the columns (every column if
    // none are given); empty when there's no search

    if (search.empty())
        return vector<char>();

    string text = search;
    for (char &c : text)
        c = tolower((unsigned char)c);

    vector<char> matches(rowCount(), 0);

    if (columnIds.empty())
    {
        for (int i = 0; i < columnCount(); i++)
        {
            ColumnW column = (*this)[i];
            if (column.columnType() != ColumnType::FILTER && column.columnType() != ColumnType::NONE)
                column.searchRows(text, whole, matches);
        }
    }
    else
    {
        for (int columnId : columnIds)
            getColumnById(columnId).searchRows(text, whole, matches);
    }

    return matches;
}

vector<int> DataSetW::countLevels(int columnId, bool exFiltered, const string &search, const vector<int> &searchColumnIds, bool searchWhole, const vector<int> &termIds, const vector<string> &termTexts, const vector<bool> &termWhole, const vector<bool> &termPick, const vector<vector<string>> &termImportValues, const vector<bool> &termMissing)
{
    // each level's number of rows matching the search and terms given (the
    // caller leaves out the column's own), in level order, then the rows
    // with no value

    vector<char> matches = matchRows(search, searchColumnIds, searchWhole, termIds, termTexts, termWhole, termPick, termImportValues, termMissing);
    int nRows = rowCount();
    vector<char> include(nRows, 1);
    for (int rowNo = 0; rowNo < nRows; rowNo++)
        include[rowNo] = ! (exFiltered && isRowFiltered(rowNo)) && (matches.empty() || matches[rowNo]);
    return getColumnById(columnId).countLevels(include);
}

vector<char> DataSetW::matchRows(const string &search, const vector<int> &searchColumnIds, bool searchWhole, const vector<int> &termIds, const vector<string> &termTexts, const vector<bool> &termWhole, const vector<bool> &termPick, const vector<vector<string>> &termImportValues, const vector<bool> &termMissing)
{
    // the search, and each column's term: a row must match them all.
    // empty when there's nothing to match

    vector<char> matches = searchRows(search, searchColumnIds, searchWhole);

    for (size_t i = 0; i < termIds.size(); i++)
    {
        vector<char> term;
        if (termPick[i])
        {
            // a level list: the ticked levels, even none (which matches nothing)
            term.assign(rowCount(), 0);
            getColumnById(termIds[i]).pickRows(termImportValues[i], termMissing[i], term);
        }
        else
        {
            term = searchRows(termTexts[i], { termIds[i] }, termWhole[i]);
            if (term.empty())
                continue;
        }
        if (matches.empty())
            matches = move(term);
        else
            for (size_t rowNo = 0; rowNo < matches.size(); rowNo++)
                matches[rowNo] = matches[rowNo] && term[rowNo];
    }

    return matches;
}

bool DataSetW::refreshViewOrder(const vector<int> &columnIds, const vector<bool> &descending, bool exFiltered, const string &search, const vector<int> &searchColumnIds, bool searchWhole, const vector<int> &termIds, const vector<string> &termTexts, const vector<bool> &termWhole, const vector<bool> &termPick, const vector<vector<string>> &termImportValues, const vector<bool> &termMissing)
{
    // the view order is the data set rows displayed, in the order they're
    // displayed; exFiltered omits filtered rows. ties retain the data set
    // order. returns whether the view order changed

    int nRows = rowCount();

    vector<char> matches = matchRows(search, searchColumnIds, searchWhole, termIds, termTexts, termWhole, termPick, termImportValues, termMissing);

    vector<int> rows;
    rows.reserve(nRows);
    for (int rowNo = 0; rowNo < nRows; rowNo++)
    {
        if (( ! exFiltered || ! isRowFiltered(rowNo)) && (matches.empty() || matches[rowNo]))
            rows.push_back(rowNo);
    }

    vector<vector<double> > keys = sortKeys(columnIds, descending);
    if ( ! keys.empty())
    {
        stable_sort(rows.begin(), rows.end(), [&keys](int a, int b) {
            return sortsBefore(keys, a, b);
        });
    }

    return setViewOrder(rows);
}

bool DataSetW::updateViewOrder(bool exFiltered, const string &search, const vector<int> &searchColumnIds, bool searchWhole, const vector<int> &termIds, const vector<string> &termTexts, const vector<bool> &termWhole, const vector<bool> &termPick, const vector<vector<string>> &termImportValues, const vector<bool> &termMissing)
{
    // rows remain where they're displayed; rows no longer displayed are
    // dropped, and newly displayed rows go last. rows edited so they no
    // longer match the search remain, as they're being worked on, and so
    // do rows added, as they're being filled in

    int nRows = rowCount();
    int nView = viewRowCount();
    int nRowsBefore = viewLookup().rowCount();
    ColumnW order = viewOrder();

    vector<int> rows;
    rows.reserve(nRows);
    vector<bool> displayed(nRows, false);

    for (int viewRow = 0; viewRow < nView; viewRow++)
    {
        int rowNo = order.raw<int>(viewRow);
        if (rowNo < nRows && ( ! exFiltered || ! isRowFiltered(rowNo)))
        {
            rows.push_back(rowNo);
            displayed[rowNo] = true;
        }
    }

    vector<char> matches = matchRows(search, searchColumnIds, searchWhole, termIds, termTexts, termWhole, termPick, termImportValues, termMissing);

    for (int rowNo = 0; rowNo < nRows; rowNo++)
    {
        if ( ! displayed[rowNo] && ( ! exFiltered || ! isRowFiltered(rowNo)) && (matches.empty() || matches[rowNo] || rowNo >= nRowsBefore))
            rows.push_back(rowNo);
    }

    return setViewOrder(rows);
}

bool DataSetW::isViewOrderSorted(const vector<int> &columnIds, const vector<bool> &descending)
{
    vector<vector<double> > keys = sortKeys(columnIds, descending);
    ColumnW order = viewOrder();
    int nView = viewRowCount();

    for (int viewRow = 1; viewRow < nView; viewRow++)
    {
        if (sortsBefore(keys, order.raw<int>(viewRow), order.raw<int>(viewRow - 1)))
            return false;
    }
    return true;
}

bool DataSetW::setViewOrder(const vector<int> &rows)
{
    int nRows = rowCount();
    int nView = (int)rows.size();
    ColumnW order = viewOrder();
    ColumnW lookup = viewLookup();

    bool changed = (nView != viewRowCount());
    for (int viewRow = 0; ! changed && viewRow < nView; viewRow++)
        changed = (order.raw<int>(viewRow) != rows[viewRow]);

    // the lookup still needs resizing if only hidden rows were added or removed
    if ( ! changed && lookup.rowCount() == nRows)
        return false;

    order._setRowCount<int>(nView);
    lookup._setRowCount<int>(nRows);

    for (int rowNo = 0; rowNo < nRows; rowNo++)
        lookup.cellAt<int>(rowNo) = INT_MIN;

    for (int viewRow = 0; viewRow < nView; viewRow++)
    {
        order.cellAt<int>(viewRow) = rows[viewRow];
        lookup.cellAt<int>(rows[viewRow]) = viewRow;
    }

    _mm->resolve<DataSetStruct>(_rel)->viewRowCount = nView;

    return changed;
}

ColumnW DataSetW::swapWithScratchColumn(ColumnW &column)
{
    ColumnStruct *scratch = struc()->scratch;

    if (scratch == NULL)
    {
        scratch = _mm->allocate<ColumnStruct>();
        initColumn(_mm, scratch);
        scratch = _mm->base(scratch);
    }

    ColumnStruct *old = _mm->resolve(column._rel);

    scratch = _mm->resolve(scratch);

    /*int rowCount = scratch->rowCount;
    int capacity = scratch->capacity;
    Block **blocks = scratch->blocks;
    int blocksUsed = scratch->blocksUsed;
    int blockCapacity = scratch->blockCapacity;
    Level *levels = scratch->levels;
    int levelsUsed = scratch->levelsUsed;
    int levelsCapacity = scratch->levelsCapacity;

    *scratch = *old;
    scratch->rowCount = rowCount;
    scratch->capacity = capacity;
    scratch->blocks = blocks;
    scratch->blocksUsed = blocksUsed;
    scratch->blockCapacity = blockCapacity;
    scratch->levels = levels;
    scratch->levelsUsed = levelsUsed;
    scratch->levelsCapacity = levelsCapacity;*/

    scratch->name = old->name;
    scratch->description = old->description;
    scratch->importName = old->importName;
    scratch->columnType = old->columnType;
    scratch->autoMeasure = old->autoMeasure;
    scratch->active = old->active;
    scratch->trimLevels = old->trimLevels;
    scratch->changes = old->changes;

    scratch->formula = old->formula;
    scratch->formulaCapacity = old->formulaCapacity;
    scratch->formulaMessage = old->formulaMessage;
    scratch->formulaMessageCapacity = old->formulaMessageCapacity;

    scratch = _mm->base(scratch);

    ColumnStruct *tmp = column._rel;
    column._rel = scratch;
    struc()->scratch = tmp;

    ColumnStruct **columns = _mm->resolve(struc()->columns);
    for (int i = 0; i < columnCount(); i++)
    {
        if (columns[i] == tmp)
        {
            columns[i] = column._rel;
            break;
        }
    }

    return ColumnW(this, _mm, tmp);
}

void DataSetW::discardScratchColumn(int id)
{
    ColumnStruct *scratch = struc()->scratch;
    if (scratch == NULL)
        return;

    scratch = _mm->resolve(scratch);
    if (scratch->id == id)
        scratch->id = -1;
}

bool DataSetW::hasWeights()
{
    DataSetStruct *dss = _mm->resolve<DataSetStruct>(_rel);

    if (dss->weights < 1)
        return false;

    try
    {
        getColumnById(dss->weights);
        return true;
    }
    catch (runtime_error)
    {
        return false;
    }
}

int DataSetW::weights()
{
    return _mm->resolve<DataSetStruct>(_rel)->weights;
}

void DataSetW::setWeights(int id)
{
    _mm->resolve<DataSetStruct>(_rel)->weights = id;
}
