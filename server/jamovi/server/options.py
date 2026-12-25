
from typing import Any
from typing import Callable
from typing import Container

from .jamovi_pb2 import AnalysisOption
from .jamovi_pb2 import AnalysisOptions
from .references import Columns
from .references import LevelReader
from .references import Reference
from .references import is_reference
from .sessionfiles import is_file_id


NONE = AnalysisOption.Other.Value('NONE')
TRUE = AnalysisOption.Other.Value('TRUE')
FALSE = AnalysisOption.Other.Value('FALSE')

# an addon's options are carried in its parent's options, named
# addons/<ns>/<name>/<option>. this naming is also built by the client
# (addonPrefix() in client/common/addons.ts) and jmvcore
# (Options$.addonPrefix()), and all three must agree. names starting with
# addons/ (or results/) are reserved, and an analysis can't define them
ADDONS_PREFIX = 'addons/'


def addon_prefix(ns, name):
    return f'{ ADDONS_PREFIX }{ ns }/{ name }/'


# the settings the client sends along with an analysis' options, which its
# addons need as well
SETTINGS = ('.ppi', 'theme', 'palette', 'decSymbol', '.lang')

# the addons not run, as they don't support the installed version of the
# analysis, sent to jmvcore with an analysis' options (see
# Analysis.write_addon_notices()), which it makes notices of. they're made
# fresh for each run, so they're never kept, though jmvcore sends them back
# with the options
ADDONS_SKIPPED = '.addonsSkipped'
ADDON_NOTICES = (ADDONS_SKIPPED,)


# applied to each column reference in an option's value (see
# Option.convert_references()): the reference it becomes, or None for one
# that goes. a reference is a column's id, or a name (see references.py)
ConvertReference = Callable[[Reference], Reference | None]


# applied to the value of each Level in an option (see
# Option.convert_levels()), whether or not one is set: its new value. it's
# given the value, the reference in the Variable it's a level of (None, if
# that's not set, or can't be told), and the Level's definition
ConvertLevel = Callable[[Any, Reference | None, dict], Any]

# the reference in the Variable a Level names, as '(dep)', or None
VariableOf = Callable[[str], Reference | None]


def write_value_to_pb(value, pb):
    if value is True:
        pb.o = TRUE
    elif value is False:
        pb.o = FALSE
    elif type(value) == str:
        pb.s = value
    elif type(value) == int:
        pb.i = value
    elif type(value) == float:
        pb.d = value
    elif type(value) == list:
        pb.ClearField('c')
        pb.c.hasNames = False
        for v in value:
            child_pb = pb.c.options.add()
            write_value_to_pb(v, child_pb)
    elif type(value) == dict:
        pb.ClearField('c')
        pb.c.hasNames = True
        for k, v in value.items():
            pb.c.names.append(k)
            child_pb = pb.c.options.add()
            write_value_to_pb(v, child_pb)
    else:
        pb.o = NONE


def read_value_from_pb(pb: AnalysisOption):
    if pb.HasField('s'):
        return pb.s
    elif pb.HasField('c'):
        values = map(read_value_from_pb, pb.c.options)
        if pb.c.hasNames:
            return dict(zip(pb.c.names, values))
        else:
            return list(values)
    elif pb.HasField('o'):
        if pb.o == TRUE:
            return True
        elif pb.o == FALSE:
            return False
        else:
            return None
    elif pb.HasField('i'):
        return pb.i
    elif pb.HasField('d'):
        return pb.d
    else:
        return None


def read_values_from_pb(pb: AnalysisOptions) -> dict[str, Any]:
    values = {}
    for i, opt_pb in enumerate(pb.options):
        name = pb.names[i]
        value = read_value_from_pb(opt_pb)
        values[name] = value
    return values


