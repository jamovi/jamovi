//
// Copyright (C) 2016 Jonathon Love
//

#include "column.h"

#include <stdexcept>
#include <climits>
#include <sstream>
#include <cstring>
#include <iomanip>
#include <regex>

#include "dataset.h"

using namespace std;

Column::Column(DataSet *parent, MemoryMap *mm, ColumnStruct *rel)
{
    _parent = parent;
    _mm = mm;
    _rel = rel;
}

int Column::id() const {
    return struc()->id;
}

const char *Column::name() const
{
    const char *name = struc()->name;
    if (name != NULL)
        return _mm->resolve(name);
    else
        return "";
}

const char *Column::importName() const
{
    const char *importName = struc()->importName;
    if (importName != NULL)
        return _mm->resolve(importName);
    else
        return "";
}

const char *Column::description() const
{
    const char *desc = struc()->description;
    if (desc != NULL)
        return _mm->resolve(desc);
    else
        return "";
}

ColumnType::Type Column::columnType() const
{
    return (ColumnType::Type) struc()->columnType;
}

DataType::Type Column::dataType() const
{
    return (DataType::Type) struc()->dataType;
}

MeasureType::Type Column::measureType() const
{
    return (MeasureType::Type) struc()->measureType;
}

bool Column::autoMeasure() const {
    return struc()->autoMeasure;
}

int Column::rowCount() const {
    return struc()->rowCount;
}

int Column::rowCountExFiltered() const {
    return _parent->rowCountExFiltered();
}

int Column::dps() const
{
    return struc()->dps;
}

bool Column::active() const
{
    return struc()->active;
}

bool Column::trimLevels() const
{
    return struc()->trimLevels;
}

const char *Column::formula() const
{
    if (struc()->formula == NULL)
        return NULL;
    return _mm->resolve(struc()->formula);
}

const char *Column::formulaMessage() const
{
    if (struc()->formulaMessage == NULL)
        return NULL;
    return _mm->resolve(struc()->formulaMessage);
}

ColumnStruct *Column::struc() const
{
    return _mm->resolve(_rel);
}

int Column::levelCount() const
{
    return struc()->levelsUsed;
}

int Column::levelCountExTreatAsMissings(bool requiresMissings) const
{
    int count = 0;
    ColumnStruct *s = struc();
    Level *levels = _mm->resolve(s->levels);
    for (int i = 0; i < s->levelsUsed; i++)
    {
        Level &level = levels[i];
        if (requiresMissings || level.treatAsMissing == false)
            count++;
    }
    return count;
}

int Column::levelCountExFiltered(bool requiresMissings) const
{
    int count = 0;
    ColumnStruct *s = struc();
    Level *levels = _mm->resolve(s->levels);
    for (int i = 0; i < s->levelsUsed; i++)
    {
        Level &level = levels[i];
        if (level.countExFiltered > 0
                && (requiresMissings || level.treatAsMissing == false))
            count++;
    }
    return count;
}

const char* Column::raws(int index)
{
    const char *value = cellAt<char*>(index);
    if (value == NULL)
        return "";
    else
        return _mm->resolve(value);
}

const vector<MissingValue> Column::missingValues() const
{
    vector<MissingValue> m;

    ColumnStruct *s = struc();
    MissingValue *missingValues = _mm->resolve(s->missingValues);

    for (int i = 0; i < s->missingValuesUsed; i++)
    {
        MissingValue &mv = missingValues[i];

        MissingValue cmv;
        cmv.type = mv.type;
        cmv.optr = mv.optr;
        cmv.value = mv.value;
        if (mv.type == 0)
            cmv.value.s = _mm->resolve(mv.value.s);

        m.push_back(cmv);
    }

    return m;
}

