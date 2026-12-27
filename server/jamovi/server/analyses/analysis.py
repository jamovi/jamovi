
from enum import Enum
from collections import namedtuple
from asyncio import Future
from itertools import islice
from copy import deepcopy
from base64 import urlsafe_b64encode

import os
import os.path

from jamovi.core import ColumnType
from jamovi.core import MeasureType
from jamovi.server import jamovi_pb2 as jcoms
from jamovi.server.options import ADDONS_SKIPPED
from jamovi.server.options import ConvertLevel
from jamovi.server.references import Columns
from jamovi.server.references import Reference
from jamovi.server.references import is_level
from jamovi.server.references import is_reference

Output = namedtuple('Output', 'name title description measure_type values levels')
OptionOutputs = namedtuple('OptionOutputs', 'option_name outputs')
AnalysisOutputs = namedtuple('Outputs', 'analysis_id outputs')


class Analysis:

    class Status(Enum):
        NONE = 0
        INITED = 1
        RUNNING = 2
        COMPLETE = 3
        ERROR = 4
        DELETED = 5

    class Op:

        SAVE = 1

        def __init__(self, op, parent):
            self.op = op
            self.parent = parent
            self.waiting = True
            self.future = Future()
            self.path = None
            self.part = None
            self.enabled = False

        def set_result(self, result):
            self.parent._ops.remove(self)
            self.future.set_result(result)

        def set_exception(self, exception):
            self.parent._ops.remove(self)
            self.future.set_exception(exception)

    def __init__(self,
                 project,
                 id,
                 name,
                 ns,
                 options,
                 parent,
                 enabled,
                 *,
                 addons=None,
                 addon_ids=None,
                 skipped_addons=None,
                 load_error=False,
                 arbitrary_code=False):

        self.project = project
        self.id = id
        self.name = name
        self.ns = ns
        self.options = options
        self.parent = parent
        self.results = None
        self.revision = 0
        self.changes = set()
        self._status = Analysis.Status.NONE
        self.clear_state = False
        # the analysis came from a file, which can't supply the state (see
        # drop_state()); the next run must start from scratch, and an export
        # must wait on it
        self.state_dropped = False
        # the ids of the files (see OptionFile) an option without a definition
        # may refer to, should it be defined later, see Analyses.recreate().
        # those which came with the analysis, if it's from a file
        self.files_available = frozenset()
        # futures waiting on the analysis to finish running (see save())
        self._run_waiters = [ ]
        self.enabled = enabled
        self.arbitrary_code = arbitrary_code
        self.complete = False
        if addons is None:
            addons = [ ]
        self.addons = addons
        # the (ns, name) of each addon the analysis was constructed with,
        # including those which couldn't be read (and so aren't in addons).
        # it's against these that changes to the addons are detected
        if addon_ids is None:
            addon_ids = [ ]
        self.addon_ids = addon_ids
        # the addons which aren't run, as they don't support the installed
        # version of the analysis, see Analyses._describe_skipped_addons().
        # the analysis has a notice about each, see write_addon_notices()
        if skipped_addons is None:
            skipped_addons = [ ]
        self.skipped_addons = skipped_addons
        self.load_error = load_error
        self.dependents = [ ]
        self.depends_on = 0

        self._ops = [ ]
        self._outputs_synced = { }

    # whether the analysis' references bind by name, when they don't resolve
    # (see references.py). the weights analysis' don't
    binds_by_name = True

    @property
    def has_results(self):
        return self.results is not None

    @property
    def instance(self):
        return self.project.instance

    @property
    def dataset(self):
        """The data set this analysis operates on."""
        return self.project.get_dataset()

    def reset_options(self, revision):
        self.revision = revision
        self.options.reset()
        self.results.options.CopyFrom(self.options.as_pb())
        self.results.revision = revision

    def set_options(self, options, changes, revision, enabled=None, remove_addons=()):
        self.revision = revision
        if self.load_error:
            enabled = False
        wasnt_but_now_is_enabled = (self.enabled is False) and enabled
        if enabled:
            self.enabled = True

        non_passive_changes = self.options.set(options)

        # an addon which isn't installed (see missing_addons()), discarded by
        # the user: its options go, and the analysis runs again without its
        # results. until then, its options are kept, so it comes back if its
        # module is installed
        for addon in remove_addons:
            if (addon.ns, addon.name) in self.missing_addons():
                self.options.remove_addon(addon.ns, addon.name)
                non_passive_changes = True

        for output_name, keys_synced in self._outputs_synced.items():
            synced = list(filter(lambda k: keys_synced[k], keys_synced))
            value = self.options.get_value(output_name, None)
            if value is None:
                value = { }
            value['synced'] = synced
            self.options.set_value(output_name, value)

        if not non_passive_changes and len(changes) == 0 and not wasnt_but_now_is_enabled:
            self.results.options.CopyFrom(self.options.as_pb())
            return
        self.complete = False
        if len(changes) > 0:
            self.changes |= set(changes)
        self._status = Analysis.Status.NONE
        self.parent._notify_options_changed(self)

    @property
    def status(self):
        return self._status

    def set_status(self, status):
        self._status = status

    def set_error(self, message):
        results = jcoms.AnalysisResponse()
        results.analysisId = self.id
        results.name = self.name
        results.ns = self.ns
        results.status = jcoms.AnalysisStatus.Value('ANALYSIS_ERROR')
        results.revision = self.revision
        results.results.name = self.name
        results.results.title = self.name
        results.results.status = jcoms.AnalysisStatus.Value('ANALYSIS_ERROR')
        results.results.error.message = message
        self.set_results(results)

    def set_results(self, results, complete=True, *, status=Status.COMPLETE, silent=False, sent=None):
        # sent: for results from the engine, the options as it was sent them,
        # and as they were held then (see from_engine())

        self._status = status

        if sent is not None:
            self.from_engine(results.options, *sent)

        if results.results.error.message != '':
            use_previous_results = False
            if len(results.results.group.elements) == 0:
                use_previous_results = True
            elif len(results.results.group.elements) == 1:
                # i'm not sure why we have to do this
                first_elem = results.results.group.elements[0]
                if (first_elem.WhichOneof('type') == 'preformatted'
                        and first_elem.preformatted == ''):
                    use_previous_results = True

            if use_previous_results:
                if self.results is None:
                    # the client requires there to be at least one
                    # results element
                    elem = results.results.group.elements.add()
                    elem.preformatted = ''
                    new_results = results
                else:
                    new_results = self.results

                new_results.revision = self.revision
                new_results.results.error.message = results.results.error.message
                self._change_status_to_complete(new_results.results)
                results = new_results
                complete = True

        self.results = results
        self.complete = complete

        if complete and status in (Analysis.Status.COMPLETE, Analysis.Status.ERROR):
            waiters = self._run_waiters
            self._run_waiters = [ ]
            for waiter in waiters:
                if not waiter.done():
                    waiter.set_result(None)

        if len(results.options.names) > 0:  # if not empty
            # use options from results
            self.options.set(results.options)
        # results from the engine lack the addons' options, so these are
        # always copied back in
        results.options.CopyFrom(self.options.as_pb())
        self.write_addons_pb(results)

        results.enabled = self.enabled
        results.arbitraryCode = self.arbitrary_code
        results.dependsOn = self.depends_on
        results.index = self.parent.index_of(self) + 1

        if self._status in (Analysis.Status.COMPLETE, Analysis.Status.ERROR) and complete:
            # set 'action options' back to false
            self.options.clear_actions()
            # copy those options back into the results, so they get sent to the client
            results.options.CopyFrom(self.options.as_pb())

        if complete and not silent:

            analysis_outputs = [ ]

            for element in results.results.group.elements:
                if element.HasField('outputs'):

                    option_outputs = [ ]
                    option_name = element.name

                    if option_name in self._outputs_synced:
                        keys_synced = self._outputs_synced[option_name]
                        keys = map(lambda x: x.name, element.outputs.outputs)
                        keys_synced = { k: keys_synced.get(k, False) for k in keys }
                    else:
                        keys_synced = { }

                    self._outputs_synced[option_name] = keys_synced

                    for output in element.outputs.outputs:

                        n_rows = max(len(output.d), len(output.i))

                        if element.outputs.rowNums:
                            row_nums = element.outputs.rowNums
                            n_rows = row_nums[n_rows - 1] + 1
                            row_nums = islice(row_nums, 0, n_rows)
                        else:
                            row_nums = range(n_rows)

                        values = None
                        levels = None
                        measure_type = MeasureType(output.measureType)

                        if output.incData:

                            if not output.stale:
                                keys_synced[output.name] = True

                            if len(output.d) > 0:
                                values = [float('nan')] * n_rows
                                for source_row_no, dest_row_no in enumerate(row_nums):
                                    values[dest_row_no] = output.d[source_row_no]
                                measure_type = MeasureType.CONTINUOUS
                                # clear these, no need to send to client or store
                                output.ClearField('d')
                                output.incData = False
                            elif len(output.i) > 0:
                                levels = output.levels
                                values = [-2147483648] * n_rows
                                for source_row_no, dest_row_no in enumerate(row_nums):
                                    values[dest_row_no] = output.i[source_row_no]
                                # clear these, no need to send to client or store
                                output.ClearField('i')
                                output.incData = False
                            else:
                                values = [ ]
                        else:
                            if output.stale:
                                keys_synced[output.name] = False

                        option_outputs.append(Output(
                            output.name,
                            output.title,
                            output.description,
                            measure_type,
                            values,
                            levels))

                    # clear these, no need to send to client or store
                    element.outputs.ClearField('rowNums')

                    analysis_outputs.append(OptionOutputs(option_name, option_outputs))

            if analysis_outputs:
                outputs = AnalysisOutputs(self.id, analysis_outputs)
                self.parent._notify_output_received(self, outputs)

        self.changes.clear()
        self.clear_state = False
        if not silent:
            self.parent._notify_results_changed(self)

    def write_addons_pb(self, response):
        del response.addons[:]
        for addon in self.addons:
            addon_pb = response.addons.add()
            addon_pb.ns = addon.ns
            addon_pb.name = addon.name

    def missing_addons(self):
        # the addons with options in the analysis (from a file made where
        # they're installed), which aren't installed here. an addon which is
        # installed, but skipped or unreadable, isn't missing
        present = set(self.addon_ids)
        present.update((s['ns'], s['name']) for s in self.skipped_addons)
        return [ addon_id for addon_id in self.options.addon_ids() if addon_id not in present ]

    def write_addon_notices(self, options_pb):
        # the skipped addons go to jmvcore with the options, as a setting
        # (like .lang), named .addonsSkipped, which it makes notices of
        if len(self.skipped_addons) > 0:
            option_pb = options_pb.options.add()
            options_pb.names.append(ADDONS_SKIPPED)
            option_pb.c.hasNames = False
            for skipped in self.skipped_addons:
                addon_pb = option_pb.c.options.add().c
                addon_pb.hasNames = True
                for key in ('ns', 'name', 'title', 'module'):
                    addon_pb.names.append(key)
                    addon_pb.options.add().s = skipped[key]
                addon_pb.names.append('version')
                addon_pb.options.add().i = skipped['version']
                addon_pb.names.append('versions')
                versions_pb = addon_pb.options.add().c
                versions_pb.hasNames = False
                for version in skipped['versions']:
                    versions_pb.options.add().i = version

    def get_using(self, include_addons=True, columns: Columns | None = None) -> set[int]:
        """The ids of the columns the analysis uses: those its references
        resolve to, by id, or bound by name"""
        if columns is None:
            columns = Columns.of(self.dataset)
        using = set()
        for reference in self.options.get_references(include_addons):
            column_id = columns.resolve(reference, bind=self.binds_by_name)
            if column_id is not None:
                using.add(column_id)
        return using

    def affected_by(self, changed: set[int], names: set[str], columns: Columns) -> set[Reference]:
        """What of a change to the data set affects the analysis: the ids of
        the columns changed that its references hold or resolve to, and the
        names taken or given up (by columns made, deleted or renamed) that
        they bind by. columns is the data set after the change. The addons'
        references are left out, as an addon is only sent the columns its
        parent uses (see Options.addon_pb())"""
        bind = self.binds_by_name
        affected = set()
        for reference in self.options.get_references(include_addons=False):
            if isinstance(reference, int) and reference in changed:
                affected.add(reference)
            column_id = columns.resolve(reference, bind=bind)
            if column_id is not None and column_id in changed:
                affected.add(column_id)
            if bind:
                name = columns.goes_by(reference)
                if name is not None and name in names:
                    affected.add(name)
        return affected

    def _level_to_engine(self, columns: Columns, *, as_held: bool = False) -> ConvertLevel:
        # each Level as the engine is sent it, its label (see
        # Options.convert_levels()): the current one, or as_held, the one from
        # when the option was set. with none set, it's sent the default level,
        # worked out afresh from the data each time, and never held: the level
        # at the position the option declares, or the first. (for one that
        # allows none, that's its default)
        def convert(level, variable, defn):
            if as_held and is_level(level):
                return level['label']
            if level is not None or defn.get('allowNone'):
                return columns.level_label(level)
            if not is_reference(variable):
                return None
            column_id = columns.resolve(variable, bind=self.binds_by_name)
            if column_id is None:
                return None
            index = defn.get('defaultLevelIndex') or 0
            return columns.default_level(column_id, index, self.options.requires_missings)
        return convert

    def to_engine(self, columns: Columns) -> tuple[jcoms.AnalysisOptions, jcoms.AnalysisOptions]:
        """The analysis' own options as the engine is sent them, with names
        and labels, and the default level where none is set, and as they're
        held (see from_engine())"""
        held = self.options.own_pb()
        sent = jcoms.AnalysisOptions()
        sent.CopyFrom(held)
        self.options.convert_levels(self._level_to_engine(columns), sent)
        self.options.convert_pb(columns.name, sent)
        return sent, held

    def addon_to_engine(self, addon, columns: Columns) -> jcoms.AnalysisOptions:
        """An addon's options as the engine is sent them (see to_engine()).
        It's only sent the columns the analysis uses: a reference is pruned
        unless the analysis holds it, or uses the column it resolves to"""
        references = self.options.get_references(include_addons=False)
        using = self.get_using(include_addons=False, columns=columns)

        def allowed(reference):
            return reference in references or columns.resolve(reference) in using

        return self.options.addon_pb(addon.ns, addon.name, allowed, columns.name, self._level_to_engine(columns))

    def changes_to_engine(self, columns: Columns) -> list[str]:
        """The changes (see affected_by()) as the engine is told them, as
        names"""
        names = { columns.name(reference) for reference in self.changes }
        names.discard(None)
        return sorted(names)

    def from_engine(self, options, sent, held):
        """Converts options, those the engine gave back, in place, to
        references, and levels. An option given back as it was sent is as it
        was held then (see Options.from_engine())"""
        self.options.from_engine(options, sent, held, Columns.of(self.dataset))

    def _name_for_file(self, columns: Columns):
        # a reference as a file has it (see serialize())
        return columns.name

    def get_producing(self) -> set[str]:
        """The names of the columns this analysis produces: its output
        columns, as the data set has them"""
        return { column.name for column in self._output_columns() }

    def _output_columns(self, option_name=None):
        # this analysis' output columns, or those of one of its Outputs
        for column in self.dataset:
            if (column.column_type is ColumnType.OUTPUT
                    and column.output_analysis_id == self.id
                    and (option_name is None or column.output_option_name == option_name)):
                yield column

    def notify_changes(self, changes):
        if changes:
            self.changes |= set(changes)
        self.complete = False
        self._status = Analysis.Status.NONE
        if self.enabled:
            self.parent._notify_options_changed(self)

    def copy_from(self, analysis):
        self.revision = analysis.revision
        self.enabled = analysis.enabled
        self._status = analysis.status
        results = deepcopy(analysis.results)

        results.instanceId = self.instance.id
        results.analysisId = self.id
        results.index = 0

        self.set_results(results, silent=True)
        self.state_dropped = analysis.state_dropped
        self.files_available = analysis.files_available

    def redefine(self, remade):
        """Takes up the options and addons of remade, this analysis
        constructed again (see Analyses.recreate()). It's still the same
        analysis, and its results stay until it's run again"""
        if self.load_error:
            # it hasn't been able to run until now. it can, as if opened from
            # its file now, unless it has code the user is to allow first
            self.enabled = remade.enabled
        self.options = remade.options
        self.addons = remade.addons
        self.addon_ids = remade.addon_ids
        self.skipped_addons = remade.skipped_addons
        self.arbitrary_code = remade.arbitrary_code
        self.load_error = remade.load_error
        if self.results is not None:
            self.results.options.CopyFrom(self.options.as_pb())
            self.write_addons_pb(self.results)
            self.results.revision = self.revision
            self.results.enabled = self.enabled
            self.results.arbitraryCode = self.arbitrary_code

    def add_dependent(self, child):
        self.dependents.append(child)
        child.depends_on = self.id
        if child.results:
            child.results.dependsOn = self.id

    def run(self):
        self.complete = False
        self._status = Analysis.Status.NONE
        self.parent._notify_options_changed(self)

    def rerun(self):
        self.complete = False
        self._status = Analysis.Status.NONE
        self.clear_state = True
        self.parent._notify_options_changed(self)

    def serialize(self, strip_content=False, files=()):
        # files is the set of file ids (see OptionFile) that have been
        # written alongside; any other id is dropped from the copy written
        # out, so a saved analysis never refers to a file that isn't there
        self.options.compress()
        self.results.options.CopyFrom(self.options.as_pb())
        clone = deepcopy(self.results)
        self.options.keep_file_ids(files, clone.options)
        # files hold names, and levels' labels, so older versions read them
        columns = Columns.of(self.dataset)
        self.options.convert_levels(lambda level, variable, defn: columns.level_label(level), clone.options)
        self.options.convert_pb(self._name_for_file(columns), clone.options)
        self.options.write_output_vars(
            lambda option_name: [ column.name for column in self._output_columns(option_name) ],
            clone.options)
        self._change_status_to_complete(clone.results, strip_content)
        return clone.SerializeToString()

    def results_for_engine(self) -> bytes:
        """The results read from a file, as the engine reads them back as its
        previous results (see omv.read()): with names, and default levels, as
        it compares their options with those it's sent. A level has the label
        it had in the file, which the results were made with. If that's not
        its label now, the engine sees a change, and makes what depends on it
        again"""
        clone = deepcopy(self.results)
        columns = Columns.of(self.dataset)
        self.options.convert_levels(self._level_to_engine(columns, as_held=True), clone.options)
        self.options.convert_pb(columns.name, clone.options)
        return clone.SerializeToString()

    def _change_status_to_complete(self, pb, strip_content=False):
        if (pb.status != Analysis.Status.COMPLETE.value
                and pb.status != Analysis.Status.ERROR.value):
            pb.status = Analysis.Status.COMPLETE.value
        if pb.HasField('group'):
            for elem_pb in pb.group.elements:
                self._change_status_to_complete(elem_pb, strip_content)
        elif pb.HasField('array'):
            for elem_pb in pb.array.elements:
                self._change_status_to_complete(elem_pb, strip_content)
        elif strip_content:
            pb.stale = True
            if pb.HasField('table'):
                for column_pb in pb.table.columns:
                    for cell_pb in column_pb.cells:
                        cell_pb.o = 0
                        del cell_pb.footnotes[:]
                        del cell_pb.symbols[:]
                del pb.table.notes[:]
            elif pb.HasField('image'):
                pb.image.path = ''
            elif pb.HasField('svg'):
                pb.svg.path = ''

    async def save(self, path, part):
        if self.state_dropped:
            # rendering for an export needs the state, so the analysis has
            # to run first, and the op can't be queued until it's finished
            waiter = Future()
            self._run_waiters.append(waiter)
            self.rerun()
            await waiter
        op = Analysis.Op(Analysis.Op.SAVE, self)
        op.path = path
        op.part = part
        self._ops.append(op)
        self.parent._notify_options_changed(self)
        return await op.future

    @property
    def needs_op(self):
        if self._ops:
            return self._ops[0].waiting
        return False

    @property
    def op(self):
        if self._ops:
            return self._ops[0]
        raise RuntimeError('No op waiting')

    @property
    def resources(self):
        return Analysis._get_resources(self.results.results)

    @property
    def dir_name(self) -> str:
        """The directory its files are in, in the instance's, as the engine
        has it"""
        # (a name can have slashes in it)
        name = self.name.replace('/', '_').replace('\\', '_')
        return f'{ self.id:02} { name }'

    @property
    def files(self) -> set[str]:
        # the ids of the files the options refer to (see OptionFile)
        return set(self.options.file_ids())

    def set_svg(self, address, content):
        # an Svg element is drawn by the client, so the client is the only
        # place its svg can come from. storing it as a resource here lets it
        # be saved in place of the html and scripts which produced it
        element_pb = Analysis._lookup(self.results.results, address)
        if element_pb is None or not element_pb.HasField('svg'):
            return None

        # the address, so that elements of the same name in different
        # groups don't land on the same file
        name = urlsafe_b64encode('/'.join(address).encode('utf-8'))
        name = name.decode('ascii').rstrip('=')

        rel_path = f'{ self.dir_name }/resources/{ name }.svg'
        abs_path = os.path.join(self.project.instance_path, rel_path)

        os.makedirs(os.path.dirname(abs_path), exist_ok=True)
        with open(abs_path, 'wb') as file:
            file.write(content)

        element_pb.svg.path = rel_path
        return rel_path

    @staticmethod
    def drop_state(results_pb):
        """clear the state (see setState() in jmvcore) from each element

        the state is R's serialization of arbitrary objects, and R restores
        functions, environments and calls as they were saved -- so whoever
        writes the state decides what runs when it's used. state from a file
        can't be trusted, and is cleared here before the engine sees it"""
        results_pb.ClearField('state')
        if results_pb.HasField('group'):
            for element_pb in results_pb.group.elements:
                Analysis.drop_state(element_pb)
        elif results_pb.HasField('array'):
            for element_pb in results_pb.array.elements:
                Analysis.drop_state(element_pb)
            if results_pb.array.HasField('header'):
                Analysis.drop_state(results_pb.array.header)

    @staticmethod
    def _lookup(results_pb, address):
        for name in address:
            if results_pb.HasField('group'):
                elements = results_pb.group.elements
            elif results_pb.HasField('array'):
                elements = results_pb.array.elements
            else:
                return None
            for element_pb in elements:
                if element_pb.name == name:
                    results_pb = element_pb
                    break
            else:
                return None
        return results_pb

    @staticmethod
    def _get_resources(results_pb):
        if results_pb.HasField('image'):
            path = results_pb.image.path
            if path != '':
                return [ path ]
            else:
                return [ ]
        elif results_pb.HasField('svg'):
            path = results_pb.svg.path
            if path != '':
                return [ path ]
            else:
                return [ ]
        elif results_pb.HasField('group'):
            resources = [ ]
            for element_pb in results_pb.group.elements:
                resources += Analysis._get_resources(element_pb)
            return resources
        elif results_pb.HasField('array'):
            resources = [ ]
            for element_pb in results_pb.array.elements:
                resources += Analysis._get_resources(element_pb)
            return resources
        return [ ]

    def notify_removing(self):
        waiters = self._run_waiters
        self._run_waiters = [ ]
        for waiter in waiters:
            if not waiter.done():
                waiter.set_exception(RuntimeError('The analysis was removed'))