class Option:
    def __init__(self, defn):
        self.defn = defn
        self.type = defn['type']
        self.name = defn.get('name')
        self.passive = defn.get('passive', False)
        self.default = self.gen_default()
        self.pb = None

    def attach(self, pb):
        self.pb = pb

    def set_value(self, value):
        write_value_to_pb(value, self.pb)

    def get_value(self):
        return read_value_from_pb(self.pb)

    def convert_references(self, value: Any, convert: ConvertReference) -> Any:
        """A new value: value, a value of this option's type, with convert()
        applied to each column reference in it. convert() gives the new
        reference, or None to take it out, and what else goes with it then
        depends on the type (see each). Anything in value that isn't a
        reference is kept, and value is left as it is."""
        return value

    def convert_levels(self, value: Any, convert: ConvertLevel, variable_of: VariableOf,
                       beside: Reference | None = None) -> Any:
        """A new value: value, a value of this option's type, with convert()
        applied to each Level's value in it. A Level names its variable's
        option, whose reference is variable_of(its name), or else its
        variable is beside, the one in the same Group. value is left as it
        is"""
        return value

    def get_references(self) -> set[Reference]:
        references = set()

        def use(reference):
            references.add(reference)
            return reference

        self.convert_references(self.get_value(), use)
        return references

    def convert_value(self, convert: ConvertReference):
        # converts the references in the value (see convert_references())
        value = self.get_value()
        converted = self.convert_references(value, convert)
        if converted != value:
            self.set_value(converted)

    def prune_using(self, allowed: Callable[[Reference], bool]):
        # removes each reference that isn't allowed
        self.convert_value(lambda reference: reference if allowed(reference) else None)

    def gen_default(self):
        if 'default' in self.defn:
            def4ult = self.defn['default']
            if self.type == 'Output':
                return { 'value': def4ult, 'vars': [ ], 'synced': [ ] }
            else:
                return def4ult
        elif self.type == 'Bool' or self.type == 'Action':
            return False
        elif self.type == 'Variables':
            return [ ]
        elif self.type == 'Integer':
            return 0
        elif self.type == 'Number':
            return 0.0
        elif self.type == 'List':
            first_option = self.defn['options'][0]
            if isinstance(first_option, dict):
                return first_option['name']
            else:
                return first_option
        elif self.type == 'NMXList':
            return [ ]
        elif self.type == 'Output':
            return { 'value': False, 'vars': [ ], 'synced': [ ] }
        elif self.type == 'File':
            return [ ]
        elif self.type == 'Color':
            return '#000000'
        else:
            return None


def _convert_reference(value: Any, convert: ConvertReference) -> Any:
    # anything else where a reference goes (from a malformed file, say) is
    # left as it is
    if is_reference(value):
        return convert(value)
    return value


def _convert_term(term: Any, convert: ConvertReference) -> Any:
    # a term, or None if any of its columns goes: without it, it's a
    # different term
    if not isinstance(term, list):
        return term
    converted = [ ]
    for value in term:
        new_value = _convert_reference(value, convert)
        if new_value is None and value is not None:
            return None
        converted.append(new_value)
    return converted


def _convert_pair(pair: Any, convert: ConvertReference) -> Any:
    # a pair, or None if either of its columns goes
    if not isinstance(pair, dict):
        return pair
    converted = dict(pair)
    for key in ('i1', 'i2'):
        if key not in pair:
            continue
        value = pair[key]
        new_value = _convert_reference(value, convert)
        if new_value is None and value is not None:
            return None
        converted[key] = new_value
    return converted


def _convert_items(items: Any, convert_item: Callable[[Any], Any]) -> Any:
    # a list, each item converted, less those that go (an item that was
    # None already is kept)
    if not isinstance(items, list):
        return items
    converted = [ ]
    for item in items:
        if item is not None:
            item = convert_item(item)
            if item is None:
                continue
        converted.append(item)
    return converted


class OptionVariable(Option):
    # a column. if it goes, the value is None
    def convert_references(self, value, convert):
        return _convert_reference(value, convert)


class OptionVariables(Option):
    # a list of columns. one that goes is taken out
    def convert_references(self, value, convert):
        return _convert_items(value, lambda item: _convert_reference(item, convert))


class OptionTerm(Option):
    # a list of columns, as one term (an interaction, for more than one).
    # if one goes, the term goes, and the value is None
    def convert_references(self, value, convert):
        return _convert_term(value, convert)


class OptionTerms(Option):
    # a list of terms. a term losing a column is taken out
    def convert_references(self, value, convert):
        return _convert_items(value, lambda term: _convert_term(term, convert))


class OptionPair(Option):
    # { i1, i2 }, two columns. if either goes, the pair goes, and the value
    # is None
    def convert_references(self, value, convert):
        return _convert_pair(value, convert)