const vector<LevelData> Column::levels() const
{
    vector<LevelData> m;

    ColumnStruct *s = struc();
    Level *levels = _mm->resolve(s->levels);

    for (int i = 0; i < s->levelsUsed; i++)
    {
        Level &l = levels[i];
        bool filtered = trimLevels() && l.countExFiltered == 0;
        bool treatAsMissing = l.treatAsMissing;
        bool pinned = l.pinned;

        if (dataType() == DataType::TEXT)
        {
            char *value = _mm->resolve(l.importValue);
            char *label = _mm->resolve(l.label);
            m.push_back(LevelData(value, label, pinned, filtered, treatAsMissing));
        }
        else
        {
            int value   = l.value;
            char *label = _mm->resolve(l.label);
            m.push_back(LevelData(value, label, pinned, filtered, treatAsMissing));
        }
    }

    return m;
}

bool Column::hasUnusedLevels() const
{
    ColumnStruct *s = struc();
    Level *levels = _mm->resolve(s->levels);

    for (int i = 0; i < s->levelsUsed; i++)
    {
        Level &l = levels[i];
        if (l.countExFiltered == 0)
            return true;
    }

    return false;
}

const char *Column::getLabel(const char* value) const
{
    if (value[0] == '\0')
        return value;

    ColumnStruct *s = struc();
    Level *levels = _mm->resolve(s->levels);

    for (int i = 0; i < s->levelsUsed; i++)
    {
        Level &l = levels[i];
        const char *importValue = _mm->resolve(l.importValue);
        if (strcmp(importValue, value) == 0)
            return _mm->resolve(l.label);
    }

    stringstream ss;
    ss << "level " << value << " not found in " << this->name();
    throw runtime_error(ss.str());
}

const char *Column::getLabel(int value) const
{
    if (value == INT_MIN)
        return "";

    const Level *level = rawLevel(value);
    if (level != NULL)
        return _mm->resolve(level->label);

    stringstream ss;
    ss << "level " << value << " not found in " << this->name();
    throw runtime_error(ss.str());
}

const char *Column::getImportValue(int value) const
{
    if (value == INT_MIN)
        return "";

    const Level *level = rawLevel(value);
    if (level != NULL)
    {
        const char *iv = _mm->resolve(level->importValue);
        if (iv[0] != '\0')
            return iv;
        else
            return _mm->resolve(level->label);
    }

    stringstream ss;
    ss << "level " << value << " not found";
    throw runtime_error(ss.str());
}

int Column::valueForLabel(const char *label) const
{
    ColumnStruct *s = struc();
    Level *levels = _mm->resolve(s->levels);

    for (int i = 0; i < s->levelsUsed; i++)
    {
        Level &level = levels[i];
        const char *l = _mm->resolve(level.label);
        if (strcmp(l, label) == 0)
        {
            return level.value;
        }
        else
        {
            const char *iv = _mm->resolve(level.importValue);
            if (strcmp(iv, label) == 0)
                return level.value;
        }
    }

    stringstream ss;
    ss << "level '" << label << "' not found";
    throw runtime_error(ss.str());
}

bool Column::hasLevels() const
{
    return measureType() != MeasureType::CONTINUOUS &&
           measureType() != MeasureType::ID;
}

bool Column::hasLevel(const char *label) const
{
    ColumnStruct *s = struc();
    Level *levels = _mm->resolve(s->levels);

    for (int i = 0; i < s->levelsUsed; i++)
    {
        Level &level = levels[i];
        const char *l = _mm->resolve(level.label);
        if (strcmp(l, label) == 0)
        {
            return true;
        }
        else
        {
            const char *iv = _mm->resolve(level.importValue);
            if (strcmp(iv, label) == 0)
                return true;
        }
    }

    return false;
}

bool Column::hasLevel(int value) const
{
    return rawLevel(value) != NULL;
}

Level *Column::rawLevel(int value) const
{
    ColumnStruct *s = struc();
    Level *levels = _mm->resolve(s->levels);
    int count = s->levelsUsed;

    // this is called for every row, so we try a binary search first. levels are
    // usually in ascending order, but needn't be (i.e. the user can reorder
    // them), so a miss here doesn't mean the level doesn't exist
    // (std::lower_bound() isn't used, as it requires them to be in order)

    int low = 0;
    int high = count;

    while (low < high)
    {
        int mid = low + (high - low) / 2;
        if (levels[mid].value < value)
            low = mid + 1;
        else
            high = mid;
    }

    if (low < count && levels[low].value == value)
        return &levels[low];

    for (int i = 0; i < count; i++)
    {
        Level &level = levels[i];
        if (level.value == value)
            return &level;
    }

    return NULL;
}

