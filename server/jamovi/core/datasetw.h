//
// Copyright (C) 2016 Jonathon Love
//

#ifndef DATASETW_H
#define DATASETW_H

#include <string>
#include <vector>

#include "dataset.h"
#include "memorymapw.h"
#include "columnw.h"

class ColumnW;

class DataSetW : public DataSet
{
public:
    std::vector<int> countLevels(int columnId, bool exFiltered, const std::string &search, const std::vector<int> &searchColumnIds, bool searchWhole, const std::vector<int> &termIds, const std::vector<std::string> &termTexts, const std::vector<bool> &termWhole, const std::vector<bool> &termPick, const std::vector<std::vector<std::string>> &termImportValues, const std::vector<bool> &termMissing);

    static DataSetW *create(MemoryMapW *mm);
    static DataSetW *retrieve(MemoryMapW *mm);

    ColumnW appendColumn(const char *name, const char *importName);
    ColumnW insertColumn(int index, const char *name, const char *importName);
    void appendRows(int n);
    void insertRows(int rowStart, int rowEnd);
    void deleteRows(int rowStart, int rowEnd);
    void deleteColumns(int rowStart, int rowEnd);
    void setRowCount(size_t count);
    void refreshFilterState();
    bool refreshViewOrder(const std::vector<int> &columnIds, const std::vector<bool> &descending, bool exFiltered, const std::string &search, const std::vector<int> &searchColumnIds, bool searchWhole, const std::vector<int> &termIds, const std::vector<std::string> &termTexts, const std::vector<bool> &termWhole, const std::vector<bool> &termPick, const std::vector<std::vector<std::string>> &termImportValues, const std::vector<bool> &termMissing);
    bool updateViewOrder(bool exFiltered, const std::string &search, const std::vector<int> &searchColumnIds, bool searchWhole, const std::vector<int> &termIds, const std::vector<std::string> &termTexts, const std::vector<bool> &termWhole, const std::vector<bool> &termPick, const std::vector<std::vector<std::string>> &termImportValues, const std::vector<bool> &termMissing);
    bool isViewOrderSorted(const std::vector<int> &columnIds, const std::vector<bool> &descending);

    ColumnW operator[](int index);
    ColumnW operator[](const char *name);
    ColumnW getColumnById(int id);
    ColumnW viewOrder();
    ColumnW viewLookup();

    bool hasWeights();
    int weights();
    void setWeights(int id);

    ColumnW swapWithScratchColumn(ColumnW &column);
    void discardScratchColumn(int id);

    void setEdited(bool edited);
    bool isEdited() const;

    void setBlank(bool blank);
    bool isBlank() const;

protected:

    DataSetW(MemoryMapW *memoryMap);
    static void initColumn(MemoryMapW *mm, ColumnStruct *&column);
    static ColumnStruct *createIndexColumn(DataSetW *ds, MemoryMapW *mm);

    std::vector<std::vector<double> > sortKeys(const std::vector<int> &columnIds, const std::vector<bool> &descending);
    bool setViewOrder(const std::vector<int> &rows);
    std::vector<char> searchRows(const std::string &search, const std::vector<int> &columnIds, bool whole);
    std::vector<char> matchRows(const std::string &search, const std::vector<int> &searchColumnIds, bool searchWhole, const std::vector<int> &termIds, const std::vector<std::string> &termTexts, const std::vector<bool> &termWhole, const std::vector<bool> &termPick, const std::vector<std::vector<std::string>> &termImportValues, const std::vector<bool> &termMissing);

private:

    MemoryMapW *_mm;
    bool _edited;
    bool _blank;
};

#endif // DATASETW_H