class OptionPairs(Option):
    # a list of pairs. a pair losing a column is taken out
    def convert_references(self, value, convert):
        return _convert_items(value, lambda pair: _convert_pair(pair, convert))


class OptionLevel(Option):
    # a level of a variable (see LevelReference), or a label that matched none,
    # or None for the default level (see Analysis.to_engine()). it has the id
    # of its column, but doesn't count as a reference to it: its Variable does
    def convert_levels(self, value, convert, variable_of, beside=None):
        binding = self.defn.get('variable')
        variable = beside if binding is None else variable_of(binding)
        return convert(value, variable, self.defn)


class OptionFile(Option):
    # a list of { id, filename } (always a list, even when not multiple --
    # only jmvcore's OptionFile collapses a single file to a singleton). id
    # names the file in the session temp dir (see sessionfiles.py), and is
    # NONE if the file isn't there -- restored from an .omv that didn't carry
    # it, say -- in which case the filename is kept so the user can see what
    # needs re-selecting

    @staticmethod
    def _entries(pb: AnalysisOption):
        # yields the 'id' sub-option of each file
        if not pb.HasField('c'):
            return
        for file_pb in pb.c.options:
            if not file_pb.HasField('c') or not file_pb.c.hasNames:
                continue
            for i, name in enumerate(file_pb.c.names):
                if name == 'id':
                    yield file_pb.c.options[i]

    @staticmethod
    def ids(pb: AnalysisOption):
        # the (well-formed) ids in pb. an id is client-supplied, so anything
        # that isn't one is ignored rather than ever reaching the filesystem
        for id_pb in OptionFile._entries(pb):
            if id_pb.HasField('s') and is_file_id(id_pb.s):
                yield id_pb.s

    @staticmethod
    def keep_ids(pb: AnalysisOption, ids: Container[str]):
        # sets to NONE every id not in ids (or not well-formed)
        for id_pb in OptionFile._entries(pb):
            if not id_pb.HasField('s') or not is_file_id(id_pb.s) or id_pb.s not in ids:
                id_pb.o = NONE


class OptionOutput(Option):
    # { value, vars, synced }. vars was the names of its output columns, but
    # the data set's output columns are the record of those (see
    # Analysis.get_producing()), so vars is held as [ ], whatever comes in.
    # it's written only into a saved file, for older versions (see
    # Options.write_output_vars())

    @staticmethod
    def held(pb: AnalysisOption) -> AnalysisOption:
        """pb as it's held: pb itself, or a copy of it with vars [ ]"""
        value = read_value_from_pb(pb)
        if not isinstance(value, dict) or value.get('vars') == [ ]:
            return pb
        held = AnalysisOption()
        write_value_to_pb({ **value, 'vars': [ ] }, held)
        return held


class OptionArray(Option):
    # a list of values of its template's type. each keeps its place, so a
    # Variable losing its column is None
    def convert_references(self, value, convert):
        if not isinstance(value, list):
            return value
        item = create_option(self.defn['template'])
        return [ item.convert_references(item_value, convert) for item_value in value ]

    def convert_levels(self, value, convert, variable_of, beside=None):
        if not isinstance(value, list):
            return value
        item = create_option(self.defn['template'])
        return [ item.convert_levels(item_value, convert, variable_of) for item_value in value ]


class OptionGroup(Option):
    # a value for each of its elements, of the element's type, by name. a
    # Variable losing its column is None
    def convert_references(self, value, convert):
        if not isinstance(value, dict):
            return value
        converted = dict(value)
        for elem_defn in self.defn['elements']:
            name = elem_defn.get('name')
            if name in value:
                element = create_option(elem_defn)
                converted[name] = element.convert_references(value[name], convert)
        return converted

    def convert_levels(self, value, convert, variable_of, beside=None):
        if not isinstance(value, dict):
            return value
        # a Level which doesn't name its variable goes with the one here, if
        # there is only one
        variables = [ elem_defn.get('name') for elem_defn in self.defn['elements'] if elem_defn['type'] == 'Variable' ]
        beside = value.get(variables[0]) if len(variables) == 1 else None
        converted = dict(value)
        for elem_defn in self.defn['elements']:
            name = elem_defn.get('name')
            if name in value:
                element = create_option(elem_defn)
                converted[name] = element.convert_levels(value[name], convert, variable_of, beside)
        return converted