int Column::getIndexExFiltered(int index)
{
    return _parent->getIndexExFiltered(index);
}

bool Column::shouldTreatAsMissing(int rowIndex)
{
    if (hasLevels())
    {
        int v = raw<int>(rowIndex);
        const char *sv = getLabel(v);
        const char *sv2 = getImportValue(v);
        int iv = ivalue(rowIndex);
        double dv = dvalue(rowIndex);

        return shouldTreatAsMissing(sv, iv, dv, sv2);
    }
    else
    {
        string sv = svalue(rowIndex);
        const char *sv2 = NULL;
        int iv = ivalue(rowIndex);
        double dv = dvalue(rowIndex);

        return shouldTreatAsMissing(sv.c_str(), iv, dv, sv2);
    }
}

bool Column::shouldTreatAsMissing(const char *sv, const char *sv2)
{
    return shouldTreatAsMissing(sv, INT_MIN, NAN, sv2);
}

bool Column::shouldTreatAsMissing(const char *sv, int iv, double dv, const char *sv2)
{
    const ColumnStruct *s = struc();
    int count = s->missingValuesUsed;
    if (count == 0)
        return false;

    const MissingValue *mvs = _mm->resolve(s->missingValues);

    for (int i = 0; i < count; i++)
    {
        const MissingValue &mv = mvs[i];

        if (mv.type == 0 && sv != NULL)
        {
            const char *sc = _mm->resolve(mv.value.s);
            int scmp = strcmp(sv, sc);

            if (scmp == 0)
            {
                if (mv.optr == 0 || mv.optr == 2 || mv.optr == 3)
                    return true;
            }
            else if (mv.optr == 0 && sv2 != NULL)
            {
                // if `$source == 'a string'` is false, we also check the import value
                scmp = strcmp(sv2, sc);
                if (scmp == 0)
                    return true;
            }
            else if (scmp > 0)
            {
                if (mv.optr == 1 || mv.optr == 3 || mv.optr == 5)
                    return true;
            }
            else if (scmp < 0)
            {
                if (mv.optr == 1 || mv.optr == 2 || mv.optr == 4)
                    return true;
            }
        }
        else if (mv.type == 1 && ! isnan(dv))
        {
            double dc = mv.value.d;

            switch (mv.optr)
            {
            case 0:
                if (dv == dc)
                    return true;
                break;
            case 1:
                if (dv != dc)
                    return true;
                break;
            case 2:
                if (dv <= dc)
                    return true;
                break;
            case 3:
                if (dv >= dc)
                    return true;
                break;
            case 4:
                if (dv < dc)
                    return true;
                break;
            case 5:
                if (dv > dc)
                    return true;
                break;
            }
        }
        else if (mv.type == 2 && iv != INT_MIN)
        {
            int ic = mv.value.i;

            switch (mv.optr)
            {
            case 0:
                if (iv == ic)
                    return true;
                break;
            case 1:
                if (iv != ic)
                    return true;
                break;
            case 2:
                if (iv <= ic)
                    return true;
                break;
            case 3:
                if (iv >= ic)
                    return true;
                break;
            case 4:
                if (iv < ic)
                    return true;
                break;
            case 5:
                if (iv > ic)
                    return true;
                break;
            }
        }
    }

    return false;
}

