
from asyncio import wait
from asyncio import FIRST_COMPLETED
from asyncio import ensure_future as create_task
from asyncio import CancelledError
from logging import getLogger

from .analyses import Analysis
from .jamovi_pb2 import AnalysisRequest
from .jamovi_pb2 import AnalysisStatus
from .pool import Pool
from .references import Columns
from .utils import conf
from .utils import req_str
from .i18n import _


ANALYSIS_ERROR = AnalysisStatus.Value('ANALYSIS_ERROR')

PERFORM_INIT = AnalysisRequest.Perform.Value('INIT')
PERFORM_SAVE = AnalysisRequest.Perform.Value('SAVE')
PERFORM_RUN = AnalysisRequest.Perform.Value('RUN')


class BadAnalysis(Exception):
    def __init__(self, message):
        self.message = message


log = getLogger(__name__)


class Scheduler:

    def __init__(self, n_init_slots, n_run_slots, analyses, modules):
        self._n_init_slots = n_init_slots
        self._n_run_slots = n_run_slots
        self._n_slots = n_init_slots + n_run_slots
        self._analyses = analyses
        self._modules = modules

        self._n_initing = 0
        self._n_running = 0

        self._analyses.add_options_changed_listener(self._send_next)

        self._pool = Pool(self._n_slots)

    def _send_next(self, analysis=None):

        # print('counts', self._n_initing, self._n_running, self._n_slots, self._n_run_slots)

        # if the analysis already running, update the queue
        if analysis is not None:
            key = (analysis.instance.id, analysis.id)
            if key in self._pool:
                analysis.set_status(Analysis.Status.RUNNING)
                try:
                    self._run_analysis(analysis, 'init')
                except BadAnalysis as e:
                    analysis.set_error(e.message)
                else:
                    self._n_initing += 1
                    log.debug('%s %s %s', 'inc_counters', 'initing', (self._n_initing, self._n_running, self._n_slots))

        if self._n_initing + self._n_running >= self._n_slots:
            return

        for analysis in self._analyses.needs_init:
            analysis.set_status(Analysis.Status.RUNNING)
            try:
                self._run_analysis(analysis, 'init')
            except BadAnalysis as e:
                analysis.set_error(e.message)
                continue
            self._n_initing += 1
            log.debug('%s %s %s', 'inc_counters', 'initing', (self._n_initing, self._n_running, self._n_slots))
            if self._n_initing + self._n_running >= self._n_slots:
                return

        if self._n_running >= self._n_run_slots:
            return

        for analysis in self._analyses.needs_op:
            analysis.set_status(Analysis.Status.RUNNING)
            try:
                self._run_analysis(analysis, 'op')
            except BadAnalysis as e:
                analysis.set_error(e.message)
                continue
            self._n_running += 1
            log.debug('%s %s %s', 'inc_counters', 'running', (self._n_initing, self._n_running, self._n_slots))
            if self._n_running + self._n_initing >= self._n_slots:
                return
            if self._n_running >= self._n_run_slots:
                return

        for analysis in self._analyses.needs_run:
            analysis.set_status(Analysis.Status.RUNNING)
            try:
                self._run_analysis(analysis, 'run')
            except BadAnalysis as e:
                analysis.set_error(e.message)
                continue
            self._n_running += 1
            log.debug('%s %s %s', 'inc_counters', 'running', (self._n_initing, self._n_running, self._n_slots))
            if self._n_running + self._n_initing >= self._n_slots:
                return
            if self._n_running >= self._n_run_slots:
                return

    def _run_analysis(self, analysis, perform):

        if analysis.ns not in self._modules:
            raise BadAnalysis(_('The module for this analysis is not installed, or is unavailable'))

        request, sent = self._to_message(analysis, perform)

        log.debug('%s %s', 'sending_to_pool', req_str(request))
        stream = self._pool.add(request)
        task = create_task(self._handle_results(request, sent, stream))
        task.add_done_callback(self._run_done)

    def _run_done(self, f):
        try:
            f.result()
        except CancelledError:
            pass
        except Exception as e:
            log.exception(e)

        self._send_next()

    async def _handle_results(self, request, sent, stream):
        # sent: the options as the engine was sent them, with names, and as
        # they were held, to take the options it gives back (an error
        # response from Engine included) back through the same names

        instance_id = request.instanceId
        analysis_id = request.analysisId
        analysis = self._analyses.get(analysis_id, instance_id)

        try:
            async for results in stream:
                log.debug('%s %s', 'results_received', req_str(request))
                analysis.set_results(results, False, sent=sent)

            log.debug('%s %s', 'results_received', req_str(request))
            results = stream.result()

            if request.perform == PERFORM_SAVE:
                if results.status == ANALYSIS_ERROR:
                    analysis.op.set_exception(ValueError(results.error.message))
                else:
                    analysis.op.set_result(results)
                analysis.set_status(Analysis.Status.COMPLETE)
            else:
                if results.status == ANALYSIS_ERROR:
                    status = Analysis.Status.ERROR
                elif request.perform == PERFORM_INIT:
                    status = Analysis.Status.INITED
                else:
                    status = Analysis.Status.COMPLETE
                    # the engine has now written state of its own
                    analysis.state_dropped = False

                analysis.set_results(results, status=status, sent=sent)

        finally:
            if request.perform == PERFORM_INIT:
                self._n_initing -= 1
                log.debug('%s %s %s', 'dec_counters', 'initing', (self._n_initing, self._n_running, self._n_slots))
            else:
                self._n_running -= 1
                log.debug('%s %s %s', 'dec_counters', 'running', (self._n_initing, self._n_running, self._n_slots))

    @property
    def queue(self):
        return self._pool

    def _addon_to_message(self, analysis, addon, addon_pb, columns):
        # an addon is run along with its analysis, and is told which analysis
        # and revision it's for. it's sent its own options (see
        # Options.addon_pb()); what to perform is the analysis'
        addon_pb.sessionId = analysis.instance.session.id
        addon_pb.instanceId = analysis.instance.id
        addon_pb.analysisId = analysis.id
        addon_pb.name = addon.name
        addon_pb.ns = addon.ns
        addon_pb.revision = analysis.revision
        addon_pb.options.CopyFrom(analysis.addon_to_engine(addon, columns))
        addon_pb.changed.extend(analysis.changes_to_engine(columns))

    def _to_message(self, analysis, perform):
        # the request, and the options as sent and as held (see
        # _handle_results()). the engine is sent names, never ids

        request_pb = AnalysisRequest()

        request_pb.sessionId = analysis.instance.session.id
        request_pb.instanceId = analysis.instance.id
        request_pb.analysisId = analysis.id
        request_pb.name = analysis.name
        request_pb.ns = analysis.ns
        request_pb.arbitraryCode = analysis.arbitrary_code

        limit = conf.get('limit_analyses_duration')
        if limit:
            request_pb.maxDurationSeconds = int(limit)

        columns = Columns.of(analysis.dataset)
        sent, held = analysis.to_engine(columns)

        # the addons' options are carried in the analysis' options; each
        # addon is sent its own, and the analysis is sent none of them
        for addon in analysis.addons:
            self._addon_to_message(analysis, addon, request_pb.addons.add(), columns)

        if analysis.complete and analysis.needs_op:

            analysis.op.waiting = False

            request_pb.options.CopyFrom(sent)
            analysis.write_addon_notices(request_pb.options)
            request_pb.perform = PERFORM_SAVE
            request_pb.path = analysis.op.path
            request_pb.part = analysis.op.part

        else:

            analysis.set_status(Analysis.Status.RUNNING)

            request_pb.options.CopyFrom(sent)
            analysis.write_addon_notices(request_pb.options)
            request_pb.changed.extend(analysis.changes_to_engine(columns))
            request_pb.revision = analysis.revision
            request_pb.clearState = analysis.clear_state or analysis.state_dropped

            if perform == 'init':
                request_pb.perform = PERFORM_INIT
            else:
                request_pb.perform = PERFORM_RUN

        return request_pb, (request_pb.options, held)
