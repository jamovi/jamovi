
from .analysis import Analysis
from jamovi.server.jamovi_pb2 import AnalysisResponse
from jamovi.server.jamovi_pb2 import AnalysisStatus
from jamovi.server.jamovi_pb2 import ResultsGroup

from jamovi.server.options import Options
from jamovi.server.references import Columns

from jamovi.server.i18n import _
from jamovi.server.utils.event import Event

import html


ANALYSIS_COMPLETE = AnalysisStatus.Value('ANALYSIS_COMPLETE')


class Weights(Analysis):
    # the weights: its option holds the id of the weights column. it doesn't
    # bind by name, so while the column is deleted the data is unweighted, a
    # new column with its name doesn't weight it, and undoing the delete
    # weights it again. the data set holds the weights by id too
    # (DataSetModel.weights), and is told of them only when the user sets the
    # option (see Instance._on_weights_changed())

    _results: AnalysisResponse

    binds_by_name = False

    def __init__(self, project, id, name, ns, options, parent, enabled, **kwargs):

        options = Options.create([
            { 'name': 'weights', 'type': 'Variable' },
        ])

        super().__init__(project, id, name, ns, options, parent, enabled, **kwargs)
        self._status = Analysis.Status.COMPLETE

        self.results = AnalysisResponse()
        self.results.name = name
        self.results.ns = ns
        self.results.analysisId = id
        self.results.status = ANALYSIS_COMPLETE
        self.results.title = ''
        self.results.hasTitle = True
        self.results.results.title = _('Weights')
        self.results.results.group.CopyFrom(ResultsGroup())
        self.results.results.status = ANALYSIS_COMPLETE

        self.results.options.CopyFrom(self.options.as_pb())

        self._removed = False
        self._update(just_created=True)

    def set_weights(self, weights_id: int | None, *, silent=False):
        self.options.set_value('weights', weights_id)
        if not silent:
            self._update()

    def set_status(self, status):
        # do nothing, always 'COMPLETE'
        pass

    def run(self):
        # do nothing
        pass

    def notify_changes(self, changes):
        # its column renamed, deleted or back: the notice follows
        if changes:
            self._update(just_created=True)

    def _name_for_file(self, columns: Columns):
        # a dangling reference is no variable, as a file's data set has no
        # weights then (and a name would bind when the file is next opened)
        return lambda reference: columns.name(reference) if columns.resolve(reference, bind=False) is not None else None

    def _weights_name(self) -> str | None:
        # the weights column's name, or None while it's missing
        reference = self.options.get_value('weights')
        if reference is None:
            return None
        columns = Columns.of(self.dataset)
        if columns.resolve(reference, bind=False) is None:
            return None
        return columns.name(reference)

    def set_options(self, options, changes, revision, enabled=None, remove_addons=()):
        self.options.set(options)
        self.revision = revision
        self.results.options.CopyFrom(self.options.as_pb())
        self.results.revision = revision
        self._update()

    def notify_removing(self):
        self._removed = True
        self._update()

    def _update(self, *, just_created=False):
        if self._removed:
            weights = None
        else:
            reference = self.options.get_value('weights')
            weights = reference if isinstance(reference, int) else None
            name = self._weights_name()
            if name is not None:
                bolded = f'<strong>{ html.escape(name) }</strong>'
                content = _('The data is weighted by the variable {}.').format(bolded)
            else:
                content = _('Data is unweighted')

            elements = self.results.results.group.elements
            if len(elements) == 0:
                html_pb = elements.add().html
            else:
                html_pb = elements[0].html

            html_pb.content = content
            self.parent._notify_results_changed(self)

        if just_created:
            pass
        else:
            weights_changed_event = Event(self, 'weights_changed', { 'weights': weights })
            self.parent.weights_changed(weights_changed_event)