int Column::ivalue(int index)
{
    if (dataType() == DataType::INTEGER)
    {
        return cellAt<int>(index);
    }
    else if (dataType() == DataType::DECIMAL)
    {
        double value = cellAt<double>(index);
        if (isnan(value) || value < INT_MIN || value > INT_MAX)
            return INT_MIN;
        else
            return (int)value;
    }
    else // if (dataType() == DataType::TEXT)
    {
        string v = svalue(index);
        if (v.empty())
        {
            return INT_MIN;
        }
        else
        {
            int value;
            char junk;
            double d;
            if (sscanf(v.c_str(), "%i%1c", &value, &junk) == 1)
                return value;
            else if (sscanf(v.c_str(), "%lf%1c", &d, &junk) == 1)
                return (int) d;
            else
                return INT_MIN;
        }
    }
}

string Column::svalue(int index)
{
    if (dataType() == DataType::INTEGER)
    {
        int value = cellAt<int>(index);
        if (value == INT_MIN)
        {
            return "";
        }
        else
        {
            stringstream ss;
            ss << value;
            return ss.str();
        }
    }
    else if (dataType() == DataType::DECIMAL)
    {
        double value = cellAt<double>(index);
        if (isnan(value) || value < INT64_MIN || value > INT64_MAX)
        {
            return "";
        }
        else
        {
            // we round and divide so it matches _transferLevels()
            // (adding 0.0 turns -0.0 into 0.0, so it isn't displayed as -0)
            double thous = round(value * 1000) + 0.0;

            stringstream ss;
            ss.setf(ios::fixed);
            ss << setprecision(dps());
            ss << thous / 1000;
            return ss.str();
        }
    }
    else if (dataType() == DataType::TEXT && measureType() == MeasureType::ID)
    {
        const char *value = cellAt<char*>(index);
        if (value == NULL)
            return "";
        else
            return _mm->resolve(value);
    }
    else // if (dataType() == DataType::TEXT)
    {
        int value = cellAt<int>(index);
        if (value == INT_MIN)
        {
            return "";
        }
        else
        {
            return getImportValue(value);
        }
    }
}

/**
 * Return the value of the cell at the given index as a double.
 *
 * @param index The index of the cell.
 * @return The value of the cell as a double.
 */
double Column::dvalue(int index, bool acceptEuroDecimal)
{
    if (dataType() == DataType::INTEGER)
    {
        int value = cellAt<int>(index);
        if (value == INT_MIN)
            return NAN;
        else
            return (double)value;
    }
    else if (dataType() == DataType::DECIMAL)
    {
        return cellAt<double>(index);
    }
    else // if (dataType() == DataType::TEXT)
    {
        std::string valueStr = svalue(index);

        if (valueStr.empty())
        {
            return NAN;
        }
        else
        {
            if (acceptEuroDecimal && isEuroDecimalPattern(valueStr))
            {
                std::replace(valueStr.begin(), valueStr.end(), ',', '.');
            }
            try {
                size_t pos = 0;
                double parsed = std::stod(valueStr, &pos);
                if (pos != valueStr.size())
                    return NAN;
                return parsed;
            } catch (const std::invalid_argument& e) {
                return NAN;
            } catch (const std::out_of_range& e) {
                return NAN;
            }
        }
    }
}


/**
 * Checks if the column's DataType is TEXT and it's values can all be interpretted as
 * decimal numbers written in European format.
 *
 * @return true if the column contains european-formatted decimals as text values.
 */
bool Column::isEuroDecimalTextColumn()
{
    if (dataType() != DataType::TEXT)
        return false;

    for (int index = 0; index < rowCount(); index++)
    {
        std::string valueStr = svalue(index);
        if (valueStr.empty())
            continue;
        else
        {
            if (isEuroDecimalPattern(valueStr) == false)
                return false;
        }
    }
    return true;
}

/**
 * Checks if the given input string matches the Euro decimal pattern.
 *
 * The Euro decimal pattern consists of one or more digits followed by an
 * optional comma and one or more digits. e.g.:
 * - 123
 * - 123,456
 * - 0,456
 *
 * @param input The input string to be checked.
 * @return True if the input string matches the Euro decimal pattern, false
 * otherwise.
 */
bool Column::isEuroDecimalPattern(const std::string &input) const
{
    std::regex euroFloatPattern(R"(^\d+(?:,\d+)?$)");
    return std::regex_match(input, euroFloatPattern);
}