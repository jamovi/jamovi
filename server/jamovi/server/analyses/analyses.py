
from jamovi.server import i18n
from jamovi.server.i18n import _
from jamovi.server import jamovi_pb2 as jcoms

from jamovi.server.options import Options
from jamovi.server.options import ADDONS_PREFIX
from jamovi.server.options import addon_prefix
from jamovi.server.references import Columns
from jamovi.server.references import LevelReader
from jamovi.server.utils.event import EventHook

from .analysis import Analysis
from .weights import Weights
from .iterator import AnalysisIterator

from logging import getLogger

log = getLogger(__name__)


class Analyses:

    weights_changed: EventHook

    def __init__(self, project, modules):
        self._project = project
        self._modules = modules
        self._modules.add_listener(self._module_event)

        self._analyses = []
        self._options_changed_listeners = []
        self._results_changed_listeners = []
        self._output_received_listeners = []
        self._next_id = 1   # server side created analyses always have odd ids

        self.weights_changed = EventHook()

    def close(self):
        # the modules outlast the project
        self._modules.remove_listener(self._module_event)

    def count(self):
        return len(self._analyses)

    def _module_event(self, event):
        rerun = [ ]

        if event['type'] == 'moduleUpdated':
            module_name = event['data']['name']
            for analysis in self._analyses:
                if analysis.ns == module_name:
                    self.recreate(analysis.id)
                    rerun.append(analysis)

        elif event['type'] == 'addonsChanged':
            # the installed modules have been read again. an analysis' module
            # may have been updated, so each is recreated, but only those
            # whose module was missing until now, or whose addons have
            # changed, run again
            for analysis in self._analyses:
                try:
                    analysis_meta = self._modules.get(analysis.ns).get(analysis.name)
                except Exception:
                    continue
                if analysis_meta is None:
                    continue
                # compared with the addons the analysis tried to load, not
                # those which loaded; an addon which can't be read would
                # otherwise have the analysis run again on every change
                skipped = [ (s['ns'], s['name'], s['versions']) for s in analysis.skipped_addons ]
                changed = (analysis.load_error
                           or analysis.addon_ids != list(analysis_meta.addons)
                           or skipped != list(analysis_meta.skipped_addons))
                self.recreate(analysis.id)
                if changed and not analysis.load_error:
                    rerun.append(analysis)

        for analysis in rerun:
            # (an analysis with code, from a file, isn't run until the user
            # allows it)
            if analysis.enabled:
                analysis.rerun()
            elif analysis.arbitrary_code:
                # (the client's still to have its options)
                self._notify_results_changed(analysis)

    @property
    def project(self):
        return self._project

    def _construct(self, id, name, ns, options_pb=None, enabled=None):

        if name == 'empty' and ns == 'jmv':
            return Analysis(self._project, id, name, ns, Options.create({}), self, enabled=False)

        if name == 'weights' and ns == 'jmv':
            return Weights(self._project, id, name, ns, None, self, enabled=False)

        try:
            module_meta = self._modules.get(ns)
            analysis_meta = module_meta.get(name)

            analysis_name = analysis_meta.name
            option_defs = analysis_meta.defn['options']

            analysis_meta.translate_defaults(module_meta, i18n.get_language())

            arbitrary_code = (analysis_meta.defn.get('arbitraryCode', False)
                              or analysis_meta.defn.get('arbitraryCode2', False))

            if enabled is None:
                enabled = not arbitrary_code

            for opt_defn in option_defs:
                opt_name = opt_defn.get('name', '')
                if opt_name.startswith(ADDONS_PREFIX) or opt_name.startswith('results/'):
                    raise ValueError(f'Option name {opt_name} is reserved')

            (addon_metas, addon_option_defs) = self._read_addons(analysis_meta)
            option_defs = option_defs + addon_option_defs

            options = Options.create(option_defs)
            if options_pb is not None:
                options.set(options_pb)

            addons = list(map(lambda addon: self._construct(id, addon.name, addon.ns), addon_metas))

            if name == 'weights' and ns == 'jmv':
                Ctor = Weights
            else:
                Ctor = Analysis

            skipped_addons = self._describe_skipped_addons(analysis_meta)

            return Ctor(self._project, id, analysis_name, ns, options, self,
                        enabled, addons=addons, addon_ids=list(analysis_meta.addons),
                        skipped_addons=skipped_addons, arbitrary_code=arbitrary_code)

        except Exception as e:
            log.exception(e)
            return Analysis(self._project, id, name, ns, Options.create({}), self, enabled=False, load_error=True)

    def _read_addons(self, analysis_meta):
        # the metas of the analysis' addons, and their option defns, named as
        # they are carried in the analysis' options (see addon_prefix()). an
        # addon which can't be read is left out, rather than taking the
        # analysis down with it
        metas = [ ]
        defns = [ ]
        for (addon_ns, addon_name) in analysis_meta.addons:
            try:
                module_meta = self._modules.get(addon_ns)
                addon_meta = module_meta.get(addon_name)
                addon_meta.translate_defaults(module_meta, i18n.get_language())
                prefix = addon_prefix(addon_ns, addon_name)
                addon_defns = [ { **opt_defn, 'name': prefix + opt_defn['name'] }
                                for opt_defn in addon_meta.defn['options']
                                if 'name' in opt_defn ]
            except Exception as e:
                log.exception(e)
                continue
            metas.append(addon_meta)
            defns += addon_defns
        return (metas, defns)

    def _describe_skipped_addons(self, analysis_meta):
        # the addons which don't support the analysis' interface version,
        # with what the analysis' notice about each needs
        skipped = [ ]
        for (addon_ns, addon_name, versions) in analysis_meta.skipped_addons:
            module_title = addon_ns
            title = addon_name
            try:
                module_meta = self._modules.get(addon_ns)
                module_title = module_meta.title or addon_ns
                title = module_meta.get(addon_name).title or addon_name
            except Exception as e:
                log.exception(e)
            skipped.append({
                'ns': addon_ns,
                'name': addon_name,
                'versions': versions,
                'title': title,
                'module': module_title,
                'version': analysis_meta.interface_version,
            })
        return skipped

    def _construct_from_pb(self, analysis_pb, new_id=False, status=Analysis.Status.NONE):
        for ref_pb in analysis_pb.references:
            # Handle corrupt references
            if not ref_pb.HasField('authors'):
                del analysis_pb.references[:]
                break

        id = analysis_pb.analysisId
        if new_id:
            id = self._next_id
            self._next_id += 2

        if id >= self._next_id:
            if id % 2 != 0:
                self._next_id = id + 2
            else:
                self._next_id = id + 1

        analysis = self._construct(
            id,
            analysis_pb.name,
            analysis_pb.ns,
            analysis_pb.options,
            None)

        if analysis_pb.dependsOn != 0:
            patron = self.get(analysis_pb.dependsOn)
            if patron is not None:
                patron.add_dependent(analysis)

        analysis.set_results(analysis_pb, silent=True)
        analysis.set_status(status)

        return analysis

    def create_from_serial(self, serial, files=()):

        analysis_pb = jcoms.AnalysisResponse()
        analysis_pb.ParseFromString(serial)

        # the state can't come from a file: a crafted .omv could otherwise
        # run arbitrary R code when the state is restored and used. images
        # keep their paths, so they still display, but the analysis has to
        # run from scratch before anything which needs the state. this holds
        # even where the file has none, as it may have been saved from a
        # session where it was dropped, before the analysis ran again
        Analysis.drop_state(analysis_pb.results)

        analysis = self._construct_from_pb(analysis_pb, status=Analysis.Status.COMPLETE)
        analysis.state_dropped = True
        analysis.files_available = files

        # a file holds names: each becomes the id of the column with it, in
        # the data set just read, or stays a name if no column has it. then
        # each level's label becomes the level with it, or failing that the
        # one imported or entered as it: its label, if it had been relabelled
        # after the option was set (versions before 29 didn't always follow).
        # an option without a definition (an addon that isn't installed) stays
        # as it was read
        columns = Columns.of(self._project.get_dataset())
        analysis.options.convert_pb(
            lambda reference: columns.reference(reference) if isinstance(reference, str) else reference)
        levels = LevelReader(columns, by_value=True)
        analysis.options.convert_levels(lambda level, variable, defn: levels.read(level, variable))

        # files is the set of file ids (see OptionFile) that came with the
        # analysis and are now in the session; anything else the options
        # refer to isn't available, and is dropped so the user is shown it
        # needs re-selecting
        analysis.options.keep_file_ids(files)
        # an action option (a button) is only ever true while its run is in
        # flight, and is cleared after. it can't come from a file: a crafted
        # .omv would otherwise trigger the action (opening a data set, or
        # handing a file to the OS) on open, without anyone clicking
        analysis.options.clear_actions()
        analysis.results.options.CopyFrom(analysis.options.as_pb())

        self._analyses.append(analysis)

        return analysis

    def has_header_annotation(self):
        if len(self._analyses) == 0:
            return False

        return self._analyses[0].name == 'empty'

    def create(self, id, name, ns, options_pb=None, index=None):

        if id == 0:
            id = self._next_id
            self._next_id += 2
        elif id >= self._next_id:
            if id % 2 != 0:
                self._next_id = id + 2
            else:
                self._next_id = id + 1

        analysis = self._construct(id, name, ns, options_pb, True)

        if index is not None:
            self._analyses.insert(index, analysis)
        else:
            self._analyses.append(analysis)
            index = len(self._analyses) - 1

        annotation = self.create_annotation(index + 1, update_indices=False)

        self.update_indices()

        analysis.add_dependent(annotation)

        return analysis

    def create_annotation(self, index, update_indices=True):
        options = Options.create({})
        annotation = self._construct(
            self._next_id,
            'empty',
            'jmv',
            options.as_pb())
        annotation.set_status(Analysis.Status.COMPLETE)
        self._next_id += 2

        annotation_pb = jcoms.AnalysisResponse()
        annotation_pb.name = annotation.name
        annotation_pb.ns = annotation.ns
        annotation_pb.analysisId = annotation.id
        annotation_pb.options.ParseFromString(annotation.options.as_bytes())
        annotation_pb.status = jcoms.AnalysisStatus.Value('ANALYSIS_COMPLETE')
        annotation_pb.index = index + 1
        annotation_pb.title = ''
        annotation_pb.hasTitle = True
        annotation_pb.results.title = _('Results')
        annotation_pb.results.group.CopyFrom(jcoms.ResultsGroup())
        annotation_pb.results.status = jcoms.AnalysisStatus.Value('ANALYSIS_COMPLETE')

        annotation.set_results(annotation_pb, silent=True)

        if index is not None:
            self._analyses.insert(index, annotation)
        else:
            self._analyses.append(annotation)

        if update_indices:
            self.update_indices()

        return annotation

    def update_indices(self):
        for i in range(0, len(self._analyses)):
            if self._analyses[i].results is not None:
                self._analyses[i].results.index = i + 1

    def index_of(self, analysis):
        try:
            return self._analyses.index(analysis)
        except Exception:
            return -1

    def recreate(self, id):
        """Constructs an analysis' options and addons again, in place, as its
        module, or an addon's, has been installed, updated or removed. If its
        definitions can't be read, it's left as it was"""

        analysis = self[id]

        if analysis.ns == 'jmv' and analysis.name in ('empty', 'weights'):
            # the notes and the weights aren't defined by the module
            return analysis

        # an option's references can only be told by its definition, so the
        # options go through names, as they do through a file: to names by
        # the definitions they had, and to ids again by those they have now.
        # an option which has lost its definition (its addon was removed) is
        # left with names, as one read from a file without its addon. a
        # dangling id stays itself, unless another column has its name. levels
        # go through their labels in the same way
        columns = Columns.of(self._project.get_dataset())
        levels = LevelReader(columns, by_value=True)
        dangling = { }

        def to_label(level, variable, defn):
            label = columns.level_label(level)
            levels.gave(level, variable, label)
            return label

        def to_name(reference):
            name = columns.name(reference)
            if isinstance(reference, int) and columns.resolve(reference, bind=False) is None:
                dangling[name] = reference
            return name

        def to_reference(reference):
            if isinstance(reference, str):
                reference = columns.reference(reference)
            return dangling.get(reference, reference)

        options_pb = jcoms.AnalysisOptions()
        options_pb.CopyFrom(analysis.options.as_pb())
        analysis.options.convert_levels(to_label, options_pb)
        analysis.options.convert_pb(to_name, options_pb)

        remade = self._construct(id, analysis.name, analysis.ns, options_pb)
        if remade.load_error:
            return analysis

        remade.options.convert_pb(to_reference)
        remade.options.convert_levels(lambda level, variable, defn: levels.read(level, variable))

        # an option from a file, with no definition until now, hasn't had the
        # checks made when the file was opened (see create_from_serial())
        analysis.files_available = analysis.files.union(analysis.files_available)
        remade.options.keep_file_ids(analysis.files_available)
        remade.options.clear_actions()

        analysis.redefine(remade)

        return analysis

    def rerun(self):
        for analysis in self:
            if analysis.enabled:
                analysis.rerun()

    @property
    def needs_init(self):
        return AnalysisIterator(self, True)

    @property
    def needs_run(self):
        return AnalysisIterator(self, False)

    @property
    def needs_op(self):
        return AnalysisIterator(self, needs_op=True)

    def add_results_changed_listener(self, listener):
        self._results_changed_listeners.append(listener)

    def remove_results_changed_listener(self, listener):
        self._results_changed_listeners.remove(listener)

    def add_options_changed_listener(self, listener):
        self._options_changed_listeners.append(listener)

    def remove_options_changed_listener(self, listener):
        self._options_changed_listeners.remove(listener)

    def add_output_received_listener(self, listener):
        self._output_received_listeners.append(listener)

    def remove_output_received_listener(self, listener):
        self._output_received_listeners.remove(listener)

    def remove_all(self):
        self._analyses = []

    def _notify_options_changed(self, analysis):
        for listener in self._options_changed_listeners:
            listener(analysis)

    def _notify_results_changed(self, analysis):
        for listener in self._results_changed_listeners:
            listener(analysis)

    def _notify_output_received(self, analysis, output):
        # results still arrive for an analysis deleted while it was running,
        # and its output columns were deleted with it
        if analysis not in self._analyses:
            return
        for listener in self._output_received_listeners:
            listener(analysis, output)

    def set_svgs(self, svgs):
        # svgs harvested from the results view, keyed by part -- the analysis
        # id followed by the address of the element within it, as in
        # '3/group/chart'
        for part, content in svgs.items():
            segments = part.split('/')
            try:
                analysis = self.get(int(segments[0]))
            except ValueError:
                analysis = None
            if analysis is not None and analysis.has_results:
                analysis.set_svg(segments[1:], content)

    def get(self, id, instance_id=None):
        for analysis in self._analyses:
            if analysis.id == id:
                return analysis
        return None

    def __getitem__(self, id):
        analysis = self.get(id)
        if analysis is None:
            raise KeyError(id)
        return analysis

    def __delitem__(self, id):
        for analysis in self._analyses:
            if analysis.id == id:
                analysis.notify_removing()
                self._analyses.remove(analysis)
                break
        else:
            raise KeyError(id)

    def __iter__(self):
        return self._analyses.__iter__()