OptionTypes = {
    'Variable': OptionVariable,
    'Variables': OptionVariables,
    'Term': OptionTerm,
    'Terms': OptionTerms,
    'Pair': OptionPair,
    'Pairs': OptionPairs,
    'Level': OptionLevel,
    'Array': OptionArray,
    'Group': OptionGroup,
    'File': OptionFile,
    'Output': OptionOutput,
}


def create_option(defn):
    Type = OptionTypes.get(defn['type'], Option)
    option = Type(defn)
    return option


def _has_levels(defn) -> bool:
    # whether an option of this definition is a Level, or has one in it
    if defn['type'] == 'Array':
        return _has_levels(defn['template'])
    if defn['type'] == 'Group':
        return any(map(_has_levels, defn['elements']))
    return defn['type'] == 'Level'


def _copy(pb: AnalysisOptions) -> AnalysisOptions:
    copy = AnalysisOptions()
    copy.CopyFrom(pb)
    return copy


class Options:

    @staticmethod
    def create(options_defn):

        options = Options()
        options._pb.hasNames = True

        # whether the analysis is given the levels treated as missing. it's
        # its own first option which says (as the compiler has it), and its
        # addons are given the same data
        data_defn = next(iter(options_defn), None)
        options.requires_missings = (data_defn is not None
            and data_defn.get('type') == 'Data'
            and data_defn.get('requiresMissings') is True)

        for opt_defn in options_defn:

            if 'name' not in opt_defn or 'type' not in opt_defn:
                continue

            name = opt_defn['name']
            typ  = opt_defn['type']

            if typ == 'Data':
                continue

            option = create_option(opt_defn)

            options._options[name] = option
            options._pb.names.append(name)
            opt_pb = options._pb.options.add()

            option.attach(opt_pb)
            option.set_value(option.default)

        return options

    def __init__(self):
        self._options = { }
        self._pb = AnalysisOptions()
        self.requires_missings = False

    def reset(self):
        for i in range(len(self._pb.names)):
            name = self._pb.names[i]
            opt_pb = self._pb.options[i]
            default = None
            if name in self._options:
                default = self._options[name].default
            write_value_to_pb(default, opt_pb)

    def get(self, name):
        return self.get_value(name)

    def get_value(self, name, otherwise=None):
        for i, opt_name in enumerate(self._pb.names):
            if opt_name == name:
                pb = self._pb.options[i]
                break
        else:
            return otherwise

        return read_value_from_pb(pb)

    def set_value(self, name, value):

        for i, opt_name in enumerate(self._pb.names):
            if opt_name == name:
                option_pb = self._pb.options[i]
                break
        else:
            option_pb = self._pb.options.add()
            self._pb.names.append(name)

        write_value_to_pb(value, option_pb)

    def set(self, pb):
        changes = False
        old_names = list(self._pb.names)
        new_names = list(pb.names)

        for i, name in enumerate(new_names):
            if name in ADDON_NOTICES:
                continue

            new_pb = pb.options[i]
            option = self._options.get(name)
            if isinstance(option, OptionOutput):
                new_pb = option.held(new_pb)

            changed = False

            if name in old_names:
                old_index = old_names.index(name)
                old_pb = self._pb.options[old_index]
                if old_pb != new_pb:
                    old_pb.CopyFrom(new_pb)
                    changed = True
            else:
                self._pb.names.append(name)
                option_pb = self._pb.options.add()
                option_pb.CopyFrom(new_pb)
                changed = True

            if changed:
                if name.startswith('results/'):
                    # 'results/' options don't change the analysis, except these ones
                    if (name.endswith('/widthScale')
                            or name.endswith('/heightScale')):
                        changes = True
                elif name not in self._options or not self._options[name].passive:
                    changes = True

        to_delete = set(old_names) - set(new_names)
        to_delete = filter(lambda name: name.startswith('results/'), to_delete)
        to_delete = list(to_delete)
        for i, old_name in reversed(list(enumerate(old_names))):
            if old_name in to_delete:
                del self._pb.options[i]
                del self._pb.names[i]

        return changes

    def write_output_vars(self, vars_of: Callable[[str], list[str]], pb: AnalysisOptions):
        """Writes into pb, a copy of the options for a file, the vars of each
        Output: vars_of(its name). vars isn't held (see OptionOutput), but
        older versions read it"""
        for i, name in enumerate(pb.names):
            if not isinstance(self._options.get(name), OptionOutput):
                continue
            value = read_value_from_pb(pb.options[i])
            if isinstance(value, dict):
                write_value_to_pb({ **value, 'vars': vars_of(name) }, pb.options[i])

    def get_references(self, include_addons=True) -> set[Reference]:
        """The column references in the options: ids, and names that don't
        resolve (see references.py). An option without a definition (an
        addon's, from a file, with the addon not installed) has none"""
        references = set()
        for i, name in enumerate(self._pb.names):
            if not include_addons and name.startswith(ADDONS_PREFIX):
                continue
            try:
                option = self._options[name]
            except KeyError:
                continue
            pb = self._pb.options[i]
            option.attach(pb)
            references.update(option.get_references())
        return references

    def convert_pb(self, convert: ConvertReference, pb: AnalysisOptions | None = None):
        """Converts the references in pb, in place: these options, or a copy
        of them, about to be sent or written out. An option without a
        definition is left as it is"""
        if pb is None:
            pb = self._pb
        for i, name in enumerate(pb.names):
            option = self._options.get(name)
            if option is None:
                continue
            option = create_option(option.defn)
            option.attach(pb.options[i])
            option.convert_value(convert)

    def convert_levels(self, convert: ConvertLevel, pb: AnalysisOptions | None = None, prefix: str = '',
                       only: Container[str] | None = None):
        """Converts the value of each Level in pb, in place: these options,
        or a copy of them, with the references as they're held. prefix is
        for a copy of an addon's, named as the addon knows them (see
        addon_pb()), and only for some of the options, by name"""
        if pb is None:
            pb = self._pb
        pbs = dict(zip(pb.names, pb.options))
        for name, option_pb in pbs.items():
            option = self._options.get(prefix + name)
            if option is None or not _has_levels(option.defn) or (only is not None and name not in only):
                continue

            # an addon's Level names one of the addon's own options
            addon = name[:name.rindex('/') + 1] if name.startswith(ADDONS_PREFIX) else ''

            def variable_of(binding):
                variable_name = addon + binding.strip('() ')
                variable = self._options.get(prefix + variable_name)
                if variable is None or variable.type != 'Variable' or variable_name not in pbs:
                    return None
                return read_value_from_pb(pbs[variable_name])

            value = read_value_from_pb(option_pb)
            converted = create_option(option.defn).convert_levels(value, convert, variable_of)
            if converted != value:
                write_value_to_pb(converted, option_pb)

    def from_engine(self, echo: AnalysisOptions, sent: AnalysisOptions, held: AnalysisOptions, columns: Columns):
        """Converts echo, the options the engine gave back, in place, from
        names to references, and labels to levels. sent is the options as the
        engine was sent them, and held as they were held then. An option given
        back as it was sent is as it was held, so a column or a level renamed
        since is still the same one. In any other (set by the analysis
        itself), each name is the column with it, if there is one, and each
        label is the level it was sent for, or the one with it"""
        sent_pbs = dict(zip(sent.names, sent.options))
        held_pbs = dict(zip(held.names, held.options))
        changed = set()
        for i, name in enumerate(echo.names):
            option = self._options.get(name)
            if option is None:
                continue
            pb = echo.options[i]
            if name in held_pbs and sent_pbs.get(name) == pb:
                pb.CopyFrom(held_pbs[name])
                continue
            changed.add(name)
            option = create_option(option.defn)
            option.attach(pb)
            option.convert_value(lambda ref: columns.reference(ref) if isinstance(ref, str) else ref)

        if not any(_has_levels(self._options[name].defn) for name in changed):
            return

        # the levels held and the labels sent, in the same order
        levels = [ ]
        labels = [ ]
        self.convert_levels(lambda level, variable, defn: levels.append((level, variable)), _copy(held), only=changed)
        self.convert_levels(lambda label, variable, defn: labels.append(label), _copy(sent), only=changed)
        reader = LevelReader(columns)
        for (level, variable), label in zip(levels, labels):
            reader.gave(level, variable, label)
        self.convert_levels(lambda label, variable, defn: reader.read(label, variable), echo, only=changed)

    def own_pb(self):
        # the options, less those of addons
        pb = AnalysisOptions()
        pb.hasNames = True
        for i, name in enumerate(self._pb.names):
            if name.startswith(ADDONS_PREFIX) or name in ADDON_NOTICES:
                continue
            pb.names.append(name)
            pb.options.add().CopyFrom(self._pb.options[i])
        return pb

    def addon_ids(self):
        # the (ns, name) of each addon with options here, whether or not it's
        # installed. an addon with options from a file it's missing in keeps
        # them (they're never removed), so they're there if it's installed
        ids = set()
        for name in self._pb.names:
            if not name.startswith(ADDONS_PREFIX):
                continue
            parts = name[len(ADDONS_PREFIX):].split('/')
            if len(parts) >= 3:
                ids.add((parts[0], parts[1]))
        return sorted(ids)

    def remove_addon(self, ns, name):
        # removes an addon's options (all those named addons/<ns>/<name>/...)
        prefix = addon_prefix(ns, name)
        for i, opt_name in reversed(list(enumerate(self._pb.names))):
            if opt_name.startswith(prefix):
                del self._pb.options[i]
                del self._pb.names[i]
                self._options.pop(opt_name, None)

    def addon_pb(self, ns, name, allowed: Callable[[Reference], bool] | None = None,
                 convert: ConvertReference | None = None,
                 convert_level: ConvertLevel | None = None):
        # the options of an addon, named as the addon knows them. an addon
        # may only use the variables its parent uses, so any others are
        # removed (from what is returned, not from the options themselves,
        # so they reappear if the parent takes them up again). allowed says
        # which (by default, the references its parent holds), and
        # convert_level and convert then convert the levels, and the rest of
        # the references, as for the engine
        prefix = addon_prefix(ns, name)
        if allowed is None:
            parents = self.get_references(include_addons=False)
            allowed = parents.__contains__
        pb = AnalysisOptions()
        pb.hasNames = True
        options = [ ]
        for i, opt_name in enumerate(self._pb.names):
            if opt_name in SETTINGS:
                pb.names.append(opt_name)
                pb.options.add().CopyFrom(self._pb.options[i])
                continue
            if not opt_name.startswith(prefix):
                continue
            pb.names.append(opt_name[len(prefix):])
            opt_pb = pb.options.add()
            opt_pb.CopyFrom(self._pb.options[i])
            if opt_name in self._options:
                option = create_option(self._options[opt_name].defn)
                option.attach(opt_pb)
                option.prune_using(allowed)
                options.append(option)
        if convert_level is not None:
            # (while the variables are as they're held)
            self.convert_levels(convert_level, pb, prefix)
        if convert is not None:
            for option in options:
                option.convert_value(convert)
        return pb

    def file_ids(self, pb: AnalysisOptions | None = None):
        # see OptionFile
        if pb is None:
            pb = self._pb
        for i, name in enumerate(pb.names):
            option = self._options.get(name, None)
            if option is not None and option.type == 'File':
                yield from OptionFile.ids(pb.options[i])

    def keep_file_ids(self, ids: Container[str], pb: AnalysisOptions | None = None):
        # see OptionFile. pb defaults to our own, but can be a copy about to
        # be written out, so the live options are left alone
        if pb is None:
            pb = self._pb
        for i, name in enumerate(pb.names):
            option = self._options.get(name, None)
            if option is not None and option.type == 'File':
                OptionFile.keep_ids(pb.options[i], ids)

    def clear_actions(self):
        for i, name in enumerate(self._pb.names):
            option = self._options.get(name, None)
            if option is not None and option.type == 'Action':
                opt_pb = self._pb.options[i]
                write_value_to_pb(False, opt_pb)

    def read(self, bin):
        self._pb.ParseFromString(bin)

    def as_pb(self):
        return self._pb

    def as_bytes(self):
        return self._pb.SerializeToString()

    def compress(self):
        # remove deleted results options (set to null)
        # used before saving
        i = 0
        while i < len(self._pb.names):
            name = self._pb.names[i]
            pb = self._pb.options[i]
            if name.startswith('results/') and pb.o is AnalysisOption.Other.Value('NONE'):
                del self._pb.names[i]
                del self._pb.options[i]
            else:
                i += 1
